'use strict';
// What the Cowork virtual machine's drivers (lib/vm/lima.cjs, lib/vm/wsl.cjs) share, all pure:
// where a host folder appears in the guest, the mount list, which folders to unmount, what to do
// with a machine found running, the machine's states, and error messages in plain words. What
// runs inside the guest is lib/vm/guest.cjs.
const crypto = require('node:crypto');
const path = require('node:path');

// Every task folder appears in the guest under here, never at its host path: the guest never
// learns the host's folder layout, and the host home is not there to find.
const GUEST_ROOT = '/mnt/scalemax';
// Folders mounted at once. A new one past this restarts the machine with the most recent ones.
const MAX_FOLDERS = 8;
const IDLE_MS = 15 * 60 * 1000;

const STATES = Object.freeze(['not-set-up', 'downloading', 'starting', 'running', 'stopping', 'stopped', 'failed']);

class VmError extends Error {
  constructor(message, code = 'VM_FAILED') {
    super(message);
    this.name = 'VmError';
    this.code = code;
  }
}

// ---- paths ---------------------------------------------------------------------------------

function flavor(hostPath) {
  return /^[A-Za-z]:[\\/]/.test(hostPath) || hostPath.startsWith('\\\\') ? path.win32 : path.posix;
}

/** Whether a host folder path is one the machine can mount: absolute, no control characters. */
function mountablePath(hostPath) {
  if (typeof hostPath !== 'string' || !hostPath || hostPath.length > 1024) return false;
  if (/[\x00-\x1f\x7f]/.test(hostPath)) return false;
  return flavor(hostPath).isAbsolute(hostPath);
}

/** /mnt/scalemax/<name>-<hash>: the guest folder of a host folder (stable, collision-free). */
function guestMount(hostPath) {
  if (!mountablePath(hostPath)) throw new VmError('That folder cannot be shared with the virtual machine.', 'VM_BAD_FOLDER');
  const lib = flavor(hostPath);
  const name = lib.basename(hostPath).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|-+$/g, '').slice(0, 32) || 'folder';
  const id = crypto.createHash('sha256').update(hostPath).digest('hex').slice(0, 12);
  return `${GUEST_ROOT}/${name}-${id}`;
}

/** The guest path of `hostPath` inside the shared folder `root`, or null when it is outside. */
function toGuest(hostPath, root) {
  if (!mountablePath(hostPath) || !mountablePath(root)) return null;
  const lib = flavor(root);
  const relative = lib.relative(root, hostPath);
  if (relative === '') return guestMount(root);
  if (relative.startsWith('..') || lib.isAbsolute(relative)) return null;
  return path.posix.join(guestMount(root), ...relative.split(lib.sep));
}

/** The host path of a guest path inside the shared folder `root`, or null when it is outside. */
function toHost(guestPath, root) {
  if (typeof guestPath !== 'string' || !mountablePath(root)) return null;
  const base = guestMount(root);
  const normal = path.posix.normalize(guestPath);
  if (normal === base) return root;
  if (!normal.startsWith(`${base}/`)) return null;
  const lib = flavor(root);
  return lib.join(root, ...normal.slice(base.length + 1).split('/'));
}

// ---- mounts --------------------------------------------------------------------------------

/**
 * The mount list for task folders `roots` (most recent last), as [{ location, mountPoint,
 * writable }]: each folder writable at its own guest path, nothing else (no home folder). What a
 * command may see of them is decided per command (lib/vm/guest.cjs RUNNER: only its own folder,
 * its .git entries and hook settings read-only).
 */
function mountPlan(roots) {
  const out = [];
  for (const root of [...new Set(roots)].slice(-MAX_FOLDERS)) out.push({ location: root, mountPoint: guestMount(root), writable: true });
  return out;
}

