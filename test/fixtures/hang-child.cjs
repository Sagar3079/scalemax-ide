'use strict';
// A parse that never answers (test/documents.test.cjs: the time limit of lib/documents/isolate.cjs).
require('node:worker_threads').parentPort.on('message', () => { for (;;) { /* busy forever */ } });
