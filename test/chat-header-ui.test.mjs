import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// The chat's header and the Usage tab in a small stand-in page: what is written, when, and what is
// left alone. Widths are given by hand; the pictures of the real page are taken on the build server.

let writes = 0;
class Node {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), nodes: [], attributes: {}, dataset: {}, style: {}, listeners: {}, hidden: false, id: '', value: '', type: '', parent: null, _class: new Set(), _text: '', _title: '' });
  }
  get className() { return [...this._class].join(' '); }
  set className(value) { this._class = new Set(value.split(/\s+/).filter(Boolean)); }
  get classList() { return { contains: (name) => this._class.has(name), toggle: (name, on) => { if (on) this._class.add(name); else this._class.delete(name); } }; }
  get textContent() { return this.nodes.length ? this.nodes.map((node) => node.textContent).join('') : this._text; }
  set textContent(value) { writes += 1; this.nodes = []; this._text = String(value); }
  get title() { return this._title; }
  set title(value) { writes += 1; this._title = value; }
  get firstChild() { return this.nodes[0] || null; }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.nodes.push(node); } }
  replaceChildren(...nodes) { writes += 1; this.nodes = []; this._text = ''; this.append(...nodes); }
  setAttribute(name, value) { writes += 1; this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  dispatch(type, event = {}) { for (const listener of this.listeners[type] || []) listener({ type, preventDefault() {}, stopPropagation() {}, ...event }); }
  contains(node) { for (let up = node; up; up = up.parent) if (up === this) return true; return false; }
  focus() { document.activeElement = this; }
  select() {}
  is(selector) { return selector.startsWith('#') ? this.id === selector.slice(1) : selector.startsWith('.') ? this._class.has(selector.slice(1)) : this.tagName === selector.toUpperCase(); }
  all(selector) { return this.nodes.flatMap((node) => [...(node.is(selector) ? [node] : []), ...node.all(selector)]); }
  querySelector(selector) { return this.all(selector)[0] || null; }
}
const page = new Node('body');
const documentListeners = {};
globalThis.document = {
  activeElement: null, hasFocus: () => true, createElement: (tag) => new Node(tag),
  querySelector: (selector) => page.querySelector(selector),
  addEventListener: (type, listener) => { (documentListeners[type] ||= []).push(listener); },
};
const make = (tag, id, parent = page, hidden = false) => { const node = new Node(tag); Object.assign(node, { id, hidden }); parent.append(node); return node; };
const header = make('header', 'chat-header');
make('span', 'chat-crumb', header);
const button = make('button', 'chat-meter', header, true);
make('span', 'chat-meter-figures', button, true);
make('span', 'context-meter-label', make('span', 'context-meter', button, true));
make('span', 'price-meter', button, true);
make('input', 'chat-input');
const panel = make('aside', 'side-panel', page, true);
const usage = make('section', 'usage-tab', panel);

const ui = await import('../src/chat-header-ui.js');
const { noteMeter, paintFigures } = await import('../src/meter-ui.js');
const { drawUsage } = await import('../src/usage-tab.js');
const side = (open) => { panel.hidden = !open; for (const listener of documentListeners['scalemax:side'] || []) listener({}); };

const metrics = { model: 'm', usage: { inputTokens: 60_000, outputTokens: 2000 }, tps: 48.2, contextTokens: 62_000, officialNanoUsd: 840_000_000, officialStatus: 'priced' };
const task = { id: 't1', title: 'Add a search box to the shop', messages: [{ role: 'user', text: 'x' }, { role: 'assistant', text: 'ok', metrics, elapsedMs: 38_000 }] };
const other = { id: 't2', title: 'Other', messages: [{ role: 'user', text: 'x' }] };
const saved = [];
let running = null;
const app = {
  tasks: [task, other], currentTaskId: 't1', costPanelTaskId: '', settings: {}, provider: { kind: 'scalemax', model: 'm' }, providerCatalog: [{ id: 'm', displayName: 'Model M', contextWindow: 1_000_000 }],
  workspace: { root: '/me/my-shop', branch: 'main' },
  currentTask() { return this.tasks.find((item) => item.id === this.currentTaskId); },
  currentReply: () => running,
  taskFolderShown: () => ({ name: 'my-shop', path: '/me/my-shop' }),
  openSide(tab) { assert.equal(tab, 'usage'); side(true); },
  closeSide() { side(false); },
  persist: (key) => saved.push(key),
  renderTasks: () => saved.push('list'),
};
const text = (selector) => page.querySelector(selector)?.textContent;
const event = (extra) => ({ phase: 'meter', tps: null, writing: true, context: 62_000, limit: 400_000, window: 1_000_000, official: 1_000_000, ...extra });
ui.bindChatHeader(app);
after(() => { running = null; panel.hidden = true; paintFigures(app); });

