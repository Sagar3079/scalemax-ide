'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pins = require('../lib/vm/pins.cjs');
const { downloadVerified, allowedUrl, hashFile } = require('../lib/vm/download.cjs');
const { fakeFetch } = require('./fixtures/vm-fetch.cjs');

const sha = (text) => require('node:crypto').createHash('sha256').update(text).digest('hex');

test('every pin names one exact file with a real checksum, on an allowed https host', () => {
  const blocks = [[pins.LIMA, Object.values(pins.LIMA.files)], [pins.UBUNTU_IMAGE, Object.values(pins.UBUNTU_IMAGE.files)], [pins.WSL_IMAGE, Object.values(pins.WSL_IMAGE.files)]];
  for (const [block, files] of blocks) {
    assert.ok(files.length > 0);
    for (const pin of files) {
      assert.ok(pins.isRealChecksum(pin.sha256), `${pin.name} has a real checksum`);
      assert.doesNotThrow(() => pins.checkPin(pin));
      const url = pins.pinUrl(block, pin);
      assert.ok(url.startsWith('https://'));
      assert.ok(allowedUrl(url), url);
      assert.ok(pin.bytes > 0);
    }
  }
  for (const pin of Object.values(pins.LIMA.files)) assert.ok(pin.name.startsWith(`lima-${pins.LIMA.version}-`), 'Lima files are of the pinned version');
  assert.ok(pins.LIMA.base.includes(`/v${pins.LIMA.version}/`));
  assert.ok(!pins.UBUNTU_IMAGE.base.includes('/current/'), 'never the moving "current" folder');
  assert.ok(pins.UBUNTU_IMAGE.base.includes(pins.UBUNTU_IMAGE.serial));
});

test('the pins cover the hosts ScaleMax runs on', () => {
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) assert.ok(pins.limaPin(...key.split('-')), key);
  assert.equal(pins.limaPin('win32', 'x64'), null);
  assert.equal(pins.imagePin('x64').limaArch, 'x86_64');
  assert.equal(pins.imagePin('arm64').limaArch, 'aarch64');
  assert.ok(pins.wslPin('x64'));
  assert.equal(pins.wslPin('arm64'), null, 'no unverified ARM WSL image');
});

test('a placeholder or malformed checksum refuses, saying so plainly', () => {
  for (const sha256 of [pins.PLACEHOLDER, '', 'abc', '0'.repeat(64), 'A'.repeat(64)]) {
    assert.throws(() => pins.checkPin({ name: 'x.img', sha256 }), (error) => error.code === 'VM_PIN_UNVERIFIED' && /placeholder/.test(error.message));
  }
  assert.throws(() => pins.checkPin({ name: '../x', sha256: 'a'.repeat(64) }), { code: 'VM_UNSUPPORTED' });
  assert.throws(() => pins.checkPin(null, 'Lima'), { code: 'VM_UNSUPPORTED' });
});

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vmdl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a download is kept only when it matches the pinned checksum', async (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'a.img');
  const url = 'https://cloud-images.ubuntu.com/x/a.img';
  const progress = [];
  const result = await downloadVerified({ url, file, pin: { name: 'a.img', sha256: sha('good bytes') }, maxBytes: 1000, fetchImpl: fakeFetch({ [url]: { status: 200, body: 'good bytes' } }), onProgress: (p) => progress.push(p) });
  assert.equal(result.bytes, 10);
  assert.equal(fs.readFileSync(file, 'utf8'), 'good bytes');
  assert.equal(await hashFile(file), sha('good bytes'));
  assert.deepEqual(progress.at(-1), { received: 10, total: 10 });
  // Windows has no such modes (the file is in the user's own profile).
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const bad = path.join(dir, 'b.img');
  await assert.rejects(downloadVerified({ url, file: bad, pin: { name: 'b.img', sha256: sha('other') }, maxBytes: 1000, fetchImpl: fakeFetch({ [url]: { status: 200, body: 'good bytes' } }) }), { code: 'VM_CHECKSUM_MISMATCH' });
  assert.equal(fs.existsSync(bad), false, 'nothing kept');
  assert.equal(fs.existsSync(`${bad}.partial`), false, 'the partial file is deleted');
});

