// What Add-ons shows, worked out without a page (src/addons-view.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  TOKEN_ONLY_CONNECTORS, TOOLS, appLine, chatAddOns, chatChoice, matchesWords, toolRows, tokensText, usedAddOns,
} from '../src/addons-view.mjs';
import { CONNECTOR_CATALOG } from '../src/connector-catalog.js';
import { MCP_SIGN_IN } from '../src/mcp-directory.js';

const packs = new URL('../lib/add-ons.cjs', import.meta.url);

test('the cards that only keep a token are main\'s list, and every other one brings tools', () => {
  const ids = new Set(CONNECTOR_CATALOG.map((entry) => entry.id));
  assert.equal(TOKEN_ONLY_CONNECTORS.length, 22);
  for (const id of TOKEN_ONLY_CONNECTORS) assert.ok(ids.has(id), id);
  const main = existsSync(packs) ? createRequire(import.meta.url)('../lib/add-ons.cjs').TOKEN_ONLY_CONNECTORS : null;
  if (main) assert.deepEqual([...TOKEN_ONLY_CONNECTORS], [...main]);
  const rest = [...ids].filter((id) => !TOKEN_ONLY_CONNECTORS.includes(id)).sort();
  assert.deepEqual(rest, [...Object.keys(MCP_SIGN_IN), 'github', 'gmail', 'google-drive', 'google-calendar'].sort());
});

test('an app\'s line starts with a verb and says what it can change', () => {
  const verb = /^(?:Search|Read|Run|Create)\b/;
  for (const entry of CONNECTOR_CATALOG) {
    if (TOKEN_ONLY_CONNECTORS.includes(entry.id)) continue;
    const line = appLine(entry, { local: true });
    assert.match(line, verb, entry.id);
    assert.notEqual(line, entry.description, `${entry.id} has a line of its own`);
    assert.ok(line.length <= 72 && !line.endsWith('.'), `${entry.id}: ${line}`);
  }
  // Mail is sent only by the sign-in of this computer: the tools of the ScaleMax key write drafts.
  assert.match(appLine({ id: 'gmail' }, { local: true }), /\bsend\b/);
  assert.doesNotMatch(appLine({ id: 'gmail' }), /\bsend\b/);
  assert.match(appLine({ id: 'stripe' }), /refunds/);
  assert.equal(appLine({ id: 'zomato', description: 'Find restaurants and order food.' }), 'Find restaurants and order food', 'the catalogue\'s own words');
  assert.equal(appLine({ id: 'gmail', custom: true, description: 'mine' }), 'mine', 'a server that calls itself so');
  assert.equal(appLine({ id: 'constructor' }), '');
});

test('the lines of Google match the tools of the app', () => {
  const google = readFileSync(new URL('../lib/google-tools.cjs', import.meta.url), 'utf8');
  const names = [...google.matchAll(/^ {4}name: '((?:gmail|drive|calendar)_\w+)'/gm)].map((match) => match[1]);
  assert.deepEqual(names, ['gmail_search', 'gmail_read', 'gmail_draft', 'gmail_send', 'drive_search', 'drive_read', 'drive_upload', 'calendar_list', 'calendar_create', 'calendar_update']);
});

test('a search finds every word, in any order, accents and capitals aside', () => {
  assert.ok(matchesWords('  CAFE plan ', 'Café Planner'));
  assert.ok(matchesWords('pages notion', 'Notion', 'Search and write pages', undefined));
  assert.ok(!matchesWords('pages calendar', 'Notion', 'pages'));
  assert.ok(matchesWords('', 'anything'));
});

test('Tools: what main says of each, and its figure only when it is known', () => {
  const rows = toolRows([
    { id: 'documents', there: true, on: true, always: true, tools: 5, tokens: 1420 }, { id: 'specs', there: false, on: false, tools: 4, tokens: null }, { id: 'gmail', there: true, on: true },
  ]);
  assert.deepEqual(rows.map((row) => row.id), TOOLS.map((tool) => tool.id));
  const [documents, browser] = rows;
  assert.deepEqual([documents.on, documents.always, documents.there, documents.tokens, tokensText(documents.tokens)], [true, true, true, 1420, '1,420']);
  assert.deepEqual([browser.known, browser.on, tokensText(browser.tokens)], [false, true, ''], 'not answered yet');
  assert.equal(rows.at(-1).on, false);
  for (const tool of TOOLS) assert.ok(tool.line && tool.about && !tool.line.endsWith('.'), tool.id);
  // The safety of the browser stays said.
  assert.match(TOOLS.find((tool) => tool.id === 'browser').about, /never types passwords or card numbers/);
  assert.equal(tokensText(0), '');
});

const LIST = [
  { id: 'documents', name: 'Documents', there: true, on: true }, { id: 'computer', name: 'Computer', there: true, on: true },
  { id: 'gmail', name: 'Gmail', there: false, on: true }, { id: 'app:linear', name: 'Linear', there: true, on: true }, { id: 'mcp:files', name: 'Filesystem', there: true, on: false },
];
const reply = (...ids) => ({ role: 'assistant', text: 'x', addOns: ids.map((id) => ({ id })) });

test('the add-ons of a chat: in use first, then ready, then off; one that cannot be used is not listed', () => {
  const task = { messages: [{ role: 'user', text: 'a' }, reply('app:linear'), reply('app:linear', 'computer')], addOns: { off: ['computer'], on: [] } };
  assert.deepEqual(usedAddOns(task), ['app:linear', 'computer']);
  assert.deepEqual(chatAddOns(LIST, task).map((item) => [item.id, item.state]), [['app:linear', 'used'], ['documents', 'ready'], ['computer', 'off'], ['mcp:files', 'off']]);
  assert.equal(chatAddOns(LIST, task).find((item) => item.id === 'computer').name, 'Clipboard and apps', 'the name the page uses');
  assert.deepEqual(chatAddOns(LIST, null).map((item) => item.state), ['ready', 'ready', 'ready', 'off']);
  assert.deepEqual(chatAddOns(null, task), []);
});

test('the chat\'s choice counts before the one for all chats, and leaves nothing behind when they agree', () => {
  const files = LIST[4];
  const on = chatChoice({}, files, true);
  assert.deepEqual(on, { off: [], on: ['mcp:files'] });
  assert.equal(chatAddOns(LIST, { addOns: on }).find((item) => item.id === 'mcp:files').state, 'ready');
  const off = chatChoice({ addOns: on }, files, false);
  assert.deepEqual(off, { off: ['mcp:files'], on: [] });
  assert.deepEqual(chatChoice({}, LIST[0], false), { off: ['documents'], on: [] });
  assert.equal(chatChoice({ addOns: { off: ['documents'], on: [] } }, LIST[0], true), null, 'as for all chats again');
  assert.deepEqual(chatChoice({ addOns: { off: ['computer'], on: ['x'] } }, LIST[0], false), { off: ['computer', 'documents'], on: ['x'] }, 'the others stay');
});
