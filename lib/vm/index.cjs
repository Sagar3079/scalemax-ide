'use strict';
// The Cowork virtual machine: one interface over a driver (lib/vm/lima.cjs on macOS and Linux,
// lib/vm/wsl.cjs on Windows, lib/vm/fake.cjs in tests).
//
//   available()  whether this computer can run it at all ({ ok, reason })
//   status()     { state, ready, error, progress, folders, downloadBytes, driver }
//   ensure()     set up (download, verify) when needed, then start
//   exec()       run one command in a task folder and collect its output (build/probe-vm.cjs)
//   stop(), remove()
//
// And the seam the model's commands use (seat(): lib/commands.cjs, lib/jobs.cjs and
// lib/workspace.cjs take it in place of the host sandbox): prepare(root) makes sure the machine
// runs with that folder shared, and commandLine() gives the program and arguments to spawn. In
// the guest every command sees only its own folder (lib/vm/guest.cjs). A prepared command holds
// the machine: the folder list changes (a restart, for Lima) only while no command runs. After
// IDLE_MS with no command it stops by itself.
//
// The tool is asked what the machine really does (driver.status()) before every boot, and after
// a command whose connection dropped: a machine this session did not start is force-stopped
// before its configuration changes, and one that died is shown as stopped, with the reason.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const common = require('./common.cjs');

const { VmError, transition, mountPlan, placeholderPaths, submoduleList, worktreeFolder, privateInside, taskTag, mountChange, evictions, beforeBoot, connectionLost, guestMount, explain, IDLE_MS, MAX_FOLDERS } = common;
// A prepared command that never started (it was cancelled) lets go of the machine after this.
const CLAIM_MS = 60 * 1000;
const EXEC_LIMIT = 1024 * 1024;
const CRASHED = 'The virtual machine stopped unexpectedly, so this command was cut off. The next command starts it again.';
// A folder whose commands run on this computer as they would without the machine: a Git
// worktree (its Git folder is outside it, where the machine cannot keep it read-only), or one
// whose submodules cannot be told (its Git index cannot be read, or too many of them).
const WORKTREE_NOTE = 'This folder is a Git worktree, so its commands run in the sandbox on this computer, not in the virtual machine.';
const WORKTREE_NOTE_ASK = 'This folder is a Git worktree, so its commands run on this computer, not in the virtual machine, and each one asks first.';
const WHY = Object.freeze({
  worktree: 'This folder is a Git worktree',
  submodules: 'ScaleMax cannot tell which folders here are Git submodules',
  // Final review F4 C2: the folder holds what the host sandbox hides (keys, sign-ins, browser
  // profiles, ScaleMax's own data) and the machine cannot be sure to hide it.
  private: 'This folder holds private data that the virtual machine cannot be sure to hide',
});
/** Why a folder does not use the machine, in a few words ({ reason, detail }). */
function whyText({ reason = 'worktree', detail = '' } = {}) {
  if (reason === 'worktree') return WHY.worktree;
  return `${WHY[reason] || WHY.submodules}${detail ? ` (${detail})` : ''}`;
}
/** The note for a folder that does not use the machine, by `reason` ({ reason, detail }). */
function hostNote({ reason = 'worktree', detail = '' } = {}, { ask = false } = {}) {
  if (reason === 'worktree') return ask ? WORKTREE_NOTE_ASK : WORKTREE_NOTE;
  const why = whyText({ reason, detail });
  return ask ? `${why}, so its commands run on this computer, not in the virtual machine, and each one asks first.` : `${why}, so its commands run in the sandbox on this computer, not in the virtual machine.`;
}

function hostDriver({ userData, platform = process.platform, ...rest }) {
  if (platform === 'win32') return require('./wsl.cjs').createWslDriver({ userData, ...rest });
  return require('./lima.cjs').createLimaDriver({ userData, platform, ...rest });
}

/** A failure for the window: our own messages as they are, anything else in plain words. */
function plainError(failure, fallback) {
  const code = typeof failure?.code === 'string' ? failure.code : 'VM_FAILED';
  const ours = code === 'CANCELLED' || /^VM_/.test(code) || failure instanceof VmError;
  const message = ours && failure?.message ? failure.message : explain(failure?.message || '', fallback);
  return new VmError(message, ours ? code : 'VM_FAILED');
}

