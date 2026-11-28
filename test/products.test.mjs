import test from 'node:test';
import assert from 'node:assert/strict';

// The two products, ScaleMax Cowork (`working`) and ScaleMax Code (`coding`), as the composer shows
// them (src/composer-ui.js) and /mode switches them (src/slash-ui.js). A small stand-in DOM keeps
// the elements renderMode and renderModeMenu write, so what they print can be read back.
function fakeNode(tag = 'div') {
  const attributes = new Map();
  const node = {
    tag, className: '', textContent: '', title: '', hidden: false, disabled: false, dataset: {}, children: [], value: '',
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); },
    append(...items) { node.children.push(...items); },
    replaceChildren(...items) { node.children = items; },
    contains() { return false; },
    querySelector() { return null; },
    matches() { return false; },
    addEventListener() {},
    focus() {},
    click() { node.clicked = (node.clicked || 0) + 1; },
  };
  return node;
}

const nodes = {};
for (const id of ['#mode-chip', '#mode-chip-label', '#mode-note', '#tag-row', '#statusbar-mode', '#mode-menu', '#chat-input']) nodes[id] = fakeNode();
const pills = ['working', 'coding'].map((mode) => Object.assign(fakeNode('button'), { dataset: { mode } }));
globalThis.window = globalThis.window || globalThis;
globalThis.document = {
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: (selector) => (selector === '#mode-switch .mode-btn[data-mode]' ? pills : []),
  createElement: (tag) => fakeNode(tag),
  activeElement: null,
};

const { renderMode, renderModeMenu, setMode, newTaskInMode, followTaskMode, shownMode, taskModeFor, modeExamplePrompt } = await import('../src/composer-ui.js');
const { runSlashCommand } = await import('../src/slash-ui.js');

const text = (node) => [node.textContent, ...node.children.map(text)].join(' ');

function fakeApp({ tasks, current, mode = 'working', automations = [] }) {
  const app = {
    tasks, currentTaskId: current, automations, settings: { mode }, toasts: [], persisted: [], made: [],
    currentTask() { return app.tasks.find((task) => task.id === app.currentTaskId) || null; },
    rootFolder: () => ({ name: 'p', path: '/p' }),
    persist: async (key) => { app.persisted.push([key, app.settings.mode]); },
    showToast: (message) => app.toasts.push(message),
    updateSendEnabled() {},
    newTask({ folder } = {}) {
      const task = { id: `new-${app.made.length}`, title: 'New Task', messages: [], folder };
      app.made.push(task);
      app.tasks.unshift(task);
      app.currentTaskId = task.id;
      return task;
    },
  };
  return app;
}

const empty = () => ({ id: 'empty', title: 'New Task', messages: [], folder: { name: 'p', path: '/p' } });
const started = (mode) => ({ id: `t-${mode}`, title: 'Started', messages: [{ role: 'user', text: 'go' }], mode, folder: { name: 'p', path: '/p' } });

test('the composer shows the product by name: pills, chip, the line, three examples, the status bar', () => {
  const app = fakeApp({ tasks: [empty()], current: 'empty', mode: 'coding' });
  renderMode(app);
  assert.equal(nodes['#mode-chip-label'].textContent, 'Code');
  assert.equal(nodes['#mode-chip'].dataset.mode, 'coding');
  assert.match(nodes['#mode-chip'].getAttribute('aria-label'), /^Product: ScaleMax Code\./);
  assert.deepEqual(pills.map((pill) => [pill.textContent, pill.getAttribute('aria-pressed'), pill.disabled]),
    [['ScaleMax Cowork', 'false', false], ['ScaleMax Code', 'true', false]]);
  assert.match(nodes['#mode-note'].textContent, /^Code is a coding agent/);
  assert.equal(nodes['#statusbar-mode'].textContent, 'ScaleMax Code');
  const examples = nodes['#tag-row'].children;
  assert.equal(examples.length, 3);
  assert.equal(examples[0].textContent, 'Fix a bug');
  assert.equal(modeExamplePrompt(app, examples[0].dataset.example), 'Find and fix this bug, then run the tests: ');
  // Cowork has its own.
  app.settings.mode = 'working';
  renderMode(app);
  assert.equal(nodes['#tag-row'].children[0].textContent, 'Research and cite');
  assert.match(nodes['#mode-note'].textContent, /^Cowork does everyday work/);
  assert.equal(modeExamplePrompt(app, 9), '');
});

