'use strict';
// The WSL driver of the Cowork virtual machine (Windows). WSL 2 runs Linux distributions in a
// light virtual machine. ScaleMax imports a distribution of its own, "ScaleMax-Cowork":
//
//   - from a pinned Ubuntu WSL image (lib/vm/pins.cjs), downloaded from allowlisted hosts and
//     imported only after its SHA-256 matched, into <userData>\vm\wsl;
//   - its /etc/wsl.conf turns off drive automount (C:\ is not in /mnt/c) and Windows interop
//     (nothing in it can start a Windows program, nor reads the Windows PATH), and no Windows
//     environment crosses (WSLENV is empty for every call);
//   - its default user is "cowork" (uid 1000, no sudo, in no admin group), never root;
//   - root runs only the set-up (lib/vm/guest.cjs PROVISION, at every start) and the mounts: task
//     folders by drvfs at /mnt/scalemax/<name>-<hash> (at most MAX_FOLDERS, idle ones unmounted),
//     and each command's own namespaces (lib/vm/guest.cjs RUNNER), which then drops to cowork;
//   - WSL's localhost forwarding is a setting of the whole WSL machine (%UserProfile%\.wslconfig),
//     not of one distribution, so ScaleMax leaves it as the user has it: a server a command starts
//     in WSL may be reachable on this computer's localhost (see the Task 8 report).
// WSL 2 shares one kernel among the user's distributions; this one sees none of their files, but
// the isolation is the distribution's, not a machine of its own.
const fs = require('node:fs');
const path = require('node:path');
const pins = require('./pins.cjs');
const { downloadVerified } = require('./download.cjs');
const { runProcess } = require('./process.cjs');
const { VmError, explain, mountablePath } = require('./common.cjs');
const guest = require('./guest.cjs');

const DISTRO = 'ScaleMax-Cowork';
const USER = 'cowork';
const UID = 1000;
const VERIFIED_FILE = '.scalemax-verified';

const WSL_CONF = [
  '# Written by ScaleMax IDE (lib/vm/wsl.cjs).',
  '[automount]',
  'enabled = false',
  'mountFsTab = false',
  '',
  '[interop]',
  'enabled = false',
  'appendWindowsPath = false',
  '',
  '[user]',
  `default = ${USER}`,
  '',
  '[boot]',
  'systemd = false',
  '',
].join('\n');

function wslExe(env = process.env) {
  const root = typeof env.SystemRoot === 'string' && /^[A-Za-z]:\\/.test(env.SystemRoot) ? env.SystemRoot : 'C:\\Windows';
  return path.win32.join(root, 'System32', 'wsl.exe');
}

function wslPaths(userData) {
  return {
    installDir: path.win32.join(userData, 'vm', 'wsl'),
    imageDir: path.win32.join(userData, 'vm', 'images'),
  };
}

/** Only what wsl.exe needs; WSLENV empty so no Windows variable reaches Linux. */
function wslEnv(env = process.env) {
  const out = { WSLENV: '', WSL_UTF8: '1' };
  for (const key of ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATH', 'Path']) {
    if (typeof env[key] === 'string') out[key] = env[key];
  }
  return out;
}

const asRoot = (argv) => ['-d', DISTRO, '-u', 'root', '--exec', ...argv];
const args = {
  version: () => ['--version'],
  list: () => ['--list', '--verbose'],
  import: (installDir, file) => ['--import', DISTRO, installDir, file, '--version', '2'],
  terminate: () => ['--terminate', DISTRO],
  unregister: () => ['--unregister', DISTRO],
  listRunning: () => ['--list', '--running', '--quiet'],
  listAll: () => ['--list', '--quiet'],
  writeConf: () => asRoot(['/usr/bin/tee', '/etc/wsl.conf']),
  // The set-up script comes on standard input, never as a command line.
  provision: () => asRoot(['/bin/bash', '-s']),
  boot: () => asRoot(['/bin/true']),
  mkdir: (dir) => asRoot(['/bin/mkdir', '-p', '--', dir]),
  mounted: (dir) => asRoot(['/usr/bin/mountpoint', '-q', '--', dir]),
  mount: (winPath, dir) => asRoot(['/bin/mount', '-t', 'drvfs', '-o', `uid=${UID},gid=${UID},metadata`, '--', winPath, dir]),
  unmount: (dir) => asRoot(['/bin/umount', '--lazy', '--', dir]),
  // The wrapper starts as root and drops to cowork itself.
  run: (runArgv) => ['-d', DISTRO, '-u', 'root', '--cd', '/', '--exec', ...runArgv],
};

