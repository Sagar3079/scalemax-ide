// Add-ons > Apps as a page (src/hub-ui.js with src/catalog-ui.js): one list of two sources, what a row
// offers in each state, and what its dialog says. The desktop app's bridge is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
globalThis.MutationObserver = class { observe() {} };
const listeners = {};
document.addEventListener = (type, listener) => { (listeners[type] ||= []).push(listener); };
const add = (id, tag = 'div') => {
  const node = new FakeElement(tag);
  node.id = id;
  body.append(node);
  return node;
};
for (const id of ['view-connectors', 'hub-all-title', 'hub-notice', 'hub-notice-text', 'hub-mine-section', 'hub-mine', 'hub-tools-note', 'hub-all-section', 'hub-list',
  'hub-loading', 'hub-empty', 'hub-empty-text', 'hub-more', 'detail-dialog', 'detail-title', 'detail-description', 'detail-content']) add(id);
for (const id of ['hub-notice-action', 'hub-clear', 'hub-add-custom']) add(id, 'button');
add('hub-search', 'input');
document.getElementById = (id) => body.querySelector(`#${id}`);
const get = (id) => document.getElementById(id);

const app = (id, name, extra = {}) => ({
  id, name, category: 'Work', description: `${name} does things.`, authKind: 'oauth', available: true, connected: false, enabled: false, status: '', accountLabel: '', lastError: '', custom: false, ...extra,
});
const ON = { connected: true, enabled: true, status: 'active', accountLabel: 'sam@example.com' };
let hub = { available: true, connectors: [], pending: [], toolCounts: {} };
let held = null;
let credentials = {};
let servers = [];
let packs = [];
const calls = [];
const answer = (data) => Promise.resolve({ ok: true, data });
window.scalemaxAPI = {
  hub: {
    list: () => (held ? new Promise((resolve) => { held = () => resolve({ ok: true, data: hub }); }) : answer(hub)), setEnabled: (input) => { calls.push(['hub', input]); return answer(true); }, connect: (input) => { calls.push(['connect', input]); return answer({ pending: true }); }, onChanged() {},
  },
  addOns: { list: () => answer(packs), set: (input) => { calls.push(['pack', input]); packs = packs.map((item) => (item.id === input.id ? { ...item, ...input } : item)); return answer(true); }, onChanged() {} },
  connectors: { list: () => answer(credentials), startOAuth: () => answer({}), remove: (input) => { calls.push(['remove', input]); return answer(true); } },
  google: { status: () => answer({ hosted: true, toolCounts: { gmail: 4, 'google-drive': 3, 'google-calendar': 3 } }) },
  mcp: { list: () => answer(servers), save: (input) => { calls.push(['server', input]); return answer({}); }, signIn: () => answer({}) },
};
const { bindHubUi } = await import('../src/hub-ui.js');
const { bindCatalogUi, localApps } = await import('../src/catalog-ui.js');
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const host = { tasks: [], settings: {}, toasts: [], showToast(text) { this.toasts.push(text); }, allExperts: () => [], allSkills: () => [], persist() {}, showView(...part) { calls.push(['view', ...part]); } };
bindCatalogUi(host);
bindHubUi(host);
async function show(next = {}) {
  hub = { available: true, connectors: [], pending: [], toolCounts: {}, ...next.hub };
  credentials = next.credentials || {};
  servers = next.servers || [];
  packs = next.packs || [];
  calls.length = 0;
  host.toasts.length = 0;
  get('hub-search').value = '';
  get('hub-search').fire('input');
  // The page opens: both lists are asked for again.
  for (const listener of listeners['scalemax:view'] || []) listener({ detail: 'add-ons' });
  await settle();
}
const names = (id) => get(id).children.map((row) => row.querySelector('.addon-name').textContent);
const row = (name) => [...get('hub-mine').children, ...get('hub-list').children].find((node) => node.querySelector('.addon-name').textContent.startsWith(name));
const words = (node) => [node.querySelector('.addon-line').textContent, ...node.querySelectorAll('.addon-end button').map((button) => (button.getAttribute('role') === 'switch' ? `switch ${button.getAttribute('aria-checked')}` : button.textContent))];

