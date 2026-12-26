import test from 'node:test';
import assert from 'node:assert/strict';

// Whose folder stands beside the chat on screen, in the window (src/app.js, src/chat-folder.mjs,
// src/workspace-ui.js): its own or none, never another chat's; and what stays with a folder or a
// chat while another one is on screen. Main checks the same again (test/chat-folders.test.cjs).
function fakeElement(extra = {}) {
  const listeners = {};
  const classes = new Set();
  const node = {
    value: '', disabled: false, hidden: false, readOnly: false, dataset: {}, style: { setProperty() {} }, textContent: '', children: [],
    classList: { toggle(name, on) { if (on ?? !classes.has(name)) classes.add(name); else classes.delete(name); }, add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, parentElement: null, listeners,
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, focus() {}, append(...nodes) { node.children.push(...nodes); },
    replaceChildren(...nodes) { node.children = nodes; }, setSelectionRange() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    contains: () => false, closest: () => null,
    ...extra,
  };
  return node;
}
const nodes = Object.fromEntries(['#chat-input', '#editor-input', '#editor-tabs', '#side-files', '#file-tree', '#workspace-filter', '#workspace-empty', '#workspace-empty-text', '#workspace-open-empty', '#send-btn']
  .map((id) => [id, fakeElement()]));
nodes['#view-chat'] = fakeElement();
nodes['#view-chat'].classList.add('active');
globalThis.window = globalThis;
window.requestAnimationFrame = () => 0;
globalThis.document = {
  addEventListener() {}, dispatchEvent() {},
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: () => [],
  createElement: () => fakeElement(),
  createElementNS: () => fakeElement(),
  createTextNode: (text) => fakeElement({ textContent: text }),
  activeElement: null,
};
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem() {} }, configurable: true });

const { default: app } = await import('../src/app.js');
const files = await import('../src/workspace-ui.js');
const { folderState, folderWords } = await import('../src/chat-folder.mjs');
files.bindWorkspaceUi(app);

const input = nodes['#chat-input'];
const editor = nodes['#editor-input'];
const [A, B, GONE] = ['/work/shop-a', '/work/shop-b', '/work/old-project'];
const folder = (path) => ({ name: path.split('/').pop(), path });
const said = { role: 'user', text: 'hi', time: 1 };

