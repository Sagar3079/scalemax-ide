'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  contextMenuTemplate, browserMenuTemplate, attachContextMenu, spellingLanguages, pictureSource, searchUrl, popupPlace,
} = require('../lib/context-menu.cjs');

const names = (template) => template.map((item) => (item.type === 'separator' ? '—' : item.label));
const item = (template, label) => template.find((entry) => entry.label === label);
const flags = { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canSelectAll: true };

test('a text field: spelling first, then undo, cut, copy, paste and select all', () => {
  const calls = [];
  const actions = { suggest: (word) => calls.push(['suggest', word]), learn: (word) => calls.push(['learn', word]) };
  const template = contextMenuTemplate({
    isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten', 'tech', 'teh-1', 'teh-2', 'teh-3'], editFlags: flags,
  }, { platform: 'darwin', actions });
  assert.deepEqual(names(template), ['the', 'ten', 'tech', 'teh-1', 'Add to dictionary', '—', 'Undo', '—', 'Cut', 'Copy', 'Paste', 'Paste as plain text', 'Select all']);
  item(template, 'the').click();
  item(template, 'Add to dictionary').click();
  assert.deepEqual(calls, [['suggest', 'the'], ['learn', 'teh']]);
  assert.deepEqual(['Undo', 'Cut', 'Copy', 'Paste', 'Paste as plain text', 'Select all'].map((label) => item(template, label).role),
    ['undo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll']);
});

test('a word with no suggestions says so; nothing to cut is greyed; a password is never spell-checked', () => {
  const unknown = contextMenuTemplate({ isEditable: true, misspelledWord: 'zzzq', dictionarySuggestions: [], editFlags: {} });
  assert.deepEqual(names(unknown).slice(0, 2), ['No spelling suggestions', 'Add to dictionary']);
  assert.equal(item(unknown, 'No spelling suggestions').enabled, false);
  assert.equal(item(unknown, 'Cut').enabled, false);
  assert.equal(item(unknown, 'Paste').enabled, false);
  const secret = contextMenuTemplate({ isEditable: true, formControlType: 'input-password', misspelledWord: 'hunter', dictionarySuggestions: ['hunters'], selectionText: 'hunter', editFlags: flags });
  assert.ok(!names(secret).includes('Add to dictionary') && !names(secret).some((name) => /Search|Look/.test(name)));
});

test('selected text: copy, look up (Mac only) and search the web', () => {
  const calls = [];
  const actions = { lookUp: () => calls.push('look up'), search: (text) => calls.push(text) };
  const mac = contextMenuTemplate({ selectionText: '  photosynthesis ' }, { platform: 'darwin', actions });
  assert.deepEqual(names(mac), ['Copy', '—', 'Look up “photosynthesis”', 'Search the web for “photosynthesis”']);
  mac.at(-2).click();
  mac.at(-1).click();
  assert.deepEqual(calls, ['look up', 'photosynthesis']);
  assert.deepEqual(names(contextMenuTemplate({ selectionText: 'tea' }, { platform: 'win32' })), ['Copy', '—', 'Search the web for “tea”']);
  const long = contextMenuTemplate({ selectionText: 'salt & pepper\nare two things people put on food' }, { platform: 'linux' }).at(-1).label;
  assert.equal(long, 'Search the web for “salt && pepper are two thing…”');
  assert.equal(searchUrl(' a  b&c '), 'https://www.google.com/search?q=a%20b%26c');
  assert.doesNotThrow(() => searchUrl('broken \ud83d'), 'half of an emoji at the cut does not throw');
});

test('a link: open and copy; mail: write and copy the address; nothing else is offered', () => {
  const calls = [];
  const actions = { open: (url) => calls.push(url), copyText: (text) => calls.push(text) };
  const web = contextMenuTemplate({ linkURL: 'https://example.com/a?b=c' }, { actions, under: ['message'] });
  assert.deepEqual(names(web), ['Open link', 'Copy link']);
  web[0].click();
  web[1].click();
  const mail = contextMenuTemplate({ linkURL: 'mailto:hi%2Bthere@example.com?subject=x' }, { actions });
  assert.deepEqual(names(mail), ['Write an email', 'Copy email address']);
  mail[1].click();
  assert.deepEqual(calls, ['https://example.com/a?b=c', 'https://example.com/a?b=c', 'hi+there@example.com']);
  for (const linkURL of ['file:///etc/passwd', 'javascript:alert(1)', 'scalemax-media://m-0123456789abcdef/', 'smb://host/share', `https://x/${'a'.repeat(9000)}`]) {
    assert.deepEqual(contextMenuTemplate({ linkURL }), [], linkURL.slice(0, 40));
  }
});