// (First: only a page that has never loaded waits like this.)
test('while the list of the key is on its way the first time, the group says so instead of showing half of it', async () => {
  held = () => {};
  hub = { available: true, connectors: [app('zomato', 'Zomato')], pending: [], toolCounts: {} };
  for (const listener of listeners['scalemax:view'] || []) listener({ detail: 'add-ons' });
  await settle();
  assert.deepEqual([names('hub-list').length, get('hub-loading').hidden, get('hub-all-section').hidden], [0, false, false]);
  get('hub-search').value = 'gmail';
  get('hub-search').fire('input');
  assert.deepEqual([names('hub-list'), get('hub-loading').hidden], [['Gmail'], true], 'a search finds what is known');
  get('hub-search').value = '';
  get('hub-search').fire('input');
  const answerNow = held;
  held = null;
  answerNow();
  await settle();
  assert.ok(names('hub-list').includes('Zomato') && names('hub-list').includes('Dropbox'));
  assert.equal(get('hub-loading').hidden, true);
});

test('started offline: no app is called unconnected, and none offers Connect; once online all is as it was', async () => {
  // (As on the first load: nothing of this key is known yet.)
  await show({ hub: { available: false, reason: 'no_key' } });
  const { list } = window.scalemaxAPI.hub;
  window.scalemaxAPI.hub.list = () => Promise.resolve({ ok: false, error: { code: 'HUB_UNREACHABLE', message: 'ScaleMax could not be reached. Check your connection.' } });
  await show();
  assert.match(get('hub-notice-text').textContent, /could not be reached.*Your connected apps show again as soon as it answers\.$/);
  assert.equal(get('hub-all-title').textContent, 'Apps');
  const notion = row('Notion');
  assert.equal([...get('hub-list').children].some((node) => node.querySelectorAll('.addon-end button').length), false);
  notion.querySelector('.addon-name').click();
  assert.match(get('detail-content').textContent, /Whether it is connected could not be loaded\./);
  assert.deepEqual(get('detail-content').querySelectorAll('.detail-actions button').map((button) => button.textContent), ['Try again']);
  window.scalemaxAPI.hub.list = list;
  hub = { available: true, connectors: [app('notion', 'Notion', ON)], pending: [], toolCounts: {} };
  get('detail-content').querySelector('.detail-actions button').click();
  await settle();
  assert.deepEqual(names('hub-mine'), ['Notion']);
  assert.equal(get('hub-all-title').textContent, 'Available');
});

test('with a ScaleMax key both sources are one list, each app once, and what cannot be used is left out', async () => {
  await show({ hub: { connectors: [app('zomato', 'Zomato'), app('notion', 'Notion'), app('gmail', 'Gmail', ON), app('figma', 'Figma', { available: false }), app('atlassian', 'Atlassian')] } });
  assert.deepEqual(names('hub-mine'), ['Gmail']);
  const rest = names('hub-list');
  assert.equal(rest.filter((name) => name === 'Notion').length, 1);
  assert.ok(!rest.includes('Figma') && !rest.includes('Slack') && !rest.includes('Gmail'), 'nothing to connect, only a token, connected already');
  assert.ok(!rest.includes('Jira') && !rest.includes('Confluence'), 'Atlassian is both');
  assert.ok(rest.includes('Dropbox'), 'only on this computer');
  assert.ok(rest.indexOf('Notion') < rest.indexOf('Zomato'));
  assert.equal(get('hub-more').hidden, false);
  assert.equal(get('hub-notice').hidden, true);
});

