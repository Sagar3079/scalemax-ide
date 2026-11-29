'use strict';
// build/probe-vm.cjs: its download cache and its report (the machine itself needs a real computer).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const probe = require('../build/probe-vm.cjs');
const { downloadVerified } = require('../lib/vm/download.cjs');

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-probe-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const body = 'the pinned file\n';
  const pin = { name: 'tool.tar.gz', sha256: sha(body), bytes: body.length };
  const url = 'https://github.com/x/releases/download/v1/tool.tar.gz';
  const pins = new Map([[url, pin]]);
  const calls = [];
  // github.com redirects to its asset host, as for real.
  const network = async (address) => {
    calls.push(address);
    if (address === url) return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/tool' } });
    return new Response(served.text, { status: 200, headers: { 'content-length': String(served.text.length) } });
  };
  const served = { text: body };
  return { dir, body, pin, url, pins, calls, network, served };
}

test('the probe cache keeps a download only when it matched the pin, and reuses it after hashing it again', async (t) => {
  const { dir, body, pin, url, pins, calls, network } = setup(t);
  const log = [];
  const fetchImpl = probe.cachingFetch(dir, { fetchImpl: network, pins, log: (text) => log.push(text) });
  const first = path.join(dir, 'out', 'one');
  await downloadVerified({ url, file: first, pin, maxBytes: 1024, fetchImpl });
  assert.equal(fs.readFileSync(first, 'utf8'), body);
  assert.equal(fs.readFileSync(path.join(dir, pin.name), 'utf8'), body, 'kept in the cache');
  assert.equal(calls.length, 2, 'the redirect was followed by download.cjs');
  // Again: from the cache, nothing fetched.
  const second = path.join(dir, 'out', 'two');
  await downloadVerified({ url, file: second, pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(dir, { fetchImpl: network, pins, log: (text) => log.push(text) }) });
  assert.equal(fs.readFileSync(second, 'utf8'), body);
  assert.equal(calls.length, 2, 'reused, not downloaded');
  assert.ok(log.some((line) => /^reused tool\.tar\.gz/.test(line)));
});

test('the probe cache: a cached file that no longer matches is deleted and downloaded again; a bad download is never kept', async (t) => {
  const { dir, body, pin, url, pins, calls, network, served } = setup(t);
  fs.writeFileSync(path.join(dir, pin.name), 'tampered\n');
  const log = [];
  await downloadVerified({ url, file: path.join(dir, 'out', 'a'), pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(dir, { fetchImpl: network, pins, log: (text) => log.push(text) }) });
  assert.ok(log.some((line) => /did not match its pin/.test(line)));
  assert.equal(calls.length, 2, 'downloaded again');
  assert.equal(fs.readFileSync(path.join(dir, pin.name), 'utf8'), body);
  // The server now sends something else: download.cjs refuses it, and the cache does not keep it.
  fs.rmSync(path.join(dir, pin.name));
  served.text = 'something else\n';
  await assert.rejects(downloadVerified({ url, file: path.join(dir, 'out', 'b'), pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(dir, { fetchImpl: network, pins }) }), { code: 'VM_CHECKSUM_MISMATCH' });
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name !== 'out'), [], 'nothing kept, no partial file left');
});

test('the probe cache lives outside the repository, in the system cache folder', () => {
  assert.equal(probe.defaultCache({ platform: 'darwin', home: '/Users/me' }), '/Users/me/Library/Caches/scalemax-probe-vm');
  assert.equal(probe.defaultCache({ platform: 'linux', home: '/home/me', env: {} }), '/home/me/.cache/scalemax-probe-vm');
  assert.equal(probe.defaultCache({ platform: 'linux', home: '/home/me', env: { XDG_CACHE_HOME: '/c' } }), '/c/scalemax-probe-vm');
  // Every pinned address is known to it, with real checksums only.
  const urls = probe.pinnedUrls();
  assert.ok(urls.size >= 3);
  for (const [url, pin] of urls) assert.ok(url.startsWith('https://') && url.endsWith(pin.name));
});

test('the probe report: a failure shows its whole message; checks after a failed gate say NOT RUN, and the verdict counts them', async () => {
  const printed = [];
  const report = probe.createReport({ print: (text) => printed.push(text) });
  const long = `[ScaleMax: the task folder belongs to root] ${'x'.repeat(400)} the end`;
  assert.equal(await report.check('run a command', () => ({ ok: false, detail: long }), { opens: 'command', reason: 'no command could run' }), false);
  assert.ok(printed[0].includes('the end') && printed[0].includes('belongs to root'), 'nothing cut off');
  assert.equal(await report.check('sudo fails', () => true, { needs: ['command'] }), false);
  assert.equal(printed[1], 'NOT RUN sudo fails  (not run: no command could run)');
  assert.equal(await report.check('host side', () => true), true);
  assert.equal(report.verdict().text, 'VERDICT: FAIL (1 failed, 1 not run, of 3 checks)');
  assert.equal(report.verdict().ok, false);
  const clean = probe.createReport({ print: () => {} });
  await clean.check('a', () => true);
  assert.deepEqual(clean.verdict(), { ok: true, text: 'VERDICT: PASS (1 of 1 checks)' });
  // --only gives no verdict of PASS.
  const only = probe.createReport({ print: () => {}, only: 'a' });
  await only.check('a', () => true);
  await only.check('b', () => assert.fail('not selected'));
  assert.equal(only.verdict().ok, false);
  assert.match(only.verdict().text, /PARTIAL/);
});

test('the probe options', () => {
  const parsed = probe.parseArgs(['--yes', '--keep', '--cache', '/c', '--shell', 'ls -a', '--base', '/tmp/x']);
  assert.ok(parsed.flags.has('--yes') && parsed.flags.has('--keep'));
  assert.deepEqual(parsed.values, { cache: '/c', shell: 'ls -a', base: '/tmp/x' });
  assert.throws(() => probe.parseArgs(['--only']), /needs a value/);
});