// Submodule paths passed to the guest per command: nested ones followed this deep, and at most
// this many in all. The cap matches the guest's own (GIT_LIMIT .git entries per command, each a
// bind and a check before every command); past it the folder is not protected by halves: the
// machine is not used for it (an index's own gitlinks) or the command is refused (.gitmodules).
const SUBMODULE_DEPTH = 3;
const MAX_SUBMODULES = 64;

/**
 * The submodule paths of `root` (lib/gitlinks.cjs submoduleSet, shared with the Linux sandbox):
 * the gitlinks of its Git index, read on the host by parsing the file (never by running Git),
 * and of the indexes of those submodules (nested), plus what .gitmodules lists, with every path
 * `memory` saw for the folder before (never fewer). { paths, trusted, error }; `error.trusted`
 * says an index itself cannot be told (the machine is then not used for the folder). The guest
 * puts a read-only placeholder .git at each one that has none (lib/vm/guest.cjs).
 * `io` is node:fs or a stand-in.
 */
function submoduleList(root, { io = require('node:fs'), memory = null } = {}) {
  if (!mountablePath(root)) return { paths: [], trusted: [], error: null };
  return require('../gitlinks.cjs').submoduleSet(root, { io, max: MAX_SUBMODULES, depth: SUBMODULE_DEPTH, memory });
}

/**
 * Whether the .git file `gitFile` (a host path in `root`) names a Git folder this machine cannot
 * keep read-only: an absolute gitdir (a worktree made by `git worktree add`, which writes the
 * host's own path), or one outside `root`. Not a .git file, unreadable or no gitdir: false.
 */
function namesOutside(gitFile, root, { lstat, readFile } = {}) {
  try {
    const stat = lstat(gitFile);
    if (!stat.isFile() || stat.size > 4096) return false;
    const match = /^gitdir: (.+?)\s*$/m.exec(String(readFile(gitFile, 'utf8')));
    if (!match) return false;
    const target = match[1];
    if (target.startsWith('/') || /^[A-Za-z]:[\\/]/.test(target) || target.startsWith('\\\\')) return true;
    const lib = flavor(root);
    const resolved = lib.resolve(lib.dirname(gitFile), target);
    const relative = lib.relative(root, resolved);
    return relative === '' || relative.startsWith('..') || lib.isAbsolute(relative);
  } catch {
    return false;
  }
}

/**
 * Whether `root` is a Git worktree whose Git folder lives outside it, from its TOP-LEVEL .git only
 * (ScaleMax's task worktrees have their .git file there). Its commands then do not run in the
 * machine, which would refuse them (lib/vm/guest.cjs), but on this computer as without it. A
 * .git file deeper in the folder never decides this: a command can make one, and the machine
 * keeps refusing to run while it is there (lib/vm/index.cjs asks this once per folder).
 */
function worktreeFolder(root, { lstat, readFile } = {}) {
  if (!mountablePath(root) || typeof lstat !== 'function' || typeof readFile !== 'function') return false;
  return namesOutside(flavor(root).join(root, '.git'), root, { lstat, readFile });
}

// ---- private data inside a task folder ------------------------------------------------------
//
// A task folder can hold what the host sandbox keeps from commands: the home folder's credential
// stores, other tools' sign-ins, browser profiles, shell histories and keyrings
// (lib/private-paths.cjs, the same list), and ScaleMax's own data folder (its state, the secrets
// key, the machine's own files). The guest masks each of them in the command's mount namespace
// (lib/vm/guest.cjs PRIVATE_GUARD) before the command starts, by the path the host gives it. A
// folder for which that cannot be guaranteed does not use the machine at all (lib/vm/index.cjs
// route()): the folder is itself inside one of them, a name cannot be handed on, there are too
// many, or the disk does not tell upper from lower case (a mask covers one spelling of a name;
// another spelling would reach the same file around it). The cap is the longest platform's list
// plus the data folder, so a folder that holds every one of them is never over it.
const MAX_PRIVATE = Math.max(...['darwin', 'linux', 'win32'].map((platform) => require('../private-paths.cjs').homeSecrets(platform).length)) + 1;

