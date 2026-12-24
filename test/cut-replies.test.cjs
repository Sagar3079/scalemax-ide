'use strict';
// Replies that worked when ScaleMax was killed (lib/cut-replies.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCutReplies, addCutReplies } = require('../lib/cut-replies.cjs');
const { createBackgroundReplies } = require('../lib/background.cjs');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-replies-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'running-replies.json');
  const registry = createBackgroundReplies();
  const timers = [];
  const make = () => createCutReplies({
    file, setTimer: (run) => { timers.push(run); return { unref() {} }; },
    running: () => registry.running().map((entry) => ({ taskId: entry.taskId, message: registry.message(entry, { error: { code: 'CANCELLED' }, closed: 'killed' }) })),
  });
  return { dir, file, registry, timers, make };
}

test('what a running reply has so far is in the file, and goes into its chat at the next start', async (t) => {
  const { dir, file, registry, timers, make } = setup(t);
  const cut = make();
  registry.begin('chat-t1-1', {});
  registry.begin('chat-t2-2', {});
  await cut.save();
  assert.equal(fs.statSync(file).mode & 0o777, process.platform === 'win32' ? fs.statSync(file).mode & 0o777 : 0o600);
  registry.progress('chat-t1-1', { phase: 'delta', kind: 'text', text: 'Half an ans' });
  cut.touch();
  cut.touch();
  assert.equal(timers.length, 1, 'one write for all that comes in a few seconds');
  timers[0]();
  await cut.save();
  // Killed here. The next start:
  const left = make().left();
  const tasks = [
    { id: 't1', messages: [{ role: 'user', text: 'Hi' }] },
    { id: 't2', messages: [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Saved a moment before.' }] },
    { id: 't3', messages: [{ role: 'user', text: 'Stopped long ago, before anything was written' }] },
  ];
  assert.deepEqual(addCutReplies(tasks, left), ['t1']);
  const [, answer] = tasks[0].messages;
  assert.deepEqual([answer.text, answer.interrupted, answer.notice, answer.run], ['Half an ans', 'closed', 'ScaleMax was closed before the reply was finished.', 'chat-t1-1']);
  assert.equal(tasks[1].messages.length, 2);
  assert.equal(tasks[2].messages.length, 1);
  assert.deepEqual(addCutReplies(tasks, left), [], 'once');
  assert.deepEqual(fs.readdirSync(dir), ['running-replies.json'], 'no other file is left');
});

test('a reply that ended is not in it; without any there is no file; a broken file is nothing', async (t) => {
  const { file, registry, make } = setup(t);
  const cut = make();
  registry.begin('chat-t1-1', {});
  await cut.save();
  registry.end('chat-t1-1');
  await cut.save();
  assert.equal(fs.existsSync(file), false);
  registry.begin('chat-t1-2', {});
  const writing = cut.save();
  cut.clear();
  await writing;
  assert.equal(fs.existsSync(file), false, 'quitting: a write under way leaves nothing');
  for (const text of ['', '{', '{"a":1}', '[7,{"taskId":"t"},{"taskId":"t","message":{"role":"user"}}]']) {
    fs.writeFileSync(file, text);
    assert.deepEqual(make().left(), []);
  }
  assert.deepEqual(addCutReplies(null, [{ taskId: 't', message: { role: 'assistant' } }]), []);
});
