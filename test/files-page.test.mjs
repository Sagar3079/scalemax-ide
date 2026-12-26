import test from 'node:test';
import assert from 'node:assert/strict';

// The window's half of files: the toast with buttons, saving and downloading, previews in the
// Files tab, tabs that follow a renamed file. A small stand-in for the page, as in app-send.test.
function fakeElement(extra = {}) {
  const listeners = {};
  return {
    value: '', textContent: '', disabled: false, hidden: false, readOnly: false, dataset: {}, style: { setProperty() {} }, children: [],
    classList: { names: new Set(), toggle() {}, add(name) { this.names.add(name); }, remove(name) { this.names.delete(name); }, contains(name) { return this.names.has(name); } },
    selectionStart: 0, selectionEnd: 0, scrollTop: 0, scrollLeft: 0, parentElement: null, listeners,
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {}, blur() {}, matches() { return false; }, contains() { return false; },
    append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; }, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    querySelector() { return null; }, closest() { return null; }, getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; },
    click() { for (const listener of listeners.click || []) listener({ currentTarget: this, stopPropagation() {}, preventDefault() {} }); },
    ...extra,
  };
}
const nodes = { '#toast': fakeElement(), '#editor-input': fakeElement(), '#editor-tabs': fakeElement(), '#editor-status': fakeElement() };
globalThis.window = globalThis;
globalThis.document = {
  addEventListener() {},
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: () => [],
  createElement: () => fakeElement(),
  createElementNS: () => fakeElement({ appendChild: (child) => child }),
  createTextNode: () => fakeElement(),
  activeElement: null,
  body: fakeElement(),
};
nodes['#toast'].parentElement = document.body;

const { default: app } = await import('../src/app.js');
const { downloadFiles, fullPath, inTask, openOutside, saveTextFile, showSaved } = await import('../src/file-bridge.js');
const { moveTabs, openFileInTab, resetTabs, unsavedIn } = await import('../src/workspace-ui.js');
const { previewMode, previewReason, previewsOnly } = await import('../src/workspace-preview.js');
const { nameProblem, nameSelection, renamedPaths } = await import('../src/workspace-files.js');
const { patchText } = await import('../src/changes-ui.js');
const { diffLines } = (await import('node:module')).createRequire(import.meta.url)('../lib/line-diff.cjs');

const ROOT = '/Users/you/project';

// An app with only what these need; `files` is the bridge to main.
function pageApp(files = {}, workspace = {}) {
  window.scalemaxAPI = { files, workspace };
  const toasts = [];
  const page = {
    toasts, tasks: [{ id: 't1', folder: { path: ROOT } }, { id: 't2', folder: { path: '/elsewhere' } }], currentTaskId: 't1', settings: {},
    workspace: { root: ROOT, files: [], tree: {}, expanded: new Set() },
    showToast: (text, options) => toasts.push({ text, labels: (options?.actions || []).map((action) => action.label), actions: options?.actions || [] }),
  };
  return page;
}

test('a toast can carry buttons; one press runs it and the toast goes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toast = nodes['#toast'];
  const placeToast = app.placeToast;
  app.placeToast = () => {};
  t.after(() => { app.placeToast = placeToast; });
  let ran = 0;
  app.showToast('Saved report.docx', { actions: [{ label: 'Open', run: () => { ran += 1; } }, { label: 'Show in folder', run() {} }] });
  assert.equal(toast.children[0], 'Saved report.docx');
  assert.deepEqual(toast.children.slice(1).map((button) => button.textContent), ['Open', 'Show in folder']);
  assert.equal(toast.classList.contains('show'), true);
  t.mock.timers.tick(6500);
  assert.equal(toast.classList.contains('show'), true, 'it waits long enough to be used');
  toast.children[1].click();
  assert.equal(ran, 1);
  assert.equal(toast.classList.contains('show'), false);

  // Under the pointer it stays.
  toast.children = [];
  toast.matches = () => true;
  app.showToast('Again', { action: { label: 'Undo', run() {} } });
  t.mock.timers.tick(20_000);
  assert.equal(toast.classList.contains('show'), true);
  toast.matches = () => false;
  t.mock.timers.tick(2000);
  assert.equal(toast.classList.contains('show'), false);

  // Plain ones go by themselves, without the buttons of the one before.
  app.showToast('Short');
  assert.deepEqual(toast.children, ['Short']);
  t.mock.timers.tick(2700);
  assert.equal(toast.classList.contains('show'), false);
});

test('what is said about "this chat" ends when another one, or a page, is on screen; anything else stays', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toast = nodes['#toast'];
  const { placeToast, currentTaskId } = app;
  Object.assign(app, { placeToast() {}, currentTaskId: 'one' });
  t.after(() => { Object.assign(app, { placeToast, currentTaskId }); });
  const shows = () => toast.classList.contains('show');
  app.showToast('Choose a folder for this chat first');
  app.endChatToasts('one');
  assert.equal(shows(), true, 'still that chat');
  app.endChatToasts('two');
  assert.equal(shows(), false);
  app.showToast('Your changes to this message are gone.', { chat: 'one' });
  app.endChatToasts('');
  assert.equal(shows(), false, 'over a page, too');
  app.showToast('Chat deleted');
  app.endChatToasts('two');
  assert.equal(shows(), true);
  t.mock.timers.tick(9000);
});

