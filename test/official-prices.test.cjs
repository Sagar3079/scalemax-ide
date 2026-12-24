'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { baseModelId, priceFor, officialNano, normalizeOfficial, PRICES_AS_OF } = require('../lib/official-prices.cjs');

const FILE = path.join(__dirname, '..', 'lib', 'official-prices.json');
const TABLE = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const OWN = { kind: 'custom', baseUrl: 'https://api.example.com/v1' };
const SCALEMAX = { kind: 'scalemax', baseUrl: 'https://api.scalemax.pro/v1' };
const NOW = '2026-12-24T12:00:00Z';
/** What a request costs on an endpoint of the user's own: input, output, and the parts of the input. */
const cost = (id, input, output, { cached = 0, written = 0, at = NOW, where = OWN } = {}) => {
  const time = Date.parse(at);
  return officialNano({ prompt_tokens: input, completion_tokens: output, cached_tokens: cached, cache_write_tokens: written }, priceFor({ id }, { ...where, at: time }), time);
};

test('cached input costs the cached price: 300k in, 290k of it cached, 1k out on Opus 5.5 is $0.118', () => {
  // 10,000 x $4 + 290,000 x $0.20 + 1,000 x $20, each per million.
  assert.equal(cost('claude-opus-5-5', 300_000, 1000, { cached: 290_000 }), 40_000_000 + 58_000_000 + 20_000_000);
});

test('the price for long input holds for the whole request, output too, from the first token over the step', () => {
  // GPT-6.2 Sol: $2 / $10, above 272,000 $4 / $15.
  assert.equal(cost('gpt-6.2-sol', 272_000, 1000), 544_000_000 + 10_000_000);
  assert.equal(cost('gpt-6.2-sol', 272_001, 1000), 1_088_004_000 + 15_000_000);
  // Grok 4.7: the higher price begins with 200,000 itself.
  assert.equal(cost('grok-4.7', 199_999, 1000), 399_998_000 + 6_000_000);
  assert.equal(cost('grok-4.7', 200_000, 1000), 800_000_000 + 12_000_000);
  // Haiku 5.5: five times the price above 100,000, also when only cached tokens reach it.
  assert.equal(cost('claude-haiku-5-5', 100_000, 1000), 10_000_000 + 500_000);
  assert.equal(cost('claude-haiku-5-5', 100_001, 1000), 50_000_500 + 2_500_000);
  assert.equal(cost('claude-haiku-5-5', 100_001, 1000, { cached: 100_000 }), 500 + 5_000_000 + 2_500_000);
  // MiniMax M3 above 512,000.
  assert.equal(cost('minimax-m3', 512_000, 0), 153_600_000);
  assert.equal(cost('minimax-m3', 512_001, 0), 307_200_600);
  // Two requests of 200,000 are two short ones, never one long one.
  assert.equal(cost('gpt-6.2-sol', 200_000, 500) * 2, 810_000_000);
});

test('tokens written to the cache cost the write price, or the input price where a maker has none', () => {
  // Sonnet 5.5: 1,000 fresh x $2 + 5,000 read x $0.10 + 4,000 written x $2.50 + 100 x $10.
  assert.equal(cost('claude-sonnet-5-5', 10_000, 100, { cached: 5000, written: 4000 }), 2_000_000 + 500_000 + 10_000_000 + 1_000_000);
  assert.equal(cost('gpt-6.3-astra', 300_000, 0, { cached: 200_000, written: 100_000 }), 160_000_000 + 2_000_000_000, 'long: $0.80 and $20');
  assert.equal(cost('grok-4.6', 10_000, 0, { written: 10_000 }), 20_000_000);
  assert.equal(cost('gpt-5.5-pro', 1000, 0, { cached: 1000 }), 30_000_000, 'no cached price is published: like any input');
  assert.equal(cost('claude-sonnet-5-5', 1000, 10, { cached: 600, written: 600 }), null, 'more parts than input cannot be right');
});

test('prices that change on a date follow the start of the request, in UTC', () => {
  // Gemini 3.8 Flash doubles on 1 January 2027.
  const at = (time) => cost('gemini-3.8-flash', 1_000_000, 1_000_000, { cached: 400_000, at: time });
  assert.equal(at('2026-12-31T23:59:59.999Z'), 450_000_000 + 30_000_000 + 3_750_000_000);
  assert.equal(at('2027-01-01T00:00:00Z'), 900_000_000 + 60_000_000 + 7_500_000_000);
  // Gemini 4 begins to charge cache writes on 12 January 2027.
  assert.equal(cost('gemini-4-carbon', 1000, 0, { written: 1000, at: '2027-01-11T23:59:59Z' }), 4_000_000);
  assert.equal(cost('gemini-4-carbon', 1000, 0, { written: 1000, at: '2027-01-12T00:00:00Z' }), 5_000_000);
});

