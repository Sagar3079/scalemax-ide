'use strict';

// Runs the parsing of a document the app did not just write (document_read, and loading the
// workbook document_update_xlsx changes) away from the app's main process: in a worker_threads
// Worker with a heap limit (the default, and what tests and a windowless app use), or in an
// Electron utility process started with --max-old-space-size (the app: it loads its script from
// inside the asar like the main process does). Either way: one job per thread or process, the
// file's bytes in and only text (or the updated workbook's bytes) out, a hard wall-clock limit,
// and every failure (out of memory, killed at the limit, crashed) a plain DocumentError.
//
// A runner is `(job) => Promise<result>`; lib/documents/parse-child.cjs is the other side.

const path = require('node:path');
const { DocumentError, LIMITS } = require('./common.cjs');

const CHILD = path.join(__dirname, 'parse-child.cjs');

function failure(answer) {
  return new DocumentError(String(answer?.error?.message || 'The file could not be read.').slice(0, 500), typeof answer?.error?.code === 'string' ? answer.error.code : 'BAD_FILE');
}
const outOfMemory = () => new DocumentError('Reading the file needed more memory than ScaleMax allows for one document, so it was stopped. The file may be too large or built to be expensive; try a smaller file or a part of it.', 'TOO_LARGE');
const tooSlow = (ms) => new DocumentError(`Reading the file took longer than ${Math.round(ms / 1000)} seconds, so it was stopped.`, 'TIMEOUT');

// The bytes as a plain Uint8Array copy (structured clone sends it as one).
function message(job) {
  return { ...job, bytes: new Uint8Array(job.bytes) };
}

/**
 * @param {{ timeoutMs?: number, heapMb?: number, childPath?: string, Worker?: Function }} options
 *   childPath is for tests (a script that never answers)
 */
function createWorkerRunner({ timeoutMs = LIMITS.parseMs, heapMb = LIMITS.parseHeapMb, childPath = CHILD, Worker = require('node:worker_threads').Worker } = {}) {
  return (job) => new Promise((resolve, reject) => {
    let settled = false;
    let worker;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // terminate() also stops a thread busy in a loop.
      worker?.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(result);
    };
    // A ref'd timer: the wall-clock limit holds even when nothing else keeps the process alive.
    const timer = setTimeout(() => finish(tooSlow(timeoutMs)), timeoutMs);
    try {
      worker = new Worker(childPath, {
        resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: Math.min(64, Math.max(8, Math.round(heapMb / 8))), stackSizeMb: 4 },
        stdout: true,
        stderr: true,
        execArgv: [],
      });
    } catch {
      finish(new DocumentError('The file could not be read here (no worker thread).', 'NO_WORKER'));
      return;
    }
    // pdf.js and friends may print; nobody needs it.
    worker.stdout?.resume();
    worker.stderr?.resume();
    worker.once('message', (answer) => (answer?.ok ? finish(null, answer.result) : finish(failure(answer))));
    worker.once('error', (error) => finish(error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? outOfMemory() : new DocumentError('Reading the file failed in its worker.', 'BAD_FILE')));
    worker.once('exit', () => finish(outOfMemory()));
    try {
      worker.postMessage(message(job));
    } catch {
      finish(new DocumentError('The file could not be handed to its worker.', 'BAD_FILE'));
    }
  });
}

/**
 * The app's runner: an Electron utility process per job.
 * @param {{ utilityProcess: { fork: Function }, timeoutMs?: number, heapMb?: number, childPath?: string }} options
 */
function createUtilityRunner({ utilityProcess, timeoutMs = LIMITS.parseMs, heapMb = LIMITS.parseHeapMb, childPath = CHILD } = {}) {
  if (typeof utilityProcess?.fork !== 'function') throw new TypeError('Electron\'s utilityProcess is required.');
  return (job) => new Promise((resolve, reject) => {
    let settled = false;
    let child;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill(); } catch { /* already gone */ }
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(tooSlow(timeoutMs)), timeoutMs);
    try {
      child = utilityProcess.fork(childPath, [], { serviceName: 'ScaleMax documents', stdio: 'ignore', execArgv: [`--max-old-space-size=${heapMb}`] });
    } catch {
      finish(new DocumentError('The file could not be read here (no helper process).', 'NO_WORKER'));
      return;
    }
    child.once('spawn', () => {
      try { child.postMessage(message(job)); } catch { finish(new DocumentError('The file could not be handed to its helper process.', 'BAD_FILE')); }
    });
    child.once('message', (answer) => (answer?.ok ? finish(null, answer.result) : finish(failure(answer))));
    // Exited before answering: out of memory, or crashed.
    child.once('exit', () => finish(outOfMemory()));
  });
}

module.exports = { createWorkerRunner, createUtilityRunner, CHILD };
