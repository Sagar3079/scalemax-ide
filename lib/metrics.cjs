'use strict';
// Token usage and USD accounting shared by provider/main. Providers use OpenAI's snake_case
// token names; persisted UI metrics use camelCase and integer micro-USD so totals never drift
// through floating point addition. Missing provider usage/prices stay explicitly unknown—zero is
// a real price and must never be used as a fallback for absent data.
// A reply may work for hours (2,000 rounds and its subagents), so its sums are allowed to be large.
const MAX_TOKEN_COUNT = 100_000_000_000;
const MAX_PRICE_PER_MILLION = 1_000_000;
// The rounds a stored reply keeps, the folded one included: what they are for (the sums, the last
// request's size) needs no more, and every one of them takes room in the state file.
const MAX_ROUNDS = 12;
const MAX_UNREPORTED = 64;
const MAX_TPS = 100_000;
const OFFICIAL_STATUSES = ['priced', 'partial', 'none'];

const token = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKEN_COUNT ? value : null;
const price = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_MILLION ? value : null;
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
  ? value.trim() : '';

/** A provider model's chat pricing (USD per million tokens), or null values when not supplied. */
function normalizePricing(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const inputPerMillion = price(source.inputPerMillion ?? source.input_per_million);
  const outputPerMillion = price(source.outputPerMillion ?? source.output_per_million);
  // What input read from the cache costs, for the providers that publish it. A price above the one
  // for fresh input cannot be right.
  const cached = price(source.cachedInputPerMillion ?? source.cached_input_per_million);
  const currency = text(source.currency, 8).toUpperCase();
  // This feature reports USD only. A provider that reports another currency remains unpriced.
  return {
    currency: currency === 'USD' ? 'USD' : '',
    inputPerMillion,
    outputPerMillion,
    ...(cached !== null && inputPerMillion !== null && cached <= inputPerMillion ? { cachedInputPerMillion: cached } : {}),
  };
}

/** Provider/OpenAI usage -> persisted application naming. */
function normalizeUsage(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const inputTokens = token(source.inputTokens ?? source.prompt_tokens);
  const outputTokens = token(source.outputTokens ?? source.completion_tokens);
  const totalTokens = token(source.totalTokens ?? source.total_tokens);
  // Parts of the input: tokens the provider read from its prompt cache, and tokens it wrote there.
  // Part of the output: thinking.
  const cachedTokens = token(source.cachedTokens ?? source.cached_tokens);
  const cacheWriteTokens = token(source.cacheWriteTokens ?? source.cache_write_tokens);
  const reasoningTokens = token(source.reasoningTokens ?? source.reasoning_tokens);
  const usage = {};
  if (inputTokens !== null) usage.inputTokens = inputTokens;
  if (outputTokens !== null) usage.outputTokens = outputTokens;
  // The total is input plus output. A provider that reports a smaller one (seen: total_tokens 0
  // next to real prompt/completion counts) gets the sum instead, so the chat header's token
  // count moves with the replies.
  if (totalTokens !== null) usage.totalTokens = inputTokens !== null && outputTokens !== null
    ? Math.max(totalTokens, inputTokens + outputTokens) : totalTokens;
  if (cachedTokens !== null && (inputTokens === null || cachedTokens <= inputTokens)) usage.cachedTokens = cachedTokens;
  if (cacheWriteTokens && (inputTokens === null || (usage.cachedTokens || 0) + cacheWriteTokens <= inputTokens)) usage.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens && (outputTokens === null || reasoningTokens <= outputTokens)) usage.reasoningTokens = reasoningTokens;
  return Object.keys(usage).length ? usage : null;
}

function nanoUsd(usage, pricing) {
  if (!usage || !pricing || pricing.currency !== 'USD'
    || !Number.isInteger(usage.inputTokens) || !Number.isInteger(usage.outputTokens)
    || pricing.inputPerMillion === null || pricing.outputPerMillion === null) return null;
  // Input read from the cache at its own price where the provider publishes one, else like any
  // other input: nothing is assumed cheaper.
  const cachedPrice = pricing.cachedInputPerMillion ?? null;
  const cached = cachedPrice !== null && Number.isInteger(usage.cachedTokens) ? Math.min(usage.cachedTokens, usage.inputTokens) : 0;
  const input = cached ? (usage.inputTokens - cached) * pricing.inputPerMillion + cached * cachedPrice : usage.inputTokens * pricing.inputPerMillion;
  // USD/million × tokens = micro-USD; retain 1/1000 micro-USD for stable task totals.
  const value = Math.round((input + usage.outputTokens * pricing.outputPerMillion) * 1000);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function microUsd(usage, pricing) {
  const nano = nanoUsd(usage, pricing);
  return nano === null ? null : Math.round(nano / 1000);
}

function roundMetric(value, fallbackPricing) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const usage = normalizeUsage(source.usage || source);
  const pricing = normalizePricing(source.pricing || fallbackPricing);
  const model = text(source.model, 256);
  const result = {};
  if (model) result.model = model;
  if (usage) result.usage = usage;
  if (pricing.currency || pricing.inputPerMillion !== null || pricing.outputPerMillion !== null) result.pricing = pricing;
  const costNanoUsd = nanoUsd(usage, pricing);
  if (costNanoUsd !== null) {
    result.costNanoUsd = costNanoUsd;
    result.costMicroUsd = Math.round(costNanoUsd / 1000);
  }
  // The maker's own price of this call (lib/official-prices.cjs), worked out when it ended.
  if (Number.isSafeInteger(source.officialNanoUsd) && source.officialNanoUsd >= 0) result.officialNanoUsd = source.officialNanoUsd;
  return Object.keys(result).length ? result : null;
}