test('a row in every state: its line and the one thing to do', async () => {
  await show({ hub: {
    connectors: [app('gmail', 'Gmail', ON), app('notion', 'Notion', { ...ON, status: 'needs_reauth' }), app('linear', 'Linear'), app('github', 'GitHub', { ...ON, enabled: false }), app('zomato', 'Zomato')], pending: ['linear'],
  } });
  assert.deepEqual(names('hub-mine'), ['Notion', 'Linear', 'Gmail', 'GitHub'], 'what needs the user first');
  assert.deepEqual(words(row('Gmail')), ['Search and read mail, write drafts', 'switch true']);
  assert.deepEqual(words(row('GitHub')).at(-1), 'switch false');
  assert.deepEqual(words(row('Notion')), ['The sign-in has expired', 'Sign in again']);
  assert.equal(row('Notion').querySelector('.addon-line').dataset.tone, 'warn');
  assert.deepEqual(words(row('Linear')), ['Finish signing in in your browser', 'Cancel']);
  assert.deepEqual(words(row('Zomato')), ['Zomato does things', 'Connect']);
  row('Gmail').querySelector('.switch').click();
  await settle();
  assert.deepEqual(calls.find((call) => call[0] === 'hub'), ['hub', { id: 'gmail', enabled: false }]);
  assert.equal(row('Gmail').querySelector('.switch').getAttribute('aria-label'), 'Chats may use Gmail');
});

test('without a key the apps of this computer are there, with one quiet line about more', async () => {
  await show({ hub: { available: false, reason: 'no_key' } });
  assert.deepEqual(names('hub-mine'), []);
  assert.equal(get('hub-mine-section').hidden, true);
  assert.equal(names('hub-list').length, 18);
  assert.deepEqual(names('hub-list').slice(0, 4), ['Gmail', 'Google Drive', 'Google Calendar', 'GitHub']);
  assert.equal(get('hub-notice-text').textContent, 'More apps connect with a ScaleMax key.');
  get('hub-notice-action').onclick();
  assert.deepEqual(calls.at(-1), ['view', 'settings', 'models']);
  assert.equal(get('hub-more').hidden, true, 'a server is added to a key');
});

test('the search filters both groups and says when nothing matches', async () => {
  await show({ hub: { connectors: [app('gmail', 'Gmail', ON), app('razorpay', 'Razorpay', { description: 'Look up payments.' }), app('zomato', 'Zomato')] } });
  const search = get('hub-search');
  search.value = 'payments';
  search.fire('input');
  assert.deepEqual([names('hub-mine'), names('hub-list')], [[], ['Stripe', 'Razorpay']]);
  search.value = 'nothing like it';
  search.fire('input');
  assert.equal(get('hub-empty').hidden, false);
  assert.equal(get('hub-empty-text').textContent, 'No app matches “nothing like it”.');
  assert.equal(get('hub-all-section').hidden, true);
  get('hub-clear').click();
  assert.equal(get('hub-empty').hidden, true);
  assert.ok(names('hub-list').length > 10);
});

test('a click on a connected app shows its account, changes it and ends it', async () => {
  await show({ hub: { connectors: [app('gmail', 'Gmail', ON)], toolCounts: { gmail: 4 } }, packs: [{ id: 'app:gmail', there: true, on: true, always: false }] });
  row('Gmail').querySelector('.addon-name').click();
  assert.equal(get('detail-dialog').open, true);
  assert.equal(get('detail-title').textContent, 'Gmail');
  const text = get('detail-content').textContent;
  assert.match(text, /sam@example\.com/);
  assert.match(text, /scalemax\.pro, with the same switch/);
  assert.deepEqual(get('detail-content').querySelectorAll('.detail-actions button').map((button) => button.textContent), ['Disconnect', 'Change account']);
  const always = get('detail-content').querySelector('.switch');
  assert.equal(always.getAttribute('aria-checked'), 'false');
  always.click();
  await settle();
  assert.deepEqual(calls.find((call) => call[0] === 'pack'), ['pack', { id: 'app:gmail', always: true }]);
  assert.equal(always.getAttribute('aria-checked'), 'true');
  get('detail-content').querySelectorAll('.detail-actions button')[1].click();
  await settle();
  assert.equal(get('detail-dialog').open, false);
  assert.deepEqual(calls.find((call) => call[0] === 'connect'), ['connect', { id: 'gmail' }]);
});

