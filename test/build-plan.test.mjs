// Build or Plan for each chat, what Build asks for all of them, and how hard the model thinks
// (src/composer-ui.js). Main reads the same: lib/permissions.cjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.words = '';
    this.value = '';
    this.hidden = false;
    const names = new Set();
    this.classList = { toggle: (name, on) => { if (on) names.add(name); else names.delete(name); }, add: (name) => names.add(name), remove: (name) => names.delete(name), contains: (name) => names.has(name) };
  }
  get textContent() { return this.words + this.children.map((kid) => kid.textContent).join(''); }
  set textContent(value) { this.words = String(value); this.children = []; }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  after(node) { nodes[`#${node.id}`] = node; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return name in this.attributes; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }
  querySelector(selector) { return this.children.find((kid) => `.${kid.className}` === selector) || null; }
  contains() { return false; }
  matches() { return this.open === true; }
  showPopover() { this.open = true; }
  hidePopover() { this.open = false; }
  getClientRects() { return []; }
  getBoundingClientRect() { return { top: 500, bottom: 528, left: 10, right: 80 }; }
  focus() {}
  closest() { return this; }
  get style() { return { setProperty() {}, removeProperty() {} }; }
}
const nodes = {};
for (const id of ['permission-button', 'permission-label', 'permission-select', 'permission-note', 'agent-menu', 'thinking-button', 'thinking-button-level', 'thinking-menu', 'model-button', 'model-button-name', 'chat-input']) nodes[`#${id}`] = new Node(id);
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.innerHeight = 800;
globalThis.innerWidth = 1200;
globalThis.document = {
  addEventListener() {}, querySelector: (selector) => nodes[selector] || null, querySelectorAll: () => [], activeElement: null,
  createElement: (tag) => new Node(tag), createElementNS: (_ns, tag) => new Node(tag),
};
const {
  bindComposerUi, buildPermission, chatInPlan, chatPermission, newChatsInPlan, renderModelButton, renderPermission, setNewChatsInPlan, setPermission, setPlan, thinkingChoices,
} = await import('../src/composer-ui.js');
const { normalizeSettings } = await import('../src/domain.mjs');
const { requestPermission } = createRequire(import.meta.url)('../lib/permissions.cjs');

const chat = (id, extra = {}) => ({ id, title: id, messages: [{ role: 'user', text: 'x' }], ...extra });
function makeApp(settings, tasks = [chat('a'), chat('b')]) {
  const app = {
    settings: { ...settings }, tasks, currentTaskId: tasks[0].id, automations: [], saved: [], toasts: [], providerCatalog: [], provider: { configured: true, model: 'm' },
    currentTask: () => app.tasks.find((task) => task.id === app.currentTaskId), showToast: (text) => app.toasts.push(text), renderComposerHint() {},
    persist: async (key) => { app.saved.push([key, JSON.parse(JSON.stringify(app[key]))]); },
  };
  return app;
}
// What main applies to the next reply of a chat: the saved settings and the request's own word.
const inMain = (app, task) => {
  const saved = app.saved.filter(([key]) => key === 'settings').at(-1)?.[1] || app.settings;
  return requestPermission({ settings: () => saved, ...(task.plan === true ? { plan: true } : {}) });
};

test('Build and Plan belong to one chat; what Build asks belongs to all', async () => {
  const app = makeApp({ permission: 'manual' });
  const [a, b] = app.tasks;
  assert.equal(await setPlan(app, true), true);
  assert.deepEqual([chatInPlan(app, a), chatInPlan(app, b)], [true, false]);
  assert.deepEqual([inMain(app, a), inMain(app, b)], ['plan', 'manual']);
  assert.equal(nodes['#permission-label'].textContent, 'Plan');
  assert.equal(app.saved.some(([key]) => key === 'settings'), false, 'no setting changed');
  // Another chat comes on screen: it says its own.
  app.currentTaskId = 'b';
  renderPermission(app);
  assert.equal(nodes['#permission-label'].textContent, 'Build');
  assert.equal(nodes['#permission-button'].title, 'Changes files and runs commands. Asks before every step.');
  // The setting changes under a chat in Plan and leaves it there.
  await setPermission(app, 'basic');
  assert.deepEqual([chatPermission(app, a), chatPermission(app, b)], ['plan', 'basic']);
  assert.equal(nodes['#permission-note'].textContent, 'Asks before it changes a file or runs a command.');
  app.currentTaskId = 'a';
  assert.equal(await setPlan(app, false), false);
  assert.equal('plan' in a, false);
  assert.equal(chatPermission(app, a), 'basic');
});

