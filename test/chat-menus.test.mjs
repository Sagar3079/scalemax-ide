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

// ---- The models of the provider in use --------------------------------------------------------------

test('a model ScaleMax no longer has is no choice; an exact id typed for an own endpoint is', async () => {
  const { chatModelOptions } = await import('../src/composer-ui.js');
  const list = [{ id: 'a', chat: true }, { id: 'i', chat: false, output: 'image' }];
  const ids = (provider, models = list) => chatModelOptions({ provider, providerCatalog: models }).map((model) => model.id);
  assert.deepEqual(ids({ kind: 'scalemax', model: 'gone' }), ['a']);
  assert.deepEqual(ids({ kind: 'scalemax', model: 'i' }), ['a'], 'one that makes pictures is no chat model');
  assert.deepEqual(ids({ kind: 'custom', model: 'my-tune' }), ['my-tune', 'a']);
  assert.deepEqual(ids({ kind: 'scalemax', model: 'a' }, []), ['a'], 'before any list was read');
});

test('the list is read again for the provider in use: a gone model is told once, and a late answer about another one is not taken', async () => {
  const { providerChanged, refreshCatalog } = await import('../src/composer-ui.js');
  const before = window.scalemaxAPI;
  const toasts = [];
  const answers = [];
  window.scalemaxAPI = { ...before, provider: { refreshModels: () => new Promise((resolve) => { answers.push(resolve); }) } };
  const shop = {
    provider: { profileId: 'one', kind: 'custom', model: 'old', configured: true }, providerCatalog: [{ id: 'old' }], settings: {}, replies: new Map(), tasks: [], currentTask: () => null,
    renderProviderStatus() {}, renderProviderModels() {}, showToast: (text) => toasts.push(text), persist: async () => {},
  };
  const data = (extra) => ({ ok: true, data: { profileId: 'one', kind: 'custom', model: 'new', configured: true, models: [{ id: 'new', displayName: 'New One' }], ...extra } });
  try {
    // A custom endpoint is asked too.
    const first = refreshCatalog(shop);
    answers.shift()(data({ replaced: { id: 'old', name: 'Old One', by: 'New One', gone: true } }));
    await first;
    assert.deepEqual([shop.provider.model, shop.providerCatalog.length, shop.providerAnswer, 'replaced' in shop.provider], ['new', 1, 'ok', false]);
    assert.deepEqual(toasts.splice(0), ['Old One is no longer offered. Chats use New One now.']);
    // Another provider is chosen while the answer is on its way.
    const late = refreshCatalog(shop);
    shop.provider = { profileId: 'two', kind: 'scalemax', model: 'x', configured: true };
    providerChanged(shop);
    answers.shift()(data({}));
    await late;
    assert.equal(shop.provider.profileId, 'two');
    answers.shift()({ ok: false, error: { code: 'UNAUTHORIZED', message: 'no' } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([shop.provider.model, shop.providerAnswer, toasts], ['x', 'refused', []]);
  } finally { window.scalemaxAPI = before; }
});

test('a picture model of another provider makes the pictures of this chat, and chats stay with theirs', async () => {
  const { currentMediaModel, makingElsewhere, switchComposer, mediaMode, renderModelButton } = await import('../src/composer-ui.js');
  const before = window.scalemaxAPI;
  const painter = (id) => ({ id, displayName: id, chat: false, output: 'image', media: { kind: 'image' } });
  const toasts = [];
  const task = { id: 't', messages: [], making: 'image' };
  const saved = [{ id: 'one', name: 'ScaleMax', configured: true, models: [painter('p1')] }, { id: 'two', name: 'Mine', configured: true, models: [painter('p2')] }];
  const switched = [];
  const shop = {
    provider: { profileId: 'one', kind: 'scalemax', model: 'a', configured: true }, providerCatalog: [{ id: 'a', displayName: 'Astra' }, painter('p1')], providerProfiles: saved, settings: { imageModel: 'p1' }, replies: new Map(), tasks: [task],
    currentTask: () => task, renderProviderStatus() { renderModelButton(shop); }, renderProviderModels() {}, showToast: (text) => toasts.push(text), persist: async () => {}, updateSendEnabled() {},
  };
  const other = { profileId: 'two', profileName: 'Mine', kind: 'custom', model: 'b', configured: true, models: [painter('p2')] };
  window.scalemaxAPI = { ...before, provider: {
    selectProfile: async (input) => { switched.push(input); return { ok: true, data: { profiles: saved } }; }, profiles: async () => ({ ok: true, data: { profiles: saved } }), get: async () => ({ ok: true, data: other }), refreshModels: async () => ({ ok: false, error: { code: 'NETWORK' } }),
  } };
  for (const [tag, id, className] of [['div', 'view-chat', 'active'], ['div', 'model-menu-list', ''], ['button', 'model-button', ''], ['span', 'model-button-name', '']]) {
    if (body.querySelector(`#${id}`)) continue;
    const node = new FakeElement(tag);
    Object.assign(node, { id, className });
    body.append(node);
  }
  bindComposerUi(shop);
  try {
    const pick = async (dataset) => {
      body.querySelector('#model-menu-list').listeners.click.at(-1).listener({ target: { closest: () => ({ disabled: false, dataset }) } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    await pick({ modelId: 'p2', profileId: 'two', tab: 'image' });
    assert.deepEqual([task.making, mediaMode(shop), body.querySelector('#model-button-name').textContent], ['image', 'image', 'p2']);
    assert.deepEqual([switched, shop.provider.profileId, shop.provider.model, shop.settings.imageModel], [[], 'one', 'a', 'p1'], 'the provider of the chats, and the picture model of the others, stay');
    assert.deepEqual([task.makingBy, makingElsewhere(shop)?.name], [{ profileId: 'two', model: 'p2' }, 'Mine']);
    assert.deepEqual(toasts.splice(0), ['Pictures in this chat are made with “Mine”. Your chats stay with Astra.']);
    // The next chat that makes one does so with the provider in use.
    assert.equal(currentMediaModel(shop, 'image', { making: 'image' }).id, 'p1');
    // Chats go to that provider: it is the one in use then. And the other one is taken away: a chat again.
    shop.provider = other;
    assert.equal(makingElsewhere(shop), null);
    shop.provider = { ...other, profileId: 'three' };
    shop.providerProfiles = saved.slice(0, 1);
    renderModelButton(shop);
    assert.deepEqual([task.making, task.makingBy], [undefined, undefined]);
    // One press on "Picture ×" is enough, and nothing of it is left.
    shop.providerProfiles = saved;
    shop.provider = { profileId: 'one', kind: 'scalemax', model: 'a', configured: true };
    await pick({ modelId: 'p2', profileId: 'two', tab: 'image' });
    assert.equal(await switchComposer(shop, 'chat'), true);
    assert.deepEqual([task.making, task.makingBy], [undefined, undefined]);
    // A model to chat with is another matter: every chat goes there, and is told so.
    toasts.length = 0;
    await pick({ modelId: 'b', profileId: 'two', tab: 'chat' });
    assert.deepEqual([switched, toasts], [[{ id: 'two', model: 'b' }], ['Chats use b from “Mine” now.']]);
  } finally { window.scalemaxAPI = before; }
});

test('under older answers the model keeps its name while another saved provider is in use', async () => {
  const { modelTitle } = await import('../src/meter-ui.js');
  const shop = { providerCatalog: [{ id: 'small-local', displayName: 'Small Local' }], providerProfiles: [{ models: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' }] }] };
  assert.deepEqual([modelTitle(shop, 'gpt-6.3-astra'), modelTitle(shop, 'small-local'), modelTitle(shop, 'somebody/other')], ['GPT-6.3 Astra', 'Small Local', 'other']);
});
