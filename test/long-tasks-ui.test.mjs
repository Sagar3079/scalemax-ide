import test from 'node:test';
import assert from 'node:assert/strict';

// The window's side of long tasks: the limit note with Continue, replies that work on in the
// background (src/background-ui.js), Preferences > Long tasks (src/long-tasks-ui.js), and the
// fields a reply main saved keeps when the window merges it (src/scheduler.js mergeRun).

function fakeElement(extra = {}) {
  const listeners = {};
  const attributes = {};
  return {
    value: '', disabled: false, hidden: false, dataset: {}, style: { setProperty() {} }, options: [], children: [],
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    listeners, attributes, textContent: '', isConnected: true,
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    removeEventListener() {}, setAttribute(name, value) { attributes[name] = value; }, removeAttribute() {}, focus() { this.focused = true; },
    append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; this.options = items; },
    setSelectionRange() {}, querySelector() { return null; },
    ...extra,
  };
}
const nodes = { '#chat-input': fakeElement() };
globalThis.window = globalThis;
globalThis.document = {
  addEventListener() {},
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: () => [],
  createElement: (tag) => fakeElement({ tag }),
  createElementNS: () => fakeElement({ appendChild: (child) => child }),
  createTextNode: () => fakeElement(),
  activeElement: null,
};

const { default: app } = await import('../src/app.js');
const { renderLimitNote, CONTINUE_PROMPT } = await import('../src/reply-ui.js');
const { normalizeLimit, limitText, normalizeSettings } = await import('../src/domain.mjs');
const { adoptReply, finishAdopted, detachReplies, detachableReplies, bindBackgroundReplies, agreeToDetach, takeRepliesBack } = await import('../src/background-ui.js');
const { bindLongTaskSettings, renderLongTaskSettings, longTaskHours } = await import('../src/long-tasks-ui.js');
const { mergeRun } = await import('../src/scheduler.js');

const input = nodes['#chat-input'];
const ROOT = '/Users/you/project';

