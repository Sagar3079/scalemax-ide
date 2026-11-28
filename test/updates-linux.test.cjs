'use strict';
// Update now on Linux (lib/updates.cjs): the AppImage for this processor, checked like every other
// file, saved in Downloads (not made executable: the user does that) and shown in the file manager.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpdater, pickRelease, assetName, RELEASES_URL } = require('../lib/updates.cjs');

const BASE = 'https://github.com/Sagar3079/scalemax-ide/releases';
const FILE = Buffer.from('a new AppImage');
const SHA = crypto.createHash('sha256').update(FILE).digest('hex');
const NAMES = (version) => [
  `ScaleMax-IDE-${version}-x86_64.AppImage`, `ScaleMax-IDE-${version}-arm64.AppImage`,
  `ScaleMax-IDE-${version}-amd64.deb`, `ScaleMax-IDE-${version}-arm64.deb`,
  `ScaleMax-IDE-${version}-arm64.dmg`, `ScaleMax-IDE-Setup-${version}-x64.exe`,
];

function release(version, { digest = `sha256:${SHA}` } = {}) {
  const tag = `v${version}`;
  return {
    tag_name: tag, draft: false, prerelease: /-/.test(version), html_url: `${BASE}/tag/${tag}`, published_at: '2026-11-29T10:00:00Z',
    assets: NAMES(version).map((name) => ({ name, size: FILE.length, digest, browser_download_url: `${BASE}/download/${tag}/${name}` })),
  };
}

function makeUpdater(t, { arch = 'x64', releases = [release('1.0.0-beta.8')], file = FILE, downloads = true, showFails = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'scalemax-updates-linux-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const calls = { shown: [], opened: [], spawned: [], quit: 0 };
  const downloadsDir = path.join(base, 'Downloads');
  const updater = createUpdater({
    current: '1.0.0-beta.7', platform: 'linux', arch, dir: path.join(base, 'updates'),
    fetchImpl: async (url) => {
      const body = url === RELEASES_URL ? JSON.stringify(releases) : file;
      const res = new Response(body, { status: 200 });
      Object.defineProperty(res, 'url', { value: url === RELEASES_URL ? url : 'https://release-assets.githubusercontent.com/x' });
      return res;
    },
    openPath: async (target) => { calls.opened.push(target); return ''; },
    spawnImpl: (...args) => { calls.spawned.push(args); return { unref() {} }; },
    quit: () => { calls.quit += 1; },
    downloadsDir: downloads ? () => downloadsDir : '',
    showItem: (target) => { calls.shown.push(target); if (showFails) throw new Error('no file manager'); },
  });
  return { updater, calls, downloadsDir, updates: path.join(base, 'updates') };
}

test('the AppImage for this processor is picked (x64 is x86_64 in its name), never a .deb', () => {
  assert.equal(assetName('1.2.3', { platform: 'linux', arch: 'x64' }), 'ScaleMax-IDE-1.2.3-x86_64.AppImage');
  assert.equal(assetName('1.2.3', { platform: 'linux', arch: 'arm64' }), 'ScaleMax-IDE-1.2.3-arm64.AppImage');
  assert.equal(assetName('1.2.3', { platform: 'linux', arch: 'ia32' }), null);
  const x64 = pickRelease([release('1.0.0-beta.8')], { current: '1.0.0-beta.7', platform: 'linux', arch: 'x64' });
  assert.equal(x64.asset.name, 'ScaleMax-IDE-1.0.0-beta.8-x86_64.AppImage');
  assert.equal(x64.asset.sha256, SHA);
  assert.equal(pickRelease([release('1.0.0-beta.8')], { current: '1.0.0-beta.7', platform: 'linux', arch: 'arm64' }).asset.name, 'ScaleMax-IDE-1.0.0-beta.8-arm64.AppImage');
  // A Linux build never asks for the Mac's zip, even if told it is signed: no fallback either.
  const signed = pickRelease([release('1.0.0-beta.8')], { current: '1.0.0-beta.7', platform: 'linux', arch: 'x64', signed: true });
  assert.equal(signed.asset.name, 'ScaleMax-IDE-1.0.0-beta.8-x86_64.AppImage');
  assert.equal(signed.fallback, undefined);
  assert.equal(pickRelease([release('1.0.0-beta.8', { digest: 'none' })], { current: '1.0.0-beta.7', platform: 'linux', arch: 'x64' }).asset, null, 'no published checksum, no download');
});

test('on Linux Update now saves the checked AppImage in Downloads, not executable, and shows it', async (t) => {
  const { updater, calls, downloadsDir, updates } = makeUpdater(t);
  const found = await updater.check();
  assert.equal(found.method, 'save', 'the window knows the app stays open (src/updates-ui.js asks nothing)');
  assert.equal(found.release.size, FILE.length);
  const done = await updater.install();
  assert.equal(done.status, 'saved');
  assert.equal(done.savedAs, 'ScaleMax-IDE-1.0.0-beta.8-x86_64.AppImage');
  const saved = path.join(downloadsDir, done.savedAs);
  assert.deepEqual(fs.readFileSync(saved), FILE);
  if (process.platform !== 'win32') assert.equal(fs.statSync(saved).mode & 0o111, 0, 'nothing is made executable');
  assert.deepEqual(calls.shown, [saved]);
  assert.deepEqual(fs.readdirSync(downloadsDir), [done.savedAs], 'no partial file left');
  assert.deepEqual(fs.readdirSync(updates), [], 'moved, not copied');
  assert.deepEqual([calls.opened.length, calls.spawned.length, calls.quit], [0, 0, 0], 'nothing runs by itself and the app stays open');
  assert.equal(JSON.stringify(done).includes(downloadsDir), false, 'only the file name reaches the window');
});

test('on Linux a download that does not match is not saved; without Downloads it is shown where it is', async (t) => {
  const changed = makeUpdater(t, { file: Buffer.from('a new AppImagX') });
  const result = await changed.updater.install();
  assert.equal(result.status, 'error');
  assert.match(result.error, /does not match/);
  assert.equal(fs.existsSync(changed.downloadsDir), false);
  assert.deepEqual(changed.calls.shown, []);

  const nowhere = makeUpdater(t, { downloads: false, arch: 'arm64' });
  const kept = await nowhere.updater.install();
  assert.equal(kept.status, 'saved');
  assert.deepEqual(nowhere.calls.shown, [path.join(nowhere.updates, 'ScaleMax-IDE-1.0.0-beta.8-arm64.AppImage')]);

  const unshown = makeUpdater(t, { showFails: true });
  assert.equal((await unshown.updater.install()).status, 'saved', 'saved even when it cannot be shown');
});
