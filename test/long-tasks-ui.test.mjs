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
  const retaken = { retaken: async ({ requestIds }) => ({ ok: true, data: { retaken: requestIds } }) };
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

// A live reply ticks once a second (app.beginReply); the tests end it so the process can exit.
test.after(() => {
  window.clearInterval(app.replyTimer);
  app.replyTimer = 0;
});
