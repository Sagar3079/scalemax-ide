// What the Connectors page shows (src/hub-view.mjs): the same card states as the website's page.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL, CONNECTED, CUSTOM, cardState, isMine, categories, matches, initials, tone, statusLine, ordered, sameApps,
  notice, connectFallback, summary,
} from '../src/hub-view.mjs';

function app(id, extra = {}) {
  return {
    id, name: id[0].toUpperCase() + id.slice(1), category: 'Work', description: `${id} things`, authKind: 'oauth',
    available: true, acceptsToken: false, connected: false, enabled: false, status: '', accountLabel: '', lastError: '', custom: false,
    ...extra,
  };
}
const ON = { connected: true, enabled: true, status: 'active' };

test('a card is in one state, the website\'s own', () => {
  assert.equal(cardState(app('notion')), 'connect');
  assert.equal(cardState(app('deepwiki', { authKind: 'none' })), 'turn_on');
  assert.equal(cardState(app('github', { authKind: 'token' })), 'token');
  assert.equal(cardState(app('canva', { available: false })), 'coming_soon');
  assert.equal(cardState(app('notion', ON)), 'connected');
  assert.equal(cardState(app('notion', { ...ON, status: 'needs_reauth' })), 'attention');
  assert.equal(cardState(app('notion', { ...ON, status: 'error' })), 'attention');
  assert.equal(cardState(app('notion'), ['notion']), 'pending', 'a sign-in is open in the browser');
  assert.equal(cardState(app('notion', { ...ON, status: 'needs_reauth' }), ['notion']), 'pending', 'reconnecting');
  assert.equal(cardState(app('canva', { ...ON, available: false })), 'connected', 'connected before it was taken off the list: still shown as connected');
  assert.ok(isMine(app('notion', ON)));
  assert.ok(isMine(app('notion'), ['notion']));
  assert.ok(!isMine(app('notion')));
});

test('the status line says who is signed in, what is wrong, or what a click does', () => {
  const line = (item, pending = [], tools = 0) => statusLine(item, cardState(item, pending), tools);
  assert.deepEqual(line(app('notion', { ...ON, accountLabel: 'me@example.com' }), [], 12), { text: 'Signed in as me@example.com · 12 tools in chat', tone: 'ok' });
  assert.deepEqual(line(app('notion', ON), [], 1), { text: '1 tool in chat', tone: 'ok' });
  assert.deepEqual(line(app('notion', ON)), { text: 'Connected', tone: 'ok' });
  assert.deepEqual(line(app('notion', { ...ON, enabled: false }), [], 12), { text: 'Off: not used in chat until you turn it on.', tone: '' });
  assert.deepEqual(line(app('notion', { ...ON, status: 'needs_reauth' })), { text: 'The sign-in expired. Reconnect to keep using it.', tone: 'warn' });
  assert.deepEqual(line(app('notion', { ...ON, status: 'error', lastError: 'Notion said no.' })), { text: 'Notion said no.', tone: 'warn' });
  assert.equal(line(app('notion', { ...ON, status: 'error' })).text, 'The last request to this app failed. Reconnect to fix it.');
  assert.equal(line(app('notion'), ['notion']).tone, 'wait');
  assert.equal(line(app('canva', { available: false, unavailableReason: 'Waiting for Canva\'s review' })).text, 'Waiting for Canva\'s review');
  assert.equal(line(app('canva', { available: false })).text, '', 'the tag and the button already say it');
  assert.equal(line(app('canva', { available: false, unavailableReason: 'Coming soon' })).text, '');
  assert.equal(line(app('deepwiki', { authKind: 'none' })).text, 'No sign-in needed');
  assert.match(line(app('github', { authKind: 'token' })).text, /token/);
  assert.match(line(app('notion')).text, /browser/);
});

test('chips are the categories with the most apps first; servers added by address have their own', () => {
  const list = [app('a', { category: 'Docs' }), app('b', { category: 'Code' }), app('c', { category: 'Code' }), app('custom-abcdefghij', { custom: true, category: 'Custom' }), app('d', { category: '' })];
  assert.deepEqual(categories(list), ['Code', 'Docs']);
  assert.deepEqual(categories([]), []);
});

test('the search looks in the name, the purpose and the category, every word, accents aside', () => {
  const notion = app('notion', { name: 'Notion', category: 'Docs & knowledge', description: 'Search, read and update pages.' });
  assert.ok(matches(notion, {}));
  assert.ok(matches(notion, { query: '  NOTION ' }));
  assert.ok(matches(notion, { query: 'pages knowledge' }));
  assert.ok(!matches(notion, { query: 'pages calendar' }));
  assert.ok(matches(app('x', { name: 'Café Planner' }), { query: 'cafe' }));
  assert.ok(matches(notion, { category: 'Docs & knowledge' }));
  assert.ok(!matches(notion, { category: 'Developer tools' }));
  assert.ok(!matches(notion, { category: CONNECTED }));
  assert.ok(matches(notion, { category: CONNECTED, pending: ['notion'] }), 'a sign-in under way counts');
  assert.ok(matches(app('notion', ON), { category: CONNECTED }));
  const custom = app('custom-abcdefghij', { custom: true, category: 'Docs & knowledge' });
  assert.ok(matches(custom, { category: CUSTOM }));
  assert.ok(!matches(notion, { category: CUSTOM }));
  assert.ok(!matches(custom, { category: 'Docs & knowledge' }), 'a server added by address is under its own chip only');
  assert.ok(matches(custom, { category: ALL }));
});

