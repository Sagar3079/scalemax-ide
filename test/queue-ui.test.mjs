// Messages that wait for the running reply (src/queue-ui.js), with the real app around them: they go
// one by one when a reply ended well, and stay for the user after one that did not, or a restart.
import test from 'node:test';
import assert from 'node:assert/strict';

class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.value = '';
    this.words = '';
    this.hidden = false;
    this.disabled = false;
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
  }
  get textContent() { return this.words + this.children.map((kid) => kid.textContent).join(''); }
  set textContent(value) { this.words = String(value); this.children = []; }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }
  removeEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains() { return false; }
  matches() { return false; }
  focus() { document.activeElement = this; }
  setSelectionRange(...at) { this.selection = at; }
  click() { for (const run of this.listeners.click || []) run({ currentTarget: this, target: this }); }
}
const nodes = { '#chat-input': new Node('textarea'), '#queue-tray': new Node('div') };
const heard = {};
globalThis.window = globalThis;
globalThis.addEventListener = (type, run) => { (heard[type] ||= []).push(run); };
globalThis.dispatchEvent = (event) => { for (const run of heard[event.type] || []) run(event); return true; };
globalThis.document = {
  addEventListener() {}, querySelector: (selector) => nodes[selector] || null, querySelectorAll: () => [],
  createElement: (tag) => new Node(tag), createElementNS: (_ns, tag) => new Node(tag), createTextNode: (text) => Object.assign(new Node('#text'), { words: text }), activeElement: null,
};

const { default: app } = await import('../src/app.js');
const { bindQueue, canQueue, keepWaiting, queueMessage, queueWords, renderQueue, takeBackQueue } = await import('../src/queue-ui.js');
const { adoptReply, finishAdopted } = await import('../src/background-ui.js');
const { chatState } = await import('../src/tabs-ui.js');
const { bindComposerContext, composerContext } = await import('../src/context-ui.js');
const { holdDraftFiles, putFiles } = await import('../src/attachments-ui.js');
const { readTasks } = await import('../src/task-fields.mjs');

const input = nodes['#chat-input'];
const tray = nodes['#queue-tray'];
const FILE = { id: 'a-0123456789abcdef', name: 'notes.md', bytes: 12, read: 12 };
const PROJECT = { name: 'project', path: '/you/project' };
const soon = async (times = 12) => { for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve)); };
let bound = false;

// A provider whose replies end when the test says so: answers[n](result).
function setup(id = 't1') {
  const sent = [];
  const answers = [];
  const toasts = [];
  window.scalemaxAPI = {
    provider: { send: (payload) => { sent.push(payload); return new Promise((resolve) => answers.push(resolve)); }, cancel: async () => ({ ok: true, data: true }) },
    store: { set: async () => true }, checkpoints: { get: async () => ({ ok: true, data: null }) },
  };
  const task = { id, title: 'Shop', messages: [{ role: 'user', text: 'Hello', time: 1 }, { role: 'assistant', text: 'Hi', time: 2 }], createdAt: 0, updatedAt: 0, folder: PROJECT };
  Object.assign(app, {
    tasks: [task], currentTaskId: id, replies: new Map(), compactingTasks: new Set(), provider: { configured: true, model: 'm' }, providerCatalog: [], demoBusy: false, leaving: false,
    workspace: { root: PROJECT.path, files: [], recent: [], openPath: '', revision: '', dirty: false, tree: {}, expanded: new Set() },
    settings: { ...app.settings, composerMode: 'chat', autoCompact: false, permission: 'basic', startInPlan: false },
  });
  for (const name of ['renderChat', 'renderFolder', 'renderTasks', 'updateSendEnabled', 'refreshGit', 'renderReplyState', 'renderComposerHint']) app[name] = () => {};
  app.showToast = (message) => toasts.push(message);
  input.value = '';
  if (!bound) { bindComposerContext(app); bindQueue(app); bound = true; }
  putFiles(id, []);
  return { task, sent, answers, toasts };
}
const say = (text) => { input.value = text; return app.handleSend(); };
const well = (text = 'Done.') => ({ ok: true, data: { text } });
const asked = (task) => task.messages.filter((message) => message.role === 'user').map((message) => message.text);
const rowsOf = () => { renderQueue(app); return tray.children.map((row) => row.children.filter((kid) => /queue-(state|text|files)/.test(kid.className)).map((kid) => kid.textContent)); };
const press = (row, name) => tray.children[row].children.find((kid) => kid.dataset.queueAction === name).click();

