// The strip moved by mouse and from its menu, the side panel in a narrow window, and its Changes,
// on a stand-in page. The changed files and their records are real ones (lib/checkpoints.cjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { FakeElement, installDom } from './picture-dom.mjs';

const require = createRequire(import.meta.url);
const { createCheckpoints } = require('../lib/checkpoints.cjs');
const { createWorkspace } = require('../lib/workspace.cjs');

// What this page needs beyond the pictures' one: neighbours, and places in a row.
Object.defineProperties(FakeElement.prototype, {
  previousElementSibling: { get() { const all = this.parentElement?.children || []; return all[all.indexOf(this) - 1] || null; } },
  nextElementSibling: { get() { const all = this.parentElement?.children || []; return all[all.indexOf(this) + 1] || null; } },
  childElementCount: { get() { return this.children.length; } },
  offsetWidth: { get() { return this.rect?.width ?? 100; } },
  offsetLeft: { get() { let left = 0; for (let node = this.previousElementSibling; node; node = node.previousElementSibling) left += node.offsetWidth + 2; return left; } },
});
Object.assign(FakeElement.prototype, {
  before(...nodes) { for (const node of nodes) node.remove(); this.parentElement.put(this.parentElement.childNodes.indexOf(this), nodes); },
  after(...nodes) { for (const node of nodes) node.remove(); this.parentElement.put(this.parentElement.childNodes.indexOf(this) + 1, nodes); },
  scrollIntoView() {}, select() {}, showPopover() {}, hidePopover() {}, setSelectionRange() {},
});

const body = installDom();
const onDocument = {};
document.addEventListener = (type, listener) => { (onDocument[type] ||= []).push(listener); };
document.removeEventListener = (type, listener) => { onDocument[type] = (onDocument[type] || []).filter((each) => each !== listener); };
document.dispatchEvent = (event) => { for (const listener of [...(onDocument[event.type] || [])]) listener(event); return true; };
globalThis.CustomEvent ||= class { constructor(type, { detail } = {}) { Object.assign(this, { type, detail }); } };
globalThis.HTMLElement = FakeElement;
const stored = new Map();
globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)), removeItem: (key) => stored.delete(key) };
let resized = () => {};
let stripResized = () => {};
globalThis.ResizeObserver = class { constructor(run) { this.run = run; } observe(node) { if (node.id === 'app-shell') resized = this.run; if (node.id === 'tabs') stripResized = this.run; } };
const key = (name, fields = {}, target = document.activeElement) => {
  const event = { key: name, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...fields };
  for (const listener of [...(onDocument.keydown || [])]) listener(event);
  return event;
};

function make(tag, id, parent = body, classes = '') {
  const node = new FakeElement(tag);
  node.id = id;
  node.className = classes;
  parent.append(node);
  return node;
}
const shell = make('div', 'app-shell');
shell.clientWidth = 1280;
const strip = make('div', 'tabs', shell);
Object.assign(strip, { scrollLeft: 0, scrollWidth: 0 });
make('button', 'new-task-btn', shell);
const main = make('main', 'main-content', shell);
main.clientWidth = 1280;
const card = make('div', 'page-card', main);
card.dataset.view = 'chat';
make('section', 'view-chat', card, 'view active');
make('button', 'side-btn', card);
make('div', 'side-splitter', main);
const panel = make('aside', 'side-panel', main);
make('button', 'side-back', panel);
const sideTabs = make('div', '', panel, 'side-tabs side-tablist');
for (const name of ['files', 'changes', 'terminal', 'usage']) {
  make('button', `side-tab-${name}`, sideTabs).dataset.side = name;
  make('section', name === 'usage' ? 'usage-tab' : `side-${name}`, panel, 'side-view').dataset.sideView = name;
}
const changesView = body.querySelector('#side-changes');
const list = make('div', 'changes-list', changesView);
const foot = make('footer', 'changes-foot', changesView);
for (const [tag, id] of [['span', 'changes-count'], ['button', 'changes-more'], ['button', 'changes-undo-all']]) make(tag, id, foot);
const hiddenGit = make('div', '', changesView);
for (const id of ['workspace-branch', 'git-refresh', 'git-commit', 'git-pull', 'git-switch', 'git-stash-restore']) make(id === 'workspace-branch' ? 'span' : 'button', id, hiddenGit);
const confirm = make('dialog', 'confirm-dialog');
for (const [tag, id] of [['h2', 'confirm-title'], ['p', 'confirm-context'], ['p', 'confirm-message'], ['ul', 'confirm-details'], ['p', 'confirm-note'], ['button', 'confirm-cancel'], ['button', 'confirm-other'], ['button', 'confirm-accept']]) make(tag, id, confirm);

