'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpdater, pickRelease, installMethod, assetName, RELEASES_URL, UpdateError } = require('../lib/updates.cjs');
const { createUpdateFeed, installWithSquirrel, MacUpdateError } = require('../lib/mac-updates.cjs');

const BASE = 'https://github.com/Sagar3079/scalemax-ide/releases';
const FILE = Buffer.from('a signed new version of the app, zipped');
const SHA = crypto.createHash('sha256').update(FILE).digest('hex');

function release(version, names) {
  const tag = `v${version}`;
  return {
    tag_name: tag, draft: false, prerelease: true, html_url: `${BASE}/tag/${tag}`, published_at: '2026-11-29T10:00:00Z',
    assets: names.map((name) => ({ name, size: FILE.length, digest: `sha256:${SHA}`, browser_download_url: `${BASE}/download/${tag}/${name}` })),
  };
}
const BOTH = (version) => [assetName(version, { platform: 'darwin', arch: 'arm64', inPlace: true }), assetName(version, { platform: 'darwin', arch: 'arm64' })];

function response(body, url = '') {
  const res = new Response(body, { status: 200 });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalemax-mac-updates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Plain HTTP request to the loopback feed (fetch would refuse to set a different Host). */
function request(url, { method = 'GET', host, rawPath } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ host: target.hostname, port: target.port, path: rawPath || target.pathname, method, headers: host ? { host } : {} }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the update path: installer on Windows, in place on a signed Mac, the .dmg otherwise', () => {
  assert.equal(installMethod({ platform: 'win32' }), 'installer');
  assert.equal(installMethod({ platform: 'win32', signed: true }), 'installer');
  assert.equal(installMethod({ platform: 'darwin', signed: true }), 'in-place');
  assert.equal(installMethod({ platform: 'darwin', signed: false }), 'open');
  assert.equal(installMethod({ platform: 'darwin' }), 'open');
  assert.equal(assetName('1.2.3', { platform: 'darwin', arch: 'x64', inPlace: true }), 'ScaleMax-IDE-1.2.3-x64-mac.zip');
});

test('a signed Mac picks the -mac.zip, and the .dmg when a release has no zip; an unsigned one the .dmg', () => {
  const options = { current: '1.0.0-beta.7', platform: 'darwin', arch: 'arm64' };
  assert.equal(pickRelease([release('1.0.0-beta.8', BOTH('1.0.0-beta.8'))], { ...options, signed: true }).asset.name, 'ScaleMax-IDE-1.0.0-beta.8-arm64-mac.zip');
  assert.equal(pickRelease([release('1.0.0-beta.8', BOTH('1.0.0-beta.8'))], options).asset.name, 'ScaleMax-IDE-1.0.0-beta.8-arm64.dmg');
  assert.equal(pickRelease([release('1.0.0-beta.8', ['ScaleMax-IDE-1.0.0-beta.8-arm64.dmg'])], { ...options, signed: true }).asset.name, 'ScaleMax-IDE-1.0.0-beta.8-arm64.dmg');
  const unlisted = release('1.0.0-beta.8', BOTH('1.0.0-beta.8'));
  delete unlisted.assets[0].digest;
  assert.equal(pickRelease([unlisted], { ...options, signed: true }).asset.name, 'ScaleMax-IDE-1.0.0-beta.8-arm64.dmg', 'a zip without a SHA-256 is never used');
});

function makeUpdater(t, { signed = true, installInPlace, names = BOTH('1.0.0-beta.8'), file = FILE } = {}) {
  const dir = path.join(tempDir(t), 'updates');
  const calls = { opened: [], installed: [], restarted: 0, quit: 0, changes: [] };
  const updater = createUpdater({
    current: '1.0.0-beta.7', platform: 'darwin', arch: 'arm64', dir,
    fetchImpl: async (url) => (url === RELEASES_URL ? response(JSON.stringify([release('1.0.0-beta.8', names)]))
      : response(file, 'https://release-assets.githubusercontent.com/github-production-release-asset/1')),
    openPath: async (target) => { calls.opened.push(target); return ''; },
    spawnImpl: () => { throw new Error('no installer on macOS'); },
    quit: () => { calls.quit += 1; },
    onChange: (state) => calls.changes.push(state.status),
    signed,
    installInPlace: installInPlace || (async (target, asset, version) => { calls.installed.push({ target, bytes: fs.readFileSync(target), asset, version }); }),
    restart: () => { calls.restarted += 1; },
  });
  return { updater, calls, dir };
}