// A reply whose rounds ran at different prices (a subagent on another model of the catalog,
// lib/subagents.cjs) costs the sum of its rounds, all of them, and only when every one is priced.
// Undefined when every round ran at the reply's own price (the total is priced as one).
function mixedRoundsCost(usageRounds, pricing) {
  if (!Array.isArray(usageRounds)) return undefined;
  const same = (other) => other.currency === pricing.currency && other.inputPerMillion === pricing.inputPerMillion
    && other.outputPerMillion === pricing.outputPerMillion && other.cachedInputPerMillion === pricing.cachedInputPerMillion;
  const rounds = usageRounds.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? item : {}));
  if (rounds.every((item) => !item.pricing || same(normalizePricing(item.pricing)))) return undefined;
  let total = 0;
  for (const item of rounds) {
    const cost = nanoUsd(normalizeUsage(item.usage), item.pricing ? normalizePricing(item.pricing) : pricing);
    if (cost === null) return null;
    total += cost;
  }
  return Number.isSafeInteger(total) ? total : null;
}

// One ledger entry for several rounds (the oldest of a long reply): their tokens summed and their
// cost the sum of their own costs, known only when every one of them was priced. `folded` says how
// many model calls it stands for. The model and price are kept only when all of them share one.
// src/domain.mjs foldMetricRounds does the same for replies saved with more rounds than are kept
// now (test/metrics.test.cjs compares the two).
function foldRounds(entries) {
  const result = { folded: 0 };
  const usage = {};
  let cost = 0;
  let priced = true;
  let official = 0;
  let officialKnown = true;
  const models = new Set();
  const prices = new Set();
  for (const entry of entries) {
    result.folded += Number.isSafeInteger(entry.folded) && entry.folded > 0 ? entry.folded : 1;
    models.add(entry.model || '');
    prices.add(entry.pricing ? JSON.stringify(entry.pricing) : '');
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      if (Number.isSafeInteger(entry.usage?.[key])) usage[key] = (usage[key] || 0) + entry.usage[key];
    }
    if (Number.isSafeInteger(entry.costNanoUsd)) cost += entry.costNanoUsd;
    else priced = false;
    if (Number.isSafeInteger(entry.officialNanoUsd)) official += entry.officialNanoUsd;
    else officialKnown = false;
  }
  if (models.size === 1 && [...models][0]) result.model = [...models][0];
  if (Object.keys(usage).length) result.usage = usage;
  if (prices.size === 1 && [...prices][0]) result.pricing = entries[0].pricing;
  if (priced && Number.isSafeInteger(cost)) {
    result.costNanoUsd = cost;
    result.costMicroUsd = Math.round(cost / 1000);
  }
  if (officialKnown && Number.isSafeInteger(official)) result.officialNanoUsd = official;
  return result;
}

const nano = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * What a reply's tokens cost at the model makers' own prices: { officialStatus, officialNanoUsd?,
 * officialEstimated? }, or {} when nobody worked it out (an older caller), which is not "unknown".
 * The meter's figures (lib/live-meter.cjs snapshot) win: they also hold what a call wrote that
 * broke off or was stopped. Without a meter it is the sum of the calls, each priced alone, never
 * a price of their summed tokens (the price for long input counts per request).
 */