test('saving says where it went, with Open and Show in folder', async () => {
  const asked = [];
  const page = pageApp({
    saveText: async (input) => { asked.push(input); return { ok: true, data: { saved: true, id: 'id-1', name: 'table.csv', path: '/Users/you/Downloads/table.csv' } }; },
    openSaved: async (input) => { asked.push(input); return { ok: true, data: { opened: false, reason: 'program', name: 'table.csv' } }; },
    revealSaved: async (input) => { asked.push(input); return { ok: true, data: { shown: true } }; },
  });
  assert.deepEqual(await saveTextFile(page, 'table.csv', 'a,b'), { saved: true, id: 'id-1', name: 'table.csv', path: '/Users/you/Downloads/table.csv' });
  assert.deepEqual(asked, [{ name: 'table.csv', text: 'a,b' }]);
  assert.equal(page.toasts[0].text, 'Saved table.csv to Downloads');
  assert.deepEqual(page.toasts[0].labels, ['Open', 'Show in folder']);
  page.toasts[0].actions[1].run();
  assert.deepEqual(asked.at(-1), { id: 'id-1' });
  page.toasts[0].actions[0].run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(page.toasts.at(-1).text, /can run on your computer/);
  showSaved(page, { name: 'x.txt', path: 'C:\\Users\\you\\Downloads\\x.txt', id: 'id-2' });
  assert.equal(page.toasts.at(-1).text, 'Saved x.txt to Downloads');
});

test('a save that was cancelled says nothing; one that failed says why', async () => {
  const page = pageApp({ saveText: async () => ({ ok: true, data: { saved: false } }) });
  assert.deepEqual(await saveTextFile(page, 'a.txt', 'x'), { saved: false });
  assert.equal(page.toasts.length, 0);
  window.scalemaxAPI.files.saveText = async () => ({ ok: false, error: { message: 'The disk is full.' } });
  assert.equal(await saveTextFile(page, 'a.txt', 'x'), null);
  window.scalemaxAPI.files.saveText = async () => { throw new Error('gone'); };
  assert.equal(await saveTextFile(page, 'a.txt', 'x'), null);
  delete window.scalemaxAPI.files.saveText;
  assert.equal(await saveTextFile(page, 'a.txt', 'x'), null);
  assert.deepEqual(page.toasts.map((toast) => toast.text), ['The disk is full.', 'gone', 'This works in the desktop app']);
});

test('downloads name the chat and the folder it works in', async () => {
  const asked = [];
  const page = pageApp({
    saveCopy: async (input) => { asked.push(input); return input.path === 'gone.pdf' ? { ok: false, error: { message: 'gone.pdf was moved or deleted.' } } : { ok: true, data: { saved: true, id: input.path, name: input.path, path: `/d/Downloads/${input.path}` } }; },
    open: async (input) => { asked.push(input); return { ok: true, data: { opened: true, name: 'a' } }; },
    revealSaved: async () => ({ ok: true, data: {} }),
  });
  const other = page.tasks.find((task) => task.id === 't2').folder.path;
  assert.deepEqual(inTask(page, 't1'), { taskId: 't1', folder: ROOT });
  assert.deepEqual(inTask(page, 't2'), { taskId: 't2', folder: other });
  assert.deepEqual(inTask({ ...page, currentTaskId: 't1' }, null), { taskId: 't1', folder: ROOT }, 'a file of the side panel: the chat on screen');
  assert.deepEqual(inTask({ tasks: [{ id: 't3' }], workspace: { root: '' } }, 't3'), { taskId: 't3' }, 'no folder: main refuses it');
  await downloadFiles(page, 't2', ['a.pdf']);
  assert.deepEqual(asked, [{ taskId: 't2', folder: other, path: 'a.pdf' }]);
  assert.equal(page.toasts.at(-1).text, 'Saved a.pdf to Downloads');
  await downloadFiles(page, 't1', ['a.pdf', 'b.pdf']);
  assert.equal(page.toasts.at(-1).text, 'Saved 2 files to Downloads');
  assert.deepEqual(page.toasts.at(-1).labels, ['Show in folder'], 'several files: only their folder');
  page.toasts.length = 0;
  await downloadFiles(page, 't1', ['a.pdf', 'gone.pdf']);
  assert.deepEqual(page.toasts.map((toast) => toast.text), ['gone.pdf was moved or deleted.', 'Saved 1 of 2 files to Downloads']);
  assert.equal(await openOutside(page, 't1', 'a.pdf'), true);
  assert.equal(fullPath(ROOT, 'a/b.txt'), `${ROOT}/a/b.txt`);
  assert.equal(fullPath('C:\\work', 'a/b.txt'), 'C:\\work\\a\\b.txt');
});

