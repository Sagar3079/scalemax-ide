import test from 'node:test';
import assert from 'node:assert/strict';

// Home, the strip's tabs, the views, search, shortcuts, toasts and focus of src/app.js, on a small stand-in DOM:
// elements with classes, attributes, children and simple selectors (tag, #id, .class, [attr],
// descendants, lists), enough for the code under test. Layout is given by hand (rect).

function parseCompound(text) {
  const tag = /^[a-z][a-z0-9-]*/i.exec(text)?.[0]?.toLowerCase() || '';
  const id = /#([\w-]+)/.exec(text)?.[1] || '';
  const classes = [...text.matchAll(/\.([\w-]+)/g)].map((match) => match[1]);
  const attrs = [...text.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map((match) => [match[1], match[2]]);
  return { tag, id, classes, attrs };
}
function matchesCompound(node, part) {
  if (!node || typeof node !== 'object' || !node.tagName) return false;
  if (part.tag && node.tagName.toLowerCase() !== part.tag) return false;
  if (part.id && node.id !== part.id) return false;
  if (part.classes.some((name) => !node.classes.has(name))) return false;
  return part.attrs.every(([name, value]) => {
    const actual = name.startsWith('data-') ? node.dataset[name.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase())] : node.getAttribute(name);
    return actual !== undefined && actual !== null && (value === undefined || String(actual) === value);
  });
}
function matches(node, selector) {
  return selector.split(',').some((one) => {
    const parts = one.trim().replace(/:[\w-]+(\([^)]*\))?/g, '').split(/\s+/).map(parseCompound);
    if (!matchesCompound(node, parts.at(-1))) return false;
    let index = parts.length - 2;
    for (let up = node.parentElement; up && index >= 0; up = up.parentElement) if (matchesCompound(up, parts[index])) index -= 1;
    return index < 0;
  });
}

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.attributes = new Map();
    this.dataset = {};
    this.classes = new Set();
    this.listeners = {};
    this.style = { setProperty: (name, value) => { this.style[name] = value; }, removeProperty: (name) => { delete this.style[name]; } };
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.title = '';
    this.id = '';
    this.type = '';
    this.rect = null;
    this.parentElement = null;
  }
  get className() { return [...this.classes].join(' '); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get classList() {
    const set = this.classes;
    return {
      add: (...names) => names.forEach((name) => set.add(name)),
      remove: (...names) => names.forEach((name) => set.delete(name)),
      contains: (name) => set.has(name),
      toggle: (name, force) => { const on = force === undefined ? !set.has(name) : Boolean(force); if (on) set.add(name); else set.delete(name); return on; },
    };
  }
  get textContent() { return this.childNodes.map((node) => (typeof node === 'string' ? node : node.textContent)).join(''); }
  set textContent(value) { this.childNodes = value === '' ? [] : [String(value)]; }
  get children() { return this.childNodes.filter((node) => typeof node === 'object'); }
  get isConnected() { for (let node = this; node; node = node.parentElement) if (node === document.body) return true; return false; }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === 'object') {
        node.parentElement?.childNodes.splice(node.parentElement.childNodes.indexOf(node), 1);
        node.parentElement = this;
      }
      this.childNodes.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { for (const node of this.children) node.parentElement = null; this.childNodes = []; this.append(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : (name === 'id' && this.id ? this.id : null); }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  removeEventListener() {}
  prepend(node) { this.append(node); this.childNodes.splice(this.childNodes.indexOf(node), 1); this.childNodes.unshift(node); }
  focus() { document.activeElement = this; }
  select() {}
  scrollIntoView() {}
  contains(node) { for (let up = node; up; up = up.parentElement) if (up === this) return true; return false; }
  closest(selector) { for (let up = this; up; up = up.parentElement) if (matches(up, selector)) return up; return null; }
  matches(selector) { return matches(this, selector); }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => { for (const child of node.children) { if (matches(child, selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() {
    const { left = 0, top = 0, width = 0, height = 0 } = this.rect || {};
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  getClientRects() { for (let up = this; up; up = up.parentElement) if (up.hidden) return []; return [this.getBoundingClientRect()]; }
  get offsetHeight() { return this.rect?.height ?? 32; }
  get isContentEditable() { return this.attributes.get('contenteditable') === 'true'; }
}

const body = new FakeElement('body');
const docListeners = {};
globalThis.window = globalThis;
globalThis.CSS = { escape: (text) => String(text) };
globalThis.document = {
  body,
  activeElement: body,
  addEventListener(type, listener) { (docListeners[type] ||= []).push(listener); },
  removeEventListener() {},
  querySelector: (selector) => body.querySelector(selector),
  querySelectorAll: (selector) => body.querySelectorAll(selector),
  getElementById: (id) => body.querySelector(`#${id}`),
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (ns, tag) => new FakeElement(tag),
  createTextNode: (text) => String(text),
};
window.scalemaxAPI = { getPlatform: () => 'darwin' };
const stored = new Map();
window.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value); }, removeItem: (key) => stored.delete(key) };
const told = [];
document.dispatchEvent = (event) => { told.push(event); return true; };

// The parts of index.html these tests use.
function make(tag, id, { parent = body, classes = '', attrs = {} } = {}) {
  const node = new FakeElement(tag);
  if (id) node.id = id;
  if (classes) node.className = classes;
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  parent.append(node);
  return node;
}
make('button', 'home-btn');
make('button', 'new-task-btn');
const strip = make('div', 'tabs');
const main = make('main', 'main-content');
main.rect = { left: 260, top: 40, width: 640, height: 620 };
const card = make('div', 'page-card', { parent: main });
card.rect = main.rect;
card.dataset.view = 'chat';
const nav = make('nav', 'sidebar-nav', { parent: card });
for (const view of ['home', 'automation', 'add-ons', 'settings']) {
  const item = make('button', '', { parent: nav, classes: 'sidebar-item' });
  item.dataset.view = view;
  item.textContent = view;
}
make('div', 'projects-list', { parent: card });
const homeView = make('section', 'view-home', { parent: card, classes: 'view', attrs: { 'aria-labelledby': 'home-title' } });
make('h1', 'home-title', { parent: homeView });
const homeSearch = make('input', 'home-search', { parent: homeView });
make('span', 'task-count', { parent: homeView });
make('div', 'tasks-list', { parent: homeView });
make('p', 'tasks-empty', { parent: homeView });
const addOnsView = make('section', 'view-connectors', { parent: card, classes: 'view', attrs: { 'aria-labelledby': 'addons-title' } });
make('h1', 'addons-title', { parent: addOnsView });
for (const tab of ['apps', 'tools', 'skills', 'advanced']) {
  make('button', `addons-tab-${tab}`, { parent: addOnsView }).dataset.addonsTab = tab;
  make('div', `addons-${tab}`, { parent: addOnsView }).dataset.addonsPanel = tab;
}
const chatView = make('section', 'view-chat', { parent: card, classes: 'view active', attrs: { 'aria-labelledby': 'welcome-title' } });
const toolbar = make('div', '', { parent: chatView, classes: 'view-toolbar' });
toolbar.rect = { left: 260, top: 40, width: 640, height: 56 };
const worktreeBar = make('div', 'worktree-bar', { parent: chatView });
worktreeBar.hidden = true;
const chatInput = make('textarea', 'chat-input', { parent: chatView });
const folderChip = make('button', 'folder-chip', { parent: chatView });
const recent = make('section', 'chat-recent', { parent: chatView });
make('div', 'chat-recent-list', { parent: recent });
const moreView = make('section', 'view-more', { parent: card, classes: 'view', attrs: { 'aria-labelledby': 'more-title' } });
const moreTitle = make('h1', 'more-title', { parent: moreView });
const settingsPage = make('div', '', { parent: moreView, classes: 'page' });
settingsPage.scrollTop = 0;
settingsPage.scrollTo = ({ top }) => { settingsPage.scrollTop = top; };
const providerKind = make('select', 'provider-kind', { parent: settingsPage });
const settingsNav = make('nav', 'settings-nav', { parent: moreView });
for (const id of ['general', 'models', 'shortcuts']) make('div', '', { parent: settingsPage }).dataset.settings = id;
make('dl', 'shortcuts-list', { parent: settingsPage });
const splitter = make('div', 'side-splitter', { parent: main });
const panel = make('aside', 'side-panel', { parent: main });
const sideTabs = make('div', '', { parent: panel, classes: 'side-tabs' });
for (const tab of ['files', 'changes', 'terminal', 'usage']) {
  make('button', `side-tab-${tab}`, { parent: sideTabs }).dataset.side = tab;
  make('section', tab === 'usage' ? 'usage-tab' : `side-${tab}`, { parent: panel, classes: 'side-view' }).dataset.sideView = tab;
}
make('button', 'side-btn', { parent: chatView });
const editorView = make('div', 'editor-view', { parent: panel });
const editorContent = make('div', '', { parent: editorView, classes: 'cm-content', attrs: { contenteditable: 'true' } });
const providerTest = make('button', 'provider-test', { parent: main });
make('span', 'provider-status', { parent: main });
const searchDialog = make('dialog', 'search-dialog');
const searchInput = make('input', 'search-input', { parent: searchDialog });
searchInput.type = 'search';
make('div', 'search-results', { parent: searchDialog });
make('p', 'search-count', { parent: searchDialog });
const sessionsDialog = make('dialog', 'sessions-dialog');
const sessionsSearch = make('input', 'sessions-search', { parent: sessionsDialog });
const toast = make('div', 'toast');

const { default: app } = await import('../src/app.js');
const { sessionPreview } = await import('../src/sessions-ui.js');
const { nextRunningJob } = await import('../src/jobs-ui.js');
const { archiveTask, pinTask } = await import('../src/task-menu-ui.js');
const { makeTabs } = await import('../src/tabs.mjs');
const { bindTabs } = await import('../src/tabs-ui.js');
const { panelWidth, sideTab } = await import('../src/side-panel-ui.js');

const ROOT = '/Users/you/api';
const WORKTREE = '/Users/you/Library/Application Support/scalemax-ide/worktrees/api-task-1792746527836-6goj6v';
function setup(tasks = []) {
  Object.assign(app, {
    tasks, currentTaskId: tasks[0]?.id || null, replies: new Map(), unreadTasks: new Set(), taskMoods: new Map(),
    collapsedFolders: new Set(), wholeFolders: new Set(), homeFolder: '', tabs: makeTabs({ open: tasks[0] ? [tasks[0].id] : [], active: tasks[0]?.id }), customExperts: [], customSkills: [], searchActive: 0,
    workspace: { root: ROOT, files: [], recent: [], tree: {}, expanded: new Set() },
    settings: { ...app.settings },
  });
  for (const dialog of [searchDialog, sessionsDialog]) dialog.removeAttribute('open');
  for (const view of [homeView, addOnsView, moreView]) view.classes.delete('active');
  chatView.classes.add('active');
  card.dataset.view = 'chat';
  homeSearch.value = '';
  told.length = 0;
  document.activeElement = body;
}
const task = (id, title, extra = {}) => ({ id, title, messages: [{ role: 'user', text: title }], createdAt: 1, updatedAt: 1, folder: { name: 'api', path: ROOT }, ...extra });
function keydown(key, extra = {}) {
  const event = { key, code: '', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false, ...extra };
  event.preventDefault = () => { event.defaultPrevented = true; };
  for (const listener of docListeners.keydown || []) listener(event);
  return event;
}

app.bindShortcuts();

test('the shortcut keys run their commands, and stop the key so the menu does not run it twice', () => {
  setup([task('t1', 'Fix login')]);
  const calls = [];
  const saved = { newChat: app.newChat, toggleSearch: app.toggleSearch };
  app.newChat = () => calls.push('new-task');
  app.toggleSearch = (open) => calls.push(`search:${open}`);
  // The find bar of the conversation listens for it.
  const dispatch = document.dispatchEvent;
  let conversation = true;
  document.dispatchEvent = (event) => { calls.push(event.type); return !conversation; };
  try {
    assert.equal(keydown('n', { metaKey: true }).defaultPrevented, true);
    assert.equal(keydown('k', { metaKey: true }).defaultPrevented, true);
    document.activeElement = chatInput;
    assert.equal(keydown('f', { metaKey: true }).defaultPrevented, true, '⌘F in the message box finds in the chat');
    // An empty chat has nothing to look through: the key opens the search of all chats, not nothing.
    conversation = false;
    keydown('f', { metaKey: true });
    chatView.classes.delete('active');
    moreView.classes.add('active');
    assert.equal(keydown('f', { metaKey: true }).defaultPrevented, true, '⌘F on any other page searches everything');
    document.activeElement = editorContent;
    assert.equal(keydown('f', { metaKey: true }).defaultPrevented, false, '⌘F in the editor is CodeMirror\'s find');
    assert.equal(keydown('n', { metaKey: true, defaultPrevented: true }).defaultPrevented, true, 'a key someone used is left alone');
    assert.deepEqual(calls, ['new-task', 'search:true', 'scalemax:find', 'scalemax:find', 'search:true', 'search:true']);
  } finally {
    Object.assign(app, saved);
    document.dispatchEvent = dispatch;
  }
});

test('⌘L and "/" bring up the chat with the focus in the message box; "/" in a field is typed', () => {
  setup([task('t1', 'Fix login')]);
  chatView.classes.delete('active');
  moreView.classes.add('active');
  document.activeElement = moreTitle;
  assert.equal(keydown('/').defaultPrevented, true);
  assert.equal(document.activeElement, chatInput);
  assert.ok(chatView.classes.has('active'));
  assert.ok(!moreView.classes.has('active'));
  assert.equal(card.dataset.view, 'chat');
  assert.deepEqual(nav.children.map((item) => item.getAttribute('aria-current')), [null, null, null, null], 'the chat is a tab, not one of the places');
  // In the message box "/" starts a slash command.
  assert.equal(keydown('/').defaultPrevented, false);
  document.activeElement = editorContent;
  assert.equal(keydown('/').defaultPrevented, false, 'the editor types it');
  assert.equal(keydown('l', { metaKey: true }).defaultPrevented, true);
  assert.equal(document.activeElement, chatInput);
});

test('⌘, opens Settings with the focus on its title, not on a control the switch hid', () => {
  setup([task('t1', 'Fix login')]);
  document.activeElement = chatInput;
  keydown(',', { metaKey: true });
  assert.ok(moreView.classes.has('active'));
  assert.equal(document.activeElement, moreTitle);
  assert.equal(moreTitle.getAttribute('tabindex'), '-1');
  assert.ok(moreTitle.classes.has('focus-target'));
  assert.equal(nav.children[3].getAttribute('aria-current'), 'page');
  assert.equal(told.filter((event) => event.type === 'scalemax:view').at(-1).detail, 'settings');
  // ⌘/ goes to a section of it: the title says which one.
  document.activeElement = body;
  keydown('/', { metaKey: true });
  assert.equal(document.activeElement, moreTitle);
  assert.equal(moreTitle.textContent, 'Shortcuts');
  // ⌘B is Home, with the keyboard in its search field.
  keydown('b', { metaKey: true });
  assert.ok(homeView.classes.has('active'));
  assert.equal(document.activeElement, homeSearch);
  // ⌘K on Home is that field too; from any other page it opens the search over it.
  document.activeElement = body;
  keydown('k', { metaKey: true });
  assert.equal(document.activeElement, homeSearch);
});

test('while a dialog is up the shortcuts wait; the one that opened it goes back to its field', () => {
  setup([task('t1', 'Fix login')]);
  const calls = [];
  const saved = app.newChat;
  app.newChat = () => calls.push('new-task');
  try {
    searchDialog.setAttribute('open', '');
    document.activeElement = body;
    assert.equal(keydown('n', { metaKey: true }).defaultPrevented, true, 'stopped, so the menu does not run it either');
    assert.deepEqual(calls, []);
    keydown('k', { metaKey: true });
    assert.equal(document.activeElement, searchInput);
    document.activeElement = body;
    assert.equal(keydown('/').defaultPrevented, false, 'a plain "/" is the dialog\'s');
    searchDialog.removeAttribute('open');
    sessionsDialog.setAttribute('open', '');
    keydown('o', { metaKey: true, shiftKey: true });
    assert.equal(document.activeElement, sessionsSearch);
  } finally {
    app.newChat = saved;
  }
});

test('a native menu item reaches the window as a scalemax:command event; anything else is ignored', () => {
  setup([task('t1', 'Fix login')]);
  for (const listener of docListeners['scalemax:command']) listener({ detail: 'view:add-ons' });
  assert.ok(addOnsView.classes.has('active'));
  setup([task('t1', 'Fix login')]);
  for (const listener of docListeners['scalemax:command']) listener({ detail: 'reload' });
  for (const listener of docListeners['scalemax:command']) listener({ detail: { toString: () => 'view:add-ons' } });
  assert.ok(chatView.classes.has('active'));
});

test('the strip and Settings show the keys, also for assistive tech', () => {
  const rows = body.querySelector('#shortcuts-list').children;
  assert.ok(rows.length >= 6);
  assert.match(rows[0].textContent, /New chat.*⌘T.*⌘N/);
  assert.equal(body.querySelector('#new-task-btn').title, 'New chat (⌘T)');
  assert.equal(body.querySelector('#new-task-btn').getAttribute('aria-keyshortcuts'), 'Meta+T');
  assert.equal(body.querySelector('#home-btn').getAttribute('aria-keyshortcuts'), 'Meta+B');
  assert.equal(body.querySelector('#side-btn').title, 'Side panel (⌘J)');
  assert.equal(chatInput.getAttribute('aria-keyshortcuts'), 'Meta+L');
});

test('the names of earlier pages still open what they were: a tab, a section, or the side panel', () => {
  setup([task('t1', 'Fix login')]);
  const panelOf = (tab) => body.querySelector(`#addons-${tab}`);
  app.switchView('experts');
  assert.equal(card.dataset.view, 'add-ons');
  // Experts is a group of Skills, MCP servers and plugins are groups of Advanced.
  assert.deepEqual([panelOf('skills').hidden, panelOf('apps').hidden], [false, true]);
  assert.equal(body.querySelector('#addons-tab-skills').getAttribute('aria-selected'), 'true');
  for (const old of ['mcp', 'plugins']) {
    app.switchView('add-ons', 'apps');
    app.switchView('add-ons', old);
    assert.equal(panelOf('advanced').hidden, false, old);
  }
  app.switchView('connectors');
  assert.equal(panelOf('apps').hidden, false);
  app.switchView('automation');
  app.switchView('add-ons');
  assert.equal(panelOf('apps').hidden, false, 'its last tab comes back');
  app.switchView('more');
  assert.ok(moreView.classes.has('active'));
  app.openAssistant();
  assert.equal(moreTitle.textContent, 'Models and keys');
  assert.deepEqual(settingsPage.children.filter((node) => node.dataset.settings).map((node) => [node.dataset.settings, node.hidden]), [['general', true], ['models', false], ['shortcuts', true]], 'one section at a time');
  assert.equal(document.activeElement, providerKind);
  app.switchView('nonsense');
  assert.equal(card.dataset.view, 'settings', 'an unknown name changes nothing');
  assert.deepEqual(told.filter((event) => event.type === 'scalemax:view').map((event) => event.detail), ['add-ons', 'add-ons', 'add-ons', 'add-ons', 'add-ons', 'add-ons', 'automation', 'add-ons', 'settings', 'settings']);
  // Files is beside the chat now, so the chat comes up with it.
  app.switchView('workspace');
  assert.equal(card.dataset.view, 'chat');
  assert.equal(sideTab(), 'files');
  app.closeSide();
});

test('the side panel: one tab at a time, said as it opens, changes and closes; the focus is not left in it', () => {
  setup([task('t1', 'Fix login')]);
  app.switchView('home');
  told.length = 0;
  app.openSide('terminal');
  assert.ok(chatView.classes.has('active'), 'beside the chat only');
  assert.deepEqual([panel.hidden, splitter.hidden], [false, false]);
  const shown = () => panel.querySelectorAll('.side-view').filter((view) => !view.hidden).map((view) => view.dataset.sideView);
  assert.deepEqual(shown(), ['terminal']);
  assert.equal(body.querySelector('#side-btn').getAttribute('aria-expanded'), 'true');
  app.openSide('usage');
  assert.deepEqual(shown(), ['usage']);
  assert.equal(body.querySelector('#side-tab-usage').getAttribute('aria-selected'), 'true');
  app.openSide('usage');
  body.querySelector('#side-tab-usage').focus();
  app.closeSide();
  assert.equal(panel.hidden, true);
  assert.equal(document.activeElement.id, 'side-btn');
  assert.equal(sideTab(), null);
  assert.deepEqual(told.filter((event) => event.type === 'scalemax:side').map((event) => event.detail.tab), ['terminal', 'usage', null]);
  assert.deepEqual(JSON.parse(stored.get('scalemax-side-panel')), { open: false, tab: 'usage', width: 400 });
  // ⌘J opens it where it was, and closes it.
  keydown('j', { metaKey: true });
  assert.equal(sideTab(), 'usage');
  keydown('j', { metaKey: true });
  assert.equal(sideTab(), null);
  // The chat keeps 400px, the panel 320.
  assert.deepEqual([panelWidth(900, 1264), panelWidth(100, 1264), panelWidth(500, 700), panelWidth(NaN, Infinity)], [856, 320, 320, 400]);
});

const titles = () => strip.children.map((tab) => tab.querySelector('.tab-title').textContent);
const front = () => strip.children.find((tab) => tab.classes.has('is-front'))?.dataset.taskId || null;

test('open chats are tabs: a chat opens its own, closing one goes to its neighbour and ends nothing', () => {
  setup([task('t1', 'One'), task('t2', 'Two'), task('t3', 'Three')]);
  app.renderTasks();
  assert.deepEqual([titles(), front()], [['One'], 't1']);
  app.openTask('t3');
  app.openTask('t2');
  assert.deepEqual([titles(), front()], [['One', 'Three', 'Two'], 't2']);
  assert.deepEqual(app.tasks.map((item) => item.id), ['t1', 't2', 't3'], 'the chats keep their own order');
  assert.equal(strip.children[2].querySelector('.tab-open').getAttribute('aria-current'), 'page');
  app.openTask('t3');
  assert.deepEqual(titles(), ['One', 'Three', 'Two'], 'one tab a chat');
  const reply = { taskId: 't3', requestId: 'r', kind: 'chat' };
  app.replies.set('t3', reply);
  app.closeTab('t3');
  assert.deepEqual([titles(), front(), app.currentTaskId], [['One', 'Two'], 't2', 't2'], 'the one at its right comes up');
  assert.equal(document.activeElement?.id, 'chat-input', 'with the keyboard in its box');
  assert.equal(app.replies.get('t3'), reply, 'its reply goes on');
  assert.equal(app.tasks.length, 3, 'and the chat is still there');
  app.replies.clear();
  app.closeTab('t1');
  assert.deepEqual([titles(), app.currentTaskId], [['Two'], 't2'], 'closing one that is not in front changes nothing else');
  keydown('T', { metaKey: true, shiftKey: true });
  assert.deepEqual([titles(), front()], [['Two', 'One'], 't1'], 'the last one closed comes back first');
  assert.deepEqual(JSON.parse(stored.get('scalemax-tabs')).open, ['t2', 't1'], 'kept for the next start');
  assert.deepEqual(told.filter((event) => event.type === 'scalemax:tabs').at(-1).detail, { open: ['t2', 't1'], active: 't1' });
});

test('⌘W closes the tab in front, a page over the chats first; the last tab leaves one empty chat', () => {
  setup([task('t1', 'One'), task('t2', 'Two')]);
  app.openTask('t2');
  app.switchView('settings');
  assert.equal(front(), null, 'no tab is in front while a page shows');
  keydown('w', { metaKey: true });
  assert.ok(chatView.classes.has('active'));
  assert.deepEqual(titles(), ['One', 'Two'], 'the page went, no tab');
  keydown('w', { metaKey: true });
  assert.deepEqual([titles(), front()], [['One'], 't1']);
  keydown('w', { metaKey: true });
  assert.deepEqual(titles(), ['New chat']);
  const empty = app.currentTaskId;
  keydown('w', { metaKey: true });
  assert.deepEqual([titles(), app.currentTaskId], [['New chat'], empty], 'an empty chat that is the only tab stays');
  // "+" and ⌘T never make a second empty chat.
  app.openTask('t1');
  app.newChat();
  app.newChat();
  assert.deepEqual([titles(), app.currentTaskId], [['New chat', 'One'], empty]);
});

test('⌘1–⌘9 and Ctrl+Tab go through the tabs; an unseen reply has its dot and says so', () => {
  setup([task('t1', 'One'), task('t2', 'Two'), task('t3', 'Three')]);
  for (const id of ['t2', 't3']) app.openTask(id);
  keydown('1', { metaKey: true, code: 'Digit1' });
  assert.equal(front(), 't1');
  keydown('9', { metaKey: true, code: 'Digit9' });
  assert.equal(front(), 't3', '9 is the last one');
  keydown('Tab', { ctrlKey: true });
  assert.equal(front(), 't1', 'round and round');
  keydown('Tab', { ctrlKey: true, shiftKey: true });
  assert.equal(front(), 't3');
  keydown('7', { metaKey: true, code: 'Digit7' });
  assert.equal(front(), 't3', 'there is no seventh tab');
  app.unreadTasks.add('t2');
  app.renderTasks();
  const tab = strip.children[1];
  assert.equal(tab.dataset.state, 'unread');
  assert.equal(tab.querySelector('.tab-open').getAttribute('aria-label'), 'Two, new reply');
  assert.equal(tab.querySelector('.tab-state').textContent, '', 'a dot (shell.css), no word');
  assert.equal(strip.children[0].dataset.state, '');
  // A failure not seen yet is a word in the tab.
  app.tasks.find((item) => item.id === 't2').messages.push({ role: 'assistant', text: '', time: 1, interrupted: 'failed' });
  app.renderTasks();
  assert.deepEqual([tab.dataset.state, tab.querySelector('.tab-state').textContent, tab.querySelector('.tab-open').getAttribute('aria-label')], ['failed', 'Failed', 'Two, failed']);
});

test('the tabs by mouse and keyboard: down brings one up, the middle button closes, arrows move, Delete closes', () => {
  setup([task('t1', 'One'), task('t2', 'Two'), task('t3', 'Three')]);
  for (const id of ['t2', 't3']) app.openTask(id);
  if (!strip.listeners.mousedown) bindTabs(app);
  const send = (type, target, extra = {}) => { for (const listener of strip.listeners[type]) listener({ target, button: 0, detail: 1, preventDefault() {}, ...extra }); };
  const part = (index, name) => strip.children[index].querySelector(name);
  send('mousedown', part(0, '.tab-title'));
  assert.equal(front(), 't1');
  const kept = strip.children[0];
  send('click', part(0, '.tab-title'));
  assert.equal(strip.children[0], kept, 'the element pressed is still there for the click');
  // What is typed after a press on a tab goes into its chat; the press itself puts the keyboard on the tab.
  const typing = body.querySelector('#chat-input');
  part(0, '.tab-open').focus();
  send('click', part(0, '.tab-title'));
  assert.equal(document.activeElement, typing);
  send('click', part(1, '.tab-title'), { detail: 0 });
  assert.equal(front(), 't2', 'Enter on the button');
  assert.equal(document.activeElement, typing);
  document.activeElement = body;
  app.openTask('t1');
  assert.equal(document.activeElement, typing, 'so does a chat opened from a list');
  app.openTask('t2');
  part(1, '.tab-open').focus();
  send('keydown', part(1, '.tab-open'), { key: 'ArrowRight' });
  assert.equal(document.activeElement, part(2, '.tab-open'));
  send('auxclick', part(0, '.tab-title'), { button: 1 });
  assert.deepEqual(titles(), ['Two', 'Three']);
  send('click', part(1, '.tab-close'));
  assert.deepEqual(titles(), ['Two']);
  app.openTask('t3');
  send('keydown', part(1, '.tab-open'), { key: 'Delete' });
  assert.deepEqual(titles(), ['Two']);
  assert.equal(document.activeElement, part(0, '.tab-open'), 'the keyboard goes to the tab beside it');
});

test('a chat that is archived or deleted loses its tab, and the tab beside it takes its place', () => {
  const tasks = [task('t1', 'One', { updatedAt: 3 }), task('t2', 'Two', { updatedAt: 2 }), task('t3', 'Three', { updatedAt: 1 })];
  setup(tasks);
  app.openTask('t3');
  app.openTask('t1');
  const saved = { showToast: app.showToast };
  app.showToast = () => {};
  try {
    archiveTask(app, tasks[0]);
    assert.equal(app.currentTaskId, 't3', 'the open one, not the next of the list');
    assert.deepEqual(titles(), ['Three']);
    app.tasks = app.tasks.filter((item) => item.id !== 't2');
    app.renderTasks();
    assert.deepEqual(titles(), ['Three']);
  } finally {
    Object.assign(app, saved);
  }
});

test('Home counts its chats, lists them by day, and one folder\'s when it is picked', () => {
  const now = Date.now();
  const web = { name: 'web', path: '/Users/you/web' };
  setup([
    task('t1', 'One', { updatedAt: now }), task('t2', 'Two', { updatedAt: now - 1 }), task('t3', 'Three', { updatedAt: now - 40 * 86_400_000 }),
    task('t4', 'Web', { folder: web, updatedAt: now - 2 }), { id: 'e', title: 'New chat', messages: [], createdAt: 1, updatedAt: now },
  ]);
  app.renderTasks();
  const count = body.querySelector('#task-count');
  assert.equal(count.textContent, '4', 'an empty chat is a tab, not a row');
  assert.equal(count.getAttribute('aria-label'), '4 chats');
  const groups = () => body.querySelectorAll('#tasks-list .task-group').map((group) => [group.dataset.group, group.querySelectorAll('.task-item').map((row) => row.dataset.taskId)]);
  assert.deepEqual(groups(), [['today', ['t1', 't2', 't4']], ['older', ['t3']]]);
  assert.equal(body.querySelector('#tasks-list .task-item').dataset.folderPath, ROOT);
  const projects = body.querySelector('#projects-list').children;
  assert.deepEqual(projects.map((row) => [row.querySelector('.place-name').textContent, row.querySelector('.place-count').textContent]), [['api', '3'], ['web', '1']]);
  app.homeFolder = web.path;
  app.renderTasks();
  assert.deepEqual(groups(), [['today', ['t4']]]);
  assert.equal(body.querySelector('#projects-list').children[1].getAttribute('aria-current'), 'true');
  // The search looks in that folder only: the field and the empty list say so, and lead out of it.
  assert.deepEqual([homeSearch.placeholder, homeSearch.getAttribute('aria-label')], ['Search in web', 'Search in web']);
  homeSearch.value = 'thr';
  app.renderTasks();
  const nothing = body.querySelector('#tasks-empty');
  assert.deepEqual([nothing.hidden, nothing.childNodes[0], nothing.children.map((node) => node.textContent)], [false, 'No chat in web mentions “thr”.', ['Search all folders']]);
  app.homeFolder = '';
  homeSearch.value = 'thr';
  app.renderTasks();
  assert.equal(homeSearch.placeholder, 'Search chats');
  assert.deepEqual(groups(), [['older', ['t3']]]);
  assert.equal(body.querySelector('#tasks-empty').hidden, true);
  homeSearch.value = 'nothing like it';
  app.renderTasks();
  assert.equal(body.querySelector('#tasks-empty').textContent, 'No chat mentions “nothing like it”.');
  // An empty chat offers the last ones of all folders, whichever it works in, each with its folder and time.
  homeSearch.value = '';
  app.tasks[4].folder = web;
  app.currentTaskId = 'e';
  app.renderTasks();
  const shelf = body.querySelector('#chat-recent-list');
  assert.deepEqual(shelf.children.map((row) => row.dataset.taskId), ['t1', 't2', 't4', 't3'], 'the empty chat itself is not one of them');
  assert.deepEqual(shelf.children.map((row) => row.children[1].textContent), ['api', 'api', 'web', 'api']);
});

test('a chat found by what was written shows the words around it; one found by its name does not', () => {
  setup([
    task('t1', 'Prices', { messages: [{ role: 'user', text: 'How much does it cost to send **twelve** heavy boxes to Pune?' }] }),
    task('t2', 'Heavy boxes'), task('t3', 'Other'),
  ]);
  homeSearch.value = 'heavy boxes';
  app.renderTasks();
  const rows = body.querySelectorAll('#tasks-list .task-item');
  assert.deepEqual(rows.map((row) => row.dataset.taskId), ['t1', 't2']);
  assert.equal(rows[0].querySelector('.task-name').textContent, 'Prices');
  assert.equal(rows[0].querySelector('.task-found').textContent, '\u2026to send twelve heavy boxes to Pune?');
  assert.equal(rows[0].querySelector('.task-found .search-hit').textContent, 'heavy boxes');
  assert.equal(rows[1].querySelector('.task-found'), null);
  assert.equal(rows[1].querySelector('.search-hit').textContent, 'Heavy boxes');
});

test('many folders: the last used ones, the picked one, and the rest behind one press', () => {
  setup(Array.from({ length: 16 }, (_, index) => task(`t${index}`, `Chat ${index}`, { updatedAt: 100 - index, folder: { name: `f${index}`, path: `/f${index}` } })));
  app.renderTasks();
  const names = () => body.querySelector('#projects-list').children.map((row) => row.querySelector('.place-name').textContent);
  assert.deepEqual([names().length, names()[0], names().at(-1)], [11, 'f0', '6 more']);
  app.homeFolder = '/f14';
  app.renderTasks();
  assert.deepEqual(names().slice(-2), ['f14', '5 more']);
  app.wholeFolders.add('projects');
  app.renderTasks();
  assert.equal(names().length, 16);
});

test('a copy is marked before its title, where the row cannot cut the mark off', () => {
  setup([task('t1', 'Update the README with a one-line descri… (copy)'), task('t2', 'Update the README with a one-line description')]);
  app.renderTasks();
  const rows = body.querySelectorAll('#tasks-list .task-item');
  const title = rows[0].querySelector('.task-title');
  assert.equal(title.children[0].className, 'task-fork-tag');
  assert.equal(title.children[0].textContent, 'copy');
  assert.equal(title.textContent, 'copy Update the README with a one-line descri…');
  assert.equal(rows[0].title, 'Update the README with a one-line descri… (copy)', 'the tooltip keeps the whole title');
  assert.equal(rows[1].querySelector('.task-fork-tag'), null);
});

test('a finished, unseen chat keeps its name in the row, and the state stands where the time was', () => {
  setup([task('t2', 'Other'), task('t1', 'Add a GET /health endpoint')]);
  app.unreadTasks.add('t1');
  app.renderTasks();
  const row = body.querySelectorAll('#tasks-list .task-item').find((node) => node.dataset.taskId === 't1');
  assert.deepEqual(row.children.map((node) => node.className.split(' ')[0]), ['task-title', 'task-folder', 'task-status']);
  assert.equal(row.querySelector('.task-title').textContent, 'Add a GET /health endpoint');
  assert.equal(row.querySelector('.task-status').textContent, 'New reply');
});

test('a task worktree is named after its project and branch, not its folder on disk', () => {
  const worktree = { path: WORKTREE, branch: 'scalemax/add-a-get-health-endpoint', base: 'main', mainRoot: ROOT, mainName: 'api', createdAt: 1 };
  const owner = task('t1', 'Add a GET /health endpoint', { folder: { name: 'api (add-a-get-health-endpoint)', path: WORKTREE }, worktree });
  // Made in the worktree before this fix: the generated folder name was kept.
  const later = task('t2', 'Follow-up', { folder: { name: 'api-task-1792746527836-6goj6v', path: WORKTREE } });
  setup([later, owner]);
  app.workspace.root = WORKTREE;
  assert.deepEqual(app.rootFolder(), { name: 'api (add-a-get-health-endpoint)', path: WORKTREE });
  assert.equal(app.taskFolderShown(later).name, 'api (add-a-get-health-endpoint)');
  assert.equal(app.folderErrorText({ error: { code: 'ENOENT' } }, WORKTREE), 'The folder "api (add-a-get-health-endpoint)" is no longer available.');
  app.renderTasks();
  assert.deepEqual(body.querySelectorAll('#projects-list .place-name').map((node) => node.textContent), ['api (add-a-get-health-endpoint)']);
  assert.deepEqual(body.querySelectorAll('#tasks-list .task-folder').map((node) => node.textContent), ['api (add-a-get-health-endpoint)', 'api (add-a-get-health-endpoint)']);
  // Without its own task, the record still names it.
  setup([later, { ...owner, folder: { name: 'api', path: ROOT } }]);
  assert.equal(app.worktreeLabel(WORKTREE), 'api (add-a-get-health-endpoint)');
  assert.equal(app.folderLabel(ROOT), 'api');
  assert.equal(app.worktreeLabel(ROOT), '');
});

test('pinned tasks head the list, archived ones end it, folded until opened', () => {
  setup([task('t1', 'One'), task('t2', 'Two', { pinned: 5 }), task('t3', 'Three', { archived: 6 })]);
  app.collapsedFolders = new Set(['archived']);
  app.renderTasks();
  const groups = body.querySelectorAll('#tasks-list .task-group');
  assert.deepEqual(groups.map((group) => group.querySelector('.task-group-name').textContent), ['Pinned', 'Older', 'Archived']);
  assert.deepEqual(groups.map((group) => group.querySelectorAll('.task-item').map((row) => row.dataset.taskId)), [['t2'], ['t1'], []], 'a folded group has no rows to draw');
  assert.equal(groups[2].querySelector('.task-group-rows').hidden, true);
  assert.deepEqual(groups.map((group) => Boolean(group.querySelector('.task-group-toggle'))), [false, false, true], 'only the archived ones fold');
  app.toggleTaskGroup(groups[2]);
  assert.deepEqual(body.querySelectorAll('#tasks-list .task-group-archived .task-item').map((row) => row.dataset.taskId), ['t3']);
  // Each row has its "…" button; one row takes the Tab key.
  const more = body.querySelectorAll('#tasks-list .task-more');
  assert.deepEqual(more.map((button) => button.dataset.taskId), ['t2', 't1', 't3']);
  assert.equal(more[0].getAttribute('aria-label'), 'More for Two');
  assert.deepEqual(body.querySelectorAll('#tasks-list .task-item').filter((row) => row.tabIndex === 0).map((row) => row.dataset.taskId), ['t1']);
  assert.equal(document.title, 'One \u2014 ScaleMax');
});

test('a pinned or archived chat says its day: no "Today" stands above it', () => {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 18, 42).getTime();
  setup([task('t1', 'One', { updatedAt: yesterday }), task('t2', 'Two', { updatedAt: yesterday, pinned: 5 }), task('t3', 'Three', { updatedAt: yesterday, archived: 6 })]);
  app.renderTasks();
  const times = body.querySelectorAll('#tasks-list .task-group').map((group) => [group.dataset.group, group.querySelector('.task-time').textContent]);
  assert.deepEqual(times, [['pinned', 'Yesterday'], ['yesterday', '18:42'], ['archived', 'Yesterday']]);
});

test('putting a chat away on Home stays on Home, with the keyboard on the row that takes its place', async () => {
  const tasks = [task('t1', 'One', { updatedAt: 3 }), task('t2', 'Two', { updatedAt: 2 }), task('t3', 'Three', { updatedAt: 1 })];
  setup(tasks);
  app.collapsedFolders = new Set(['archived']);
  app.tabs = makeTabs({ open: ['t1', 't3'], active: 't1' });
  app.switchView('home');
  app.renderTasks();
  const row = (id) => body.querySelectorAll('#tasks-list .task-item').find((node) => node.dataset.taskId === id);
  const { persist, showToast } = app;
  let undo = null;
  Object.assign(app, { persist: async () => {}, showToast: (_message, extra) => { undo = extra?.action; } });
  try {
    row('t1').focus();
    archiveTask(app, tasks[0]);
    assert.deepEqual([card.dataset.view, app.currentTaskId], ['home', 't3']);
    assert.equal(document.activeElement, row('t2'));
    undo.run();
    assert.deepEqual([card.dataset.view, app.currentTaskId, app.tabs.open], ['home', 't1', ['t1', 't3']], 'and its tab is where it was');
    archiveTask(app, tasks[2]);
    assert.deepEqual(app.tabs.open, ['t1']);
    undo.run();
    assert.deepEqual([app.tabs.open, app.tabs.active], [['t1', 't3'], 't1'], 'one behind comes back behind');
  } finally {
    Object.assign(app, { persist, showToast });
  }
});

test('a chat that comes to the front behind Home keeps its unseen reply until it is looked at', () => {
  setup([task('t1', 'One', { updatedAt: 3 }), task('t2', 'Two', { updatedAt: 2 })]);
  app.tabs = makeTabs({ open: ['t1', 't2'], active: 't1' });
  app.unreadTasks.add('t2');
  app.switchView('home');
  const { persist } = app;
  app.persist = async () => {};
  try {
    app.closeTab('t1');
    assert.deepEqual([app.currentTaskId, app.unreadTasks.has('t2')], ['t2', true]);
    const state = () => body.querySelectorAll('#tasks-list .task-item').find((node) => node.dataset.taskId === 't2').querySelector('.task-status')?.textContent;
    assert.equal(state(), 'New reply');
    app.switchView('chat');
    assert.equal(app.unreadTasks.has('t2'), false);
    assert.equal(state(), undefined, 'and Home says so, too');
  } finally {
    app.persist = persist;
  }
});

test('a very long group shows its newest chats and a button for the rest', () => {
  setup(Array.from({ length: 45 }, (_, index) => task(`t${index}`, `Task ${index}`, { updatedAt: 100 - index })));
  app.wholeFolders = new Set();
  app.renderTasks();
  assert.equal(body.querySelectorAll('#tasks-list .task-item').length, 30);
  assert.equal(body.querySelector('#tasks-list .task-group-all').textContent, 'Show 15 more');
  app.wholeFolders.add('older');
  app.renderTasks();
  assert.equal(body.querySelectorAll('#tasks-list .task-item').length, 45);
  assert.equal(body.querySelector('#tasks-list .task-group-all'), null);
});

test('archiving the only open chat says so with Undo, and the next one of the list takes its place', () => {
  const tasks = [task('t1', 'One', { updatedAt: 3 }), task('t2', 'Two', { updatedAt: 2 }), task('t9', 'Web', { folder: { name: 'web', path: '/Users/you/web' } })];
  setup(tasks);
  app.renderTasks();
  const saved = { showToast: app.showToast, selectTask: app.selectTask, persist: app.persist };
  let shown = null;
  const selected = [];
  Object.assign(app, { showToast: (message, extra) => { shown = { message, ...extra }; }, selectTask: (id) => { selected.push(id); app.currentTaskId = id; }, persist: async () => {} });
  try {
    archiveTask(app, tasks[0]);
    assert.ok(tasks[0].archived > 0);
    assert.deepEqual(selected, ['t2']);
    assert.equal(shown.message, 'Archived');
    assert.equal(shown.action.label, 'Undo');
    shown.action.run();
    assert.equal('archived' in tasks[0], false);
    assert.deepEqual(selected, ['t2', 't1'], 'and it is on screen again');
    pinTask(app, tasks[1]);
    assert.ok(tasks[1].pinned > 0);
    pinTask(app, tasks[1]);
    assert.equal('pinned' in tasks[1], false);
    assert.equal(tasks[1].updatedAt, 2, 'pinning is not using it');
  } finally {
    Object.assign(app, saved);
  }
});

test('Test connection keeps the focus: busy, not disabled, and a second press takes the place of the first', async () => {
  setup([task('t1', 'One')]);
  const finish = [];
  window.scalemaxAPI.provider = { discover: () => new Promise((resolve) => { finish.push(resolve); }) };
  const toasts = [];
  const saved = { showToast: app.showToast, markFormEdited: app.markFormEdited, renderModelSelect: app.renderModelSelect };
  Object.assign(app, { showToast: (message) => toasts.push(message), markFormEdited() {}, renderModelSelect() {} });
  try {
    providerTest.focus();
    const testing = app.testProvider();
    assert.equal(providerTest.disabled, false);
    assert.equal(providerTest.getAttribute('aria-busy'), 'true');
    assert.equal(document.activeElement, providerTest);
    const again = app.testProvider();
    assert.equal(finish.length, 2);
    // The first one's answer says nothing any more.
    finish[0]({ ok: false, error: { message: 'No answer' } });
    assert.equal(await testing, '');
    assert.deepEqual([toasts, providerTest.getAttribute('aria-busy')], [[], 'true']);
    finish[1]({ ok: false, error: { message: 'Connection refused' } });
    await again;
    assert.equal(providerTest.getAttribute('aria-busy'), null);
    assert.equal(document.activeElement, providerTest);
    assert.deepEqual(toasts, ['Connection refused']);
  } finally {
    Object.assign(app, saved);
    delete window.scalemaxAPI.provider;
  }
});

test('Search workspace: ↑ ↓ move through the results while the field keeps the focus, Enter opens', () => {
  setup([task('t1', 'Fix the parser'), task('t2', 'Parser (fork)', { messages: [{ role: 'user', text: 'parser' }, { role: 'assistant', text: '## Done\n- Fixed `parse()`' }] })]);
  app.tasks[0].messages.push({ role: 'assistant', text: 'ok' });
  searchInput.value = 'parse';
  app.searchActive = 0;
  app.renderSearch();
  const options = () => body.querySelectorAll('#search-results [role="option"]');
  assert.ok(options().length >= 2);
  assert.equal(searchInput.getAttribute('aria-activedescendant'), 'search-option-0');
  assert.equal(searchInput.getAttribute('aria-expanded'), 'true');
  assert.equal(options()[0].getAttribute('aria-selected'), 'true');
  const opened = [];
  const saved = { selectTask: app.selectTask, toggleSearch: app.toggleSearch };
  Object.assign(app, { selectTask: (id) => opened.push(id), toggleSearch: () => opened.push('closed') });
  try {
    document.activeElement = searchInput;
    const down = { key: 'ArrowDown', preventDefault() { this.prevented = true; } };
    app.searchKeys(down);
    assert.ok(down.prevented);
    assert.equal(searchInput.getAttribute('aria-activedescendant'), 'search-option-1');
    assert.ok(options()[1].classes.has('is-active'));
    assert.equal(document.activeElement, searchInput);
    app.searchKeys({ key: 'ArrowUp', preventDefault() {} });
    app.searchKeys({ key: 'ArrowUp', preventDefault() {} });
    assert.equal(searchInput.getAttribute('aria-activedescendant'), `search-option-${options().length - 1}`, 'it wraps');
    app.searchActive = 1;
    app.renderSearch();
    // The copy's mark (an earlier version called it a fork) and a Markdown description as plain text.
    assert.equal(options()[1].querySelector('.task-fork-tag')?.textContent, 'copy');
    app.searchKeys({ key: 'Enter', isComposing: false, preventDefault() {} });
    assert.deepEqual(opened, ['closed', 't2'], 'the closing dialog gives the focus back first, then the chat takes it');
  } finally {
    Object.assign(app, saved);
  }
  searchInput.value = 'no such thing at all';
  app.renderSearch();
  assert.equal(searchInput.getAttribute('aria-activedescendant'), null);
  assert.equal(searchInput.getAttribute('aria-expanded'), 'false');
  assert.equal(body.querySelector('#search-count').textContent, 'No results');
});

test('after a folder opens, the message box takes the focus the button in the tray had', () => {
  setup([task('t1', 'One')]);
  folderChip.focus();
  app.refocusAfterFolder();
  assert.equal(document.activeElement, chatInput);
  // A control elsewhere that is still there keeps the focus, and nothing moves under a dialog.
  providerTest.focus();
  app.refocusAfterFolder();
  assert.equal(document.activeElement, providerTest);
  document.activeElement = body;
  searchDialog.setAttribute('open', '');
  app.refocusAfterFolder();
  assert.equal(document.activeElement, body);
});

test('a toast prints under the main area\'s toolbar, centred on it; over a dialog, above the dialog', () => {
  setup([task('t1', 'One')]);
  app.placeToast(toast, null);
  assert.equal(toast.style['--toast-x'], '580px');
  assert.equal(toast.style['--toast-top'], '108px', 'toolbar bottom (96) + 12');
  worktreeBar.hidden = false;
  worktreeBar.rect = { left: 260, top: 96, width: 640, height: 32 };
  app.placeToast(toast, null);
  assert.equal(toast.style['--toast-top'], '140px', 'under the worktree bar too');
  worktreeBar.hidden = true;
  const dialog = make('dialog', 'jobs-dialog');
  dialog.rect = { left: 100, top: 120, width: 700, height: 400 };
  toast.rect = { height: 34 };
  app.placeToast(toast, dialog);
  assert.equal(toast.style['--toast-x'], '450px');
  assert.equal(toast.style['--toast-top'], '78px', 'its bottom 8px above the dialog');
  dialog.rect = { left: 100, top: 20, width: 700, height: 600 };
  app.placeToast(toast, dialog);
  assert.equal(toast.style['--toast-top'], '8px', 'no room above: at the top of the window');
});

test('Recent sessions previews show a reply\'s Markdown as plain text, around the match', () => {
  const reply = '## Done\n- Added `src/health.js` exporting `health()` (status + uptime).\n- Registered `GET /health` in `src/server.js`.\n\nTests pass. You can commit this from the worktree header.';
  const item = { id: 't1', title: 'Health', messages: [{ role: 'user', text: 'Add a health endpoint' }, { role: 'assistant', text: reply }] };
  assert.equal(sessionPreview(item, ''), 'Done: Added src/health.js exporting health() (status + uptime). Registered GET /health in src/server.js. Tests pass. You can commit this fro…');
  assert.equal(sessionPreview(item, 'server.js'), '… uptime). Registered GET /health in src/server.js. Tests pass. You can commit this from the worktree header.');
  assert.equal(sessionPreview(item, 'health endpoint'), 'Add a health endpoint');
  assert.equal(sessionPreview({ messages: [] }, ''), '');
});

test('after Stop, the focus goes to the next command still running (else to Close)', () => {
  const jobs = [
    { id: 'j1', status: 'running' }, { id: 'j2', status: 'stopped' }, { id: 'j3', status: 'running' }, { id: 'j4', status: 'running' },
  ];
  assert.equal(nextRunningJob(jobs, 'j3').id, 'j4');
  assert.equal(nextRunningJob(jobs, 'j4').id, 'j1', 'it wraps to the top');
  assert.equal(nextRunningJob([{ id: 'j1', status: 'running' }, { id: 'j2', status: 'failed' }], 'j1'), null);
  assert.equal(nextRunningJob(null, 'j1'), null);
});

test('one skill is in use at a time, and the list says so of that one only', () => {
  const list = make('div', 'skills-list', { parent: addOnsView });
  const chips = make('div', 'context-chips', { parent: chatView });
  const saved = { persist: app.persist, showToast: app.showToast };
  const toasts = [];
  Object.assign(app, { persist: async () => {}, showToast: (text) => toasts.push(text) });
  try {
    setup([task('t1', 'Shop')]);
    // As an older version left it: what is in use is the setting, whatever else was noted.
    app.settings.skillId = 'code-review';
    app.renderSkills();
    app.renderContextChips();
    app.bindCatalogs();
    const inUse = () => list.querySelectorAll('.skill-toggle').filter((node) => node.textContent === 'In use').map((node) => node.dataset.id);
    const toggle = (id) => list.querySelectorAll('.skill-toggle').find((node) => node.dataset.id === id);
    const press = (id) => { for (const listener of list.listeners.click) listener({ target: toggle(id) }); };
    assert.deepEqual(inUse(), ['code-review']);
    press('unit-test-drafting');
    assert.deepEqual([inUse(), app.settings.skillId, toasts.at(-1)], [['unit-test-drafting'], 'unit-test-drafting', 'Unit tests goes with your next messages']);
    assert.equal(chips.children.length, 1);
    assert.deepEqual(list.querySelectorAll('.skill-run').map((node) => node.dataset.skillRun), ['unit-test-drafting']);
    press('unit-test-drafting');
    assert.deepEqual([inUse(), app.settings.skillId, chips.children.length], [[], null, 0]);
  } finally {
    Object.assign(app, saved);
    list.parentElement = null;
  }
});
