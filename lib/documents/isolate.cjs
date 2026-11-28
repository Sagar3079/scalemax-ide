'use strict';

// Runs the parsing of a document the app did not just write (document_read, and loading the
// workbook document_update_xlsx changes) away from the app's main process: in a worker_threads
// Worker with a heap limit (the default, and what tests and a windowless app use), or in an
// Electron utility process started with --max-old-space-size (the app: it loads its script from
// inside the asar like the main process does). Either way:
//   - one job per thread or process, the file's bytes in and only text (or the updated
//     workbook's bytes) out;
//   - at most two at a time in the whole app (one shared queue); a job waits at most
//     QUEUE_WAIT_MS for its turn, then fails with "busy";
//   - a hard wall-clock limit from the moment the job starts;
//   - memory bounded as a whole, not only the V8 heap: the parent watches the child's memory
//     (the utility process's own size, or for a worker the growth of this process) and ends it
//     past MEMORY_LIMIT; the child watches itself too (lib/documents/parse-child.cjs) and exits
//     with EXIT_MEMORY;
//   - the tool call's abort signal drops a waiting job or ends a running one;
//   - a minimal environment (no keys or tokens of the shell that started the app);
//   - every failure a plain DocumentError that says which it was: too much memory, too slow,
//     crashed, cancelled or busy.
//
// A runner is `(job, { signal }) => Promise<result>`.

const path = require('node:path');
const { DocumentError, LIMITS } = require('./common.cjs');

const CHILD = path.join(__dirname, 'parse-child.cjs');
const CONCURRENCY = 2;
const QUEUE_WAIT_MS = 120_000;
const MEMORY_LIMIT = 1024 * 1024 * 1024;
const MEMORY_POLL_MS = 100;
// The child's own exit code when it found itself past the memory limit.
const EXIT_MEMORY = 90;

const errors = {
  memory: () => new DocumentError('Reading the file needed more memory than ScaleMax allows for one document, so it was stopped. The file may be too large or built to be expensive; try a smaller file or a part of it.', 'TOO_LARGE'),
  timeout: (ms) => new DocumentError(`Reading the file took longer than ${Math.round(ms / 1000)} seconds, so it was stopped.`, 'TIMEOUT'),
  crashed: () => new DocumentError('Reading the file stopped unexpectedly (the helper that reads it crashed). The file may be damaged.', 'CRASHED'),
  cancelled: () => new DocumentError('Reading the file was cancelled.', 'CANCELLED'),
  busy: () => new DocumentError('ScaleMax is busy reading other documents; try again in a moment.', 'BUSY'),
};

function failure(answer) {
  return new DocumentError(String(answer?.error?.message || 'The file could not be read.').slice(0, 500), typeof answer?.error?.code === 'string' ? answer.error.code : 'BAD_FILE');
}

// The bytes as a plain Uint8Array copy (structured clone sends it as one).
function message(job) {
  return { ...job, bytes: new Uint8Array(job.bytes) };
}

/** The environment a parse runs with: enough for Node and the system, nothing else. */
function childEnvironment(source = process.env) {
  const env = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir']) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  return env;
}

/**
 * At most `concurrency` tasks at a time; the rest wait in order, at most `maxWaitMs`.
 * `run(start, { signal })`: `start()` returns a promise; an aborted signal drops a waiting task.
 */
function createQueue({ concurrency = CONCURRENCY, maxWaitMs = QUEUE_WAIT_MS } = {}) {
  let running = 0;
  const waiting = [];
  function next() {
    while (running < concurrency && waiting.length) {
      const item = waiting.shift();
      item.begin();
    }
  }
  function run(start, { signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(errors.cancelled()); return; }
      let timer = null;
      const onAbort = () => {
        const index = waiting.indexOf(item);
        if (index === -1) return;
        waiting.splice(index, 1);
        clearTimeout(timer);
        reject(errors.cancelled());
      };
      const item = {
        begin() {
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          running += 1;
          let task;
          try { task = Promise.resolve(start()); } catch (error) { task = Promise.reject(error); }
          task.then(resolve, reject).finally(() => { running -= 1; next(); });
        },
      };
      waiting.push(item);
      next();
      if (!waiting.includes(item)) return;
      signal?.addEventListener?.('abort', onAbort, { once: true });
      // A ref'd timer: the wait is bounded even when nothing else keeps the process alive.
      timer = setTimeout(() => {
        const index = waiting.indexOf(item);
        if (index === -1) return;
        waiting.splice(index, 1);
        signal?.removeEventListener?.('abort', onAbort);
        reject(errors.busy());
      }, maxWaitMs);
    });
  }
  return { run, get running() { return running; }, get waiting() { return waiting.length; } };
}

// The one queue of the app (both runners use it unless a test gives its own).
const sharedQueue = createQueue();

/**
 * Settles one job: the answer, or the first of time limit, memory limit, abort, crash.
 * `stop()` ends the child; `memory()` is its size in bytes now (0 when unknown).
 */