test('a message sent while a reply works waits, and goes when the reply ended well, one after the other', async () => {
  const { task, sent, answers } = setup();
  assert.equal(canQueue(app), false, 'nothing runs: a message is simply sent');
  void say('First');
  await soon();
  assert.equal(canQueue(app), true);
  assert.equal(await say('Make it work on phones too'), true);
  assert.equal(input.value, '', 'the box is free for the next one');
  putFiles(task.id, [FILE]);
  assert.equal(await say('Look at this'), true);
  assert.deepEqual(composerContext(task.id).files, [], 'its file waits with it');
  assert.deepEqual(rowsOf(), [['Waiting', 'Make it work on phones too'], ['Waiting', 'Look at this', '1 file']]);
  assert.deepEqual(asked(task), ['Hello', 'First'], 'not in the chat yet');
  assert.equal(sent.length, 1);
  answers[0](well());
  await soon();
  assert.deepEqual(asked(task), ['Hello', 'First', 'Make it work on phones too']);
  assert.equal(sent.length, 2, 'one at a time');
  assert.deepEqual(rowsOf(), [['Waiting', 'Look at this', '1 file']]);
  answers[1](well());
  await soon();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].messages.at(-1).files, [FILE.id]);
  assert.equal('queue' in task, false);
  assert.equal(tray.hidden, true);
  answers[2](well());
  await soon();
  assert.equal(sent.length, 3);
});

test('after a failed or stopped reply the rest stays for the user: send, edit, remove', async () => {
  const { task, sent, answers } = setup();
  void say('First');
  await soon();
  await say('Second');
  await say('Third');
  answers[0]({ ok: false, error: { message: 'No connection' } });
  await soon();
  assert.equal(sent.length, 1, 'nothing goes by itself');
  assert.deepEqual(rowsOf(), [['Not sent', 'Second'], ['Not sent', 'Third']]);
  // Each button says for which message it is.
  assert.deepEqual(tray.children[0].children.filter((kid) => kid.tag === 'button').map((kid) => kid.attributes['aria-label']), ['Send: Second', 'Edit: Second', 'Remove: Second']);
  // Edited: back in the box, before the words that are there.
  input.value = 'draft';
  press(1, 'edit');
  assert.equal(input.value, 'Third\n\ndraft');
  assert.deepEqual(input.selection, [5, 5]);
  assert.deepEqual(rowsOf(), [['Not sent', 'Second']]);
  // Sent by hand, it goes at once; a message queued behind it follows by itself.
  press(0, 'send');
  await soon();
  assert.equal(sent.length, 2);
  await say('Fourth');
  assert.deepEqual(rowsOf(), [['Waiting', 'Fourth']]);
  // Stop: what waits stays.
  void app.cancelResponse();
  await soon();
  assert.deepEqual(rowsOf(), [['Not sent', 'Fourth']]);
  answers[1]({ ok: false, error: { code: 'CANCELLED', message: 'cancelled' } });
  await soon();
  assert.equal(sent.length, 2);
  press(0, 'remove');
  assert.equal('queue' in task, false);
  assert.deepEqual(rowsOf(), []);
});

test('Edit on a waiting message leads back to the chat: it is never the description of a picture', async () => {
  const { task, toasts } = setup();
  Object.assign(task, { making: 'image', queue: [{ id: 'q1', text: 'second waiting message' }] });
  const { providerCatalog } = app;
  app.providerCatalog = [{ id: 'i', output: 'image', media: { kind: 'image', sizes: [], qualities: [], maxImages: 1 } }];
  app.settings.imageModel = 'i';
  rowsOf();
  // Words for a picture stand there: they are not mixed with it.
  input.value = 'a red chair';
  press(0, 'edit');
  assert.deepEqual([input.value, task.making, task.queue.length], ['a red chair', 'image', 1]);
  assert.equal(toasts.at(-1), 'There are other words in the message box. Send or clear them first.');
  input.value = '';
  press(0, 'edit');
  assert.deepEqual([input.value, 'making' in task, 'queue' in task], ['second waiting message', false, false]);
  app.providerCatalog = providerCatalog;
  input.value = '';
});

