// What Add-ons > Apps shows of the apps of the ScaleMax key (src/hub-view.mjs): the website's own states.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appRank, cardState, connectFallback, initials, listedApps, notice, sameApps, statusLine, tone } from '../src/hub-view.mjs';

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
});

test('a row says what an app does, and what is wrong instead when something is', () => {
  const line = (item, pending = []) => statusLine(item, cardState(item, pending));
  assert.deepEqual(line(app('notion', { ...ON, accountLabel: 'me@example.com' })), { text: '', tone: '' }, 'who is signed in stands in the dialog');
  assert.deepEqual(line(app('notion')), { text: '', tone: '' });
  assert.deepEqual(line(app('notion', { ...ON, status: 'needs_reauth' })), { text: 'The sign-in has expired', tone: 'warn' });
  assert.deepEqual(line(app('notion', { ...ON, status: 'error', lastError: 'Notion said no.' })), { text: 'Notion said no.', tone: 'warn' });
  assert.equal(line(app('notion', { ...ON, status: 'error' })).text, 'The last request to this app failed');
  assert.deepEqual(line(app('notion'), ['notion']), { text: 'Finish signing in in your browser', tone: '' });
});

test('only apps that can be used are listed: one that cannot be connected yet is left out', () => {
  const list = [app('notion'), app('figma', { available: false }), app('canva', { ...ON, available: false }), app('custom-abcdefghij', { custom: true, available: false }), app('square', { available: false })];
  assert.deepEqual(listedApps(list, ['square']).map((item) => item.id), ['notion', 'canva', 'custom-abcdefghij', 'square']);
});

test('the well-known apps come first, all others share one place', () => {
  assert.ok(appRank({ id: 'gmail' }) < appRank({ id: 'google-drive' }));
  assert.ok(appRank({ id: 'zapier' }) < appRank({ id: 'attio' }));
  assert.equal(appRank({ id: 'attio' }), appRank({ id: 'zomato' }));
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

test('a connector of this computer that the list above can connect is not shown twice', () => {
  const local = [{ id: 'notion', name: 'Notion' }, { id: 'gdrive', name: 'Google Drive' }, { id: 'postgresql', name: 'PostgreSQL' }, { id: 'canva', name: 'Canva' }, { id: 'mine', name: 'Mine' }];
  const hub = [app('notion'), app('google-drive', { name: 'Google Drive' }), app('canva', { available: false }), app('custom-abcdefghij', { name: 'Mine', custom: true })];
  assert.deepEqual([...sameApps(local, hub)].sort(), ['gdrive', 'notion'], 'same id or same name; not one the list cannot connect yet, not a server added by address');
  assert.deepEqual([...sameApps([{ id: 'jira', name: 'Jira' }, { id: 'confluence', name: 'Confluence' }], [app('atlassian')])], ['jira', 'confluence'], 'one sign-in serves both');
  assert.deepEqual([...sameApps(local, [])], [], 'without the list (no ScaleMax key) everything on this computer is shown');
});

test('the note at the top says what to do when the list cannot be shown', () => {
  assert.deepEqual(notice({ loaded: true, available: true }), { text: '', action: '' });
  assert.deepEqual(notice({ loaded: false }), { text: '', action: '' }, 'nothing before the first answer');
  assert.equal(notice({ bridge: false }).action, '');
  assert.match(notice({ bridge: false }).text, /desktop app/);
  const noKey = notice({ loaded: true, available: false, reason: 'no_key' });
  assert.deepEqual(noKey, { text: 'More apps connect with a ScaleMax key.', action: 'settings' });
  const other = notice({ loaded: true, available: false, reason: 'not_scalemax' });
  assert.equal(other.action, 'settings');
  assert.match(other.text, /ScaleMax is your provider/);
  assert.deepEqual(notice({ loaded: true, available: true, error: { code: 'HUB_UNREACHABLE', message: 'ScaleMax could not be reached. Check your connection.' } }),
    { text: 'ScaleMax could not be reached. Check your connection.', action: 'retry' });
  assert.deepEqual(notice({ loaded: true, available: false, error: { code: 'HUB_UNREACHABLE', message: 'ScaleMax could not be reached. Check your connection.' } }),
    { text: 'ScaleMax could not be reached. Check your connection. Your connected apps show again as soon as it answers.', action: 'retry' }, 'never read: what is connected is not known');
  const refused = notice({ loaded: true, available: true, error: { code: 'HUB_KEY_REFUSED', message: 'This key is suspended.' } });
  assert.equal(refused.action, 'settings');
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
