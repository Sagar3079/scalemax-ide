'use strict';

// The separate thread or process that parses a document the app did not just write
// (lib/documents/isolate.cjs starts it): it gets one job with the file's bytes, answers once,
// and is then stopped. It runs as a worker_threads Worker (with a heap limit) or as an Electron
// utility process (with --max-old-space-size), so a file that needs too much memory or time ends
// this process, never the app.
//
// Jobs:
//   { op: 'read', bytes, extension, options: { maxChars, sheet } }  → readDocument()
//   { op: 'archive', bytes, options: { maxChars } }                  → readArchive() (a ZIP the user attached)
//   { op: 'folder', bytes, options: { files, maxChars } }            → readFolder() (a folder the user attached)
//   { op: 'update', bytes, updates, options: { allowLoss } }         → updateXlsx(), bytes back
// Answers: { ok: true, result } or { ok: false, error: { message, code } } (no paths in messages).

const { DocumentError, cleanMessage } = require('./common.cjs');

async function handle(job) {
  try {
    if (!job || !(job.bytes instanceof Uint8Array)) throw new DocumentError('The file did not arrive.', 'BAD_JOB');
    const bytes = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
    if (job.op === 'read') {
      const { readDocument } = require('./read.cjs');
      return { ok: true, result: await readDocument(bytes, job.extension, job.options || {}) };
    }
    if (job.op === 'archive' || job.op === 'folder') {
      const { readArchive, readFolder } = require('./archive.cjs');
      const { readDocument } = require('./read.cjs');
      return { ok: true, result: await (job.op === 'folder' ? readFolder : readArchive)(bytes, { ...(job.options || {}), readDocument }) };
    }
    if (job.op === 'update') {
      const { updateXlsx } = require('./xlsx.cjs');
      const result = await updateXlsx(bytes, job.updates, job.options || {});
      return { ok: true, result: { ...result, bytes: new Uint8Array(result.bytes) } };
    }
    throw new DocumentError('Unknown document job.', 'BAD_JOB');
  } catch (error) {
    if (error instanceof DocumentError) return { ok: false, error: { message: error.message, code: error.code } };
    return { ok: false, error: { message: `The file could not be read (${cleanMessage(error?.message)}).`, code: 'BAD_FILE' } };
  }
}

/**
 * Ends this thread or process with EXIT_MEMORY once `measure()` passes `limit` (checked every
 * 100 ms, between the parser's steps; the parent also watches from outside, which works while a
 * step runs).
 */
function watchMemory({ limit, measure, exit, everyMs = 100 }) {
  if (!(limit > 0)) return null;
  const timer = setInterval(() => {
    let size = 0;
    try { size = measure(); } catch { size = 0; }
    if (size > limit) exit(EXIT_MEMORY);
  }, everyMs);
  timer.unref?.();
  return timer;
}

const EXIT_MEMORY = 90;
const threads = require('node:worker_threads');
if (!threads.isMainThread) {
  // A worker shares the app's process: its own buffers and external memory (the heap has its limit).
  watchMemory({ limit: Number(threads.workerData?.memoryLimit) || 0, measure: () => { const usage = process.memoryUsage(); return usage.arrayBuffers + usage.external; }, exit: (code) => process.exit(code) });
} else if (process.parentPort) {
  // A utility process is all its own: its whole size.
  watchMemory({ limit: Number(process.env.SCALEMAX_DOCUMENTS_MEMORY_LIMIT) || 0, measure: () => process.memoryUsage.rss(), exit: (code) => process.exit(code) });
}
// Listening keeps the thread or process alive until the app stops it after the answer, so the
// answer never races the exit.
if (!threads.isMainThread && threads.parentPort) {
  threads.parentPort.on('message', async (job) => threads.parentPort.postMessage(await handle(job)));
} else if (process.parentPort) {
  // An Electron utility process: messages arrive as { data }.
  process.parentPort.on('message', async (event) => process.parentPort.postMessage(await handle(event?.data)));
}

module.exports = { handle, watchMemory, EXIT_MEMORY };