test('a command waits in the chat it was typed in, also when another one comes up at once', async () => {
  const { task, answers } = setup();
  const other = { id: 't2', title: 'Other', messages: [{ role: 'user', text: 'x', time: 1 }], createdAt: 0, updatedAt: 0, folder: PROJECT };
  app.tasks.push(other);
  let found = null;
  window.scalemaxAPI.slash = { list: async () => ({ ok: true, data: { commands: [] } }), expand: () => new Promise((resolve) => { found = () => resolve({ ok: true, data: { name: 'fix', prompt: 'Fix it.' } }); }) };
  void say('First');
  await soon();
  const waits = say('/fix');
  app.selectTask(other.id, { show: false });
  found();
  assert.equal(await waits, true);
  assert.deepEqual([task.queue.map((item) => [item.text, item.typed]), 'queue' in other, input.value], [[['Fix it.', '/fix']], false, '']);
  answers[0](well());
  await soon();
  assert.deepEqual([asked(task), asked(other)], [['Hello', 'First', 'Fix it.'], ['x']]);
  answers[1](well());
  await soon();
});

test('a waiting message whose file is gone is not sent without it: it says so and stays', async () => {
  const gone = { ...FILE, id: 'a-00000000000000cc', name: 'price-list.txt' };
  const { task, sent, toasts } = setup();
  window.scalemaxAPI.attachments = { hold: async () => ({ ok: true, data: { missing: [gone.id] } }) };
  task.queue = [{ id: 'queued-1', text: 'What does a chair cost?', files: [gone], time: 1 }];
  await holdDraftFiles(app);
  assert.deepEqual(rowsOf(), [['Not sent', 'What does a chair cost?', '1 file']]);
  press(0, 'send');
  await soon();
  assert.equal(sent.length, 0);
  assert.deepEqual(rowsOf(), [['Not sent', 'What does a chair cost?', '1 file']]);
  assert.match(toasts.at(-1), /^“price-list\.txt” is no longer on this computer, so the message was not sent\./);
  // Edited, the file is marked in the box, and Send says the same.
  press(0, 'edit');
  assert.equal(await app.handleSend(), false);
  assert.equal(input.value, 'What does a chair cost?');
  assert.match(toasts.at(-1), /^“price-list\.txt” is no longer on this computer\. Attach it again, or remove it/);
  putFiles(task.id, []);
  void app.handleSend();
  await soon();
  assert.equal(sent.length, 1);
});

test('a reply that ran out of rounds did not end well', async () => {
  const { sent, answers } = setup();
  void say('First');
  await soon();
  await say('Second');
  answers[0]({ ok: true, data: { text: 'So far', limit: { reason: 'rounds', rounds: 3 } } });
  await soon();
  assert.equal(sent.length, 1);
  assert.deepEqual(rowsOf(), [['Not sent', 'Second']]);
});

test('waiting messages survive a restart, and are never sent by themselves after one', async () => {
  const { task, sent, answers } = setup();
  task.queue = [{ id: 'old-1', text: 'From yesterday' }, { id: 'old-2', text: 'Ran it?\nReally', typed: '/check it', command: 'check', files: [FILE], junk: 1 }];
  const [read] = readTasks(JSON.parse(JSON.stringify([task])));
  assert.deepEqual(read.queue, [{ id: 'old-1', text: 'From yesterday' }, { id: 'old-2', text: 'Ran it?\nReally', files: [FILE], command: 'check', typed: '/check it' }]);
  app.tasks = [read];
  assert.deepEqual(rowsOf(), [['Not sent', 'From yesterday'], ['Not sent', '/check it', '1 file']]);
  void say('Something new');
  await soon();
  await say('And after that');
  answers[0](well());
  await soon();
  assert.deepEqual(asked(read).slice(-2), ['Something new', 'And after that'], 'only what was queued in this window goes on');
  // Pressed while a reply works: it goes when that one ends.
  press(0, 'send');
  assert.deepEqual(rowsOf()[0], ['Waiting', 'From yesterday']);
  assert.equal(sent.length, 2);
  answers[1](well());
  await soon();
  assert.equal(asked(read).at(-1), 'From yesterday');
  answers[2](well());
  await soon();
  assert.equal(sent.length, 3);
});

