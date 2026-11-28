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

// Submodule paths passed to the guest per command: nested .gitmodules followed this deep, and
// at most this many in all.
const SUBMODULE_DEPTH = 3;
const MAX_SUBMODULES = 64;

/**
 * The submodule paths of `root`, relative with '/', read on the host from .gitmodules with the
 * Linux sandbox's own reader (lib/sandbox.cjs submodulePaths), and from the .gitmodules of each
 * submodule folder that has one (nested), at most SUBMODULE_DEPTH deep and MAX_SUBMODULES in all.
 * The guest puts a read-only placeholder .git at each one that has none (lib/vm/guest.cjs).
 * `io` is node:fs or a stand-in with lstatSync and readFileSync.
 */
function submoduleList(root, io = require('node:fs')) {
  if (!mountablePath(root)) return [];
  const { submodulePaths } = require('../sandbox.cjs');
  const lib = flavor(root);
  const out = [];
  const walk = (prefix, depth) => {
    if (depth > SUBMODULE_DEPTH || out.length >= MAX_SUBMODULES) return;
    const folder = prefix ? lib.join(root, ...prefix.split('/')) : root;
    let found = [];
    try { found = submodulePaths(folder, io); } catch { found = []; }
    for (const relative of found) {
      const parts = String(relative).split(/[\\/]+/).filter(Boolean);
      if (!parts.length || parts.some((part) => part === '..' || part === '.' || part === '.git' || /[\x00-\x1f\x7f]/.test(part))) continue;
      const full = [prefix, parts.join('/')].filter(Boolean).join('/');
      if (full.length > 512 || out.includes(full)) continue;
      if (out.length >= MAX_SUBMODULES) return;
      out.push(full);
      walk(full, depth + 1);
    }
  };
  walk('', 1);
  return out;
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
 * Whether `root` is (or holds) a Git worktree whose Git folder lives outside it: its own .git, or
 * any .git file a search found (`scan`, lib/sandbox.cjs). Its commands then do not run in the
 * machine, which would refuse them (lib/vm/guest.cjs), but on this computer as without it.
 */
function worktreeFolder(root, { scan = null, lstat, readFile } = {}) {
  if (!mountablePath(root) || typeof lstat !== 'function' || typeof readFile !== 'function') return false;
  const lib = flavor(root);
  if (namesOutside(lib.join(root, '.git'), root, { lstat, readFile })) return true;
  const entries = scan && Array.isArray(scan.entries) ? scan.entries : [];
  return entries.some((entry) => entry && entry.type === 'file' && typeof entry.path === 'string' && namesOutside(entry.path, root, { lstat, readFile }));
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
  mountablePath, guestMount, toGuest, toHost, mountPlan, placeholderPaths, submoduleList, namesOutside, worktreeFolder, taskTag, SUBMODULE_DEPTH, MAX_SUBMODULES, mountsDiffer, mountChange, evictions,
  beforeBoot, connectionLost, transition, explain,
};
