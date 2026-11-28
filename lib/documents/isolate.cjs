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
const QUEUE_LENGTH = 16;
// The helper's whole resident size may not pass this, whichever source measured it. The child
// has a 512 MB V8 heap, and on top of it Electron's own base size (roughly 100 to 150 MB for a
// utility process) and the buffers of the file and its unpacked parts (the zip check caps those
// at 100 MB): a large workbook that is legitimate fits under 900 MB.
//
// What this is and is not: a limit checked by polling, so it is not a hard bound. Between two
// readings the child can grow by its allocation rate times the gap (one synchronous step can
// even double a buffer), and killing it takes a moment too. The worst-case window per source
// (lib/documents/process-memory.cjs) is about 50 ms for Electron's list and for Linux /proc,
// about 0.3 s for macOS `ps` (at most every 250 ms) and about 0.8 s for Windows `tasklist` (at
// most every 500 ms, ~300 ms per call); at an assumed 1 GB/s of allocation that is an overshoot
// of about 50 MB, 300 MB and 800 MB. When no source can read the size at all, the job runs
// unwatched by the parent for at least MEMORY_UNKNOWN_MS of polling (about 6 s when every
// query runs into its own 2 s timeout: three of them) and is then ended. What does hold: a helper cannot
// keep growing for the rest of its 45 s, it is ended at the first reading past the limit, or
// soon after its size stops being readable. Its own watch (parse-child.cjs) and V8's heap limit
// apply as well.
const MEMORY_LIMIT = 900 * 1024 * 1024;
const MEMORY_POLL_MS = 50;
// "Nobody can read its size" (unknown is never zero): at least this many consecutive attempts
// that each completed without a reading, spanning at least MEMORY_UNKNOWN_MS of time in which this
// process was really polling. Then the job is ended with NO_MEMORY_WATCH.
const MEMORY_UNKNOWN_ATTEMPTS = 3;
const MEMORY_UNKNOWN_MS = 3000;
// A gap between two polls longer than this is this process stalling (a synchronous call
// elsewhere in the app), not news about the child: it counts as one poll interval, and the
// attempts that were running across it do not count.
const MEMORY_STALL_MS = 250;
// An attempt that has not answered after this much polling time counts as one that failed (a
// source that hangs must not leave the job unwatched for good).
const MEMORY_ATTEMPT_MS = 5000;
// The child's own exit code when it found itself past the memory limit.
const EXIT_MEMORY = 90;

const errors = {
  memory: () => new DocumentError('Reading the file needed more memory than ScaleMax allows for one document, so it was stopped. The file may be too large or built to be expensive; try a smaller file or a part of it.', 'TOO_LARGE'),
  timeout: (ms) => new DocumentError(`Reading the file took longer than ${Math.round(ms / 1000)} seconds, so it was stopped.`, 'TIMEOUT'),
  crashed: () => new DocumentError('Reading the file stopped unexpectedly (the helper that reads it crashed). The file may be damaged.', 'CRASHED'),
  cancelled: () => new DocumentError('Reading the file was cancelled.', 'CANCELLED'),
  busy: () => new DocumentError('ScaleMax is busy reading other documents; try again in a moment.', 'BUSY'),
  unwatched: () => new DocumentError('ScaleMax could not watch the memory of the helper that reads the file, so it stopped it to be safe. Try again; if it keeps happening, report it.', 'NO_MEMORY_WATCH'),
};

// Exits that mean the helper ran out of memory (anything else before an answer is a crash).
// Confirmed: V8 ends a Node process whose heap is full with abort(), which is SIGABRT on POSIX
// (6, or 128 + 6 as a shell reports it) and exit code 3 from the C runtime's abort() on Windows;
// 0xC0000409 is Windows' fail-fast status, which abort() raises in newer runtimes.
// Assumed (not seen here; taken from Chromium's source): in an Electron utility process the
// out-of-memory handler of Chromium may end the process itself, with a trap instruction on
// macOS and Linux (SIGTRAP, 5, 128 + 5) or with the exception code 0xE0000008
// (base::win::kOomExceptionCode) on Windows. A Chromium CHECK failure also traps, so a rare real
// crash may be reported as memory.
const OUT_OF_MEMORY_EXITS = [
  { platforms: null, codes: ['SIGABRT', 6, -6, 134], confirmed: true },
  { platforms: ['win32'], codes: [3, 0xc0000409, -1073740791], confirmed: true },
  { platforms: ['darwin', 'linux'], codes: ['SIGTRAP', 5, -5, 133], confirmed: false },
  { platforms: ['win32'], codes: [0xe0000008, -536870904], confirmed: false },
];