/** Whether `wsl --list --verbose` shows the distribution, and its state ('Running', 'Stopped'). */
function parseList(stdout) {
  for (const raw of String(stdout || '').replace(/\0/g, '').split(/\r?\n/)) {
    const parts = raw.replace(/^\s*\*?\s*/, '').trim().split(/\s+/);
    if (parts[0] === DISTRO) return parts[1] || 'Unknown';
  }
  return null;
}

/** The names `wsl --list --quiet` prints (UTF-16 or UTF-8). */
function listedNames(stdout) {
  return String(stdout || '').replace(/\0/g, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** 'running', 'stopped', 'missing' from `--list --running --quiet` and `--list --quiet`. */
function realState(running, all) {
  if (listedNames(running).includes(DISTRO)) return 'running';
  return listedNames(all).includes(DISTRO) ? 'stopped' : 'missing';
}

/** What a failed `wsl --version` means, in plain words. */
function missingReason(result) {
  if (!result) return explain('not installed');
  return explain(`${result.stdout || ''}\n${result.stderr || ''}`, 'WSL 2 is not ready on this computer. Open PowerShell as administrator, run wsl --install, restart Windows, and try again.');
}

function createWslDriver({ userData, env = process.env, arch = process.arch, fetchImpl = fetch, spawnImpl, run = runProcess, io = fs } = {}) {
  if (typeof userData !== 'string' || !path.win32.isAbsolute(userData)) throw new TypeError('userData is required.');
  const where = wslPaths(userData);
  const pin = pins.wslPin(arch);
  const exe = wslExe(env);
  const exec = (argv, options = {}) => run(exe, argv, { spawnImpl, env: wslEnv(env), timeoutMs: 120_000, ...options });
  const mounted = new Set();

  function marker() {
    try { return JSON.parse(io.readFileSync(path.win32.join(where.installDir, VERIFIED_FILE), 'utf8')); } catch { return null; }
  }
  function installed() {
    return Boolean(pin && marker()?.sha256 === pin.sha256);
  }

  async function available() {
    if (!pin) return { ok: false, reason: `There is no pinned WSL image for this processor (${arch}).` };
    if (!io.existsSync(exe)) return { ok: false, reason: missingReason(null) };
    const result = await exec(args.version(), { timeoutMs: 30_000 }).catch(() => null);
    if (!result || result.code !== 0) return { ok: false, reason: missingReason(result) };
    return { ok: true, reason: '' };
  }

  function downloadBytes() {
    return installed() || !pin ? 0 : pin.bytes;
  }

  async function install({ onProgress = () => {}, signal = null } = {}) {
    const ok = await available();
    if (!ok.ok) throw new VmError(ok.reason, 'VM_UNAVAILABLE');
    pins.checkPin(pin, 'the Ubuntu WSL image');
    const file = path.win32.join(where.imageDir, pin.name);
    const total = pin.bytes;
    onProgress({ phase: 'downloading-image', received: 0, total });
    await downloadVerified({ url: pins.pinUrl(pins.WSL_IMAGE, pin), file, pin, maxBytes: pins.WSL_IMAGE.maxBytes, fetchImpl, signal, io, onProgress: (p) => onProgress({ phase: 'downloading-image', received: p.received, total }) });
    onProgress({ phase: 'importing', received: total, total });
    // A half-made distribution from an earlier try goes first.
    if (parseList((await exec(args.list()).catch(() => ({}))).stdout)) await exec(args.unregister()).catch(() => {});
    io.mkdirSync(where.installDir, { recursive: true });
    try {
      const imported = await exec(args.import(where.installDir, file), { timeoutMs: 15 * 60 * 1000, signal });
      if (imported.code !== 0) throw new VmError(explain(`${imported.stdout}\n${imported.stderr}`, 'WSL could not import the Ubuntu image.'), 'VM_INSTALL_FAILED');
      const conf = await exec(args.writeConf(), { input: WSL_CONF });
      const prepared = await exec(args.provision(), { input: guest.provisionScript({ driver: 'wsl' }) });
      if (conf.code !== 0 || prepared.code !== 0) throw new VmError('The WSL distribution could not be prepared.', 'VM_INSTALL_FAILED');
      // wsl.conf applies from the next start.
      await exec(args.terminate()).catch(() => {});
      io.writeFileSync(path.win32.join(where.installDir, VERIFIED_FILE), JSON.stringify({ name: pin.name, sha256: pin.sha256 }));
    } catch (error) {
      await exec(args.unregister()).catch(() => {});
      throw error;
    } finally {
      io.rmSync(file, { force: true });
    }
    onProgress({ phase: 'ready', received: total, total });
  }

  /** What WSL says the distribution does: 'running', 'stopped', 'missing' or 'unknown'. */
  async function status() {
    const running = await exec(args.listRunning(), { timeoutMs: 30_000 }).catch(() => null);
    const all = await exec(args.listAll(), { timeoutMs: 30_000 }).catch(() => null);
    if (!all || all.code !== 0) return 'unknown';
    // --running fails when nothing runs at all.
    return realState(running && running.code === 0 ? running.stdout : '', all.stdout);
  }

  async function rootRun(argv, what) {
    const result = await exec(argv);
    if (result.code !== 0) throw new VmError(explain(`${result.stdout}\n${result.stderr}`, `The virtual machine could not ${what}.`), 'VM_START_FAILED');
    return result;
  }

  /** Adds task folders while the distribution runs (WSL can, so no restart). */
  async function addMounts(list) {
    for (const mount of list) {
      if (mounted.has(mount.mountPoint)) continue;
      if (!mount.writable || !mountablePath(mount.location) || !/^\/mnt\/scalemax\/[a-z0-9._-]+$/.test(mount.mountPoint)) throw new VmError('That folder cannot be shared with the virtual machine.', 'VM_BAD_FOLDER');
      await rootRun(args.mkdir(mount.mountPoint), 'share the folder');
      const already = await exec(args.mounted(mount.mountPoint));
      if (already.code !== 0) await rootRun(args.mount(mount.location, mount.mountPoint), 'share the folder');
      mounted.add(mount.mountPoint);
    }
  }

  /** Unmounts task folders no longer needed. */
  async function removeMounts(list) {
    for (const mount of list) {
      if (!/^\/mnt\/scalemax\/[a-z0-9._-]+$/.test(mount.mountPoint)) continue;
      await exec(args.unmount(mount.mountPoint)).catch(() => {});
      mounted.delete(mount.mountPoint);
    }
  }

  async function start({ mounts = [], signal = null } = {}) {
    if (!installed()) throw new VmError('The virtual machine is not set up yet.', 'VM_NOT_SET_UP');
    mounted.clear();
    await rootRun(args.boot(), 'start');
    // Every start: the command user, the wrapper and the firewall (idempotent).
    const prepared = await exec(args.provision(), { input: guest.provisionScript({ driver: 'wsl' }), signal });
    if (prepared.code !== 0) throw new VmError(explain(`${prepared.stdout}\n${prepared.stderr}`, 'The virtual machine could not be prepared.'), 'VM_START_FAILED');
    await addMounts(mounts);
  }

  async function stop({ detached = false } = {}) {
    mounted.clear();
    if (!installed()) return;
    await exec(args.terminate(), detached ? { detached: true } : {}).catch(() => {});
  }

  async function remove() {
    mounted.clear();
    await exec(args.unregister()).catch(() => {});
    io.rmSync(path.win32.join(userData, 'vm'), { recursive: true, force: true });
  }

  function commandLine({ share, command, mode = 'closed', network = true, protect = [] }) {
    return { file: exe, args: args.run(guest.runArgs({ share, command, mode, network, protect })), env: wslEnv(env) };
  }

  return {
    name: 'wsl', liveMounts: true, paths: where,
    available, installed, downloadBytes, install, status, start, addMounts, removeMounts, stop, remove, commandLine,
  };
}

module.exports = { createWslDriver, wslEnv, wslExe, wslPaths, parseList, listedNames, realState, args, WSL_CONF, DISTRO, USER };
