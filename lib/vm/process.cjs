'use strict';
// The one place lib/vm starts a helper program (limactl, wsl.exe, tar): an argument array,
// never a shell, bounded output, a time limit and cancellation. Commands of the model do not go
// through here (they are spawned by lib/jobs.cjs and lib/workspace.cjs from the line the
// driver builds); lib/vm/index.cjs exec() has its own runner for the probe.
const childProcess = require('node:child_process');

const MAX_OUTPUT = 256 * 1024;
const KILL_GRACE_MS = 3000;

/**
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>} never rejects for a
 *   non-zero exit; rejects with code 'CANCELLED' / 'TIMEOUT' / 'SPAWN_FAILED'.
 */
function runProcess(file, args, { spawnImpl = childProcess.spawn, env, cwd, timeoutMs = 120_000, onLine = null, signal = null, input = null, detached = false } = {}) {
  return new Promise((resolve, reject) => {
    if (detached) {
      // Outlives ScaleMax (a stop at quit): nothing to wait for.
      try {
        const child = spawnImpl(file, args, { env, cwd, shell: false, detached: true, stdio: 'ignore', windowsHide: true });
        child?.on?.('error', () => {});
        child?.unref?.();
        resolve({ code: 0, stdout: '', stderr: '' });
      } catch (error) {
        reject(Object.assign(new Error(`Could not start ${file}.`), { code: 'SPAWN_FAILED', cause: error }));
      }
      return;
    }
    let child;
    try {
      child = spawnImpl(file, args, { env, cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      reject(Object.assign(new Error(`Could not start ${file}.`), { code: 'SPAWN_FAILED', cause: error }));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let partial = '';
    const lines = (text) => {
      if (typeof onLine !== 'function') return;
      partial += text;
      const parts = partial.split(/\r?\n/);
      partial = parts.pop();
      for (const line of parts) {
        try { onLine(line); } catch { /* observers never stop the run */ }
      }
    };
    const stop = () => {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, KILL_GRACE_MS);
      timer.unref?.();
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (error) {
        stop();
        reject(error);
      } else resolve(value);
    };
    const onAbort = () => finish(Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' }));
    const timer = setTimeout(() => finish(Object.assign(new Error(`${file} took too long.`), { code: 'TIMEOUT', stdout, stderr })), timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stdout.length < MAX_OUTPUT) stdout += text;
      lines(text);
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stderr.length < MAX_OUTPUT) stderr += text;
      lines(text);
    });
    child.stdin?.on?.('error', () => {});
    if (input !== null) child.stdin?.end(input);
    else child.stdin?.end();
    child.on('error', (error) => finish(Object.assign(new Error(`Could not start ${file}.`), { code: 'SPAWN_FAILED', cause: error })));
    child.on('close', (code) => finish(null, { code, stdout, stderr }));
  });
}

module.exports = { runProcess, MAX_OUTPUT };
