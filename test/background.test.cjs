'use strict';

// Replies that keep working with the window closed (lib/background.cjs) and the message main
// saves for them through the run-id merge automations use (lib/automations.cjs keepReply).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackgroundReplies, shouldNotify, createSleepGuard, taskIdOf, LONG_REPLY_MS } = require('../lib/background.cjs');
const { createAutomations } = require('../lib/automations.cjs');

function contents(id) {
  const sent = [];
  let destroyed = false;
  return { id, sent, send: (channel, value) => sent.push([channel, value]), isDestroyed: () => destroyed, destroy: () => { destroyed = true; } };
}

test('a reply\'s progress goes to its window, numbered, and is kept compactly for a later window', () => {
  const registry = createBackgroundReplies();
  const owner = contents(1);
  registry.begin('chat-task-1-100', { owner });
  assert.equal(registry.get('chat-task-1-100').taskId, 'task-1');
  registry.progress('chat-task-1-100', { phase: 'thinking', round: 0 });
  registry.progress('chat-task-1-100', { phase: 'delta', kind: 'text', text: 'Hel' });
  registry.progress('chat-task-1-100', { phase: 'delta', kind: 'text', text: 'lo' });
  registry.progress('chat-task-1-100', { phase: 'tool', callId: 'step-1', title: 'Ran npm test', serverId: 'Workspace', toolName: 'run_command' });
  registry.progress('chat-task-1-100', { phase: 'tool-output', callId: 'step-1', text: 'a'.repeat(50_000) });
  registry.progress('chat-task-1-100', { phase: 'tool-output', callId: 'step-1', text: 'b'.repeat(50_000) });
  assert.deepEqual(owner.sent.map(([channel, event]) => [channel, event.seq]), [1, 2, 3, 4, 5, 6].map((seq) => ['provider:progress', seq]));
  const { log } = registry.get('chat-task-1-100');
  assert.deepEqual(log.map((event) => event.phase), ['thinking', 'delta', 'tool', 'tool-output']);
  assert.equal(log[1].text, 'Hello');
  assert.equal(log[1].seq, 3);
  assert.equal(Buffer.byteLength(log[3].text), 64 * 1024, 'a command keeps the end of its output');
  assert.ok(log[3].text.endsWith('b'));
});

test('closing the window: detached replies are released to main, re-attached by the next window with their log', () => {
  const registry = createBackgroundReplies();
  const first = contents(1);
  registry.begin('chat-a-1', { owner: first });
  registry.begin('chat-b-2', { owner: first });
  registry.begin('automation-x-3', { kind: 'automation' });
  registry.progress('chat-a-1', { phase: 'delta', kind: 'text', text: 'Working' });
  assert.deepEqual(registry.detachable(1), ['chat-a-1', 'chat-b-2']);
  // The window agreed for one of them only (the other had not been sent yet, say).
  assert.deepEqual(registry.detach(['chat-a-1', 'automation-x-3', 'chat-z-9'], 1), ['chat-a-1']);
  assert.equal(registry.detached('chat-a-1'), true);
  // The close is cancelled: nothing changes hands.
  registry.undetach(1);
  assert.equal(registry.detached('chat-a-1'), false);
  registry.detach(['chat-a-1'], 1);
  first.destroy();
  const released = registry.release(1);
  assert.deepEqual(released.map((entry) => entry.requestId), ['chat-a-1']);
  assert.equal(registry.mainOwned('chat-a-1'), true);
  assert.equal(registry.mainOwned('chat-b-2'), false);
  assert.equal(registry.releasedCount(), 1);
  // Nobody shows it now: progress is only kept.
  registry.progress('chat-a-1', { phase: 'delta', kind: 'text', text: ' on it' });
  assert.equal(first.sent.length, 1);
  // A new window: what it produced so far, then its progress live.
  const second = contents(2);
  const attached = registry.attach(second);
  assert.deepEqual(attached.map((reply) => [reply.requestId, reply.taskId, reply.seq]), [['chat-a-1', 'a', 2]]);
  assert.deepEqual(attached[0].events.map((event) => event.text), ['Working on it']);
  registry.progress('chat-a-1', { phase: 'delta', kind: 'text', text: '!' });
  assert.deepEqual(second.sent.map(([, event]) => event.seq), [3]);
  // Still main's: main saves it, never the window.
  assert.equal(registry.mainOwned('chat-a-1'), true);
  // A reload of that window: nobody shows it again.
  registry.forget(2);
  assert.equal(registry.get('chat-a-1').owner, null);
  registry.end('chat-a-1');
  assert.equal(registry.releasedCount(), 0);
});

