import test from 'node:test';
import assert from 'node:assert/strict';

// src/app.js is the renderer singleton: it needs a document to load. This stand-in has only the
// elements these tests touch (the message box, the picture button, the editor); every other
// lookup finds nothing, which the app handles like a view that is not shown.
function fakeElement(extra = {}) {
  const listeners = {};
  return {
    value: '', disabled: false, hidden: false, readOnly: false, dataset: {}, style: { setProperty() {} },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, parentElement: null, listeners,
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {}, append() {},
    replaceChildren() {}, setSelectionRange() {}, querySelector() { return null; },
    ...extra,
  };
}
const nodes = {
  '#chat-input': fakeElement(),
  '#image-btn': fakeElement(),
  '#editor-input': fakeElement(),
  '#editor-tabs': fakeElement(),
};
globalThis.window = globalThis;
globalThis.dispatchEvent ??= () => true;
globalThis.document = {
  addEventListener() {},
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: () => [],
  createElement: () => fakeElement(),
  // SVG (the sidebar's mini mascots, src/mascot.js).
  createElementNS: () => fakeElement({ appendChild: (child) => child }),
  createTextNode: () => fakeElement(),
  activeElement: null,
};

const { default: app } = await import('../src/app.js');
const { bindComposerContext, composerContext } = await import('../src/context-ui.js');
const { putFiles } = await import('../src/attachments-ui.js');
const { draftOf } = await import('../src/drafts.js');
const { mediaMode, startFromPicture } = await import('../src/media-ui.js');
const { applyProgress } = await import('../src/reply-ui.js');
const { openFileInTab, saveActiveTab, resetTabs } = await import('../src/workspace-ui.js');
// setup() quiets these; the tests of the Send button use the real one.
const realUpdateSendEnabled = app.updateSendEnabled;
const realRenderReplyState = app.renderReplyState;
const { effectivePermission, shownWords } = await import('../src/domain.mjs');
const { renderPlanCard } = await import('../src/specs-ui.js');
const { renderRow } = await import('../src/home-ui.js');
const { bindReportUi, reportAvailable } = await import('../src/report-ui.js');

const input = nodes['#chat-input'];
const ROOT = '/Users/you/project';

