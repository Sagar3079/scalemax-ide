'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePricing, normalizeUsage, createMetrics, microUsd, foldRounds, officialUsd, MAX_ROUNDS } = require('../lib/metrics.cjs');

test('normalizes USD per-million pricing and OpenAI usage without turning missing values into zero', () => {
  assert.deepEqual(normalizePricing({ input_per_million: 0.19, output_per_million: 0.51, currency: 'USD' }), {
    inputPerMillion: 0.19, outputPerMillion: 0.51, currency: 'USD',
  });
  assert.deepEqual(normalizePricing({ inputPerMillion: 0, outputPerMillion: 0, currency: 'usd' }), {
    inputPerMillion: 0, outputPerMillion: 0, currency: 'USD',
  });
  assert.deepEqual(normalizePricing({ inputPerMillion: 1, outputPerMillion: 2, currency: 'EUR' }), {
    inputPerMillion: 1, outputPerMillion: 2, currency: '',
  });
  assert.equal(normalizeUsage({ total_tokens: 12 }).inputTokens, undefined);
  assert.deepEqual(normalizeUsage({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }), {
    inputTokens: 5, outputTokens: 2, totalTokens: 7,
  });
});

test('calculates stable integer micro-USD only when both token sides and USD prices are known', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  const pricing = { inputPerMillion: 0.19, outputPerMillion: 0.51, currency: 'USD' };
  assert.equal(microUsd(usage, pricing), 700000);
  assert.equal(microUsd({ totalTokens: 12 }, pricing), null);
  assert.equal(microUsd(usage, { ...pricing, currency: '' }), null);
});

test('keeps a per-round model usage ledger alongside a final reply total', () => {
  const metrics = createMetrics({
    model: 'demo',
    usage: { prompt_tokens: 14, completion_tokens: 5, total_tokens: 19 },
    pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' },
    usageRounds: [
      { model: 'demo', usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
      { model: 'demo', usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } },
    ],
  });
  assert.deepEqual(metrics.usage, { inputTokens: 14, outputTokens: 5, totalTokens: 19 });
  assert.equal(metrics.costMicroUsd, 24);
  assert.equal(metrics.costStatus, 'priced');
  assert.deepEqual(metrics.rounds.map((round) => round.usage.totalTokens), [7, 12]);
});

test('keeps usage visible when a provider does not disclose usable prices', () => {
  const metrics = createMetrics({ model: 'custom', usage: { total_tokens: 12 } });
  assert.deepEqual(metrics.usage, { totalTokens: 12 });
  assert.equal(metrics.costStatus, 'unpriced');
  assert.equal('costMicroUsd' in metrics, false);
});


test('retains nano-USD precision so a task can sum small independently rounded replies', () => {
  const pricing = { inputPerMillion: 0.19, outputPerMillion: 0, currency: 'USD' };
  const one = createMetrics({ model: 'tiny', usage: { prompt_tokens: 1, completion_tokens: 0 }, pricing });
  assert.equal(one.costMicroUsd, 0, 'one reply rounds to zero micro-USD for display');
  assert.equal(one.costNanoUsd, 190);
  assert.equal(Array.from({ length: 10 }, () => one.costNanoUsd).reduce((sum, item) => sum + item, 0), 1900, 'the task can display two micro-USD after summing');
});

test('a total smaller than input plus output (a provider sending total_tokens: 0) becomes their sum', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 14000, completion_tokens: 369, total_tokens: 0 }), {
    inputTokens: 14000, outputTokens: 369, totalTokens: 14369,
  });
  // A larger total (reasoning counted apart, say) is kept as reported.
  assert.equal(normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 20 }).totalTokens, 20);
  assert.equal(normalizeUsage({ total_tokens: 0 }).totalTokens, 0);
});

