// The menus at a message (src/message-actions-ui.js) and those of the message box (src/composer-ui.js):
// what they hold, where they open and where the keyboard is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom({ width: 1000, height: 700 });
const plain = FakeElement.prototype.matches;
Object.assign(FakeElement.prototype, {
  matches(selector) { return selector === ':popover-open' ? this.shown === true : plain.call(this, selector); },
  showPopover() { this.shown = true; this.fire('toggle', { newState: 'open' }); },
  // As in Chromium: the menu is gone at once, its toggle event comes later.
  hidePopover() { this.fire('beforetoggle', { newState: 'closed' }); this.shown = false; late.push(() => this.fire('toggle', { newState: 'closed' })); },
});
const late = [];
const settle = () => { while (late.length) late.shift()(); };

const { renderReplyActions, replyFacts } = await import('../src/message-actions-ui.js');
const { bindComposerUi, renderFolderMenu } = await import('../src/composer-ui.js');

const chat = (messages) => ({ id: 't', title: 'Shop', messages, folder: { path: '/you/shop', name: 'shop' } });
const app = {
  tasks: [], replies: new Map(), compactingTasks: new Set(), automations: [], settings: { composerMode: 'chat', permission: 'basic' }, currentTaskId: 't', provider: { configured: true, model: 'a' },
  providerCatalog: [{ id: 'a', displayName: 'Model A' }, { id: 'b', displayName: 'Model B' }, { id: 'c', displayName: 'Model C', available: false }],
  workspace: { root: '/you/shop', recent: [{ path: '/you/site', name: 'site' }] }, showToast() {}, persist: async () => {}, currentTask: () => app.tasks[0], renderComposerHint() {},
};
const actionsOf = (messages) => {
  app.tasks = [chat(messages)];
  const row = renderReplyActions(app, app.tasks[0], messages.length - 1);
  body.append(row);
  return row;
};
const names = (menu) => menu.querySelectorAll('.composer-menu-option-name').map((node) => node.textContent);
const openList = () => body.querySelectorAll('.msg-menu').find((menu) => menu.shown);
const question = { role: 'user', text: 'q' };

test('under an answer: which model, how fast and how long, as far as it is known', () => {
  const line = (message) => replyFacts(app, { role: 'assistant', ...message }).map((node) => [node.className, node.textContent]);
  assert.deepEqual(line({ metrics: { model: 'b', tps: 71.4 }, elapsedMs: 12_300 }), [['msg-model', 'Model B'], ['msg-speed', '71 tokens/s'], ['msg-duration', '12 s']]);
  // Saved by an older version, or one word: no speed, and no empty place for one.
  assert.deepEqual(line({ metrics: { model: 'b' }, elapsedMs: 1900 }), [['msg-model', 'Model B'], ['msg-duration', '1.9 s']]);
  assert.deepEqual(line({}), []);
  assert.equal(replyFacts(app, { metrics: { tps: 71.4 } })[0].title, 'Average speed of this reply');
});

test('under an answer: four buttons, the rest under More', () => {
  const row = actionsOf([question, { role: 'assistant', text: 'a', elapsedMs: 5, metrics: { model: 'a' } }]);
  assert.deepEqual(row.querySelectorAll('.msg-icon').map((node) => node.dataset.action), ['copy', 'read', 'again', 'more']);
  row.querySelector('[data-action="more"]').click();
  assert.deepEqual(names(openList()), ['Try again with another model…', 'Copy for WhatsApp', 'New chat from here', 'Show tokens and price']);
  row.querySelector('[data-action="more"]').click();
  settle();
  assert.equal(openList(), undefined);
});

test('one list leads to the next: the keyboard stays in the second when the first is gone', () => {
  const row = actionsOf([question, { role: 'assistant', text: 'a' }]);
  const more = row.querySelector('[data-action="more"]');
  more.click();
  openList().querySelectorAll('.composer-menu-option')[0].click();
  settle();
  const models = openList();
  assert.deepEqual(names(models), ['Model A', 'Model B'], 'without the one that is not available');
  assert.equal(models.contains(document.activeElement), true);
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  models.hidePopover();
  settle();
  assert.equal(document.activeElement, more);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
});

test('a reply that failed last has "Retry" in words, not a second button for the same', () => {
  const row = actionsOf([question, { role: 'assistant', text: '', interrupted: 'failed', notice: 'x' }]);
  assert.deepEqual(row.querySelectorAll('.msg-icon').map((node) => node.dataset.action), ['more']);
});

function add(id, tag, rect) {
  const node = new FakeElement(tag);
  node.id = id;
  node.rect = rect;
  body.append(node);
  return node;
}
const menu = add('folder-menu', 'div', { width: 300, height: 200 });
menu.scrollHeight = 200;
const button = add('folder-chip', 'button', { left: 100, top: 300, width: 80, height: 28 });
bindComposerUi(app);

test('the folder menu: the folder in use, the recent ones, then another one', () => {
  app.tasks = [{ id: 't', messages: [], folder: { path: '/you/shop', name: 'shop' } }];
  renderFolderMenu(app);
  assert.deepEqual(names(menu), ['shop', 'site', 'Choose a folder…', 'Show in Files', 'Write project notes']);
  assert.equal(menu.getAttribute('aria-label'), 'Folder for this chat');
});

test('a menu opens under its button where it fits, else over it; an arrow key opens it too', () => {
  button.click();
  assert.equal(menu.shown, true);
  assert.equal(menu.style.top, '334px');
  assert.equal(menu.style.bottom, undefined);
  menu.hidePopover();
  settle();
  // At the end of the window, as in a chat.
  button.rect = { left: 100, top: 640, width: 80, height: 28 };
  assert.equal(button.fire('keydown', { key: 'ArrowDown' }).defaultPrevented, true);
  assert.equal(menu.shown, true);
  assert.equal(menu.style.top, undefined);
  assert.equal(menu.style.bottom, '66px');
  assert.equal(menu.contains(document.activeElement), true);
});