test('DeepSeek costs double in its peak hours on working days', () => {
  const at = (time) => cost('deepseek-v4.1-flash', 1_000_000, 1000, { cached: 900_000, at: time });
  const low = 15_000_000 + 2_700_000 + 600_000;
  // Thursday, 24 December 2026.
  for (const [hour, factor] of [['00:59:59', 1], ['01:00:00', 2], ['03:59:59', 2], ['04:00:00', 1], ['05:59:59', 1], ['06:00:00', 2], ['09:59:59', 2], ['10:00:00', 1]]) {
    assert.equal(at(`2026-12-24T${hour}Z`), low * factor, hour);
  }
  assert.equal(at('2026-12-26T02:00:00Z'), low, 'Saturday');
  assert.equal(at('2026-12-27T07:00:00Z'), low, 'Sunday');
  assert.equal(at('2026-12-28T02:00:00Z'), low * 2, 'Monday');
});

test('every sum is exact to the nano-dollar', () => {
  // $0.003 cached and $0.15 fresh a million: 3 and 150 nano a token.
  assert.equal(cost('deepseek-v4.1-flash', 7, 1, { cached: 3, at: '2026-12-26T00:00:00Z' }), 4 * 150 + 3 * 3 + 600);
  assert.equal(cost('claude-haiku-5-5', 3, 0, { cached: 1, written: 1 }), 100 + 10 + 125);
  assert.equal(cost('claude-opus-5-5', 999_999, 99_999, { cached: 333_333 }), 666_666 * 4000 + 333_333 * 200 + 99_999 * 20_000);
  // Half a nano rounds up; a billion tokens stay exact.
  assert.equal(officialNano({ prompt_tokens: 1, completion_tokens: 0 }, { in: 0.0005, out: 1 }, 0), 1);
  assert.equal(officialNano({ prompt_tokens: 1_000_000_001, completion_tokens: 0 }, { in: 5, out: 1 }, 0), 5_000_000_005_000);
});

test('the app\'s own naming of usage is read too, and missing counts have no price', () => {
  const rates = { in: 2, cached: 0.1, out: 10 };
  assert.equal(officialNano({ inputTokens: 1000, cachedTokens: 400, outputTokens: 10 }, rates, 0), 1_200_000 + 40_000 + 100_000);
  for (const usage of [null, undefined, {}, { total_tokens: 12 }, { prompt_tokens: 5 }, { completion_tokens: 5 }, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 1.5, completion_tokens: 1 }]) {
    assert.equal(officialNano(usage, rates, 0), null, JSON.stringify(usage));
  }
  assert.equal(officialNano({ prompt_tokens: 1, completion_tokens: 1 }, null, 0), null);
  assert.equal(officialNano({ prompt_tokens: 0, completion_tokens: 0 }, rates, 0), 0, 'nothing used is really nothing');
});

test('only the exact model has a price: "[1m]" goes, everything else stays', () => {
  assert.equal(baseModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  assert.equal(baseModelId('claude-haiku-4-5-20251001'), 'claude-haiku-4-5-20251001');
  assert.equal(baseModelId(undefined), '');
  assert.deepEqual(priceFor({ id: 'claude-opus-5-5[1m]' }, OWN), priceFor({ id: 'claude-opus-5-5' }, OWN));
  for (const id of ['gpt-6-sol-fast', 'gpt-6-so', 'GPT-6-SOL', 'openai/gpt-6-sol', 'nobody-knows-1', '', 'constructor', '__proto__']) {
    assert.equal(priceFor({ id }, OWN), null, id);
  }
  assert.equal(priceFor(null, OWN), null);
  assert.equal(priceFor({ id: 'gpt-6-sol' }), null, 'an endpoint nobody named');
});

test('a server on this computer never has a price', () => {
  for (const baseUrl of ['http://127.0.0.1:11434/v1', 'http://localhost:1234/v1', 'http://[::1]:8080/v1', 'https://127.0.0.2/v1', 'https://dev.localhost/v1']) {
    assert.equal(priceFor({ id: 'gpt-6-sol' }, { kind: 'custom', baseUrl }), null, baseUrl);
    assert.equal(priceFor({ id: 'gpt-6-sol' }, { kind: 'scalemax', baseUrl }), null, baseUrl);
  }
});

test('on ScaleMax only the confirmed models are priced', () => {
  assert.deepEqual(TABLE.scalemax, ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol',
    'gpt-6.1-terra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']);
  for (const id of TABLE.scalemax) assert.ok(priceFor({ id }, SCALEMAX)?.in > 0, id);
  for (const id of Object.keys(TABLE.models).filter((name) => !TABLE.scalemax.includes(name))) assert.equal(priceFor({ id }, SCALEMAX), null, id);
  // ScaleMax added as an endpoint of one's own is still ScaleMax.
  assert.equal(priceFor({ id: 'claude-opus-5-5' }, { kind: 'custom', baseUrl: 'https://api.scalemax.pro/v1' }), null);
  assert.ok(priceFor({ id: 'claude-opus-5-5' }, OWN));
});

