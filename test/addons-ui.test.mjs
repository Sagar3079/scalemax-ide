// The Add-ons page and the add-ons of a chat in the + menu, driven with a small stand-in for a page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const addons = html.slice(html.indexOf('id="view-connectors"'), html.indexOf('id="view-automation"'));

test('main\'s answers reach the page once, newest last, and a failure is said', async (t) => {
  let onChanged = null;
  const answers = [];
  const sent = [];
  globalThis.window = { scalemaxAPI: { addOns: {
    list: () => new Promise((resolve) => { answers.push(resolve); }), onChanged: (listener) => { onChanged = listener; },
    set: async (input) => { sent.push(input); return input.id === 'bad' ? { ok: false, error: { message: 'Choose an add-on.' } } : { ok: true, data: true }; },
  } } };
  t.after(() => { delete globalThis.window; });
  const store = await import('../src/addons-store.js');
  let told = 0;
  const stop = store.onAddOns(() => { told += 1; });
  assert.equal(store.addOnsKnown(), false);
  const first = store.loadAddOns();
  const second = store.loadAddOns();
  answers[1]({ ok: true, data: [{ id: 'gmail', on: false }, null] });
  await second;
  answers[0]({ ok: true, data: [{ id: 'old', on: true }] });
  await first;
  assert.deepEqual(store.addOnList().map((item) => item.id), ['gmail'], 'a slower, older answer is not taken');
  assert.deepEqual([told, store.addOnsKnown(), store.addOnFor('gmail').on, store.addOnFor('x')], [1, true, false, null]);
  onChanged();
  answers[2]({ ok: false });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(store.addOnList().length, 1, 'what was known stays');
  const setting = store.setAddOn({ id: 'gmail', on: true });
  await new Promise((resolve) => { setImmediate(resolve); });
  answers[3]({ ok: true, data: [{ id: 'gmail', on: true }] });
  assert.equal(await setting, '');
  assert.deepEqual(sent, [{ id: 'gmail', on: true }]);
  const failing = store.setAddOn({ id: 'bad', on: true });
  await new Promise((resolve) => { setImmediate(resolve); });
  answers[4]({ ok: true, data: [] });
  assert.equal(await failing, 'Choose an add-on.');
  stop();
});

test('without the desktop app nothing throws and nothing is claimed', async () => {
  const store = await import('../src/addons-store.js');
  globalThis.window = {};
  assert.equal(store.addOnsThere(), false);
  assert.match(await store.setAddOn({ id: 'gmail', on: true }), /desktop app/);
  delete globalThis.window;
});

test('four tabs, a search field on Apps and one on Skills, and the groups old links open', async () => {
  const { ADDON_TABS } = await import('../src/addons-ui.js');
  assert.deepEqual([...addons.matchAll(/data-addons-tab="(\w+)"/g)].map((match) => match[1]), [...ADDON_TABS]);
  assert.match(addons, /id="hub-search"[^>]*placeholder="Search apps"/);
  assert.match(addons, /<div id="skills-search" class="search-field" hidden>/);
  for (const id of ['experts-title', 'mcp-title', 'plugins-title']) assert.match(addons, new RegExp(`<h2 id="${id}" class="group-head"`), id);
  assert.ok(addons.indexOf('id="experts-title"') < addons.indexOf('data-addons-panel="advanced"'), 'the experts are under Skills');
  assert.doesNotMatch(addons, /button primary/, 'no filled button in a list');
});

test('every warning about safety is still on the page', () => {
  assert.match(addons, /scripts run like any other command/);
  assert.match(addons, /Add only servers you trust/);
  assert.match(addons, /hooks and MCP servers wait until you allow them/);
  assert.match(html, /outside the sandbox\. Add only servers you trust/, 'the dialog of a server on this computer');
  assert.match(html, /Allow them only if you trust this folder/);
});

test('the lists of Add-ons are built without markup strings', () => {
  for (const file of ['addons-ui.js', 'addons-rows.js', 'addons-store.js', 'hub-ui.js', 'mcp-ui.js', 'skills-ui.js', 'plugins-ui.js', 'hooks-ui.js', 'conversation-settings-ui.js']) {
    assert.doesNotMatch(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), /innerHTML|insertAdjacentHTML|Cowork/, file);
  }
});
