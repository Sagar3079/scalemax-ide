'use strict';

// The separate thread or process that parses a document the app did not just write
// (lib/documents/isolate.cjs starts it): it gets one job with the file's bytes, answers once,
// and is then stopped. It runs as a worker_threads Worker (with a heap limit) or as an Electron
// utility process (with --max-old-space-size), so a file that needs too much memory or time ends
// this process, never the app.
//
// Jobs:
//   { op: 'read', bytes, extension, options: { maxChars, sheet } }  → readDocument()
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

const threads = require('node:worker_threads');
// Listening keeps the thread or process alive until the app stops it after the answer, so the
// answer never races the exit.
if (!threads.isMainThread && threads.parentPort) {
  threads.parentPort.on('message', async (job) => threads.parentPort.postMessage(await handle(job)));
} else if (process.parentPort) {
  // An Electron utility process: messages arrive as { data }.
  process.parentPort.on('message', async (event) => process.parentPort.postMessage(await handle(event?.data)));
}

module.exports = { handle };