test('badge letters and tint come from the name and the id alone', () => {
  assert.equal(initials('Notion'), 'N');
  assert.equal(initials('Google Drive'), 'GD');
  assert.equal(initials('monday.com'), 'MC');
  assert.equal(initials('  '), '?');
  assert.equal(initials('🚀 Launch pad'), 'LP');
  assert.equal(initials('Ünïcode app'), 'ÜA');
  for (const id of ['notion', 'github', 'google-drive', '']) {
    assert.ok(Number.isInteger(tone(id)) && tone(id) >= 0 && tone(id) <= 5, id);
    assert.equal(tone(id), tone(id));
  }
});

test('what needs attention comes first, then waiting, then connected, then the list in its own order', () => {
  const list = [app('a'), app('b', ON), app('c'), app('d', { ...ON, status: 'needs_reauth' }), app('e', ON)];
  assert.deepEqual(ordered(list, ['c']).map((item) => item.id), ['d', 'c', 'b', 'e', 'a']);
  assert.deepEqual(list.map((item) => item.id), ['a', 'b', 'c', 'd', 'e'], 'the list itself is left alone');
});

test('a connector of this computer that the list above can connect is not shown twice', () => {
  const local = [{ id: 'notion', name: 'Notion' }, { id: 'gdrive', name: 'Google Drive' }, { id: 'postgresql', name: 'PostgreSQL' }, { id: 'canva', name: 'Canva' }, { id: 'mine', name: 'Mine' }];
  const hub = [app('notion'), app('google-drive', { name: 'Google Drive' }), app('canva', { available: false }), app('custom-abcdefghij', { name: 'Mine', custom: true })];
  assert.deepEqual([...sameApps(local, hub)].sort(), ['gdrive', 'notion'], 'same id or same name; not one the list cannot connect yet, not a server added by address');
  assert.deepEqual([...sameApps(local, [])], [], 'without the list (no ScaleMax key) everything on this computer is shown');
});

test('the note at the top says what to do when the list cannot be shown', () => {
  assert.deepEqual(notice({ loaded: true, available: true }), { text: '', action: '' });
  assert.deepEqual(notice({ loaded: false }), { text: '', action: '' }, 'nothing before the first answer');
  assert.equal(notice({ bridge: false }).action, '');
  assert.match(notice({ bridge: false }).text, /desktop app/);
  const noKey = notice({ loaded: true, available: false, reason: 'no_key' });
  assert.equal(noKey.action, 'assistant');
  assert.match(noKey.text, /Add your ScaleMax key in Assistant/);
  assert.match(noKey.text, /dashboard\.scalemax\.pro/);
  const other = notice({ loaded: true, available: false, reason: 'not_scalemax' });
  assert.equal(other.action, 'assistant');
  assert.match(other.text, /ScaleMax as the provider/);
  assert.deepEqual(notice({ loaded: true, available: true, error: { code: 'HUB_UNREACHABLE', message: 'ScaleMax could not be reached. Check your connection.' } }),
    { text: 'ScaleMax could not be reached. Check your connection.', action: 'retry' });
  const refused = notice({ loaded: true, available: true, error: { code: 'HUB_KEY_REFUSED', message: 'This key is suspended.' } });
  assert.equal(refused.action, 'assistant');
  assert.match(refused.text, /^This key is suspended\./);
});

test('a refused sign-in asks for a token only where a token can work', () => {
  assert.equal(connectFallback('HUB_USE_TOKEN_ENDPOINT', app('github')), 'token');
  assert.equal(connectFallback('HUB_NEEDS_TOKEN', app('custom-abcdefghij', { custom: true })), 'token');
  assert.equal(connectFallback('HUB_SIGN_IN_NOT_ALLOWED', app('hubspot', { tokenHint: 'A private app token.' })), 'token');
  assert.equal(connectFallback('HUB_SIGN_IN_NOT_ALLOWED', app('hubspot', { acceptsToken: true })), 'token');
  assert.equal(connectFallback('HUB_SIGN_IN_NOT_ALLOWED', app('hubspot')), 'message');
  assert.equal(connectFallback('HUB_CONNECTOR_UNAVAILABLE', app('canva')), 'message');
  assert.equal(connectFallback(undefined, app('canva')), 'message');
});

test('the count above the list', () => {
  assert.equal(summary([app('a', ON), app('b'), app('c')], ['b']), '1 connected · 1 waiting for sign-in · 3 apps');
  assert.equal(summary([app('a')], []), '0 connected · 1 app');
  assert.equal(summary([app('a', ON)], ['a']), '1 connected · 1 app', 'reconnecting is not counted twice');
});
