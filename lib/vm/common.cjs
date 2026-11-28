'use strict';
// What the Cowork virtual machine's drivers (lib/vm/lima.cjs, lib/vm/wsl.cjs) share, all pure:
// where a host folder appears in the guest, the mount list (task folders writable, their Git
// folders read-only), the guest-side wrapper every command runs in, the machine's states, and
// error messages in plain words.
const crypto = require('node:crypto');
const path = require('node:path');

// Every task folder appears in the guest under here, never at its host path: the guest never
// learns the host's folder layout, and the host home is not there to find.
const GUEST_ROOT = '/mnt/scalemax';
// Folders mounted at once. A new one past this restarts the machine with the most recent ones.
const MAX_FOLDERS = 8;
// Read-only Git folders per task folder (each is a mount of its own).
const MAX_GIT_MOUNTS = 16;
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
  const name = lib.basename(hostPath).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 32) || 'folder';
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
 * The mount list for task folders `roots` (most recent last), each with the Git folders its
 * search found (`gitDirs`: root → absolute paths), as [{ location, mountPoint, writable }]: the
 * folder writable, then each of its Git folders read-only over it, so a command in the guest can
 * neither commit nor change hooks or config (they run later on the host, outside the machine).
 */
function mountPlan(roots, gitDirs = new Map()) {
  const out = [];
  const seen = new Set();
  for (const root of roots.slice(-MAX_FOLDERS)) {
    if (seen.has(root)) continue;
    seen.add(root);
    out.push({ location: root, mountPoint: guestMount(root), writable: true });
    const dirs = [...new Set(gitDirs.get(root) || [])].filter((dir) => toGuest(dir, root)).sort();
    if (dirs.length > MAX_GIT_MOUNTS) {
      throw new VmError(`This folder holds more than ${MAX_GIT_MOUNTS} Git repositories, too many to protect in the virtual machine. Turn off "Run commands in a virtual machine" for it, or open a smaller folder.`, 'VM_TOO_MANY_GIT');
    }
    for (const dir of dirs) out.push({ location: dir, mountPoint: toGuest(dir, root), writable: false });
  }
  return out;
}

/** The Git folders (real folders, not .git files or links) of a scan (lib/sandbox.cjs scanGitAsync). */
function gitDirsOf(scan) {
  if (!scan || !Array.isArray(scan.entries)) return [];
  return scan.entries.filter((entry) => entry && entry.type === 'dir' && typeof entry.path === 'string').map((entry) => entry.path);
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

// ---- the guest wrapper ---------------------------------------------------------------------

// Every command runs in the guest under this fixed bash script; the command itself is only ever
// its first argument ($1, run by bash -c), never pasted into it. It runs the command in a process
// group of its own and watches the connection to the host (standard input): when the host side
// goes (Stop, a time limit, ScaleMax quits), the command's whole group gets SIGTERM, then SIGKILL,
// so nothing keeps running unseen in the machine. $2 says what the command's input is: 'pipe'
// (the host's, for a background command), 'closed' (nothing, like a foreground command on the
// host) or 'tty' (a terminal of 120 × 40, through script(1)). What the command left running in its
// group ends with it, as lib/jobs.cjs does on the host.
// The wrapper's own messages (bash's job reports) go nowhere; the command keeps the real stderr
// (descriptor 3 while the wrapper runs).
const GUEST_WRAPPER = [
  'c=$1; m=$2',
  'exec 3>&2 2>/dev/null',
  'f=$(mktemp -u /tmp/scalemax-in.XXXXXXXX) && mkfifo -m 600 "$f" || exit 125',
  'set -m',
  'if [ "$m" = tty ]; then SHELL=/bin/bash script -q -e -c "stty cols 120 rows 40 2>/dev/null; $c" /dev/null <"$f" 2>&3 3>&- & ',
  'elif [ "$m" = pipe ]; then bash -c "$c" <"$f" 2>&3 3>&- & ',
  'else bash -c "$c" </dev/null 2>&3 3>&- & fi',
  'p=$!',
  '{ if [ "$m" = closed ]; then cat >/dev/null; else cat >"$f"; fi; kill -TERM -- -$p; sleep 2; kill -KILL -- -$p; } >/dev/null 3>&- & ',
  'w=$!',
  'wait $p; s=$?',
  'kill -KILL -- -$p; kill -- -$w; rm -f "$f"; exit $s',
].join('\n');

const GUEST_MODES = Object.freeze(['pipe', 'closed', 'tty']);

/** The guest argv of a command: env TERM=… bash -c GUEST_WRAPPER scalemax <command> <mode>. */
function guestArgv(command, { mode = 'closed', term = 'dumb' } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new VmError('Give a command line.', 'INVALID_COMMAND');
  if (!GUEST_MODES.includes(mode)) throw new VmError('Unknown input mode.', 'INVALID_COMMAND');
  const terminal = /^[a-z0-9-]{1,32}$/.test(term) ? term : 'dumb';
  return ['/usr/bin/env', `TERM=${terminal}`, 'LANG=C.UTF-8', '/bin/bash', '-c', GUEST_WRAPPER, 'scalemax', command, mode];
}

// ---- states ----------------------------------------------------------------------------------

const TRANSITIONS = Object.freeze({
  'not-set-up': { setup: 'downloading', removed: 'not-set-up' },
  downloading: { downloaded: 'stopped', error: 'failed', cancelled: 'not-set-up' },
  stopped: { start: 'starting', setup: 'downloading', removed: 'not-set-up', stopped: 'stopped' },
  starting: { started: 'running', error: 'failed' },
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
  GUEST_ROOT, MAX_FOLDERS, MAX_GIT_MOUNTS, IDLE_MS, STATES, GUEST_WRAPPER, GUEST_MODES, TRANSITIONS, VmError,
  mountablePath, guestMount, toGuest, toHost, mountPlan, gitDirsOf, mountsDiffer, mountChange, guestArgv, transition, explain,
};
