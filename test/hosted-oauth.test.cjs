'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HOSTED_CLIENTS, HOSTED_CONNECTORS, slotState, hostedClientFor, hostedClients } = require('../lib/hosted-oauth.cjs');
const { createConnectorStore } = require('../lib/connectors.cjs');
const { OAUTH_PROVIDERS } = require('../lib/oauth-catalog.cjs');

const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const STORAGE = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`enc:${value}`),
  decryptString: (buffer) => buffer.toString().replace(/^enc:/, ''),
};

function memoryStore() {
  let state = {};
  return {
    readAll: () => structuredClone(state),
    update(mutator) {
      const draft = structuredClone(state);
      const result = mutator(draft);
      state = result === undefined ? draft : result;
      return structuredClone(state);
    },
    snapshot: () => structuredClone(state),
  };
}

test('the shipped hosted slots are well-formed: empty (off) or a real Google desktop client', () => {
  assert.deepEqual(Object.keys(HOSTED_CLIENTS), ['google']);
  assert.ok(Object.isFrozen(HOSTED_CLIENTS) && Object.isFrozen(HOSTED_CLIENTS.google));
  for (const [provider, client] of Object.entries(HOSTED_CLIENTS)) {
    assert.deepEqual(Object.keys(client).sort(), ['clientId', 'clientSecret'], provider);
    assert.notEqual(slotState(provider, client), 'invalid', `${provider} is filled in wrongly`);
  }
  assert.deepEqual(HOSTED_CONNECTORS, { gmail: 'google', 'google-drive': 'google', 'google-calendar': 'google' });
  for (const id of Object.keys(HOSTED_CONNECTORS)) assert.ok(Object.hasOwn(OAUTH_PROVIDERS, id), id);
});

test('slot formats: empty is off, a desktop client id is on, anything else is invalid and stays off', () => {
  assert.equal(slotState('google', { clientId: '' }), 'off');
  assert.equal(slotState('google', { clientId: '', clientSecret: '' }), 'off');
  assert.equal(slotState('google', { clientId: CLIENT_ID }), 'on');
  assert.equal(slotState('google', { clientId: CLIENT_ID, clientSecret: 'GOCSPX-abcdefghijklmnopqrstuvwx' }), 'on');
  for (const client of [
    { clientId: 'my-client' },
    { clientId: `${CLIENT_ID} ` },
    { clientId: CLIENT_ID.replace('.apps.googleusercontent.com', '.example.com') },
    { clientId: CLIENT_ID, clientSecret: 'secret' },
    { clientId: '', clientSecret: 'GOCSPX-abcdefghijklmnopqrstuvwx' },
    { clientId: 42 },
    null,
  ]) assert.equal(slotState('google', client), 'invalid', JSON.stringify(client));
  assert.equal(slotState('other', { clientId: CLIENT_ID }), 'invalid');
  assert.equal(hostedClientFor('gmail', { google: { clientId: 'typo' } }), null);
});

test('off: no card has a hosted client', () => {
  const off = { google: { clientId: '', clientSecret: '' } };
  for (const id of ['gmail', 'google-drive', 'google-calendar', 'github']) assert.equal(hostedClientFor(id, off), null, id);
  assert.deepEqual(hostedClients(off), {});
});

test('on: the three Google cards share the client; nothing else gets it', () => {
  const on = { google: { clientId: CLIENT_ID, clientSecret: '' } };
  assert.deepEqual(hostedClientFor('gmail', on), { provider: 'google', clientId: CLIENT_ID, clientSecret: '' });
  assert.deepEqual(Object.keys(hostedClients(on)), ['gmail', 'google-drive', 'google-calendar']);
  assert.equal(hostedClientFor('github', on), null);
  assert.equal(hostedClientFor('constructor', on), null);
});

function fakeOAuth(expiresIn = 30) {
  const calls = [];
  return {
    calls,
    async authorize(config, options) {
      calls.push({ method: 'authorize', config, clientId: options.clientId, clientSecret: options.clientSecret, port: options.port });
      return { accessToken: 'ya29.hosted-access-token-0123', refreshToken: '1//hosted-refresh-token', expiresIn };
    },
    async refresh(config, options) {
      calls.push({ method: 'refresh', clientId: options.clientId, clientSecret: options.clientSecret, refreshToken: options.refreshToken });
      return { accessToken: 'ya29.hosted-refreshed-token-4567', expiresIn: 3600 };
    },
    async fetchIdentity() { return { status: 200, identity: 'me@example.com' }; },
  };
}

function connectorsWith(hosted, clock = { now: 1_700_000_000_000 }, expiresIn = 30) {
  const oauth = fakeOAuth(expiresIn);
  const store = memoryStore();
  const connectors = createConnectorStore({
    store, safeStorage: STORAGE, now: () => clock.now, oauth, oauthConfigs: OAUTH_PROVIDERS,
    fetchImpl: async () => { throw new Error('no network in this test'); },
    hostedClients: hostedClients(hosted),
  });
  return { connectors, oauth, store, clock };
}

