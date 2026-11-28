'use strict';

// How much memory a helper process uses (lib/documents/isolate.cjs ends a parse past its limit):
// Electron's own list of the app's processes first, then the operating system, by pid. Each
// reader is small and returns bytes, or null when it cannot tell (the caller treats unknown as
// a reason to stop, never as zero). Programs are started with an argument array, no shell.

const fsp = require('node:fs/promises');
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
 *   readFile?: Function, execFile?: Function }} options
 * @returns {(pid: number) => Promise<number|null>} bytes, or null when no source knows
 */
function createProcessMemory({ getAppMetrics = null, platform = process.platform, readFile = fsp.readFile, execFile = childProcess.execFile } = {}) {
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
    return fromSystem(pid);
  };
}

module.exports = { createProcessMemory, parseProcStatus, parsePs, parseTasklist };
