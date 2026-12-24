'use strict';
// The Lima driver of the virtual machine (macOS and Linux hosts). Lima (lima-vm.io) is a
// small program, limactl, that runs one Linux virtual machine: Apple's Virtualization framework
// (vz, shared folders over virtiofs) on macOS, QEMU (9p) on Linux.
//
//   - limactl comes from a pinned official release (lib/vm/pins.cjs) in
//     <userData>/tools/lima/<version>/, downloaded from allowlisted hosts and unpacked only after
//     its SHA-256 matched; it is first run (limactl --version) after that.
//   - The Ubuntu cloud image is pinned and verified the same way, and its digest is written into
//     the configuration too, so Lima checks it again when it makes the disk.
//   - LIMA_HOME is <userData>/vm/lima: the machine, its SSH key and sockets are ScaleMax's alone
//     (the host sandbox keeps commands out of that folder).
//   - One instance, "cowork", from a configuration generated here (limaConfig): 2 CPUs, 2 GiB,
//     20 GiB; the host home is not mounted (the mount list is explicit), no SSH agent or X11
//     forwarding, the host's ~/.ssh keys are not copied in, proxies are not passed on, no
//     containerd. Only the folders of the chats that use it are mounted, writable (each command's wrapper
//     makes their .git entries read-only for it). Lima reads the list when it starts, so a
//     changed list is written into the stopped instance's lima.yaml and needs a restart
//     (lib/vm/index.cjs decides when).
//   - Every boot runs lib/vm/guest.cjs PROVISION as root: the command user "cowork" (no sudo; on
//     vz an account of its own, on QEMU/9p the host uid),
//     the per-command wrapper, the firewall. No guest port is forwarded to this computer
//     (portForwards ignore everything), so nothing in the machine can take a localhost port here.
//   - Commands: limactl shell cowork sudo -n <wrapper> <folder> <command> …, an argument array
//     (Lima quotes each argument for the guest), with no host environment passed on. The wrapper
//     (root) gives the command namespaces of its own and drops to the unprivileged user.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pins = require('./pins.cjs');
const { downloadVerified } = require('./download.cjs');
const { runProcess } = require('./process.cjs');
const { VmError, explain, mountablePath } = require('./common.cjs');
const guest = require('./guest.cjs');

const INSTANCE = 'cowork';
const RESOURCES = Object.freeze({ cpus: 2, memory: '2GiB', disk: '20GiB' });
// A Unix socket path may be at most 104 bytes on macOS (108 on Linux); ssh adds a random suffix
// of up to 17 characters to its control socket in the instance folder.
const SOCKET_LIMIT = { darwin: 103, linux: 107 };
const SOCKET_SUFFIX = `/${INSTANCE}/ssh.sock.XXXXXXXXXXXXXXXXX`.length;
const START_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_TIMEOUT_MS = 2 * 60 * 1000;
const TAR = { darwin: ['/usr/bin/tar'], linux: ['/usr/bin/tar', '/bin/tar'] };
const QEMU_DIRS = ['/usr/bin', '/usr/local/bin', '/usr/libexec', '/bin'];
const QEMU_SYSTEM = { x64: 'qemu-system-x86_64', arm64: 'qemu-system-aarch64' };
const VERIFIED_FILE = '.scalemax-verified';

const q = (value) => JSON.stringify(String(value));

/**
 * The processor the machine is for: the real one. An x64 build of ScaleMax under Rosetta on Apple
 * silicon (`translated`) still gets the arm64 Lima and image, which run natively there.
 */
function machineArch({ platform = process.platform, arch = process.arch, translated = false } = {}) {
  return platform === 'darwin' && arch === 'x64' && translated ? 'arm64' : arch;
}

/** Whether this process runs under Rosetta (macOS's sysctl.proc_translated). */
function underRosetta({ platform = process.platform, spawnSync = require('node:child_process').spawnSync } = {}) {
  if (platform !== 'darwin') return false;
  try {
    const result = spawnSync('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8', timeout: 5000 });
    return String(result.stdout || '').trim() === '1';
  } catch {
    return false;
  }
}

