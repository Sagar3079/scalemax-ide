'use strict';
// What a request costs at the model maker's own API price, from the dated table
// lib/official-prices.json (read on the makers' price pages; "asOf" says when). A model that is not
// in the table has no price: null, never 0 and never another price in its place.
//
// The table: `models` maps an id to its prices in order of time ({ from, in, cached, write, out,
// long, peak }; no `from`: from the start), or to the id whose prices it shares. `long`: the rates
// of the whole request, output too, once its input is above `above` tokens. `peak`: the hours in
// which a maker asks a multiple. No cached or write rate: the maker does not publish one, and the
// input rate counts. `scalemax`: Models whose official price ScaleMax has confirmed.
const TABLE = require('./official-prices.json');

const SCALEMAX_HOST = 'api.scalemax.pro';
const MAX_RATE = 100_000;
const MAX_TOKENS = 100_000_000_000;
const RATE_KEYS = ['in', 'cached', 'write', 'out'];

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKENS ? value : null);

/** The id a price is looked up under: without a "[1m]" at its end. Dates and everything else stay. */
function baseModelId(id) {
  return typeof id === 'string' ? id.trim().replace(/\[[^[\]]*\]$/, '') : '';
}

/** Milliseconds of a time given as a number, a Date or an ISO text; now when there is none. */
function timeOf(at) {
  const value = at instanceof Date ? at.getTime() : (typeof at === 'string' ? Date.parse(at) : at);
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

/** The host of an endpoint ('' when it is not a readable address). */
function hostOf(baseUrl) {
  try { return new URL(baseUrl).hostname.toLowerCase(); } catch { return ''; }
}
const isThisComputer = (host) => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '[::]'
  || host === '0.0.0.0' || /^127\./.test(host) || host.startsWith('[::ffff:7f');

// Prices of a gateway arrive as numbers or as decimal texts.
function rate(value) {
  const number = typeof value === 'string' && /^\d{1,9}(\.\d{1,9})?$/.test(value.trim()) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= MAX_RATE ? number : null;
}

// One set of rates in our naming, or null when a part of it cannot be right.
function rateSet(source) {
  if (!isRecord(source)) return null;
  const given = { in: source.in ?? source.input, cached: source.cached ?? source.cached_input, write: source.write ?? source.cache_write, out: source.out ?? source.output };
  const result = {};
  for (const key of RATE_KEYS) {
    if (given[key] === undefined || given[key] === null) continue;
    const value = rate(given[key]);
    if (value === null) return null;
    result[key] = value;
  }
  if (!(result.in > 0) || !(result.out > 0) || (result.cached !== undefined && result.cached > result.in)) return null;
  return result;
}

/**
 * The field `official_pricing` of a gateway's model list (or the form it is stored in), checked:
 * undefined when the gateway says nothing, null when it says there is no price to show, and null
 * too when what it says cannot be read (no price is better than a wrong one).
 */
function normalizeOfficial(value) {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  if (value.currency !== undefined && String(value.currency).toUpperCase() !== 'USD') return null;
  if (value.unit !== undefined && value.unit !== 'per_1m_tokens') return null;
  const result = rateSet(value);
  if (!result) return null;
  const long = value.long ?? value.long_context;
  if (long !== undefined && long !== null) {
    const rates = rateSet(long);
    const above = typeof long.above === 'string' && /^\d{1,9}$/.test(long.above.trim()) ? Number(long.above) : count(long.above);
    if (!rates || !above) return null;
    result.long = { above, ...rates };
  }
  const asOf = value.asOf ?? value.as_of;
  if (typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asOf)) result.asOf = asOf;
  return result;
}

/** The table's rates of an id at a time, or null. Exact ids only: a similar name is another model. */
function tableRates(id, at) {
  if (!Object.hasOwn(TABLE.models, id)) return null;
  const entry = TABLE.models[id];
  const list = typeof entry === 'string' ? TABLE.models[entry] : entry;
  let found = null;
  for (const item of list) if (!item.from || Date.parse(`${item.from}T00:00:00Z`) <= at) found = item;
  if (!found) return null;
  const { from: _from, peak, ...rates } = found;
  return { ...rates, ...(peak ? { peak: TABLE.peak[peak] } : {}), asOf: TABLE.asOf };
}

/**
 * The rates of a model, or null when its official price is not known.
 * `entry`: the model's entry of the provider's list ({ id, official? }); `kind`: 'scalemax' or
 * 'custom'; `baseUrl`: the endpoint (this computer never has a price); `at`: when the request
 * started (prices have dates and hours).
 */
function priceFor(entry, { kind, baseUrl, at } = {}) {
  const id = baseModelId(entry?.id);
  if (!id) return null;
  const host = hostOf(baseUrl);
  if (isThisComputer(host)) return null;
  const when = timeOf(at);
  // ScaleMax added as an endpoint of the user's own is still ScaleMax.
  if (kind === 'scalemax' || host === SCALEMAX_HOST) {
    const official = normalizeOfficial(entry.official);
    if (official !== undefined) return official;
    return TABLE.scalemax.includes(id) ? tableRates(id, when) : null;
  }
  // An endpoint that cannot be read could be anything, this computer too.
  return host ? tableRates(id, when) : null;
}

// Whether a time lies in a maker's peak hours (UTC).
function inPeak(peak, at) {
  const time = new Date(at);
  const hour = time.getUTCHours();
  return peak.weekdays.includes(time.getUTCDay()) && peak.utcHours.some(([from, to]) => hour >= from && hour < to);
}

// USD per million tokens in whole millionths, so that sums are exact.
const exact = (value) => BigInt(Math.round(value * 1e6));

/**
 * What one request cost in nano-USD from its own usage (the provider's names or the app's), or null
 * without rates or token counts. Never give it the sum of several requests: the price step for long
 * input counts per request. Cached and written tokens are part of the input; more of them than
 * input cannot be right and has no price.
 */
function officialNano(usage, rates, at) {
  if (!isRecord(usage) || !isRecord(rates)) return null;
  const input = count(usage.prompt_tokens ?? usage.inputTokens);
  const output = count(usage.completion_tokens ?? usage.outputTokens);
  const cached = count(usage.cached_tokens ?? usage.cachedTokens ?? 0);
  const written = count(usage.cache_write_tokens ?? usage.cacheWriteTokens ?? 0);
  if (input === null || output === null || cached === null || written === null || cached + written > input) return null;
  const used = rates.long && input > rates.long.above ? rates.long : rates;
  if (rate(used.in) === null || rate(used.out) === null) return null;
  const sum = BigInt(input - cached - written) * exact(used.in) + BigInt(cached) * exact(used.cached ?? used.in)
    + BigInt(written) * exact(used.write ?? used.in) + BigInt(output) * exact(used.out);
  const factor = rates.peak && inPeak(rates.peak, timeOf(at)) ? BigInt(Math.round(rates.peak.factor * 1000)) : 1000n;
  // `sum` counts thousandths of a nano-dollar, and the factor thousandths too.
  const nano = Number((sum * factor + 500_000n) / 1_000_000n);
  return Number.isSafeInteger(nano) ? nano : null;
}

module.exports = { baseModelId, priceFor, officialNano, normalizeOfficial, PRICES_AS_OF: TABLE.asOf };