test('scheduled runs stream to whichever window is open, and attach when they have a task', () => {
  let open = null;
  const registry = createBackgroundReplies({ windowContents: () => open });
  registry.begin('automation-a1-5', { kind: 'automation', taskId: 'task-9' });
  registry.progress('automation-a1-5', { phase: 'delta', kind: 'text', text: 'x' });
  open = contents(7);
  registry.progress('automation-a1-5', { phase: 'delta', kind: 'text', text: 'y' });
  assert.deepEqual(open.sent.map(([, event]) => event.text), ['y']);
  assert.deepEqual(registry.attach(open).map((reply) => [reply.requestId, reply.kind, reply.events[0].text]), [['automation-a1-5', 'automation', 'xy']]);
  assert.equal(registry.detachable(7).length, 0, 'never asked about on close');
});

test('the message main saves: a finished reply as the window would keep it, an interrupted one from its progress', () => {
  const registry = createBackgroundReplies({ now: () => 1000 });
  const entry = registry.begin('chat-t-1', {});
  const done = registry.message(entry, {
    time: 61_000,
    result: {
      text: 'All green.', toolCalls: [{ server: 'Workspace', tool: 'run_command', ok: true, preview: 'x' }], steps: [{ type: 'tool', title: 'Ran npm test', ok: true }],
      metrics: { costStatus: 'priced', costNanoUsd: 5 }, limit: { reason: 'rounds', rounds: 400 }, todos: [{ content: 'a', status: 'completed' }], thinkingMs: 5,
      picturesLeftOut: 2,
    },
  });
  assert.equal(done.run, 'chat-t-1');
  assert.equal(done.elapsedMs, 60_000);
  assert.equal(done.text, 'All green.');
  assert.deepEqual(done.tools, [{ server: 'Workspace', tool: 'run_command', ok: true }]);
  assert.deepEqual(done.limit, { reason: 'rounds', rounds: 400 });
  assert.match(done.notice, /^2 pictures from this conversation were not sent again/);
  assert.equal(done.interrupted, undefined);

  registry.progress('chat-t-1', { phase: 'delta', kind: 'text', text: 'First I read the tests.' });
  registry.progress('chat-t-1', { phase: 'tool', callId: 'step-1', title: 'Read test.js', serverId: 'Workspace', toolName: 'read_file' });
  registry.progress('chat-t-1', { phase: 'tool-done', callId: 'step-1', ok: true });
  registry.progress('chat-t-1', { phase: 'thinking', round: 1 });
  registry.progress('chat-t-1', { phase: 'delta', kind: 'text', text: 'The fix is' });
  registry.progress('chat-t-1', { phase: 'changes', changes: { id: 'chat-t-1', files: [] } });
  const failed = registry.message(entry, { error: { code: 'PROVIDER_ERROR', message: 'Rate limited', publicMetrics: { costStatus: 'incomplete' } } });
  assert.equal(failed.text, 'The fix is');
  assert.deepEqual(failed.steps, [{ type: 'note', text: 'First I read the tests.' }, { type: 'tool', title: 'Read test.js', ok: true, server: 'Workspace', tool: 'read_file' }]);
  assert.equal(failed.interrupted, 'failed');
  assert.equal(failed.notice, 'The reply ended early: Rate limited');
  assert.deepEqual(failed.metrics, { costStatus: 'incomplete' });
  assert.deepEqual(failed.changes, { id: 'chat-t-1', files: [] });
  assert.equal(registry.message(entry, { error: { code: 'CANCELLED' } }).interrupted, 'stopped');
  const reloaded = registry.message(entry, { error: { code: 'CANCELLED' }, closed: 'reload' });
  assert.deepEqual([reloaded.interrupted, reloaded.notice], ['closed', 'The window was reloaded before the reply was finished.']);
  assert.match(registry.message(entry, { error: { code: 'CANCELLED' }, closed: 'quit' }).notice, /ScaleMax quit/);
});

test('notifications: long replies seen by nobody, and approvals with no window at all', () => {
  const start = 0;
  assert.equal(shouldNotify({ startedAt: start, time: LONG_REPLY_MS - 1, windowOpen: false }), false, 'short replies stay quiet');
  assert.equal(shouldNotify({ startedAt: start, time: LONG_REPLY_MS, windowOpen: false }), true);
  assert.equal(shouldNotify({ startedAt: start, time: LONG_REPLY_MS, windowOpen: true, focused: false }), true);
  assert.equal(shouldNotify({ startedAt: start, time: LONG_REPLY_MS * 10, windowOpen: true, focused: true }), false);
  assert.equal(shouldNotify({ startedAt: start, time: 5, approval: true, windowOpen: false }), true, 'an approval with no window always says so');
  assert.equal(shouldNotify({ startedAt: start, time: 5, approval: true, windowOpen: true, focused: false }), false);
  assert.equal(shouldNotify({ enabled: false, startedAt: start, time: LONG_REPLY_MS, approval: true }), false);
});

