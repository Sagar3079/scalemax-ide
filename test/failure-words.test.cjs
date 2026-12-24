'use strict';
// Why a reply failed, in words for the chat (lib/failure-words.cjs), from the errors as the provider makes them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { keyWords, plainWords, sayPlainly } = require('../lib/failure-words.cjs');
const { createProvider } = require('../lib/provider.cjs');

// The provider's waits are unref'd: something has to keep the process here meanwhile.
const alive = setInterval(() => {}, 1000);
test.after(() => clearInterval(alive));

async function failed(answer, { stream = false, ours = false } = {}) {
  const state = { provider: { kind: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', keyStorage: 'none' } };
  const provider = createProvider({
    store: { readAll: () => structuredClone(state), update: (change) => { change(state); return state; } },
    safeStorage: { isEncryptionAvailable: () => false }, approve: async () => true, fetchImpl: async () => answer(),
  });
  if (ours) await provider.save({ kind: 'scalemax', baseUrl: 'https://api.scalemax.pro/v1', model: 'm', enabledModels: ['m'], models: [{ id: 'm', displayName: 'M', available: true }], apiKey: 'sm_live_test_key_1234567890' });
  try {
    await provider.complete({ requestId: 'r', messages: [{ role: 'user', content: 'Hi' }] }, { retryDelays: [], ...(stream ? { onDelta() {} } : {}) });
  } catch (error) { return sayPlainly(error); }
  throw new Error('it did not fail');
}
const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (status, message, code) => json(status, { error: { message, ...(code ? { code } : {}) } });
const events = (...list) => () => new Response(list.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

test('no status, no field name and no "provider" reaches a chat', async () => {
  const REFUSED = 'The model refused this message. Say it in another way.';
  const GONE = 'This model is not available. Pick another one.';
  const BUSY = 'The model is busy right now. Press Retry, or pick another model.';
  const NOT_TAKEN = 'The model did not accept this message. Press Retry, or pick another model.';
  const EMPTY = 'The model sent an empty answer. Press Retry, or pick another model.';
  const cases = [
    [refusal(400, 'Your request was rejected as a result of our safety system.'), REFUSED],
    [refusal(400, 'Filtered', 'content_filter'), REFUSED],
    [refusal(404, 'model not found'), GONE],
    [refusal(400, 'The model `x-1` does not exist'), GONE],
    [refusal(400, 'messages.3.content: Input should be a valid string'), NOT_TAKEN],
    [refusal(422, 'nope'), NOT_TAKEN],
    [json(418, {}), NOT_TAKEN],
    [refusal(500, 'Internal'), BUSY],
    [() => new Response('<html>Bad gateway</html>', { status: 502 }), BUSY],
    [refusal(413, 'too big', 'request_too_large'), 'This chat has grown too long for the model. Type /compact, or start a new chat.'],
    [json(200, { choices: [{ message: { content: '' }, finish_reason: 'stop' }] }), EMPTY],
    [json(200, { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }), REFUSED],
    [() => new Response('{', { headers: { 'content-type': 'application/json' } }), 'The answer of the model could not be read. Press Retry, or pick another model.'],
    [events({ error: { message: 'busy', type: 'overloaded_error' } }), BUSY, true],
    [events({ error: { message: 'odd' } }), 'The model stopped in the middle of its answer. Press Retry.', true],
  ];
  for (const [answer, words, stream] of cases) {
    const error = await failed(answer, { stream });
    assert.equal(error.message, words, error.detail);
    assert.doesNotMatch(error.message, /provider|HTTP|\b[45]\d\d\b/i);
    assert.ok(error.detail && error.detail !== words, 'what the server said is kept beside it');
  }
});

test('words that are plain already stay', async () => {
  for (const answer of [refusal(401, 'bad key'), refusal(402, 'no money'), refusal(429, 'slow down')]) {
    const before = await failed(answer);
    assert.equal(plainWords(before), '');
  }
  assert.match((await failed(refusal(402, 'no money'))).message, /Add credit, then try again/);
  assert.equal(plainWords(new Error('This chat\'s folder "x" is no longer available.')), '');
  for (const odd of [null, undefined, 'x', 4]) assert.equal(sayPlainly(odd), odd);
  assert.equal(plainWords({ code: 'IMAGES_UNSUPPORTED', message: 'x' }), 'This model cannot read pictures.');
});

test('a key that ran out, or a plan without the model, is not "too little balance" and not "press Retry" alone', async () => {
  for (const [status, code, message, words] of [
    [403, 'key_expired', 'API key has expired on 2026-12-24 14:50 IST. Request renewal at https://example.com/login', 'Your ScaleMax key expired on 24 Dec 2026. Renew it, then press Retry.'],
    [403, 'key_expired', 'API key has expired. Request renewal at https://example.com/login', 'Your ScaleMax key expired. Renew it, then press Retry.'],
    [403, 'key_disabled', 'API key has been suspended.', 'This ScaleMax key is switched off. Use another key in Settings.'],
    [403, 'key_disabled', 'This API key belongs to a retired product and can no longer be used.', 'This ScaleMax key is for a product that has ended. Use another key in Settings.'],
    [403, 'model_not_in_plan', "gpt-6.3-astra isn't included in this key's plan (OpenAI + Claude). Models you can use: gpt-5.6-luna.", 'Your plan does not include this model. Pick another one.'],
    [402, 'unlimited_plan_ended', 'Your glm-5.4 unlimited plan ended on 4 Jan 2027, 18:00 IST. Extend it at https://example.com', 'Your unlimited plan for this model ended on 4 Jan 2027. Renew it, or pick another model.'],
    [403, 'unlimited_not_included', "Image generation isn't part of Unlimited plans.", 'Your unlimited plan is for chat only. Use a key with credit for this.'],
    [402, 'spend_cap_reached', 'This key has reached its configured spend cap. Contact your account manager.', 'This key has reached its spending limit. Ask whoever gave it to you, or use another key in Settings.'],
    [402, 'bonus_allowance_exhausted', 'Your bonus allowance for this model is used up or has expired.', 'Your bonus for this model is used up. Pick another model.'],
    [400, 'image_input_unsupported', 'This model does not accept images.', 'This model cannot read pictures.'],
  ]) {
    const error = await failed(refusal(status, message, code), { ours: true });
    assert.equal(error.message, words);
    assert.ok(error.detail.includes(message.slice(0, 40)), 'what the server said is kept beside it');
  }
  assert.equal(keyWords(), '');
  assert.equal(keyWords({ scaleMax: true, providerCode: 'insufficient_credit', detail: 'Your balance is used up' }), '');
  // Said in the middle of a stream it is the same refusal.
  const late = await failed(events({ error: { message: 'API key has expired on 2026-12-24 14:50 IST.', code: 'key_expired' } }), { stream: true, ours: true });
  assert.equal(late.message, 'Your ScaleMax key expired on 24 Dec 2026. Renew it, then press Retry.');
});

test('another provider with the same codes is not called ScaleMax', async () => {
  for (const [status, code, message] of [[403, 'key_expired', 'API key has expired'], [401, 'key_expired', 'API key has expired'], [403, 'key_disabled', 'API key has been suspended.'], [402, 'spend_cap_reached', 'Cap reached']]) {
    const error = await failed(refusal(status, message, code));
    assert.doesNotMatch(error.message, /ScaleMax|Renew/, code);
    assert.equal(keyWords(error), '');
  }
});
