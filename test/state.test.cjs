'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../lib/state.cjs');

function stateFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'state.json');
}

// A long reply as it is stored: 200 steps, 12 rounds of usage.
const longReply = (index) => ({
  role: 'assistant', text: 'Done.', time: index,
  steps: Array.from({ length: 200 }, (_, step) => ({ type: 'tool', title: `Read file ${step}`, ok: true, server: 'Workspace', tool: 'read_file', durationMs: 12 })),
  metrics: { model: 'm', usage: { inputTokens: 5, outputTokens: 5 }, rounds: Array.from({ length: 12 }, () => ({ model: 'm', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, costNanoUsd: 3, costMicroUsd: 0 })) },
});

test('hundreds of long replies are saved: the file is limited by its size, not by a small count of values', (t) => {
  const store = createStore(stateFile(t));
  const tasks = [{ id: 't1', title: 'Long', messages: Array.from({ length: 400 }, (_, index) => longReply(index)) }];
  // 100,000 values, the limit before beta 13, were full after about 65 of these.
  store.set('tasks', tasks);
  assert.equal(store.get('tasks')[0].messages.length, 400);
});

test('there is still an end to it: a million values, 12 MB', (t) => {
  const file = stateFile(t);
  const store = createStore(file);
  store.set('settings', { theme: 'dark' });
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.set('tasks', [{ id: 't', numbers: new Array(1_000_001).fill(1) }]), /too many entries/);
  assert.throws(() => store.set('tasks', [{ id: 't', text: 'x'.repeat(12 * 1024 * 1024) }]), /12 MB/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a refused save leaves the file as it was');
});

test('a file somebody else wrote is checked again', (t) => {
  const file = stateFile(t);
  const store = createStore(file);
  store.set('settings', { theme: 'dark' });
  assert.deepEqual(store.get('settings'), { theme: 'dark' });
  fs.writeFileSync(`${file}.new`, JSON.stringify({ tasks: 'not a list' }));
  fs.renameSync(`${file}.new`, file);
  assert.throws(() => store.get('settings'), /tasks must be an array/);
  assert.throws(() => store.get('settings'), /tasks must be an array/, 'and again');
});