test('the next message of a chat in the background goes too, in that chat\'s own folder', async () => {
  const { task, sent, answers } = setup();
  void say('First');
  await soon();
  await say('Second');
  const other = { id: 't2', title: 'Other', messages: [], createdAt: 0, updatedAt: 0, folder: { name: 'other', path: '/you/other' } };
  app.tasks.push(other);
  app.currentTaskId = 't2';
  app.workspace.root = '/you/other';
  assert.deepEqual(rowsOf(), [], 'the chat on screen has none');
  answers[0](well());
  await soon();
  assert.equal(sent[1].folder, PROJECT.path);
  assert.deepEqual(asked(task).at(-1), 'Second');
  assert.equal(app.currentTaskId, 't2', 'without taking the user there');
  answers[1](well());
  await soon();
});

test('the app\'s own commands act at once; a custom one waits as the prompt it became', async () => {
  const { task, sent, answers, toasts } = setup();
  window.scalemaxAPI.slash = { list: async () => ({ ok: true, data: { commands: [] } }),
    expand: async ({ name, arguments: args }) => (name === 'fix' ? { ok: true, data: { name: 'fix', prompt: `Fix the bug ${args}` } } : { ok: false, error: { code: 'NO_COMMAND' } }) };
  void say('First');
  await soon();
  await say('/plan');
  assert.equal(task.plan, true, 'Plan is on for the next reply');
  assert.equal('queue' in task, false);
  await say('/compact');
  assert.match(toasts.at(-1), /when this reply ends/);
  assert.equal(input.value, '/compact', 'nothing is lost');
  await say('/fix 123');
  assert.deepEqual(rowsOf(), [['Waiting', '/fix 123']], 'the row says what was typed');
  answers[0](well());
  await soon();
  assert.equal(sent[1].command, 'fix');
  assert.equal(sent[1].plan, true);
  assert.equal(sent[1].messages.at(-1).content, 'Fix the bug 123');
  assert.equal(sent[1].typed.at(-1), '/fix 123');
  answers[1](well());
  await soon();
});

test('no message waits while a picture is made, without a model, or for an empty box', async () => {
  const { task } = setup();
  app.replies.set(task.id, { taskId: task.id, kind: 'media' });
  assert.equal(canQueue(app), false);
  app.replies.set(task.id, { taskId: task.id, kind: 'chat' });
  assert.equal(canQueue(app), true);
  const { providerCatalog } = app;
  Object.assign(task, { making: 'image' });
  app.settings.imageModel = 'i';
  app.providerCatalog = [{ id: 'i', output: 'image', media: { kind: 'image' } }];
  assert.equal(canQueue(app), false);
  delete task.making;
  app.providerCatalog = providerCatalog;
  assert.equal(await queueMessage(app), false);
  app.provider = { configured: false };
  assert.equal(canQueue(app), false);
  takeBackQueue(app);
  assert.deepEqual(queueWords({ text: 'Please look at the attached file.', typed: '', files: [FILE] }), { words: 'notes.md', files: '' });
  assert.deepEqual(queueWords({ text: 'a\n\n b', images: [{ id: 'm-1' }, { id: 'm-2' }] }), { words: 'a b', files: '2 files' });
});