test('the gateway\'s own field wins over the file, and null switches the price off', () => {
  const field = { as_of: '2026-12-25', currency: 'USD', unit: 'per_1m_tokens', input: 3, cached_input: '0.3', cache_write: 3.75, output: 12,
    long_context: { above: '272000', input: 6, cached_input: 0.6, cache_write: 7.5, output: 18 } };
  const official = normalizeOfficial(field);
  assert.deepEqual(official, { in: 3, cached: 0.3, write: 3.75, out: 12, long: { above: 272_000, in: 6, cached: 0.6, write: 7.5, out: 18 }, asOf: '2026-12-25' });
  assert.deepEqual(normalizeOfficial(official), official, 'stored and read again');
  assert.deepEqual(priceFor({ id: 'gpt-6.2-sol', official }, SCALEMAX), official);
  assert.deepEqual(priceFor({ id: 'a-model-of-tomorrow', official }, SCALEMAX), official, 'a new model needs no new app');
  assert.equal(officialNano({ prompt_tokens: 272_001, completion_tokens: 1 }, official, 0), 272_001 * 6000 + 18_000);
  assert.equal(priceFor({ id: 'gpt-6.2-sol', official: null }, SCALEMAX), null);
  assert.equal(normalizeOfficial(undefined), undefined, 'a gateway that says nothing');
  assert.equal(priceFor({ id: 'claude-opus-5-5', official }, OWN).in, 4, 'another server does not say what a maker asks');
  // What cannot be read is no price, not a guess and not zero.
  for (const wrong of [{}, 'free', [], { ...field, currency: 'EUR' }, { ...field, unit: 'per_1k_tokens' }, { ...field, input: 0 }, { ...field, output: null },
    { ...field, input: -1 }, { ...field, cached_input: 4 }, { ...field, output: 'ask us' }, { ...field, long_context: { above: 'x', input: 1, output: 1 } }, { ...field, long_context: { above: 5 } }]) {
    assert.equal(normalizeOfficial(wrong), null, JSON.stringify(wrong));
  }
});

test('the table is complete and plausible', () => {
  assert.match(PRICES_AS_OF, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(TABLE.asOf, PRICES_AS_OF);
  const check = (rates, name) => {
    assert.ok(rates.in > 0 && rates.out > 0 && rates.out >= rates.in, name);
    if (rates.cached !== undefined) assert.ok(rates.cached > 0 && rates.cached <= rates.in, name);
    if (rates.write !== undefined) assert.ok(rates.write >= rates.in, name);
    for (const key of ['in', 'cached', 'write', 'out']) assert.ok(rates[key] === undefined || Math.abs(rates[key] * 1e6 - Math.round(rates[key] * 1e6)) < 1e-6, `${name} ${key}`);
  };
  for (const [id, entry] of Object.entries(TABLE.models)) {
    if (typeof entry === 'string') { assert.ok(Array.isArray(TABLE.models[entry]), `${id} -> ${entry}`); continue; }
    assert.ok(entry.length > 0 && entry[0].from === undefined, id);
    let before = '';
    for (const item of entry) {
      check(item, id);
      if (item.long) { check(item.long, `${id} long`); assert.ok(item.long.above >= 100_000 && item.long.in > item.in && item.long.out > item.out, id); }
      if (item.peak) assert.ok(TABLE.peak[item.peak], id);
      if (item.from) { assert.ok(item.from > before && !Number.isNaN(Date.parse(`${item.from}T00:00:00Z`)), id); before = item.from; }
    }
  }
});
