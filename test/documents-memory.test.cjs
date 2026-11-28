'use strict';

// The parent's watch of a document helper's memory (lib/documents/isolate.cjs createMemoryWatch)
// and the operating-system readers' rate limits (lib/documents/process-memory.cjs). Most tests
// drive the watch with an injected clock; a few run the utility-process runner for real time
// with a stand-in utilityProcess.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  createMemoryWatch, createUtilityRunner, createQueue, isOutOfMemoryExit, OUT_OF_MEMORY_EXITS,
  MEMORY_LIMIT, MEMORY_UNKNOWN_ATTEMPTS, MEMORY_UNKNOWN_MS,
} = require('../lib/documents/isolate.cjs');
const { createProcessMemory, SYSTEM_EVERY_MS } = require('../lib/documents/process-memory.cjs');

const MB = 1024 * 1024;
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A watch on a fake clock; `run(untilMs)` polls every 50 ms of that clock.
function fakeWatch({ memory, ready = () => true, limit = MEMORY_LIMIT }) {
  const clock = { now: 0 };
  const ended = [];
  const watch = createMemoryWatch({
    memory, ready, limit, now: () => clock.now,
    onLimit: () => ended.push({ kind: 'memory', at: clock.now }), onUnwatched: () => ended.push({ kind: 'unwatched', at: clock.now }),
  });
  async function tickAt(time) {
    clock.now = time;
    watch.tick();
    await flush();
  }
  async function run(untilMs, stepMs = 50) {
    while (clock.now + stepMs <= untilMs) await tickAt(clock.now + stepMs);
  }
  return { clock, ended, watch, tickAt, run };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// A stand-in utilityProcess: a pid after `pidAfterMs`, then 'spawn'; it answers `answerAfterMs`
// after it got its job, or exits with `exitCode`.
function utility({ pidAfterMs = 0, answerAfterMs = 0, exitCode } = {}) {
  const forks = [];
  return {
    forks,
    fork() {
      const child = new EventEmitter();
      child.killed = false;
      child.kill = () => { child.killed = true; return true; };
      child.postMessage = () => {
        if (exitCode !== undefined) setImmediate(() => child.emit('exit', exitCode));
        else setTimeout(() => child.emit('message', { ok: true, result: { text: 'answered' } }), answerAfterMs);
      };
      setTimeout(() => { child.pid = 6161; child.emit('spawn'); }, pidAfterMs);
      forks.push(child);
      return child;
    },
  };
}
const job = () => ({ op: 'read', bytes: Buffer.from('x'), extension: '.pdf' });

test('a stall of this process between two polls does not end a healthy job', async () => {
  let fail = false;
  const w = fakeWatch({ memory: async () => (fail ? null : 100 * MB) });
  await w.run(1000);
  // The look that runs across the stall fails; the 5 s gap is this process, not the child.
  fail = true;
  w.watch.tick();
  w.clock.now += 5000;
  await flush();
  fail = false;
  await w.tickAt(w.clock.now + 50);
  await w.run(w.clock.now + 2000);
  assert.deepEqual(w.ended, []);
  // Even when every look after a stall fails, the 5 s count as one poll, not as 3 s of budget.
  fail = true;
  await w.tickAt(w.clock.now + 5000);
  await w.tickAt(w.clock.now + 50);
  await w.tickAt(w.clock.now + 50);
  await w.tickAt(w.clock.now + 50);
  assert.deepEqual(w.ended, [], 'three failed looks, but only 0.2 s of polling');
});

test('a real 1.5 s stall of this process does not end a running parse', async () => {
  const run = createUtilityRunner({ utilityProcess: utility({ answerAfterMs: 2500 }), processMemory: async () => 100 * MB, timeoutMs: 20_000, queue: createQueue() });
  const answer = run(job());
  await new Promise((resolve) => setTimeout(resolve, 200));
  const until = Date.now() + 1500;
  while (Date.now() < until) { /* a synchronous call elsewhere in the app */ }
  assert.equal((await answer).text, 'answered');
});

test('nothing is counted before the helper has a pid', async () => {
  let pid = false;
  const w = fakeWatch({ ready: () => pid, memory: async () => 100 * MB });
  await w.run(2000);
  pid = true;
  await w.run(6000);
  assert.deepEqual(w.ended, []);
  // A helper whose pid appears only after 2 s (a cold start slowed by antivirus) finishes.
  const run = createUtilityRunner({ utilityProcess: utility({ pidAfterMs: 2000, answerAfterMs: 200 }), processMemory: async () => 100 * MB, timeoutMs: 20_000, queue: createQueue() });
  assert.equal((await run(job())).text, 'answered');
});

test('three completed looks in a row without a reading, over at least 3 s, end the job', async () => {
  assert.equal(MEMORY_UNKNOWN_ATTEMPTS, 3);
  assert.equal(MEMORY_UNKNOWN_MS, 3000);
  const w = fakeWatch({ memory: async () => null });
  await w.run(2950);
  assert.deepEqual(w.ended, [], 'many failed looks, but less than 3 s');
  await w.run(3100);
  assert.equal(w.ended.length, 1);
  assert.equal(w.ended[0].kind, 'unwatched');
  // Slow looks: two that each fail after 1.6 s are not enough; the third ends it.
  let pending = null;
  const slow = fakeWatch({ memory: () => { pending = deferred(); return pending.promise; } });
  for (let round = 1; round <= 3; round += 1) {
    await slow.run(slow.clock.now + 1600);
    pending.resolve(null);
    await flush();
    assert.equal(slow.ended.length, round === 3 ? 1 : 0, `after look ${round}`);
    await slow.tickAt(slow.clock.now + 50);
  }
  assert.equal(slow.ended[0].kind, 'unwatched');
});

test('a system query that takes 1.5 s and then answers keeps the job; its 2 s timeout is one failed look', async () => {
  let pending = null;
  const w = fakeWatch({ memory: () => { pending = deferred(); return pending.promise; } });
  await w.run(1500);
  pending.resolve(100 * MB);
  await flush();
  await w.tickAt(w.clock.now + 50);
  pending.resolve(100 * MB);
  await w.run(w.clock.now + 500);
  assert.deepEqual(w.ended, []);
  // Every query times out after 2 s (null): two are not the end, the third is.
  const t = fakeWatch({ memory: () => { pending = deferred(); return pending.promise; } });
  for (let round = 1; round <= 3; round += 1) {
    await t.run(t.clock.now + 2000);
    pending.resolve(null);
    await flush();
    assert.equal(t.ended.length, round === 3 ? 1 : 0, `after timeout ${round}`);
    await t.tickAt(t.clock.now + 50);
  }
  // For real: the first look takes 1.5 s, the helper answers at 2 s.
  let first = true;
  const processMemory = () => {
    if (!first) return Promise.resolve(100 * MB);
    first = false;
    return new Promise((resolve) => setTimeout(() => resolve(100 * MB), 1500));
  };
  const run = createUtilityRunner({ utilityProcess: utility({ answerAfterMs: 2000 }), processMemory, timeoutMs: 20_000, queue: createQueue() });
  assert.equal((await run(job())).text, 'answered');
});

test('ps is asked at most 4 times a second and tasklist at most twice, one query at a time', async () => {
  assert.deepEqual(SYSTEM_EVERY_MS, { linux: 0, darwin: 250, win32: 500 });
  for (const [platform, most] of [['darwin', 4], ['win32', 2]]) {
    const clock = { now: 0 };
    let calls = 0;
    const execFile = (file, args, options, callback) => { calls += 1; callback(null, platform === 'darwin' ? '1000\n' : '"a.exe","6161","Console","1","1,000 K"'); };
    const read = createProcessMemory({ platform, execFile, getAppMetrics: () => [], now: () => clock.now });
    const answers = [];
    for (clock.now = 0; clock.now < 1000; clock.now += 50) answers.push(await read(6161));
    assert.equal(calls, most, platform);
    assert.equal(answers.filter((value) => value === 1000 * 1024).length, most);
    assert.ok(answers.filter((value) => value !== 1000 * 1024).every((value) => value === undefined), 'a skipped look is "not asked", not "unknown"');
  }
  // One in flight: a query that takes long blocks the next ones until it answers.
  const clock = { now: 0 };
  const held = [];
  const read = createProcessMemory({ platform: 'darwin', getAppMetrics: () => [], now: () => clock.now, execFile: (f, a, o, callback) => held.push(callback) });
  const slow = read(6161);
  await flush();
  clock.now = 600;
  assert.equal(await read(6161), undefined);
  assert.equal(held.length, 1);
  held[0](null, '2000\n');
  assert.equal(await slow, 2000 * 1024);
  clock.now = 700;
  const next = read(6161);
  await flush();
  assert.equal(held.length, 2);
  held[1](null, '3000\n');
  assert.equal(await next, 3000 * 1024);
  // /proc is a file read: every poll. Electron's list first, with no system query at all.
  let reads = 0;
  const linux = createProcessMemory({ platform: 'linux', getAppMetrics: () => [], now: () => clock.now, readFile: async () => { reads += 1; return 'VmRSS: 10 kB\n'; } });
  for (let i = 0; i < 20; i += 1) await linux(6161);
  assert.equal(reads, 20);
  let execs = 0;
  const listed = createProcessMemory({ platform: 'darwin', getAppMetrics: () => [{ pid: 6161, memory: { workingSetSize: 5 } }], now: () => clock.now, execFile: () => { execs += 1; } });
  for (let i = 0; i < 20; i += 1) assert.equal(await listed(6161), 5 * 1024);
  assert.equal(execs, 0);
});

test('one limit of 900 MB: a helper at 700 MB goes on, one at 950 MB is ended', async () => {
  assert.equal(MEMORY_LIMIT, 900 * MB);
  const fine = fakeWatch({ memory: async () => 700 * MB });
  await fine.run(5000);
  assert.deepEqual(fine.ended, []);
  const big = fakeWatch({ memory: async () => 950 * MB });
  await big.run(100);
  assert.equal(big.ended[0]?.kind, 'memory');
  const run = createUtilityRunner({ utilityProcess: utility({ answerAfterMs: 300 }), processMemory: async () => 700 * MB, timeoutMs: 20_000, queue: createQueue() });
  assert.equal((await run(job())).text, 'answered');
  const tooBig = createUtilityRunner({ utilityProcess: utility({ answerAfterMs: 5000 }), processMemory: async () => 950 * MB, timeoutMs: 20_000, queue: createQueue() });
  await assert.rejects(tooBig(job()), (error) => error.code === 'TOO_LARGE');
});

test('the known out-of-memory exits, confirmed and assumed', async () => {
  for (const row of OUT_OF_MEMORY_EXITS) assert.equal(typeof row.confirmed, 'boolean');
  for (const platform of ['darwin', 'linux']) {
    for (const code of ['SIGABRT', 6, 134, 'SIGTRAP', 5, -5, 133]) assert.equal(isOutOfMemoryExit(code, platform), true, `${platform} ${code}`);
    for (const code of [0, 1, 3, 139, 0xe0000008, null]) assert.equal(isOutOfMemoryExit(code, platform), false, `${platform} ${code}`);
  }
  for (const code of [3, 0xc0000409, -1073740791, 0xe0000008, -536870904, 134]) assert.equal(isOutOfMemoryExit(code, 'win32'), true, `win32 ${code}`);
  for (const code of ['SIGTRAP', 133, 1, 0]) assert.equal(isOutOfMemoryExit(code, 'win32'), false, `win32 ${code}`);
  // In the runner, a trap exit is "too much memory" (on this platform's table).
  const trap = process.platform === 'win32' ? 0xe0000008 : 133;
  const run = createUtilityRunner({ utilityProcess: utility({ exitCode: trap }), processMemory: async () => 100 * MB, timeoutMs: 20_000, queue: createQueue() });
  await assert.rejects(run(job()), (error) => error.code === 'TOO_LARGE');
});