test('an app that is not connected offers the key first and this computer second', async () => {
  await show({ hub: { connectors: [app('notion', 'Notion'), app('zomato', 'Zomato')] } });
  row('Notion').querySelector('.addon-name').click();
  assert.deepEqual(get('detail-content').querySelectorAll('.detail-actions button').map((button) => button.textContent), ['Sign in on this computer only…', 'Connect']);
  get('detail-content').querySelector('.detail-actions button').click();
  assert.match(get('detail-content').textContent, /on this computer only/);
  row('Zomato').querySelector('.addon-name').click();
  assert.deepEqual(get('detail-content').querySelectorAll('.detail-actions button').map((button) => button.textContent), ['Connect']);
});

test('what the apps can do is not known: one line says so, without the bare words of a server', async () => {
  const note = () => [get('hub-tools-note').hidden, get('hub-tools-note').textContent];
  await show({ hub: { connectors: [app('notion', 'Notion', ON)], toolsError: 'not found' } });
  assert.deepEqual(note(), [false, 'What Notion can do could not be loaded. Your next message tries again.']);
  await show({ hub: { connectors: [app('notion', 'Notion', ON), app('zomato', 'Zomato', ON)], toolsError: 'ScaleMax could not be reached. Check your connection.' } });
  assert.deepEqual(note(), [false, 'What these apps can do could not be loaded. ScaleMax could not be reached. Check your connection. Your next message tries again.']);
  await show({ hub: { connectors: [app('notion', 'Notion', ON)] } });
  assert.deepEqual(note(), [true, '']);
});

test('the sign-ins of this computer: a switch for Google and for a server, a way out for a token nobody uses', async () => {
  // The lists are read when the page starts; here they are asked for again through the sign-in itself.
  credentials = { gmail: { connected: true, oauth: true, identity: 'me@example.com', lastStatus: 'ok' }, slack: { connected: true, hint: 'xoxb…', lastStatus: 'unsupported' }, 'google-drive': { connected: true, oauth: true, lastStatus: 'error', lastError: 'Google refused the sign-in' } };
  servers = [{ id: 'n1', name: 'Notion', transport: 'http', url: 'https://mcp.notion.com/mcp', enabled: true, lastStatus: 'ok', toolCount: 2, auth: { directoryId: 'notion' }, toolNames: ['notion-search', 'notion-fetch'] }];
  packs = [{ id: 'gmail', there: true, on: false, always: false }];
  hub = { available: false, reason: 'no_key', connectors: [], pending: [] };
  [...get('hub-list').children].find((node) => node.dataset.row === 'local:linear')?.querySelector('.addon-end button').click();
  await settle();
  const list = localApps(host);
  const of = (id) => list.find((item) => item.id === id);
  assert.deepEqual([of('gmail').state, of('gmail').pack, of('gmail').end[0].getAttribute('aria-checked')], ['connected', 'gmail', 'false'], 'the choice for all chats');
  assert.deepEqual([of('notion').state, of('notion').pack], ['connected', 'mcp:n1']);
  assert.deepEqual([of('google-drive').state, of('google-drive').line, of('google-drive').tone], ['attention', 'Google refused the sign-in', 'warn']);
  assert.deepEqual([of('slack').state, of('slack').line, of('slack').end[0].textContent], ['token', 'A token is saved. Chats do not use it.', 'Remove']);
  assert.equal(of('trello'), undefined, 'one that keeps nothing is not listed');
  calls.length = 0;
  of('gmail').end[0].fire('click', { currentTarget: of('gmail').end[0] });
  await settle();
  assert.deepEqual(calls[0], ['pack', { id: 'gmail', on: true }]);
  const [toggle] = localApps(host).find((item) => item.id === 'notion').end;
  toggle.fire('click', { currentTarget: toggle });
  await settle();
  const saved = calls.find((call) => call[0] === 'server')[1];
  assert.deepEqual([saved.id, saved.url, saved.enabled], ['n1', 'https://mcp.notion.com/mcp', false], 'the whole record, so nothing of it is lost');
});
