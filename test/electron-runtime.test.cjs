'use strict';
// build/electron-runtime.cjs against Electron 45's own installer (final review F2 I5).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectRuntime, executableFor, installPlatform, PLATFORM_PATHS } = require('../build/electron-runtime.cjs');

// A node_modules/electron as Electron 45's install.js leaves it.
function runtime(t, { platform, pathText = executableFor(platform), version = '45.5.0', distVersion = `v${version}` } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'node_modules', 'electron');
  const put = (relative, text = 'x') => { fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true }); fs.writeFileSync(path.join(dir, relative), text); };
  put('package.json', JSON.stringify({ version }));
  if (pathText !== null) put('path.txt', pathText);
  put('dist/version', distVersion);
  put(`dist/${executableFor(platform)}`);
  if (platform === 'darwin' || platform === 'mas') {
    put('dist/Electron.app/Contents/Info.plist');
    put('dist/Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework');
  }
  return root;
}

test('F2 I5: the check accepts exactly what Electron 45.5.0\'s installer writes, per platform', (t) => {
  // getPlatformPath() of electron@45.5.0's install.js (read 2026-11-29).
  assert.deepEqual({ ...PLATFORM_PATHS }, {
    darwin: 'Electron.app/Contents/MacOS/Electron', mas: 'Electron.app/Contents/MacOS/Electron',
    win32: 'electron.exe', linux: 'electron', freebsd: 'electron', openbsd: 'electron',
  });
  for (const platform of ['darwin', 'win32', 'linux', 'mas']) {
    const result = inspectRuntime(runtime(t, { platform }), fs, platform);
    assert.equal(result.ready, true, `${platform}: ${result.issues.join('; ')}`);
  }
  // path.txt with a newline, a missing one, another version's dist: not complete.
  assert.equal(inspectRuntime(runtime(t, { platform: 'linux', pathText: 'electron\n' }), fs, 'linux').ready, false);
  assert.equal(inspectRuntime(runtime(t, { platform: 'linux', pathText: null }), fs, 'linux').ready, false);
  assert.equal(inspectRuntime(runtime(t, { platform: 'linux', distVersion: 'v33.4.11' }), fs, 'linux').ready, false);
  // The platform install.js would use: its two variables first, as there.
  assert.equal(installPlatform({ ELECTRON_INSTALL_PLATFORM: 'mas' }, 'darwin'), 'mas');
  assert.equal(installPlatform({ npm_config_platform: 'linux' }, 'darwin'), 'linux');
  assert.equal(installPlatform({}, 'win32'), 'win32');
});

// On the first CI run node_modules holds the real Electron 45 package: its installer must still
// write what the check expects. (Skipped where node_modules has an older Electron.)
const installed = path.join(__dirname, '..', 'node_modules', 'electron');
let major = 0;
try { major = Number(JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8')).version.split('.')[0]); } catch { /* none */ }
test('F2 I5: the installed Electron installer writes the paths the check expects', { skip: major < 45 && 'needs node_modules/electron 45 or later' }, () => {
  const source = fs.readFileSync(path.join(installed, 'install.js'), 'utf8');
  const body = source.slice(source.indexOf('function getPlatformPath'));
  for (const [platform, expected] of Object.entries(PLATFORM_PATHS)) {
    const match = new RegExp(`case '${platform}':[\\s\\S]*?return '([^']+)'`).exec(body);
    assert.ok(match, `install.js has a case for ${platform}`);
    assert.equal(match[1], expected, platform);
  }
  assert.match(source, /writeFile\(path\.join\(__dirname, 'path\.txt'\), platformPath\)/, 'path.txt is the bare path');
  assert.match(source, /'dist', 'version'\)/, 'dist/version is read as before');
});
