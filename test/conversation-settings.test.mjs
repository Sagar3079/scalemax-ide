// Settings > Long chats and Permissions (src/conversation-settings-ui.js), and the search for settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TOKEN_CHOICES, buildPermission, choosePermission, limitLine, permissionLine, shortTokens } from '../src/conversation-settings-ui.js';
import { SETTINGS_INDEX, searchSettings, settingById } from '../src/settings-search.mjs';
import { SETTINGS_SECTIONS, findSettings } from '../src/settings-ui.js';
import { normalizeSettings } from '../src/domain.mjs';

const ASTRA = { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', contextWindow: 1_000_000 };
const provider = { model: ASTRA.id, officialPrices: { models: { [ASTRA.id]: { in: 8, out: 40, long: { above: 272_000, in: 16, out: 60 } } } } };

test('the choices are written short, and each one is a setting main takes', () => {
  assert.deepEqual(TOKEN_CHOICES.map(shortTokens), ['100k', '200k', '400k', '600k', '1M']);
  for (const tokens of TOKEN_CHOICES) assert.equal(normalizeSettings({ compactTokens: tokens }).compactTokens, tokens);
  assert.equal(shortTokens(1_250_000), '1.3M');
});

test('the line names the price step of the model in use only where a chat gets that far', () => {
  assert.equal(limitLine({ compactTokens: 400_000 }, provider, [ASTRA]), 'GPT-6.3 Astra costs more per token above 272k.');
  assert.equal(limitLine({}, provider, [ASTRA]), 'GPT-6.3 Astra costs more per token above 272k.', '400k unless chosen');
  assert.equal(limitLine({ compactTokens: 200_000 }, provider, [ASTRA]), '100k tokens is about 75,000 English words.');
  // A model that holds less than the step never reaches it.
  assert.equal(limitLine({}, provider, [{ ...ASTRA, contextWindow: 200_000 }]), 'GPT-6.3 Astra holds less, so it happens at 170k.');
  assert.equal(limitLine({ compactTokens: 100_000 }, provider, [{ ...ASTRA, contextWindow: 200_000 }]), '100k tokens is about 75,000 English words.');
});

test('without a model, a price or a list the line says how much text it is', () => {
  const words = '100k tokens is about 75,000 English words.';
  assert.equal(limitLine({}, null), words);
  assert.equal(limitLine({}, { model: 'x' }, []), words);
  assert.equal(limitLine({}, { model: 'constructor', officialPrices: { models: {} } }, []), words);
  assert.equal(limitLine({}, provider), 'gpt-6.3-astra costs more per token above 272k.', 'its id while the list is on its way');
});

test('what is under "Ask for permission" is what the choice does, with what asks all the same', () => {
  assert.equal(permissionLine('basic'), 'Asks before it changes a file or runs a command.');
  assert.equal(permissionLine('manual'), 'Asks before everything, reading too.');
  assert.match(permissionLine('bypass', true), /runs commands\. Sending mail still asks/);
  // Without a sandbox (Windows) every command asks in every permission (lib/workspace-tools.cjs 'no-sandbox').
  assert.match(permissionLine('bypass', false), /Commands and mail still ask/);
  assert.doesNotMatch(permissionLine('bypass', false), /runs commands/);
  const tools = readFileSync(new URL('../lib/workspace-tools.cjs', import.meta.url), 'utf8');
  assert.match(tools, /if \(noSandbox\(\)\) return 'no-sandbox'/);
  assert.match(readFileSync(new URL('../lib/google-tools.cjs', import.meta.url), 'utf8'), /gmail_send'\) target\.alwaysAsk = \(\) => 'required'/);
});

test('starting in Plan does not hide what Build asks for', () => {
  assert.equal(buildPermission({ permission: 'manual', startInPlan: true }), 'manual');
  assert.equal(buildPermission({ permission: 'bypass', bypassConsent: false, startInPlan: true }), 'basic', 'never without the consent');
  assert.equal(buildPermission({}), 'basic');
});

test('a new permission leaves "Start new chats in Plan" alone, also when that is switched meanwhile', async (t) => {
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
  t.after(() => { delete globalThis.document; });
  const saved = [];
  let release;
  const app = { tasks: [], settings: { permission: 'basic', bypassConsent: false, newChatsInPlan: true }, showToast() {}, persist: async () => { saved.push({ ...app.settings }); await new Promise((resolve) => { release = resolve; }); } };
  const change = choosePermission(app, 'manual');
  assert.deepEqual(saved, [{ permission: 'manual', bypassConsent: false, newChatsInPlan: true }]);
  app.settings.newChatsInPlan = false;
  release();
  await change;
  assert.equal(app.settings.newChatsInPlan, false, 'switched off meanwhile: it stays off');
  await choosePermission(app, 'manual');
  assert.equal(saved.length, 1, 'the same choice: nothing is saved');
});

const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const page = html.slice(html.indexOf('id="view-more"'), html.indexOf('id="side-splitter"'));
const section = (id) => {
  const start = page.indexOf(`data-settings="${id}"`);
  const end = page.indexOf('<div class="settings-section"', start);
  return page.slice(start, end < 0 ? undefined : end);
};

test('every setting of the page can be found by the search, in the section it stands in', () => {
  const made = { 'compact-tokens': 'conversation-settings', 'start-in-plan-toggle': 'permission-settings' };
  for (const item of SETTINGS_INDEX) {
    assert.ok(SETTINGS_SECTIONS.some((one) => one.id === item.section), item.section);
    assert.match(section(item.section), new RegExp(`id="${made[item.control] || item.control}"`), `${item.control} in ${item.section}`);
  }
  const known = new Set(SETTINGS_INDEX.map((item) => item.control));
  const switches = [...page.matchAll(/<button id="([\w-]+)" class="switch"/g)].map((match) => match[1]);
  const selects = [...page.matchAll(/<select id="([\w-]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...switches, ...selects].filter((id) => !known.has(id) && id !== 'profile-select'), [], 'the choice between saved providers is hidden while there is one: the search opens "Add another provider" beside it');
});

test('settings are found by their old names and other words for them', () => {
  const ids = (query) => findSettings(query).map((item) => item.id);
  assert.ok(ids('compact').includes('auto-compact-toggle'));
  assert.ok(ids('bypass').includes('permission-select'));
  assert.ok(ids('dark').includes('theme-select'));
  assert.ok(ids('telemetry').includes('count-toggle'));
  assert.ok(ids('sleep').includes('prevent-sleep-toggle'));
  assert.deepEqual(ids(''), []);
  assert.deepEqual(ids('settings'), [], 'the word alone is not a search for all of them');
  assert.deepEqual(ids('zzz'), []);
  assert.deepEqual(findSettings('theme')[0], { kind: 'setting', id: 'theme-select', title: 'Theme', description: 'Settings, Appearance' });
  assert.ok(searchSettings('long chats', { 'long-chats': 'Long chats' }).length >= 2, 'by its section');
  assert.equal(settingById('nothing'), null);
});

test('no line of Settings is longer than a row holds', () => {
  for (const [, id, words] of page.matchAll(/<p id="([\w-]+-(?:desc|note|hint))" class="status-text"[^>]*>([^<]*)<\/p>/g)) {
    assert.ok(words.length <= 85, `${id}: ${words}`);
  }
  // What a person must know before switching a protection off is still there.
  assert.match(page, /Switched off, the model's commands can read and change everything your user can/);
  assert.match(page, /They run on this computer, outside the sandbox/);
});
