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
// runs with that folder mounted (its Git folders read-only), and commandLine() gives the program
// and arguments to spawn. A prepared command holds the machine: the folder list changes (a
// restart, for Lima) only while no command runs. After IDLE_MS with no command it stops by itself.
const childProcess = require('node:child_process');
const path = require('node:path');
const common = require('./common.cjs');

const { VmError, transition, mountPlan, gitDirsOf, mountChange, guestMount, toGuest, explain, IDLE_MS, MAX_FOLDERS } = common;
// A prepared command that never started (it was cancelled) lets go of the machine after this.
const CLAIM_MS = 60 * 1000;
const EXEC_LIMIT = 1024 * 1024;

function hostDriver({ userData, platform = process.platform, ...rest }) {
  if (platform === 'win32') return require('./wsl.cjs').createWslDriver({ userData, ...rest });
  return require('./lima.cjs').createLimaDriver({ userData, platform, ...rest });
}

/**
 * @param {{ driver: object, scan?: (root: string) => Promise<object|null>, idleMs?: number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, onChange?: (status: object) => void,
 *   spawnImpl?: Function }} options
 */
function createVm({ driver, scan = async () => null, idleMs = IDLE_MS, setTimer = setTimeout, clearTimer = clearTimeout, onChange = () => {}, spawnImpl = childProcess.spawn } = {}) {
  if (!driver || typeof driver.commandLine !== 'function') throw new TypeError('A driver is required.');
  let state = driver.installed() ? 'stopped' : 'not-set-up';
  let error = '';
  let progress = null;
  let availability = null;
  // Folders mounted in the running machine (most recent last), their Git folders, and the list.
  let mounted = [];
  const gitDirs = new Map();
  let busy = 0;
  const unclaimed = new Map(); // root → [{ timer }]
  let idleTimer = null;
  let queue = Promise.resolve();
  let setupController = null;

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
  function hold() {
    busy += 1;
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      busy = Math.max(0, busy - 1);
      idle();
      tell();
    };
  }

  async function available() {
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
      if (failure?.code === 'CANCELLED') move('cancelled');
      else {
        error = failure?.message || 'The virtual machine could not be set up.';
        move('error');
      }
      throw failure;
    } finally {
      signal?.removeEventListener?.('abort', abort);
      setupController = null;
    }
  }

  /** Cancels a download in progress. */
  function cancelSetup() {
    setupController?.abort();
  }

  async function boot(roots) {
    const list = mountPlan(roots, gitDirs);
    move('start');
    error = '';
    try {
      await driver.start({ mounts: list });
    } catch (failure) {
      error = failure?.message || explain('');
      move('error');
      throw failure instanceof VmError ? failure : new VmError(error, 'VM_START_FAILED');
    }
    mounted = [...new Set(roots)].slice(-MAX_FOLDERS);
    move('started');
    idle();
  }

  async function halt() {
    if (state !== 'running' && state !== 'failed') return;
    move('stop');
    try {
      await driver.stop();
    } catch (failure) {
      error = failure?.message || 'The virtual machine could not be stopped.';
      mounted = [];
      move('error');
      throw failure;
    }
    mounted = [];
    move('stopped');
  }

  async function ensure({ onProgress, signal } = {}) {
    if (!driver.installed()) await setup({ onProgress, signal });
    return serial(async () => {
      if (state !== 'running') await boot(mounted);
      return view();
    });
  }

  /**
   * Before a command in `root`: the machine runs with `root` mounted. Holds the machine for the
   * command (commandLine claims the hold). Resolves the folder search (for lib/sandbox-guard.cjs).
   */
  async function prepare(root) {
    if (!driver.installed()) throw new VmError('The virtual machine for Cowork is not set up. Set it up in Preferences > Cowork.', 'VM_NOT_SET_UP');
    if (typeof root !== 'string' || !common.mountablePath(root)) throw new VmError('That folder cannot be shared with the virtual machine.', 'VM_BAD_FOLDER');
    const found = await scan(root);
    if (found && found.complete === false) {
      throw new VmError('This folder is too large to check for Git folders in time, so its commands cannot run in the virtual machine (a Git folder it missed would be writable there). Open a smaller folder, or turn off "Run commands in a virtual machine".', 'VM_FOLDER_TOO_LARGE');
    }
    const release = hold();
    try {
      await serial(async () => {
        if (found) gitDirs.set(root, gitDirsOf(found).filter((dir) => toGuest(dir, root)));
        // Holds other than this one's own.
        const change = state === 'running' ? mountChange({ mounted, root, live: driver.liveMounts, busy: busy - 1 }) : 'boot';
        if (change === 'none') return;
        if (change === 'live') {
          const plan = mountPlan([root], gitDirs);
          await driver.addMounts(plan);
          mounted = [...mounted, root];
          tell();
          return;
        }
        if (change === 'busy') {
          throw new VmError('The virtual machine is running a command for another folder. It needs a restart to add this one: try again when that command has ended, or stop it.', 'VM_BUSY');
        }
        const keep = mounted.filter((item) => item !== root);
        if (change === 'restart') await halt();
        await boot([...keep, root]);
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
   * The program to spawn for `command` in `root` (prepared first): { file, args, env, release }.
   * `stdin`: 'pipe' (a background command that takes input) or 'closed'; `tty` gives it a terminal.
   */
  function commandLine(command, { root, tty = false, stdin = 'closed' } = {}) {
    if (state !== 'running' || !mounted.includes(root)) throw new VmError('The virtual machine is not ready for this folder. Try the command again.', 'VM_NOT_READY');
    const claim = (unclaimed.get(root) || []).shift();
    let release;
    if (claim) {
      clearTimer(claim.timer);
      release = claim.release;
    } else release = hold();
    try {
      const mode = tty ? 'tty' : stdin === 'pipe' ? 'pipe' : 'closed';
      const line = driver.commandLine({ guestCwd: guestMount(root), command, mode, term: tty ? 'xterm-256color' : 'dumb' });
      return { ...line, release };
    } catch (failure) {
      release();
      throw failure;
    }
  }

  /** The seat lib/commands.cjs uses in place of the host sandbox. */
  function seat() {
    return {
      kind: 'vm',
      prepare,
      commandLine,
      guestPath: (root) => guestMount(root),
    };
  }

  /**
   * Runs one command in `cwd` (a host folder, mounted for it) and collects its output.
   * `env` is passed into the guest by name (letters, digits and _ only); nothing else of the host's.
   * @returns {Promise<{ stdout: string, stderr: string, exitCode: number|null }>}
   */
  async function exec({ cwd, command, env = {}, signal = null, onOutput = null, tty = false, timeoutMs = 10 * 60 * 1000 } = {}) {
    await prepare(cwd);
    const vars = Object.entries(env || {}).filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && typeof value === 'string' && !value.includes('\0'));
    const exports = vars.map(([key, value]) => `export ${key}=${shellQuote(value)}; `).join('');
    const line = commandLine(`${exports}${command}`, { root: cwd, tty, stdin: 'closed' });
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
        line.release();
        if (failure) reject(failure);
        else resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exitCode: Number.isInteger(code) ? code : null });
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

  /** ScaleMax quits: the machine is told to stop and left to it (nothing waits). */
  function quit() {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    cancelSetup();
    if (state === 'running' || state === 'starting') void Promise.resolve(driver.stop({ detached: true })).catch(() => {});
  }

  function remove() {
    cancelSetup();
    return serial(async () => {
      if (state === 'running' || state === 'failed') await halt().catch(() => {});
      await driver.remove();
      mounted = [];
      gitDirs.clear();
      error = '';
      progress = null;
      state = 'not-set-up';
      tell();
      return view();
    });
  }

  return {
    available, status: view, ensure, setup, cancelSetup, prepare, commandLine, seat, exec, stop, quit, remove,
    ready: () => driver.installed(),
    driver,
  };
}

/** One word for the guest shell: single-quoted. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

module.exports = { createVm, hostDriver, shellQuote, CLAIM_MS, ...common };
