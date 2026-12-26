'use strict';
// What is left on the ScaleMax key (lib/balance.cjs, src/balance.mjs), and replies refused for
// want of it or for the key itself (lib/provider.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBalance, balanceFrom, MIN_AGE_MS, FRESH_MS } = require('../lib/balance.cjs');
const { createProvider } = require('../lib/provider.cjs');

const KEY = 'sm_live_test_key_1234567890';
const usage = (extra) => ({ key: { mode: 'token_budget' }, credits: { remaining: 0 }, tokens: { remaining: 1_250_000.7 }, balance_status: { level: 'ok' }, ...extra });
const json = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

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

test('the figure is read for each kind of key', () => {
  assert.deepEqual(balanceFrom(usage()), { kind: 'tokens', left: 1_250_000, level: 'ok' });
  assert.deepEqual(balanceFrom(usage({ balance_status: { level: 'low' } })), { kind: 'tokens', left: 1_250_000, level: 'low' });
  assert.deepEqual(balanceFrom(usage({ tokens: { remaining: 0 } })), { kind: 'tokens', left: 0, level: 'empty' });
  assert.deepEqual(balanceFrom(usage({ tokens: { remaining: null } })), { kind: 'unlimited', left: null, level: 'ok' });
  assert.deepEqual(balanceFrom(usage({ key: { mode: 'credit' }, credits: { remaining: 4.256 } })), { kind: 'credit', left: 4.256, level: 'ok' });
  assert.deepEqual(balanceFrom(usage({ key: { mode: 'credit' }, credits: { remaining: -2 } })), { kind: 'credit', left: 0, level: 'empty' });
  assert.deepEqual(balanceFrom(usage({ key: { mode: 'unlimited' } })), { kind: 'unlimited', left: null, level: 'ok' });
  for (const nothing of [null, undefined, [], 'x', {}, { key: { mode: 'other' } }, usage({ tokens: {} }), usage({ tokens: { remaining: 'many' } }),
    usage({ key: { mode: 'credit' }, credits: { remaining: null } })]) {
    assert.equal(balanceFrom(nothing), null, JSON.stringify(nothing));
  }
});

function fake(answer) {
  const state = { asked: 0, account: { available: true, fingerprint: 'key-one' }, answer, now: 1_000_000 };
  const provider = {
    hubAccount: () => state.account,
    usageFetch: async () => { state.asked += 1; return state.answer(); },
  };
  return { state, balance: createBalance({ provider, now: () => state.now }) };
}

test('it is asked for seldom, sooner after a top-up, and once for many asks', async () => {
  const { state, balance } = fake(() => json(200, usage()));
  const first = await Promise.all([balance.get(), balance.get(), balance.get()]);
  assert.equal(state.asked, 1);
  assert.deepEqual(first[2], { kind: 'tokens', left: 1_250_000, level: 'ok' });
  state.now += MIN_AGE_MS - 1;
  await balance.get();
  assert.equal(state.asked, 1);
  await balance.get({ fresh: true });
  assert.equal(state.asked, 2);
  state.now += FRESH_MS - 1;
  await balance.get({ fresh: true });
  assert.equal(state.asked, 2, 'not even then one after the other');
  state.account = { available: true, fingerprint: 'key-two' };
  await balance.get();
  assert.equal(state.asked, 3, 'another key has another balance');
});

test('a failure keeps the last figure; a key that is not accepted has none; no key, no question', async () => {
  const { state, balance } = fake(() => json(200, usage()));
  const known = await balance.get();
  for (const answer of [() => json(500, 'oops'), () => { throw new Error('offline'); }, () => json(200, 'not json'), () => json(302, '')]) {
    state.now += MIN_AGE_MS;
    state.answer = answer;
    assert.deepEqual(await balance.get(), known);
  }
  state.now += MIN_AGE_MS;
  state.answer = () => json(401, {});
  assert.equal(await balance.get(), null);
  const asked = state.asked;
  state.account = { available: false, reason: 'no_key' };
  assert.equal(await balance.get(), null);
  assert.equal(state.asked, asked);
});

