'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const wsl = require('../lib/vm/wsl.cjs');
const { guestMount, mountPlan } = require('../lib/vm/common.cjs');
const guest = require('../lib/vm/guest.cjs');

const userData = 'C:\\Users\\me\\AppData\\Roaming\\ScaleMax IDE';
const env = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32', GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'y', SSH_AUTH_SOCK: 'z', WSLENV: 'GITHUB_TOKEN/u' };

test('wsl.conf turns off drive automount and Windows interop, and the default user is not root', () => {
  const lines = wsl.WSL_CONF.split('\n');
  const section = (name) => lines.slice(lines.indexOf(`[${name}]`) + 1, lines.indexOf('', lines.indexOf(`[${name}]`)));
  assert.deepEqual(section('automount'), ['enabled = false', 'mountFsTab = false']);
  assert.deepEqual(section('interop'), ['enabled = false', 'appendWindowsPath = false']);
  assert.deepEqual(section('user'), [`default = ${wsl.USER}`]);
  assert.notEqual(wsl.USER, 'root');
});

test('no Windows variable crosses into Linux: WSLENV is empty, tokens are not passed to wsl.exe', () => {
  const out = wsl.wslEnv(env);
  assert.equal(out.WSLENV, '');
  assert.equal(out.WSL_UTF8, '1');
  for (const key of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'SSH_AUTH_SOCK']) assert.equal(out[key], undefined, key);
  assert.equal(wsl.wslExe(env), 'C:\\Windows\\System32\\wsl.exe');
  assert.equal(wsl.wslExe({ SystemRoot: 'evil' }), 'C:\\Windows\\System32\\wsl.exe');
});

test('wsl.exe arguments are arrays: import as WSL 2, root only for set-up and mounts', () => {
  assert.deepEqual(wsl.args.import('C:\\d\\vm\\wsl', 'C:\\d\\vm\\images\\u.wsl'), ['--import', wsl.DISTRO, 'C:\\d\\vm\\wsl', 'C:\\d\\vm\\images\\u.wsl', '--version', '2']);
  assert.deepEqual(wsl.args.mount('C:\\Users\\me\\My Project', '/mnt/scalemax/p-1'), ['-d', wsl.DISTRO, '-u', 'root', '--exec', '/bin/mount', '-t', 'drvfs', '-o', 'uid=1000,gid=1000,metadata', '--', 'C:\\Users\\me\\My Project', '/mnt/scalemax/p-1']);
  assert.deepEqual(wsl.args.unmount('/mnt/scalemax/p-1').slice(-4), ['/bin/umount', '--lazy', '--', '/mnt/scalemax/p-1']);
  assert.deepEqual(wsl.args.provision(), ['-d', wsl.DISTRO, '-u', 'root', '--exec', '/bin/bash', '-s'], 'the script comes on stdin');
  assert.deepEqual(wsl.args.listRunning(), ['--list', '--running', '--quiet']);
});

test('item 3: the real state from wsl --list --running / --list, canned', () => {
  const utf16 = (text) => text.split('').join('\0');
  assert.equal(wsl.realState(utf16('ScaleMax-Cowork\r\nUbuntu\r\n'), 'Ubuntu\nScaleMax-Cowork\n'), 'running');
  assert.equal(wsl.realState('Ubuntu\n', utf16('Ubuntu\r\nScaleMax-Cowork\r\n')), 'stopped');
  assert.equal(wsl.realState('', 'Ubuntu\n'), 'missing');
  assert.equal(wsl.realState('ScaleMax-Cowork-old\n', 'ScaleMax-Cowork-old\n'), 'missing', 'the exact name only');
});

test('the distribution list is read in UTF-16 or UTF-8', () => {
  const listing = '  NAME              STATE           VERSION\n* Ubuntu            Stopped         2\n  ScaleMax-Cowork   Running         2\n';
  assert.equal(wsl.parseList(listing), 'Running');
  assert.equal(wsl.parseList(listing.split('').join('\0')), 'Running', 'UTF-16 read as bytes');
  assert.equal(wsl.parseList('  NAME STATE\n  Ubuntu Running\n'), null);
});