test('model calls whose usage never arrived are kept, even when nothing else was reported', () => {
  assert.deepEqual(createMetrics({ unreportedCalls: 1, incomplete: true }), { unreportedCalls: 1, costStatus: 'incomplete' });
  const metrics = createMetrics({
    model: 'demo', usage: { prompt_tokens: 5, completion_tokens: 2 }, pricing: { inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' },
    unreportedCalls: 1, incomplete: true,
  });
  assert.equal(metrics.unreportedCalls, 1);
  assert.equal(metrics.costStatus, 'incomplete');
  assert.equal(metrics.costNanoUsd, 9000);
  assert.equal(createMetrics({ unreportedCalls: 0 }), null);
  assert.equal('unreportedCalls' in createMetrics({ model: 'x', unreportedCalls: -2 }), false);
});

test('a reply keeps 12 rounds, the older ones folded into the first, and every sum stays exact', async () => {
  const { normalizeMetrics, metricCalls } = await import('../src/domain.mjs');
  // 150 calls on two models, with prices that do not come out even.
  const usageRounds = Array.from({ length: 150 }, (_, index) => ({
    model: index % 7 ? 'main' : 'helper',
    usage: { prompt_tokens: 1000 + index * 13, completion_tokens: 17 + index, total_tokens: 1017 + index * 14, cached_tokens: index * 3 },
    pricing: index % 7 ? { inputPerMillion: 0.0375, outputPerMillion: 1.13, currency: 'USD' } : { inputPerMillion: 0.19, outputPerMillion: 0.51, currency: 'USD' },
    officialNanoUsd: 1001 + index,
  }));
  const sum = (list, read) => list.reduce((total, item) => total + read(item), 0);
  const each = usageRounds.map((round) => createMetrics({ ...round }).costNanoUsd);
  const metrics = createMetrics({
    model: 'main', pricing: { inputPerMillion: 0.0375, outputPerMillion: 1.13, currency: 'USD' }, usageRounds,
    usage: { prompt_tokens: sum(usageRounds, (round) => round.usage.prompt_tokens), completion_tokens: sum(usageRounds, (round) => round.usage.completion_tokens) },
  });
  assert.equal(metrics.costNanoUsd, sum(each, (cost) => cost), 'the reply costs what its calls cost');
  const exact = (value, note) => {
    assert.equal(value.rounds.length, 12, note);
    assert.equal(metricCalls(value), 150, note);
    assert.equal(sum(value.rounds, (round) => round.costNanoUsd), metrics.costNanoUsd, note);
    assert.equal(sum(value.rounds, (round) => round.officialNanoUsd), sum(usageRounds, (round) => round.officialNanoUsd), note);
    assert.equal(sum(value.rounds, (round) => round.usage.inputTokens), metrics.usage.inputTokens, note);
    assert.equal(sum(value.rounds, (round) => round.usage.outputTokens), metrics.usage.outputTokens, note);
    assert.equal(sum(value.rounds, (round) => round.usage.cachedTokens), sum(usageRounds, (round) => round.usage.cached_tokens), note);
  };
  exact(metrics, 'made in main');
  assert.equal(metrics.rounds[0].folded, 139);
  assert.deepEqual(metrics.rounds.at(-1).usage.inputTokens, 1000 + 149 * 13, 'the newest are whole');
  const kept = normalizeMetrics(metrics);
  assert.deepEqual(kept, metrics, 'the window keeps it as it is');

  // Saved by beta 12 with 64 rounds, the first of them folded already: folded further at the next start.
  const all = usageRounds.map((round) => createMetrics({ usageRounds: [round] }).rounds[0]);
  const old = { ...metrics, rounds: [foldRounds(all.slice(0, 87)), ...all.slice(87)] };
  assert.equal(old.rounds.length, 64);
  exact(normalizeMetrics(old), 'read from an older file');
  assert.deepEqual(normalizeMetrics(old).rounds, metrics.rounds, 'both sides fold alike');
  assert.equal(MAX_ROUNDS, 12);
});

test('one call without a price leaves the folded sum without one, never too low', async () => {
  const { normalizeMetrics } = await import('../src/domain.mjs');
  const pricing = { inputPerMillion: 1, outputPerMillion: 2, currency: 'USD' };
  const usageRounds = Array.from({ length: 20 }, (_, index) => ({ model: 'm', usage: { prompt_tokens: 10, completion_tokens: 1 }, ...(index === 3 ? { pricing: { currency: 'EUR' } } : { pricing }) }));
  const metrics = createMetrics({ model: 'm', usage: { prompt_tokens: 200, completion_tokens: 20 }, usageRounds });
  assert.equal(metrics.rounds[0].costNanoUsd, undefined);
  assert.equal(metrics.rounds[0].usage.inputTokens, 90);
  const all = usageRounds.map((round) => createMetrics({ usageRounds: [round] }).rounds[0]);
  assert.deepEqual(normalizeMetrics({ model: 'm', rounds: all }).rounds, metrics.rounds);
});

test('input read from the cache costs its own price where one is published, else like any input', () => {
  const usage = { prompt_tokens: 300_000, completion_tokens: 1000, total_tokens: 301_000, cached_tokens: 290_000 };
  const cost = (pricing) => createMetrics({ model: 'm', usage, pricing: { currency: 'USD', input_per_million: 5, output_per_million: 25, ...pricing } }).costNanoUsd;
  assert.equal(cost({}), 1_525_000_000, 'nothing is assumed cheaper');
  // 10,000 x $5 + 290,000 x $0.50 + 1,000 x $25.
  assert.equal(cost({ cached_input_per_million: 0.5 }), 50_000_000 + 145_000_000 + 25_000_000);
  assert.equal(cost({ cached_input_per_million: 0 }), 75_000_000, 'free is a price');
  assert.equal(cost({ cached_input_per_million: 9 }), 1_525_000_000, 'dearer than fresh cannot be right');
  assert.equal('cachedInputPerMillion' in normalizePricing({ currency: 'USD', input_per_million: 1, output_per_million: 1 }), false);
});

test('written and thinking tokens are kept as parts of input and output, and add up when folded', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 100, completion_tokens: 50, cached_tokens: 60, cache_write_tokens: 30, reasoning_tokens: 20 }),
    { inputTokens: 100, outputTokens: 50, cachedTokens: 60, cacheWriteTokens: 30, reasoningTokens: 20 });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 100, completion_tokens: 50, cached_tokens: 60, cache_write_tokens: 41, reasoning_tokens: 51 }),
    { inputTokens: 100, outputTokens: 50, cachedTokens: 60 });
  const usageRounds = Array.from({ length: 30 }, () => ({ usage: { prompt_tokens: 100, completion_tokens: 50, cache_write_tokens: 30, reasoning_tokens: 20 } }));
  const { rounds } = createMetrics({ usageRounds });
  assert.equal(rounds.reduce((sum, round) => sum + round.usage.cacheWriteTokens, 0), 900);
  assert.equal(rounds.reduce((sum, round) => sum + round.usage.reasoningTokens, 0), 600);
});