test('an empty task changes product; a task with messages keeps its own and offers a new task instead', async () => {
  const app = fakeApp({ tasks: [empty(), started('coding')], current: 'empty', mode: 'working' });
  assert.equal(await setMode(app, 'coding'), 'coding');
  assert.equal(app.settings.mode, 'coding');
  assert.deepEqual(app.persisted, [['settings', 'coding']]);
  assert.match(app.toasts.at(-1), /^ScaleMax Code:/);
  // A task with messages: its product shows, whatever the window had, and a switch is refused.
  app.currentTaskId = 't-coding';
  app.settings.mode = 'working';
  assert.equal(shownMode(app), 'coding');
  assert.equal(await setMode(app, 'working'), 'coding');
  assert.equal(app.tasks[1].mode, 'coding');
  assert.match(app.toasts.at(-1), /This task stays in ScaleMax Code\. Choose "New task in Cowork"/);
  renderMode(app);
  assert.equal(nodes['#mode-chip-label'].textContent, 'Code');
  assert.ok(pills.every((pill) => pill.disabled));
  // The menu: its product checked, "New task in Cowork" in place of the other one.
  renderModeMenu(app);
  const [title, cowork, code, ...rest] = nodes['#mode-menu'].children;
  assert.equal(title.textContent, 'Product');
  assert.deepEqual([code.dataset.mode, code.getAttribute('aria-checked')], ['coding', 'true']);
  assert.equal(cowork.dataset.newTaskMode, 'working');
  assert.match(text(cowork), /New task in Cowork/);
  assert.match(rest.map(text).join(' '), /This task stays in ScaleMax Code/);
  // Choosing it starts a task in the same folder, in Cowork.
  const task = await newTaskInMode(app, 'working');
  assert.equal(task.folder.path, '/p');
  assert.equal(app.currentTaskId, task.id);
  assert.equal(app.settings.mode, 'working');
  assert.equal(shownMode(app), 'working');
  assert.equal(app.toasts.at(-1), 'New task in ScaleMax Cowork');
  // Refused (unsaved files): the window's product is put back.
  app.newTask = () => null;
  app.currentTaskId = 't-coding';
  app.settings.mode = 'coding';
  assert.equal(await newTaskInMode(app, 'working'), null);
  assert.equal(app.settings.mode, 'coding');
});

test('selecting a task makes its product the window\'s; an empty one leaves it; old tasks take the window\'s', () => {
  const legacy = { id: 'old', title: 'Old', messages: [{ role: 'user', text: 'hi' }] };
  const automationTask = { id: 'auto', title: 'Automation · x', messages: [{ role: 'user', text: 'run' }], automationId: 'a1' };
  const app = fakeApp({ tasks: [empty(), started('coding'), legacy, automationTask], current: 'empty', mode: 'working',
    automations: [{ id: 'a1', mode: 'coding' }] });
  assert.equal(followTaskMode(app, app.tasks[0]), false);
  assert.equal(followTaskMode(app, app.tasks[1]), true);
  assert.equal(app.settings.mode, 'coding');
  assert.deepEqual(app.persisted, [['settings', 'coding']]);
  assert.equal(followTaskMode(app, app.tasks[1]), false, 'nothing to save the second time');
  assert.equal(taskModeFor(app, legacy), 'coding', 'a task without a product takes the window\'s');
  app.settings.mode = 'working';
  assert.equal(taskModeFor(app, automationTask), 'coding', 'an automation\'s task takes its automation\'s');
  // An empty task (rewound to its first message) carries no product of its own.
  assert.equal(taskModeFor(app, { id: 'r', title: 'r', messages: [], mode: 'coding' }), 'working');
});

test('/mode code and /mode cowork switch the product; the old words still work; a started task opens the menu', async () => {
  const app = fakeApp({ tasks: [empty(), started('working')], current: 'empty', mode: 'working' });
  const send = async (value) => {
    nodes['#chat-input'].value = value;
    return runSlashCommand(app, value);
  };
  assert.deepEqual(await send('/mode code'), { handled: true });
  assert.equal(app.settings.mode, 'coding');
  assert.equal(nodes['#chat-input'].value, '', 'never sent');
  await send('/mode cowork');
  assert.equal(app.settings.mode, 'working');
  await send('/mode Coding');
  assert.equal(app.settings.mode, 'coding');
  await send('/mode working');
  assert.equal(app.settings.mode, 'working');
  nodes['#mode-chip'].clicked = 0;
  await send('/mode');
  assert.equal(nodes['#mode-chip'].clicked, 1, 'the menu opens');
  assert.equal(app.toasts.at(-1), 'Type /mode code or /mode cowork (ScaleMax Code or ScaleMax Cowork)');
  // A task with messages keeps its product: the menu with "New task in Code" opens instead.
  app.currentTaskId = 't-working';
  await send('/mode code');
  assert.equal(app.settings.mode, 'working');
  assert.equal(app.tasks[1].mode, 'working');
  assert.equal(nodes['#mode-chip'].clicked, 2);
  assert.match(app.toasts.at(-1), /stays in ScaleMax Cowork/);
});