test('a placeholder pin never fetches anything', async (t) => {
  const seen = [];
  await assert.rejects(downloadVerified({ url: 'https://github.com/x', file: path.join(temp(t), 'x'), pin: { name: 'x', sha256: pins.PLACEHOLDER }, maxBytes: 10, fetchImpl: fakeFetch({}, seen) }), { code: 'VM_PIN_UNVERIFIED' });
  assert.equal(seen.length, 0);
});

test('redirects are followed by hand and must stay on allowed https hosts', async (t) => {
  const dir = temp(t);
  const start = 'https://github.com/lima-vm/lima/releases/download/v1/x.tgz';
  const asset = 'https://release-assets.githubusercontent.com/abc';
  const seen = [];
  const ok = await downloadVerified({
    url: start, file: path.join(dir, 'x.tgz'), pin: { name: 'x.tgz', sha256: sha('tool') }, maxBytes: 100,
    fetchImpl: fakeFetch({ [start]: { status: 302, headers: { location: asset } }, [asset]: { status: 200, body: 'tool' } }, seen),
  });
  assert.equal(ok.bytes, 4);
  assert.ok(seen.every((call) => call.options.redirect === 'manual' && call.options.credentials === 'omit'));
  for (const location of ['https://evil.example/x', 'http://release-assets.githubusercontent.com/x', 'https://user:pw@github.com/x']) {
    await assert.rejects(downloadVerified({
      url: start, file: path.join(dir, 'y.tgz'), pin: { name: 'y.tgz', sha256: sha('tool') }, maxBytes: 100,
      fetchImpl: fakeFetch({ [start]: { status: 302, headers: { location } } }),
    }), { code: 'VM_DOWNLOAD_HOST' }, location);
  }
  const loop = { [start]: { status: 302, headers: { location: start } } };
  await assert.rejects(downloadVerified({ url: start, file: path.join(dir, 'z'), pin: { name: 'z', sha256: sha('x') }, maxBytes: 100, fetchImpl: fakeFetch(loop) }), /redirected too often/);
  await assert.rejects(downloadVerified({ url: 'https://evil.example/x', file: path.join(dir, 'w'), pin: { name: 'w', sha256: sha('x') }, maxBytes: 100, fetchImpl: fakeFetch({}) }), { code: 'VM_DOWNLOAD_HOST' });
});

test('downloads are capped in size, and HTTP errors and cancellation fail cleanly', async (t) => {
  const dir = temp(t);
  const url = 'https://releases.ubuntu.com/noble/x.wsl';
  await assert.rejects(downloadVerified({ url, file: path.join(dir, 'a'), pin: { name: 'a', sha256: sha('0123456789') }, maxBytes: 5, fetchImpl: fakeFetch({ [url]: { status: 200, body: '0123456789' } }) }), { code: 'VM_DOWNLOAD_SIZE' });
  await assert.rejects(downloadVerified({ url, file: path.join(dir, 'b'), pin: { name: 'b', sha256: sha('x') }, maxBytes: 5, fetchImpl: fakeFetch({ [url]: { status: 200, body: 'x', length: 999 } }) }), { code: 'VM_DOWNLOAD_SIZE' });
  await assert.rejects(downloadVerified({ url, file: path.join(dir, 'c'), pin: { name: 'c', sha256: sha('x') }, maxBytes: 5, fetchImpl: fakeFetch({}) }), /HTTP 404/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(downloadVerified({ url, file: path.join(dir, 'd'), pin: { name: 'd', sha256: sha('x') }, maxBytes: 5, signal: controller.signal, fetchImpl: fakeFetch({ [url]: { status: 200, body: 'x' } }) }), { code: 'CANCELLED' });
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing left behind');
});