const { bindTabs, renderTabClose, renderTabs, shiftTab, tabMenu } = await import('../src/tabs-ui.js');
const { draftOf, hasDraft } = await import('../src/drafts.js');
const { bindSidePanel, closeSide, openSide, sideCovers, sideTab } = await import('../src/side-panel-ui.js');
const { drawChanges, showGitFiles } = await import('../src/changes-panel-ui.js');
const { closeTab, makeTabs, reopenTab } = await import('../src/tabs.mjs');
const { openTaskMenu, renameTask } = await import('../src/task-menu-ui.js');
const { bindWorkspaceUi, openFileInTab, renderCrumb } = await import('../src/workspace-ui.js');
const { bindWindowUi } = await import('../src/window-ui.js');

const app = {
  tasks: [], currentTaskId: '', replies: new Map(), unreadTasks: new Set(), tabs: makeTabs(), workspace: { root: '', tabs: [] }, toasts: [], opened: [],
  currentTask() { return this.tasks.find((task) => task.id === this.currentTaskId) || null; },
  isOpenable(id) { return this.tasks.some((task) => task.id === id); },
  setTabs(tabs) {
    if (tabs === this.tabs) return;
    this.tabs = tabs;
    document.dispatchEvent(new CustomEvent('scalemax:tabs', { detail: { open: tabs.open, active: tabs.active } }));
  },
  openTask(id) { this.selectTask(id); },
  selectTask(id, { show = true } = {}) { if (show) this.opened.push(id); this.currentTaskId = id; this.setTabs(makeTabs({ ...this.tabs, active: id })); renderTabs(this); },
  closeTab(id) { this.setTabs(closeTab(this.tabs, id)); renderTabs(this); },
  reopenTab() { this.setTabs(reopenTab(this.tabs)); renderTabs(this); },
  renderTasks() { renderTabs(this); drawChanges(this); }, renderChat() {}, renderChatCrumb() {}, persist: async () => {},
  showToast(message) { this.toasts.push(message); }, refreshGit: async () => {}, refreshWorkspace: async () => {},
  openSide(tab) { openSide(this, tab); }, openFile: async (file) => { app.opened.push(file); return true; },
};
bindTabs(app);
bindSidePanel(app);