test('the computer stays awake while replies run, when the setting allows it', () => {
  const calls = [];
  let next = 1;
  const started = new Set();
  const blocker = {
    start: (type) => { calls.push(['start', type]); started.add(next); return next++; },
    stop: (id) => { calls.push(['stop', id]); started.delete(id); },
    isStarted: (id) => started.has(id),
  };
  let enabled = true;
  const guard = createSleepGuard({ blocker, enabled: () => enabled });
  assert.equal(guard.update(1), true);
  assert.equal(guard.update(3), true);
  assert.equal(guard.update(0), false);
  enabled = false;
  assert.equal(guard.update(2), false);
  assert.deepEqual(calls, [['start', 'prevent-app-suspension'], ['stop', 1]]);
});

test('taskIdOf reads the task of a chat request id', () => {
  assert.equal(taskIdOf('chat-task-1732-ab12-1732000000000'), 'task-1732-ab12');
  assert.equal(taskIdOf('automation-a-1'), '');
});

function memoryStore(initial = {}) {
  let data = structuredClone(initial);
  return {
    readAll: () => structuredClone(data),
    update(mutator) {
      const draft = structuredClone(data);
      mutator(draft);
      data = draft;
      return structuredClone(data);
    },
    get data() { return data; },
  };
}

test('main saves a background reply into its task, and a window save that misses it never drops it', () => {
  const store = memoryStore({ tasks: [{ id: 'task-1', title: 'Fix the build', messages: [{ role: 'user', text: 'Fix it', time: 1 }], createdAt: 1, updatedAt: 1 }] });
  const changes = [];
  const automations = createAutomations({ store, send: async () => ({}), configured: () => true, windowOpen: () => false, notify: (change) => changes.push(change) });
  const message = { role: 'assistant', text: 'Fixed.', time: 50, run: 'chat-task-1-10', main: true };
  const entry = automations.keepReply('task-1', message);
  assert.equal(entry.runId, 'chat-task-1-10');
  assert.deepEqual(store.data.tasks[0].messages.map((item) => item.text), ['Fix it', 'Fixed.']);
  assert.equal(store.data.tasks[0].updatedAt, 50);
  assert.deepEqual(changes.at(-1).run.messages, [message]);
  // Saved once only.
  assert.equal(automations.keepReply('task-1', message), null);
  // The window writes its older copy: the reply is added back until a write shows it.
  automations.fromWindow('tasks', [{ id: 'task-1', title: 'Fix the build', messages: [{ role: 'user', text: 'Fix it', time: 1 }], createdAt: 1, updatedAt: 1 }]);
  assert.deepEqual(store.data.tasks[0].messages.map((item) => item.text), ['Fix it', 'Fixed.']);
  // A reopened window hears about it on open.
  assert.deepEqual(automations.state().runs.map((run) => run.runId), ['chat-task-1-10']);
  automations.fromWindow('tasks', store.data.tasks);
  assert.deepEqual(automations.state().runs, []);
  // A task that is gone gets nothing.
  assert.equal(automations.keepReply('task-gone', { ...message, run: 'chat-task-gone-11' }), null);
});

// ---- Fix round 1 ----------------------------------------------------------------------------
const { noticeText, createWindowGate, createQuitGate, keepsRepliesOnClose } = require('../lib/background.cjs');

test('main saves every reply its window let go of, also one that ends before the window has closed', () => {
  const registry = createBackgroundReplies();
  const owner = contents(1);
  const detached = registry.begin('chat-a-1', { owner });
  const kept = registry.begin('chat-b-2', { owner });
  registry.detach(['chat-a-1'], 1);
  // Not released yet (the page has gone, the window has not closed): main saves it, once.
  assert.equal(registry.claimSave(detached), true);
  assert.equal(registry.claimSave(detached), false);
  // A reply its window kept is the window's to save.
  assert.equal(registry.claimSave(kept), false);
  registry.detach(['chat-b-2'], 1);
  registry.release(1);
  assert.equal(registry.claimSave(kept), true);
});

test('a reload stops only the attached replies the window really shows', () => {
  const registry = createBackgroundReplies();
  registry.begin('chat-a-1', { owner: contents(1) });
  registry.begin('chat-b-2', { owner: contents(1) });
  registry.detach(['chat-a-1', 'chat-b-2'], 1);
  registry.release(1);
  const next = contents(2);
  registry.attach(next);
  registry.shown(['chat-a-1'], 2);
  assert.equal(registry.stopsWith('chat-a-1', 2), true);
  assert.equal(registry.stopsWith('chat-b-2', 2), false, 'its task was busy: the window never showed it');
  assert.equal(registry.stopsWith('chat-unknown-3', 2), true, 'a reply that is not main\'s is the window\'s');
});