test('the header says the name, the folder and three plain figures, with a name for screen readers', () => {
  ui.renderChatCrumb(app);
  assert.equal(text('.chat-crumb-title'), 'Add a search box to the shop');
  assert.equal(text('.chat-crumb-folder'), 'my-shop');
  assert.equal(page.querySelector('.chat-crumb-folder').title, '/me/my-shop · Branch main');
  assert.deepEqual([text('#chat-meter-figures'), text('#context-meter'), text('#price-meter')], ['48 tokens/s', '62k of 400k context', '$0.84 at official price']);
  assert.equal(button.hidden, false);
  assert.equal(button.getAttribute('aria-label'), 'Usage of this chat: 48 tokens a second, 62k of 400k context, $0.84 at official price');
  assert.ok(page.querySelector('#chat-meter-figures').classList.contains('is-quiet'), 'the speed is that of an ended reply');
  // The same again writes nothing.
  const before = writes;
  ui.renderChatCrumb(app);
  ui.renderContextMeter(app);
  assert.equal(writes, before);
});

test('while a reply works only the figure that changed is written, in a slot that never gets narrower', () => {
  running = { kind: 'chat', requestId: 'r', taskId: 't1', startedAt: Date.now() };
  noteMeter(app, running, event({ tps: 102 }));
  paintFigures(app);
  assert.equal(button.getAttribute('aria-label'), 'Usage of this chat');
  const speed = page.querySelector('#chat-meter-figures').querySelector('.context-meter-figure');
  const before = writes;
  running.meter.tps = 97;
  paintFigures(app);
  assert.equal(speed.textContent, '97');
  assert.equal(speed.dataset.room, '000', 'the room of "102" stays');
  assert.equal(writes, before + 1, 'one text, and no new name to read out');
  assert.equal(text('#price-meter'), '$0.84 at official price');
  running = null;
  ui.renderContextMeter(app);
  assert.equal(speed.dataset.room, '00', 'at rest the figure stands as it is');
});

test('another chat: its own figures, or no button at all', () => {
  app.currentTaskId = 't2';
  ui.renderChatCrumb(app);
  assert.equal(text('.chat-crumb-title'), 'Other');
  assert.equal(button.hidden, true);
  app.currentTaskId = 't1';
  ui.renderChatCrumb(app);
  assert.equal(button.hidden, false);
});

test('the name is a field after a click: Enter saves, Escape does not, an empty name is no name', () => {
  const rename = (key, value) => {
    page.querySelector('.chat-crumb-title').dispatch('click');
    const input = page.querySelector('.chat-crumb-name');
    assert.equal(document.activeElement, input);
    // Drawn again meanwhile (a step of a reply): the field stays.
    ui.renderChatCrumb(app);
    assert.equal(page.querySelector('.chat-crumb-name'), input);
    input.value = value;
    input.dispatch('keydown', { key });
    assert.equal(document.activeElement, page.querySelector('.chat-crumb-title'));
  };
  rename('Escape', 'Nothing');
  rename('Enter', '   ');
  assert.equal(task.title, 'Add a search box to the shop');
  assert.deepEqual(saved, []);
  rename('Enter', '  Search   box ');
  assert.deepEqual([task.title, task.named, text('.chat-crumb-title')], ['Search box', true, 'Search box']);
  assert.deepEqual(saved, ['tasks', 'list']);
  // Another chat opens while the field is there: what was typed is the name of the first one.
  page.querySelector('.chat-crumb-title').dispatch('click');
  page.querySelector('.chat-crumb-name').value = 'Typed';
  app.currentTaskId = 't2';
  ui.renderChatCrumb(app);
  assert.deepEqual([task.title, other.title, text('.chat-crumb-title')], ['Typed', 'Other', 'Other']);
  app.currentTaskId = 't1';
  ui.renderChatCrumb(app);
});