/** Where everything lives, under the app's data folder. */
function limaPaths(userData) {
  const toolDir = path.join(userData, 'tools', 'lima', pins.LIMA.version);
  return {
    toolDir,
    limactl: path.join(toolDir, 'bin', 'limactl'),
    limaHome: path.join(userData, 'vm', 'lima'),
    imageDir: path.join(userData, 'vm', 'images'),
    instanceDir: path.join(userData, 'vm', 'lima', INSTANCE),
    configFile: path.join(userData, 'vm', 'lima', INSTANCE, 'lima.yaml'),
  };
}

/** Whether Lima's sockets fit under LIMA_HOME on this system. */
function socketPathOk(limaHome, platform = process.platform) {
  const limit = SOCKET_LIMIT[platform] || 103;
  return Buffer.byteLength(limaHome) + SOCKET_SUFFIX <= limit;
}

/**
 * The instance configuration (YAML; every value written as a JSON string, so no folder name can
 * change its structure).
 * @param {{ platform: string, arch: string, image: {file: string, sha256: string, limaArch: string},
 *   mounts: Array<{location: string, mountPoint: string, writable: boolean}> }} options
 */
function limaConfig({ platform = process.platform, image, mounts = [] }) {
  if (!image || !path.isAbsolute(image.file) || !pins.isRealChecksum(image.sha256)) throw new VmError('The Ubuntu image is not verified.', 'VM_PIN_UNVERIFIED');
  const vz = platform === 'darwin';
  const lines = [
    '# Written by ScaleMax IDE (lib/vm/lima.cjs) whenever the folder list changes. Do not edit.',
    `vmType: ${q(vz ? 'vz' : 'qemu')}`,
    'os: "Linux"',
    `arch: ${q(image.limaArch)}`,
    `cpus: ${RESOURCES.cpus}`,
    `memory: ${q(RESOURCES.memory)}`,
    `disk: ${q(RESOURCES.disk)}`,
    'images:',
    `  - location: ${q(image.file)}`,
    `    arch: ${q(image.limaArch)}`,
    `    digest: ${q(`sha256:${image.sha256}`)}`,
    `mountType: ${q(vz ? 'virtiofs' : '9p')}`,
    'mountInotify: false',
  ];
  if (!mounts.length) lines.push('mounts: []');
  else {
    lines.push('mounts:');
    for (const mount of mounts) {
      if (!mountablePath(mount.location) || !/^\/mnt\/scalemax\/[A-Za-z0-9._\/-]+$/.test(mount.mountPoint) || /[\x00-\x1f\x7f]/.test(mount.mountPoint)) {
        throw new VmError('That folder cannot be shared with the virtual machine.', 'VM_BAD_FOLDER');
      }
      lines.push(`  - location: ${q(mount.location)}`, `    mountPoint: ${q(mount.mountPoint)}`, `    writable: ${mount.writable ? 'true' : 'false'}`);
    }
  }
  lines.push(
    // Nothing the guest listens on appears on this computer's localhost.
    'portForwards:',
    ...['127.0.0.1', '0.0.0.0'].flatMap((ip) => [
      `  - guestIP: ${q(ip)}`,
      '    guestIPMustBeZero: false',
      '    guestPortRange: [1, 65535]',
      '    proto: "any"',
      '    ignore: true',
    ]),
    // Root at every boot: the command user, the wrapper, the firewall (lib/vm/guest.cjs).
    'provision:',
    '  - mode: "system"',
    // vz: virtiofs lets any uid use the share, so commands get an account of their own; 9p shows
    // the host's real ownership, so there they need the host uid (lib/vm/guest.cjs COWORK_ID).
    `    script: ${q(guest.provisionScript({ driver: 'lima', uidMode: vz ? 'own' : 'host' }))}`,
    'ssh:',
    '  localPort: 0',
    '  loadDotSSHPubKeys: false',
    '  forwardAgent: false',
    '  forwardX11: false',
    '  forwardX11Trusted: false',
    'containerd:',
    '  system: false',
    '  user: false',
    'video:',
    '  display: "none"',
    'upgradePackages: false',
    'propagateProxyEnv: false',
    '',
  );
  return lines.join('\n');
}

