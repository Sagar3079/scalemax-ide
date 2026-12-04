'use strict';
// A stand-in driver for tests (and the window's preview): no virtual machine, no downloads. It
// records what the manager asked of it and "runs" commands with /bin/sh on the host when asked to
// (hostShell), so the seam through lib/commands.cjs and lib/jobs.cjs can be exercised.
const { VmError } = require('./common.cjs');
const guest = require('./guest.cjs');

function createFakeDriver({ name = 'fake', blocked = '', real = null, installed = false, available = { ok: true, reason: '' }, liveMounts = false, bytes = 123 * 1024 * 1024, failStart = null, hostShell = false } = {}) {
  const calls = [];
  const state = { installed, running: false, mounts: [], real };
  return {
    name, liveMounts, calls, state,
    // Why the machine cannot isolate here ('' when it can): WSL's mirrored networking, for one.
    blocked: () => state.blocked ?? blocked,
    async available() { calls.push(['available']); return available; },
    installed: () => state.installed,
    downloadBytes: () => (state.installed ? 0 : bytes),
    async install({ onProgress = () => {} } = {}) {
      calls.push(['install']);
      onProgress({ phase: 'downloading-image', received: bytes / 2, total: bytes });
      onProgress({ phase: 'ready', received: bytes, total: bytes });
      state.installed = true;
    },
    // What the tool would say; `real` overrides it (a machine left running, a crash).
    async status() { calls.push(['status']); return state.real || (state.running ? 'running' : 'stopped'); },
    async start({ mounts = [] } = {}) {
      calls.push(['start', mounts.map((m) => `${m.writable ? 'rw' : 'ro'}:${m.location}`)]);
      if (failStart) throw new VmError(failStart, 'VM_START_FAILED');
      state.running = true;
      state.mounts = [...mounts];
    },
    async addMounts(list) {
      calls.push(['addMounts', list.map((m) => `${m.writable ? 'rw' : 'ro'}:${m.location}`)]);
      state.mounts.push(...list);
    },
    async removeMounts(list) {
      calls.push(['removeMounts', list.map((m) => m.location)]);
      state.mounts = state.mounts.filter((m) => !list.some((gone) => gone.mountPoint === m.mountPoint));
    },
    async stop({ detached = false, force = false } = {}) {
      calls.push(['stop', detached, force]);
      state.real = null;
      state.running = false;
      state.mounts = [];
    },
    async remove() {
      calls.push(['remove']);
      state.installed = false;
      state.running = false;
    },
    recheck() { calls.push(['recheck']); },
    commandLine({ share, command, mode = 'closed', network = true, task = 'none', submodules = [], privatePaths = [] }) {
      calls.push(['commandLine', share, mode, network]);
      if (hostShell) return { file: '/bin/sh', args: ['-c', command], env: { FAKE_VM: '1' } };
      return { file: 'fake-vm', args: ['run', ...guest.runArgs({ share, command, mode, network, task, submodules, privatePaths })], env: { FAKE_VM: '1' } };
    },
  };
}

module.exports = { createFakeDriver };