/** True for an exit code (or signal name) in OUT_OF_MEMORY_EXITS for this platform. */
function isOutOfMemoryExit(code, platform = process.platform) {
  return OUT_OF_MEMORY_EXITS.some((row) => (!row.platforms || row.platforms.includes(platform)) && row.codes.includes(code));
}
const isAbortExit = isOutOfMemoryExit;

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
function createQueue({ concurrency = CONCURRENCY, maxWaitMs = QUEUE_WAIT_MS, maxWaiting = QUEUE_LENGTH } = {}) {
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
      // Each waiting job holds its file (up to 25 MB): the line is short, and full means busy.
      if (running >= concurrency && waiting.length >= maxWaiting) { reject(errors.busy()); return; }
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

const monotonic = () => performance.now();

/**
 * The parent's watch of one helper's memory, driven by `tick()` (every MEMORY_POLL_MS).
 * `memory()` (may be async) answers a size in bytes (a reading), null (it asked and nobody
 * knew, or it failed: a failed attempt), or undefined (it did not ask this time, rate limit: not
 * an attempt). `ready()` is false until the helper can be measured (a utility process has no pid
 * before it spawned, and it gets its job only then): until then nothing is counted.
 * `onLimit()` past `limit`; `onUnwatched()` after MEMORY_UNKNOWN_ATTEMPTS failed attempts in a
 * row over at least MEMORY_UNKNOWN_MS of polling time. One attempt at a time. Injectable clock.
 * `tick()` returns the attempt it started (a promise), or null.
 */
function createMemoryWatch({
  memory, limit, ready = () => true, onLimit, onUnwatched, now = monotonic, pollMs = MEMORY_POLL_MS,
  attempts = MEMORY_UNKNOWN_ATTEMPTS, unknownMs = MEMORY_UNKNOWN_MS, stallMs = MEMORY_STALL_MS, attemptMs = MEMORY_ATTEMPT_MS,
}) {
  let last = null;
  let epoch = 0; // one more after every stall of this process
  let failed = 0; // completed attempts without a reading, since the last reading
  let blindMs = 0; // polling time since the last reading
  let current = null; // the attempt running: { epoch, ageMs }
  let over = false;
  function end(callback) {
    if (over) return;
    over = true;
    callback?.();
  }
  function failedAttempt(attempt) {
    // An attempt that ran across a stall says nothing: the first one after it decides.
    if (attempt.epoch !== epoch) return;
    failed += 1;
    if (failed >= attempts && blindMs >= unknownMs) end(onUnwatched);
  }
  function answered(attempt, size) {
    if (over || current !== attempt) return;
    current = null;
    if (size === undefined) return;
    if (typeof size === 'number' && Number.isFinite(size)) {
      failed = 0;
      blindMs = 0;
      if (size > limit) end(onLimit);
      return;
    }
    failedAttempt(attempt);
  }
  function tick() {
    if (over) return null;
    const time = now();
    const gap = last === null ? 0 : time - last;
    last = time;
    if (!ready()) return null;
    let counted = Math.max(0, gap);
    if (gap > stallMs) {
      epoch += 1;
      counted = pollMs;
    }
    blindMs += counted;
    if (current) {
      current.ageMs += counted;
      if (current.ageMs < attemptMs) return null;
      const stuck = current;
      current = null;
      failedAttempt(stuck);
      if (over) return null;
    }
    const attempt = { epoch, ageMs: 0 };
    current = attempt;
    return Promise.resolve().then(memory).then((size) => answered(attempt, size), () => answered(attempt, null));
  }
  return { tick, get failed() { return failed; }, get blindMs() { return blindMs; } };
}

/**
 * Settles one job: the answer, or the first of time limit, memory limit, abort, crash.
 * `stop()` ends the child; `memory()` and `ready()` as in createMemoryWatch.
 */
function supervise({ timeoutMs, memoryLimit, signal, memory, ready, stop, watch = {} }) {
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
    const memoryWatch = createMemoryWatch({
      ...watch, memory, ready, limit: memoryLimit,
      onLimit: () => finish(errors.memory()), onUnwatched: () => finish(errors.unwatched()),
    });
    poll = setInterval(() => memoryWatch.tick(), watch.pollMs || MEMORY_POLL_MS);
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
  queue = sharedQueue, Worker = require('node:worker_threads').Worker, env = childEnvironment(), watch = {},
} = {}) {
  return (job, { signal = null } = {}) => queue.run(() => {
    let worker = null;
    // A worker shares this process: what the process grew by since the job started.
    const baseline = process.memoryUsage.rss();
    const { done, settle } = supervise({
      timeoutMs, memoryLimit, signal, watch,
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
    worker.once('exit', (code) => settle(code === EXIT_MEMORY || isOutOfMemoryExit(code) ? errors.memory() : errors.crashed()));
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
 *   timeoutMs?: number, heapMb?: number, memoryLimit?: number, childPath?: string, queue?: object, env?: object, watch?: object }} options
 *   processMemory: the size of a process in bytes, null, or undefined when it did not ask
 *   (lib/documents/process-memory.cjs); watch: createMemoryWatch options, for tests
 */
function createUtilityRunner({
  utilityProcess, processMemory = () => null, timeoutMs = LIMITS.parseMs, heapMb = LIMITS.parseHeapMb, memoryLimit = MEMORY_LIMIT,
  childPath = CHILD, queue = sharedQueue, env = childEnvironment(), watch = {},
} = {}) {
  if (typeof utilityProcess?.fork !== 'function') throw new TypeError('Electron\'s utilityProcess is required.');
  return (job, { signal = null } = {}) => queue.run(() => {
    let child = null;
    const { done, settle } = supervise({
      timeoutMs, memoryLimit, signal, watch,
      // Nothing is counted until the process has a pid; it gets its job only once it spawned.
      ready: () => Boolean(child?.pid),
      memory: () => processMemory(child.pid),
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
    // Ended before answering: past its memory limit (its own exit code), out of heap (V8 aborts),
    // or another crash.
    child.once('exit', (code) => settle(code === EXIT_MEMORY || isOutOfMemoryExit(code) ? errors.memory() : errors.crashed()));
    return done;
  }, { signal });
}

module.exports = {
  createWorkerRunner, createUtilityRunner, createQueue, createMemoryWatch, childEnvironment, isAbortExit, isOutOfMemoryExit,
  sharedQueue, OUT_OF_MEMORY_EXITS, CHILD, EXIT_MEMORY, MEMORY_LIMIT, MEMORY_POLL_MS, MEMORY_UNKNOWN_MS, MEMORY_UNKNOWN_ATTEMPTS,
  MEMORY_STALL_MS, MEMORY_ATTEMPT_MS, CONCURRENCY, QUEUE_LENGTH,
};