function setup({ send } = {}) {
  const sent = [];
  const toasts = [];
  window.scalemaxAPI = {
    provider: {
      send: async (payload) => {
        sent.push(payload);
        return send ? send(payload) : { ok: true, data: { text: `reply ${sent.length}` } };
      },
    },
    store: { set: async () => true },
  };
  const task = { id: 'task-1', title: 'Long job', messages: [], createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  Object.assign(app, {
    tasks: [task], currentTaskId: task.id, replies: new Map(), compactingTasks: new Set(),
    provider: { configured: true, model: 'model-a' }, providerCatalog: [], demoBusy: false, attachment: null,
    leaving: false, saveVersions: {}, savedNow: {}, saveQueue: Promise.resolve(),
    workspace: { root: ROOT, files: [], recent: [], openPath: '', revision: '', dirty: false, tree: {}, expanded: new Set() },
    settings: { ...app.settings, composerMode: 'chat', autoCompact: false, permission: 'basic' },
  });
  for (const name of ['renderChat', 'renderFolder', 'renderTasks', 'renderReplyState', 'updateSendEnabled', 'refreshGit', 'tickTaskRows']) app[name] = () => {};
  app.showToast = (message) => toasts.push(message);
  input.value = '';
  return { task, sent, toasts };
}

test('a reply that stopped at a limit keeps it, says which, and Continue sends the fixed follow-up', async () => {
  const { task, sent } = setup({ send: () => ({ ok: true, data: { text: 'Stopped at step 3.', limit: { reason: 'rounds', rounds: 400 } } }) });
  input.value = 'Migrate the whole project';
  assert.equal(await app.handleSend(), true);
  const reply = task.messages.at(-1);
  assert.deepEqual(reply.limit, { reason: 'rounds', rounds: 400 });
  assert.equal(limitText(reply.limit), 'This reply stopped at its limit of 400 tool rounds.');
  assert.equal(limitText({ reason: 'time', hours: 8 }), 'This reply stopped at its time limit (8 hours).');
  assert.equal(normalizeLimit({ reason: 'time', hours: 99 }), null);
  // Continue: the app's own words go out; the user's draft comes back when nothing is sent.
  input.value = 'my draft';
  assert.equal(await app.continueReply(task.id), true);
  assert.equal(sent.at(-1).messages.at(-1).content, CONTINUE_PROMPT);
  assert.equal(task.messages.at(-2).text, CONTINUE_PROMPT);
  app.replies.set(task.id, { requestId: 'busy', taskId: task.id, kind: 'chat', items: [] });
  input.value = 'my draft';
  assert.equal(await app.continueReply(task.id), false);
  assert.equal(input.value, 'my draft');
  app.replies.clear();

  // The note, with Continue only under the newest reply.
  const note = renderLimitNote(reply, { last: true, onContinue: async () => true });
  assert.equal(note.attributes.role, 'note');
  assert.match(note.children[0].textContent, /limit of 400 tool rounds\. Continue/);
  assert.equal(note.children[1].textContent, 'Continue');
  assert.equal(renderLimitNote(reply, { last: false }).children.length, 1);
  assert.equal(renderLimitNote({ text: 'x' }), null);
});

test('a window attaches to a reply main runs in the background: replayed, then followed, then ended by main', () => {
  const { task } = setup();
  const events = [
    { requestId: 'chat-task-1-5', seq: 1, phase: 'thinking', round: 0 },
    { requestId: 'chat-task-1-5', seq: 3, phase: 'delta', kind: 'text', text: 'Working on it' },
  ];
  const reply = adoptReply(app, { requestId: 'chat-task-1-5', taskId: task.id, startedAt: 123, seq: 3, events });
  assert.equal(reply.mainOwned, true);
  assert.equal(reply.sent, true);
  assert.equal(reply.startedAt, 123);
  assert.equal(reply.items[0].text, 'Working on it');
  // An event it was already handed is not applied twice; a newer one is.
  app.onReplyProgress({ requestId: 'chat-task-1-5', seq: 3, phase: 'delta', kind: 'text', text: ' AGAIN' });
  app.onReplyProgress({ requestId: 'chat-task-1-5', seq: 4, phase: 'delta', kind: 'text', text: '!' });
  assert.equal(reply.items[0].text, 'Working on it!');
  // Not for a task this window does not have, nor for one already busy.
  assert.equal(adoptReply(app, { requestId: 'chat-gone-1', taskId: 'gone' }), null);
  assert.equal(adoptReply(app, { requestId: 'chat-task-1-6', taskId: task.id }), null);
  // Main saved it: the live reply ends here, its message arrives with the run merge.
  assert.equal(finishAdopted(app, 'chat-task-1-5'), true);
  assert.equal(app.replies.size, 0);
  assert.equal(finishAdopted(app, 'chat-task-1-5'), false);
});

test('closing with replies running: the window lets go of them and saves nothing for them as cut off', () => {
  const { task } = setup();
  const other = { id: 'task-2', title: 'Other', messages: [], createdAt: 0, updatedAt: 0 };
  app.tasks.push(other);
  const working = app.beginReply(task.id, 'chat-task-1-7');
  working.sent = true;
  const unsent = app.beginReply(other.id, 'chat-task-2-8');
  // Only a reply that was sent can be let go of; the window marks what main then detached.
  assert.deepEqual(detachableReplies(app, ['chat-task-1-7', 'chat-task-2-8', 'nope']), ['chat-task-1-7']);
  assert.deepEqual(detachReplies(app, ['chat-task-1-7']), ['chat-task-1-7']);
  app.persistNow = () => {};
  app.keepRunningReplies();
  // Only the reply that stays here is saved as cut off.
  assert.equal(task.messages.length, 0);
  assert.equal(other.messages.at(-1).interrupted, 'closed');
  assert.equal(unsent.detached, undefined);
});

test('the attach on open shows running replies and their approvals, and focuses a task', async () => {
  const { task } = setup();
  const listeners = {};
  window.scalemaxAPI.provider.onProgress = (callback) => { listeners.progress = callback; return () => {}; };
  let release;
  const attached = new Promise((resolve) => { release = resolve; });
  window.scalemaxAPI.background = {
    attach: () => attached,
    detached: async () => ({ ok: true }),
    onDetach: () => () => {}, onUndetach: () => () => {}, onFinished: () => () => {}, onStarted: () => () => {}, onFocus: () => () => {},
  };
  app.selectTask = (id) => { app.currentTaskId = id; };
  const done = bindBackgroundReplies(app);
  // Progress that arrives while attaching is kept for afterwards.
  listeners.progress({ requestId: 'chat-task-1-9', seq: 2, phase: 'delta', kind: 'text', text: ' and more' });
  release({ ok: true, data: { replies: [{ requestId: 'chat-task-1-9', taskId: task.id, seq: 1, events: [{ seq: 1, phase: 'delta', kind: 'text', text: 'Part one' }] }], approvals: [], focus: task.id } });
  await done;
  assert.equal(app.replyFor('chat-task-1-9').items[0].text, 'Part one and more');
  app.replies.clear();
});

test('Preferences > Long tasks: hours and three switches, saved in the settings', async () => {
  const persisted = [];
  const doc = {
    nodes: {
      '#long-task-hours': fakeElement(), '#replies-background-toggle': fakeElement(), '#reply-notifications-toggle': fakeElement(),
      '#prevent-sleep-toggle': fakeElement(), '#home-schedule-task': fakeElement(), '#automation-name': fakeElement(),
    },
    querySelector(selector) { return this.nodes[selector] || null; },
    createElement: () => fakeElement(),
  };
  const fake = { settings: normalizeSettings({}), persist: async (key) => persisted.push(key), switchView: (view) => { fake.view = view; } };
  assert.deepEqual([fake.settings.longTaskHours, fake.settings.repliesInBackground, fake.settings.replyNotifications, fake.settings.preventSleep], [8, true, true, true]);
  bindLongTaskSettings(fake, doc);
  assert.equal(doc.nodes['#long-task-hours'].value, '8');
  assert.deepEqual(doc.nodes['#long-task-hours'].options.map((option) => option.value), ['1', '2', '4', '8', '12', '24']);
  await doc.nodes['#long-task-hours'].listeners.change[0]({ target: { value: '12' } });
  assert.equal(fake.settings.longTaskHours, 12);
  await doc.nodes['#replies-background-toggle'].listeners.click[0]();
  assert.equal(fake.settings.repliesInBackground, false);
  assert.equal(doc.nodes['#replies-background-toggle'].attributes['aria-checked'], 'false');
  assert.deepEqual(persisted, ['settings', 'settings']);
  assert.equal(normalizeSettings({ longTaskHours: 30 }).longTaskHours, 8);
  assert.equal(normalizeSettings({ longTaskHours: 3, preventSleep: false }).preventSleep, false);
  assert.equal(longTaskHours({ longTaskHours: 3 }), 3);
  renderLongTaskSettings({ settings: { longTaskHours: 3 } }, doc);
  assert.equal(doc.nodes['#long-task-hours'].options.length, 7, 'an unusual saved value is offered too');
  // Cowork's empty task: Schedule a task opens Scheduled tasks at the form.
  doc.nodes['#home-schedule-task'].listeners.click[0]();
  assert.equal(fake.view, 'automation');
  assert.equal(doc.nodes['#automation-name'].focused, true);
});

test('a reply main saved keeps how it ended, its note and its limit when the window merges it', () => {
  const tasks = [{ id: 'task-1', title: 'Long job', messages: [{ role: 'user', text: 'Go', time: 1 }], createdAt: 1, updatedAt: 1 }];
  mergeRun(tasks, {
    runId: 'chat-task-1-5',
    task: { id: 'task-1', title: 'Long job', createdAt: 1, updatedAt: 9 },
    messages: [{
      role: 'assistant', text: 'Stopped here.', time: 9, run: 'chat-task-1-5', interrupted: 'failed', notice: 'The reply ended early: Rate limited',
      limit: { reason: 'time', hours: 8 }, todos: [{ content: 'step', status: 'pending' }], elapsedMs: 5000, reasoning: 'hmm',
    }],
  });
  const message = tasks[0].messages.at(-1);
  assert.equal(message.interrupted, 'failed');
  assert.equal(message.notice, 'The reply ended early: Rate limited');
  assert.deepEqual(message.limit, { reason: 'time', hours: 8 });
  assert.deepEqual(message.todos, [{ content: 'step', status: 'pending' }]);
  assert.equal(message.elapsedMs, 5000);
  assert.equal(tasks[0].title, 'Long job');
});

test('the window never saves a reply it let go of; a deleted task is not re-created by its merge', async () => {
  const { task } = setup({
    // The window let go of this reply while it ran, and main saved it: its answer says so.
    send: () => ({ ok: true, data: { text: 'Finished in the background.', savedByMain: true } }),
  });
  input.value = 'A long job';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(task.messages.map((message) => message.role), ['user'], 'main saves it, not the window');
  const tasks = [{ id: 'task-x', title: 'Kept', messages: [], createdAt: 1, updatedAt: 1 }];
  assert.equal(mergeRun(tasks, { runId: 'chat-gone-1', chat: true, task: { id: 'gone', title: 'Gone', createdAt: 1, updatedAt: 2 }, messages: [{ role: 'assistant', text: 'x', time: 2, run: 'chat-gone-1' }] }), null);
  assert.deepEqual(tasks.map((item) => item.id), ['task-x']);
});

test('a scheduled task\'s first run streams into a task made for it, removed again if the run saves nothing', () => {
  setup();
  const reply = adoptReply(app, { requestId: 'automation-a1-7', taskId: 'task-new', kind: 'automation', task: { id: 'task-new', title: 'Scheduled task · Digest', automationId: 'a1' }, events: [] });
  assert.ok(reply);
  const made = app.tasks.find((item) => item.id === 'task-new');
  assert.deepEqual([made.title, made.automationId, made.placeholder], ['Scheduled task · Digest', 'a1', true]);
  finishAdopted(app, 'automation-a1-7');
  mergeRun(app.tasks, { runId: 'automation-a1-7', task: { id: 'task-new', title: 'Scheduled task · Digest', automationId: 'a1', createdAt: 1, updatedAt: 2 }, messages: [{ role: 'user', text: 'Go', time: 1, run: 'automation-a1-7' }] });
  assert.equal(made.placeholder, undefined, 'it holds the run now');
});

// ---- Fix round 3: the close sequence, seen from the window -----------------------------------
function deferred() {
  let resolve;
  const promise = new Promise((ok) => { resolve = ok; });
  return { promise, resolve };
}
const assistantCopies = (task) => task.messages.filter((message) => message.role === 'assistant').length;
// main saves a reply it kept working: its message arrives through the run merge.
const mainSaves = (task, requestId) => mergeRun(app.tasks, {
  runId: requestId, chat: true, task: { id: task.id, title: task.title, createdAt: 0, updatedAt: 9 },
  messages: [{ role: 'assistant', text: 'Finished in the background.', time: 9, run: requestId }],
});

test('closing: the window agrees, and its close prompt and unload save run before main\'s answer arrives', async () => {
  const sent = deferred();
  const { task } = setup({ send: () => sent.promise });
  input.value = 'A long job';
  const sending = app.handleSend();
  await new Promise((resolve) => setImmediate(resolve));
  const reply = app.currentReply();
  assert.ok(reply?.sent);
  assert.equal(app.holdsUnload(), true, 'a reply of this window holds a reload back');
  // Main asks; the window agrees, and main's answer has not arrived yet.
  const answer = deferred();
  const agreeing = agreeToDetach(app, { detached: () => answer.promise }, { token: 't', requestIds: [reply.requestId] });
  assert.equal(app.holdsUnload(), false, 'no "reply is still running" prompt for a kept reply');
  app.persistNow = () => {};
  app.keepRunningReplies();
  assert.equal(assistantCopies(task), 0, 'the window saves nothing for it on unload');
  answer.resolve({ ok: true, data: { detached: [reply.requestId] } });
  await agreeing;
  mainSaves(task, reply.requestId);
  sent.resolve({ ok: true, data: { text: 'Finished in the background.', savedByMain: true } });
  await sending;
  assert.equal(assistantCopies(task), 1, 'exactly one copy');
});

test('closing: main\'s answer never arrives or keeps nothing, and the window saves the reply once', async () => {
  const sent = deferred();
  const { task } = setup({ send: () => sent.promise });
  input.value = 'A long job';
  const sending = app.handleSend();
  await new Promise((resolve) => setImmediate(resolve));
  const reply = app.currentReply();
  await agreeToDetach(app, { detached: async () => { throw new Error('no answer'); } }, { token: 't', requestIds: [reply.requestId] });
  assert.equal(reply.detached, undefined, 'taken back: main did not keep it');
  assert.equal(app.holdsUnload(), true);
  // Main never detached it, so its answer is not marked: the window saves it.
  sent.resolve({ ok: true, data: { text: 'Done here.' } });
  await sending;
  assert.equal(assistantCopies(task), 1);
});

test('closing is cancelled after the window let go: the reply comes back once and is saved once', async () => {
  const sent = deferred();
  const { task } = setup({ send: () => sent.promise });
  input.value = 'A long job';
  const sending = app.handleSend();
  await new Promise((resolve) => setImmediate(resolve));
  const reply = app.currentReply();
  await agreeToDetach(app, { detached: async () => ({ ok: true, data: { detached: [reply.requestId] } }) }, { token: 't', requestIds: [reply.requestId] });
  assert.equal(app.holdsUnload(), false);
  // The unsaved-tabs prompt was cancelled: main hands the replies back (background:undetach),
  // and they are the window's once main has heard it took them.
  // Main gives a reply back once (lib/background.cjs retaken: only while it is being handed back).
  const handedBack = new Set([reply.requestId]);
  const retaken = { retaken: async ({ requestIds }) => ({ ok: true, data: { retaken: requestIds.filter((id) => handedBack.delete(id)) } }) };
  assert.deepEqual(await takeRepliesBack(app, retaken, [reply.requestId]), [reply.requestId]);
  assert.deepEqual(await takeRepliesBack(app, retaken, [reply.requestId]), [], 'exactly once');
  assert.equal(app.holdsUnload(), true);
  sent.resolve({ ok: true, data: { text: 'Done here.' } });
  await sending;
  assert.equal(assistantCopies(task), 1);
});

test('closing is cancelled but the hand-back is lost: main keeps saving it, and the window saves no second copy', async () => {
  const sent = deferred();
  const { task } = setup({ send: () => sent.promise });
  input.value = 'A long job';
  const sending = app.handleSend();
  await new Promise((resolve) => setImmediate(resolve));
  const reply = app.currentReply();
  await agreeToDetach(app, { detached: async () => ({ ok: true, data: { detached: [reply.requestId] } }) }, { token: 't', requestIds: [reply.requestId] });
  // The window's "I took them back" never reaches main.
  assert.deepEqual(await takeRepliesBack(app, { retaken: async () => { throw new Error('lost'); } }, [reply.requestId]), []);
  assert.equal(reply.detached, true, 'still main\'s');
  mainSaves(task, reply.requestId);
  sent.resolve({ ok: true, data: { text: 'Finished in the background.', savedByMain: true } });
  await sending;
  assert.equal(assistantCopies(task), 1);
});

test('the window\'s cut-off copy gives way to main\'s complete one in the merge', () => {
  const { task } = setup();
  const reply = app.beginReply(task.id, 'chat-task-1-88');
  reply.sent = true;
  app.persistNow = () => {};
  app.keepRunningReplies();
  assert.equal(task.messages.at(-1).interrupted, 'closed');
  mergeRun(app.tasks, {
    runId: 'chat-task-1-88', chat: true, task: { id: task.id, title: task.title, createdAt: 0, updatedAt: 9 },
    messages: [{ role: 'assistant', text: 'The whole answer.', time: 9, run: 'chat-task-1-88', main: true }],
  });
  assert.equal(assistantCopies(task), 1);
  assert.equal(task.messages.at(-1).text, 'The whole answer.');
  assert.equal(task.messages.at(-1).interrupted, undefined);
});

test('if both sides ever save a reply, its run id makes them one copy', () => {
  const { task } = setup();
  const reply = app.beginReply(task.id, 'chat-task-1-77');
  reply.sent = true;
  app.persistNow = () => {};
  app.keepRunningReplies();
  assert.equal(task.messages.at(-1).run, 'chat-task-1-77', 'the unload copy has main\'s run id');
  mainSaves(task, 'chat-task-1-77');
  assert.equal(assistantCopies(task), 1);
});

// ---- Fix round 4: a cancelled close always hands the reply back ------------------------------
// Main (lib/background.cjs, the registry and runner main.js uses) and this window, joined the way
// main.js and preload.js join them. The window's provider.send resolves with what main's runner
// gives back; main's own save arrives through the run merge.
import { createRequire } from 'node:module';
const { createBackgroundReplies, createReplyRunner } = createRequire(import.meta.url)('../lib/background.cjs');

// IPC answers that arrive later than main handled the call (released one by one, in order).
function inFlight() {
  const queue = [];
  return {
    hold: (value) => new Promise((resolve) => queue.push(() => resolve(value))),
    release: async () => { queue.shift()?.(); await new Promise((resolve) => setImmediate(resolve)); },
  };
}

async function mainAndWindow() {
  const sent = deferred();
  const { task } = setup({ send: () => sent.promise });
  input.value = 'A long job';
  const sending = app.handleSend();
  await new Promise((resolve) => setImmediate(resolve));
  const reply = app.currentReply();
  const id = reply.requestId;
  const registry = createBackgroundReplies();
  const owner = { id: 1, send() {}, isDestroyed: () => false };
  const mainSaved = [];
  const runner = createReplyRunner({
    registry,
    save: (entry, outcome) => {
      const message = registry.message(entry, { ...outcome, time: 9 });
      mainSaved.push(message);
      mergeRun(app.tasks, { runId: id, chat: true, task: { id: task.id, title: task.title, createdAt: 0, updatedAt: 9 }, messages: [message] });
    },
  });
  let finish;
  let fail;
  const model = new Promise((ok, no) => { finish = ok; fail = no; });
  const running = runner.run(id, { owner }, () => model);
  // `gone`: that window's page no longer exists, so nothing comes back to it.
  let gone = false;
  void running.then((data) => ({ ok: true, data }), (error) => ({
    ok: false, error: { code: error.code, message: error.message, ...(error.savedByMain ? { savedByMain: true } : {}) },
  })).then((answer) => { if (!gone) sent.resolve(answer); });
  const answers = inFlight();
  const main = {
    // background:detached and background:retaken from window 1 (main.js backgroundChannels).
    detached: ({ requestIds }) => ({ ok: true, data: { detached: registry.finishDetach(requestIds, 1) } }),
    retaken: ({ requestIds }) => ({ ok: true, data: { retaken: registry.retaken(requestIds, 1) } }),
  };
  // Each call is handled by main at once; its answer reaches the window when released.
  const delayed = { detached: (input) => answers.hold(main.detached(input)), retaken: (input) => answers.hold(main.retaken(input)) };
  const immediate = { detached: async (input) => main.detached(input), retaken: async (input) => main.retaken(input) };
  // main.js stopWindowWork: what a close or a reload of window 1 stops (toolLoop.cancel).
  const stopWith = () => {
    if (registry.get(id) && registry.stopsWith(id, 1)) fail(Object.assign(new Error('Provider request was cancelled.'), { code: 'CANCELLED' }));
  };
  return {
    task, id, reply, registry, sending, mainSaved, answers, delayed, immediate,
    finish: (text) => finish({ text }),
    windowClosed: () => { registry.release(1); stopWith(); },
    pageGone: () => { gone = true; },
    windowReloaded: () => { registry.windowGone(1); stopWith(); },
  };
}

// main.js keepWindowReplies (the "Leave anyway?" prompt was cancelled) and the window's answer.
const cancelClose = (h, api) => takeRepliesBack(app, api, h.registry.handBack(1));

test('round 4: the window never answered, the close is cancelled, then "Stop and close" stops the reply', async () => {
  for (const ending of ['close', 'reload']) {
    const h = await mainAndWindow();
    h.registry.beginDetach([h.id], 1);
    // Too busy to answer within 3 seconds: main keeps it (the saver of last resort).
    h.registry.finishDetach([], 1, { timedOut: true });
    assert.equal(h.registry.detached(h.id), true);
    // The window never let go, so it holds the close back; the user picks Cancel.
    assert.equal(app.holdsUnload(), true);
    assert.deepEqual(await cancelClose(h, h.immediate), [h.id], 'the window confirms it, though it never let go');
    assert.equal(h.registry.detached(h.id), false, 'the window owns the reply again');
    // "Stop and close" (or a reload, then "Leave anyway"): the window keeps what it got so far,
    // and the reply stops as the prompt says.
    app.persistNow = () => {};
    app.keepRunningReplies();
    if (ending === 'close') h.windowClosed();
    else h.windowReloaded();
    await h.sending;
    assert.equal(h.mainSaved.length, 0, `${ending}: main does not keep it running and save it`);
    assert.equal(assistantCopies(h.task), 1, `${ending}: exactly one copy`);
    assert.equal(h.task.messages.at(-1).interrupted, 'closed', `${ending}: marked as stopped by the close`);
  }
});

test('round 4: a reply that finishes between the cancel and the hand-back confirmation is saved once, complete', async () => {
  // a. It finishes before main has the window's confirmation: main saves it.
  let h = await mainAndWindow();
  h.registry.beginDetach([h.id], 1);
  h.registry.finishDetach([], 1, { timedOut: true });
  let main = null;
  const late = { retaken: (input) => h.answers.hold(null).then(() => { main = h.immediate.retaken(input); return main; }) };
  const takingBack = cancelClose(h, late);
  h.finish('All of it.');
  await h.sending;
  await h.answers.release();
  assert.deepEqual(await takingBack, [], 'nothing left to take back');
  assert.equal(h.mainSaved.length, 1);
  assert.equal(assistantCopies(h.task), 1);
  assert.equal(h.task.messages.at(-1).text, 'All of it.');
  // b. Main has the confirmation, the window not yet its answer: the window saves it.
  h = await mainAndWindow();
  h.registry.beginDetach([h.id], 1);
  h.registry.finishDetach([], 1, { timedOut: true });
  const confirming = cancelClose(h, h.delayed);
  h.finish('All of it.');
  await h.sending;
  await h.answers.release();
  assert.deepEqual(await confirming, [h.id]);
  assert.equal(h.mainSaved.length, 0);
  assert.equal(assistantCopies(h.task), 1);
  assert.equal(h.task.messages.at(-1).text, 'All of it.');
  assert.equal(h.task.messages.at(-1).interrupted, undefined);
});

test('round 4: Close, Cancel, Close again within one round trip: the second close sees one state', async () => {
  for (const order of ['retaken first', 'second close first']) {
    const h = await mainAndWindow();
    h.registry.beginDetach([h.id], 1);
    await agreeToDetach(app, h.immediate, { token: 't1', requestIds: [h.id] });
    assert.equal(h.reply.detached, true);
    // Cancel: main hands it back; the window's confirmation is on its way.
    const ids = h.registry.handBack(1);
    let takingBack;
    if (order === 'retaken first') {
      takingBack = takeRepliesBack(app, h.delayed, ids);
      h.registry.beginDetach([h.id], 1);
    } else {
      // Main starts the second close before the confirmation reaches it.
      h.registry.beginDetach([h.id], 1);
      takingBack = takeRepliesBack(app, h.delayed, ids);
    }
    // The second ask: the window lets go again; both answers arrive afterwards, in order.
    const agreeing = agreeToDetach(app, h.delayed, { token: 't2', requestIds: [h.id] });
    await h.answers.release();
    await h.answers.release();
    await takingBack;
    assert.deepEqual(await agreeing, [h.id]);
    assert.equal(h.registry.detached(h.id), true, `${order}: main keeps it`);
    assert.equal(h.reply.detached, true, `${order}: the window has let go of it`);
    assert.equal(app.holdsUnload(), false, `${order}: no "reply is still running" prompt for a kept reply`);
    app.persistNow = () => {};
    app.keepRunningReplies();
    h.windowClosed();
    h.finish('All of it.');
    await h.sending;
    assert.equal(h.mainSaved.length, 1);
    assert.equal(assistantCopies(h.task), 1, `${order}: exactly one copy`);
    assert.equal(h.task.messages.at(-1).text, 'All of it.');
  }
});

test('round 4: a window reopened while main still holds a reply shows it, and the one copy is main\'s', async () => {
  const h = await mainAndWindow();
  h.registry.beginDetach([h.id], 1);
  h.registry.finishDetach([], 1, { timedOut: true });
  // The user leaves anyway: the window keeps a cut-off copy, main keeps the reply working.
  app.persistNow = () => {};
  app.keepRunningReplies();
  h.windowClosed();
  h.pageGone();
  // A new window opens on the same tasks and attaches.
  Object.assign(app, { replies: new Map(), leaving: false });
  const next = { id: 2, send() {}, isDestroyed: () => false };
  const infos = h.registry.attach(next);
  assert.deepEqual(infos.map((info) => info.requestId), [h.id]);
  const shown = adoptReply(app, infos[0]);
  assert.equal(shown?.mainOwned, true);
  assert.equal(app.holdsUnload(), false);
  // A stray hand-back confirmation (another window, a reply not handed back) changes nothing.
  assert.deepEqual(h.registry.retaken([h.id], 2), []);
  assert.deepEqual(await takeRepliesBack(app, { retaken: async ({ requestIds }) => ({ ok: true, data: { retaken: h.registry.retaken(requestIds, 2) } }) }, [h.id]), []);
  assert.equal(h.registry.mainOwned(h.id), true);
  h.finish('All of it.');
  await new Promise((resolve) => setImmediate(resolve));
  finishAdopted(app, h.id);
  assert.equal(h.mainSaved.length, 1);
  assert.equal(assistantCopies(h.task), 1, 'one copy');
  assert.equal(h.task.messages.at(-1).text, 'All of it.');
  assert.equal(h.task.messages.at(-1).main, true, 'main\'s');
});

// A live reply ticks once a second (app.beginReply); the tests end it so the process can exit.
test.after(() => {
  window.clearInterval(app.replyTimer);
  app.replyTimer = 0;
});