function fakeRun(calls, answers = {}) {
  return async (file, argv, options = {}) => {
    calls.push({ file, argv, input: options.input ?? null, env: options.env });
    const key = argv.includes('--exec') ? argv[argv.indexOf('--exec') + 1] : argv[0];
    const answer = answers[key];
    return typeof answer === 'function' ? answer(argv) : answer || { code: 0, stdout: '', stderr: '' };
  };
}
const stubIo = (files = {}) => ({
  existsSync: (file) => file in files || file.endsWith('wsl.exe'),
  readFileSync: (file) => { if (file in files) return files[file]; throw new Error('missing'); },
  writeFileSync: (file, text) => { files[file] = text; },
  mkdirSync: () => {}, rmSync: (file) => { delete files[file]; },
});

test('WSL missing is explained in plain words', async () => {
  const calls = [];
  const driver = wsl.createWslDriver({ userData, env, arch: 'x64', run: fakeRun(calls, { '--version': { code: 1, stdout: 'WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED', stderr: '' } }), io: stubIo() });
  const result = await driver.available();
  assert.equal(result.ok, false);
  assert.match(result.reason, /wsl --install/);
  const gone = wsl.createWslDriver({ userData, env, arch: 'x64', io: { ...stubIo(), existsSync: () => false } });
  assert.match((await gone.available()).reason, /WSL 2 is not installed/);
  assert.match((await wsl.createWslDriver({ userData, env, arch: 'arm64', io: stubIo() }).available()).reason, /no pinned WSL image/);
});

test('item 1: the default user is cowork, not root, and wsl.conf says so', () => {
  assert.equal(wsl.USER, 'cowork');
  assert.ok(wsl.WSL_CONF.includes('[user]\ndefault = cowork\n'));
});

test('mounts: task folders by drvfs (root), each once, and idle ones unmounted; commands start the root wrapper', async () => {
  const calls = [];
  const files = { [`${userData}\\vm\\wsl\\.scalemax-verified`]: JSON.stringify({ sha256: require('../lib/vm/pins.cjs').wslPin('x64').sha256 }) };
  const driver = wsl.createWslDriver({ userData, env, arch: 'x64', run: fakeRun(calls, { '/usr/bin/mountpoint': { code: 1, stdout: '', stderr: '' } }), io: stubIo(files) });
  assert.equal(driver.installed(), true);
  const root = 'C:\\Users\\me\\proj';
  const plan = mountPlan([root]);
  await driver.start({ mounts: plan });
  const programs = calls.map((c) => c.argv[c.argv.indexOf('--exec') + 1]);
  assert.deepEqual(programs, ['/bin/true', '/bin/bash', '/bin/mkdir', '/usr/bin/mountpoint', '/bin/mount']);
  assert.equal(calls[1].input, guest.provisionScript({ driver: 'wsl' }), 'the set-up runs at every start, from stdin');
  assert.ok(calls.every((c) => c.env.WSLENV === ''));
  assert.ok(calls.slice(1).every((c) => c.argv.includes('root')), 'mounts are made by root, never by the command user');
  calls.length = 0;
  await driver.addMounts(plan);
  assert.equal(calls.length, 0, 'already mounted');
  await assert.rejects(driver.addMounts([{ location: root, mountPoint: `${guestMount(root)}/.git`, writable: false }]), { code: 'VM_BAD_FOLDER' }, 'no read-only sub-mounts any more');
  calls.length = 0;
  await driver.removeMounts(plan);
  assert.deepEqual(calls.map((c) => c.argv.slice(-4)), [['/bin/umount', '--lazy', '--', guestMount(root)]]);
  const line = driver.commandLine({ share: guestMount(root), command: 'dir & del *', mode: 'pipe', network: true });
  assert.equal(line.file, 'C:\\Windows\\System32\\wsl.exe');
  assert.deepEqual(line.args, ['-d', wsl.DISTRO, '-u', 'root', '--cd', '/', '--exec', guest.RUN_PATH, guestMount(root), 'dir & del *', 'pipe', 'on']);
  assert.equal(line.env.WSLENV, '');
});