/** The environment limactl runs with: what it needs, nothing of the user's shell (no SSH agent). */
function limaEnv({ limaHome, env = process.env, home = os.homedir() }) {
  const out = { HOME: home, LIMA_HOME: limaHome, PATH: `${String(env.PATH || '')}:/usr/bin:/bin:/usr/sbin:/sbin`.replace(/^:/, '') };
  for (const key of ['LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LOGNAME']) if (typeof env[key] === 'string') out[key] = env[key];
  return out;
}

const args = {
  version: () => ['--version'],
  // First start of a configuration file: makes the instance and boots it.
  create: (configFile) => ['start', '--tty=false', `--name=${INSTANCE}`, configFile],
  start: () => ['start', '--tty=false', INSTANCE],
  stop: () => ['stop', INSTANCE],
  forceStop: () => ['stop', '--force', INSTANCE],
  // As Lima's user, then root through sudo (passwordless there), which runs the wrapper.
  run: (runArgv) => ['shell', '--workdir=/', INSTANCE, 'sudo', '-n', '--', ...runArgv],
  remove: () => ['delete', '--force', INSTANCE],
  list: () => ['list', '--format', 'json'],
};

/**
 * The instance's state from `limactl list --format json` (one JSON object per line, or an
 * array): 'running', 'stopped', 'missing' (no such instance) or 'unknown' (Broken, unreadable).
 */
function parseList(stdout) {
  const text = String(stdout || '').trim();
  let items = [];
  try {
    const whole = JSON.parse(text);
    items = Array.isArray(whole) ? whole : [whole];
  } catch {
    for (const line of text.split('\n')) {
      try { items.push(JSON.parse(line)); } catch { /* not JSON */ }
    }
  }
  if (!items.length && text) return 'unknown';
  const item = items.find((entry) => entry && entry.name === INSTANCE);
  if (!item) return 'missing';
  if (item.status === 'Running') return 'running';
  if (item.status === 'Stopped') return 'stopped';
  return 'unknown';
}

