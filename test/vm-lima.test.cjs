'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lima = require('../lib/vm/lima.cjs');
const pins = require('../lib/vm/pins.cjs');
const { guestMount } = require('../lib/vm/common.cjs');
const guest = require('../lib/vm/guest.cjs');
const { fakeFetch } = require('./fixtures/vm-fetch.cjs');

const image = { file: '/data/vm/images/ubuntu.img', sha256: 'a'.repeat(64), limaArch: 'aarch64' };

test('the instance configuration: vz and virtiofs on macOS, no home, no agent, explicit mounts', () => {
  const text = lima.limaConfig({ platform: 'darwin', image, mounts: [
    { location: '/Users/me/proj', mountPoint: '/mnt/scalemax/proj-1', writable: true },
    { location: '/Users/me/proj/.git', mountPoint: '/mnt/scalemax/proj-1/.git', writable: false },
  ] });
  for (const line of ['vmType: "vz"', 'mountType: "virtiofs"', 'cpus: 2', 'memory: "2GiB"', 'disk: "20GiB"', 'arch: "aarch64"',
    `digest: "sha256:${'a'.repeat(64)}"`, 'forwardAgent: false', 'loadDotSSHPubKeys: false', 'forwardX11: false',
    'propagateProxyEnv: false', 'containerd:', '  system: false', '  user: false', 'location: "/Users/me/proj"', 'writable: true', 'writable: false']) {
    assert.ok(text.includes(line), line);
  }
  assert.doesNotMatch(text, /location: "~|location: "\/Users\/me"\n/, 'the home folder is not mounted');
  assert.equal((text.match(/- location:/g) || []).length, 3, 'the image and the two mounts, nothing else');
  assert.ok(text.indexOf('/Users/me/proj"') < text.indexOf('/Users/me/proj/.git"'), 'the Git folder goes over its folder');
  const linux = lima.limaConfig({ platform: 'linux', image: { ...image, limaArch: 'x86_64' } });
  assert.ok(linux.includes('vmType: "qemu"') && linux.includes('mountType: "9p"') && linux.includes('mounts: []'));
});

test('item 4: no guest port is forwarded to this computer', () => {
  const text = lima.limaConfig({ platform: 'darwin', image });
  const block = text.slice(text.indexOf('portForwards:'), text.indexOf('provision:'));
  for (const ip of ['127.0.0.1', '0.0.0.0']) {
    assert.ok(block.includes(`  - guestIP: "${ip}"\n    guestIPMustBeZero: false\n    guestPortRange: [1, 65535]\n    proto: "any"\n    ignore: true`), ip);
  }
  assert.doesNotMatch(block, /hostPort|hostIP/, 'no forwarding rule at all');
});

test('item 1: every boot provisions the command user and the wrapper as root', () => {
  const text = lima.limaConfig({ platform: 'linux', image: { ...image, limaArch: 'x86_64' } });
  assert.ok(text.includes('provision:\n  - mode: "system"\n    script: '));
  // Fix round 1, I4: QEMU/9p shows real ownership, so the command user keeps the host uid there;
  // on vz (virtiofs: any uid can use the share) it gets an account of its own.
  assert.ok(text.includes(JSON.stringify(guest.provisionScript({ driver: 'lima', uidMode: 'host' }))), 'the script, JSON-quoted');
  const vz = lima.limaConfig({ platform: 'darwin', image });
  assert.ok(vz.includes(JSON.stringify(guest.provisionScript({ driver: 'lima', uidMode: 'own' }))));
  assert.ok(!vz.includes('{{'), 'no template on vz');
});

test('item 12: an x64 ScaleMax under Rosetta gets the arm64 machine', (t) => {
  assert.equal(lima.machineArch({ platform: 'darwin', arch: 'x64', translated: true }), 'arm64');
  assert.equal(lima.machineArch({ platform: 'darwin', arch: 'x64', translated: false }), 'x64');
  assert.equal(lima.machineArch({ platform: 'linux', arch: 'x64', translated: true }), 'x64');
  const asked = [];
  const original = pins.limaPin;
  t.mock.method(pins, 'limaPin', (platform, arch) => { asked.push(arch); return original(platform, arch); });
  lima.createLimaDriver({ userData: '/d', platform: 'darwin', arch: 'x64', translated: true });
  assert.deepEqual(asked, ['arm64']);
  assert.equal(lima.underRosetta({ platform: 'darwin', spawnSync: () => ({ stdout: '1\n' }) }), true);
  assert.equal(lima.underRosetta({ platform: 'darwin', spawnSync: () => ({ stdout: '' }) }), false);
  assert.equal(lima.underRosetta({ platform: 'linux' }), false);
});

test('a folder name cannot change the configuration', () => {
  const location = '/Users/me/a": true\n  - location: "/"\nx';
  assert.throws(() => lima.limaConfig({ platform: 'darwin', image, mounts: [{ location, mountPoint: '/mnt/scalemax/x', writable: true }] }), { code: 'VM_BAD_FOLDER' });
  const quoted = lima.limaConfig({ platform: 'darwin', image, mounts: [{ location: '/Users/me/a "b" \\ c: #d', mountPoint: '/mnt/scalemax/a-1', writable: true }] });
  assert.ok(quoted.includes('location: "/Users/me/a \\"b\\" \\\\ c: #d"'));
  assert.throws(() => lima.limaConfig({ platform: 'darwin', image, mounts: [{ location: '/x', mountPoint: '/home/me', writable: true }] }), { code: 'VM_BAD_FOLDER' });
  assert.throws(() => lima.limaConfig({ platform: 'darwin', image: { ...image, sha256: pins.PLACEHOLDER } }), { code: 'VM_PIN_UNVERIFIED' });
});

// Lima is the machine of macOS and Linux (Windows has WSL, lib/vm/wsl.cjs): its paths are POSIX.
const limaHost = { skip: process.platform === 'win32' && 'Lima runs on macOS and Linux only (Windows uses WSL); its paths are POSIX' };

test('limactl arguments are arrays; a command reaches the guest as one argument', limaHost, () => {
  assert.deepEqual(lima.args.create('/d/cowork.yaml'), ['start', '--tty=false', '--name=cowork', '/d/cowork.yaml']);
  assert.deepEqual(lima.args.start(), ['start', '--tty=false', 'cowork']);
  assert.deepEqual(lima.args.stop(), ['stop', 'cowork']);
  assert.deepEqual(lima.args.remove(), ['delete', '--force', 'cowork']);
  const driver = lima.createLimaDriver({ userData: '/data', platform: 'darwin', arch: 'arm64', translated: false });
  const share = guestMount('/Users/me/p');
  const line = driver.commandLine({ share, command: 'npm test; echo "$HOME"', mode: 'closed', network: false });
  assert.equal(line.file, '/data/tools/lima/2.3.0/bin/limactl');
  // Item 1: Lima's user only starts the root wrapper (sudo -n), which drops to cowork itself.
  assert.deepEqual(line.args, ['shell', '--workdir=/', 'cowork', 'sudo', '-n', '--', guest.RUN_PATH, share, 'npm test; echo "$HOME"', 'closed', 'off', 'none']);
  assert.equal(line.env.LIMA_HOME, '/data/vm/lima');
  assert.throws(() => driver.commandLine({ share: '/Users/me/p', command: 'ls' }), { code: 'VM_BAD_FOLDER' });
});

test('limactl gets no SSH agent, tokens or other variables of the user', () => {
  const env = lima.limaEnv({ limaHome: '/d/vm/lima', home: '/Users/me', env: { PATH: '/opt/homebrew/bin', SSH_AUTH_SOCK: '/tmp/agent', GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'y', LANG: 'en_US.UTF-8', LIMA_INSTANCE: 'other' } });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'LIMA_HOME', 'PATH']);
  assert.ok(env.PATH.startsWith('/opt/homebrew/bin:') && env.PATH.includes('/usr/bin'));
});

