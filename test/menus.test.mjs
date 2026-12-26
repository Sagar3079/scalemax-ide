// One rule for every menu (src/menus.js): pressed again its button closes it, Escape closes it, and it
// never stays open over another page or another chat. The find bar belongs to its chat the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom({ width: 1000, height: 700 });
const plain = FakeElement.prototype.matches;
Object.assign(FakeElement.prototype, {
  matches(selector) { return selector === ':popover-open' ? this.shown === true : plain.call(this, selector); },
  showPopover() { this.shown = true; this.fire('toggle', { newState: 'open' }); },
  hidePopover() { this.fire('beforetoggle', { newState: 'closed' }); this.shown = false; this.fire('toggle', { newState: 'closed' }); },
  checkVisibility() { for (let node = this; node; node = node.parentElement) if (node.hidden || (node.attributes.has('popover') && !node.shown)) return false; return true; },
  before(node) { const list = this.parentElement; list.put(list.childNodes.indexOf(this), [node]); },
  select() {},
});
Object.defineProperty(FakeElement.prototype, 'childElementCount', { get() { return this.children.length; } });
const heard = {};
document.addEventListener = (type, listener) => { (heard[type] ||= []).push(listener); };
document.getSelection = () => null;
document.createTreeWalker = () => ({ nextNode: () => null });
globalThis.NodeFilter = { SHOW_TEXT: 4 };
globalThis.MutationObserver = class { observe() {} disconnect() {} };
const tell = (type, detail) => {
  const event = { type, detail, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, stopPropagation() {} };
  for (const listener of heard[type] || []) listener(event);
  return event;
};
const add = (id, tag = 'div', attributes = {}) => {
  const node = new FakeElement(tag);
  node.id = id;
  node.rect = { left: 100, top: 300, width: 80, height: 28 };
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  body.append(node);
  return node;
};

const { bindMenus, closeMenus, giveFocus, onCloseMenus, pressCloses, whileOff } = await import('../src/menus.js');
const { bindPopover } = await import('../src/composer-ui.js');
const { openMenu } = await import('../src/file-menu.js');
const { bindTaskList, openTaskMenu } = await import('../src/task-menu-ui.js');
const { bindFind, openFind } = await import('../src/find-ui.js');

const app = { currentTaskId: 'a', tasks: [], showToast() {} };
bindMenus(app);

const menu = add('model-menu', 'div', { popover: '' });
menu.append(new FakeElement('button'));
const button = add('model-button', 'button', { 'aria-controls': 'model-menu' });
bindPopover('#model-menu', '#model-button', 'start', () => {});
// A press of the mouse: the browser puts an open menu away as it goes up, then the click comes.
const press = (node, shut = () => {}) => {
  node.fire('pointerdown');
  shut();
  node.fire('click', { detail: 1 });
};

test('pressing the button of an open menu closes it, and it stays closed', () => {
  press(button);
  assert.equal(menu.shown, true);
  press(button, () => menu.hidePopover());
  assert.equal(menu.shown, false);
  press(button);
  assert.equal(menu.shown, true, 'the next press opens it');
  // With the keyboard, and from code, there is no press before the click.
  button.fire('click', { detail: 0 });
  assert.equal(menu.shown, false);
  button.fire('click', { detail: 0 });
  assert.equal(menu.shown, true);
  // A menu that opened from this one hangs on the same button.
  menu.hidePopover();
  const quick = add('addons-quick', 'div', { popover: 'auto' });
  quick.dataset.button = 'model-button';
  quick.showPopover();
  press(button, () => quick.hidePopover());
  assert.equal(menu.shown, false);
  quick.remove();
});

test('a press that ended somewhere else does not hold the next one back', () => {
  const other = add('other', 'button');
  const closed = pressCloses(other, () => true);
  other.fire('pointerdown');
  assert.equal(closed({ detail: 0 }), false, 'Enter');
  assert.equal(closed({ detail: 1 }), false, 'the mark is used up');
  other.remove();
});

test('another page or another chat: every menu is put away', () => {
  let own = 0;
  onCloseMenus(() => { own += 1; });
  const hint = add('tip', 'div', { popover: 'manual' });
  hint.showPopover();
  menu.showPopover();
  tell('scalemax:tabs', { open: ['a'], active: 'a' });
  assert.equal(menu.shown, true, 'the same chat: the strip was only drawn again');
  tell('scalemax:tabs', { open: ['a', 'b'], active: 'b' });
  assert.deepEqual([menu.shown, own], [false, 1]);
  menu.showPopover();
  tell('scalemax:view', 'home');
  assert.deepEqual([menu.shown, own], [false, 2]);
  assert.equal(hint.shown, true, 'a hint is not a menu');
  hint.remove();
});