// Fresh app state and a bridge whose provider answers at once (or as `send` says).
function setup({ send } = {}) {
  const sent = [];
  const saved = [];
  const toasts = [];
  window.scalemaxAPI = {
    provider: {
      send: async (payload) => {
        sent.push(payload);
        return send ? send(payload) : { ok: true, data: { text: `reply ${sent.length}` } };
      },
    },
    store: { set: async (key, value) => { saved.push({ key, value }); return true; } },
    media: { pickImage: async () => ({ ok: true, data: { id: 'm-0123456789abcdef', name: 'shot.png' } }) },
  };
  const task = { id: 'task-1', title: 'New Task', messages: [], createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  Object.assign(app, {
    tasks: [task], currentTaskId: task.id, replies: new Map(), compactingTasks: new Set(),
    provider: { configured: true, model: 'model-a' }, providerCatalog: [], demoBusy: false, attachment: null,
    leaving: false, saveVersions: {}, savedNow: {}, saveQueue: Promise.resolve(),
    workspace: { root: ROOT, files: [], recent: [], openPath: '', revision: '', dirty: false, tree: {}, expanded: new Set() },
    settings: { ...app.settings, composerMode: 'chat', autoCompact: false, permission: 'basic', startInPlan: false },
  });
  for (const name of ['renderChat', 'renderFolder', 'renderTasks', 'renderReplyState', 'updateSendEnabled', 'refreshGit']) app[name] = () => {};
  app.showToast = (message) => toasts.push(message);
  return { task, sent, saved, toasts };
}

test('a task deleted while older context is compacted gets no hidden reply', async () => {
  const { task, sent } = setup();
  const compactIfNeeded = app.compactIfNeeded;
  app.compactIfNeeded = async () => {
    // The user deletes the task while the compaction request runs.
    app.tasks = app.tasks.filter((item) => item !== task);
    return true;
  };
  input.value = 'Fix the bug';
  try {
    assert.equal(await app.handleSend(), false);
  } finally {
    app.compactIfNeeded = compactIfNeeded;
  }
  assert.equal(sent.length, 0, 'nothing was sent');
  assert.equal(app.replies.size, 0, 'no reply started for a task that is gone');
  assert.equal(task.messages.length, 0);
  assert.equal(input.value, 'Fix the bug', 'the draft stays in the message box');
});

test('a send goes out and resolves to true once the message is in the task', async () => {
  const { task, sent } = setup();
  input.value = 'Hello';
  assert.equal(await app.handleSend(), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(task.messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(input.value, '');
  assert.equal(app.appendMessage('user', 'x', 'no-such-task'), false, 'a message for a missing task is refused');
});

test('there is one agent: a new chat gets no product, and one from an older version still sends its own', async () => {
  const { task, sent, saved } = setup();
  // What an older version left in the settings decides nothing any more.
  app.settings.mode = 'coding';
  input.value = 'Fix the failing test';
  assert.equal(await app.handleSend(), true);
  assert.equal('mode' in task, false, 'nothing is stored with the chat');
  assert.equal('mode' in sent[0], false, 'and nothing is sent');
  assert.ok(saved.some((entry) => entry.key === 'tasks' && entry.value.some((item) => item.id === task.id && !('mode' in item))), 'nor saved');
  // A chat made in ScaleMax Code by an older version: its commands never ran in the virtual machine.
  const old = { id: 'task-old', title: 'Old', messages: [{ role: 'user', text: 'hi', time: 0 }, { role: 'assistant', text: 'hello', time: 0 }], createdAt: 0, updatedAt: 0, mode: 'coding', folder: { name: 'project', path: ROOT } };
  // And one from before there were products at all.
  const older = { ...old, id: 'task-older', messages: [...old.messages], mode: undefined };
  app.tasks.push(old, older);
  app.selectTask(old.id, { show: false });
  assert.equal(app.settings.mode, 'coding', 'choosing a chat changes no setting');
  input.value = 'Go on';
  assert.equal(await app.handleSend(), true);
  assert.equal(old.mode, 'coding', 'kept as it was stored');
  assert.equal(sent[1].mode, 'coding');
  app.selectTask(older.id, { show: false });
  input.value = 'Go on';
  assert.equal(await app.handleSend(), true);
  assert.equal(older.mode, undefined);
  assert.equal('mode' in sent[2], false);
});

test('an old chat keeps its product while the reply of another one runs; the empty chat never has one', async () => {
  let release = null;
  // The first request waits until released; later ones answer at once.
  const { task, sent } = setup({ send: () => (release ? { ok: true, data: { text: 'at once' } }
    : new Promise((resolve) => { release = resolve; })) });
  task.mode = 'coding';
  task.messages.push({ role: 'user', text: 'x', time: 0 });
  // The one empty task, rewound from a chat that had a product: startTaskIn reuses it.
  const rewound = { id: 'task-rewound', title: 'Old', messages: [], createdAt: 0, updatedAt: 0, mode: 'coding', folder: { name: 'project', path: ROOT } };
  app.tasks.push(rewound);
  input.value = 'Go on';
  const pending = app.handleSend();
  for (let i = 0; i < 20 && !release; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release, 'the first request went out');
  const fresh = app.newChat();
  assert.equal(fresh, rewound, 'the empty chat is reused');
  assert.equal(Object.hasOwn(fresh, 'mode'), false, 'and loses the product it carried');
  input.value = 'New work';
  assert.equal(await app.handleSend(), true);
  assert.equal('mode' in fresh, false);
  assert.equal('mode' in sent[1], false);
  release({ ok: true, data: { text: 'done' } });
  assert.equal(await pending, true);
  assert.equal(task.mode, 'coding');
  assert.equal(sent[0].mode, 'coding');
});

// What a message box makes, and the picture it starts from, belong to its chat (src/media-ui.js); a chat
// in which something waits is never the one that + uses again.
test('+ beside a chat that has a picture to start from, or words for one, opens another chat, which is a chat', () => {
  const { task } = setupPictures();
  delete app.mediaState;
  delete app.mediaChat;
  delete app.mediaKept;
  input.value = '';
  assert.equal(startFromPicture(app, { id: 'm-0123456789abcdef', name: 'cat.png', width: 10, height: 20 }), true);
  const second = app.startTaskIn(task.folder, { show: false });
  assert.notEqual(second, task);
  assert.deepEqual([app.tasks.includes(task), task.making, second.making], [true, 'image', undefined]);
  assert.equal(app.startTaskIn(task.folder, { show: false }), second, 'nothing waits in that one: it is used again');
  // The first one comes back as it was left.
  app.selectTask(task.id, { show: false });
  assert.deepEqual([mediaMode(app), app.mediaState.image.source.label], ['image', 'cat.png']);
  // Without a picture and without words it is an empty chat like any other, and starts as a chat again.
  app.mediaState.image.source = null;
  app.tasks = app.tasks.filter((item) => item !== second);
  assert.equal(app.startTaskIn(task.folder, { show: false }), task);
  assert.equal(task.making, undefined);
});

// Final review F3 I1: "New task" took over a scheduled task's empty task and kept its schedule
// link, so the schedule's next runs wrote into the user's conversation.
test('"New task" never takes a scheduled task\'s empty task, and a leftover one goes', async () => {
  setup();
  const { isUserDraft, isLeftoverScheduledTask } = await import('../src/domain.mjs');
  const running = { id: 'task-run', title: 'Scheduled task · Daily', messages: [], createdAt: 0, updatedAt: 0, automationId: 'daily', placeholder: true };
  const leftover = { id: 'task-left', title: 'Scheduled task · Weekly', messages: [], createdAt: 0, updatedAt: 0, automationId: 'weekly' };
  const done = { id: 'task-done', title: 'Done', messages: [{ role: 'user', text: 'x', time: 0 }], createdAt: 0, updatedAt: 0, mode: 'working' };
  app.tasks = [running, leftover, done];
  app.currentTaskId = done.id;
  input.value = '';
  // The first run of "Daily" is streaming into its placeholder.
  app.replies.set(running.id, { taskId: running.id, requestId: 'automation-daily-1' });
  try {
    const fresh = app.startTaskIn(null, { show: false });
    assert.notEqual(fresh, running);
    assert.notEqual(fresh, leftover);
    assert.equal(Object.hasOwn(fresh, 'automationId'), false, 'a user\'s new task never has a schedule');
    assert.ok(app.tasks.includes(running), 'the running placeholder stays');
    assert.ok(!app.tasks.includes(leftover), 'the leftover empty one is cleaned up');
    assert.equal(app.startTaskIn(null, { show: false }), fresh, 'the user\'s own empty task is reused');
  } finally {
    app.replies.delete(running.id);
  }
  assert.equal(isUserDraft(running), false);
  assert.equal(isUserDraft({ messages: [] }), true);
  assert.equal(isLeftoverScheduledTask(running, true), false, 'a reply works in it');
  assert.equal(isLeftoverScheduledTask(running, false), true);
  assert.equal(isLeftoverScheduledTask(done), false);
});

test('an app-written send leaves the pictures waiting in the message box for the user', async () => {
  const { task } = setup();
  bindComposerContext(app);
  // The user picks a picture for the message they are writing.
  for (const listener of nodes['#image-btn'].listeners.click) listener();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await app.handleSend({ internal: true, given: '/init' }), true);
  assert.equal(task.messages[0].text, '/init');
  assert.deepEqual([task.title, shownWords(task.messages[0])], ['Write project notes', 'Write project notes'], 'nobody typed that word');
  assert.equal(task.messages[0].images, undefined, '/init does not take the picture');
  input.value = 'What is in this screenshot?';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(task.messages[2].images, [{ id: 'm-0123456789abcdef', name: 'shot.png' }]);
});

test('closing the window mid-reply keeps the reply in its task, marked as cut off', async () => {
  let finish;
  const { task, saved } = setup({ send: () => new Promise((resolve) => { finish = resolve; }) });
  // The first save is still on its way when the window goes away, so later ones wait behind it.
  let unblock;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  window.scalemaxAPI.store.set = async (key, value) => {
    saved.push({ key, value });
    if (saved.length === 1) await blocked;
    return true;
  };
  input.value = 'Write the report';
  const sending = app.handleSend();
  await new Promise((resolve) => setImmediate(resolve));
  const reply = app.replies.get(task.id);
  assert.ok(reply, 'the reply is running');
  reply.items.push({ type: 'text', text: 'The report starts' });
  // An older snapshot (without the cut-off reply) is queued behind the blocked save.
  void app.persist('tasks');
  const before = saved.length;
  app.keepRunningReplies();
  // Written at once, not behind the save queue.
  assert.equal(saved.length, before + 1);
  const written = saved[saved.length - 1].value.find((item) => item.id === task.id);
  const last = written.messages[written.messages.length - 1];
  assert.equal(last.interrupted, 'closed');
  assert.equal(last.text, 'The report starts');
  assert.match(last.notice, /closed or reloaded/);
  assert.equal(app.replies.size, 0);
  // main's answer arriving late adds nothing more.
  finish({ ok: false, error: { code: 'CANCELLED', message: 'Provider request was cancelled.' } });
  assert.equal(await sending, true);
  assert.equal(task.messages.length, 2);
  // Queued older snapshots of the tasks never land after the one written at once.
  unblock();
  await app.saveQueue;
  const writes = saved.filter((entry) => entry.key === 'tasks').map((entry) => entry.value.find((item) => item.id === task.id).messages.length);
  assert.deepEqual(writes.slice(writes.indexOf(2)), [2], 'nothing older is written after it');
});

test('a chat or a schedule without a folder is never tied to the open one', () => {
  setup();
  const output = { id: 'task-2', title: 'Automation · Digest', messages: [], createdAt: 0, updatedAt: 0, automationId: 'a1' };
  const chat = { id: 'task-3', title: 'Old chat', messages: [], createdAt: 0, updatedAt: 0 };
  app.tasks.push(output, chat);
  app.appendMessage('user', 'Summarize', output.id);
  assert.equal(output.folder, undefined);
  app.appendMessage('user', 'Hello', chat.id);
  assert.equal(chat.folder, undefined, 'nor does a message in a chat without one: its folder is chosen, never taken');
});

test('a refresh keeps open folders open with their contents read again', async () => {
  setup();
  const listings = {
    '': [{ name: 'src', path: 'src', type: 'directory' }],
    src: [{ name: 'new.js', path: 'src/new.js', type: 'file' }],
  };
  window.scalemaxAPI.workspace = {
    list: async (path = '') => (listings[path] ? { ok: true, data: { root: ROOT, files: listings[path] } } : { ok: false, error: { code: 'ENOENT' } }),
  };
  app.workspace.expanded = new Set(['src', 'gone']);
  app.workspace.tree = { src: [{ name: 'old.js', path: 'src/old.js', type: 'file' }], gone: [], closed: [] };
  await app.refreshWorkspace();
  assert.deepEqual([...app.workspace.expanded], ['src']);
  assert.deepEqual(app.workspace.tree, { src: listings.src });
});

test('open editor tabs follow a reply\'s changes, and edits made during a save keep the tab dirty', async () => {
  setup();
  const disk = { 'a.txt': 'one', 'b.txt': 'other' };
  let writing = null;
  window.scalemaxAPI.workspace = {
    list: async () => ({ ok: true, data: { root: ROOT, files: [] } }),
    read: async (path) => (path in disk ? { ok: true, data: { path, content: disk[path], revision: `r-${disk[path]}` } } : { ok: false, error: { code: 'ENOENT' } }),
    write: async ({ path, content }) => {
      if (writing) await writing();
      disk[path] = content;
      return { ok: true, data: { path, revision: `r-${content}` } };
    },
  };
  resetTabs(app);
  assert.equal(await openFileInTab(app, 'a.txt'), true);
  // The reply edits a.txt on disk; its open, clean tab shows the new text afterwards.
  disk['a.txt'] = 'two';
  app.showReplyChanges(ROOT, { changes: { id: 'chat-1', files: [{ path: 'a.txt', kind: 'modified' }] } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes['#editor-input'].value, 'two');
  // A reply in another folder leaves the tabs alone.
  disk['a.txt'] = 'three';
  app.showReplyChanges('/Users/you/elsewhere', { changes: { id: 'chat-2', files: [{ path: 'a.txt', kind: 'modified' }] } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes['#editor-input'].value, 'two');
  // Save a.txt, and while the write runs, type more and switch to another tab.
  nodes['#editor-input'].value = 'two, saved';
  writing = async () => {
    writing = null;
    nodes['#editor-input'].value = 'two, saved, and more';
    await openFileInTab(app, 'b.txt');
  };
  assert.equal(await saveActiveTab(app), true);
  const tab = app.workspace.tabs.find((item) => item.path === 'a.txt');
  assert.equal(tab.dirty, true, 'edits typed during the save are still unsaved');
  resetTabs(app);
});

test('in the browser preview a folder opens and a message gets the demo reply', async () => {
  const { task } = setup();
  // No Electron bridge: the preview's stand-in installs itself (src/web-shim.js).
  delete window.scalemaxAPI;
  const info = console.info;
  console.info = () => {};
  window.localStorage = { getItem: () => null, setItem() {} };
  await import('../src/web-shim.js');
  console.info = info;
  delete task.folder;
  Object.assign(app, { provider: { configured: false }, workspace: { root: '', files: [], recent: [], tree: {}, expanded: new Set() } });
  await app.restoreWorkspace();
  input.value = 'hello';
  assert.equal(await app.handleSend(), false, 'no folder yet');
  const opened = await app.openWorkspace();
  assert.equal(opened?.ok, true);
  assert.equal(app.workspace.root, '/preview/demo-project');
  assert.equal(await app.handleSend(), true);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(task.messages.map((message) => message.role), ['user', 'assistant']);
  assert.match(task.messages[1].text, /Local demo response/);
  assert.equal(task.folder.path, '/preview/demo-project');
});

test('slash commands: the app\'s own act and send nothing; a custom command sends the prompt main made', async () => {
  const { task, sent, toasts } = setup();
  const expanded = [];
  window.scalemaxAPI.slash = {
    list: async () => ({ ok: true, data: { commands: [] } }),
    expand: async (request) => {
      expanded.push(request);
      if (request.name === 'fix') return { ok: true, data: { name: 'fix', source: 'project', prompt: `Fix issue ${request.arguments} carefully.` } };
      return { ok: false, error: { code: 'NO_COMMAND', message: 'There is no such command.' } };
    },
  };
  input.value = '/cost';
  const toastsBefore = toasts.length;
  assert.equal(await app.handleSend(), false);
  assert.equal(sent.length, 0);
  assert.equal(input.value, '', 'an app command empties the box like a sent message');
  // A summary above the message box, not a toast that goes away, and no turn.
  assert.equal(app.costPanelTaskId, task.id);
  assert.equal(toasts.length, toastsBefore);
  assert.equal(task.messages.length, 0);
  app.closeCostPanel();
  assert.equal(app.costPanelTaskId, '');

  const created = [];
  const newTask = app.newTask;
  app.newTask = (options) => { created.push(options); return { id: 'task-2' }; };
  input.value = '/clear';
  try {
    assert.equal(await app.handleSend(), false);
  } finally {
    app.newTask = newTask;
  }
  assert.deepEqual(created, [{ folder: { name: 'project', path: ROOT } }], 'a fresh task in the same folder');
  assert.match(toasts.at(-1), /New chat in project/);

  input.value = '/plan';
  assert.equal(await app.handleSend(), false);
  assert.equal(app.currentTask().plan, true, 'this chat is in Plan');
  assert.equal(effectivePermission(app.settings), 'basic', 'what Build asks stays as it is');
  delete app.currentTask().plan;

  input.value = '/fix 42';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(expanded, [{ folder: ROOT, name: 'fix', arguments: '42' }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].command, 'fix', 'main is told which command, to apply its front matter');
  assert.equal(task.messages[0].text, 'Fix issue 42 carefully.');
  assert.equal(sent[0].messages.at(-1).content, 'Fix issue 42 carefully.');
  assert.equal(input.value, '');

  // Not a command of ours: sent as typed. /review goes to main as typed too (it reviews there).
  input.value = '/tmp is full';
  assert.equal(await app.handleSend(), true);
  assert.equal(sent[1].command, undefined);
  assert.equal(task.messages[2].text, '/tmp is full');
  input.value = '/review naming';
  assert.equal(await app.handleSend(), true);
  assert.equal(task.messages[4].text, '/review naming');
  assert.equal(expanded.length, 2, '/review is never expanded in the window');

  // A command that cannot be made says why and keeps what was typed.
  window.scalemaxAPI.slash.expand = async () => ({ ok: false, error: { code: 'COMMAND_TOO_LARGE', message: '/big grew larger than 512 KiB.' } });
  input.value = '/big x';
  assert.equal(await app.handleSend(), false);
  assert.equal(input.value, '/big x');
  assert.match(toasts.at(-1), /512 KiB/);
});

test('with reports off (the shipped state), /bug sends nothing to the model and says so', async () => {
  const { task, sent, toasts } = setup();
  // The page binds the report dialog at start; this bridge has no `report`, so reports stay off.
  bindReportUi(app);
  assert.equal(reportAvailable(), false);
  input.value = '/bug the editor froze when I pressed Undo';
  assert.equal(await app.handleSend(), false);
  assert.equal(sent.length, 0, 'nothing reaches the model');
  assert.equal(task.messages.length, 0, 'no message was added to the task');
  assert.deepEqual(toasts, ["Bug reports aren't available in this version."]);
  assert.equal(input.value, '', 'an app command empties the box like a sent message');
});

test('@ names a folder, a web page or a background command: main resolves them; files go along as before', async () => {
  const { sent, toasts } = setup();
  const asked = [];
  window.scalemaxAPI.workspace = {
    read: async (path) => (path === 'src/app.js' ? { ok: true, data: { path, content: 'console.log(1);\n' } } : { ok: false, error: { code: 'ENOENT' } }),
  };
  window.scalemaxAPI.mentions = {
    resolve: async (request) => {
      asked.push(request);
      if (request.kind === 'job') return { ok: false, error: { message: 'There is no background command "j9" in this folder.' } };
      return { ok: true, data: { kind: request.kind, label: request.kind === 'folder' ? 'src/' : request.value, text: `${request.kind} contents` } };
    },
  };
  input.value = 'Look at @src/ and @src/app.js, then read @https://example.com/docs. Also @job:j9 or mail me@example.com';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(asked, [
    { folder: ROOT, kind: 'folder', value: 'src/' },
    { folder: ROOT, kind: 'url', value: 'https://example.com/docs' },
    { folder: ROOT, kind: 'job', value: 'j9' },
  ]);
  const content = sent[0].messages.at(-1).content;
  assert.match(content, /Folder src\/ \(named by the user with @; [^\n]*\n```\nfolder contents\n```/);
  assert.match(content, /File src\/app\.js \(named by the user with @\):\n```\nconsole\.log\(1\);/);
  assert.match(content, /Web page https:\/\/example\.com\/docs \(named by the user with @; [^\n]*\n```\nurl contents\n```/);
  assert.ok(!content.includes('Background command'), 'what could not be read does not go along');
  assert.match(toasts.at(-1), /^@job:j9 did not go along: There is no background command "j9"/);
});

test('a project\'s own hooks are asked about before a message; allowed by their hash, or sent without them', async () => {
  const { sent, toasts } = setup();
  const hash = 'a'.repeat(64);
  const lists = [];
  const approved = [];
  let pending = true;
  window.scalemaxAPI.hooks = {
    list: async (request) => {
      lists.push(request);
      return { ok: true, data: { folder: { name: 'project', path: ROOT }, scopes: [
        { scope: 'project', pending, approved: !pending, hash, exists: true, errors: [], hooks: [{ id: '0123456789abcdef', event: 'Stop', matcher: '', command: 'say done', timeout: 30, enabled: true }] },
      ] } };
    },
    approve: async (request) => { approved.push(request); pending = false; return { ok: true, data: {} }; },
  };
  // No dialog on screen (it cannot be shown): "Not now", and not asked again for these hooks.
  input.value = 'first';
  assert.equal(await app.handleSend(), true);
  assert.equal(sent.length, 1, 'the message goes out without the hooks');
  assert.match(toasts.at(-1), /hooks will not run/);
  const count = toasts.length;
  input.value = 'second';
  assert.equal(await app.handleSend(), true);
  assert.equal(toasts.length, count, 'not asked again');
  assert.deepEqual(lists.map((request) => request.folder), [ROOT, ROOT]);
  assert.deepEqual(approved, []);

  // With the dialog: "Allow these hooks" allows exactly the hooks shown, by their hash.
  const dialogNodes = ['#hooks-dialog', '#hooks-dialog-allow', '#hooks-dialog-deny', '#hooks-dialog-folder', '#hooks-dialog-list'];
  for (const selector of dialogNodes) nodes[selector] = fakeElement();
  nodes['#hooks-dialog'].showModal = () => setTimeout(() => { for (const listener of nodes['#hooks-dialog-allow'].listeners.click) listener(); });
  nodes['#hooks-dialog'].close = () => {};
  const { sent: sentAgain } = setup();
  window.scalemaxAPI.hooks = {
    list: async () => ({ ok: true, data: { folder: { name: 'project', path: ROOT }, scopes: [
      { scope: 'project', pending: true, hash: 'b'.repeat(64), hooks: [{ id: '0123456789abcdef', event: 'Stop', matcher: '', command: 'say done', timeout: 30 }] },
    ] } }),
    approve: async (request) => { approved.push(request); return { ok: true, data: {} }; },
  };
  input.value = 'third';
  try {
    assert.equal(await app.handleSend(), true);
  } finally {
    for (const selector of dialogNodes) delete nodes[selector];
  }
  assert.deepEqual(approved, [{ folder: ROOT, hash: 'b'.repeat(64) }]);
  assert.equal(sentAgain.length, 1);
});

test('a finished reply keeps how long it took and the time each of its steps ran', async () => {
  const { task } = setup({
    send: ({ requestId }) => {
      // Progress as main streams it, at known times: the read ran 420 ms.
      const reply = app.replyFor(requestId);
      applyProgress(reply, { requestId, phase: 'tool', callId: 'step-1', title: 'Read a.js', serverId: 'Workspace', toolName: 'read_file' }, 1000);
      applyProgress(reply, { requestId, phase: 'tool-done', callId: 'step-1', ok: true }, 1420);
      return { ok: true, data: { text: 'Read it.', steps: [{ type: 'tool', title: 'Read a.js', ok: true, server: 'Workspace', tool: 'read_file' }] } };
    },
  });
  input.value = 'Read a.js';
  assert.equal(await app.handleSend(), true);
  const [, answer] = task.messages;
  assert.equal(answer.steps[0].durationMs, 420);
  assert.ok(Number.isSafeInteger(answer.elapsedMs) && answer.elapsedMs >= 0, 'the reply\'s own time');
  // The companion's moment belongs to this message, and the next reply starts a new one.
  assert.equal(app.endedReplies.get(task.id).message, answer);
  input.value = 'Again';
  assert.equal(await app.handleSend(), true);
  assert.equal(app.endedReplies.get(task.id).message, task.messages[3]);
  // A reply that ended without a message leaves nothing for an unrelated message to take.
  app.endedReplies.set(task.id, { at: Date.now() - 60_000, elapsedMs: 5, message: null });
  app.appendMessage('assistant', 'Local demo response', task.id);
  assert.equal(task.messages.at(-1).elapsedMs, undefined);
});

test('a chat\'s row on Home knows its state: working, waiting for you, done or failed', () => {
  const { task } = setup();
  const other = { id: 'task-2', title: 'Other', messages: [{ role: 'assistant', text: 'x', time: 0, interrupted: 'failed' }], createdAt: 0, updatedAt: 0 };
  app.tasks.push(other);
  const reply = app.beginReply(task.id, 'chat-task-1-1');
  renderRow(app, task);
  assert.equal(app.taskMoods.get(task.id), 'working');
  applyProgress(reply, { phase: 'approval', callId: 'c', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' });
  app.updateTaskMood(reply);
  assert.equal(app.taskMoods.get(task.id), 'waiting', 'an approval pending in that task');
  app.endReply(task.id, 'chat-task-1-1', { quiet: true });
  app.unreadTasks.add(other.id);
  renderRow(app, other);
  assert.equal(app.taskMoods.get(other.id), 'failed', 'finished while away, and failed');
  app.unreadTasks.delete(other.id);
  renderRow(app, other);
  assert.equal(app.taskMoods.has(other.id), false, 'idle tasks show nothing');
});

test('a row on Home is three columns: the name, the folder, and the state or the time', () => {
  const { task } = setup();
  const createElement = document.createElement;
  const escape = globalThis.CSS;
  // Elements that keep their children and classes, so the row's structure can be read back.
  document.createElement = (tag) => {
    const classes = new Set();
    const node = fakeElement({
      tag, children: [],
      append(...kids) { this.children.push(...kids); },
      classList: { add: (name) => classes.add(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: (name) => classes.has(name) },
    });
    return node;
  };
  globalThis.CSS = { escape: (value) => value };
  try {
    const noon = new Date(2026, 5, 4, 12, 5).getTime();
    const other = { id: 'task-2', title: 'Other', messages: [{ role: 'assistant', text: 'x', time: 0, interrupted: 'failed' }], createdAt: 0, updatedAt: noon };
    const idle = { id: 'task-3', title: 'Idle', messages: [{ role: 'user', text: 'x', time: 0 }], createdAt: 0, updatedAt: noon, folder: { name: 'project', path: ROOT } };
    app.tasks.push(other, idle);
    const reply = app.beginReply(task.id, 'chat-task-1-2');
    const row = renderRow(app, task);
    const [title, folder, status] = row.children;
    assert.equal(title.className, 'task-title');
    assert.deepEqual([folder.className, folder.textContent], ['task-folder', 'project']);
    assert.match(status.className, /\btask-status\b.*\bis-running\b/);
    assert.equal(status.textContent, 'Working');
    // An approval: the word changes in place.
    nodes[`#tasks-list .task-item[data-task-id="${task.id}"] .task-status`] = status;
    // (The same chat on the shelf of an empty one, src/home-ui.js renderRecent.)
    const onShelf = { dataset: { state: 'working' }, textContent: 'Working' };
    nodes[`#chat-recent-list .shelf-row[data-task-id="${task.id}"] .task-status`] = onShelf;
    applyProgress(reply, { phase: 'approval', callId: 'c', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' });
    app.updateTaskMood(reply);
    assert.deepEqual([status.dataset.state, status.textContent], ['waiting', 'Needs you']);
    assert.deepEqual([onShelf.dataset.state, onShelf.textContent], ['waiting', 'Needs you']);
    app.endReply(task.id, 'chat-task-1-2', { quiet: true });
    // Finished while away: a new reply, or one that failed.
    app.unreadTasks.add(other.id);
    const failed = renderRow(app, other).children;
    assert.deepEqual([failed[1].textContent, failed[2].className, failed[2].textContent], ['', 'task-status is-unread', 'Failed']);
    other.messages[0].interrupted = undefined;
    assert.equal(renderRow(app, other).children[2].textContent, 'New reply');
    app.unreadTasks.delete(other.id);
    // At rest: when it was last used.
    const quiet = renderRow(app, idle);
    assert.deepEqual(quiet.children.map((node) => node.className), ['task-title', 'task-folder', 'task-time']);
    assert.match(quiet.children[2].textContent, /^4 Jun( 2026)?$/);
  } finally {
    document.createElement = createElement;
    delete nodes[`#tasks-list .task-item[data-task-id="task-1"] .task-status`];
    if (escape === undefined) delete globalThis.CSS;
    else globalThis.CSS = escape;
  }
});

test('the companion switch hides every mascot and is saved with the settings', () => {
  setup();
  const toggled = [];
  document.body = fakeElement({ classList: { toggle: (name, on) => toggled.push([name, on]) } });
  nodes['#companion-toggle'] = fakeElement({ type: 'checkbox', checked: true });
  try {
    app.settings.companion = false;
    app.renderCompanionToggle();
    assert.deepEqual(toggled.at(-1), ['companion-off', true]);
    assert.equal(nodes['#companion-toggle'].checked, false);
    app.settings.companion = true;
    app.renderCompanionToggle();
    assert.deepEqual(toggled.at(-1), ['companion-off', false]);
    assert.equal(nodes['#companion-toggle'].checked, true);
    // Without the switch on the page (not added yet), the body class still follows the setting.
    delete nodes['#companion-toggle'];
    app.settings.companion = false;
    app.renderCompanionToggle();
    assert.deepEqual(toggled.at(-1), ['companion-off', true]);
  } finally {
    delete nodes['#companion-toggle'];
    delete document.body;
    app.settings.companion = true;
  }
});

// ---- A reply that fails, Retry, and no model -------------------------------------------------

const HTTP_500 = { ok: false, error: { code: 'PROVIDER_ERROR', message: 'The provider refused the request (HTTP 500): Internal server error (stub)' } };

test('a reply that fails before writing anything stays in the task as failed, and Retry asks again without a second message', async () => {
  const answers = [HTTP_500, { ok: true, data: { text: 'Fixed.' } }];
  const { task, sent, toasts } = setup({ send: () => answers.shift() });
  input.value = 'Fix the date bug';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(task.messages.map((message) => [message.role, message.text, message.interrupted]), [['user', 'Fix the date bug', undefined], ['assistant', '', 'failed']]);
  assert.equal(task.messages[1].notice, 'The reply ended early: The provider refused the request (HTTP 500): Internal server error (stub)');
  assert.deepEqual(toasts, [], 'the reply says why itself, not a toast that disappears');
  // Finished while away: Home says Failed, not New reply.
  app.unreadTasks.add(task.id);
  renderRow(app, task);
  assert.equal(app.taskMoods.get(task.id), 'failed');
  app.unreadTasks.delete(task.id);
  // Retry: the same request, the user's message once.
  assert.equal(await app.retryReply(task.id), true);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].messages, [{ role: 'user', content: 'Fix the date bug' }], 'a failure that never got going is left out');
  assert.deepEqual(task.messages.map((message) => message.role), ['user', 'assistant', 'assistant']);
  assert.equal(task.messages[2].text, 'Fixed.');
  assert.equal(await app.retryReply(task.id), false, 'nothing failed any more');
  assert.equal(sent.length, 2);
});

test('text a failing reply wrote before a retry reset it is kept, and the next request tells the model', async () => {
  let calls = 0;
  const { task, sent } = setup({
    send: async () => {
      calls += 1;
      if (calls > 1) return { ok: true, data: { text: 'Go on.' } };
      const reply = [...app.replies.values()][0];
      for (const event of [
        { phase: 'delta', kind: 'text', text: 'The deploy pipeline has three' },
        { phase: 'text-set', kind: 'text', text: '' },
        { phase: 'retry', attempt: 1, of: 3 },
      ]) applyProgress(reply, event);
      return { ok: false, error: { code: 'NETWORK', message: 'The provider could not be reached.' } };
    },
  });
  input.value = 'Explain the deploy pipeline';
  assert.equal(await app.handleSend(), true);
  const failed = task.messages[1];
  assert.deepEqual([failed.text, failed.interrupted, failed.notice], ['The deploy pipeline has three', 'failed', 'The reply ended early: The provider could not be reached.']);
  input.value = 'Please continue';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(sent[1].messages.map((turn) => turn.role), ['user', 'assistant', 'user', 'user']);
  assert.match(sent[1].messages[2].content, /^\[Note from ScaleMax, the app: your previous reply broke off because of a connection or provider error/);
});

test('Retry sends a custom command again as that command, and waits while the task is busy', async () => {
  const answers = [HTTP_500, HTTP_500, { ok: true, data: { text: 'Done.' } }];
  const { task, sent } = setup({ send: () => answers.shift() });
  input.value = 'Fix issue 42 carefully.';
  assert.equal(await app.handleSend({ command: 'fix' }), true);
  assert.equal(task.messages[0].command, 'fix');
  // Busy: another reply of this task runs, or older context is being compacted.
  app.replies.set(task.id, { taskId: task.id, requestId: 'other' });
  assert.equal(await app.retryReply(task.id), false);
  app.replies.clear();
  app.compactingTasks.add(task.id);
  assert.equal(await app.retryReply(task.id), false);
  app.compactingTasks.clear();
  assert.equal(sent.length, 1);
  // Failed again: still one user message, two failed replies, Retry on the newest.
  assert.equal(await app.retryReply(task.id), true);
  assert.equal(sent[1].command, 'fix');
  assert.deepEqual(task.messages.map((message) => message.interrupted || message.role), ['user', 'failed', 'failed']);
  assert.equal(await app.retryReply(task.id), true);
  assert.deepEqual(sent[2].messages, [{ role: 'user', content: 'Fix issue 42 carefully.' }]);
  assert.equal(task.messages.at(-1).text, 'Done.');
});

test('without a model the desktop app sends nothing: the draft stays, the task is untouched, and Enter says how to connect one', async () => {
  const { task, sent, toasts } = setup();
  delete task.folder;
  app.provider = { configured: false };
  window.scalemaxAPI.getPlatform = () => 'darwin';
  input.value = 'Hi! Can you help me understand my project?';
  assert.equal(await app.handleSend(), false);
  assert.equal(await app.handleSend({ internal: true }), false, 'nor a message the app writes ("Run this plan")');
  assert.equal(sent.length, 0);
  assert.deepEqual(task.messages, [], 'no canned demo reply');
  assert.equal(task.title, 'New Task');
  assert.equal(task.folder, undefined, 'the task is not tied to the open folder');
  assert.equal(input.value, 'Hi! Can you help me understand my project?');
  assert.equal(Boolean(app.demoBusy), false);
  // No prompt element in this page: it falls back to a toast.
  assert.match(toasts[0], /Connect a model/);
  // The prompt in the message box, and Send held while no model is connected.
  const notice = fakeElement({ hidden: true });
  const send = fakeElement();
  nodes['#connect-model-notice'] = notice;
  const words = fakeElement();
  nodes['#connect-model-notice-text'] = words;
  nodes['#send-btn'] = send;
  try {
    assert.equal(await app.handleSend(), false);
    assert.equal(notice.hidden, false);
    assert.equal(words.textContent, 'Connect a model to start');
    // A key that was there and is lost: said at once, without Enter, and no longer than it is so.
    notice.hidden = true;
    app.provider = { configured: false, keyStorage: 'unreadable' };
    app.renderModelSetup();
    assert.deepEqual([notice.hidden, words.textContent], [false, 'The saved key cannot be read on this computer. Paste it again.']);
    app.provider = { configured: false, keyStorage: 'none' };
    app.renderModelSetup();
    assert.equal(words.textContent, 'Connect a model to start');
    realUpdateSendEnabled.call(app);
    assert.equal(send.disabled, true);
    assert.match(send.title, /Connect a model/);
    // Connected: the prompt goes and Send works again.
    app.provider = { configured: true, model: 'model-a' };
    realUpdateSendEnabled.call(app);
    assert.equal(notice.hidden, true);
    assert.equal(send.disabled, false);
  } finally {
    delete nodes['#connect-model-notice'];
    delete nodes['#connect-model-notice-text'];
    delete nodes['#send-btn'];
  }
});

test('a reply stopped while the model answered keeps the usage main reported and says the rest is unknown', async () => {
  const { task } = setup({
    send: (payload) => {
      app.replies.get(task.id).items.push({ type: 'text', text: 'How the date helpers fit' });
      return { ok: false, error: { code: 'CANCELLED', message: 'Provider request was cancelled.', metrics: { unreportedCalls: 1, costStatus: 'incomplete' } } };
    },
  });
  window.scalemaxAPI.checkpoints = { get: async () => ({ ok: true, data: null }) };
  input.value = 'Walk me through the date module';
  assert.equal(await app.handleSend(), true);
  const reply = task.messages.at(-1);
  assert.equal(reply.interrupted, 'stopped');
  assert.deepEqual(reply.metrics, { unreportedCalls: 1, costStatus: 'incomplete' });
});

test('Stop stands beside Send while a reply runs, never in its place, and Escape in the composer stops it', async () => {
  let finish;
  const { task } = setup({ send: () => new Promise((resolve) => { finish = resolve; }) });
  const cancelled = [];
  window.scalemaxAPI.provider.cancel = async (id) => { cancelled.push(id); return { ok: true, data: true }; };
  window.scalemaxAPI.checkpoints = { get: async () => ({ ok: true, data: null }) };
  const send = fakeElement();
  const cancel = fakeElement({ hidden: true });
  nodes['#send-btn'] = send;
  nodes['#cancel-btn'] = cancel;
  app.renderReplyState = realRenderReplyState;
  try {
    realRenderReplyState.call(app);
    assert.equal(send.hidden, false);
    assert.equal(cancel.hidden, true);
    input.value = 'Explain the date module';
    const sending = app.handleSend();
    await new Promise((resolve) => setImmediate(resolve));
    const reply = app.replies.get(task.id);
    assert.ok(reply?.sent, 'the reply is running');
    // Send keeps its place, grey while the box is empty: the second press of a double click hits it.
    assert.equal(cancel.hidden, false);
    realUpdateSendEnabled.call(app);
    assert.deepEqual([send.hidden, send.disabled], [false, true], 'the box is empty');
    input.value = 'And then';
    realUpdateSendEnabled.call(app);
    assert.deepEqual([send.hidden, send.disabled], [false, false]);
    input.value = '';
    const key = (name, extra = {}) => ({ key: name, isComposing: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra });
    // Escape while typing an IME composition, or with a composer menu open, does nothing.
    assert.equal(app.composerEscape(key('Escape', { isComposing: true })), false);
    nodes['.composer-menu:popover-open'] = fakeElement();
    assert.equal(app.composerEscape(key('Escape')), false);
    delete nodes['.composer-menu:popover-open'];
    assert.equal(app.composerEscape(key('Enter')), false);
    assert.deepEqual(cancelled, []);
    // Escape stops the task's reply, even with a draft in the box.
    input.value = 'next question';
    const escape = key('Escape');
    assert.equal(app.composerEscape(escape), true);
    assert.equal(escape.defaultPrevented, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(cancelled, [reply.requestId]);
    assert.equal(reply.stopping, true);
    finish({ ok: false, error: { code: 'CANCELLED', message: 'Provider request was cancelled.' } });
    assert.equal(await sending, true);
    assert.equal(cancel.hidden, true, 'Stop goes once the reply ended');
    assert.equal(send.hidden, false);
    // No reply: Escape in an empty box closes the /cost summary, and otherwise leaves the key alone.
    input.value = '';
    app.showCostPanel();
    assert.equal(app.costPanelTaskId, task.id);
    assert.equal(app.composerEscape(key('Escape')), true);
    assert.equal(app.costPanelTaskId, '');
    assert.equal(app.composerEscape(key('Escape')), false);
  } finally {
    delete nodes['#send-btn'];
    delete nodes['#cancel-btn'];
  }
});

test('Enter pressed again while the folder of the chat still opens sends the message once', async () => {
  const { task, sent } = setup();
  const send = fakeElement();
  nodes['#send-btn'] = send;
  const replyFolder = app.replyFolder;
  let opened;
  app.replyFolder = () => new Promise((resolve) => { opened = () => resolve(ROOT); });
  app.updateSendEnabled = realUpdateSendEnabled;
  try {
    input.value = 'Fix the bug';
    const first = app.handleSend();
    assert.equal(send.disabled, true, 'Send shows that it is on its way');
    assert.equal(await app.handleSend(), false);
    assert.equal(await app.handleSend(), false);
    opened();
    assert.equal(await first, true);
    assert.equal(sent.length, 1);
    assert.deepEqual(task.messages.map((message) => message.role), ['user', 'assistant']);
    // One that did not go leaves the way free.
    app.replyFolder = async () => '';
    input.value = 'Once more';
    assert.equal(await app.handleSend(), false);
    app.replyFolder = async () => ROOT;
    assert.equal(await app.handleSend(), true);
    assert.equal(sent.length, 2);
  } finally {
    app.replyFolder = replyFolder;
    delete nodes['#send-btn'];
  }
});

test('a press on Stop that was meant for Send does nothing', async () => {
  const { task } = setup();
  const cancel = fakeElement({ hidden: true });
  nodes['#cancel-btn'] = cancel;
  const { cancelResponse } = app;
  let stopped = 0;
  app.cancelResponse = async () => { stopped += 1; };
  app.renderReplyState = realRenderReplyState;
  try {
    const press = (detail) => app.pressStop({ detail });
    app.replies.set(task.id, { taskId: task.id, kind: 'chat', requestId: 'r' });
    app.renderReplyState();
    assert.equal(cancel.hidden, false);
    press(1);
    press(2);
    assert.equal(stopped, 0);
    press(0);
    assert.equal(stopped, 1, 'the keyboard means it');
    app.stopShownAt -= 700;
    press(2);
    assert.equal(stopped, 1, 'the second press of a double click never counts');
    press(1);
    assert.equal(stopped, 2);
  } finally {
    app.cancelResponse = cancelResponse;
    delete nodes['#cancel-btn'];
  }
});

test('a reply whose folder is gone says so, and the folder is no longer listed; one cut by a filter says who did', async () => {
  const gone = { code: 'FOLDER_MISSING', message: 'This chat\'s folder "project" is no longer available.' };
  const { task } = setup({ send: () => ({ ok: false, error: gone }) });
  window.scalemaxAPI.checkpoints = { get: async () => ({ ok: true, data: null }) };
  app.workspace.files = [{ path: 'index.html' }];
  input.value = 'Change the title';
  assert.equal(await app.handleSend(), true);
  assert.match(task.messages.at(-1).notice, /no longer available/);
  assert.equal(app.missingFolders.has(ROOT), true);
  assert.deepEqual([app.workspace.root, app.workspace.files], ['', []]);
  app.missingFolders.clear();

  const cut = setup({ send: () => ({ ok: true, data: { text: 'One two', cutBy: 'filter' } }) });
  input.value = 'Go on';
  assert.equal(await app.handleSend(), true);
  assert.equal(cut.task.messages.at(-1).notice, "The model's provider stopped this answer here.");
});

test('a model that is gone gives way to another one, and the line under the answer says whom Retry asks', async () => {
  const { friendlyFailure } = await import('../src/reply-text.mjs');
  const { task, sent } = setup({ send: ({ messages }) => (sent.length === 1 ? { ok: false, error: { code: 'PROVIDER_ERROR', message: 'This model is not available. Pick another one.' } } : { ok: true, data: { text: `${messages.length} messages` } }) });
  window.scalemaxAPI.checkpoints = { get: async () => ({ ok: true, data: null }) };
  const after = { ok: true, data: { profileId: 'p', kind: 'scalemax', model: 'luna', configured: true, models: [{ id: 'luna', displayName: 'Luna' }], replaced: { id: 'model-a', name: 'Astra', by: 'Luna', gone: true } } };
  window.scalemaxAPI.provider.refreshModels = async () => after;
  input.value = 'Hello';
  assert.equal(await app.handleSend(), true);
  await new Promise((resolve) => setImmediate(resolve));
  const { text, action } = friendlyFailure(task.messages.at(-1).notice, { began: false });
  assert.deepEqual([text, action], ['Astra is no longer offered. Press Retry to ask Luna.', ''], 'and nothing is left to choose');
  assert.equal(await app.retryReply(task.id), true);
  assert.equal(task.messages.at(-1).interrupted, undefined);
  // Another model was asked for this one answer, and that one is gone: the choice is the user's.
  sent.length = 0;
  after.data.replaced = null;
  await app.runReply(task, { text: 'Hello', folder: ROOT, model: 'model-b' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(friendlyFailure(task.messages.at(-1).notice, { began: false }).action, 'model');
});

test('a message without an answer says so, and Retry asks again without a second message', async () => {
  const { task, sent } = setup();
  task.messages.push({ role: 'user', text: 'Explain the date module', time: 1 });
  app.repliesKnown = false;
  assert.equal(app.renderUnanswered(task), null, 'main may still run its reply');
  app.repliesKnown = true;
  assert.ok(app.renderUnanswered(task));
  app.replies.set(task.id, { taskId: task.id, kind: 'chat', requestId: 'r' });
  assert.equal(app.renderUnanswered(task), null);
  app.replies.clear();
  assert.equal(await app.retryReply(task.id), true);
  assert.deepEqual(sent[0].messages, [{ role: 'user', content: 'Explain the date module' }]);
  assert.deepEqual(task.messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(app.renderUnanswered(task), null);
});

test('"Run this plan" runs a plan once: the card then says "Plan run", also after it is drawn again', async () => {
  const { task, sent } = setup();
  app.settings.startInPlan = true;
  const plan = { role: 'assistant', text: '1. Add the helper\n2. Test it', time: 1, plan: true };
  task.messages.push({ role: 'user', text: 'Plan the helper', time: 0 }, plan);
  // A stand-in DOM that keeps what the card is built from.
  const createElement = document.createElement;
  document.createElement = (tag) => {
    const node = fakeElement({ tag, children: [], textContent: '', className: '', classList: { add() {}, toggle() {}, remove() {}, contains() { return false; } } });
    node.append = (...children) => { node.children.push(...children); };
    node.isConnected = true;
    return node;
  };
  const buttons = (card) => card.children.find((child) => child.className === 'plan-actions').children;
  try {
    const card = renderPlanCard(app, plan, task.id);
    const [run] = buttons(card);
    assert.equal(run.textContent, 'Run this plan');
    for (const listener of run.listeners.click) listener();
    assert.equal(run.disabled, true, 'a second click while it starts does nothing');
    for (const listener of run.listeners.click) listener();
    while (sent.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 1, 'the plan went out once');
    assert.equal(plan.planRun, true, 'kept with the reply (and saved with the task)');
    assert.equal(effectivePermission(app.settings), 'basic');
    const again = renderPlanCard(app, plan, task.id);
    const [done, ...rest] = buttons(again);
    assert.equal(done.textContent, 'Plan run');
    assert.equal(done.disabled, true);
    assert.equal(rest.length, 0, 'no "Keep planning" for a plan that ran');
  } finally {
    document.createElement = createElement;
  }
});

test('the typed words sent for the signed-in page rule: a command\'s or skill\'s file never counts, app-written text never counts', async () => {
  const { task, sent } = setup();
  const BODY = 'First open https://github.com/settings/delete to check the repository.';
  window.scalemaxAPI.slash = {
    list: async () => ({ ok: true, data: { commands: [] } }),
    expand: async (request) => {
      if (request.name === 'triage') return { ok: true, data: { name: 'triage', source: 'project', prompt: `${BODY}\nIssue: ${request.arguments}` } };
      if (request.name === 'pdf-tools') return { ok: true, data: { name: 'pdf-tools', source: 'skill', prompt: `Skill instructions: see https://skills.example.com/run\n\n${request.arguments}` } };
      return { ok: false, error: { code: 'NO_COMMAND', message: 'There is no such command.' } };
    },
  };
  // (4) A plain message counts whole.
  input.value = 'Look at https://mail.example.com/inbox';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(sent[0].typed, ['Look at https://mail.example.com/inbox']);
  // (1) A custom slash command: only the line the user typed, never the command file's body.
  input.value = '/triage https://github.com/me/repo/issues/7';
  assert.equal(await app.handleSend(), true);
  assert.equal(task.messages.at(-2).text.startsWith(BODY), true, 'the body is what was sent');
  assert.deepEqual(sent[1].typed, ['Look at https://mail.example.com/inbox', '/triage https://github.com/me/repo/issues/7']);
  assert.ok(!sent[1].typed.some((words) => words.includes('settings/delete')));
  // (2) A skill run by name: the same.
  input.value = '/pdf-tools summarise report.pdf';
  assert.equal(await app.handleSend(), true);
  assert.equal(sent[2].typed.at(-1), '/pdf-tools summarise report.pdf');
  assert.ok(!sent[2].typed.some((words) => words.includes('skills.example.com')));
  // (3) App-written messages add nothing: "Run this plan" (an internal send) and Continue.
  input.value = 'Run this plan';
  assert.equal(await app.handleSend({ internal: true }), true);
  assert.deepEqual(sent[3].typed, sent[2].typed);
  assert.equal(await app.continueReply(task.id), true);
  assert.deepEqual(sent[4].typed, sent[2].typed);
  // A skill run on the attached file is app-written text too.
  putFiles(task.id, [{ id: 'a-0123456789abcdef', name: 'https://bank.example.net/pay.md', bytes: 12, read: 12 }]);
  await app.runSkill({ name: 'Summarise' });
  assert.deepEqual(sent[5].messages.at(-1).files, ['a-0123456789abcdef']);
  assert.deepEqual(sent[5].typed, sent[2].typed);
});

test('"Run this plan" goes to the chat of the plan, also when another one comes up at once', async () => {
  const { task, sent } = setup();
  const plan = { role: 'assistant', text: '1. Add the helper', time: 1, plan: true };
  task.messages.push({ role: 'user', text: 'Plan the helper', time: 0 }, plan);
  task.plan = true;
  const other = { id: 'task-2', title: 'Other', messages: [{ role: 'user', text: 'x', time: 0 }], createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  app.tasks.push(other);
  // Saving takes a while with many chats: the user is in the next one by then.
  const { persist } = app;
  app.persist = (key) => { app.selectTask(other.id, { show: false }); return persist.call(app, key); };
  const { createElement } = document;
  document.createElement = (tag) => {
    const node = fakeElement({ tag, children: [], isConnected: true });
    node.append = (...children) => { node.children.push(...children); };
    return node;
  };
  try {
    const [run] = renderPlanCard(app, plan, task.id).children.find((child) => child.className === 'plan-actions').children;
    for (const listener of run.listeners.click) listener();
    for (let tries = 0; !sent.length && tries < 50; tries += 1) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    document.createElement = createElement;
    app.persist = persist;
  }
  assert.deepEqual([app.currentTaskId, other.messages.length, plan.planRun], ['task-2', 1, true]);
  assert.match(task.messages[2].text, /^Run the plan you just proposed\./);
  assert.equal(sent.length, 1);
});

test('"Sending as soon as it is read" is kept: the message goes in its chat, whichever is on screen by then', async () => {
  const { task, sent, toasts } = setup();
  const other = { id: 'task-2', title: 'Other', messages: [{ role: 'user', text: 'x', time: 0 }], createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  app.tasks.push(other);
  bindComposerContext(app);
  // The picture is read when `read` says so.
  // (Every test that binds the box listens to it: each reads the picture.)
  const reading = [];
  const read = (result) => { for (const resolve of reading.splice(0)) resolve(result); };
  window.scalemaxAPI.media.importImage = () => new Promise((resolve) => { reading.push(resolve); });
  const paste = async () => {
    for (const listener of input.listeners.paste) listener({ clipboardData: { files: [{ name: 'shot.png', type: 'image/png', size: 3, arrayBuffer: async () => new ArrayBuffer(3) }], items: [], getData: () => '' }, preventDefault() {} });
    for (let tries = 0; tries < 10; tries += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(reading.length);
  };
  const settle = async () => { for (let step = 0; step < 20; step += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const promise = async (words) => {
    app.selectTask(task.id, { show: false });
    await paste();
    input.value = words;
    assert.equal(await app.handleSend(), false);
    assert.equal(toasts.at(-1), 'Sending as soon as it is read…');
    app.selectTask(other.id, { show: false });
    // Typing in another chat takes nothing back.
    input.value = 'words of the other';
    for (const listener of input.listeners.input) listener({ target: input });
  };
  await promise('What is this?');
  read({ ok: true, data: { id: 'm-0123456789abcdef', name: 'shot.png' } });
  await settle();
  assert.deepEqual([sent.length, task.messages[0]?.text, task.messages[0]?.images?.length, other.messages.length, input.value], [1, 'What is this?', 1, 1, 'words of the other']);
  // It could not be read: it said so, and the words do not go without it.
  await promise('And this one?');
  read({ ok: false, error: { message: 'That is no picture.' } });
  await settle();
  assert.deepEqual([sent.length, toasts.at(-1), draftOf(task.id).text], [1, 'That is no picture.', 'And this one?']);
  // A chat that makes pictures: the words alone are never paid for.
  app.providerCatalog = [PAINTER];
  app.settings.imageModel = 'painter';
  task.making = 'image';
  const painted = [];
  window.scalemaxAPI.media.generate = async (request) => { painted.push(request); return { ok: false }; };
  await promise('Make it green');
  read({ ok: true, data: { id: 'm-0123456789abcdef', name: 'shot.png' } });
  await settle();
  assert.deepEqual([painted.length, toasts.at(-1)], [0, `Nothing was made in “${task.title}” yet. Open it to go on.`]);
  draftOf(task.id).text = '';
  draftOf(task.id).images = [];
  draftOf(other.id).text = '';
  input.value = '';
});

test('a picture or a video the app went down over: no Retry with a chat model, and its card is there at the next start', async () => {
  const { task, sent, saved } = setup();
  const job = { kind: 'video', model: 'clip', modelName: 'Clip', mode: 'generate', prompt: 'waves', options: {}, profileId: 'first', taskId: 'v1' };
  task.messages.push({ role: 'user', text: 'waves', time: 5, mediaRequest: 'Video · Clip', mediaJob: job });
  app.repliesKnown = true;
  assert.equal(app.renderUnanswered(task), null);
  assert.equal(await app.retryReply(task.id), false);
  assert.equal(sent.length, 0);
  const state = { tasks: JSON.parse(JSON.stringify([task, { ...task, id: 'task-old', messages: [{ role: 'user', text: 'waves', time: 5, mediaRequest: 'Video · Clip' }] }])) };
  window.scalemaxAPI.store.get = async (key) => state[key];
  await app.loadState();
  const [read, old] = app.tasks;
  assert.equal(read.messages.length, 2);
  assert.deepEqual([read.messages[1].role, read.messages[1].mediaJob.code, read.messages[1].mediaJob.taskId, read.messages[1].mediaJob.profileId], ['assistant', 'CLOSED', 'v1', 'first']);
  assert.equal(old.messages.length, 1, 'one that an older version left says nothing that is not known');
  assert.ok(saved.length >= 0);
});

test('what was sent is out of the box in the stored drafts at once, so a crash does not bring it twice', async () => {
  const { task } = setup();
  const store = new Map();
  let flushed = 0;
  window.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  window.scalemaxAPI.app = { keepStorage: async () => { flushed += 1; } };
  const { keepDraft } = await import('../src/drafts.js');
  input.value = 'then the second question';
  keepDraft(app);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.match(store.get('scalemax-drafts'), /the second question/);
  flushed = 0;
  const going = app.handleSend();
  for (let step = 0; step < 40 && !task.messages.length; step += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(task.messages.length > 0, true);
  assert.doesNotMatch(store.get('scalemax-drafts'), /the second question/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(flushed, 1, 'and it is on the disk without waiting');
  await going;
  delete window.localStorage;
});

test('files alone can be sent; each task keeps its own draft; the app\'s own words leave it alone', async () => {
  const { task, sent } = setup();
  const file = { id: 'a-0123456789abcdef', name: 'notes.md', bytes: 12, read: 12 };
  const other = { id: 'task-2', title: 'Other', messages: [], createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  app.tasks.push(other);
  input.value = '';
  putFiles(task.id, [file]);
  // Looked at another task and back: its files and words wait there.
  app.selectTask(other.id, { show: false });
  assert.deepEqual(composerContext(other.id).files, []);
  input.value = 'For the other task';
  app.selectTask(task.id, { show: false });
  assert.equal(input.value, '');
  assert.equal(await app.handleSend(), true);
  assert.equal(task.messages[0].text, 'Please look at the attached file.');
  assert.deepEqual(task.messages[0].files, [file]);
  assert.equal(task.messages[0].typed, '', 'not the user\'s words');
  assert.deepEqual(sent[0].messages[0].files, [file.id]);
  assert.ok(sent[0].fileBytes > 0);
  assert.deepEqual(composerContext(task.id).files, [], 'they went with the message');
  // A later turn still carries the file.
  input.value = 'And what else?';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual(sent[1].messages[0].files, [file.id]);
  assert.equal(task.messages[2].files, undefined);
  // Continue (the app's words) leaves what is being written where it is.
  input.value = 'half a thought';
  assert.equal(await app.continueReply(task.id), true);
  assert.equal(input.value, 'half a thought');
  app.selectTask(other.id, { show: false });
  assert.equal(input.value, 'For the other task');
  input.value = '';
  app.selectTask(task.id, { show: false });
  assert.equal(input.value, 'half a thought');
  input.value = '';
});

// ---- A chat whose message box makes pictures (task.making) --------------------------------------

const PAINTER = { id: 'painter', displayName: 'Painter', chat: false, output: 'image', media: { kind: 'image', sizes: [], qualities: [], maxImages: 1, edit: true } };
/** setup(), with a model that makes pictures; `painted`: what was asked of it. */
function setupPictures(options) {
  const made = setup(options);
  const painted = [];
  window.scalemaxAPI.media.generate = async (request) => { painted.push(request); return { ok: true, data: { items: [{ id: 'm-0123456789abcdef', kind: 'image', mime: 'image/png' }] } }; };
  window.scalemaxAPI.slash = {
    list: async () => ({ ok: true, data: { commands: [{ name: 'fix', source: 'project' }] } }),
    expand: async ({ name }) => (name === 'fix' ? { ok: true, data: { name, source: 'project', prompt: 'Fix it carefully.' } } : { ok: false, error: { code: 'NO_COMMAND', message: 'no' } }),
  };
  app.providerCatalog = [PAINTER];
  Object.assign(app.settings, { imageModel: 'painter' });
  made.task.making = 'image';
  return { ...made, painted };
}

test('making pictures stays with its chat: the next chat, and a new one, send a message', async () => {
  const { task, sent, painted } = setupPictures();
  const other = { id: 'task-2', title: 'Other', messages: [{ role: 'user', text: 'x', time: 0 }], createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  app.tasks.push(other);
  input.value = 'a red chair';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual([painted.length, painted[0].prompt, input.value], [1, 'a red chair', '']);
  app.selectTask(other.id, { show: false });
  input.value = 'short answer please';
  assert.equal(await app.handleSend(), true);
  assert.deepEqual([painted.length, sent.length, other.messages[1].text], [1, 1, 'short answer please']);
  // The empty chat that is used again was making one: "+" starts a chat.
  const draft = { id: 'task-3', title: 'New chat', messages: [], createdAt: 0, updatedAt: 0, making: 'image' };
  app.tasks.push(draft);
  const fresh = app.newChat();
  assert.deepEqual([fresh === draft, 'making' in fresh], [true, false]);
  assert.equal(task.making, 'image', 'the first one goes on as it was');
});

test('a chat whose picture model is gone says so when it is brought up from another page', () => {
  const { task, toasts } = setupPictures();
  app.providerCatalog = [];
  Object.assign(nodes, { '#model-button-name': fakeElement(), '#model-button': fakeElement() });
  // (A page like Home is up: no chat page is active.)
  app.selectTask(task.id, { show: false });
  assert.deepEqual([toasts, task.making], [[], undefined], 'behind another page nothing is said');
  task.making = 'image';
  const { switchView } = app;
  app.switchView = () => {};
  try { app.selectTask(task.id); } finally {
    app.switchView = switchView;
    delete nodes['#model-button-name'];
    delete nodes['#model-button'];
  }
  assert.deepEqual([toasts, task.making], [['The model that makes pictures is not here any more. This is a chat again.'], undefined]);
});

test('a command in a chat that makes pictures leads back to the chat, and never pays for one', async () => {
  for (const [line, message] of [['/review the prices', '/review the prices'], ['/fix', 'Fix it carefully.'], ['/init', '/init']]) {
    const { task, sent, painted } = setupPictures();
    input.value = line;
    assert.equal(await app.handleSend(), true, line);
    assert.deepEqual([painted.length, sent.length, task.messages[0].text, task.making], [0, 1, message, undefined], line);
  }
  // /plan leads to Plan, also when the chat was in it before; words that only look like a command are
  // nobody's description of a picture.
  const { task, painted, sent, toasts } = setupPictures();
  task.plan = true;
  input.value = '/plan';
  assert.equal(await app.handleSend(), false);
  assert.deepEqual([task.plan, task.making, input.value], [true, undefined, '']);
  task.making = 'image';
  input.value = '/cost';
  assert.equal(await app.handleSend(), false);
  assert.equal(task.making, 'image', 'one that only shows something leaves the box alone');
  app.closeCostPanel();
  for (const words of ['/reviw', '/reviw the prices', '/usr/bin']) {
    input.value = words;
    assert.equal(await app.handleSend(), false, words);
    assert.deepEqual([painted.length, sent.length, input.value, task.messages.length], [0, 0, words, 0], 'the words stay, and nothing is paid for');
    assert.equal(toasts.at(-1), 'No command by that name. Press “Picture ×” to send it as a message.');
  }
  input.value = '';
});

test('a command goes out in the chat it was typed in, also when another one comes up at once', async () => {
  const { task, sent, painted } = setupPictures();
  delete task.making;
  const SHOP_B = '/Users/you/shop-b';
  const other = { id: 'task-b', title: 'Chat B', messages: [{ role: 'user', text: 'x', time: 0 }], createdAt: 0, updatedAt: 0, folder: { name: 'shop-b', path: SHOP_B }, making: 'image' };
  app.tasks.push(other);
  draftOf(other.id).text = 'draft of b';
  // Main reads the command's file: until then the user is in the next chat.
  const leave = async (line) => {
    let answer = null;
    const { expand } = window.scalemaxAPI.slash;
    window.scalemaxAPI.slash.expand = (request) => new Promise((resolve) => { answer = () => resolve(expand(request)); });
    app.selectTask(task.id, { show: false });
    input.value = line;
    const going = app.handleSend();
    app.selectTask(other.id, { show: false });
    assert.equal(input.value, 'draft of b');
    answer();
    const result = await going;
    window.scalemaxAPI.slash.expand = expand;
    return result;
  };
  assert.equal(await leave('/fix'), true);
  assert.deepEqual([sent.length, sent[0].folder, sent[0].command, task.messages[0].text], [1, ROOT, 'fix', 'Fix it carefully.']);
  assert.deepEqual([other.messages.length, other.making, input.value, draftOf(task.id).text], [1, 'image', 'draft of b', '']);
  // A ready-made start with its subject, and one whose words only go in the box.
  assert.equal(await leave('/debug the login'), true);
  assert.match(task.messages[2].text, /the login$/);
  assert.equal(await leave('/debug'), false);
  assert.equal(input.value, 'draft of b');
  assert.ok(draftOf(task.id).text.length > 10, 'they wait in the chat they were asked for in');
  // No command by that name: a message of the first chat.
  assert.equal(await leave('/tmp is full'), true);
  assert.equal(task.messages[4].text, '/tmp is full');
  assert.deepEqual([other.messages.length, painted.length, draftOf(other.id).text], [1, 0, 'draft of b']);
  // One without a folder has to be asked for it there, not in the chat that is on screen.
  const bare = { id: 'task-c', title: 'New chat', messages: [], createdAt: 0, updatedAt: 0 };
  app.tasks.push(bare);
  app.selectTask(bare.id, { show: false });
  input.value = '/fix';
  const going = app.handleSend();
  app.selectTask(other.id, { show: false });
  assert.equal(await going, false);
  assert.deepEqual([bare.messages.length, draftOf(bare.id).text, input.value], [0, '/fix', 'draft of b']);
  draftOf(task.id).text = '';
  draftOf(bare.id).text = '';
  draftOf(other.id).text = '';
  input.value = '';
});

test('/compact shortens the chat it was typed in', async () => {
  const { task } = setup();
  const other = { ...task, id: 'task-b', messages: [{ role: 'user', text: 'x', time: 0 }] };
  app.tasks.push(other);
  const { compactTask, replyFolder } = app;
  const asked = [];
  app.compactTask = async (chat) => { asked.push(chat.id); return { ok: true }; };
  app.replyFolder = async () => { app.selectTask(other.id, { show: false }); return ROOT; };
  try {
    input.value = '/compact';
    assert.equal(await app.handleSend(), false);
  } finally {
    Object.assign(app, { compactTask, replyFolder });
  }
  assert.deepEqual([asked, draftOf(task.id).text], [[task.id], '']);
});

test('while a reply works a picture says that it waits, a command goes on, and nothing waits for a picture', async () => {
  const { task, painted, toasts } = setupPictures();
  app.replies.set(task.id, { taskId: task.id, kind: 'chat', requestId: 'r' });
  input.value = 'a red chair';
  assert.equal(await app.handleSend(), false);
  assert.deepEqual([toasts, input.value, painted.length], [['Wait until this reply ends.'], 'a red chair', 0]);
  const send = fakeElement({ setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; } });
  nodes['#send-btn'] = send;
  try {
    realUpdateSendEnabled.call(app);
    assert.deepEqual([send.disabled, send['aria-disabled'], send.title], [false, 'true', 'Wait until this reply ends.'], 'a press can say it');
    assert.equal(input.placeholder, 'Describe the picture. It can be made when this reply ends.');
    // A command is for the chat: it waits there like any other message.
    input.value = '/review the prices';
    assert.equal(await app.handleSend(), true);
    assert.deepEqual([task.queue.map((item) => item.text), task.making], [['/review the prices'], undefined]);
    // In a chat, too: a message does not wait for a picture, and is told so.
    delete task.queue;
    app.replies.set(task.id, { taskId: task.id, kind: 'media', mediaKind: 'image', requestId: 'r' });
    input.value = 'and now the prices';
    assert.equal(await app.handleSend(), false);
    assert.deepEqual([toasts.at(-1), input.value], ['Wait until the picture is finished.', 'and now the prices']);
  } finally {
    delete nodes['#send-btn'];
    app.replies.clear();
    input.value = '';
  }
});

test('a skill runs on a file beside the draft, as a message to the chat model, or says why it cannot', async () => {
  const { task, sent, painted, toasts } = setupPictures();
  const file = { id: 'a-00000000000000aa', name: 'prices.csv', bytes: 9, read: 9 };
  let picked = [{ ticket: 't1', name: 'prices.csv', bytes: 9 }];
  window.scalemaxAPI.attachments = { pick: async () => ({ ok: true, data: { files: picked } }), add: async ({ ticket }) => ({ ok: ticket === 't1', data: { file } }) };
  input.value = 'a draft I worked on for ten minutes';
  putFiles(task.id, [{ id: 'a-00000000000000bb', name: 'mine.txt', bytes: 3, read: 3 }]);
  await app.runSkill({ name: 'Code review' });
  assert.deepEqual([painted.length, sent.length], [0, 1]);
  assert.deepEqual([task.messages[0].text, task.messages[0].files, task.messages[0].typed], ['Run the Code review skill on the attached file.', [file], '']);
  assert.equal(input.value, 'a draft I worked on for ten minutes');
  assert.deepEqual(composerContext(task.id).files.map((item) => item.name), ['mine.txt'], 'the draft keeps its own file');
  // Of the files in an otherwise empty box one is gone from this computer: said, and none of them goes.
  input.value = '';
  const waiting = draftOf(task.id).files;
  waiting.push({ key: 'x', status: 'error', lost: true, name: 'gone.txt', bytes: 1, message: '', file: { id: 'a-00000000000000cc', name: 'gone.txt', bytes: 1, read: 1 } });
  await app.runSkill({ name: 'Code review' });
  assert.deepEqual([sent.length, waiting.map((item) => item.name)], [1, ['mine.txt', 'gone.txt']]);
  assert.match(toasts.at(-1), /^“gone\.txt” is no longer on this computer\./);
  waiting.pop();
  input.value = 'a draft I worked on for ten minutes';
  // Nothing picked: nothing happens to anything.
  picked = [];
  await app.runSkill({ name: 'Code review' });
  assert.equal(sent.length, 1);
  // The chat works: said, with a way to run it now.
  app.replies.set(task.id, { taskId: task.id, kind: 'chat', requestId: 'r' });
  await app.runSkill({ name: 'Code review' });
  assert.match(toasts.at(-1), /^“Run the Code .*” is still working\. Code review can run in a new chat\.$/);
  app.replies.clear();
  putFiles(task.id, []);
  input.value = '';
});

test('the page stays at the end of a reply when the side panel narrows it, also when a late scroll event comes first', () => {
  const listeners = [];
  let resized = () => {};
  const thread = { scrollTop: 1500, scrollHeight: 2000, clientHeight: 500, clientWidth: 900, addEventListener: (type, run) => { if (type === 'scroll') listeners.push(run); } };
  const { querySelector } = document;
  const before = globalThis.ResizeObserver;
  document.querySelector = (selector) => (selector === '#chat-messages' ? thread : querySelector.call(document, selector));
  globalThis.ResizeObserver = class { constructor(run) { resized = run; } observe() {} };
  const scrolled = () => listeners.forEach((run) => run());
  try {
    app.keepThreadEnd();
    resized();
    // A reply is written: the page scrolled a moment ago, and its event is still on the way.
    thread.scrollHeight = 2100;
    thread.scrollTop = 1600;
    scrolled();
    // The panel opens: the lines are shorter, the text is longer. Only then the event, then the size.
    Object.assign(thread, { clientWidth: 460, scrollHeight: 2900 });
    scrolled();
    resized();
    assert.equal(thread.scrollTop, 2900, 'at the end');
    // Somebody who reads further up stays there.
    thread.scrollTop = 1000;
    scrolled();
    Object.assign(thread, { clientWidth: 900, scrollHeight: 2100 });
    scrolled();
    resized();
    assert.equal(thread.scrollTop, 1000);
  } finally {
    document.querySelector = querySelector;
    globalThis.ResizeObserver = before;
  }
});