test('a message the older ones are summarised for leaves the box at once, and Stop keeps it', async () => {
  const { task, sent, answers } = setup();
  const summaryPlan = app.summaryPlan;
  const compactionInput = task.messages;
  for (let index = 0; index < 20; index += 1) compactionInput.push({ role: index % 2 ? 'assistant' : 'user', text: `Message ${index}`, time: index + 3 });
  const summaries = [];
  const cancelled = [];
  window.scalemaxAPI.provider.compact = (request) => new Promise((resolve) => { summaries.push({ request, resolve }); });
  window.scalemaxAPI.provider.cancel = async (id) => { cancelled.push(id); return { ok: true, data: true }; };
  let due = true;
  app.summaryPlan = () => (due ? { through: 10 } : null);
  try {
    const first = say('Go on');
    await soon();
    assert.equal(input.value, '', 'the box is free');
    assert.deepEqual(rowsOf(), [['Waiting', 'Go on'], []]);
    assert.equal(chatState(app, task.id), 'working');
    assert.equal(canQueue(app), true);
    assert.equal(await say('And this'), true);
    assert.deepEqual(rowsOf(), [['Waiting', 'Go on'], ['Waiting', 'And this'], []]);
    // Stop ends the summary; nothing is sent and nothing is lost.
    await app.cancelResponse();
    assert.deepEqual(cancelled, [summaries[0].request.requestId]);
    summaries[0].resolve({ ok: false, error: { code: 'CANCELLED', message: 'Provider request was cancelled.' } });
    assert.equal(await first, false);
    assert.equal(sent.length, 0);
    assert.deepEqual(rowsOf(), [['Not sent', 'Go on'], ['Not sent', 'And this']]);
    assert.equal(chatState(app, task.id), '');
    press(1, 'remove');
    press(0, 'remove');
    // Made, it goes, once, and what was written meanwhile follows its reply.
    void say('Go on');
    await soon();
    await say('And this');
    due = false;
    summaries[1].resolve({ ok: true, data: { summary: 'What was said', model: 'm' } });
    await soon();
    assert.equal(sent.length, 1);
    assert.equal(asked(task).at(-1), 'Go on');
    answers[0](well());
    await soon();
    assert.equal(asked(task).at(-1), 'And this');
    answers[1](well());
    await soon();
    // /compact by hand: what is written meanwhile goes after it.
    void app.compactCurrentTask();
    await soon();
    await say('After the summary');
    summaries[2].resolve({ ok: true, data: { summary: 'What was said', model: 'm' } });
    await soon();
    assert.equal(asked(task).at(-1), 'After the summary');
    answers[2](well());
    await soon();
  } finally {
    app.summaryPlan = summaryPlan;
  }
});

test('what waited as the window closed goes on after a reply that still worked when it opened again', async () => {
  const { task, sent, answers } = setup();
  const stored = new Map();
  window.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) };
  try {
    task.queue = [{ id: 'held', text: 'Not this one' }];
    void say('First');
    await soon();
    await say('Second');
    keepWaiting(app, [task.id]);
    // Another window: nothing is armed there until it shows the reply.
    takeBackQueue(app);
    app.replies.clear();
    assert.deepEqual(rowsOf(), [['Not sent', 'Not this one'], ['Not sent', 'Second']]);
    adoptReply(app, { requestId: 'chat-1', taskId: task.id });
    assert.deepEqual(rowsOf(), [['Not sent', 'Not this one'], ['Waiting', 'Second']]);
    // Main saves its message, then says that it is over.
    task.messages.push({ role: 'assistant', text: 'Done.', time: 9, run: 'chat-1' });
    finishAdopted(app, 'chat-1');
    await soon();
    assert.equal(sent.length, 2);
    assert.equal(asked(task).at(-1), 'Second');
    answers[1](well());
    await soon();
  } finally {
    delete window.localStorage;
  }
});

test('while older messages are summarised the place over the box says so', () => {
  const { task } = setup();
  app.compactingTasks = new Set([task.id]);
  renderQueue(app);
  assert.equal(tray.hidden, false);
  assert.equal(tray.children.at(-1).textContent, 'Summarising older messages. This can take a minute.');
  app.compactingTasks = new Set(['another']);
  renderQueue(app);
  assert.equal(tray.hidden, true);
  assert.equal(tray.children.length, 0);
});