test('what the Files tab shows as itself, and what it tries as text first', () => {
  for (const path of ['a.png', 'a.docx', 'a.PDF', 'a.mp4', 'a.zip', 'a.xlsx', 'a.exe']) assert.equal(previewsOnly(path), true, path);
  for (const path of ['a.js', 'a.csv', 'a.svg', 'a.md', 'a.html', 'run.bat', 'LICENSE']) assert.equal(previewsOnly(path), false, path);
  assert.equal(previewReason('BINARY_FILE'), 'binary');
  assert.equal(previewReason('INVALID_UTF8'), 'binary');
  assert.equal(previewReason('FILE_TOO_LARGE'), 'large');
  assert.equal(previewReason('ENOENT'), '');
  assert.deepEqual(['a.md', 'a.csv', 'a.svg', 'a.js'].map(previewMode), ['markdown', 'table', 'drawing', '']);
});

test('a picture, a binary and a huge file open as previews, never as an error', async () => {
  const reads = [];
  const page = pageApp({}, {
    read: async (path) => {
      reads.push(path);
      if (path === 'odd.dat') return { ok: false, error: { code: 'BINARY_FILE', message: 'x' } };
      if (path === 'huge.json') return { ok: false, error: { code: 'FILE_TOO_LARGE', message: 'x' } };
      if (path === 'gone.txt') return { ok: false, error: { code: 'ENOENT', message: 'ENOENT: no such file' } };
      return { ok: true, data: { path, content: 'hello', revision: 'r' } };
    },
  });
  resetTabs(page);
  for (const path of ['photo.png', 'odd.dat', 'huge.json']) assert.equal(await openFileInTab(page, path), true, path);
  assert.deepEqual(reads, ['odd.dat', 'huge.json'], 'a picture is not read as text');
  assert.deepEqual(page.toasts, []);
  assert.equal(await openFileInTab(page, 'gone.txt'), false);
  assert.equal(page.toasts[0].text, 'gone.txt was moved or deleted.');
  assert.deepEqual(page.workspace.tabs.map((tab) => tab.path), ['photo.png', 'odd.dat', 'huge.json']);
  assert.deepEqual(page.workspace.tabs.map((tab) => tab.dirty), [false, false, false]);
  resetTabs(page);
});

test('tabs follow a renamed file or folder, and close with a deleted one', async () => {
  const page = pageApp({}, { read: async (path) => ({ ok: true, data: { path, content: 'one\ntwo\nthree', revision: 'r' } }) });
  resetTabs(page);
  for (const path of ['src/a.js', 'src/b.js', 'notes.md']) await openFileInTab(page, path);
  await openFileInTab(page, 'src/b.js', { line: 2, column: 2 });
  assert.equal(nodes['#editor-input'].selectionStart, 5, 'line 2, column 2');
  moveTabs(page, 'src', 'lib');
  assert.deepEqual(page.workspace.tabs.map((tab) => tab.path), ['lib/a.js', 'lib/b.js', 'notes.md']);
  assert.equal(page.workspace.openPath, 'lib/b.js');
  moveTabs(page, 'lib/b.js', 'lib/b.png');
  assert.equal(page.workspace.openPath, 'lib/b.png');
  moveTabs(page, 'lib', null);
  assert.deepEqual(page.workspace.tabs.map((tab) => tab.path), ['notes.md']);
  assert.equal(page.workspace.openPath, 'notes.md');
  assert.deepEqual(unsavedIn('notes.md'), []);
  moveTabs(page, 'no-such', null);
  assert.equal(page.workspace.openPath, 'notes.md');
  resetTabs(page);
});

test('names that work everywhere', () => {
  for (const name of ['notes.md', 'My file (2).txt', '.gitignore', 'ünï.txt', 'console.log']) assert.equal(nameProblem(name), '', name);
  for (const name of ['a/b', 'a\\b', 'a:b', 'what?', 'CON', 'nul.txt', 'com1', 'dot.', '..', 'tab\tname']) assert.notEqual(nameProblem(name), '', name);
  assert.equal(nameSelection('report.docx'), 6);
  assert.equal(nameSelection('.env'), 4);
  assert.equal(nameSelection('Makefile'), 8);
  assert.deepEqual([...renamedPaths(new Set(['src', 'src/a', 'srcs', 'x']), 'src', 'lib')], ['lib', 'lib/a', 'srcs', 'x']);
});

test('a change saved as a patch', () => {
  const data = { kind: 'modified', ...diffLines('a\nb\nc\n', 'a\nB\nc\n') };
  assert.equal(patchText('x/y.txt', data), '--- a/x/y.txt\n+++ b/x/y.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
  assert.equal(patchText('n.txt', { kind: 'created', ...diffLines('', 'one\n') }), '--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+one\n');
  assert.equal(patchText('x', { ...data, truncated: true }), '', 'half a patch is worse than none');
  assert.equal(patchText('x', { kind: 'modified', hunks: [], binary: true }), '');
  assert.equal(patchText('x', null), '');
});