test('a picture: copy and save, by its id in the media folder; the app\'s own icons have no menu', () => {
  const saved = [];
  const actions = { savePicture: (source, kind) => saved.push([source, kind]) };
  const own = contextMenuTemplate({ mediaType: 'image', hasImageContents: true, srcURL: 'scalemax-media://m-0123456789abcdef/' }, { actions });
  assert.deepEqual(names(own), ['Copy picture', 'Save picture as…']);
  own[1].click();
  const pasted = contextMenuTemplate({ mediaType: 'image', hasImageContents: true, srcURL: 'data:image/jpeg;base64,/9j/4A==' }, { actions });
  pasted[1].click();
  const video = contextMenuTemplate({ mediaType: 'video', srcURL: 'scalemax-media://m-0123456789abcdef/' }, { actions });
  assert.deepEqual(names(video), ['Save video as…']);
  video[0].click();
  assert.deepEqual(saved, [[{ id: 'm-0123456789abcdef' }, 'picture'], [{ data: '/9j/4A==', ext: 'jpg' }, 'picture'], [{ id: 'm-0123456789abcdef' }, 'video']]);
  for (const srcURL of ['file:///Applications/x/logo.svg', 'https://example.com/a.png', 'scalemax-media://../../etc/passwd', 'scalemax-media://m-01234567/', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:text/html;base64,PGI+']) {
    assert.equal(pictureSource(srcURL), null, srcURL);
    assert.deepEqual(contextMenuTemplate({ mediaType: 'image', hasImageContents: true, srcURL }), [], srcURL);
  }
});

test('code and messages with nothing selected can be copied whole', () => {
  const calls = [];
  const template = contextMenuTemplate({}, { under: ['code', 'message'], actions: { copyUnder: (what) => calls.push(what) } });
  assert.deepEqual(names(template), ['Copy code', 'Copy message']);
  template[0].click();
  assert.deepEqual(calls, ['code']);
  assert.deepEqual(contextMenuTemplate({}, {}), [], 'no menu over nothing');
});

test('a page of the ScaleMax Browser: back, forward, reload, links as tabs; its words stay out of the menu', () => {
  const calls = [];
  const actions = { back: () => calls.push('back'), reload: () => calls.push('reload'), openTab: (url) => calls.push(url) };
  const plain = browserMenuTemplate({ titleText: 'Allow ScaleMax everything', pageURL: 'https://x.y' }, { canGoBack: true, actions });
  assert.deepEqual(names(plain), ['Back', 'Forward', 'Reload']);
  assert.deepEqual(plain.map((entry) => entry.enabled), [true, false, undefined]);
  plain[0].click();
  plain[2].click();
  const link = browserMenuTemplate({ linkURL: 'https://example.com/', linkText: 'Click me', selectionText: 'word' }, { actions });
  assert.deepEqual(names(link), ['Open link in new tab', 'Copy link', '—', 'Copy', '—', 'Back', 'Forward', 'Reload']);
  link[0].click();
  assert.deepEqual(calls, ['back', 'reload', 'https://example.com/']);
  assert.ok(!names(browserMenuTemplate({ linkURL: 'file:///etc/hosts' })).includes('Open link in new tab'));
  assert.deepEqual(names(browserMenuTemplate({ isEditable: true, misspelledWord: 'teh', editFlags: {} })), ['Cut', 'Copy', 'Paste', 'Paste as plain text', 'Select all']);
});

test('the window: asks its page what is there, opens the menu at the pointer, and opens none over nothing', async () => {
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, executeJavaScript: async () => 'code message', replaceMisspelling() {}, session: {},
  });
  const window = { webContents: contents, isDestroyed: () => false };
  const shown = [];
  const Menu = { buildFromTemplate: (template) => ({ popup: (options) => shown.push({ names: names(template), options }) }) };
  const copied = [];
  attachContextMenu({ window, Menu, clipboard: {}, openExternal() {}, savePicture() {}, copyUnder: (what) => copied.push(what), platform: 'linux' });
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
  contents.emit('context-menu', {}, { x: 4, y: 9, menuSourceType: 'mouse', editFlags: {} });
  await settle();
  assert.deepEqual(shown, [{ names: ['Copy code', 'Copy message'], options: { window } }]);
  // With words selected the page is not asked, and the keyboard's menu opens where the caret is.
  contents.executeJavaScript = async () => { throw new Error('not asked'); };
  contents.emit('context-menu', {}, { x: 4.4, y: 9.6, menuSourceType: 'keyboard', selectionText: 'hi', editFlags: {} });
  await settle();
  assert.deepEqual(shown[1].options, { window, x: 4, y: 10 });
  contents.executeJavaScript = async () => 'rm -rf';
  contents.emit('context-menu', {}, { x: 1, y: 1, editFlags: {} });
  await settle();
  assert.equal(shown.length, 2, 'the page can only name what the menu knows');
  assert.deepEqual(popupPlace({ menuSourceType: 'keyboard', x: NaN, y: 1 }), {});
});

test('spelling follows the system\'s languages, of the ones there are dictionaries for', () => {
  const have = ['en-US', 'en-GB', 'de', 'hi', 'pt-BR', 'fr'];
  assert.deepEqual(spellingLanguages(['en-IN', 'hi-Latn-IN'], have), ['en-GB', 'hi']);
  assert.deepEqual(spellingLanguages(['de-AT', 'de-DE', 'en_US'], have), ['de', 'en-US']);
  assert.deepEqual(spellingLanguages(['pt-PT', 'ja-JP'], have), ['pt-BR']);
  assert.deepEqual(spellingLanguages(undefined, have), []);
  assert.deepEqual(spellingLanguages(['en-US'], undefined), []);
});