function officialFields({ officialStatus, officialNanoUsd, officialEstimated }, usageRounds, unreported) {
  const total = nano(officialNanoUsd);
  if (OFFICIAL_STATUSES.includes(officialStatus)) {
    if (officialStatus === 'none' || total === null) return { officialStatus: 'none' };
    return { officialStatus, officialNanoUsd: total, ...(officialEstimated === true ? { officialEstimated: true } : {}) };
  }
  const rounds = (Array.isArray(usageRounds) ? usageRounds : []).filter((round) => round && typeof round === 'object');
  const told = rounds.filter((round) => round.officialNanoUsd !== undefined);
  if (told.length) {
    const known = told.map((round) => nano(round.officialNanoUsd)).filter((value) => value !== null);
    const sum = known.reduce((value, cost) => value + cost, 0);
    if (!known.length || !Number.isSafeInteger(sum)) return { officialStatus: 'none' };
    return { officialStatus: known.length === rounds.length && !unreported ? 'priced' : 'partial', officialNanoUsd: sum };
  }
  if (officialNanoUsd === undefined) return {};
  return total === null ? { officialStatus: 'none' } : { officialStatus: unreported ? 'partial' : 'priced', officialNanoUsd: total };
}

/**
 * The official price of a reply in USD, for headless runs and the SDK. Null when it is not known,
 * also when only a part of it is: a script would take the part for the whole.
 */
function officialUsd(metrics) {
  const total = metrics && metrics.officialStatus === 'priced' ? nano(metrics.officialNanoUsd) : null;
  return total === null ? null : total / 1e9;
}

/**
 * Final, persisted metrics for a chat reply or no-tools compaction request. `usageRounds` holds
 * every model completion in a tool loop, so the UI can explain the total without estimating.
 * `unreportedCalls`: model calls of a stopped or failed reply whose usage never arrived.
 * The figures of the live meter (`tps`, `contextTokens`, `contextStart`, `official…`) come along
 * as the tool loop put them on its result. A result without a round (one plain call) may carry
 * the official price of that call itself.
 */
function createMetrics({ model, usage, pricing, usageRounds, incomplete = false, unreportedCalls = 0, ...measured } = {}) {
  const normalizedUsage = normalizeUsage(usage);
  const normalizedPricing = normalizePricing(pricing);
  const rounds = [];
  if (Array.isArray(usageRounds)) {
    for (const item of usageRounds) {
      const entry = roundMetric(item, normalizedPricing);
      if (entry) rounds.push(entry);
    }
  }
  // A long reply makes hundreds of model calls: the oldest are folded into one summed entry, so
  // the ledger stays small and still adds up to every call that was billed.
  if (rounds.length > MAX_ROUNDS) rounds.splice(0, rounds.length - MAX_ROUNDS + 1, foldRounds(rounds.slice(0, rounds.length - MAX_ROUNDS + 1)));
  const result = {};
  const modelName = text(model, 256);
  if (modelName) result.model = modelName;
  if (normalizedUsage) result.usage = normalizedUsage;
  if (normalizedPricing.currency || normalizedPricing.inputPerMillion !== null || normalizedPricing.outputPerMillion !== null) {
    result.pricing = normalizedPricing;
  }
  if (rounds.length) result.rounds = rounds;
  // Model calls that ended without reporting usage (stopped or failed while the answer was still
  // coming): their tokens were spent but are unknown, which the window says.
  const unreported = Number.isSafeInteger(unreportedCalls) && unreportedCalls > 0 ? Math.min(unreportedCalls, MAX_UNREPORTED) : 0;
  if (unreported) result.unreportedCalls = unreported;
  const mixed = mixedRoundsCost(usageRounds, normalizedPricing);
  const costNanoUsd = mixed === undefined ? nanoUsd(normalizedUsage, normalizedPricing) : mixed;
  if (costNanoUsd !== null) {
    result.costNanoUsd = costNanoUsd;
    result.costMicroUsd = Math.round(costNanoUsd / 1000);
    result.costStatus = incomplete ? 'incomplete' : 'priced';
  } else if (normalizedUsage) {
    result.costStatus = incomplete ? 'incomplete' : normalizedPricing.currency ? 'incomplete' : 'unpriced';
  } else {
    result.costStatus = incomplete ? 'incomplete' : 'unreported';
  }
  const { tps } = measured;
  if (typeof tps === 'number' && Number.isFinite(tps) && tps > 0 && tps <= MAX_TPS) result.tps = tps;
  for (const key of ['contextTokens', 'contextStart']) if (token(measured[key]) !== null) result[key] = measured[key];
  Object.assign(result, officialFields(measured, usageRounds, unreported));
  // No model, usage or pricing means the provider had nothing measurable to preserve, unless a
  // model call's usage was lost: that is worth saying even with nothing else known.
  return modelName || normalizedUsage || rounds.length || result.pricing || unreported ? result : null;
}

module.exports = { normalizePricing, normalizeUsage, createMetrics, microUsd, nanoUsd, foldRounds, officialUsd, MAX_ROUNDS };