test('Never ask outlives Plan and back, with its consent', async () => {
  const app = makeApp({ permission: 'bypass', bypassConsent: true });
  await setPlan(app, true);
  assert.equal(inMain(app, app.tasks[0]), 'plan');
  await setPlan(app, false);
  assert.equal(chatPermission(app), 'bypass');
  assert.equal(app.settings.bypassConsent, true);
  // Without a dialog to consent in, nothing gets looser.
  const other = makeApp({ permission: 'basic' });
  await setPermission(other, 'bypass');
  assert.equal(buildPermission(other.settings), 'basic');
});

test('somebody whose permission was Plan: the first chat put in Build can change files, no other one can', async () => {
  const settings = normalizeSettings({ permission: 'plan', prePlanPermission: 'manual' });
  const app = makeApp(settings, [chat('a'), chat('b'), chat('new', { messages: [] })]);
  const [a, b, fresh] = app.tasks;
  app.automations = [{ id: 's1' }, { id: 's2', permission: 'basic' }];
  assert.deepEqual([a, b, fresh].map((task) => chatPermission(app, task)), ['plan', 'plan', 'plan']);
  assert.equal(newChatsInPlan(app.settings), true);
  await setPlan(app, false);
  assert.deepEqual([a, b].map((task) => inMain(app, task)), ['manual', 'plan']);
  assert.deepEqual(app.automations.map((item) => item.permission), ['plan', 'basic'], 'a schedule that followed the setting stays read-only');
  // The other chats are pinned before the setting is let go: a crash in between leaves nothing looser.
  assert.deepEqual(app.saved.map(([key]) => key), ['automations', 'tasks', 'settings', 'tasks']);
  assert.equal(app.saved[1][1][1].plan, true);
  assert.deepEqual(app.toasts, ['This chat is in Build. Your other chats stay in Plan.']);
  assert.equal(chatPermission(app, fresh), 'manual', 'new chats start in Build from now on');
  // The second one says nothing more.
  app.currentTaskId = 'b';
  await setPlan(app, false);
  assert.equal(app.toasts.length, 1);
});

test('new chats can start in Plan: only new ones, and a chat put in Build stays there', async () => {
  const app = makeApp({ permission: 'basic' }, [chat('old'), chat('new', { messages: [] }), chat('next', { messages: [] })]);
  const [old, fresh, next] = app.tasks;
  assert.equal(await setNewChatsInPlan(app, true), true);
  assert.equal(inMain(app, old), 'basic', 'the chats there are stay as they are');
  app.currentTaskId = 'new';
  renderPermission(app);
  assert.equal(fresh.plan, true);
  assert.equal(inMain(app, fresh), 'plan');
  await setPlan(app, false);
  renderPermission(app);
  assert.equal(inMain(app, fresh), 'basic', 'main lets it work while the setting is on');
  assert.equal(newChatsInPlan(app.settings), true, 'and the setting stays');
  app.currentTaskId = 'next';
  renderPermission(app);
  assert.equal(next.plan, true);
  assert.equal(await setNewChatsInPlan(app, false), false);
  // Switched off by somebody who was in Plan everywhere: the chats there are stay read-only.
  const was = makeApp(normalizeSettings({ permission: 'plan' }));
  await setNewChatsInPlan(was, false);
  assert.deepEqual(was.tasks.map((task) => inMain(was, task)), ['plan', 'plan']);
  assert.equal(newChatsInPlan(was.settings), false);
});