test('short of room things leave in order: "at official price", "context", speed, then the title shortens, the folder goes to the tray, then the context', () => {
  // A header of `width`: the figures take what they take; of what is left the folder gives way first, down
  // to its least, then the name.
  const chat = make('main', 'chat-page');
  chat.className = 'chat-page';
  const fit = (width, name = 200, place = 60) => {
    const row = new Node('header');
    const title = new Node('button');
    title.className = 'chat-crumb-title';
    const folder = new Node('span');
    folder.className = 'chat-crumb-folder';
    row.append(title, folder);
    const step = () => Number(row.dataset.fit);
    const fixed = () => 100 + 60 + (step() < 5 ? 70 : 0) + (step() < 3 ? 100 : 0) + (step() < 2 ? 50 : 0) + (step() < 1 ? 100 : 0);
    const least = () => (step() < 4 ? Number.parseInt(folder.style.minWidth, 10) : 0);
    const define = (node, name_, get) => Object.defineProperty(node, name_, { get });
    const folderWidth = () => (step() < 4 ? Math.max(least(), Math.min(place, width - fixed() - name)) : 0);
    define(row, 'clientWidth', () => width);
    define(row, 'scrollWidth', () => Math.max(width, fixed() + least()));
    define(title, 'scrollWidth', () => name);
    define(title, 'clientWidth', () => Math.max(0, Math.min(name, width - fixed() - folderWidth())));
    define(folder, 'scrollWidth', () => (step() < 4 ? place : 0));
    define(folder, 'clientWidth', folderWidth);
    title.textContent = 'x'.repeat(name);
    const answer = [ui.fitHeader(row), title.style.minWidth, title.title];
    fit.folder = folderWidth();
    fit.inTray = chat.classList.contains('folder-in-tray');
    return answer;
  };
  const hint = (...args) => fit(...args)[2];
  const walk = [760, 740, 700, 600, 500, 380, 360, 300, 260].map((width) => [fit(width)[0], fit.folder, fit.inTray]);
  assert.deepEqual(walk, [[0, 60, false], [0, 60, false], [1, 60, false], [2, 60, false], [3, 60, false], [3, 60, false], [4, 0, true], [5, 0, true], [5, 0, true]]);
  // A name of 1,000 px does not drive the others out: 320 px are enough for it.
  assert.deepEqual(fit(900, 1000).slice(0, 2), [0, '80px']);
  assert.deepEqual(fit(800, 40).slice(0, 2), [0, '40px'], 'and a short one keeps no empty room');
  // Both long, in a wide window: each is cut, none goes.
  assert.equal(fit(1262, 700, 600)[0], 0);
  assert.ok(fit.folder >= 80 && !fit.inTray, `the folder keeps ${fit.folder}`);
  assert.equal(fit(900, 700, 600)[0], 0);
  assert.equal(fit.folder, 80);
  assert.deepEqual([hint(800, 40), hint(420, 200)], ['Rename', `Rename "${'x'.repeat(200)}"`], 'the hint has the whole name only where it is cut');
  // While the name is written the folder stays where it was.
  fit(300);
  const naming = new Node('header');
  const box = new Node('input');
  box.className = 'chat-crumb-name';
  naming.append(box);
  Object.defineProperty(naming, 'clientWidth', { get: () => 900 });
  Object.defineProperty(naming, 'scrollWidth', { get: () => 900 });
  Object.defineProperty(box, 'clientWidth', { get: () => 320 });
  ui.fitHeader(naming);
  assert.equal(chat.classList.contains('folder-in-tray'), true);
  assert.equal(ui.fitHeader(new Node('header')), null, 'nothing is measured while the chat is not on screen');
});

test('the field for a new name gets its room first', () => {
  const fit = (width) => {
    const row = new Node('header');
    const field = new Node('input');
    field.className = 'chat-crumb-name';
    row.append(field);
    const step = () => Number(row.dataset.fit);
    Object.defineProperty(row, 'clientWidth', { get: () => width });
    Object.defineProperty(row, 'scrollWidth', { get: () => width });
    Object.defineProperty(field, 'clientWidth', { get: () => Math.min(320, width - 580 + (step() >= 1 ? 100 : 0) + (step() >= 2 ? 50 : 0) + (step() >= 3 ? 93 : 0) + (step() >= 5 ? 96 : 0)) });
    return ui.fitHeader(row);
  };
  assert.deepEqual([900, 740, 640, 582, 500].map(fit), [0, 1, 2, 3, 5]);
});

test('Usage writes its table only while it is on screen, and one text when one figure changes', () => {
  assert.equal(usage.nodes.length, 0, 'closed: nothing was built');
  button.dispatch('click');
  assert.deepEqual(usage.all('h3').map((node) => node.textContent), ['Context62k of 400k', 'Official API priceModel M', 'This reply']);
  const table = usage.querySelector('table');
  assert.deepEqual(table.querySelector('thead').all('th').map((cell) => [cell.textContent, cell.getAttribute('scope'), cell.nodes[0].className]), [['Kind', 'col', 'sr-only'], ['Tokens', 'col', 'sr-only'], ['Price', 'col', 'sr-only']]);
  assert.deepEqual(table.querySelector('tbody').all('tr').map((row) => row.nodes.map((cell) => cell.textContent)), [['New input', '60k', ''], ['Output', '2k', ''], ['This chat', '62k', '$0.84']]);
  assert.deepEqual(table.querySelector('tbody').all('th').map((cell) => cell.getAttribute('scope')), ['row', 'row', 'row']);
  const bar = usage.querySelector('.usage-bar');
  assert.deepEqual([bar.getAttribute('role'), bar.getAttribute('aria-valuetext'), bar.nodes[0].style.width], ['meter', '62k of 400k', '15.5%']);
  running = { kind: 'chat', requestId: 'u', taskId: 't1', startedAt: Date.now() };
  noteMeter(app, running, event({ tps: 50 }));
  paintFigures(app);
  const live = usage.querySelector('table');
  running.meter.official = 50_000_000;
  paintFigures(app);
  assert.equal(usage.querySelector('table'), live, 'the table stays, its texts change');
  assert.equal(live.all('tr').at(-1).textContent, 'This chat62k$0.89');
  running = null;
  side(false);
});