/** A private path to hand to the guest ('.ssh', 'Library/Application Support/x'), or null. */
function privatePath(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 512 || /[\x00-\x1f\x7f\\]/.test(relative)) return null;
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return relative;
}

/**
 * The private places inside the task folder `root`, as { paths, reason }: `paths` relative to the
 * folder ('/' between parts, the real places on disk, none inside another), or `reason` (plain
 * words, '' when there is none) why the machine must not be used for this folder. `home` and
 * `appData` are this computer's home folder and ScaleMax's data folder; `io` is node:fs or a
 * stand-in (realpathSync, lstatSync).
 */
function privateInside(root, { home = '', appData = '', platform = process.platform, io = require('node:fs') } = {}) {
  if (!mountablePath(root)) return { paths: [], reason: '' };
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const real = (file) => {
    try {
      return typeof io.realpathSync?.native === 'function' ? io.realpathSync.native(file) : io.realpathSync(file);
    } catch {
      return null;
    }
  };
  const inside = (child, parent) => {
    const relative = lib.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !lib.isAbsolute(relative));
  };
  // Whether another spelling of the name reaches the same file (a disk that ignores case).
  const caseBlind = (file) => {
    const name = lib.basename(file);
    const other = [...name].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('');
    if (other === name) return false;
    try {
      const a = io.lstatSync(file);
      const b = io.lstatSync(lib.join(lib.dirname(file), other));
      return a.ino === b.ino && a.dev === b.dev;
    } catch {
      return false;
    }
  };
  const top = real(root) || root;
  const places = [];
  if (typeof home === 'string' && home && lib.isAbsolute(home)) {
    for (const relative of require('../private-paths.cjs').homeSecrets(platform)) places.push({ file: lib.join(home, ...relative.split('/')), label: `~/${relative}` });
  }
  if (typeof appData === 'string' && appData && lib.isAbsolute(appData)) places.push({ file: appData, label: 'ScaleMax\'s own data folder' });
  const found = new Set();
  for (const { file, label } of places) {
    const where = real(file);
    for (const place of [file, where]) {
      if (place && (inside(root, place) || inside(top, place))) return { paths: [], reason: `the folder is inside ${label}` };
    }
    if (!where || !inside(where, top)) continue;
    const relative = privatePath(lib.relative(top, where).split(lib.sep).join('/'));
    if (!relative) return { paths: [], reason: `${label} in it has a name the virtual machine cannot be given` };
    if (caseBlind(where)) return { paths: [], reason: `this disk does not tell upper from lower case, so ${label} in the folder cannot be hidden by its name` };
    found.add(relative);
  }
  const list = [...found].sort();
  const paths = list.filter((relative) => !list.some((other) => other !== relative && relative.startsWith(`${other}/`)));
  if (paths.length > MAX_PRIVATE) return { paths: [], reason: `it holds more than ${MAX_PRIVATE} private folders and files to hide (one more: ${paths[MAX_PRIVATE]})` };
  return { paths, reason: '' };
}

/** A short key for the task a command belongs to (its id), so two tasks on one folder differ. */
function taskTag(taskId) {
  const id = typeof taskId === 'string' ? taskId.trim() : '';
  return id ? crypto.createHash('sha256').update(id).digest('hex').slice(0, 12) : 'none';
}

/**
 * The host paths of the placeholders the guest may make in `root` for a command
 * (lib/vm/guest.cjs GIT_GUARD): its top .git, and .scalemax or .scalemax/settings.json, where
 * they do not exist now. lib/sandbox-guard.cjs is told of them, so they are not taken for the
 * command's work and are removed (when still empty) after the folder's last command, also after
 * a crash. `lstat` is fs.lstatSync or a stand-in.
 */