const chat = (id, title = id, extra = {}) => ({ id, title, messages: [{ role: 'user', text: title }], updatedAt: 1, ...extra });
const drawn = () => strip.children.map((tab) => tab.dataset.taskId).join('');
function open(ids, active = ids[0]) {
  Object.assign(app, { tasks: [...ids].map((id) => chat(id)), currentTaskId: active, tabs: makeTabs({ open: [...ids], active }), toasts: [], opened: [] });
  renderTabs(app);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
// The records and the folder are on the real disk: wait until `ready()` holds (a busy computer takes its time).
async function until(ready) {
  const end = Date.now() + 8000;
  while (!ready() && Date.now() < end) await settle();
}

test('a tab moves with the mouse: its neighbours make room, and the new order is kept when it is let go', () => {
  open('abcd');
  const [a] = strip.children;
  const hold = (x) => strip.fire('pointermove', { clientX: x });
  a.querySelector('.tab-title').fire('pointerdown', { clientX: 50 });
  hold(52);
  assert.equal(strip.classes.has('is-moving'), false, 'a press that shakes is a click');
  hold(130);
  assert.ok(strip.classes.has('is-moving') && a.classes.has('is-held'));
  assert.equal(drawn(), 'bacd');
  assert.deepEqual(app.tabs.open, ['a', 'b', 'c', 'd'], 'nothing is kept while it is held');
  assert.equal(strip.children[1], a, 'the element in the hand stays the same');
  renderTabs(app);
  assert.equal(drawn(), 'bacd', 'a reply that draws the strip does not take it away');
  hold(5000);
  assert.equal(drawn(), 'bcda');
  assert.equal(a.style.getPropertyValue('transform'), 'translateX(0px)', 'and it does not leave the strip');
  strip.fire('pointerup');
  assert.deepEqual(app.tabs.open, ['b', 'c', 'd', 'a']);
  assert.deepEqual([strip.classes.has('is-moving'), a.classes.has('is-held'), a.style.getPropertyValue('transform')], [false, false, '']);
});

test('Escape puts a held tab back, and so does a chat that goes away meanwhile', () => {
  open('abc');
  const take = () => { strip.children[0].querySelector('.tab-title').fire('pointerdown', { clientX: 50 }); strip.fire('pointermove', { clientX: 250 }); };
  take();
  assert.equal(drawn(), 'bca');
  assert.equal(key('Escape').defaultPrevented, true);
  assert.deepEqual([drawn(), app.tabs.open.join('')], ['abc', 'abc']);
  take();
  app.setTabs(closeTab(app.tabs, 'b'));
  renderTabs(app);
  assert.equal(drawn(), 'ac');
  strip.fire('pointerup');
  assert.equal(app.tabs.open.join(''), 'ac');
  // The other buttons, and the ×, hold nothing.
  open('abc');
  strip.children[0].querySelector('.tab-title').fire('pointerdown', { clientX: 50, button: 2 });
  strip.children[0].querySelector('.tab-close').fire('pointerdown', { clientX: 50 });
  strip.fire('pointermove', { clientX: 250 });
  assert.equal(drawn(), 'abc');
});

test('Ctrl+Shift+Page Up and Page Down move the tab in front, to the ends and no further', () => {
  open('abc', 'b');
  const press = (name) => key(name, { ctrlKey: true, shiftKey: true });
  press('PageDown');
  assert.equal(drawn(), 'acb');
  press('PageDown');
  assert.equal(drawn(), 'acb');
  press('PageUp');
  press('PageUp');
  assert.equal(drawn(), 'bac');
  assert.equal(app.tabs.active, 'b');
  shiftTab(app, 'gone', 1);
  assert.equal(key('PageUp', { ctrlKey: true }).defaultPrevented, false, 'without Shift it is not ours');
});

test('a tab\'s menu: what it says when, and closing many leaves every chat', () => {
  open('abcd', 'd');
  const items = (id) => tabMenu(app, id).filter(Boolean);
  const run = (id, label) => items(id).find((item) => item.label === label).run();
  const off = (id) => items(id).filter((item) => item.disabled).map((item) => item.label);
  assert.deepEqual(items('a').map((item) => item.label), ['Rename…', 'Save as file…', 'Move left', 'Move right', 'Close tab', 'Close other tabs', 'Close tabs to the right', 'Open closed tab again', 'Archive', 'Delete…']);
  assert.deepEqual(off('a'), ['Move left', 'Open closed tab again']);
  assert.deepEqual(off('d'), ['Move right', 'Close tabs to the right', 'Open closed tab again']);
  app.replies.set('c', { taskId: 'c' });
  run('b', 'Close tabs to the right');
  assert.deepEqual([drawn(), app.tabs.active, app.opened], ['ab', 'b', ['b']], 'the one in front went, so this one comes up');
  assert.deepEqual([app.tasks.length, app.replies.has('c')], [4, true], 'the chats are there and a reply goes on');
  run('a', 'Open closed tab again');
  assert.equal(drawn(), 'abd');
  run('a', 'Close other tabs');
  assert.equal(drawn(), 'a');
  app.replies.clear();
  // Tidied up on Home, Home stays.
  open('abcd', 'd');
  const chat = body.querySelector('#view-chat');
  chat.classes.delete('active');
  run('b', 'Close other tabs');
  assert.deepEqual([drawn(), app.tabs.active, app.opened], ['b', 'b', []]);
  chat.classes.add('active');
  // An empty chat has nothing to name, keep or put away.
  app.tasks = [{ id: 'n', title: 'New chat', messages: [] }];
  app.tabs = makeTabs({ open: ['n'], active: 'n' });
  assert.deepEqual(items('n').map((item) => item.label), ['Move left', 'Move right', 'Close tab', 'Close other tabs', 'Close tabs to the right', 'Open closed tab again']);
  assert.ok(items('n').every((item) => item.disabled));
});

test('a tab goes by the words that wait in it, as Home does; the only one has a × when that does something', () => {
  const draft = (id) => ({ id, title: 'New chat', messages: [] });
  const names = () => strip.children.map((tab) => tab.querySelector('.tab-title').textContent);
  Object.assign(app, { tasks: [draft('one'), draft('two'), draft('three')], currentTaskId: 'three', tabs: makeTabs({ open: ['one', 'two', 'three'], active: 'three' }), holdsUnsent: hasDraft });
  draftOf('one').text = 'First thought\nand more';
  draftOf('two').text = 'Second thought';
  const box = make('textarea', 'chat-input', body.querySelector('#view-chat'));
  box.focus();
  renderTabs(app);
  assert.deepEqual(names(), ['First thought', 'Second thought', 'New chat']);
  // While one writes the name holds still; it is there when the chat leaves the front.
  draftOf('three').text = 'Third thought';
  renderTabs(app);
  assert.equal(names()[2], 'New chat');
  app.openTask('one');
  assert.deepEqual(names(), ['First thought', 'Second thought', 'Third thought']);
  assert.equal(strip.children[1].children[0].getAttribute('aria-label'), 'Second thought');
  box.remove();
  // The only tab.
  Object.assign(app, { tasks: [draft('one')], currentTaskId: 'one', tabs: makeTabs({ open: ['one'], active: 'one' }) });
  renderTabs(app);
  const close = strip.children[0].children[1];
  const item = () => tabMenu(app, 'one').find((entry) => entry?.label === 'Close tab');
  assert.deepEqual([close.hidden, item().disabled], [false, false], 'its words would go to Home');
  draftOf('one').text = '';
  renderTabClose(app);
  assert.deepEqual([close.hidden, item().disabled], [true, true], 'nothing would happen');
  draftOf('one').text = 'again';
  renderTabClose(app);
  assert.equal(close.hidden, false);
  app.tasks = [chat('one')];
  draftOf('one').text = '';
  renderTabs(app);
  assert.equal(close.hidden, false, 'a chat with messages can be closed');
  for (const id of ['one', 'two', 'three']) draftOf(id).text = '';
  delete app.holdsUnsent;
});

test('a full strip gives the empty slots to the names; one long name alone does not make it full', () => {
  open('abc');
  const sizes = (tab, width, title, words) => { tab.rect = { width }; Object.assign(tab.querySelector('.tab-title'), { clientWidth: title, scrollWidth: words }); };
  for (const tab of strip.children) sizes(tab, 150, 102, 102);
  sizes(strip.children[1], 300, 252, 500);
  renderTabs(app);
  assert.equal(strip.classes.has('is-full'), false, 'as wide as a tab gets');
  sizes(strip.children[0], 96, 48, 72);
  renderTabs(app);
  assert.equal(strip.classes.has('is-full'), true);
  for (const tab of strip.children) sizes(tab, 150, 102, 102);
  renderTabs(app);
  assert.equal(strip.classes.has('is-full'), false);
});

test('one tab takes the Tab key, a cut name has a hint, and the strip shows where it goes on', () => {
  open('abc', 'b');
  assert.deepEqual(strip.children.map((tab) => tab.children[0].tabIndex), [-1, 0, -1]);
  assert.deepEqual(strip.children.map((tab) => tab.children[1].tabIndex), [-1, -1, -1], 'Delete closes; the × is for the mouse');
  assert.deepEqual(strip.children.map((tab) => tab.children[0].title), ['', '', ''], 'a name that can be read needs none');
  strip.children[2].querySelector('.tab-title').scrollWidth = 300;
  app.unreadTasks.add('a');
  Object.assign(strip, { scrollLeft: 40, scrollWidth: 900, clientWidth: 400 });
  renderTabs(app);
  assert.deepEqual(strip.children.map((tab) => tab.children[0].title), ['a, new reply', '', 'c']);
  assert.ok(strip.classes.has('has-before') && strip.classes.has('has-after'));
  strip.fire('wheel', { deltaY: 100, deltaX: 0 });
  assert.equal(strip.scrollLeft, 140, 'a plain wheel moves it sideways');
  Object.assign(strip, { scrollLeft: 0, scrollWidth: 0, clientWidth: 0 });
  app.unreadTasks.clear();
});

test('a chat gets the name that was typed; an empty or the same one changes nothing', () => {
  open('ab');
  const [task] = app.tasks;
  assert.equal(renameTask(app, task, '  A better\n name '), true);
  assert.deepEqual([task.title, task.named, strip.children[0].querySelector('.tab-title').textContent], ['A better name', true, 'A better name']);
  for (const same of ['', '   ', 'A better name']) assert.equal(renameTask(app, task, same), false);
  assert.equal(task.title, 'A better name');
});

test('a chat\'s menu that fits the window is never cut off: it goes over its button', () => {
  open('ab');
  const height = globalThis.innerHeight;
  globalThis.innerHeight = 373;
  const button = { left: 540, right: 568, top: 160, bottom: 188 };
  openTaskMenu(app, 'a', button);
  const menu = body.querySelector('#task-menu');
  menu.rect = { width: 200, height: 260 };
  openTaskMenu(app, 'a', button);
  assert.deepEqual([menu.style.getPropertyValue('top'), menu.style.getPropertyValue('max-height')], ['105px', '260px']);
  // Room below: under the button, as ever.
  globalThis.innerHeight = 700;
  openTaskMenu(app, 'a', button);
  assert.equal(menu.style.getPropertyValue('top'), '192px');
  menu.fire('keydown', { key: 'Escape' });
  globalThis.innerHeight = height;
});

test('F10 presses the menu button of a window without a menu bar, and nothing where there is none', () => {
  const button = make('button', 'app-menu-btn', shell);
  document.documentElement = body;
  bindWindowUi(app);
  let pressed = 0;
  button.addEventListener('click', () => { pressed += 1; });
  assert.equal(key('F10').defaultPrevented, true);
  assert.equal(key('F10', { shiftKey: true }).defaultPrevented, false, 'Shift+F10 is the right-click menu');
  button.hidden = true;
  assert.equal(key('F10').defaultPrevented, false);
  assert.equal(pressed, 1);
});

test('a window too narrow for both: the panel makes way for the chat, comes back with the room, and covers it when asked for', () => {
  open('xy');
  const width = (value) => { shell.clientWidth = value; main.clientWidth = value; resized(); };
  document.activeElement = body;
  app.openSide('files');
  assert.deepEqual([panel.hidden, sideCovers(), Boolean(card.inert)], [false, false, false]);
  width(700);
  assert.deepEqual([panel.hidden, Boolean(card.inert)], [true, false]);
  assert.equal(JSON.parse(stored.get('scalemax-side-panel')).open, true, 'it was not the user who closed it');
  width(1280);
  assert.equal(panel.hidden, false);
  // The one the user works in stays.
  body.querySelector('#side-tab-files').focus();
  width(700);
  assert.deepEqual([panel.hidden, sideCovers(), card.inert], [false, true, true], 'the covered chat is out of the keyboard\'s way');
  assert.equal(key('Escape', {}, new FakeElement('input')).defaultPrevented, false, 'a field keeps its Escape');
  assert.equal(key('Escape').defaultPrevented, true);
  assert.deepEqual([panel.hidden, card.inert, document.activeElement.id], [true, false, 'side-btn']);
  // Whatever brings up a chat uncovers it.
  app.openSide('files');
  assert.equal(document.activeElement.id, 'side-tab-files');
  app.openTask('y');
  assert.equal(sideTab(), null);
  app.openSide('files');
  strip.children[1].querySelector('.tab-title').fire('mousedown');
  assert.equal(sideTab(), null, 'also the one that is in front already');
  app.openSide('files');
  body.querySelector('#new-task-btn').fire('click');
  assert.equal(sideTab(), null);
  // Another page is never locked away behind it.
  app.openSide('files');
  card.dataset.view = 'home';
  document.dispatchEvent(new CustomEvent('scalemax:view', { detail: 'home' }));
  assert.equal(card.inert, false);
  card.dataset.view = 'chat';
  closeSide();
  width(1280);
  assert.equal(panel.hidden, true, 'closed by hand, it stays closed');
});

test('F6 goes from the chat to the panel and back; over the chat it leads back to it', () => {
  open('ab');
  const box = make('textarea', 'chat-input', body.querySelector('#view-chat'));
  box.focus();
  assert.equal(key('F6').defaultPrevented, false, 'nothing to go to while the panel is closed');
  app.openSide('terminal');
  box.focus();
  assert.equal(key('F6').defaultPrevented, true);
  assert.equal(document.activeElement.id, 'side-tab-terminal');
  key('F6');
  assert.equal(document.activeElement, box);
  shell.clientWidth = main.clientWidth = 700;
  body.querySelector('#side-tab-terminal').focus();
  resized();
  key('F6');
  assert.deepEqual([panel.hidden, document.activeElement.id], [true, 'side-btn']);
  shell.clientWidth = main.clientWidth = 1280;
  resized();
  box.remove();
});

test('Files: the search says where it looks, open files fade at an end, a review has one row of controls', async () => {
  const files = body.querySelector('#side-files');
  const filter = make('input', 'workspace-filter', files);
  const tabs = make('div', 'editor-tabs', files);
  const review = make('div', 'editor-review', files);
  make('div', 'workspace-empty', files);
  make('h3', 'workspace-empty-title', files);
  const words = make('p', 'workspace-empty-text', files);
  Object.assign(app, { openWorkspace() {}, toggleFolder: async () => {} });
  bindWorkspaceUi(app);
  assert.equal(words.textContent, 'This chat has no folder yet.');
  renderCrumb('/you/my-shop');
  assert.deepEqual([filter.placeholder, filter.getAttribute('aria-label'), filter.disabled], ['Search in my-shop', 'Search in my-shop', false]);
  const buttons = review.querySelectorAll('button');
  assert.deepEqual(buttons.map((button) => button.textContent), ['', '', 'Undo all', 'Keep all', '']);
  assert.deepEqual(buttons.slice(0, 2).map((button) => button.getAttribute('aria-label')), ['Previous change (Shift+F7)', 'Next change (F7)']);
  buttons.at(-1).click();
  assert.deepEqual(body.querySelectorAll('.file-menu-option').map((item) => item.textContent), ['Keep the change at the cursor', 'Undo the change at the cursor', 'Compare in a window\u2026']);
  key('Escape');
  window.scalemaxAPI = { workspace: { read: async (name) => ({ ok: true, data: { path: name, content: 'x', revision: '1' } }) } };
  app.workspace = { root: '/you/my-shop', files: [], tree: {}, expanded: new Set() };
  Object.assign(tabs, { scrollLeft: 30, scrollWidth: 700, clientWidth: 200 });
  for (const name of ['a.js', 'b.js']) await openFileInTab(app, name);
  assert.deepEqual([tabs.children.length, tabs.classes.has('has-before'), tabs.classes.has('has-after')], [2, true, true]);
  tabs.scrollLeft = 0;
  tabs.fire('scroll');
  assert.equal(tabs.classes.has('has-before'), false);
  for (const node of [filter, tabs, review]) node.remove();
});

// A folder with two files, changed by two replies of one chat.
async function changedFolder(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-panel-')));
  const store = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-panel-store-')));
  t.after(() => { for (const folder of [root, store]) fs.rmSync(folder, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'a.js'), 'one\ntwo\n');
  const ws = createWorkspace({ approve: async () => true });
  await ws.select(root);
  const checkpoints = createCheckpoints({ dir: store });
  const messages = [{ role: 'user', text: 'Change them' }];
  async function reply(id, time, files) {
    const recorder = checkpoints.recorder({ requestId: id, folder: ws.current() });
    for (const [name, content] of Object.entries(files)) {
      const before = fs.existsSync(path.join(root, name)) ? await ws.read(name) : null;
      const saved = before ? await ws.write({ path: name, content, revision: before.revision }) : await ws.create({ path: name, content });
      recorder.record({ path: name, before: before?.content ?? null, beforeRevision: before?.revision, after: content, afterRevision: saved.revision });
    }
    messages.push({ role: 'assistant', text: 'Done.', time, changes: recorder.summary() });
  }
  const answer = async (run) => { try { return { ok: true, data: await run() }; } catch (error) { return { ok: false, error: { code: error.code, message: error.message } }; } };
  window.scalemaxAPI = {
    workspace: { read: (name) => answer(() => ws.read(name)), gitDiff: async () => ({ ok: true, data: { diff: '' } }) },
    checkpoints: {
      diff: ({ id, path: name }) => answer(() => checkpoints.diff(id, name, { workspace: ws })),
      undo: ({ id, paths }) => answer(() => checkpoints.undo(id, paths, { workspace: ws })),
      keep: ({ id, paths }) => answer(() => checkpoints.keep(id, paths)),
    },
  };
  return { root, reply, messages, read: (name) => (fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : null) };
}
const rows = () => list.querySelectorAll('.change').map((row) => [row.dataset.path, row.querySelector('.change-open').getAttribute('aria-expanded'), row.querySelector('.changes-counts').textContent]);
const lines = () => list.querySelectorAll('.change-line').map((line) => line.querySelector('.change-num').textContent + line.querySelector('.change-text').textContent);

test('Changes: the chat\'s files with their lines, undone all at once, a reply at a time', async (t) => {
  const { root, reply, messages, read } = await changedFolder(t);
  await reply('r1', Date.now() - 60_000, { 'a.js': 'one\nTWO\n', 'lib/b.js': 'new\n' });
  await reply('r2', Date.now(), { 'a.js': 'one\nTWO\nthree\n' });
  Object.assign(app, { tasks: [{ id: 'c', title: 'c', messages, folder: { name: 'p', path: root } }], currentTaskId: 'c', tabs: makeTabs({ open: ['c'], active: 'c' }), workspace: { root, tabs: [] }, toasts: [] });
  showGitFiles(app, { isRepo: false });
  app.openSide('changes');
  await until(() => lines().length === 6);
  assert.deepEqual(rows(), [['a.js', 'true', '+2\u22121'], ['lib/b.js', 'false', '+1']]);
  assert.deepEqual(list.querySelectorAll('.change-part').length, 2, 'two replies changed it: the lines of each');
  assert.deepEqual(lines(), ['1 one', '2\u2212two', '2+TWO', '1 one', '2 TWO', '3+three']);
  assert.equal(foot.hidden, false);
  assert.equal(body.querySelector('#changes-count').textContent, '2 files changed');
  assert.equal(body.querySelector('#git-commit').hidden, true, 'no Git, no Commit');
  assert.ok(body.querySelector('#view-chat').className.includes('no-git'), 'nor under a reply (changes.css)');
  assert.equal(body.querySelector('#git-commit').parentElement, foot);
  // While a reply works nothing is taken away under it, and the button says why.
  const undo = body.querySelector('#changes-undo-all');
  app.replies.set('c', { taskId: 'c' });
  drawChanges(app);
  assert.deepEqual([undo.getAttribute('aria-disabled'), undo.title, undo.disabled], ['true', 'Available when the reply ends', false]);
  app.replies.clear();
  // A redraw with nothing new leaves the lines being read alone.
  const shown = list.children[0];
  drawChanges(app);
  assert.equal(list.children[0], shown);
  assert.deepEqual([undo.getAttribute('aria-disabled'), undo.title], ['false', '']);
  undo.fire('click');
  assert.deepEqual([confirm.open, body.querySelector('#confirm-title').textContent, body.querySelector('#confirm-cancel').textContent, body.querySelector('#confirm-accept').textContent], [true, 'Undo the changes in 2 files?', 'Keep changes', 'Undo']);
  assert.deepEqual(body.querySelector('#confirm-details').children.map((item) => item.textContent), ['a.js', 'lib/b.js']);
  assert.equal(document.activeElement.id, 'confirm-cancel');
  body.querySelector('#confirm-cancel').fire('click');
  await settle();
  assert.equal(read('a.js'), 'one\nTWO\nthree\n', 'kept');
  undo.fire('click');
  body.querySelector('#confirm-accept').fire('click');
  await until(() => app.toasts.length);
  assert.deepEqual([read('a.js'), read('lib/b.js')], ['one\ntwo\n', null]);
  assert.deepEqual(app.toasts, ['Undid the changes to 2 files'], 'said once');
  assert.deepEqual(rows(), []);
  assert.match(list.textContent, /^Files this chat changes are listed here/);
  assert.equal(foot.hidden, true);
});

test('Changes in a Git folder: what is not committed, with the lines Git has and those of a new file', async (t) => {
  const { root, reply, messages } = await changedFolder(t);
  await reply('g1', Date.now(), { 'a.js': 'ONE\ntwo\n', 'old.js': 'x\n' });
  fs.writeFileSync(path.join(root, 'notes.txt'), 'hello\n');
  window.scalemaxAPI.workspace.gitDiff = async () => ({ ok: true, data: { diff: 'diff --git a/c.css b/c.css\n--- a/c.css\n+++ b/c.css\n@@ -7 +7 @@\n-red\n+blue\n' } });
  Object.assign(app, { tasks: [{ id: 'g', title: 'g', messages, folder: { name: 'p', path: root } }], currentTaskId: 'g', workspace: { root, tabs: [], branch: 'main' }, toasts: [], opened: [] });
  showGitFiles(app, { isRepo: true, branch: 'main', files: [{ path: 'a.js', status: ' M' }, { path: 'c.css', status: ' M' }, { path: 'notes.txt', status: '??' }, { path: 'gone.md', status: ' D' }] });
  await until(() => rows().length === 4 && rows()[1][2] !== 'Changed');
  assert.deepEqual(rows().map((row) => row[0]), ['a.js', 'c.css', 'notes.txt', 'gone.md'], 'old.js is committed');
  assert.deepEqual(rows().slice(1), [['c.css', 'false', '+1\u22121'], ['notes.txt', 'false', 'New'], ['gone.md', 'false', 'Deleted']]);
  assert.deepEqual(list.querySelectorAll('.change-group').map((head) => head.textContent), ['This chat', 'Also in this folder']);
  assert.equal(list.querySelectorAll('.change-open .change-fold').length, 4, 'every name says that it opens');
  // The numbers are said, too, not only drawn.
  assert.deepEqual(list.querySelectorAll('.change-open').map((name) => name.getAttribute('aria-label')), ['a.js, 1 line added, 1 removed', 'c.css, 1 line added, 1 removed', 'notes.txt, new', 'gone.md, deleted']);
  const toggle = (name) => list.querySelectorAll('.change').find((row) => row.dataset.path === name).querySelector('.change-open').fire('click');
  toggle('a.js');
  for (const name of ['c.css', 'notes.txt']) toggle(name);
  await until(() => lines().length === 3);
  assert.deepEqual(lines(), ['7\u2212red', '7+blue', '1+hello']);
  // The arrow keys go through the files.
  const names = list.querySelectorAll('.change-open');
  names[0].fire('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement, names[1]);
  // One stop for the Tab key; → goes to a file's "⋯" and ← back.
  list.fire('focusin', { target: names[1] });
  assert.deepEqual(names.map((name) => name.tabIndex), [-1, 0, -1, -1]);
  names[1].fire('keydown', { key: 'ArrowRight' });
  assert.ok(document.activeElement.classes.has('change-more') && document.activeElement.tabIndex === -1);
  document.activeElement.fire('keydown', { key: 'ArrowLeft' });
  assert.equal(document.activeElement, names[1]);
  const commit = body.querySelector('#git-commit');
  assert.deepEqual([commit.hidden, commit.title], [false, 'Save these changes as a version in Git']);
  // Git fails: the chat's own files stay, with the reason why there is no Commit.
  showGitFiles(app, { isRepo: false, error: 'fatal: detected dubious ownership' });
  await until(() => commit.hidden);
  assert.deepEqual([rows().map((row) => row[0]), list.querySelector('.git-trouble').textContent], [['a.js', 'old.js'], 'Git says: detected dubious ownership']);
  // Everything is committed: a quiet line, the branch and Git's own actions stay.
  messages.length = 1;
  showGitFiles(app, { isRepo: true, branch: 'main', files: [] });
  await until(() => !rows().length);
  assert.equal(list.textContent, 'Nothing has changed since the last commit.');
  assert.deepEqual([body.querySelector('#changes-count').textContent, commit.hidden, body.querySelector('#changes-undo-all').hidden, body.querySelector('#changes-more').hidden], ['Branch main', true, true, false]);
  showGitFiles(app, { isRepo: false, error: 'Git is not installed.' });
  assert.equal(list.textContent, 'Git is not installed.');
  closeSide();
});

test('the tab in front stays in view when the strip gets narrower, unless the user scrolled away from it', () => {
  app.tasks = ['m', 'n', 'o'].map((id) => chat(id));
  app.setTabs(makeTabs({ open: ['m', 'n', 'o'], active: 'o', closed: [] }));
  body.querySelector('#view-chat').className = 'view active';
  renderTabs(app);
  const seen = [];
  const last = strip.children[2];
  last.scrollIntoView = () => seen.push('o');
  const rect = (left, width) => () => ({ left, right: left + width, top: 0, bottom: 28, width, height: 28, x: left, y: 0 });
  strip.getBoundingClientRect = rect(0, 300);
  last.getBoundingClientRect = rect(204, 100);
  strip.clientWidth = 300;
  stripResized();
  seen.length = 0;
  stripResized();
  assert.deepEqual(seen, [], 'the same width: nothing to do');
  strip.clientWidth = 150;
  stripResized();
  assert.deepEqual(seen, ['o']);
  // Scrolled away by hand: left where it is.
  strip.getBoundingClientRect = rect(0, 150);
  strip.fire('scroll');
  strip.clientWidth = 120;
  stripResized();
  assert.deepEqual(seen, ['o']);
});