function isRegularFile(file, io) {
  try {
    const stat = io.lstatSync(file);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * @param {{ userData: string, platform?: string, arch?: string, env?: object, fetchImpl?: typeof fetch,
 *   spawnImpl?: Function, run?: typeof runProcess, io?: typeof fs, osRelease?: string }} options
 */
function createLimaDriver({
  userData, platform = process.platform, arch = process.arch, env = process.env, fetchImpl = fetch,
  spawnImpl, run = runProcess, io = fs, osRelease = os.release(), home = os.homedir(), translated = null,
} = {}) {
  if (typeof userData !== 'string' || !path.isAbsolute(userData)) throw new TypeError('userData is required.');
  const where = limaPaths(userData);
  arch = machineArch({ platform, arch, translated: translated === null ? underRosetta({ platform }) : translated });
  const limaPin = pins.limaPin(platform, arch);
  const imagePin = pins.imagePin(arch);
  const image = imagePin ? { file: path.join(where.imageDir, imagePin.name), sha256: imagePin.sha256, limaArch: imagePin.limaArch } : null;
  const runEnv = () => limaEnv({ limaHome: where.limaHome, env, home });
  const exec = (argv, options = {}) => run(where.limactl, argv, { spawnImpl, env: runEnv(), ...options });

  function marker(dir) {
    try { return JSON.parse(io.readFileSync(path.join(dir, VERIFIED_FILE), 'utf8')); } catch { return null; }
  }

  function installed() {
    if (!limaPin || !imagePin) return false;
    const tool = marker(where.toolDir);
    const img = marker(where.imageDir);
    return Boolean(tool?.sha256 === limaPin.sha256 && isRegularFile(where.limactl, io)
      && img?.[imagePin.name] === imagePin.sha256 && isRegularFile(image.file, io));
  }

  async function available() {
    if (platform !== 'darwin' && platform !== 'linux') return { ok: false, reason: 'The Lima virtual machine runs on macOS and Linux.' };
    if (!limaPin || !imagePin) return { ok: false, reason: `There is no pinned virtual machine for this processor (${arch}).` };
    if (platform === 'darwin' && Number.parseInt(osRelease, 10) < 22) return { ok: false, reason: 'The virtual machine needs macOS 13 (Ventura) or later.' };
    if (!socketPathOk(where.limaHome, platform)) return { ok: false, reason: explain('socket path too long') };
    if (platform === 'linux') {
      const qemu = QEMU_DIRS.some((dir) => isRegularFile(path.join(dir, QEMU_SYSTEM[arch]), io) || io.existsSync(path.join(dir, QEMU_SYSTEM[arch])));
      const img = QEMU_DIRS.some((dir) => io.existsSync(path.join(dir, 'qemu-img')));
      if (!qemu || !img) return { ok: false, reason: explain('qemu-system not found') };
      try { io.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK); } catch { return { ok: false, reason: explain('/dev/kvm permission denied') }; }
    }
    return { ok: true, reason: '' };
  }

  function downloadBytes() {
    let bytes = 0;
    if (limaPin && marker(where.toolDir)?.sha256 !== limaPin.sha256) bytes += limaPin.bytes;
    if (imagePin && marker(where.imageDir)?.[imagePin.name] !== imagePin.sha256) bytes += imagePin.bytes;
    return bytes;
  }

  function tarProgram() {
    return (TAR[platform] || []).find((file) => io.existsSync(file)) || null;
  }

  async function install({ onProgress = () => {}, signal = null } = {}) {
    const ok = await available();
    if (!ok.ok) throw new VmError(ok.reason, 'VM_UNAVAILABLE');
    // Both pins are checked before anything is fetched.
    pins.checkPin(limaPin, 'Lima');
    pins.checkPin(imagePin, 'the Ubuntu image');
    const total = downloadBytes();
    let done = 0;
    const report = (phase, received = 0) => onProgress({ phase, received: done + received, total });
    if (marker(where.toolDir)?.sha256 !== limaPin.sha256 || !isRegularFile(where.limactl, io)) {
      io.mkdirSync(path.dirname(where.toolDir), { recursive: true, mode: 0o700 });
      const staging = io.mkdtempSync(path.join(path.dirname(where.toolDir), '.staging-'));
      try {
        const archive = path.join(staging, limaPin.name);
        report('downloading-lima');
        await downloadVerified({ url: pins.pinUrl(pins.LIMA, limaPin), file: archive, pin: limaPin, maxBytes: pins.LIMA.maxBytes, fetchImpl, signal, onProgress: (p) => report('downloading-lima', p.received) });
        done += limaPin.bytes;
        report('unpacking');
        const tar = tarProgram();
        if (!tar) throw new VmError('This computer has no tar program to unpack Lima with.', 'VM_INSTALL_FAILED');
        const out = path.join(staging, 'out');
        io.mkdirSync(out, { mode: 0o700 });
        const unpacked = await run(tar, ['-xzf', archive, '-C', out, ...(platform === 'linux' ? ['--no-same-owner'] : [])], { spawnImpl, signal, timeoutMs: 5 * 60 * 1000 });
        const binary = path.join(out, 'bin', 'limactl');
        if (unpacked.code !== 0 || !isRegularFile(binary, io)) throw new VmError('The Lima download could not be unpacked.', 'VM_INSTALL_FAILED');
        // Only now, after the checksum matched, does the program run for the first time.
        const version = await run(binary, args.version(), { spawnImpl, env: runEnv(), signal, timeoutMs: 60_000 });
        if (version.code !== 0 || !String(version.stdout).includes(pins.LIMA.version)) throw new VmError('The downloaded Lima did not start.', 'VM_INSTALL_FAILED');
        io.rmSync(where.toolDir, { recursive: true, force: true });
        io.renameSync(out, where.toolDir);
        io.writeFileSync(path.join(where.toolDir, VERIFIED_FILE), JSON.stringify({ name: limaPin.name, sha256: limaPin.sha256 }), { mode: 0o600 });
      } finally {
        io.rmSync(staging, { recursive: true, force: true });
      }
    } else done += limaPin.bytes;
    if (marker(where.imageDir)?.[imagePin.name] !== imagePin.sha256 || !isRegularFile(image.file, io)) {
      report('downloading-image');
      await downloadVerified({ url: pins.pinUrl(pins.UBUNTU_IMAGE, imagePin), file: image.file, pin: imagePin, maxBytes: pins.UBUNTU_IMAGE.maxBytes, fetchImpl, signal, onProgress: (p) => report('downloading-image', p.received) });
      io.writeFileSync(path.join(where.imageDir, VERIFIED_FILE), JSON.stringify({ [imagePin.name]: imagePin.sha256 }), { mode: 0o600 });
    }
    report('ready', 0);
  }

  /** What Lima says the instance does: 'running', 'stopped', 'missing' or 'unknown'. */
  async function status() {
    if (!isRegularFile(where.limactl, io)) return 'missing';
    const listed = await exec(args.list(), { timeoutMs: 30_000 }).catch(() => null);
    return listed && listed.code === 0 ? parseList(listed.stdout) : 'unknown';
  }

  function fail(result, fallback) {
    return new VmError(explain(`${result?.stderr || ''}\n${result?.stdout || ''}`, fallback), 'VM_START_FAILED');
  }

  /** Boots the instance with `mounts` (making it the first time). */
  async function start({ mounts = [], onProgress = () => {}, signal = null } = {}) {
    if (!installed()) throw new VmError('The virtual machine is not set up yet.', 'VM_NOT_SET_UP');
    const config = limaConfig({ platform, image, mounts });
    const exists = io.existsSync(where.instanceDir);
    io.mkdirSync(where.limaHome, { recursive: true, mode: 0o700 });
    const onLine = (line) => onProgress({ phase: 'starting', line: String(line).slice(0, 200) });
    let result;
    if (exists) {
      // The instance is stopped (the manager stops it first): its own lima.yaml gets the new list.
      io.writeFileSync(where.configFile, config, { mode: 0o600 });
      result = await exec(args.start(), { timeoutMs: START_TIMEOUT_MS, onLine, signal });
    } else {
      const file = path.join(where.limaHome, `${INSTANCE}.yaml`);
      io.writeFileSync(file, config, { mode: 0o600 });
      try {
        result = await exec(args.create(file), { timeoutMs: START_TIMEOUT_MS, onLine, signal });
      } finally {
        io.rmSync(file, { force: true });
      }
    }
    if (result.code !== 0) throw fail(result);
  }

  async function stop({ detached = false, force = false } = {}) {
    if (!isRegularFile(where.limactl, io) || !io.existsSync(where.instanceDir)) return;
    if (detached) {
      await exec(force ? args.forceStop() : args.stop(), { detached: true }).catch(() => {});
      return;
    }
    const result = force ? { code: 1 } : await exec(args.stop(), { timeoutMs: STOP_TIMEOUT_MS }).catch((error) => ({ code: 1, stderr: error.message }));
    if (result.code !== 0) await exec(args.forceStop(), { timeoutMs: STOP_TIMEOUT_MS }).catch(() => {});
  }

  /** Deletes the instance, the images and the downloaded Lima. */
  async function remove() {
    if (isRegularFile(where.limactl, io) && io.existsSync(where.instanceDir)) {
      await exec(args.remove(), { timeoutMs: STOP_TIMEOUT_MS }).catch(() => {});
    }
    io.rmSync(path.join(userData, 'vm'), { recursive: true, force: true });
    io.rmSync(path.join(userData, 'tools', 'lima'), { recursive: true, force: true });
  }

  /** How to start a command in the guest (spawned by lib/jobs.cjs or lib/workspace.cjs). */
  function commandLine({ share, command, mode = 'closed', network = true, task = 'none', submodules = [], privatePaths = [] }) {
    return { file: where.limactl, args: args.run(guest.runArgs({ share, command, mode, network, task, submodules, privatePaths })), env: runEnv() };
  }

  return {
    name: 'lima', liveMounts: false, paths: where,
    available, installed, downloadBytes, install, status, start, stop, remove, commandLine,
  };
}

module.exports = { createLimaDriver, limaConfig, limaPaths, limaEnv, socketPathOk, parseList, machineArch, underRosetta, args, INSTANCE, RESOURCES };