function placeholderPaths(root, { lstat, submodules = [] } = {}) {
  if (!mountablePath(root) || typeof lstat !== 'function') return [];
  const lib = flavor(root);
  const kind = (file) => {
    try {
      const stat = lstat(file);
      return stat.isDirectory() ? 'dir' : 'other';
    } catch (error) {
      return error && error.code === 'ENOENT' ? null : 'other';
    }
  };
  const out = [];
  const git = lib.join(root, '.git');
  if (kind(git) === null) out.push(git);
  const folder = lib.join(root, '.scalemax');
  const there = kind(folder);
  if (there === null) out.push(folder);
  else if (there === 'dir' && kind(lib.join(folder, 'settings.json')) === null) out.push(lib.join(folder, 'settings.json'));
  // A submodule folder without .git gets one; a missing folder, its highest missing parent.
  for (const relative of submodules) {
    const parts = String(relative).split('/').filter(Boolean);
    if (!parts.length) continue;
    const place = lib.join(root, ...parts);
    const state = kind(place);
    if (state === 'dir') {
      if (kind(lib.join(place, '.git')) === null) out.push(lib.join(place, '.git'));
    } else if (state === null) {
      let depth = 1;
      while (depth < parts.length && kind(lib.join(root, ...parts.slice(0, depth))) === 'dir') depth += 1;
      const top = lib.join(root, ...parts.slice(0, depth));
      if (kind(top) === null && kind(lib.dirname(top)) === 'dir' && !out.includes(top)) out.push(top);
    }
  }
  return out;
}

/** Whether two mount lists differ (order matters: read-only ones go over their folder). */
function mountsDiffer(a = [], b = []) {
  if (a.length !== b.length) return true;
  return a.some((item, index) => item.location !== b[index].location || item.mountPoint !== b[index].mountPoint || Boolean(item.writable) !== Boolean(b[index].writable));
}

/**
 * What adding `root` to a running machine needs: 'none' (already there), 'live' (the driver adds
 * mounts while it runs: WSL), 'restart' (Lima: only when nothing runs) or 'busy' (a command runs).
 */
function mountChange({ mounted = [], root, live = false, busy = 0 }) {
  if (mounted.includes(root)) return 'none';
  if (live) return 'live';
  return busy > 0 ? 'busy' : 'restart';
}

/**
 * The folders to unmount from a running machine that adds folders live (WSL) before `root` is
 * added: those idle for `idleMs`, and the least recently used idle ones past MAX_FOLDERS - 1.
 * `use`: root → { busy, last }. Returns null when the cap cannot be kept (all of them busy).
 */
function evictions({ mounted = [], use = new Map(), now = Date.now(), idleMs = IDLE_MS, max = MAX_FOLDERS }) {
  const idle = (root) => !(use.get(root)?.busy > 0);
  const last = (root) => use.get(root)?.last || 0;
  const out = new Set(mounted.filter((root) => idle(root) && now - last(root) >= idleMs));
  const left = mounted.filter((root) => !out.has(root));
  const over = left.length - (max - 1);
  if (over > 0) {
    const candidates = left.filter(idle).sort((a, b) => last(a) - last(b));
    if (candidates.length < over) return null;
    for (const root of candidates.slice(0, over)) out.add(root);
  }
  return [...out];
}

// ---- what the machine really does ------------------------------------------------------------

/**
 * What to do before booting, from the tool's own answer (`real`: 'running', 'stopped', 'missing'
 * or 'unknown'): a machine found running that this session did not start (a quit during a start,
 * a crash, an earlier run of ScaleMax) is force-stopped before its configuration changes.
 */
function beforeBoot({ real }) {
  return real === 'running' || real === 'unknown' ? 'force-stop' : 'boot';
}

/** Whether a command's exit says the connection to the machine dropped (ssh's 255, WSL's -1). */
function connectionLost(code) {
  return code === 255 || code === -1 || (Number.isInteger(code) && code > 255);
}

// ---- states ----------------------------------------------------------------------------------