test('on a signed Mac Update now downloads the checked zip, installs it in place and restarts', async (t) => {
  const { updater, calls, dir } = makeUpdater(t);
  const found = await updater.check();
  assert.equal(found.method, 'in-place');
  const done = await updater.install();
  assert.equal(done.status, 'installing');
  assert.equal(calls.installed.length, 1);
  assert.equal(calls.installed[0].target, path.join(dir, 'ScaleMax-IDE-1.0.0-beta.8-arm64-mac.zip'));
  assert.deepEqual(calls.installed[0].bytes, FILE);
  assert.equal(calls.installed[0].asset.sha256, SHA);
  assert.equal(calls.installed[0].version, '1.0.0-beta.8');
  assert.equal(calls.restarted, 1);
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.quit, 0);
});

test('an unsigned Mac keeps opening the .dmg', async (t) => {
  const { updater, calls } = makeUpdater(t, { signed: false });
  assert.equal((await updater.check()).method, 'open');
  assert.equal((await updater.install()).status, 'opened');
  assert.equal(calls.installed.length, 0);
  assert.match(calls.opened[0], /ScaleMax-IDE-1\.0\.0-beta\.8-arm64\.dmg$/);
});

test('a zip that does not match GitHub\'s checksum is never handed to Squirrel', async (t) => {
  const { updater, calls } = makeUpdater(t, { file: Buffer.from('something else entirely, same size?') });
  const result = await updater.install();
  assert.equal(result.status, 'error');
  assert.match(result.error, /does not match|larger than/);
  assert.equal(calls.installed.length, 0);
  assert.equal(calls.restarted, 0);
});

test('a failed in-place install says why and does not restart; other errors stay generic', async (t) => {
  const failing = makeUpdater(t, { installInPlace: async () => { throw new MacUpdateError('macOS could not install the update in place.'); } });
  const result = await failing.updater.install();
  assert.equal(result.status, 'error');
  assert.equal(result.error, 'macOS could not install the update in place.');
  assert.equal(failing.calls.restarted, 0);
  assert.ok(new MacUpdateError('x') instanceof UpdateError);
  const odd = makeUpdater(t, { installInPlace: async () => { throw new Error('/Users/someone/secret/path EACCES'); } });
  assert.equal((await odd.updater.install()).error, 'The update could not be installed. Try again.');
});

async function startFeed(t, { bytes = FILE, sha256 = SHA, size = bytes.length } = {}) {
  const file = path.join(tempDir(t), 'ScaleMax-IDE-1.0.0-beta.8-arm64-mac.zip');
  fs.writeFileSync(file, bytes);
  const feed = createUpdateFeed({ file, size, sha256, version: '1.0.0-beta.8' });
  t.after(() => feed.close());
  return { feed, file, urls: await feed.start() };
}

test('the loopback feed serves only the verified file, to its own address', async (t) => {
  const { feed, file, urls } = await startFeed(t);
  const feedUrl = new URL(urls.feedUrl);
  assert.equal(feedUrl.hostname, '127.0.0.1');
  assert.match(feedUrl.pathname, /^\/[0-9a-f]{64}\/feed\.json$/);

  const answer = await request(urls.feedUrl);
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body), { url: urls.fileUrl, name: '1.0.0-beta.8' });
  const zip = await request(urls.fileUrl);
  assert.equal(zip.status, 200);
  assert.deepEqual(zip.body, FILE);
  assert.equal(zip.headers['content-length'], String(FILE.length));
  assert.equal((await request(urls.fileUrl, { method: 'HEAD' })).status, 200);
  // Served from the descriptor opened and checked at start: a later swap is not what goes out.
  fs.rmSync(file);
  fs.writeFileSync(file, Buffer.from('swapped in after the check!!!!!!!!!!!!!'));
  assert.deepEqual((await request(urls.fileUrl)).body, FILE);

  const origin = `${feedUrl.protocol}//${feedUrl.host}`;
  const token = feedUrl.pathname.split('/')[1];
  for (const pathname of ['/', '/feed.json', `/${token}/`, `/${token}/other.zip`, `/${'0'.repeat(64)}/feed.json`, `/${token}/../${token}/feed.json`, `/${token}/%2e%2e/feed.json`]) {
    assert.equal((await request(origin, { rawPath: pathname })).status, 404, pathname);
  }
  assert.equal((await request(urls.fileUrl, { method: 'POST' })).status, 405);
  assert.equal((await request(urls.fileUrl, { host: 'evil.example' })).status, 404, 'another Host (DNS rebinding) gets nothing');
  assert.equal((await request(urls.fileUrl, { host: `localhost:${feedUrl.port}` })).status, 404);

  feed.close();
  await assert.rejects(request(urls.feedUrl), /ECONNREFUSED|ECONNRESET|socket hang up/);
});