test('paths and sockets: everything under the app data, and too-long data paths are refused', limaHost, () => {
  const where = lima.limaPaths('/data');
  assert.equal(where.limaHome, '/data/vm/lima');
  assert.equal(where.toolDir, `/data/tools/lima/${pins.LIMA.version}`);
  assert.equal(lima.socketPathOk('/Users/me/Library/Application Support/ScaleMax IDE/vm/lima', 'darwin'), true);
  assert.equal(lima.socketPathOk(`/Users/${'x'.repeat(60)}/Library/Application Support/ScaleMax IDE/vm/lima`, 'darwin'), false);
  // Item 3: what Lima really says, canned.
  assert.equal(lima.parseList('{"name":"other","status":"Running"}\n{"name":"cowork","status":"Stopped"}\n'), 'stopped');
  assert.equal(lima.parseList('{"name":"cowork","status":"Running","dir":"/d/vm/lima/cowork"}\n'), 'running');
  assert.equal(lima.parseList('[{"name":"cowork","status":"Broken"}]'), 'unknown');
  assert.equal(lima.parseList('{"name":"other","status":"Running"}'), 'missing');
  assert.equal(lima.parseList(''), 'missing');
  assert.equal(lima.parseList('garbage'), 'unknown');
});

function tempData(t) {
  // Short: Lima's sockets must fit (socketPathOk).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'smL-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

// limactl and tar stand-ins: tar "unpacks" by writing bin/limactl; limactl answers --version.
function fakeRun(calls, { version = pins.LIMA.version, unpack = true, startCode = 0 } = {}) {
  return async (file, argv, options = {}) => {
    calls.push({ file, argv, env: options.env });
    if (file.endsWith('tar')) {
      if (unpack) {
        const out = argv[argv.indexOf('-C') + 1];
        fs.mkdirSync(path.join(out, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(out, 'bin', 'limactl'), '#!/bin/sh\n', { mode: 0o755 });
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    if (argv[0] === '--version') return { code: 0, stdout: `limactl version ${version}\n`, stderr: '' };
    if (argv[0] === 'start') return { code: startCode, stdout: '', stderr: startCode ? 'Virtualization.framework error' : '' };
    return { code: 0, stdout: '', stderr: '' };
  };
}

function driverWith(t, { limaBody = 'lima-tarball', imageBody = 'ubuntu-image', limaSha, imageSha, run, calls = [] } = {}) {
  const userData = tempData(t);
  const limaPin = { ...pins.limaPin('darwin', 'arm64'), sha256: limaSha ?? sha(limaBody) };
  const imagePin = { ...pins.imagePin('arm64'), sha256: imageSha ?? sha(imageBody) };
  const limaUrl = pins.pinUrl(pins.LIMA, limaPin);
  const imageUrl = pins.pinUrl(pins.UBUNTU_IMAGE, imagePin);
  const seen = [];
  const fetchImpl = fakeFetch({ [limaUrl]: { status: 200, body: limaBody }, [imageUrl]: { status: 200, body: imageBody } }, seen);
  // The pins of this test, in place of the real ones (same names and addresses).
  t.mock.method(pins, 'limaPin', () => limaPin);
  t.mock.method(pins, 'imagePin', () => imagePin);
  const io = { ...fs, existsSync: (file) => (file === '/usr/bin/tar' ? true : fs.existsSync(file)) };
  const driver = lima.createLimaDriver({ userData, platform: 'darwin', arch: 'arm64', translated: false, fetchImpl, run: run || fakeRun(calls), io, osRelease: '23.0.0' });
  return { driver, userData, seen, calls };
}

test('set-up downloads, verifies, unpacks and only then runs limactl', async (t) => {
  const calls = [];
  const { driver, userData, seen } = driverWith(t, { calls });
  assert.equal(driver.installed(), false);
  assert.ok(driver.downloadBytes() > 600 * 1024 * 1024);
  const phases = [];
  await driver.install({ onProgress: (p) => phases.push(p.phase) });
  assert.equal(driver.installed(), true);
  assert.equal(driver.downloadBytes(), 0);
  assert.equal(seen.length, 2);
  assert.deepEqual(calls.map((c) => [path.basename(c.file), c.argv[0]]), [['tar', '-xzf'], ['limactl', '--version']], 'tar before limactl, limactl only for its version');
  assert.ok(fs.existsSync(path.join(userData, 'tools', 'lima', pins.LIMA.version, 'bin', 'limactl')));
  assert.ok(phases.includes('downloading-lima') && phases.includes('downloading-image') && phases.at(-1) === 'ready');
  // Nothing again the second time.
  await driver.install();
  assert.equal(seen.length, 2);
});

test('a checksum mismatch installs nothing and runs nothing', async (t) => {
  const calls = [];
  const { driver, userData } = driverWith(t, { calls, limaSha: 'b'.repeat(64) });
  await assert.rejects(driver.install(), { code: 'VM_CHECKSUM_MISMATCH' });
  assert.equal(calls.length, 0, 'neither tar nor limactl ran');
  assert.equal(driver.installed(), false);
  assert.equal(fs.existsSync(path.join(userData, 'tools', 'lima', pins.LIMA.version)), false);
});

test('a placeholder pin refuses before any download', async (t) => {
  const calls = [];
  const { driver, seen } = driverWith(t, { calls, imageSha: pins.PLACEHOLDER });
  await assert.rejects(driver.install(), (error) => error.code === 'VM_PIN_UNVERIFIED' && /placeholder/.test(error.message));
  assert.equal(seen.length, 0);
  assert.equal(calls.length, 0);
});

test('a downloaded limactl of another version is not installed', async (t) => {
  const calls = [];
  const { driver } = driverWith(t, { calls, run: fakeRun(calls, { version: '9.9.9' }) });
  await assert.rejects(driver.install(), { code: 'VM_INSTALL_FAILED' });
  assert.equal(driver.installed(), false);
});

test('start makes the instance from the generated file, later rewrites its lima.yaml', async (t) => {
  const calls = [];
  const { driver, userData } = driverWith(t, { calls });
  await driver.install();
  calls.length = 0;
  const mounts = [{ location: '/Users/me/p', mountPoint: guestMount('/Users/me/p'), writable: true }];
  await driver.start({ mounts });
  assert.deepEqual(calls[0].argv.slice(0, 3), ['start', '--tty=false', '--name=cowork']);
  assert.equal(calls[0].env.LIMA_HOME, path.join(userData, 'vm', 'lima'));
  assert.equal(fs.existsSync(path.join(userData, 'vm', 'lima', 'cowork.yaml')), false, 'the first file is not left behind');
  fs.mkdirSync(path.join(userData, 'vm', 'lima', 'cowork'), { recursive: true });
  await driver.start({ mounts: [...mounts, { location: '/Users/me/q', mountPoint: guestMount('/Users/me/q'), writable: true }] });
  assert.deepEqual(calls[1].argv, ['start', '--tty=false', 'cowork']);
  const written = fs.readFileSync(path.join(userData, 'vm', 'lima', 'cowork', 'lima.yaml'), 'utf8');
  assert.ok(written.includes('"/Users/me/q"'));
});

test('a failed start is explained in plain words', async (t) => {
  const calls = [];
  const { driver } = driverWith(t, { calls, run: fakeRun(calls, { startCode: 1 }) });
  await driver.install();
  await assert.rejects(driver.start({ mounts: [] }), (error) => error.code === 'VM_START_FAILED' && /macOS 13/.test(error.message));
});

test('remove deletes the instance, images and Lima', async (t) => {
  const calls = [];
  const { driver, userData } = driverWith(t, { calls });
  await driver.install();
  fs.mkdirSync(path.join(userData, 'vm', 'lima', 'cowork'), { recursive: true });
  await driver.remove();
  assert.ok(calls.some((c) => c.argv[0] === 'delete'));
  assert.equal(fs.existsSync(path.join(userData, 'vm')), false);
  assert.equal(fs.existsSync(path.join(userData, 'tools', 'lima')), false);
  assert.equal(driver.installed(), false);
});

test('Lima is not offered where it cannot run', async () => {
  assert.equal((await lima.createLimaDriver({ userData: '/d', platform: 'darwin', arch: 'arm64', osRelease: '21.6.0' }).available()).ok, false);
  assert.equal((await lima.createLimaDriver({ userData: '/d', platform: 'darwin', arch: 'ia32' }).available()).ok, false);
  const noQemu = await lima.createLimaDriver({ userData: '/d', platform: 'linux', arch: 'x64', io: { ...fs, existsSync: () => false, lstatSync: () => { throw new Error('no'); } } }).available();
  assert.equal(noQemu.ok, false);
  assert.match(noQemu.reason, /QEMU/);
});