test('the menus: Build, Plan and the way to the permissions; the levels of thinking with what the ends mean', async () => {
  const app = makeApp({ permission: 'bypass', bypassConsent: true, thinking: true, reasoningEffort: 'high' });
  app.providerCatalog = [{ id: 'm', displayName: 'Model M', reasoning: true }];
  Object.assign(app, { renderProviderStatus() {}, renderProviderModels() {}, places: [], switchView: (...place) => app.places.push(place) });
  bindComposerUi(app);
  nodes['#permission-button'].listeners.click.at(-1)();
  const menu = nodes['#agent-menu'];
  const read = (node) => node.children.map((row) => row.children.map((kid) => kid.textContent)).filter((row) => row.length);
  assert.deepEqual(read(menu), [['Build', 'Changes files and runs commands without asking.'], ['Plan', 'Reads and answers. Changes nothing.'], ['Permissions…']]);
  assert.deepEqual(menu.children.slice(0, 2).map((row) => row.getAttribute('aria-checked')), ['true', 'false']);
  // Where there is no sandbox every command asks, whatever the setting: the menu does not promise more.
  nodes['#sandbox-unavailable'] = new Node('p');
  menu.open = false;
  nodes['#permission-button'].listeners.click.at(-1)();
  assert.equal(read(menu)[0][1], 'Changes files without asking. Commands still ask.');
  delete nodes['#sandbox-unavailable'];
  const pick = (data) => { const target = new Node('button'); Object.assign(target.dataset, data); return { target }; };
  menu.listeners.click[0](pick({ agent: 'plan' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(chatPermission(app), 'plan');
  menu.listeners.click[0](pick({ agent: 'settings' }));
  assert.deepEqual(app.places, [['settings', 'permissions']]);

  nodes['#thinking-button'].listeners.click.at(-1)();
  const levels = nodes['#thinking-menu'];
  assert.deepEqual(read(levels), [['Off', 'Fast, fewer tokens'], ['Low'], ['Medium'], ['High', 'Slower, for hard tasks, more tokens']]);
  assert.equal(levels.children.at(-1).getAttribute('aria-checked'), 'true');
  levels.listeners.click[0](pick({ level: 'off' }));
  assert.equal(app.settings.thinking, false);
  assert.equal(nodes['#thinking-button-level'].textContent, 'Off');
  levels.listeners.click[0](pick({ level: 'low' }));
  assert.deepEqual([app.settings.thinking, app.settings.reasoningEffort], [true, 'low']);
  assert.deepEqual(thinkingChoices({ reasoning: true, effortLevels: ['low', 'high'] }).map((choice) => choice.level), ['off', 'low', 'high']);
  assert.deepEqual(thinkingChoices({ reasoning: true, effortLocked: true, defaultEffort: 'high' }).map((choice) => [choice.level, choice.line]), [['off', 'Fast, fewer tokens'], ['high', '']]);
  assert.deepEqual(thinkingChoices({ reasoning: false }), []);
});

test('while the box makes a picture, "Picture ×" stands in the place of Build and leads back', () => {
  const app = makeApp({ permission: 'basic', imageModel: 'i' });
  const task = app.currentTask();
  task.making = 'image';
  app.provider = { ...app.provider, configured: true };
  app.providerCatalog = [{ id: 'i', displayName: 'Painter', output: 'image', media: { kind: 'image' } }];
  renderModelButton(app);
  assert.equal(nodes['#permission-button'].hidden, true);
  const chip = nodes['#making-chip'];
  assert.equal(chip.hidden, false);
  assert.equal(chip.children[0].textContent, 'Picture');
  assert.equal(chip.getAttribute('aria-label'), 'Making a picture. Back to chat');
  assert.equal(nodes['#model-button-name'].textContent, 'Painter');
  chip.listeners.click[0]();
  assert.deepEqual([task.making, chip.hidden, nodes['#permission-button'].hidden], [undefined, true, false], 'one press leads back');
  // Plan and Build are ways to chat: either one leads out of the picture.
  task.making = 'image';
  return setPlan(app, true).then(() => {
    assert.deepEqual([task.making, task.plan, chip.hidden], [undefined, true, true]);
  });
});

test('a chat whose picture model is gone is a chat again, for good, and says so once', () => {
  const app = makeApp({ permission: 'basic', imageModel: 'i' });
  const task = app.currentTask();
  task.making = 'image';
  app.provider = { ...app.provider, configured: true };
  const painter = { id: 'i', displayName: 'Painter', output: 'image', media: { kind: 'image' } };
  app.providerCatalog = [];
  const toasts = [];
  app.showToast = (message) => toasts.push(message);
  nodes['#view-chat'] = { classList: { contains: (name) => name === 'active' } };
  try {
    renderModelButton(app);
    app.providerCatalog = [painter];
    renderModelButton(app);
  } finally { delete nodes['#view-chat']; }
  assert.deepEqual([task.making, nodes['#making-chip'].hidden, nodes['#permission-button'].hidden], [undefined, true, false]);
  assert.deepEqual(toasts, ['The model that makes pictures is not here any more. This is a chat again.']);
});

test('a stricter choice is passed on to a reply that works; a looser one says that it holds for the next', async (t) => {
  const asked = [];
  const before = window.scalemaxAPI;
  window.scalemaxAPI = { ...before, provider: { ...before?.provider, restrict: async (input) => { asked.push(input); return { ok: true, data: { accepted: true } }; } } };
  t.after(() => { window.scalemaxAPI = before; });
  const app = makeApp({ permission: 'basic' });
  const [a, b] = app.tasks;
  app.replies = new Map([[a.id, { kind: 'chat', requestId: 'ra', plan: false }], [b.id, { kind: 'chat', requestId: 'rb', plan: true }]]);
  await setPlan(app, true);
  assert.deepEqual(asked.splice(0), [{ requestId: 'ra', permission: 'plan' }]);
  await setPlan(app, false);
  assert.deepEqual([asked.length, app.toasts.length], [0, 0], 'it goes on as it began');
  await setPermission(app, 'manual');
  assert.deepEqual(asked.splice(0), [{ requestId: 'ra', permission: 'manual' }], 'the one in Plan is stricter already');
  await setPermission(app, 'basic');
  assert.deepEqual([asked.length, app.toasts.splice(0)], [0, ['A reply that works now still asks. The next one does not.']]);
  app.currentTaskId = b.id;
  b.plan = true;
  await setPlan(app, false);
  assert.deepEqual(app.toasts, ['This reply stays in Plan. Your next message is in Build.']);
});
