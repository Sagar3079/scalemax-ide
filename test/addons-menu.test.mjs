// "Add-ons" in the + menu (src/addons-ui.js): the add-ons of the chat on screen, switched for that chat
// only, and the rows of Add-ons > Tools. The page and the desktop app's bridge are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
globalThis.MutationObserver = class { observe() {} };
document.createElementNS = (_, tag) => new FakeElement(tag);
document.getElementById = (id) => body.querySelector(`#${id}`);
FakeElement.prototype.showPopover = function show() { this.shown = true; };
FakeElement.prototype.hidePopover = function hide() { this.shown = false; };
Object.defineProperty(FakeElement.prototype, 'firstChild', { get() { return this.childNodes[0] || null; } });
Object.defineProperty(FakeElement.prototype, 'parentNode', { get() { return this.parentElement; } });
const add = (id, parent = body, tag = 'div') => {
  const node = new FakeElement(tag);
  node.id = id;
  parent.append(node);
  return node;
};
const plus = add('attach-btn', body, 'button');
const menu = add('attach-menu');
const mount = add('addons-menu', menu);
mount.hidden = true;
const tabs = new FakeElement();
tabs.className = 'word-tabs';
add('view-connectors').append(tabs);
const list = add('tools-list');

let packs = [
  { id: 'documents', name: 'Documents', there: true, on: true, always: false, tools: 5, tokens: 1420 }, { id: 'computer', name: 'Computer', there: true, on: true, tools: 4, tokens: 414 },
  { id: 'gmail', name: 'Gmail', there: false, on: true }, { id: 'mcp:files', name: 'Filesystem', there: true, on: false },
];
const sent = [];
window.scalemaxAPI = { addOns: {
  list: async () => ({ ok: true, data: packs }), onChanged() {},
  set: async (input) => { sent.push(input); packs = packs.map((item) => (item.id === input.id ? { ...item, ...input } : item)); return { ok: true, data: true }; },
} };
const { bindAddOns } = await import('../src/addons-ui.js');
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const task = { id: 't1', messages: [{ role: 'assistant', text: 'x', addOns: [{ id: 'computer' }] }] };
const saved = [];
const views = [];
const app = { tasks: [task, { id: 't2', messages: [] }], currentTaskId: 't1', persist: async (key) => { saved.push(key); }, showToast() {}, showView: (...part) => views.push(part), switchView() {} };
bindAddOns(app);
await settle();
const quick = () => body.querySelector('#addons-quick');
const rows = () => quick().querySelectorAll('.addons-option').map((node) => [node.querySelector('.composer-menu-option-name').textContent, node.querySelector('.addons-option-state')?.textContent || '', node.getAttribute('aria-checked')]);

test('the + menu has the entry with how many are in use, and opens the list in its place', () => {
  assert.equal(mount.hidden, false);
  const entry = body.querySelector('#addons-open');
  assert.equal(entry.textContent, 'Add-ons1 in use');
  menu.shown = true;
  entry.click();
  assert.deepEqual([menu.shown, quick().shown], [false, true]);
  assert.deepEqual(rows(), [['Clipboard and apps', 'In use', 'true'], ['Documents', '', 'true'], ['Filesystem', '', 'false']], 'the switch says the rest');
  assert.equal(document.activeElement, quick().querySelector('.addons-option'), 'the keyboard goes along');
});

test('a switch counts for this chat only, is saved with it, and is taken back without a trace', async () => {
  const press = (id) => quick().querySelectorAll('[data-addon]').find((node) => node.dataset.addon === id).click();
  press('documents');
  await settle();
  assert.deepEqual(task.addOns, { off: ['documents'], on: [] });
  assert.deepEqual(rows().map((row) => row[0]), ['Clipboard and apps', 'Documents', 'Filesystem']);
  press('mcp:files');
  await settle();
  assert.deepEqual(task.addOns, { off: ['documents'], on: ['mcp:files'] });
  press('documents');
  press('mcp:files');
  await settle();
  assert.deepEqual(task.addOns, { off: ['mcp:files'], on: [] });
  assert.equal(app.tasks[1].addOns, undefined, 'the other chats keep theirs');
  assert.deepEqual(sent, [], 'nothing changes for all chats');
  assert.ok(saved.every((key) => key === 'tasks') && saved.length === 4);
});

test('arrows move through the list, Escape gives the focus back, the last row opens the page', () => {
  const all = quick().querySelectorAll('[data-addon]');
  all[0].focus();
  all[0].fire('keydown', { key: 'ArrowUp' });
  assert.equal(document.activeElement, all.at(-1));
  all.at(-1).fire('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement, all[0]);
  quick().fire('keydown', { key: 'Escape' });
  assert.deepEqual([quick().shown, document.activeElement], [false, plus]);
  all.at(-1).click();
  assert.deepEqual(views, [['add-ons', 'tools']]);
});

test('Tools: a row each with what it costs while in use; its switch counts for all chats', async () => {
  const text = (node) => [node.querySelector('.addon-name').textContent, node.querySelector('.addon-cost').textContent];
  assert.deepEqual(list.children.map(text), [['Documents', '1,420'], ['Clipboard and apps', '414'], ['Specs', '']]);
  const toggle = list.children[0].querySelector('.switch');
  toggle.fire('click', { currentTarget: toggle });
  await settle();
  assert.deepEqual(sent, [{ id: 'documents', on: false }]);
  assert.equal(list.children[0].querySelector('.switch').getAttribute('aria-checked'), 'false');
  assert.equal(list.children[2].querySelector('.switch').disabled, true, 'not known to main: nothing to switch');
});