test('hosted off: the cards keep the own-app path and one-click sign-in is refused', async () => {
  const { connectors, oauth } = connectorsWith({ google: { clientId: '' } });
  assert.equal(connectors.getOAuthConfig({ id: 'gmail' }).hosted, false);
  await assert.rejects(connectors.startOAuth({ id: 'gmail', hosted: true }, { openExternal: async () => {} }), /One-click sign-in is not available/);
  await assert.rejects(connectors.startOAuth({ id: 'gmail' }, { openExternal: async () => {} }), /Save an OAuth client ID/);
  assert.equal(oauth.calls.length, 0);
});

test('hosted on: Connect signs in with ScaleMax\'s client on the loopback port, and refreshes use it', async () => {
  const { connectors, oauth, store, clock } = connectorsWith({ google: { clientId: CLIENT_ID } });
  const config = connectors.getOAuthConfig({ id: 'google-drive' });
  assert.equal(config.hosted, true);
  // The client ID is not shown as the user's own app.
  assert.equal(config.configured, false);
  assert.equal(config.clientId, '');
  await assert.rejects(connectors.startOAuth({ id: 'gmail', hosted: 'yes' }, { openExternal: async () => {} }), /true or false/);
  const entry = await connectors.startOAuth({ id: 'google-drive', hosted: true }, { openExternal: async () => {} });
  assert.equal(entry.connected, true);
  assert.equal(entry.identity, 'me@example.com');
  const [authorize] = oauth.calls;
  assert.equal(authorize.clientId, CLIENT_ID);
  assert.equal(authorize.clientSecret, '');
  assert.equal(authorize.port, 53682);
  assert.equal(authorize.config.pkce, true);
  assert.match(authorize.config.scopes, /drive\.readonly/);
  assert.match(authorize.config.scopes, /drive\.file/);
  assert.equal(store.snapshot().connectors['google-drive'].oauthClient, 'hosted');
  assert.equal(JSON.stringify(store.snapshot()).includes(CLIENT_ID), false);
  // The token expires within the refresh window: the next use refreshes with the hosted client.
  clock.now += 10_000;
  const seen = [];
  await connectors.withAccessToken({ id: 'google-drive' }, async (token) => { seen.push(token); return { status: 200 }; });
  assert.deepEqual(seen, ['ya29.hosted-refreshed-token-4567']);
  const refresh = oauth.calls.find((call) => call.method === 'refresh');
  assert.deepEqual(refresh, { method: 'refresh', clientId: CLIENT_ID, clientSecret: '', refreshToken: '1//hosted-refresh-token' });
});

test('hosted on: with no app of their own the dialog sign-in also uses the hosted client; a saved own app wins', async () => {
  const { connectors, oauth, store } = connectorsWith({ google: { clientId: CLIENT_ID } });
  await connectors.startOAuth({ id: 'gmail' }, { openExternal: async () => {} });
  assert.equal(oauth.calls[0].clientId, CLIENT_ID);
  assert.equal(store.snapshot().connectors.gmail.oauthClient, 'hosted');
  const own = '999999999-ownownownownownownown.apps.googleusercontent.com';
  connectors.saveOAuthConfig({ id: 'gmail', clientId: own });
  await connectors.startOAuth({ id: 'gmail' }, { openExternal: async () => {} });
  assert.equal(oauth.calls.at(-1).clientId, own);
  assert.equal(store.snapshot().connectors.gmail.oauthClient, undefined);
  // One-click still means ScaleMax's app, whatever the user saved.
  await connectors.startOAuth({ id: 'gmail', hosted: true }, { openExternal: async () => {} });
  assert.equal(oauth.calls.at(-1).clientId, CLIENT_ID);
});

test('withAccessToken retries a 401 with a refreshed token once, and only for OAuth', async () => {
  const { connectors, oauth } = connectorsWith({ google: { clientId: CLIENT_ID } }, undefined, 3600);
  await connectors.startOAuth({ id: 'gmail', hosted: true }, { openExternal: async () => {} });
  oauth.calls.length = 0;
  const tokens = [];
  const result = await connectors.withAccessToken({ id: 'gmail' }, async (token) => { tokens.push(token); return { status: tokens.length === 1 ? 401 : 200 }; });
  assert.deepEqual(result, { status: 200 });
  assert.deepEqual(tokens, ['ya29.hosted-access-token-0123', 'ya29.hosted-refreshed-token-4567']);
  assert.equal(oauth.calls.filter((call) => call.method === 'refresh').length, 1);
  // Still 401 after the refresh: the answer is returned as it is, with no loop.
  const again = [];
  const still = await connectors.withAccessToken({ id: 'gmail' }, async (token) => { again.push(token); return { status: 401 }; });
  assert.deepEqual(still, { status: 401 });
  assert.equal(again.length, 2);
  // A pasted access token has nothing to refresh.
  connectors.save({ id: 'google-calendar', token: 'ya29.pasted-token-0123456789' });
  const pasted = [];
  await connectors.withAccessToken({ id: 'google-calendar' }, async (token) => { pasted.push(token); return { status: 401 }; });
  assert.equal(pasted.length, 1);
  await assert.rejects(connectors.withAccessToken({ id: 'google-drive' }, async () => ({ status: 200 })), /Connect this service first/);
});