test('approvals go only to a window that attached; a reload takes that back', () => {
  const gate = createWindowGate();
  const page = contents(5);
  assert.equal(gate.target(page), null, 'a window still loading is not asked');
  gate.attached(page);
  assert.equal(gate.target(page), page);
  assert.equal(gate.target(contents(6)), null);
  gate.reset(5);
  assert.equal(gate.target(page), null);
  gate.attached(page);
  page.destroy();
  assert.equal(gate.target(page), null);
});

test('a cancelled quit does not turn background replies off', () => {
  const quit = createQuitGate();
  const close = () => keepsRepliesOnClose({ quitting: quit.active(), enabled: true, running: 2 });
  assert.equal(close(), true);
  quit.begin();
  assert.equal(close(), false, 'quitting stops replies');
  quit.cancel();
  assert.equal(close(), true, 'after the quit was cancelled, closing keeps them working again');
  assert.equal(keepsRepliesOnClose({ enabled: false, running: 2 }), false);
  assert.equal(keepsRepliesOnClose({ enabled: true, running: 0 }), false);
  assert.equal(keepsRepliesOnClose({ closing: true, enabled: true, running: 1 }), false);
});

test('notifications name the task and the outcome, never the reply\'s text', () => {
  assert.deepEqual(noticeText('finished', 'Fix the build'), { title: 'A reply finished', body: 'Fix the build: the reply is done.' });
  assert.deepEqual(noticeText('failed', 'Fix the build'), { title: 'A reply ended early', body: 'Fix the build: the reply did not finish. Open it to see why.' });
  assert.match(noticeText('approval', '').body, /^A tool call waits/);
  assert.equal(noticeText.length, 1, 'it takes no reply text');
});

test('a task the window deleted is never brought back by a reply main saved for it', () => {
  const store = memoryStore({ tasks: [{ id: 'task-1', title: 'Doomed', messages: [{ role: 'user', text: 'Go', time: 1 }], createdAt: 1, updatedAt: 1 }, { id: 'task-2', title: 'Other', messages: [], createdAt: 1, updatedAt: 1 }] });
  const automations = createAutomations({ store, send: async () => ({}), configured: () => true, windowOpen: () => true });
  const entry = automations.keepReply('task-1', { role: 'assistant', text: 'Done.', time: 5, run: 'chat-task-1-3' });
  assert.equal(entry.chat, true);
  // The window's write that deleted it arrives after main saved the reply.
  automations.fromWindow('tasks', [{ id: 'task-2', title: 'Other', messages: [], createdAt: 1, updatedAt: 1 }]);
  assert.deepEqual(store.data.tasks.map((task) => task.id), ['task-2']);
  assert.deepEqual(automations.state().runs, [], 'and it is forgotten');
});