test('the feed refuses to start when the file no longer matches its checksum or size', async (t) => {
  await assert.rejects(startFeed(t, { sha256: 'f'.repeat(64) }), (error) => error instanceof MacUpdateError && /changed after it was checked/.test(error.message));
  await assert.rejects(startFeed(t, { size: FILE.length + 1 }), MacUpdateError);
  assert.throws(() => createUpdateFeed({ file: '/tmp/ScaleMax.dmg', size: 1, sha256: SHA, version: '1' }), /not a \.zip/);
});

/** A stand-in for Electron's autoUpdater that does what Squirrel.Mac does: GET the feed, then the zip. */
function fakeAutoUpdater({ outcome = 'downloaded' } = {}) {
  const updater = new EventEmitter();
  updater.received = null;
  updater.setFeedURL = (options) => { updater.options = options; };
  updater.checkForUpdates = () => {
    setImmediate(async () => {
      try {
        if (outcome === 'error') { updater.emit('error', new Error('Code signature at URL file:///x did not pass validation')); return; }
        if (outcome === 'none') { updater.emit('update-not-available'); return; }
        const feed = JSON.parse((await request(updater.options.url)).body);
        updater.received = (await request(feed.url)).body;
        updater.emit('update-downloaded', {}, 'notes', feed.name, new Date(), feed.url);
      } catch (error) {
        updater.emit('error', error);
      }
    });
  };
  return updater;
}

test('Squirrel.Mac gets the verified zip from the loopback feed; the feed closes afterwards', async (t) => {
  const file = path.join(tempDir(t), 'ScaleMax-IDE-1.0.0-beta.8-arm64-mac.zip');
  fs.writeFileSync(file, FILE);
  const autoUpdater = fakeAutoUpdater();
  let urls = null;
  const createFeed = (options) => {
    const feed = createUpdateFeed(options);
    return { ...feed, start: async () => { urls = await feed.start(); return urls; } };
  };
  await installWithSquirrel({ autoUpdater, file, size: FILE.length, sha256: SHA, version: '1.0.0-beta.8', createFeed });
  assert.deepEqual(autoUpdater.received, FILE);
  assert.equal(autoUpdater.options.url, urls.feedUrl);
  assert.equal(autoUpdater.options.serverType, 'default');
  assert.equal(autoUpdater.listenerCount('update-downloaded') + autoUpdater.listenerCount('error'), 0, 'listeners removed');
  await assert.rejects(request(urls.feedUrl), /ECONNREFUSED|ECONNRESET|socket hang up/);
});

test('a Squirrel.Mac error or refusal becomes a plain message; details go to the log only', async (t) => {
  const file = path.join(tempDir(t), 'ScaleMax-IDE-1.0.0-beta.8-arm64-mac.zip');
  fs.writeFileSync(file, FILE);
  const logged = [];
  await assert.rejects(
    installWithSquirrel({ autoUpdater: fakeAutoUpdater({ outcome: 'error' }), file, size: FILE.length, sha256: SHA, version: '1.0.0-beta.8', log: (line) => logged.push(line) }),
    (error) => error instanceof MacUpdateError && /\.dmg instead/.test(error.message) && !error.message.includes('file:///'),
  );
  assert.match(logged[0], /did not pass validation/);
  await assert.rejects(installWithSquirrel({ autoUpdater: fakeAutoUpdater({ outcome: 'none' }), file, size: FILE.length, sha256: SHA, version: '1.0.0-beta.8' }), /did not accept/);
  const silent = new EventEmitter();
  silent.setFeedURL = () => {};
  silent.checkForUpdates = () => {};
  await assert.rejects(installWithSquirrel({ autoUpdater: silent, file, size: FILE.length, sha256: SHA, version: '1.0.0-beta.8', timeoutMs: 30 }), /took too long/);
});