function supervise({ timeoutMs, memoryLimit, signal, memory, stop }) {
  let settle;
  const done = new Promise((resolve, reject) => {
    let settled = false;
    let poll = null;
    const timer = setTimeout(() => finish(errors.timeout(timeoutMs)), timeoutMs);
    const onAbort = () => finish(errors.cancelled());
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener?.('abort', onAbort);
      try { stop(); } catch { /* already gone */ }
      if (error) reject(error);
      else resolve(result);
    }
    settle = finish;
    if (signal?.aborted) { finish(errors.cancelled()); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    poll = setInterval(() => {
      let size = 0;
      try { size = memory(); } catch { size = 0; }
      if (size > memoryLimit) finish(errors.memory());
    }, MEMORY_POLL_MS);
    poll.unref?.();
  });
  return { done, settle };
}

/**
 * @param {{ timeoutMs?: number, heapMb?: number, memoryLimit?: number, childPath?: string,
 *   queue?: object, Worker?: Function, env?: object }} options childPath is for tests
 */
function createWorkerRunner({
  timeoutMs = LIMITS.parseMs, heapMb = LIMITS.parseHeapMb, memoryLimit = MEMORY_LIMIT, childPath = CHILD,
  queue = sharedQueue, Worker = require('node:worker_threads').Worker, env = childEnvironment(),
} = {}) {
  return (job, { signal = null } = {}) => queue.run(() => {
    let worker = null;
    // A worker shares this process: what the process grew by since the job started.
    const baseline = process.memoryUsage.rss();
    const { done, settle } = supervise({
      timeoutMs, memoryLimit, signal,
      memory: () => process.memoryUsage.rss() - baseline,
      stop: () => { worker?.terminate().catch(() => {}); },
    });
    try {
      worker = new Worker(childPath, {
        resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: Math.min(64, Math.max(8, Math.round(heapMb / 8))), stackSizeMb: 4 },
        stdout: true,
        stderr: true,
        execArgv: [],
        env,
        workerData: { memoryLimit },
      });
    } catch {
      settle(new DocumentError('The file could not be read here (no worker thread).', 'NO_WORKER'));
      return done;
    }
    // pdf.js and friends may print; nobody needs it.
    worker.stdout?.resume();
    worker.stderr?.resume();
    worker.once('message', (answer) => (answer?.ok ? settle(null, answer.result) : settle(failure(answer))));
    worker.once('error', (error) => settle(error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? errors.memory() : errors.crashed()));
    worker.once('exit', (code) => settle(code === EXIT_MEMORY ? errors.memory() : errors.crashed()));
    try {
      worker.postMessage(message(job));
    } catch {
      settle(new DocumentError('The file could not be handed to its worker.', 'BAD_FILE'));
    }
    return done;
  }, { signal });
}

/**
 * The app's runner: an Electron utility process per job.
 * @param {{ utilityProcess: { fork: Function }, processMemory?: (pid: number) => number,
 *   timeoutMs?: number, heapMb?: number, memoryLimit?: number, childPath?: string, queue?: object, env?: object }} options
 *   processMemory: the size of a process in bytes (main.js asks app.getAppMetrics())
 */
function createUtilityRunner({
  utilityProcess, processMemory = () => 0, timeoutMs = LIMITS.parseMs, heapMb = LIMITS.parseHeapMb, memoryLimit = MEMORY_LIMIT,
  childPath = CHILD, queue = sharedQueue, env = childEnvironment(),
} = {}) {
  if (typeof utilityProcess?.fork !== 'function') throw new TypeError('Electron\'s utilityProcess is required.');
  return (job, { signal = null } = {}) => queue.run(() => {
    let child = null;
    const { done, settle } = supervise({
      timeoutMs, memoryLimit, signal,
      memory: () => (child?.pid ? processMemory(child.pid) : 0),
      stop: () => { child?.kill(); },
    });
    try {
      child = utilityProcess.fork(childPath, [], {
        serviceName: 'ScaleMax documents',
        stdio: 'ignore',
        execArgv: [`--max-old-space-size=${heapMb}`],
        env: { ...env, SCALEMAX_DOCUMENTS_MEMORY_LIMIT: String(memoryLimit) },
      });
    } catch {
      settle(new DocumentError('The file could not be read here (no helper process).', 'NO_WORKER'));
      return done;
    }
    child.once('spawn', () => {
      try { child.postMessage(message(job)); } catch { settle(new DocumentError('The file could not be handed to its helper process.', 'BAD_FILE')); }
    });
    child.once('message', (answer) => (answer?.ok ? settle(null, answer.result) : settle(failure(answer))));
    // Ended before answering: past its memory limit (its own exit code), or a crash (a V8 heap
    // overflow included: the process cannot say which).
    child.once('exit', (code) => settle(code === EXIT_MEMORY ? errors.memory() : errors.crashed()));
    return done;
  }, { signal });
}

module.exports = { createWorkerRunner, createUtilityRunner, createQueue, childEnvironment, sharedQueue, CHILD, EXIT_MEMORY, MEMORY_LIMIT, CONCURRENCY };
