'use strict';
// "Top up" (lib/topup-link.cjs): the browser opens ScaleMax's top-up page already signed in, through
// a one-time link the app asks for with the saved key (lib/provider.cjs accountLinkFetch).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createTopupLink, trustedLink, MESSAGES, SIGN_IN_URL, PLANS_URL, TOP_UP_PAGES,
} = require('../lib/topup-link.cjs');
const { createProvider } = require('../lib/provider.cjs');

const TOKEN = 'ab'.repeat(32);
const LINK = `https://dashboard.scalemax.pro/api/user/partner-login?token=${TOKEN}`;
const KEY = 'sm_live_test_key_1234567890';

function json(status, body) {
  return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

/** A provider that answers the link request with `answer` (a response, or a function making one). */
function fakeProvider(answer, { available = true } = {}) {
  const calls = [];
  return {
    calls,
    hubAccount: () => (available ? { available: true, fingerprint: 'aaaa' } : { available: false, reason: 'no_key' }),
    accountLinkFetch: async (init) => {
      calls.push(init);
      return typeof answer === 'function' ? answer(init) : answer;
    },
  };
}

function topup(provider, extra = {}) {
  const opened = [];
  const link = createTopupLink({ provider, openExternal: async (url) => { opened.push(url); }, ...extra });
  return { link, opened };
}

test('only a one-time link on ScaleMax\'s own sign-in address is trusted', () => {
  assert.equal(trustedLink(LINK), LINK);
  for (const bad of [
    undefined, null, 7, '', 'not a url',
    LINK.replace('https://', 'http://'),
    LINK.replace('dashboard.scalemax.pro', 'dashboard.scalemax.pro.evil.example'),
    LINK.replace('dashboard.scalemax.pro', 'evil.example'),
    LINK.replace('https://', 'https://user:pass@'),
    LINK.replace('/api/user/partner-login', '/api/user/partner-login/'),
    LINK.replace('/api/user/partner-login', '/login'),
    `${LINK}&next=https://evil.example`,
    `${LINK}&token=${TOKEN}`,
    `${LINK}#frag`,
    LINK.replace(TOKEN, TOKEN.slice(2)),
    LINK.replace(TOKEN, TOKEN.toUpperCase()),
    LINK.replace(TOKEN, `${TOKEN.slice(0, 62)}zz`),
    'https://dashboard.scalemax.pro/api/user/partner-login',
    `javascript:alert(1)//${LINK}`,
    `${LINK}${'&'.repeat(400)}`,
  ]) {
    assert.equal(trustedLink(bad), null, String(bad).slice(0, 80));
  }
});

test('with a key saved, Top up asks for a link and opens it signed in', async () => {
  const provider = fakeProvider(json(200, { ok: true, url: LINK, next: '/billing', expires_at: '2026-12-05T10:05:00.000Z' }));
  const { link, opened } = topup(provider);
  const result = await link.open();
  assert.deepEqual(opened, [LINK]);
  assert.deepEqual(result, { signedIn: true, outcome: 'signed_in', message: MESSAGES.signed_in });
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(JSON.parse(provider.calls[0].body), { next: '/billing' });
  assert.ok(provider.calls[0].signal instanceof AbortSignal, 'the request has a time limit');
  assert.ok(!JSON.stringify(result).includes(TOKEN), 'the link never goes back to the window');
});

test('without a ScaleMax key, Top up opens the plans page and asks nothing', async () => {
  const provider = fakeProvider(json(200, { ok: true, url: LINK }), { available: false });
  const { link, opened } = topup(provider);
  const result = await link.open();
  assert.deepEqual(opened, [PLANS_URL]);
  assert.equal(result.outcome, 'no_key');
  assert.equal(result.signedIn, false);
  assert.equal(provider.calls.length, 0);
  const broken = { hubAccount() { throw new Error('store unreadable'); }, accountLinkFetch: async () => json(200, {}) };
  const second = topup(broken);
  assert.equal((await second.link.open()).outcome, 'no_key');
  assert.deepEqual(second.opened, [PLANS_URL]);
});

test('every refusal still opens the sign-in page, with the reason in words', async () => {
  const cases = [
    [json(409, { ok: false, code: 'link_unavailable', error: 'x' }), 'link_unavailable'],
    [json(401, { ok: false, code: 'invalid_key', error: 'x' }), 'key_refused'],
    [json(403, { ok: false, code: 'key_unavailable', error: 'x' }), 'key_refused'],
    [json(429, { ok: false, code: 'rate_limited', error: 'x' }), 'rate_limited'],
    [json(429, 'Too many requests'), 'rate_limited'],
    [json(404, '<html>not found</html>'), 'unreachable'],
    [json(502, { ok: false }), 'unreachable'],
    [json(200, { ok: true, url: 'https://evil.example/api/user/partner-login?token=' + TOKEN }), 'unreachable'],
    [json(200, { ok: true }), 'unreachable'],
    [json(200, [LINK]), 'unreachable'],
    [json(201, { ok: true, url: LINK }), 'unreachable'],
    [json(200, { ok: false, url: LINK }), 'unreachable'],
    [json(200, JSON.stringify({ ok: true, url: LINK, pad: 'x'.repeat(20000) })), 'unreachable'],
    [{ status: 200, text: async () => { throw new Error('cut'); } }, 'unreachable'],
    [() => { throw new Error('offline'); }, 'unreachable'],
  ];
  for (const [answer, outcome] of cases) {
    const { link, opened } = topup(fakeProvider(answer));
    const result = await link.open();
    assert.deepEqual(opened, [SIGN_IN_URL], outcome);
    assert.deepEqual(result, { signedIn: false, outcome, message: MESSAGES[outcome] });
  }
});

test('what the window is told never names a link, a key or a supplier', () => {
  for (const [outcome, message] of Object.entries(MESSAGES)) {
    assert.ok(message.length > 20 && message.length < 200, outcome);
    assert.doesNotMatch(message, /https?:|token|sm_live|sm_trial/i, outcome);
  }
  assert.equal(SIGN_IN_URL, 'https://dashboard.scalemax.pro/login?next=/billing');
  assert.equal(PLANS_URL, 'https://dashboard.scalemax.pro/pricing');
});

test('voice Top up asks for the Voice credits page, not the token page', async () => {
  const provider = fakeProvider(json(200, { ok: true, url: LINK, next: '/voice/credits' }));
  const { link, opened } = topup(provider);
  const result = await link.open({ next: '/voice/credits' });
  assert.deepEqual(JSON.parse(provider.calls[0].body), { next: '/voice/credits' });
  assert.deepEqual(opened, [LINK]);
  assert.equal(result.outcome, 'signed_in');
  assert.equal(TOP_UP_PAGES.includes('/voice/credits'), true);
});

test('a dashboard that cannot sign in to Voice credits yet still opens that page, never the token page', async () => {
  const refused = topup(fakeProvider(json(400, { ok: false, code: 'invalid_next', error: 'x' })));
  const result = await refused.link.open({ next: '/voice/credits' });
  assert.deepEqual(refused.opened, ['https://dashboard.scalemax.pro/voice/credits']);
  assert.deepEqual(result, { signedIn: false, outcome: 'page_opened', message: MESSAGES.page_opened });
  const offline = topup(fakeProvider(() => { throw new Error('offline'); }));
  assert.equal((await offline.link.open({ next: '/voice/credits' })).outcome, 'unreachable');
  assert.deepEqual(offline.opened, ['https://dashboard.scalemax.pro/login?next=/voice/credits']);
  const noKey = topup(fakeProvider(json(200, { ok: true, url: LINK }), { available: false }));
  assert.equal((await noKey.link.open({ next: '/voice/credits' })).outcome, 'no_key');
  assert.deepEqual(noKey.opened, [PLANS_URL]);
});

test('only the pages on the list can be asked for; anything else is the token page', async () => {
  for (const next of [undefined, '', '/admin', 'https://evil.example/', '/voice/credits/../admin', '/billing?x=1', 42, { toString: () => '/voice/credits' }]) {
    const provider = fakeProvider(json(200, { ok: true, url: LINK }));
    const { link } = topup(provider);
    await link.open(next === undefined ? undefined : { next });
    assert.deepEqual(JSON.parse(provider.calls[0].body), { next: '/billing' }, String(next));
  }
});

test('a Voice Top up right after a token Top up opens its own page', async () => {
  let clock = 1000;
  const provider = fakeProvider((init) => json(200, { ok: true, url: LINK, next: JSON.parse(init.body).next }));
  const { link, opened } = topup(provider, { now: () => clock });
  await link.open();
  clock += 500;
  await link.open({ next: '/voice/credits' });
  assert.deepEqual(provider.calls.map((call) => JSON.parse(call.body).next), ['/billing', '/voice/credits']);
  assert.equal(opened.length, 2);
  clock += 500;
  await link.open({ next: '/voice/credits' });
  assert.equal(provider.calls.length, 2, 'a quick second click of the same page reuses it');
});

test('quick repeat clicks make one link and open one page', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let clock = 1000;
  const provider = fakeProvider(async () => { await gate; return json(200, { ok: true, url: LINK }); });
  const { link, opened } = topup(provider, { now: () => clock });
  const first = link.open();
  const second = link.open();
  assert.equal(first, second, 'a click while one is running joins it');
  release();
  await first;
  clock += 1000;
  const third = await link.open();
  assert.equal(third.outcome, 'signed_in');
  assert.equal(provider.calls.length, 1, 'a click right after reuses the page just opened');
  assert.deepEqual(opened, [LINK]);
  clock += 5000;
  await link.open();
  assert.equal(provider.calls.length, 2, 'a later click makes a fresh link: the first one works once');
  assert.equal(opened.length, 2);
});

