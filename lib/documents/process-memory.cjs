'use strict';

// How much memory a helper process uses (lib/documents/isolate.cjs ends a parse past its limit):
// Electron's own list of the app's processes first, then the operating system, by pid. Each
// reader is small and returns bytes, or null when it cannot tell (the caller treats unknown as
// a reason to stop, never as zero). Programs are started with an argument array, no shell.
//
// The operating system is asked at a bounded rate, per pid, one query in flight at a time; a
// call that comes too soon answers undefined ("not asked", which the caller does not count as
// an attempt). Worst-case window between two readings, the parent polling every 50 ms:
//   - Electron's getAppMetrics(): every poll, so about 50 ms;
//   - Linux /proc/<pid>/status: a file read, every poll, about 50 ms;
//   - macOS `ps`: at most every 250 ms, ~10 to 30 ms each, so about 0.3 s;
//   - Windows `tasklist`: at most every 500 ms, ~300 ms each, so about 0.8 s.
// The overshoot past the limit is the child's allocation rate times that window (at 1 GB/s:
// about 50 MB, 50 MB, 300 MB, 800 MB). A query that runs into its 2 s timeout is one failed
// attempt; three in a row end the job (isolate.cjs).

const fsp = require('node:fs/promises');
const { performance } = require('node:perf_hooks');

/** The least time between two queries of the operating system for one pid, per platform. */
const SYSTEM_EVERY_MS = { linux: 0, darwin: 250, win32: 500 };
const childProcess = require('node:child_process');

/** Linux /proc/<pid>/status: the VmRSS line, in kB. */
function parseProcStatus(text) {
  const match = /^VmRSS:\s+(\d+)\s*kB/im.exec(String(text || ''));
  return match ? Number(match[1]) * 1024 : null;
}

/** macOS `ps -o rss= -p <pid>`: the resident size in KiB. */
function parsePs(text) {
  const value = String(text || '').trim();
  return /^\d+$/.test(value) ? Number(value) * 1024 : null;
}

/** Windows `tasklist /FI "PID eq <pid>" /FO CSV /NH`: the last column, "12,345 K" (any digit grouping). */
function parseTasklist(text, pid) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const cells = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
    if (cells.length < 5 || (pid !== undefined && Number(cells[1]) !== Number(pid))) continue;
    const digits = cells[cells.length - 1].replace(/[^\d]/g, '');
    if (digits) return Number(digits) * 1024;
  }
  return null;
}

function run(execFile, file, args) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { shell: false, timeout: 2000, windowsHide: true, maxBuffer: 64 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout)));
    } catch {
      resolve(null);
    }
  });
}

/**
 * @param {{ getAppMetrics?: () => Array<{pid: number, memory: {workingSetSize: number}}>, platform?: string,
 *   readFile?: Function, execFile?: Function, now?: () => number, everyMs?: number }} options
 * @returns {(pid: number) => Promise<number|null|undefined>} bytes, null when no source knows,
 *   undefined when the system was not asked this time (too soon, or a query still running)
 */
function createProcessMemory({
  getAppMetrics = null, platform = process.platform, readFile = fsp.readFile, execFile = childProcess.execFile,
  now = () => performance.now(), everyMs = SYSTEM_EVERY_MS[platform] ?? 0,
} = {}) {
  // pid → { at: when its last query started, busy: one is running }
  const asked = new Map();
  async function limited(pid) {
    const time = now();
    let state = asked.get(pid);
    if (state && (state.busy || time - state.at < everyMs)) return undefined;
    for (const [other, entry] of asked) if (!entry.busy && time - entry.at > 60_000) asked.delete(other);
    state = { at: time, busy: true };
    asked.set(pid, state);
    try { return await fromSystem(pid); } finally { state.busy = false; }
  }
  async function fromSystem(pid) {
    if (platform === 'linux') {
      try { return parseProcStatus(await readFile(`/proc/${pid}/status`, 'utf8')); } catch { return null; }
    }
    if (platform === 'darwin') return parsePs(await run(execFile, 'ps', ['-o', 'rss=', '-p', String(pid)]));
    if (platform === 'win32') return parseTasklist(await run(execFile, 'tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']), pid);
    return null;
  }
  return async (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    try {
      const metric = typeof getAppMetrics === 'function' ? getAppMetrics().find((item) => item?.pid === pid) : null;
      const size = Number(metric?.memory?.workingSetSize);
      // Electron reports kilobytes.
      if (Number.isFinite(size) && size > 0) return size * 1024;
    } catch { /* the system then */ }
    return limited(pid);
  };
}

module.exports = { createProcessMemory, parseProcStatus, parsePs, parseTasklist, SYSTEM_EVERY_MS };