test('a menu of our own: the press that closes it does not open it again', async () => {
  const more = add('changes-more', 'button');
  const open = () => openMenu({ anchor: more, items: [{ label: 'Commit…', run() {} }], label: 'More' });
  const shown = () => body.querySelectorAll('.file-menu').length;
  open();
  assert.equal(shown(), 1);
  const gone = {};
  window.addEventListener = (type, listener) => { gone[type] = listener; };
  for (const listener of heard.pointerdown) listener({ target: more });
  assert.equal(shown(), 0);
  open();
  assert.equal(shown(), 0, 'the click of that press');
  // The press is over: a click that never came holds nothing back.
  gone.pointerup();
  await new Promise((resolve) => setTimeout(resolve, 5));
  open();
  assert.equal(shown(), 1);
  closeMenus();
  assert.equal(shown(), 0);
  window.addEventListener = () => {};
  more.remove();
});

test('the menu of a chat on Home closes with Escape wherever the keyboard is, and with the page', () => {
  const list = add('tasks-list');
  bindTaskList(app);
  app.tasks = [{ id: 'a', title: 'Shop', messages: [{ role: 'user', text: 'x' }] }];
  const spot = { left: 10, right: 10, top: 10, bottom: 10 };
  openTaskMenu(app, 'a', spot);
  const node = body.querySelector('#task-menu');
  assert.equal(node.shown, true);
  document.activeElement = list;
  assert.equal(tell('keydown').defaultPrevented, false, 'any other key');
  const escape = { key: 'Escape', defaultPrevented: false, preventDefault() { escape.defaultPrevented = true; }, stopPropagation() {} };
  for (const listener of heard.keydown) listener(escape);
  assert.deepEqual([node.shown, escape.defaultPrevented], [false, true]);
  openTaskMenu(app, 'a', spot);
  tell('scalemax:view', 'settings');
  assert.equal(node.shown, false);
});

test('the find bar goes with its chat, and says when there is nothing to look through', () => {
  const page = add('chat-page');
  const thread = new FakeElement('div');
  thread.id = 'chat-messages';
  page.append(thread);
  add('chat-input', 'textarea');
  bindFind({ currentTaskId: 'b' });
  assert.equal(tell('scalemax:find').defaultPrevented, false, 'an empty chat: the key is free for the search of all chats');
  thread.clientHeight = 400;
  thread.append(new FakeElement('p'));
  assert.equal(tell('scalemax:find').defaultPrevented, true);
  const bar = body.querySelector('.chat-find');
  assert.equal(bar.hidden, false);
  tell('scalemax:view', 'home');
  tell('scalemax:view', 'chat');
  assert.equal(bar.hidden, false, 'Home and back: still its chat');
  const elsewhere = add('elsewhere', 'button');
  document.activeElement = elsewhere;
  tell('scalemax:tabs', { open: ['b', 'c'], active: 'c' });
  assert.equal(bar.hidden, true);
  assert.equal(document.activeElement, elsewhere, 'the keyboard stays where the user put it');
  openFind();
  assert.equal(document.activeElement, bar.querySelector('.chat-find-input'));
  tell('scalemax:tabs', { open: ['b', 'c'], active: 'b' });
  assert.equal(document.activeElement, elsewhere, 'back where it was, never in a bar that is gone');
});

test('the keyboard: an entry of a closed menu stands for the menu\'s button; a button that waits gets it back', async () => {
  const entry = menu.children[0];
  assert.equal(giveFocus(entry), true);
  assert.equal(document.activeElement, button);
  const gone = new FakeElement('button');
  assert.equal(giveFocus(gone), false, 'not on the page');
  assert.equal(giveFocus(gone, button), true);
  button.focus();
  await whileOff(button, async () => { assert.equal(button.disabled, true); document.activeElement = body; });
  assert.deepEqual([button.disabled, document.activeElement], [false, button]);
  await whileOff(button, async () => { document.activeElement = menu; menu.shown = true; });
  assert.equal(document.activeElement, menu, 'not taken from where the user went meanwhile');
  menu.shown = false;
});
