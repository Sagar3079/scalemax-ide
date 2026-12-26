// The + menu of the message box (src/attachments-ui.js): files first, then what else the box can make
// or do, then the add-ons; only what applies to the chat on screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
globalThis.Event ||= class { constructor(type) { this.type = type; } };
const make = (id, tag = 'button', className = 'composer-menu-option') => {
  const node = new FakeElement(tag);
  node.id = id;
  node.className = className;
  node.append(new FakeElement('span'));
  return node;
};
const menu = make('attach-menu', 'div', 'composer-menu');
menu.replaceChildren();
menu.showPopover = () => { menu.open = true; };
menu.hidePopover = () => { menu.open = false; };
menu.matches = () => menu.open === true;
// As the page has them, not in the order of the menu.
for (const id of ['attach-files', 'attach-folder', 'image-btn', 'attach-open-file', 'specs-open', 'compact-btn', 'read-aloud-btn', 'voice-mode-btn', 'addons-menu', 'active-settings-indicator']) menu.append(make(id));
const button = make('attach-btn');
button.getClientRects = () => [{}];
const input = Object.assign(make('chat-input', 'textarea', ''), { setSelectionRange() {}, dispatchEvent() {} });
body.append(menu, button, input);

const { bindAttachments } = await import('../src/attachments-ui.js');

const IMAGE = { id: 'i', displayName: 'Painter', output: 'image', media: { kind: 'image', sizes: [], qualities: [], maxImages: 1 } };
const VIDEO = { id: 'v', displayName: 'Filmer', output: 'video', media: { kind: 'video', aspectRatios: [], resolutions: [], textToVideo: true } };
const chat = { id: 't', messages: [] };
const app = {
  settings: { composerMode: 'chat' }, provider: { configured: true, model: 'm' }, providerCatalog: [IMAGE, VIDEO], tasks: [], workspace: { root: '/you/shop' }, currentTaskId: 't',
  currentTask: () => chat, rootFolder: () => ({ name: 'shop', path: '/you/shop' }), persist: async () => {}, showToast() {}, updateSendEnabled() {},
};
window.scalemaxAPI = { attachments: { pickFolder: async () => null } };
bindAttachments(app, { openFile: () => null });
const open = () => {
  menu.open = false;
  button.click();
};
const shown = () => menu.children.filter((node) => !node.hidden && node.id).map((node) => node.id);

test('what belongs together stands together, with a line between the groups', () => {
  const groups = [[]];
  for (const node of menu.children) {
    if (node.classList.contains('menu-line')) groups.push([]);
    else groups.at(-1).push(node.id);
  }
  assert.deepEqual(groups, [
    ['attach-files', 'attach-folder', 'image-btn', 'attach-open-file'],
    ['make-image', 'make-video', 'voice-mode-btn', 'read-aloud-btn'],
    ['commands-open', 'specs-open', 'copy-open', 'compact-btn'],
    ['addons-menu', 'active-settings-indicator'],
  ]);
});

test('only what applies: no picture without a model for it, no commands behind other words, only pictures while one is made', () => {
  open();
  assert.ok(['make-image', 'make-video', 'commands-open', 'attach-files'].every((id) => shown().includes(id)));
  assert.equal(shown().includes('copy-open'), false, 'no Git repository, no separate copy');
  assert.equal(shown().includes('attach-open-file'), false, 'no file is open');
  input.value = 'words';
  app.providerCatalog = [IMAGE];
  open();
  assert.equal(shown().includes('commands-open'), false);
  assert.equal(shown().includes('make-video'), false);
  input.value = '';
  Object.assign(chat, { making: 'image' });
  app.settings.imageModel = 'i';
  open();
  assert.deepEqual(['attach-files', 'attach-folder', 'make-image', 'commands-open', 'image-btn'].map((id) => shown().includes(id)), [false, false, false, false, true]);
  delete chat.making;
});

test('"Make a picture" turns the box; "Commands" puts the slash in it', async () => {
  const press = (id) => menu.children.find((node) => node.id === id).click();
  press('commands-open');
  assert.equal(input.value, '/');
  press('make-image');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([chat.making, app.settings.imageModel], ['image', 'i']);
});

test('nothing in the chat\'s own style sheets moves in, and only the five uses of the accent are there', () => {
  const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const file of ['chat.css', 'reply.css', 'messages.css', 'mascot.css', 'composer-help.css', 'attachments.css', 'dictation.css', 'voice.css', 'slash.css', 'specs.css', 'jobs.css', 'gitflow.css']) {
    const css = read(file);
    assert.doesNotMatch(css, /@keyframes|\banimation:/, `${file}: nothing enters or pulses`);
    assert.doesNotMatch(css, /gradient\(|backdrop-filter/, file);
  }
  for (const file of ['chat.css', 'reply.css', 'messages.css', 'attachments.css']) {
    for (const [, selector, rules] of read(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/var\(--accent/.test(rules)) assert.match(selector, /\.send-slot|:focus/, `${file}: ${selector.trim()}`);
    }
  }
});