const TRANSITIONS = Object.freeze({
  'not-set-up': { setup: 'downloading', removed: 'not-set-up' },
  downloading: { downloaded: 'stopped', error: 'failed', cancelled: 'not-set-up' },
  stopped: { start: 'starting', setup: 'downloading', removed: 'not-set-up', stopped: 'stopped' },
  starting: { started: 'running', error: 'failed', cancelled: 'stopped' },
  running: { stop: 'stopping', removed: 'not-set-up', crashed: 'stopped' },
  stopping: { stopped: 'stopped', error: 'failed' },
  failed: { setup: 'downloading', start: 'starting', stop: 'stopping', removed: 'not-set-up', stopped: 'stopped' },
});

/** The state after `event`, or throws when the event cannot happen in `state`. */
function transition(state, event) {
  const next = TRANSITIONS[state]?.[event];
  if (!next) throw new VmError(`The virtual machine cannot ${event} while ${state}.`, 'VM_STATE');
  return next;
}

// ---- errors ----------------------------------------------------------------------------------

const EXPLANATIONS = [
  [/Virtualization\.framework|VZErrorDomain|com\.apple\.security\.virtualization/i, 'macOS refused to start the virtual machine. It needs macOS 13 or later; on a Mac that is managed by an organisation, virtualization may be turned off.'],
  [/\/dev\/kvm|KVM.*(not|permission|denied)|kvm.*unavailable/i, 'The virtual machine needs hardware virtualization (KVM). Turn on virtualization in the computer\'s firmware settings and make sure your user may use /dev/kvm (often: add yourself to the "kvm" group and sign in again).'],
  [/qemu-system|qemu-img.*(not found|executable file not found)/i, 'The virtual machine needs QEMU on Linux. Install it (sudo apt install qemu-system qemu-utils on Debian and Ubuntu, sudo dnf install qemu-kvm qemu-img on Fedora), then try again.'],
  [/too long|socket path|bind: invalid argument/i, 'The folder ScaleMax keeps its data in has a path too long for the virtual machine\'s sockets. This happens with very long user names.'],
  [/no space left|ENOSPC|disk.*full/i, 'There is not enough free disk space for the virtual machine (it needs about 3 GB to start and can grow to 20 GB).'],
  [/HCS_E_HYPERV_NOT_INSTALLED|VirtualMachinePlatform|0x80370102|Virtual Machine Platform/i, 'Windows needs "Virtual Machine Platform" for WSL 2. Turn it on (Windows Features), or run wsl --install as administrator, restart, and try again.'],
  [/WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|wsl --install|not installed|0x8007019e/i, 'WSL 2 is not installed. Open PowerShell as administrator, run wsl --install, restart Windows, and try again.'],
  [/E_ACCESSDENIED|Access is denied/i, 'Windows refused access to WSL. Try again from a normal (not administrator) Windows account, or restart WSL with wsl --shutdown.'],
  [/digest|checksum|sha256/i, 'A file the virtual machine needs did not match its pinned checksum, so it was not used. Remove the machine and set it up again.'],
];

/** A plain sentence for what went wrong, from a driver's output (never the raw output itself). */
function explain(output, fallback = 'The virtual machine could not start. Try Stop, then try again; if it keeps failing, Remove it and set it up again.') {
  const text = String(output || '');
  for (const [pattern, message] of EXPLANATIONS) if (pattern.test(text)) return message;
  return fallback;
}

module.exports = {
  GUEST_ROOT, MAX_FOLDERS, IDLE_MS, STATES, TRANSITIONS, VmError,
  mountablePath, guestMount, toGuest, toHost, mountPlan, placeholderPaths, submoduleList, namesOutside, worktreeFolder, taskTag, SUBMODULE_DEPTH, MAX_SUBMODULES,
  MAX_PRIVATE, privatePath, privateInside, mountsDiffer, mountChange, evictions,
  beforeBoot, connectionLost, transition, explain,
};