/** The disk as main sees it, and every request with the place it named. */
function setup(tasks) {
  const disk = { [A]: { 'products.js': 'all' }, [B]: { 'bread.txt': 'rye' } };
  const asked = [];
  const listing = (root) => Object.keys(disk[root]).map((path) => ({ path, name: path, type: 'file' }));
  const there = (place) => {
    if (!disk[place?.folder]) throw Object.assign(new Error('not there'), { code: 'FOLDER_MISSING' });
    return disk[place.folder];
  };
  const answer = (name, run) => async (...args) => {
    asked.push([name, ...args]);
    try { return { ok: true, data: run(...args) }; } catch (error) { return { ok: false, error: { code: error.code, message: error.message } }; }
  };
  const sent = [];
  const toasts = [];
  window.scalemaxAPI = {
    workspace: {
      select: answer('select', (root) => { if (!disk[root]) throw Object.assign(new Error(`ENOENT: ${root}`), { code: 'ENOENT' }); return { root, files: listing(root), total: listing(root).length, recent: [] }; }),
      current: async () => ({ ok: true, data: { root: '', files: [], recent: [] } }),
      list: answer('list', (_path, place) => { there(place); return { root: place.folder, files: listing(place.folder), total: listing(place.folder).length }; }),
      read: answer('read', (path, place) => { const content = there(place)[path]; if (content === undefined) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return { path, content, revision: `r-${content}` }; }),
      write: answer('write', ({ path, content, folder: root }) => { there({ folder: root })[path] = content; return { path, revision: `r-${content}` }; }),
      find: answer('find', (words, place) => { const entries = listing(place.folder).filter((entry) => entry.name.includes(words)); return { entries, total: entries.length, complete: true }; }),
      there: answer('there', (place) => { there(place); return true; }),
      gitStatus: answer('gitStatus', (place) => { there(place); return { isRepo: false, branch: null, files: [] }; }),
    },
    provider: { send: async (payload) => { sent.push(payload); return { ok: true, data: { text: 'done' } }; } },
    store: { set: async () => true },
  };
  Object.assign(app, {
    tasks, currentTaskId: '', replies: new Map(), compactingTasks: new Set(), sendingTasks: new Map(), provider: { configured: true, model: 'm' }, providerCatalog: [],
    demoBusy: false, leaving: false, saveVersions: {}, savedNow: {}, saveQueue: Promise.resolve(), missingFolders: new Set(), switchingTo: '', startFolderSettled: true,
    folderSequence: 0, folderQueue: Promise.resolve(), frontAt: new Map(), tabs: { open: [], active: '', closed: [] }, settings: { ...app.settings, composerMode: 'chat', autoCompact: false },
  });
  for (const name of ['renderChat', 'renderTasks', 'renderReplyState', 'switchView']) app[name] = () => {};
  app.showToast = (message, options = {}) => toasts.push([message, ...(options.action ? [options.action.label] : [])]);
  input.value = '';
  return { disk, asked, sent, toasts };
}
const chat = (id, path, messages = [said]) => ({ id, title: id, messages: [...messages], createdAt: 1, updatedAt: 1, ...(path ? { folder: folder(path) } : {}) });
const settle = async () => { for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
async function show(id) {
  app.selectTask(id);
  const at = app.workspace.root;
  await settle();
  return at;
}
function type(text) {
  editor.value = text;
  for (const listener of editor.listeners.input) listener();
}
const shownFiles = () => nodes['#file-tree'].children.filter((node) => node.dataset.filePath).map((node) => node.dataset.filePath);

test('beside a chat stands its own folder, and nothing of the one before while it opens', async () => {
  const { asked } = setup([chat('a', A), chat('b', B)]);
  await show('a');
  assert.deepEqual([app.workspace.root, shownFiles()], [A, ['products.js']]);
  assert.equal(await show('b'), '', 'the folder of the chat before is gone at once');
  assert.deepEqual([app.workspace.root, shownFiles()], [B, ['bread.txt']]);
  for (const [name, ...args] of asked) {
    if (name === 'select') continue;
    const place = args.at(-1);
    assert.deepEqual(place, { folder: place.chat === 'a' ? A : B, chat: place.chat }, name);
  }
});

test('a chat whose folder is gone shows and offers nothing of another one: one line, and the way out', async () => {
  const { asked, toasts } = setup([chat('a', A), chat('gone', GONE)]);
  await show('a');
  asked.length = 0;
  await show('gone');
  assert.deepEqual([app.workspace.root, app.workspace.files, shownFiles()], ['', [], []]);
  assert.equal(folderState(app), 'missing');
  assert.deepEqual([nodes['#workspace-empty-text'].textContent, nodes['#workspace-open-empty'].textContent], ['The folder of this chat is no longer available.', 'New chat in another folder…']);
  assert.deepEqual(asked.map(([name]) => name), ['select'], 'nothing else was asked');
  assert.deepEqual(toasts, [], 'the message box says it, as long as it is true');
  // It cannot be written in there, and the press on Send says so.
  input.value = 'Go on';
  assert.equal(await app.handleSend(), false);
  assert.deepEqual(toasts, [['"old-project" is no longer available, so nothing was sent.', 'New chat in another folder…']]);
  assert.equal(input.value, 'Go on');
});

test('a chat without a folder never takes one: it goes on without, and gets the one that is chosen', async () => {
  const { sent, asked } = setup([chat('a', A), chat('ping', '')]);
  await show('a');
  await show('ping');
  assert.deepEqual([app.workspace.root, folderState(app), folderWords(app).text], ['', 'none', 'This chat has no folder yet.']);
  assert.equal(app.taskFolderShown(), null, 'nor does its header name one');
  input.value = 'hello again';
  assert.equal(await app.handleSend(), true);
  assert.equal(sent[0].folder, null);
  assert.equal(app.currentTask().folder, undefined);
  assert.equal(asked.some(([, place]) => place === B), false);
  // Chosen by the user: this chat works there from now on.
  await app.openWorkspaceAt(B);
  assert.equal(app.currentTaskId, 'ping');
  assert.deepEqual([app.currentTask().folder, app.workspace.root], [folder(B), B]);
  input.value = 'and now?';
  assert.equal(await app.handleSend(), true);
  assert.equal(sent[1].folder, B);
});

test('a folder added on Home is not given to the chat behind it', async () => {
  setup([chat('ping', '')]);
  window.scalemaxAPI.dialog = { openFolder: async () => ({ ok: true, data: { path: B } }) };
  await show('ping');
  await app.openWorkspace({ here: false });
  await settle();
  assert.notEqual(app.currentTaskId, 'ping');
  assert.deepEqual([app.currentTask().messages.length, app.currentTask().folder, app.workspace.root], [0, folder(B), B]);
  assert.equal(app.tasks.find((task) => task.id === 'ping').folder, undefined);
  // From a chat that is fixed to its folder, the picked one opens in a new chat, too.
  setup([chat('a', A)]);
  window.scalemaxAPI.dialog = { openFolder: async () => ({ ok: true, data: { path: B } }) };
  await show('a');
  await app.openWorkspace();
  assert.deepEqual([app.currentTask().messages.length, app.currentTask().folder, app.workspace.root], [0, folder(B), B]);
  assert.deepEqual(app.tasks.find((task) => task.id === 'a').folder, folder(A));
});

test('a new chat without a folder says what to do when Send is pressed', async () => {
  const { toasts, sent } = setup([chat('new', '', [])]);
  await show('new');
  input.value = 'Build me a page';
  app.updateSendEnabled();
  assert.equal(nodes['#send-btn'].disabled, false, 'a press is answered, never swallowed');
  assert.equal(await app.handleSend(), false);
  assert.deepEqual([toasts, sent, input.value], [[['Choose a folder first.']], [], 'Build me a page']);
});

test('one unsaved file blocks no other chat; it stays with its folder and is saved into it', async () => {
  const { disk, toasts } = setup([chat('a', A), chat('b', B)]);
  await show('a');
  await files.openFileInTab(app, 'products.js');
  type('all, changed');
  assert.deepEqual(files.unsavedFiles(), [{ root: A, path: 'products.js' }]);
  assert.deepEqual(nodes['#file-tree'].children[0].children.map((node) => node.textContent).slice(-1), ['not saved']);
  await show('b');
  assert.deepEqual([app.workspace.root, app.workspace.tabs, editor.value, toasts], [B, [], '', []]);
  // A file of the same name there is another file.
  disk[B]['products.js'] = 'of shop b';
  await files.openFileInTab(app, 'products.js');
  assert.equal(editor.value, 'of shop b');
  assert.equal(app.holdsUnload(), true, 'leaving the app asks about it');
  assert.deepEqual(app.leaveState().unsaved, ['products.js in shop-a']);
  await show('a');
  assert.equal(editor.value, 'all, changed', 'there again');
  await show('b');
  assert.equal(await app.leaveState().save(), true);
  assert.deepEqual([disk[A]['products.js'], disk[B]['products.js']], ['all, changed', 'of shop b']);
  assert.equal(app.holdsUnload(), false);
  await show('a');
  files.resetTabs(app);
  await show('b');
  files.resetTabs(app);
});

test('the folder goes away under an unsaved file: the words stay, nothing else is listed', async () => {
  setup([chat('a', A), chat('b', B)]);
  await show('a');
  await files.openFileInTab(app, 'products.js');
  type('all, changed');
  app.folderGone(A);
  assert.deepEqual([app.workspace.root, app.workspace.files, shownFiles()], [A, [], []]);
  assert.equal(folderState(app), 'missing');
  assert.equal(editor.value, 'all, changed');
  app.missingFolders.clear();
  files.resetTabs(app);
});

test('a folder that went away while its chat is on screen: the message stays in the box, nothing is sent', async () => {
  const { disk, sent, toasts } = setup([chat('a', A), chat('b', B), chat('new', A, [])]);
  // A new chat is not bound to it: it asks for another one, and the words wait.
  await show('new');
  delete disk[A];
  input.value = 'What is in here?';
  assert.equal(await app.handleSend(), false);
  assert.deepEqual([input.value, app.currentTask().messages.length, app.currentTask().folder, app.workspace.root], ['What is in here?', 0, undefined, '']);
  assert.deepEqual(toasts, [['"shop-a" is no longer available, so nothing was sent.', 'Choose a folder…']], 'said once');
  input.value = '';
  // One with messages says it for as long as it is so.
  app.missingFolders.clear();
  disk[A] = {};
  await show('a');
  delete disk[A];
  input.value = 'Go on';
  assert.equal(await app.handleSend(), false);
  assert.deepEqual([input.value, app.currentTask().messages.length, folderState(app)], ['Go on', 1, 'missing']);
  assert.deepEqual(toasts.at(-1), ['"shop-a" is no longer available, so nothing was sent.', 'New chat in another folder…']);
  // It is there again: the same press sends.
  disk[A] = { 'products.js': 'all' };
  assert.equal(await app.handleSend(), true);
  assert.deepEqual([sent.length, folderState(app), shownFiles()], [1, 'open', ['products.js']]);
  // From behind another chat (a waiting message goes): said, with the chat's name.
  const behind = app.currentTask();
  await show('b');
  delete disk[A];
  assert.equal(await app.replyFolder(behind), '');
  assert.deepEqual(toasts.at(-1), ['"shop-a" is no longer available, so nothing was sent in “a”.']);
  assert.equal(folderState(app), 'open', 'the chat on screen has its own');
  app.missingFolders.clear();
});

test('the folder is looked at when the window comes to the front, in both directions', async () => {
  const { disk, asked, toasts } = setup([chat('a', A), chat('new', B, [])]);
  await show('a');
  const files = disk[A];
  delete disk[A];
  await app.lookAtFolder();
  assert.deepEqual([folderState(app), app.workspace.root, toasts], ['missing', '', []]);
  asked.length = 0;
  await app.lookAtFolder();
  assert.deepEqual(asked.map(([name]) => name), ['there'], 'as before: nothing is drawn or asked again');
  disk[A] = files;
  await app.lookAtFolder();
  assert.deepEqual([folderState(app), app.workspace.root, shownFiles()], ['open', A, ['products.js']]);
  // An empty chat gives a folder that is gone back at once, and says so.
  await show('new');
  delete disk[B];
  await app.lookAtFolder();
  await settle();
  assert.deepEqual([app.currentTask().folder, folderState(app), toasts], [undefined, 'none', [['The folder "shop-b" is no longer available.']]]);
  // What cannot be asked is not called gone.
  await show('a');
  window.scalemaxAPI.workspace.there = async () => { throw new Error('no answer'); };
  await app.lookAtFolder();
  assert.equal(folderState(app), 'open');
  app.missingFolders.clear();
});

test('the words of the search stay with their chat, and the search is main\'s, over every name', async () => {
  const { asked } = setup([chat('a', A), chat('b', B)]);
  await show('a');
  const filter = nodes['#workspace-filter'];
  filter.value = 'prod';
  for (const listener of filter.listeners.input) listener();
  await files.searchFiles(app);
  assert.deepEqual(asked.at(-1), ['find', 'prod', { folder: A, chat: 'a', names: true }]);
  assert.deepEqual(shownFiles(), ['products.js']);
  await show('b');
  assert.deepEqual([filter.value, shownFiles()], ['', ['bread.txt']]);
  await show('a');
  assert.deepEqual([filter.value, shownFiles()], ['prod', ['products.js']]);
  filter.value = '';
  for (const listener of filter.listeners.input) listener();
});

test('+ leaves a draft in its own chat and folder, and uses an empty chat again', async () => {
  setup([chat('a', A), chat('b', B)]);
  await show('b');
  const draft = app.newChat();
  await settle();
  assert.equal(app.newChat(), draft, 'nothing is written in it yet');
  input.value = 'List the rye breads and their prices';
  await show('a');
  assert.equal(input.value, '');
  const next = app.newChat();
  await settle();
  assert.notEqual(next, draft);
  assert.deepEqual([draft.folder, next.folder], [folder(B), folder(A)]);
  assert.ok(app.tasks.includes(draft));
  await show(draft.id);
  assert.equal(input.value, 'List the rye breads and their prices');
  input.value = '';
});

test('a new chat whose folder is gone asks for another one instead of taking the open one', async () => {
  const { toasts } = setup([chat('a', A), chat('new', GONE, [])]);
  await show('a');
  await show('new');
  assert.equal(app.currentTask().folder, undefined);
  assert.equal(app.workspace.root, '');
  assert.deepEqual(toasts, [['The folder "old-project" is no longer available.']]);
});

test('at the start only a new chat takes the folder of the last run', async () => {
  for (const [task, expected] of [[chat('new', '', []), A], [chat('ping', ''), ''], [chat('b', B), B]]) {
    setup([task]);
    Object.assign(app, { currentTaskId: task.id, startFolderSettled: false });
    app.applyWorkspace({ root: A, files: [] });
    await app.settleStartFolder();
    assert.equal(app.workspace.root, expected, task.id);
    assert.equal(task.folder?.path || '', expected);
    app.applyWorkspace({ root: '', files: [] });
  }
});