test('the key goes to the one usage address, and only for ScaleMax', async () => {
  const requests = [];
  const provider = createProvider({
    store: memoryStore(),
    approve: async () => true,
    fetchImpl: async (url, init) => { requests.push({ url: String(url), init }); return json(200, usage()); },
  });
  assert.throws(() => provider.usageFetch(), { code: 'ACCOUNT_UNAVAILABLE' }, 'no key saved yet');
  await provider.save({
    kind: 'scalemax', baseUrl: 'https://api.scalemax.pro/token/v1', enabledModels: ['gpt-5.5'],
    models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', available: true }], apiKey: KEY,
  });
  const balance = createBalance({ provider });
  const shown = await balance.get();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.scalemax.pro/v1/usage');
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.redirect, 'manual');
  assert.deepEqual(requests[0].init.headers, { Accept: 'application/json', Authorization: `Bearer ${KEY}` });
  assert.ok(requests[0].init.signal instanceof AbortSignal, 'the request has a time limit');
  assert.ok(!JSON.stringify(shown).includes(KEY));
  await provider.save({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' });
  assert.throws(() => provider.usageFetch(), { code: 'ACCOUNT_UNAVAILABLE' }, 'another provider: its key is never sent to ScaleMax');
  assert.equal(await balance.get(), null);
});

test('a reply refused for want of balance, or for the key, says so plainly and offers the way out', async (t) => {
  // The provider's own timers (its wait before a retry) do not keep a process alive.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const { failureHelp } = await import('../src/balance.mjs');
  let respond = null;
  const provider = createProvider({ store: memoryStore(), approve: async () => true, retryDelays: [1, 1, 1], fetchImpl: async () => respond() });
  await provider.save({ baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: KEY });
  const ask = async (answer, stream) => {
    respond = answer;
    let error = null;
    await assert.rejects(() => provider.complete({ requestId: `r-${Math.random().toString(36).slice(2)}`, messages: [{ role: 'user', content: 'Hi' }] }, stream ? { onDelta() {} } : undefined),
      (thrown) => { error = thrown; return true; });
    return { code: error.code, help: failureHelp({ interrupted: 'failed', notice: `The reply ended early: ${error.message}` }), message: error.message };
  };
  const broke = [
    () => json(402, { error: { message: 'Insufficient balance', code: 'insufficient_credit' } }),
    () => json(402, {}),
    () => json(429, { error: { message: 'You exceeded your quota', code: 'insufficient_quota' } }),
  ];
  for (const answer of broke) {
    const { code, help, message } = await ask(answer);
    assert.equal(code, 'INSUFFICIENT_CREDIT');
    assert.equal(help, 'credit');
    assert.match(message, /^There is not enough balance on your key for this\. Add credit, then try again\./);
  }
  const cut = await ask(() => new Response(`data: ${JSON.stringify({ error: { message: 'Out of money', code: 'balance_too_low_for_output' } })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }), true);
  assert.equal(cut.code, 'INSUFFICIENT_CREDIT');
  assert.equal(cut.help, 'credit');
  for (const status of [401, 403]) {
    const { code, help } = await ask(() => json(status, {}));
    assert.equal(code, 'UNAUTHORIZED');
    assert.equal(help, 'key');
  }
  const busy = await ask(() => json(429, { error: { message: 'Slow down' } }));
  assert.equal(busy.code, 'RATE_LIMITED');
  assert.equal(busy.help, '');
});

test('the words for what is left', async () => {
  const { balanceAmount, balanceText, balanceTone, shortNumber, failureHelp } = await import('../src/balance.mjs');
  assert.deepEqual([0, 950, 1000, 12_345, 999_999, 1_290_000, 45_000_000, 3_100_000_000, NaN, -5].map(shortNumber),
    ['0', '950', '1K', '12K', '999K', '1.2M', '45M', '3.1B', '0', '0']);
  assert.equal(balanceText({ kind: 'tokens', left: 1_290_000 }), '1.2M tokens left');
  assert.equal(balanceText({ kind: 'tokens', left: 0 }), 'No tokens left');
  assert.equal(balanceText({ kind: 'credit', left: 4.259 }), '$4.25 left');
  assert.equal(balanceText({ kind: 'credit', left: 0.004 }), 'Less than $0.01 left');
  assert.equal(balanceText({ kind: 'credit', left: 0 }), 'No balance left');
  assert.equal(balanceText({ kind: 'unlimited', left: null }), 'Unlimited plan');
  for (const unknown of [null, undefined, {}, { kind: 'tokens', left: null }, { kind: 'other', left: 3 }]) assert.equal(balanceText(unknown), '');
  // Beside the word "Balance" on Home: the amount alone.
  assert.deepEqual([{ kind: 'tokens', left: 1_290_000 }, { kind: 'tokens', left: 0 }, { kind: 'credit', left: 4.259 }, { kind: 'credit', left: 0.004 },
    { kind: 'credit', left: 0 }, { kind: 'unlimited', left: null }, null, { kind: 'other', left: 3 }].map(balanceAmount),
  ['1.2M tokens', '0 tokens', '$4.25', 'Under $0.01', '$0.00', 'Unlimited plan', '', '']);
  assert.deepEqual(['ok', 'low', 'critical', 'empty'].map((level) => balanceTone({ kind: 'tokens', left: 1, level })), ['', 'low', 'low', 'empty']);
  assert.equal(balanceTone(null), '');
  assert.equal(failureHelp({ text: 'not enough balance' }), '', 'only a reply that failed');
  assert.equal(failureHelp(null), '');
});

test('another provider or key in use: its balance, never the one of the provider used before', async () => {
  const listeners = {};
  const line = { hidden: true, dataset: {}, children: [], title: '', get lastElementChild() { return this.children.at(-1); }, replaceChildren(...nodes) { this.children = nodes; } };
  const before = { window: globalThis.window, document: globalThis.document };
  const answers = [];
  globalThis.window = { scalemaxAPI: { account: { balance: () => new Promise((resolve) => { answers.push((left) => resolve({ ok: true, data: left === null ? null : { kind: 'credit', left } })); }) } },
    addEventListener: (type, run) => { listeners[type] = run; }, setInterval() {} };
  const credit = { dataset: {}, hidden: false, addEventListener() {} };
  const app = { provider: { kind: 'scalemax', configured: true } };
  globalThis.document = { getElementById: (id) => ({ 'user-balance': line, 'topup-btn': credit })[id] || null, createElement: () => ({ textContent: '' }), hasFocus: () => true };
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const said = () => (line.hidden ? '' : line.children.map((node) => node.textContent).join(' '));
  try {
    const { bindBalance } = await import('../src/balance-ui.js');
    bindBalance(app);
    answers.shift()(12.4);
    await settled();
    assert.deepEqual([said(), credit.hidden], ['Balance $12.40', false]);
    // The window comes to the front, and another key is chosen before the answer is there.
    listeners.focus();
    listeners['scalemax:provider-changed']();
    assert.equal(said(), '', 'nothing until its own is known');
    const [old, own] = answers.splice(0);
    own(0.75);
    await settled();
    old(12.4);
    await settled();
    assert.equal(said(), 'Balance $0.75', 'an answer about the key before comes too late');
    // A provider without a balance, and so without credit to add.
    app.provider = { kind: 'custom', configured: true };
    listeners['scalemax:provider-changed']();
    answers.shift()(null);
    await settled();
    assert.deepEqual([said(), credit.hidden], ['', true]);
  } finally { Object.assign(globalThis, before); }
});