// ---- Fix round 2 ----------------------------------------------------------------------------
const { createReplyRunner, shouldConfirmQuit } = require('../lib/background.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

// One reply that the test ends whenever it likes, and who saved it.
function oneReply() {
  const registry = createBackgroundReplies();
  const saves = [];
  const runner = createReplyRunner({ registry, save: (entry) => saves.push(entry.requestId) });
  const answer = deferred();
  const owner = contents(1);
  const running = runner.run('chat-t-1', { owner }, () => answer.promise);
  // Who saves it: main (saves) or the window (the answer it gets back is not marked).
  const outcome = async () => {
    const result = await running.catch((error) => error);
    const byMain = result?.savedByMain === true;
    return { main: saves.length, window: byMain ? 0 : 1, byMain };
  };
  return { registry, answer, outcome };
}

test('exactly one side saves a reply, whatever the order of its end and the window letting go of it', async () => {
  // 1. It ends before main asks: the window has it.
  let reply = oneReply();
  reply.answer.resolve({ text: 'a' });
  await flush();
  assert.deepEqual(reply.registry.beginDetach(['chat-t-1'], 1), [], 'gone already, nothing to ask about');
  assert.deepEqual(await reply.outcome(), { main: 0, window: 1, byMain: false });

  // 2. It ends between the ask and the answer: it waits, then main saves it.
  reply = oneReply();
  reply.registry.beginDetach(['chat-t-1'], 1);
  reply.answer.resolve({ text: 'b' });
  await flush();
  reply.registry.finishDetach(['chat-t-1'], 1);
  assert.deepEqual(await reply.outcome(), { main: 1, window: 0, byMain: true });

  // 3. It ends after the answer: main saves it.
  reply = oneReply();
  reply.registry.beginDetach(['chat-t-1'], 1);
  reply.registry.finishDetach(['chat-t-1'], 1);
  reply.answer.resolve({ text: 'c' });
  assert.deepEqual(await reply.outcome(), { main: 1, window: 0, byMain: true });

  // 4. The window never answers (main gives up after its wait): the window has it.
  reply = oneReply();
  reply.registry.beginDetach(['chat-t-1'], 1);
  reply.answer.resolve({ text: 'd' });
  await flush();
  reply.registry.finishDetach([], 1);
  assert.deepEqual(await reply.outcome(), { main: 0, window: 1, byMain: false });

  // 5. The window answers without it (it could not let go of it): the window has it.
  reply = oneReply();
  reply.registry.beginDetach(['chat-t-1'], 1);
  reply.answer.resolve({ text: 'e' });
  await flush();
  reply.registry.finishDetach(['chat-other'], 1);
  assert.deepEqual(await reply.outcome(), { main: 0, window: 1, byMain: false });

  // 6. It fails while it waits: main saves it, and the failure says so.
  reply = oneReply();
  reply.registry.beginDetach(['chat-t-1'], 1);
  reply.answer.reject(Object.assign(new Error('Rate limited'), { code: 'PROVIDER_ERROR' }));
  await flush();
  reply.registry.finishDetach(['chat-t-1'], 1);
  assert.deepEqual(await reply.outcome(), { main: 1, window: 0, byMain: true });
});

test('the runner settles a reply after it left the registry (the tray counts what still works)', async () => {
  const registry = createBackgroundReplies();
  const counts = [];
  const runner = createReplyRunner({ registry, settled: () => counts.push(registry.running().length) });
  await runner.run('chat-t-2', {}, async () => ({ text: 'x' }));
  assert.deepEqual(counts, [0]);
});

test('"Quit anyway?" only on the first quit attempt, with no window, never once teardown began', () => {
  assert.equal(shouldConfirmQuit({ windows: 0, released: 2 }), true);
  assert.equal(shouldConfirmQuit({ windows: 1, released: 2 }), false, 'a window open: its own prompts decide');
  assert.equal(shouldConfirmQuit({ windows: 0, released: 0 }), false);
  // The second before-quit that teardown raises (setImmediate(app.quit)) never asks.
  assert.equal(shouldConfirmQuit({ quitting: true, windows: 0, released: 2 }), false);
  assert.equal(shouldConfirmQuit({ asked: true, windows: 0, released: 2 }), false);
  // Teardown empties the registry, so nothing counts as working after it.
  const registry = createBackgroundReplies();
  registry.begin('chat-a-1', { owner: contents(1) });
  registry.detach(['chat-a-1'], 1);
  registry.release(1);
  assert.equal(registry.releasedCount(), 1);
  registry.clear();
  assert.equal(registry.releasedCount(), 0);
});

test('a reply that left pictures out says so under it, in main\'s copy and the window\'s', async () => {
  const registry = createBackgroundReplies();
  const entry = registry.begin('chat-t-9', {});
  assert.equal(registry.message(entry, { result: { text: 'x', picturesLeftOut: 2 } }).notice,
    '2 pictures from this conversation were not sent again in this reply, to keep the request within the model\'s limits.');
  const { picturesNotice } = await import('../src/domain.mjs');
  const { picturesNotice: mainNotice } = require('../lib/background.cjs');
  assert.equal(picturesNotice(1), mainNotice(1));
  assert.equal(picturesNotice(0), '');
});

// ---- Fix round 3, part 2: main is the saver of last resort ----------------------------------
// Who ends up with the reply: main saved it (its runner says so), or the window does (its answer
// is unmarked). With main's run id on both copies the merge keeps one; these orderings must end
// with main saving it, the complete copy.
async function lastResort(steps) {
  const registry = createBackgroundReplies();
  const saves = [];
  const runner = createReplyRunner({ registry, save: (entry) => saves.push(entry.requestId) });
  const answer = deferred();
  const running = runner.run('chat-t-1', { owner: contents(1) }, () => answer.promise);
  await steps(registry, answer);
  const result = await running.catch((error) => error);
  return { mainSaved: saves.length, savedByMain: result?.savedByMain === true };
}

test('the window\'s answer never arrives and the window closes: main saves the reply', async () => {
  const outcome = await lastResort(async (registry, answer) => {
    registry.beginDetach(['chat-t-1'], 1);
    registry.finishDetach([], 1, { timedOut: true });
    registry.release(1);
    answer.resolve({ text: 'all of it' });
  });
  assert.deepEqual(outcome, { mainSaved: 1, savedByMain: true });
});

test('the window\'s answer never arrives and the renderer crashes: the reply keeps working, main saves it', async () => {
  const outcome = await lastResort(async (registry, answer) => {
    registry.beginDetach(['chat-t-1'], 1);
    const kept = registry.windowGone(1);
    assert.deepEqual(kept.map((entry) => entry.requestId), ['chat-t-1']);
    assert.equal(registry.stopsWith('chat-t-1', 1), false, 'not stopped with the crashed window');
    answer.resolve({ text: 'all of it' });
  });
  assert.deepEqual(outcome, { mainSaved: 1, savedByMain: true });
});

test('the window\'s answer arrives after the window has closed: main saves it once', async () => {
  const outcome = await lastResort(async (registry, answer) => {
    registry.beginDetach(['chat-t-1'], 1);
    registry.finishDetach([], 1, { timedOut: true });
    registry.release(1);
    // The late answer (main.js detaches what is still that window's): nothing changes now.
    assert.deepEqual(registry.detach(['chat-t-1'], 1), []);
    answer.resolve({ text: 'all of it' });
  });
  assert.deepEqual(outcome, { mainSaved: 1, savedByMain: true });
});

test('the close is cancelled but the hand-back is lost: main still saves it; acknowledged, the window has it', async () => {
  const lost = await lastResort(async (registry, answer) => {
    registry.beginDetach(['chat-t-1'], 1);
    registry.finishDetach(['chat-t-1'], 1);
    assert.deepEqual(registry.handBack(1), ['chat-t-1']);
    answer.resolve({ text: 'all of it' });
  });
  assert.deepEqual(lost, { mainSaved: 1, savedByMain: true });
  const acknowledged = await lastResort(async (registry, answer) => {
    registry.beginDetach(['chat-t-1'], 1);
    registry.finishDetach(['chat-t-1'], 1);
    registry.handBack(1);
    assert.deepEqual(registry.retaken(['chat-t-1'], 1), ['chat-t-1']);
    answer.resolve({ text: 'all of it' });
  });
  assert.deepEqual(acknowledged, { mainSaved: 0, savedByMain: false }, 'the window saves it');
});

test('main\'s complete copy replaces the window\'s cut-off copy of the same reply, in the store and in the window\'s writes', () => {
  const cut = { role: 'assistant', text: 'Half', time: 4, run: 'chat-task-1-3', interrupted: 'closed' };
  const store = memoryStore({ tasks: [{ id: 'task-1', title: 'Job', messages: [{ role: 'user', text: 'Go', time: 1 }, cut], createdAt: 1, updatedAt: 4 }] });
  const automations = createAutomations({ store, send: async () => ({}), configured: () => true, windowOpen: () => true });
  const whole = { role: 'assistant', text: 'All of it.', time: 9, run: 'chat-task-1-3', main: true };
  assert.ok(automations.keepReply('task-1', whole));
  assert.deepEqual(store.data.tasks[0].messages.map((message) => message.text), ['Go', 'All of it.']);
  // The window, which still has its cut-off copy, writes again: main's copy stays.
  automations.fromWindow('tasks', [{ id: 'task-1', title: 'Job', messages: [{ role: 'user', text: 'Go', time: 1 }, cut], createdAt: 1, updatedAt: 4 }]);
  assert.deepEqual(store.data.tasks[0].messages.map((message) => message.text), ['Go', 'All of it.']);
  // Once the window writes main's copy, nothing more is added.
  automations.fromWindow('tasks', store.data.tasks);
  assert.deepEqual(automations.state().runs, []);
  assert.equal(automations.keepReply('task-1', whole), null, 'saved once');
});

// ---- Fix round 4: a cancelled close always hands the reply back ------------------------------
test('a hand-back confirmation counts only from its window, for replies being handed back, once', () => {
  const registry = createBackgroundReplies();
  const owner = contents(1);
  const a = registry.begin('chat-a-1', { owner });
  const b = registry.begin('chat-b-2', { owner });
  const never = registry.begin('chat-c-3', { owner });
  registry.beginDetach(['chat-a-1', 'chat-b-2'], 1);
  // The window did not answer in time: main keeps both.
  registry.finishDetach([], 1, { timedOut: true });
  assert.deepEqual(registry.handBack(1), ['chat-a-1', 'chat-b-2'], 'a reply never asked about is not handed back');
  assert.deepEqual(registry.retaken(['chat-a-1', 'chat-b-2'], 2), [], 'another window cannot take them');
  assert.deepEqual(registry.retaken(['chat-c-3'], 1), [], 'not being handed back');
  assert.equal(never.detached, false);
  assert.deepEqual(registry.retaken(['chat-a-1'], 1), ['chat-a-1']);
  assert.deepEqual(registry.retaken(['chat-a-1'], 1), [], 'once');
  // The window's again: a close now stops it, a reload too; b stays main's.
  assert.equal(registry.claimSave(a), false);
  assert.deepEqual(registry.windowGone(1).map((entry) => entry.requestId), ['chat-b-2']);
  assert.equal(registry.stopsWith('chat-a-1', 1), true);
  assert.equal(registry.stopsWith('chat-b-2', 1), false);
  assert.equal(registry.claimSave(b), true);
});

test('a second close supersedes a hand-back still in flight: its late confirmation is ignored', () => {
  const registry = createBackgroundReplies();
  const entry = registry.begin('chat-a-1', { owner: contents(1) });
  registry.beginDetach(['chat-a-1'], 1);
  registry.finishDetach(['chat-a-1'], 1);
  registry.handBack(1);
  // Close again before the window's confirmation of the cancelled close reaches main.
  registry.beginDetach(['chat-a-1'], 1);
  assert.deepEqual(registry.retaken(['chat-a-1'], 1), []);
  registry.finishDetach(['chat-a-1'], 1);
  assert.equal(entry.detached, true);
  assert.equal(registry.release(1).length, 1, 'main keeps it as the window closes');
});

// --- When a window's page is gone (a reload), and when it only looked that way ---------------

const { watchPageReplaced } = require('../lib/background.cjs');

/** A window's contents that tells its listeners what the test says happened. */
function pageEvents() {
  const listeners = {};
  return {
    on(name, run) { (listeners[name] ||= []).push(run); },
    emit(name, ...args) { for (const run of listeners[name] || []) run({}, ...args); },
    heard: () => Object.keys(listeners).sort(),
  };
}

test('a reload the page holds back replaces nothing: its replies are not stopped', () => {
  // Seen in the app (Electron 45): View > Reload with unsaved files or a running reply reports
  // did-start-loading, then will-prevent-unload, then did-stop-loading, and the page stays.
  const page = pageEvents();
  let replaced = 0;
  watchPageReplaced(page, () => { replaced += 1; });
  page.emit('did-navigate'); // the window's first page
  assert.equal(replaced, 0, 'the first page replaces nothing');
  page.emit('did-start-loading');
  page.emit('will-prevent-unload');
  page.emit('did-stop-loading');
  assert.equal(replaced, 0, 'the page stayed');
  assert.equal(page.heard().includes('did-start-loading'), false, 'a load that starts says nothing about the page');
});

test('a reload that goes ahead replaces the page once it is really there', () => {
  const page = pageEvents();
  let replaced = 0;
  watchPageReplaced(page, () => { replaced += 1; });
  page.emit('did-navigate');
  page.emit('did-start-loading');
  page.emit('did-start-navigation');
  assert.equal(replaced, 0, 'not before the new page took its place');
  page.emit('did-navigate');
  assert.equal(replaced, 1);
  page.emit('did-navigate');
  assert.equal(replaced, 2, 'and again for the next reload');
});

test('an error page in place of the page replaces it too; a load called off does not', () => {
  const page = pageEvents();
  let replaced = 0;
  watchPageReplaced(page, () => { replaced += 1; });
  page.emit('did-fail-load', -6, 'ERR_FILE_NOT_FOUND', 'file:///app/index.html', true);
  assert.equal(replaced, 0, 'a window that never had a page has nothing to stop');
  page.emit('did-navigate');
  page.emit('did-fail-load', -3, 'ERR_ABORTED', 'file:///app/index.html', true);
  assert.equal(replaced, 0, 'called off: the page is still there');
  page.emit('did-fail-load', -6, 'ERR_FILE_NOT_FOUND', 'file:///app/frame.html', false);
  assert.equal(replaced, 0, 'a frame inside the page is not the page');
  page.emit('did-fail-load', -6, 'ERR_FILE_NOT_FOUND', 'file:///app/index.html', true);
  assert.equal(replaced, 1);
});

test('main.js stops a window\'s work when its page is replaced, never when a load merely starts', () => {
  const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.equal(main.includes("'did-start-loading'"), false, 'did-start-loading also fires for a reload that is held back');
  assert.match(main, /watchPageReplaced\(mainWindow\.webContents, \(\) => stopWindowWork\(\{ contentsId \}\)\)/);
  // A page that died comes back by itself, and its replies go on (test/journey does it for real).
  assert.match(main, /'render-process-gone', \(_event, details\) => pageGone\(win, contentsId, details\?\.reason\)/);
});

test('the page of a window dies: its replies go on, main\'s, and the page after it gets them', () => {
  const registry = createBackgroundReplies();
  const window = contents(1);
  registry.begin('chat-a-1', { owner: window });
  registry.begin('chat-b-2', { owner: window });
  registry.begin('automation-x-3', { kind: 'automation' });
  registry.begin('chat-c-4', { owner: contents(2) });
  registry.progress('chat-a-1', { phase: 'delta', kind: 'text', text: 'Half' });
  assert.deepEqual(registry.takeOver(1).map((entry) => entry.requestId), ['chat-a-1', 'chat-b-2']);
  assert.equal(registry.stopsWith('chat-a-1', 1), false, 'the reload that follows does not stop them');
  assert.equal(registry.mainOwned('chat-c-4'), false);
  assert.deepEqual(registry.attach(window).filter((reply) => reply.kind === 'chat').map((reply) => reply.requestId), ['chat-a-1', 'chat-b-2']);
  registry.shown(['chat-a-1'], 1);
  // It dies again: shown there or not, they are taken once more.
  assert.deepEqual(registry.takeOver(1).map((entry) => entry.requestId), ['chat-a-1', 'chat-b-2']);
  assert.equal(registry.claimSave(registry.get('chat-a-1')), true, 'main saves them');
});

test('"Stop and close": the replies end with the window, and nothing waits for them', () => {
  const registry = createBackgroundReplies();
  const window = contents(1);
  registry.begin('chat-a-1', { owner: window });
  registry.begin('chat-b-2', { owner: window });
  registry.beginDetach(['chat-a-1', 'chat-b-2'], 1);
  registry.finishDetach(['chat-a-1', 'chat-b-2'], 1);
  registry.stopOnClose(['chat-a-1', 'chat-b-2']);
  assert.deepEqual(registry.stoppingWith(1), ['chat-a-1', 'chat-b-2']);
  // Unsaved files, and the user stays: they go on.
  assert.deepEqual(registry.handBack(1), ['chat-a-1', 'chat-b-2']);
  assert.deepEqual(registry.stoppingWith(1), []);
  registry.stopOnClose(['chat-a-1']);
  registry.release(1);
  assert.equal(registry.releasedCount(), 1, 'only the other one keeps ScaleMax running');
  assert.equal(registry.message(registry.get('chat-a-1'), { error: { code: 'CANCELLED' } }).notice, 'Stopped before an answer was written.');
});

test('an answer the provider\'s filter cut says so when main saves it', () => {
  const registry = createBackgroundReplies();
  const entry = registry.begin('chat-a-1', {});
  assert.equal(registry.message(entry, { result: { text: 'Half', cutBy: 'filter' } }).notice, 'The model\'s provider stopped this answer here.');
  assert.equal(registry.message(entry, { result: { text: 'Whole' } }).notice, undefined);
});

test('of the live figures only the newest is kept, outside the log, and a later window gets it last', () => {
  const registry = createBackgroundReplies();
  const first = contents(1);
  const id = 'chat-m-1';
  registry.begin(id, { owner: first });
  registry.progress(id, { phase: 'tool', callId: 's1', title: 'Ran npm test', serverId: 'Workspace', toolName: 'run_command' });
  for (let index = 0; index < 25_000; index += 1) registry.progress(id, { phase: 'meter', tps: index, writing: true, context: index, limit: 400_000 });
  assert.equal(first.sent.length, 25_001, 'the window saw every one');
  // They never crowd out what the reply produced: output still arrives, neighbouring text still joins.
  registry.progress(id, { phase: 'tool-output', callId: 's1', text: 'all ' });
  registry.progress(id, { phase: 'meter', tps: 50, writing: false, context: 5, limit: 400_000 });
  registry.progress(id, { phase: 'tool-output', callId: 's1', text: 'green' });
  registry.progress(id, { phase: 'delta', kind: 'text', text: 'Do' });
  registry.progress(id, { phase: 'meter', tps: 61.5, writing: true, context: 84_210, limit: 400_000 });
  registry.progress(id, { phase: 'delta', kind: 'text', text: 'ne' });
  const { log } = registry.get(id);
  assert.deepEqual(log.map((event) => [event.phase, event.text]), [['tool', undefined], ['tool-output', 'all green'], ['delta', 'Done']]);
  registry.detach([id], 1);
  first.destroy();
  registry.release(1);
  const [reply] = registry.attach(contents(2));
  assert.deepEqual(reply.events.map((event) => event.phase), ['tool', 'tool-output', 'delta', 'meter']);
  const { tps, context, limit } = reply.events.at(-1);
  assert.deepEqual({ tps, context, limit }, { tps: 61.5, context: 84_210, limit: 400_000 });
  // A reply that has none yet hands over none.
  registry.begin('chat-n-2', { owner: contents(3) });
  registry.detach(['chat-n-2'], 3);
  registry.release(3);
  assert.deepEqual(registry.attach(contents(4)).find((item) => item.requestId === 'chat-n-2').events, []);
});