test('a browser that cannot be opened is an error, and the next click tries again', async () => {
  const provider = fakeProvider(json(200, { ok: true, url: LINK }));
  let fail = true;
  const link = createTopupLink({ provider, openExternal: async () => { if (fail) throw new Error('no browser'); } });
  await assert.rejects(() => link.open(), /no browser/);
  fail = false;
  assert.equal((await link.open()).outcome, 'signed_in');
});

test('createTopupLink refuses to be built without its parts', () => {
  assert.throws(() => createTopupLink(), TypeError);
  assert.throws(() => createTopupLink({ provider: {}, openExternal() {} }), TypeError);
  assert.throws(() => createTopupLink({ provider: fakeProvider(json(200, {})) }), TypeError);
});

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
  };
}

test('the provider sends the key only to the one sign-in-link address, and only for ScaleMax', async () => {
  const requests = [];
  const provider = createProvider({
    store: memoryStore(),
    approve: async () => true,
    fetchImpl: async (url, init) => { requests.push({ url, init }); return json(200, { ok: true, url: LINK }); },
  });
  assert.throws(() => provider.accountLinkFetch({}), { code: 'ACCOUNT_UNAVAILABLE' }, 'no key saved yet');
  await provider.save({
    kind: 'scalemax',
    baseUrl: 'https://api.scalemax.pro/token/v1',
    enabledModels: ['gpt-5.5'],
    models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', available: true }],
    apiKey: KEY,
  });
  const signal = AbortSignal.timeout(1000);
  await provider.accountLinkFetch({
    body: JSON.stringify({ next: '/billing' }),
    signal,
    method: 'GET',
    url: 'https://evil.example/',
    headers: { Authorization: 'Bearer other', 'X-Extra': '1' },
    redirect: 'follow',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://dashboard.scalemax.pro/api/user/app-login-link');
  assert.deepEqual(requests[0].init, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: '{"next":"/billing"}',
    signal,
    redirect: 'manual',
    credentials: 'omit',
  }, 'the caller chooses the body and the time limit, nothing else');
  await provider.accountLinkFetch({ body: { next: '/usage' } });
  assert.equal(requests[1].init.body, '{}', 'a body that is not text is not sent');

  // End to end through the real provider: the page opens, the key stays in the main process.
  const opened = [];
  const link = createTopupLink({ provider, openExternal: async (url) => { opened.push(url); } });
  const result = await link.open();
  assert.deepEqual(opened, [LINK]);
  assert.ok(!JSON.stringify(result).includes(KEY));

  await provider.save({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' });
  assert.throws(() => provider.accountLinkFetch({}), { code: 'ACCOUNT_UNAVAILABLE' }, 'another provider: its key is never sent to ScaleMax');
  const other = createTopupLink({ provider, openExternal: async (url) => { opened.push(url); } });
  assert.equal((await other.open()).outcome, 'no_key');
  assert.equal(requests.length, 3);
});
