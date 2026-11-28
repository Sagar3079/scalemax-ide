'use strict';
// A stand-in driver for tests (and the window's preview): no virtual machine, no downloads. It
// records what the manager asked of it and "runs" commands with /bin/sh on the host when asked to
// (hostShell), so the seam through lib/commands.cjs and lib/jobs.cjs can be exercised.
const { VmError, guestArgv } = require('./common.cjs');

function createFakeDriver({ installed = false, available = { ok: true, reason: '' }, liveMounts = false, bytes = 123 * 1024 * 1024, failStart = null, hostShell = false } = {}) {
  const calls = [];
  const state = { installed, running: false, mounts: [] };
  return {
    name: 'fake', liveMounts, calls, state,
    async available() { calls.push(['available']); return available; },
    installed: () => state.installed,
    downloadBytes: () => (state.installed ? 0 : bytes),
    async install({ onProgress = () => {} } = {}) {
      calls.push(['install']);
      onProgress({ phase: 'downloading-image', received: bytes / 2, total: bytes });
      onProgress({ phase: 'ready', received: bytes, total: bytes });
      state.installed = true;
    },
    async status() { return state.running ? 'Running' : 'Stopped'; },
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
    async stop({ detached = false } = {}) {
      calls.push(['stop', detached]);
      state.running = false;
      state.mounts = [];
    },
    async remove() {
      calls.push(['remove']);
      state.installed = false;
      state.running = false;
    },
    commandLine({ guestCwd, command, mode = 'closed', term = 'dumb' }) {
      calls.push(['commandLine', guestCwd, mode]);
      if (hostShell) return { file: '/bin/sh', args: ['-c', command], env: { FAKE_VM: '1' } };
      return { file: 'fake-vm', args: ['shell', guestCwd, ...guestArgv(command, { mode, term })], env: { FAKE_VM: '1' } };
    },
  };
}

module.exports = { createFakeDriver };