test('the figures of the live meter are stored as they are, and the window keeps them', async () => {
  const { normalizeMetrics } = await import('../src/domain.mjs');
  const { createLiveMeter } = require('../lib/live-meter.cjs');
  let at = 0;
  const meter = createLiveMeter({ now: () => at, model: 'm', chat: 'c', memory: new Map() });
  meter.start({ context: 1000 });
  for (let index = 0; index < 61; index += 1) { meter.piece({ type: 'text', text: 'abcd' }); at += 1000 / 60; }
  meter.end({ usage: { prompt_tokens: 1000, completion_tokens: 61 }, officialNanoUsd: 118_000_000 });
  const usage = { prompt_tokens: 1000, completion_tokens: 61, total_tokens: 1061 };
  const metrics = createMetrics({ model: 'm', usage, usageRounds: [{ model: 'm', usage, officialNanoUsd: 118_000_000 }], ...meter.snapshot() });
  assert.deepEqual([metrics.tps, metrics.contextTokens, metrics.contextStart, metrics.officialNanoUsd, metrics.officialStatus], [60, 1061, 1000, 118_000_000, 'priced']);
  assert.equal('officialEstimated' in metrics, false);
  assert.deepEqual(normalizeMetrics(metrics), metrics);
  // What a broken call wrote is only in the meter: its sum wins over that of the rounds.
  const more = createMetrics({ model: 'm', usage, usageRounds: [{ usage, officialNanoUsd: 5 }], officialNanoUsd: 9, officialStatus: 'priced', officialEstimated: true });
  assert.deepEqual([more.officialNanoUsd, more.officialEstimated], [9, true]);
  const bad = createMetrics({ model: 'm', tps: Infinity, contextTokens: -1, contextStart: 1.5, officialStatus: 'priced', officialNanoUsd: null });
  assert.deepEqual(bad, { model: 'm', costStatus: 'unreported', officialStatus: 'none' });
});

test('without a meter the official price is the sum of the calls, each priced alone', () => {
  const usage = { prompt_tokens: 200_000, completion_tokens: 0 };
  const total = { prompt_tokens: 400_000, completion_tokens: 0 };
  const of = (...prices) => {
    const { officialNanoUsd, officialStatus } = createMetrics({ model: 'm', usage: total, usageRounds: prices.map((officialNanoUsd) => ({ model: 'm', usage, ...(officialNanoUsd === undefined ? {} : { officialNanoUsd }) })) });
    return [officialNanoUsd, officialStatus];
  };
  assert.deepEqual(of(400, 400), [800, 'priced']);
  assert.deepEqual(of(400, null), [400, 'partial']);
  assert.deepEqual(of(null, null), [undefined, 'none']);
  assert.deepEqual(of(undefined, undefined), [undefined, undefined], 'nobody worked it out: not the same as unknown');
  assert.deepEqual(of(...Array(150).fill(7)), [1050, 'priced'], 'the folded calls too');
  assert.deepEqual(of(null, ...Array(149).fill(7)), [1043, 'partial']);
  // One plain call without rounds (a summary the user asked for).
  assert.equal(createMetrics({ model: 'm', usage, officialNanoUsd: 12 }).officialStatus, 'priced');
  assert.equal(createMetrics({ model: 'm', usage, officialNanoUsd: null }).officialStatus, 'none');
  // A call that was stopped spent something nobody knows.
  assert.equal(createMetrics({ model: 'm', usage, usageRounds: [{ usage, officialNanoUsd: 5 }], unreportedCalls: 1 }).officialStatus, 'partial');
});

test('headless runs get the official price in dollars, and nothing instead of zero', () => {
  assert.equal(officialUsd(createMetrics({ model: 'm', officialNanoUsd: 118_000_000 })), 0.118);
  assert.equal(officialUsd(createMetrics({ model: 'm', officialNanoUsd: null })), null);
  assert.equal(officialUsd(createMetrics({ model: 'm' })), null);
  assert.equal(officialUsd(createMetrics({ model: 'm', officialNanoUsd: 5, officialStatus: 'partial' })), null, 'a part is not the whole');
  assert.equal(officialUsd(null), null);
});
