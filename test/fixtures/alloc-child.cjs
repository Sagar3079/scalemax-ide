'use strict';
// A parse that keeps taking memory outside the V8 heap (Buffers) and never answers
// (test/documents.test.cjs: the memory limit of lib/documents/isolate.cjs).
const kept = [];
require('node:worker_threads').parentPort.on('message', () => {
  setInterval(() => { kept.push(Buffer.alloc(32 * 1024 * 1024, 1)); }, 20);
});
