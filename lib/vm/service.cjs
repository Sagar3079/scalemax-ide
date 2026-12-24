'use strict';
// The virtual machine inside the app (main.js wires it): the main-only setting, which replies use
// it, the window's channels (vm:*), the one-time "set it up?" question, and quitting.
//
// The setting ("Virtual machine", Settings > Commands) is kept by main under the state key
// `vmSettings` ({ coworkVm }), off unless turned on; the window cannot read or write it other than
// through vm:set-enabled. The key and the names inside the machine ("cowork", the distribution
// "ScaleMax-Cowork") are from an earlier name of it and stay: another name would leave installed
// machines behind and switch the setting. Every reply runs its commands and background jobs in the
// machine when the setting is on and the machine is set up; it is started when a command first
// needs it. Otherwise, and for chats and schedules stored as `coding` (lib/modes.cjs legacyMode),
// which never used it, commandPolicy() is returned unchanged (the host sandbox on macOS and Linux,
// asking first on Windows). Settings > Commands
// "Network in the sandbox" applies in the machine too: off, a command gets only its own loopback.
// When the driver says the machine cannot isolate commands on this computer now (blocked(): WSL
// in mirrored networking), commands run as without it.
// The sandbox guard (lib/sandbox-guard.cjs) watches the folders VM commands ran in, only those.
const path = require('node:path');
const { createVm, hostDriver } = require('./index.cjs');

/**
 * @param {{ userData: string, store: {readAll: Function, update: Function}, guard?: object,
 *   send?: (channel: string, value: unknown) => void, vm?: object, platform?: string }} options
 */
function createVmService({ userData, store, guard = null, send = () => {}, vm = null, platform = process.platform, driverOptions = {} } = {}) {
  if (!store || typeof store.readAll !== 'function') throw new TypeError('A state store is required.');
  let asked = false;
  let notifyTimer = null;
  const machine = vm || createVm({
    driver: hostDriver({ userData, platform, ...driverOptions }),
    // What of this computer's private data a task folder holds, and ScaleMax's own data folder
    // (common.cjs privateInside): masked in the guest, or the folder does not use the machine.
    appData: userData,
    platform,
    // The Git folders of a task folder, so they can be mounted read-only (lib/sandbox.cjs).
    scan: (root) => (guard ? guard.prepare(root) : Promise.resolve(null)),
    onChange: () => notify(),
  });

  function notify() {
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      send('vm:changed', view());
    }, 200);
    notifyTimer.unref?.();
  }

  function enabled() {
    try {
      return store.readAll().vmSettings?.coworkVm === true;
    } catch {
      return false;
    }
  }

  // VM commands can write the project like bubblewrap ones: the guard watches the folders they ran
  // in (enable() scopes it to those; it never applies to a folder no VM command ran in).
  let guardEnabled = false;
  function guardOn() {
    if (guardEnabled || !enabled() || !machine.ready() || !guard || typeof guard.enable !== 'function') return;
    guardEnabled = true;
    guard.enable();
  }
  guardOn();
  /**
   * At start-up, once the guard has its stored records (main.js, after setAppData): the guard is
   * switched on whatever the setting, so a folder with entries a VM command left untrusted stays
   * protected after a restart with the machine switched off or removed (final review F4 I3). It
   * applies only to folders a VM command (or a sandboxed one) ran in.
   */
  function startGuard() {
    if (guardEnabled || !guard || typeof guard.enable !== 'function') return;
    guardEnabled = true;
    guard.enable();
  }

  /** Why the machine cannot isolate commands here now ('' when it can). */
  function blocked() {
    try {
      return typeof machine.blocked === 'function' ? machine.blocked() : '';
    } catch {
      return 'The virtual machine could not be checked on this computer.';
    }
  }

  /** Whether the commands of `root` run on this computer as without the machine (route()). */
  function hostRoute(root) {
    try {
      if (typeof machine.route === 'function') return machine.route(root).host === true;
      return typeof machine.worktree === 'function' && machine.worktree(root) === true;
    } catch {
      return true;
    }
  }

  /** Whether commands run in the machine now. */
  function inUse() {
    return enabled() && machine.ready() && !blocked();
  }

  /** "Network in the sandbox" (Settings > Commands), on unless turned off. */
  function networkOn() {
    try {
      return store.readAll().settings?.sandboxNetwork !== false;
    } catch {
      return true;
    }
  }

  /**
   * The command policy of a reply: `base` (main.js commandPolicy()) unless the machine is on and
   * set up. Then `vm` is the seat lib/commands.cjs uses. `mode`: the chat's or schedule's stored
   * product ('' for everything made since there is one agent).
   */
  function policy(base, mode, { root = '', task = '' } = {}) {
    if (mode === 'coding' || !enabled() || blocked()) return base;
    const ask = !(base && base.available && base.sandbox);
    // A Git worktree folder (its top-level .git), or one whose submodules cannot be told: as
    // without the machine (the host sandbox, or asking), so the reply's text and the approval
    // card say what really applies, and a note says why, once.
    if (root && machine.ready() && hostRoute(root)) return { ...(base || {}), vmNote: () => machine.note(root, { ask }) };
    if (!machine.ready()) {
      // Asked once per run of ScaleMax: the window offers to set it up.
      if (!asked) {
        asked = true;
        send('vm:needed', view());
      }
      return base;
    }
    guardOn();
    const network = networkOn();
    const vm = machine.seat({ network, task });
    // The machine's own isolation: a reason the host sandbox cannot be used in this folder
    // (sandboxProblem, Linux) does not apply to it.
    return { ...(base || {}), sandboxProblem: '', available: true, sandbox: true, network, vm, vmNote: () => (root ? machine.note(root, { ask }) : '') };
  }

  /**
   * How a command the user is asked about would run, for the approval card: 'vm' / 'vm-offline'
   * in the machine, else what main.js says for the host (`hostValue`).
   */
  function approvalSandbox(reason, mode, hostValue, root = '') {
    if (reason === 'unsandboxed') return hostValue;
    if (mode === 'coding' || !enabled() || !machine.ready() || blocked()) return hostValue;
    if (root && hostRoute(root)) return hostValue;
    return networkOn() ? 'vm' : 'vm-offline';
  }

  function view() {
    return { enabled: enabled(), ...machine.status() };
  }

  function bool(value) {
    if (typeof value !== 'boolean') throw Object.assign(new Error('Choose on or off.'), { code: 'INVALID_VM_SETTING' });
    return value;
  }

  const channels = {
    'vm:status': async () => {
      await machine.available();
      return view();
    },
    'vm:set-enabled': (_event, value) => {
      const on = bool(value);
      store.update((draft) => { draft.vmSettings = { coworkVm: on }; });
      guardOn();
      notify();
      return view();
    },
    // Download, verify and start; progress arrives through vm:changed. Resolves when done.
    'vm:setup': async () => {
      const available = await machine.available();
      if (!available.ok) throw Object.assign(new Error(available.reason), { code: 'VM_UNAVAILABLE' });
      await machine.ensure();
      guardOn();
      return view();
    },
    'vm:cancel': () => {
      machine.cancelSetup();
      return view();
    },
    'vm:stop': async () => {
      await machine.stop();
      return view();
    },
    'vm:remove': async () => {
      await machine.remove();
      return view();
    },
  };

  return {
    policy, inUse, enabled, channels, view, approvalSandbox, startGuard, vm: machine,
    quit: () => machine.quit(),
    dataFolder: path.join(userData, 'vm'),
  };
}

module.exports = { createVmService };
