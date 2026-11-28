'use strict';
// The Cowork virtual machine inside the app (main.js wires it): the main-only setting, which
// replies use it, the window's channels (vm:*), the one-time "set it up?" question, and quitting.
//
// The setting ("Run commands in a virtual machine", Preferences > Cowork) is kept by main under
// the state key `vmSettings` ({ coworkVm }), off unless turned on; the window cannot read or write
// it other than through vm:set-enabled. A Cowork reply (mode 'working') runs its commands and
// background jobs in the machine when the setting is on and the machine is set up; it is started
// when a command first needs it. Otherwise, and for every Code reply, commandPolicy() is returned
// unchanged (the host sandbox on macOS and Linux, asking first on Windows).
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

  // Off where the guard starts off (macOS, Windows): commands in the machine can write the project.
  function guardOn() {
    if (enabled() && machine.ready() && guard && typeof guard.enable === 'function' && !guard.enabled()) guard.enable();
  }
  guardOn();

  /** Whether Cowork's commands run in the machine now (the sandbox guard watches them then). */
  function inUse() {
    return enabled() && machine.ready();
  }

  /**
   * The command policy of a reply in `mode`: `base` (main.js commandPolicy()) unless this is a
   * Cowork reply and the machine is on and set up. Then `vm` is the seat lib/commands.cjs uses.
   */
  function policy(base, mode) {
    if (mode !== 'working' || !enabled()) return base;
    if (!machine.ready()) {
      // Asked once per run of ScaleMax: the window offers to set it up.
      if (!asked) {
        asked = true;
        send('vm:needed', view());
      }
      return base;
    }
    guardOn();
    return { ...(base || {}), available: true, sandbox: true, network: true, vm: machine.seat() };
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
    policy, inUse, enabled, channels, view, vm: machine,
    quit: () => machine.quit(),
    dataFolder: path.join(userData, 'vm'),
  };
}

module.exports = { createVmService };
