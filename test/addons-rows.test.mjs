// The rows of Add-ons (src/addons-rows.js) for somebody at the keyboard, and what a server that lacks its
// program says (src/mcp-ui.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
globalThis.Event = class { constructor(type) { this.type = type; } };
FakeElement.prototype.getClientRects = function rects() { return this.away ? [] : [1]; };
const { bindRowKeys, hintCut, redraw, rowNode, buttonNode, switchNode } = await import('../src/addons-rows.js');
const { missingCommandHint } = await import('../src/mcp-ui.js');

const opened = [];
const row = (name, away = false) => {
  const node = rowNode({ key: name, name, line: `What ${name} does`, end: [buttonNode({ label: 'Connect', key: `${name}:main` })], onOpen: () => opened.push(name) });
  node.querySelector('.addon-name').away = away;
  return node;
};
const scope = new FakeElement();
const field = new FakeElement('input');
body.append(field, scope);
scope.append(row('Gmail'), row('Hidden', true), row('Notion'), row('Stripe'));
bindRowKeys(scope, field);
const name = (at) => scope.children[at].querySelector('.addon-name');
const key = (node, options) => { let stopped = false; node.fire('keydown', { target: node, preventDefault: () => { stopped = true; }, stopPropagation() {}, ...options }); return stopped; };
const press = (node, pressed) => { let stopped = false; scope.fire('keydown', { target: node, key: pressed, preventDefault: () => { stopped = true; } }); return stopped; };

test('arrows go from name to name, past what is not shown, and back to the search field', () => {
  name(0).focus();
  press(name(0), 'ArrowDown');
  assert.equal(document.activeElement, name(2));
  press(name(2), 'End');
  assert.equal(document.activeElement, name(3));
  press(name(3), 'ArrowDown');
  assert.equal(document.activeElement, name(3), 'the last one stays');
  press(name(3), 'Home');
  assert.equal(document.activeElement, name(0));
  press(name(0), 'ArrowUp');
  assert.equal(document.activeElement, field);
  const button = scope.children[0].querySelector('.button');
  assert.equal(press(button, 'ArrowDown'), false, 'a button in a row keeps its keys');
});

test('in the search field: arrow down to the first row, Enter opens it, Escape empties the field', () => {
  key(field, { key: 'ArrowDown' });
  assert.equal(document.activeElement, name(0));
  assert.equal(key(field, { key: 'Enter' }), false, 'nothing typed, nothing opened');
  field.value = 'g';
  key(field, { key: 'Enter' });
  assert.deepEqual(opened, ['Gmail']);
  let told = 0;
  field.dispatchEvent = () => { told += 1; };
  assert.equal(key(field, { key: 'Escape' }), true);
  assert.deepEqual([field.value, told], ['', 1]);
  assert.equal(key(field, { key: 'Escape' }), false, 'an empty field leaves Escape alone');
});

test('a cut name or line has a hint with all of it, one that can be read has none', () => {
  const node = scope.children[0];
  node.querySelector('.addon-line').scrollWidth = 400;
  node.querySelector('.addon-line').clientWidth = 200;
  hintCut({ target: node.querySelector('.addon-end') });
  assert.equal(node.querySelector('.addon-line').title, 'What Gmail does');
  assert.equal(name(0).title, '');
  node.querySelector('.addon-line').clientWidth = 400;
  hintCut({ target: name(0) });
  assert.equal(node.querySelector('.addon-line').title, '');
});

test('a list drawn again keeps the keyboard on the same control', () => {
  scope.children[2].querySelector('.button').focus();
  redraw(scope, [row('Gmail'), row('Notion')]);
  assert.equal(document.activeElement, scope.children[1].querySelector('.button'));
});

test('a switch that waits for its answer does nothing twice and keeps the keyboard', () => {
  let pressed = 0;
  const draw = (busy) => redraw(scope, [rowNode({ key: 'Gmail', name: 'Gmail', end: [switchNode({ label: 'Chats may use Gmail', key: 'Gmail:switch', busy, onClick: () => { pressed += 1; } })], onOpen() {} })]);
  draw(false);
  scope.querySelector('.switch').focus();
  scope.querySelector('.switch').click();
  draw(true);
  scope.querySelector('.switch').click();
  assert.equal(pressed, 1);
  assert.equal(document.activeElement, scope.querySelector('.switch'));
  assert.equal(scope.querySelector('.switch').getAttribute('aria-disabled'), 'true');
  draw(false);
  assert.equal(document.activeElement, scope.querySelector('.switch'));
});

test('a known server without its program says how to get it on this system', () => {
  assert.equal(missingCommandHint('Command not found: npx', 'win32'), ' Install Node.js (winget install OpenJS.NodeJS.LTS) and choose Test.');
  assert.equal(missingCommandHint('Command not found: uvx', 'darwin'), ' Install uv (brew install uv) and choose Test.');
  assert.equal(missingCommandHint('Command not found: npx', 'linux'), ' Install Node.js and choose Test.');
  assert.equal(missingCommandHint('The server did not answer', 'win32'), '');
});