/**
 * @param {{ driver: object, scan?: (root: string) => Promise<object|null>, idleMs?: number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, onChange?: (status: object) => void,
 *   spawnImpl?: Function, now?: () => number, lstat?: typeof fs.lstatSync,
 *   readFile?: typeof fs.readFileSync, submodules?: (root: string) => { paths: string[], trusted: string[], error: object|null } }} options
 */
function createVm({ driver, scan = async () => null, idleMs = IDLE_MS, setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {}, spawnImpl = childProcess.spawn, now = Date.now, lstat = fs.lstatSync, readFile = fs.readFileSync, submodules = null, home = os.homedir(), appData = '', platform = process.platform, privateData = null } = {}) {
  if (!driver || typeof driver.commandLine !== 'function') throw new TypeError('A driver is required.');
  const listSubmodules = typeof submodules === 'function' ? submodules : (root) => submoduleList(root, { memory: seenSubmodules });
  // What of this computer's private data is in a folder (common.cjs privateInside), asked afresh
  // for every command (the places to mask). Whether the folder uses the machine at all is decided
  // from it once (privateRoute()).
  const privateOf = (root) => {
    try {
      const found = typeof privateData === 'function' ? privateData(root) : privateInside(root, { home, appData, platform });
      return found && Array.isArray(found.paths) ? { paths: found.paths, reason: String(found.reason || '') } : { paths: [], reason: 'it could not be checked for private data' };
    } catch {
      return { paths: [], reason: 'it could not be checked for private data' };
    }
  };
  let state = driver.installed() ? 'stopped' : 'not-set-up';
  let error = '';
  let progress = null;
  let availability = null;
  // Folders shared with the running machine (most recent last), and their use.
  let mounted = [];
  // Per folder, whether its top-level .git makes it a Git worktree, decided the first time the
  // folder is seen and kept for the session (a command cannot change it afterwards), and the
  // notes already given.
  const worktrees = new Map();
  // Per folder, whether the private data in it keeps it out of the machine, decided the first time
  // the folder is routed (before any command of it has run in the machine) and kept for the
  // session: a command in the machine can add or link names there, and that must never send the
  // folder to the weaker host sandbox. Later, what cannot be masked refuses the command.
  const privateRoutes = new Map();
  const noted = new Set();
  // Each folder's submodule paths (lib/gitlinks.cjs: its index's gitlinks and .gitmodules), and
  // every path seen for it before in this session (never fewer).
  const subs = new Map();
  const seenSubmodules = require('../gitlinks.cjs').createMemory();
  const use = new Map(); // root → { busy, last }
  let busy = 0;
  const unclaimed = new Map(); // root → [{ timer, release }]
  let idleTimer = null;
  let queue = Promise.resolve();
  let setupController = null;
  let startController = null;
  let quitting = false;

  const view = () => ({
    state, ready: driver.installed(), error, progress, driver: driver.name,
    folders: mounted.map((root) => path.basename(root) || root), busy,
    downloadBytes: driver.downloadBytes(), available: availability,
  });
  const tell = () => {
    try { onChange(view()); } catch { /* listeners never break the machine */ }
  };
  const move = (event) => {
    state = transition(state, event);
    tell();
  };
  // One change of the machine at a time (start, stop, a new folder, remove).
  function serial(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  function idle() {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    if (busy > 0 || state !== 'running') return;
    idleTimer = setTimer(() => {
      idleTimer = null;
      if (busy === 0 && state === 'running') void stop().catch(() => {});
    }, idleMs);
    idleTimer?.unref?.();
  }
  function useOf(root) {
    if (!use.has(root)) use.set(root, { busy: 0, last: now() });
    return use.get(root);
  }
  function hold(root) {
    busy += 1;
    const entry = useOf(root);
    entry.busy += 1;
    entry.last = now();
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      busy = Math.max(0, busy - 1);
      entry.busy = Math.max(0, entry.busy - 1);
      entry.last = now();
      idle();
      tell();
    };
  }

  /**
   * Why the machine cannot give the isolation it promises on this computer now ('' when it can):
   * WSL in mirrored networking, for one. Then Cowork's commands run as without it (main asks).
   */
  function blocked() {
    try {
      return typeof driver.blocked === 'function' ? String(driver.blocked() || '') : '';
    } catch {
      return 'The virtual machine could not be checked on this computer.';
    }
  }

  /** Whether `root` is a Git worktree folder, from its top-level .git as first seen. */
  function worktree(root) {
    if (typeof root !== 'string' || !root) return false;
    if (!worktrees.has(root)) worktrees.set(root, worktreeFolder(root, { lstat, readFile }) === true);
    return worktrees.get(root);
  }

  /** Whether the private data in `root` keeps it out of the machine, as decided the first time. */
  function privateRoute(root) {
    if (!privateRoutes.has(root)) {
      const hidden = privateOf(root);
      privateRoutes.set(root, hidden.reason ? Object.freeze({ host: true, reason: 'private', detail: hidden.reason }) : Object.freeze({ host: false }));
    }
    return privateRoutes.get(root);
  }

  /**
   * The private places to mask for a command in `root` (a folder that uses the machine), as the
   * folder is now. What cannot be masked any more refuses the command, naming it; the folder stays
   * in the machine for the session.
   */
  function privateNow(root) {
    const hidden = privateOf(root);
    if (hidden.reason) {
      throw new VmError(`This folder now holds private data that the virtual machine cannot be sure to hide (${hidden.reason}), so the command did not run. Its commands stay in the virtual machine for this session and are refused until that is gone: remove or rename it, then run the command again.`, 'VM_PRIVATE');
    }
    return hidden.paths;
  }

  /** The submodule paths of `root` now ({ paths, trusted, error }), kept for its commands. */
  function submoduleSetOf(root) {
    let set;
    try {
      set = listSubmodules(root);
    } catch {
      set = null;
    }
    if (Array.isArray(set)) set = { paths: set, trusted: set, error: null };
    if (!set || !Array.isArray(set.paths)) set = { paths: [], trusted: [], error: { reason: 'the Git index could not be read', trusted: true } };
    subs.set(root, set);
    return set;
  }

  /**
   * Where the commands of `root` run (pure of the command, and decided before any card or text):
   * { host: false } in the machine, or { host: true, reason, detail } on this computer as without
   * it: 'worktree' (its top-level .git names a Git folder outside it) or 'submodules' (its Git
   * index cannot be read, or it has more submodules than the machine protects). Nothing a command
   * does in the machine can change this: the top-level .git and the private-data decision as
   * first made are kept, and the index is read-only there.
   */
  function route(root) {
    if (typeof root !== 'string' || !common.mountablePath(root)) return { host: false };
    if (worktree(root)) return { host: true, reason: 'worktree', detail: '' };
    // Private data the guest cannot be sure to mask, as first seen: the host sandbox (or asking).
    const kept = privateRoute(root);
    if (kept.host) return { ...kept };
    const set = submoduleSetOf(root);
    if (set.error && set.error.trusted) return { host: true, reason: 'submodules', detail: set.error.reason };
    return { host: false };
  }

  /** The note for a folder that runs on this computer, once per folder and reason ('' otherwise). */
  function note(root, { ask = false } = {}) {
    const where = route(root);
    if (!where.host) return '';
    const key = `${where.reason}\0${root}`;
    if (noted.has(key)) return '';
    noted.add(key);
    return hostNote(where, { ask });
  }

  async function available() {
    // Set up, or Preferences opened: the driver asks again (WSL's networking mode).
    try { driver.recheck?.(); } catch { /* the answer below says what it can */ }
    const reason = blocked();
    if (reason) {
      availability = { ok: false, reason };
      return availability;
    }
    try {
      availability = await driver.available();
    } catch {
      availability = { ok: false, reason: 'The virtual machine could not be checked on this computer.' };
    }
    return availability;
  }

  async function setup({ onProgress = () => {}, signal = null } = {}) {
    if (driver.installed()) return;
    move('setup');
    error = '';
    setupController = new AbortController();
    const abort = () => setupController?.abort();
    signal?.addEventListener?.('abort', abort, { once: true });
    try {
      await driver.install({
        signal: setupController.signal,
        onProgress: (value) => {
          progress = value && typeof value === 'object' ? { phase: String(value.phase || ''), received: Number(value.received) || 0, total: Number(value.total) || 0 } : null;
          try { onProgress(progress); } catch { /* observers never stop the set-up */ }
          tell();
        },
      });
      progress = null;
      move('downloaded');
    } catch (failure) {
      progress = null;
      const plain = plainError(failure, 'The virtual machine could not be set up.');
      if (plain.code === 'CANCELLED') move('cancelled');
      else {
        error = plain.message;
        move('error');
      }
      throw plain;
    } finally {
      signal?.removeEventListener?.('abort', abort);
      setupController = null;
    }
  }

  /** Cancels a download in progress. */
  function cancelSetup() {
    setupController?.abort();
  }

  // Boots with `roots` shared. First asks the tool: a machine already running (one this session
  // did not start, or a start that was cut off) is force-stopped before its configuration changes.
  async function boot(roots) {
    if (quitting) throw new VmError('ScaleMax is quitting.', 'CANCELLED');
    const list = mountPlan(roots);
    move('start');
    error = '';
    startController = new AbortController();
    try {
      const real = await Promise.resolve(driver.status()).catch(() => 'unknown');
      if (beforeBoot({ real }) === 'force-stop') await driver.stop({ force: true });
      await driver.start({ mounts: list, signal: startController.signal });
    } catch (failure) {
      const cut = startController.signal.aborted;
      startController = null;
      // A start that failed or timed out may have left the machine running.
      await Promise.resolve(driver.stop({ force: true })).catch(() => {});
      if (cut) {
        move('cancelled');
        throw new VmError('The virtual machine was stopped while it started.', 'CANCELLED');
      }
      const plain = plainError(failure, 'The virtual machine could not start.');
      error = plain.message;
      move('error');
      throw plain;
    }
    startController = null;
    mounted = list.map((mount) => mount.location);
    move('started');
    idle();
  }

  async function halt({ force = false } = {}) {
    if (state !== 'running' && state !== 'failed') return;
    move('stop');
    try {
      await driver.stop({ force });
    } catch (failure) {
      error = plainError(failure, 'The virtual machine could not be stopped.').message;
      mounted = [];
      move('error');
      throw failure;
    }
    mounted = [];
    move('stopped');
  }

  /**
   * After a command whose connection dropped: is the machine still there? If not it crashed: it
   * is shown as stopped, with the reason, and the next command starts it again.
   */
  async function checkAlive() {
    if (state !== 'running') return '';
    const real = await Promise.resolve(driver.status()).catch(() => 'unknown');
    if (real === 'running' || state !== 'running') return '';
    mounted = [];
    error = CRASHED;
    move('crashed');
    return `[ScaleMax: ${CRASHED}]`;
  }

  async function ensure({ onProgress, signal } = {}) {
    if (!driver.installed()) await setup({ onProgress, signal });
    return serial(async () => {
      if (state !== 'running') await boot(mounted);
      return view();
    });
  }

  /**
   * Before a command in `root`: the machine runs with `root` shared. Holds the machine for the
   * command (commandLine claims the hold). Resolves the folder search (for lib/sandbox-guard.cjs).
   */
  async function prepare(root) {
    if (!driver.installed()) throw new VmError('The virtual machine for Cowork is not set up. Set it up in Preferences > Cowork.', 'VM_NOT_SET_UP');
    if (typeof root !== 'string' || !common.mountablePath(root)) throw new VmError('That folder cannot be shared with the virtual machine.', 'VM_BAD_FOLDER');
    const reason = blocked();
    if (reason) throw new VmError(reason, 'VM_UNAVAILABLE');
    // A folder that runs on this computer (route()) never reaches here through the reply's policy
    // (lib/vm/service.cjs), which says so to the model and on the approval card. If it changed
    // since (its index became unreadable on this computer), this command does not run anywhere:
    // what it was told is not what would apply. The next command is told the new place.
    const where = route(root);
    if (where.host) {
      const code = { worktree: 'VM_WORKTREE', private: 'VM_PRIVATE' }[where.reason] || 'VM_SUBMODULES';
      throw new VmError(`${whyText(where)}, so its commands cannot run in the virtual machine; from the next command on they run on this computer, as said then. This one did not run: run it again.`, code);
    }
    // Private data that appeared since the decision and cannot be masked: refused, never moved.
    privateNow(root);
    const set = subs.get(root);
    if (set && set.error) {
      throw new VmError(`${set.error.reason}, so the command did not run in the virtual machine (a submodule there could not be kept from being made). This comes from .gitmodules as it is now: fix it (fewer entries, none nested that deep) and the next command runs.`, 'VM_SUBMODULES');
    }
    // The guest finds the .git entries itself (lib/vm/guest.cjs); the host's search is for
    // lib/sandbox-guard.cjs, and a folder too large for it is refused here already. A .git file
    // the search finds deeper in the folder that names a Git folder outside it changes nothing
    // here: the guest refuses to run while it is there, naming it.
    const found = await scan(root);
    if (found && found.complete === false) {
      throw new VmError('This folder is too large to check for Git folders in time, so its commands cannot run in the virtual machine (a Git folder it missed would be writable there). Open a smaller folder, or turn off "Run commands in a virtual machine".', 'VM_FOLDER_TOO_LARGE');
    }
    const release = hold(root);
    try {
      await serial(async () => {
        // Holds other than this one's own.
        const change = state === 'running' ? mountChange({ mounted, root, live: driver.liveMounts, busy: busy - 1 }) : 'boot';
        if (change === 'none') return;
        if (change === 'live') {
          // WSL: idle folders go first, and never more than MAX_FOLDERS at once.
          const gone = evictions({ mounted, use: new Map([...use].map(([key, value]) => [key, key === root ? { ...value, busy: value.busy - 1 } : value])), now: now(), idleMs, max: MAX_FOLDERS });
          if (gone === null) throw new VmError(`The virtual machine already shares ${MAX_FOLDERS} folders that are running commands. Try again when one of them has ended.`, 'VM_BUSY');
          if (gone.length) {
            await driver.removeMounts(mountPlan(gone));
            mounted = mounted.filter((item) => !gone.includes(item));
          }
          await driver.addMounts(mountPlan([root]));
          mounted = [...mounted, root];
          tell();
          return;
        }
        if (change === 'busy') {
          throw new VmError('The virtual machine is running a command for another folder. It needs a restart to add this one: try again when that command has ended, or stop it.', 'VM_BUSY');
        }
        const keep = mounted.filter((item) => item !== root);
        if (change === 'restart') await halt();
        await boot([...keep, root].slice(-MAX_FOLDERS));
      });
    } catch (failure) {
      release();
      throw failure;
    }
    // Claimed by commandLine; let go if the command never starts.
    const claim = { release, timer: null };
    claim.timer = setTimer(() => {
      const list = unclaimed.get(root) || [];
      const index = list.indexOf(claim);
      if (index >= 0) list.splice(index, 1);
      release();
    }, CLAIM_MS);
    claim.timer?.unref?.();
    unclaimed.set(root, [...(unclaimed.get(root) || []), claim]);
    tell();
    return found;
  }

  /**
   * The program to spawn for `command` in `root` (prepared first): { file, args, env, placeholders,
   * release }.
   * `stdin`: 'pipe' (a background command that takes input) or 'closed'; `tty` gives it a terminal;
   * `network` false runs it with loopback only. release(exitCode) lets go of the machine and
   * resolves a note for the command's output when the machine died meanwhile.
   */
  function commandLine(command, { root, tty = false, stdin = 'closed', network = true, task = '' } = {}) {
    if (state !== 'running' || !mounted.includes(root)) throw new VmError('The virtual machine is not ready for this folder. Try the command again.', 'VM_NOT_READY');
    const claim = (unclaimed.get(root) || []).shift();
    let letGo;
    if (claim) {
      clearTimer(claim.timer);
      letGo = claim.release;
    } else letGo = hold(root);
    try {
      const mode = tty ? 'tty' : stdin === 'pipe' ? 'pipe' : 'closed';
      const submodulePaths = (subs.has(root) ? subs.get(root) : submoduleSetOf(root)).paths;
      // The private places the guest masks for this command, as the folder is now.
      const privatePaths = privateNow(root);
      const line = driver.commandLine({ share: guestMount(root), command, mode, network: network !== false, task: taskTag(task), submodules: submodulePaths, privatePaths });
      // What the guest may make in the folder for this command (lib/sandbox-guard.cjs).
      const placeholders = placeholderPaths(root, { lstat, submodules: submodulePaths });
      let done = null;
      const release = (code) => {
        if (done) return done;
        letGo();
        done = connectionLost(code) ? checkAlive().catch(() => '') : Promise.resolve('');
        return done;
      };
      return { ...line, placeholders, release };
    } catch (failure) {
      letGo();
      throw failure;
    }
  }

  /**
   * The seat lib/commands.cjs uses in place of the host sandbox. `task`: the reply's task id (its
   * own home and /tmp in the guest). Only for a folder route() puts in the machine.
   */
  function seat({ network = true, task = '' } = {}) {
    return {
      kind: 'vm',
      driver: driver.name,
      network: network !== false,
      prepare: (root) => prepare(root),
      commandLine: (command, options = {}) => commandLine(command, { ...options, network: network !== false, task }),
      guestPath: (root) => guestMount(root),
    };
  }

  /**
   * Runs one command in `cwd` (a host folder, shared for it) and collects its output.
   * `env` is passed into the guest by name (letters, digits and _ only); nothing else of the host's.
   * @returns {Promise<{ stdout: string, stderr: string, exitCode: number|null }>}
   */
  async function exec({ cwd, command, env = {}, signal = null, onOutput = null, tty = false, network = true, timeoutMs = 10 * 60 * 1000 } = {}) {
    await prepare(cwd);
    const vars = Object.entries(env || {}).filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && typeof value === 'string' && !value.includes('\0'));
    const exports = vars.map(([key, value]) => `export ${key}=${shellQuote(value)}; `).join('');
    const line = commandLine(`${exports}${command}`, { root: cwd, tty, stdin: 'closed', network });
    return new Promise((resolve, reject) => {
      let child;
      const out = [];
      const err = [];
      let size = 0;
      let done = false;
      const finish = (failure, code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', abort);
        void Promise.resolve(line.release(code)).then((note) => {
          if (failure) reject(failure);
          else resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') + (note ? `\n${note}\n` : ''), exitCode: Number.isInteger(code) ? code : null });
        });
      };
      const abort = () => {
        try { child?.kill('SIGTERM'); } catch { /* gone */ }
        finish(new VmError('The command was cancelled.', 'CANCELLED'));
      };
      const timer = setTimeout(() => {
        try { child?.kill('SIGTERM'); } catch { /* gone */ }
        finish(new VmError('The command took too long.', 'COMMAND_TIMEOUT'));
      }, timeoutMs);
      try {
        // Its input stays open while it runs: the guest ends a command whose connection closed.
        child = spawnImpl(line.file, line.args, { env: line.env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (failure) {
        finish(new VmError(`The command could not start: ${failure.message}`, 'COMMAND_FAILED'));
        return;
      }
      if (signal?.aborted) abort();
      else signal?.addEventListener?.('abort', abort, { once: true });
      const collect = (into) => (chunk) => {
        const bytes = Buffer.from(chunk);
        if (size < EXEC_LIMIT) into.push(bytes.subarray(0, EXEC_LIMIT - size));
        size += bytes.length;
        try { onOutput?.(bytes.toString('utf8')); } catch { /* observers never stop it */ }
      };
      child.stdout?.on('data', collect(out));
      child.stderr?.on('data', collect(err));
      child.stdin?.on?.('error', () => {});
      child.on('error', (failure) => finish(new VmError(`The command could not start: ${failure.message}`, 'COMMAND_FAILED')));
      child.on('close', (code) => finish(null, code));
    });
  }

  function stop() {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    return serial(() => halt());
  }

  /**
   * ScaleMax quits: a start in progress is cut off, and the machine is told to stop (forced, by a
   * process of its own that outlives ScaleMax); nothing waits for it.
   */
  function quit() {
    // will-quit runs twice when something holds the first quit back: one stop is enough.
    if (quitting) return;
    quitting = true;
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    cancelSetup();
    const starting = state === 'starting';
    startController?.abort();
    if (state === 'running' || starting) void Promise.resolve(driver.stop({ detached: true, force: starting })).catch(() => {});
  }

  function remove() {
    cancelSetup();
    return serial(async () => {
      if (state === 'running' || state === 'failed') await halt().catch(() => {});
      await driver.remove();
      mounted = [];
      use.clear();
      error = '';
      progress = null;
      state = 'not-set-up';
      tell();
      return view();
    });
  }

  return {
    available, blocked, worktree, route, note, status: view, ensure, setup, cancelSetup, prepare, commandLine, seat, exec, stop, quit, remove, checkAlive,
    ready: () => driver.installed(),
    driver,
  };
}

/** One word for the guest shell: single-quoted. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

module.exports = { createVm, hostDriver, shellQuote, plainError, hostNote, whyText, CLAIM_MS, CRASHED, WORKTREE_NOTE, WORKTREE_NOTE_ASK, ...common };