test('a chat without figures says so in one line', () => {
  app.currentTaskId = 't2';
  side(true);
  assert.equal(usage.textContent, 'Figures appear here after the first reply.');
  app.currentTaskId = 't1';
  side(false);
});

test('a chat of pictures says why there is nothing', () => {
  const pictures = { id: 't3', title: 'Pictures', messages: [{ role: 'user', text: 'x' }, { role: 'assistant', text: '1 image', media: [{ id: 'm' }], elapsedMs: 9000 }] };
  app.tasks.push(pictures);
  app.currentTaskId = 't3';
  side(true);
  assert.equal(usage.textContent, 'Pictures and videos are not counted here.');
  // A chat of an earlier version, with words only: nothing about pictures.
  app.tasks.push({ id: 't4', title: 'ping', messages: [{ role: 'user', text: 'ping' }, { role: 'assistant', text: 'pong' }] });
  app.currentTaskId = 't4';
  side(false);
  side(true);
  assert.equal(usage.textContent, 'No figures were kept for the replies in this chat. New replies are counted.');
  app.currentTaskId = 't1';
  side(false);
});

test('the figures open Usage and close it again, and say which', () => {
  assert.deepEqual([button.getAttribute('aria-expanded'), button.title], ['false', 'Show usage']);
  button.dispatch('click');
  assert.deepEqual([panel.hidden, button.getAttribute('aria-expanded'), button.title], [false, 'true', 'Hide usage']);
  button.dispatch('click');
  assert.deepEqual([panel.hidden, button.getAttribute('aria-expanded'), button.title], [true, 'false', 'Show usage']);
});

test('a name that is cut has the whole of it as its hint, one that fits has none', () => {
  const root = new Node('section');
  const row = (label) => ({ key: label, label, cells: ['1k'], hints: ['1,000 tokens'] });
  const parts = (label) => [{ key: 'models', head: 'By model', columns: ['Model', 'Tokens'], rows: [row(label)], notes: [] }];
  let room = 300;
  const scroll = Object.getOwnPropertyDescriptor(Node.prototype, 'scrollWidth');
  Object.defineProperty(Node.prototype, 'scrollWidth', { configurable: true, get() { return this.textContent.length * 7; } });
  Object.defineProperty(Node.prototype, 'clientWidth', { configurable: true, get() { return room; } });
  try {
    const name = 'a-model-with-a-long-name';
    drawUsage(root, parts(name));
    const label = root.querySelector('tbody').querySelector('th');
    assert.equal(label.title, '');
    assert.equal(root.querySelector('td').title, '1,000 tokens');
    room = 100;
    drawUsage(root, parts(name));
    assert.equal(label.title, name);
    const before = writes;
    drawUsage(root, parts(name));
    assert.equal(writes, before);
  } finally {
    if (scroll) Object.defineProperty(Node.prototype, 'scrollWidth', scroll); else delete Node.prototype.scrollWidth;
    delete Node.prototype.clientWidth;
  }
});

test('/cost opens Usage; closing it any way ends it', () => {
  ui.showCostPanel(app);
  assert.deepEqual([panel.hidden, app.costPanelTaskId], [false, 't1']);
  ui.closeCostPanel(app);
  assert.deepEqual([panel.hidden, app.costPanelTaskId], [true, '']);
  ui.showCostPanel(app);
  side(false);
  assert.equal(app.costPanelTaskId, '', 'Escape in the message box has nothing left to close');
});

test('nothing here is read out by itself, and the script and the page agree', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const block = html.slice(html.indexOf('id="chat-meter"'), html.indexOf('id="export-menu"')) + html.slice(html.indexOf('id="usage-tab"'), html.indexOf('</aside>', html.indexOf('id="usage-tab"')));
  assert.doesNotMatch(block, /aria-live|role="status"|role="log"/);
  for (const id of ['chat-meter-figures', 'context-meter', 'context-meter-label', 'price-meter']) assert.ok(block.includes(`id="${id}"`), id);
  const css = fs.readFileSync(new URL('../src/meter.css', import.meta.url), 'utf8');
  assert.match(css, /\.chat-meter > span \{[^}]*tabular-nums/);
  assert.match(css, /\.context-meter-figure::before \{[^}]*attr\(data-room\)/);
  assert.equal((css.match(/--accent/g) || []).length, 2, 'the bar and the field of the name; no other violet');
});
