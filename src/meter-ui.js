/**
 * The live figures of the chat on screen: speed, context and the official price. Main counts
 * (lib/live-meter.cjs) and tells the window at most every 250 ms with { phase: 'meter', … }; what is
 * stored with the replies (`metrics`) gives the rest. This file turns both into one set of figures
 * and into words, and keeps the pace. The chat's header (src/chat-header-ui.js) and the Usage tab
 * (src/usage-tab.js) draw them.
 *
 * Only what is known is shown: a figure nobody reported is left out, never a zero in its place, and
 * the price is always the model maker's own, never what a key was charged.
 */
import { compactTokensOf, contextLimits, formatUsd, normalizeCompaction, normalizeMetrics, sameModelId } from './domain.mjs';

/** The figures are drawn at most this often while a reply writes. */
export const PACE_MS = 250;
const NANO_PER_USD = 1_000_000_000;
const MAX_FIRST_WORDS = 200;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

// ---- Words ---------------------------------------------------------------------------------------

/** Tokens in a few characters: "840", "9.4k", "62k", "1.2M". */
export function tokenText(value) {
  if (count(value) === null) return '';
  if (value < 1000) return String(value);
  // 999,500 rounds to a million, not to "1000k".
  if (value < 999_500) return `${(value / 1000).toFixed(value < 9950 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(value / 1_000_000).toFixed(value < 99_950_000 ? 1 : 0).replace(/\.0$/, '')}M`;
}

/**
 * Dollars and cents, "<$0.01" below a cent, '' for nothing: "$0.00" would say it was free. `fine`:
 * two places more, for a table whose sum is below a cent (belowCent).
 */
export function priceText(nano, { fine = false } = {}) {
  if (!count(nano)) return '';
  const places = fine ? 4 : 2;
  const units = 10 ** places;
  const unit = NANO_PER_USD / units;
  if (nano < unit) return `<$${(1 / units).toFixed(places)}`;
  const amount = Math.round(nano / unit);
  return `$${Math.floor(amount / units).toLocaleString('en-US')}.${String(amount % units).padStart(places, '0')}`;
}
export const belowCent = (nano) => nano < NANO_PER_USD / 100;

/** Whole tokens a second, '' when there is no speed to speak of. */
export function speedText(tps) {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '';
  return tps < 1 ? '<1' : Math.round(tps).toLocaleString('en-US');
}

/** How long something took: "1.2 s", "38 s", "1 min 3 s", "4 min", "2 h 5 min". `whole`: a clock that runs. */
export function secondsText(ms, { whole = false } = {}) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (!whole && ms < 9950) return `${Math.max(0.1, ms / 1000).toFixed(1)} s`;
  const seconds = whole ? Math.floor(ms / 1000) : Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const both = (large, small) => (small.startsWith('0 ') && !whole ? large : `${large} ${small}`);
  if (seconds < 3600) return both(`${Math.floor(seconds / 60)} min`, `${seconds % 60} s`);
  return both(`${Math.floor(seconds / 3600)} h`, `${Math.floor((seconds % 3600) / 60)} min`);
}

// ---- Models --------------------------------------------------------------------------------------

/** An id without a "[1m]" at its end: the same model, asked for with a larger window. */
export const baseModelId = (id) => (typeof id === 'string' ? id.trim().replace(/\[[^[\]]*\]$/, '') : '');

/** The catalog's entry of a model: by its exact id, else by the id without its ending. */
function modelEntry(app, id) {
  const models = Array.isArray(app.providerCatalog) ? app.providerCatalog : [];
  if (!baseModelId(id)) return null;
  return models.find((item) => item?.id === id) || models.find((item) => baseModelId(item?.id) === baseModelId(id)) || null;
}

/** The context window the catalog publishes for a model id, or null. */
export function contextWindowOf(app, id) {
  return count(modelEntry(app, id)?.contextWindow) || null;
}

/** A model's name as people know it, also of a model another saved provider has. */
export function modelTitle(app, id) {
  const known = [modelEntry(app, id), ...(app.providerProfiles || []).map((profile) => (profile.models || []).find((model) => model.id === id))];
  const name = known.find((model) => model?.displayName)?.displayName;
  return typeof name === 'string' && name ? name : baseModelId(id).split('/').pop();
}

/**
 * The maker's rates of a model today ({ in, cached?, write?, out, long? }, USD per million tokens;
 * lib/provider.cjs officialPrices), or null. They explain a price; what a reply cost is stored with it.
 */
export function officialRates(app, id) {
  const models = app.provider?.officialPrices?.models;
  if (!isRecord(models) || !baseModelId(id)) return null;
  if (Object.hasOwn(models, id)) return isRecord(models[id]) ? models[id] : null;
  const key = Object.keys(models).find((name) => baseModelId(name) === baseModelId(id));
  return key && isRecord(models[key]) ? models[key] : null;
}

// ---- What a chat used ------------------------------------------------------------------------------

/** Every stored set of metrics of a chat: its replies, those of answers asked for again, its summaries. */
function chatMetrics(task) {
  const found = [];
  const walk = (part) => {
    for (const message of Array.isArray(part?.messages) ? part.messages : []) {
      if (message?.role === 'assistant' && message.metrics) found.push(message.metrics);
    }
    const compaction = normalizeCompaction(part?.compaction);
    if (compaction?.metrics) found.push(compaction.metrics);
    if (compaction?.priorMetrics) found.push(...compaction.priorMetrics);
    for (const group of Array.isArray(part?.versions) ? part.versions : []) {
      for (const tail of Array.isArray(group?.tails) ? group.tails : []) if (tail) walk(tail);
    }
  };
  walk(task);
  return found.map(normalizeMetrics).filter(Boolean);
}

// The model calls behind a reply, each with its own usage and price (one entry can stand for many:
// `folded`). A reply without a ledger was one call.
function callsOf(metrics) {
  const rounds = (metrics.rounds || []).filter((round) => round.usage || count(round.officialNanoUsd) !== null);
  if (!rounds.length) {
    return metrics.usage ? [{ model: metrics.model || '', usage: metrics.usage, official: count(metrics.officialNanoUsd), calls: 1 }] : [];
  }
  const alone = rounds.length === 1 && metrics.officialStatus === 'priced' && !metrics.officialEstimated ? count(metrics.officialNanoUsd) : null;
  return rounds.map((round) => ({
    model: round.model || (round.folded ? '' : metrics.model || ''),
    usage: round.usage || {},
    official: count(round.officialNanoUsd) ?? alone,
    calls: round.folded || 1,
  }));
}

function tokensOf(usage) {
  const input = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  if (input === null && output === null) return { fresh: 0, written: 0, cached: 0, output: 0, thinking: 0, other: count(usage.totalTokens) ?? 0 };
  const cached = Math.min(count(usage.cachedTokens) ?? 0, input ?? 0);
  // Written to the cache is new input too, at its own rate.
  const written = Math.min(count(usage.cacheWriteTokens) ?? 0, (input ?? 0) - cached);
  return { fresh: (input ?? 0) - cached, written, cached, output: output ?? 0, thinking: Math.min(count(usage.reasoningTokens) ?? 0, output ?? 0), other: 0 };
}
const total = (tokens) => tokens.fresh + tokens.cached + tokens.output + tokens.other;

/**
 * How the known price of a call divides into new input, cached input and output: only when the
 * maker's rates give exactly the price that was stored (at the standard price or the one for long
 * input, at the usual hour or a peak one). Null otherwise: a division is never guessed.
 */
function splitPrice(call, tokens, rates) {
  if (!rates || tokens.other) return null;
  for (const set of [rates, rates.long]) {
    if (!(set?.in > 0) || !(set.out > 0)) continue;
    for (const factor of [1, rates.peak?.factor]) {
      if (!(factor > 0)) continue;
      const parts = {
        fresh: Math.round(((tokens.fresh - tokens.written) * set.in + tokens.written * (set.write ?? set.in)) * 1000 * factor),
        cached: Math.round(tokens.cached * (set.cached ?? set.in) * 1000 * factor),
        output: Math.round(tokens.output * set.out * 1000 * factor),
      };
      // Every call was rounded to a whole nano-dollar.
      if (Math.abs(parts.fresh + parts.cached + parts.output - call.official) <= call.calls + 1) return parts;
    }
  }
  return null;
}

/**
 * What a chat used so far, from its stored replies: tokens by kind and by model, and their official
 * price. `ratesOf(id)`: officialRates. The parts:
 *   tokens       by kind (thinking is a part of output), pricedTokens: those of calls with a price
 *   official     nano-USD of everything that has a price, null when nothing has
 *   split        the same by kind of token, null when it cannot be told exactly
 *   unfinished   the part of it that is estimated: answers that were stopped or broke off
 *   unpriced     replies without a price, unpricedTokens: their tokens
 *   unreported   replies that say that a part of their usage never arrived, and hold no estimate of it
 */
export function chatLedger(task, ratesOf = () => null) {
  const ledger = {
    replies: 0, priced: 0, unpriced: 0, unreported: 0, older: 0, official: null, unfinished: 0, unpricedTokens: 0,
    tokens: { fresh: 0, cached: 0, output: 0, thinking: 0, other: 0 }, pricedTokens: { fresh: 0, cached: 0, output: 0, thinking: 0, other: 0 },
    split: { fresh: 0, cached: 0, output: 0 }, models: [], total: 0,
  };
  const models = new Map();
  const add = (sum, tokens) => { for (const key of Object.keys(sum)) sum[key] += tokens[key]; };
  for (const metrics of chatMetrics(task)) {
    const calls = callsOf(metrics);
    const official = metrics.officialStatus === 'none' ? null : count(metrics.officialNanoUsd);
    ledger.replies += 1;
    if (metrics.unreportedCalls && !metrics.officialEstimated && metrics.officialStatus !== 'none') ledger.unreported += 1;
    let told = 0;
    let known = 0;
    for (const call of calls) {
      const tokens = tokensOf(call.usage);
      add(ledger.tokens, tokens);
      const model = models.get(call.model) || { id: call.model, tokens: 0, official: null };
      model.tokens += total(tokens);
      models.set(call.model, model);
      const priced = official !== null && (call.official !== null || metrics.officialStatus !== 'partial');
      if (!priced) {
        ledger.unpricedTokens += total(tokens);
        continue;
      }
      add(ledger.pricedTokens, tokens);
      if (call.official === null) {
        ledger.split = null;
        continue;
      }
      told += call.official;
      known += call.calls;
      model.official = (model.official || 0) + call.official;
      const parts = ledger.split && splitPrice(call, tokens, ratesOf(call.model));
      if (parts) add(ledger.split, parts);
      else ledger.split = null;
    }
    if (official !== null) {
      ledger.priced += 1;
      ledger.official = (ledger.official || 0) + official;
      const rest = official - told;
      if (metrics.officialEstimated && rest > known + 1) ledger.unfinished += rest;
      else if (Math.abs(rest) > known + 1) ledger.split = null;
    }
    if ((official === null && calls.length) || metrics.officialStatus === 'partial') ledger.unpriced += 1;
    // Saved before prices were kept with a reply.
    if (official === null && calls.length && !metrics.officialStatus) ledger.older += 1;
  }
  ledger.total = total(ledger.tokens);
  ledger.models = [...models.values()].filter((model) => model.tokens > 0);
  if (ledger.official === null) ledger.split = null;
  return ledger;
}

// The tokens a reply's newest own request held, its answer included, or null.
function contextTokensOf(metrics) {
  if (count(metrics.contextTokens) !== null) return metrics.contextTokens;
  // Replies saved by an earlier version have their ledger only: its last call on their own model. An
  // entry that stands for several calls says nothing about one.
  const rounds = (metrics.rounds || []).filter((round) => !round.model || !metrics.model || round.model === metrics.model);
  const last = rounds.at(-1);
  const usage = metrics.rounds?.length ? (last?.folded ? null : last?.usage) : metrics.usage;
  if (!usage) return null;
  return count(usage.inputTokens) !== null ? usage.inputTokens + (count(usage.outputTokens) ?? 0) : count(usage.totalTokens);
}

/** What the chat's context held when its newest reply ended: { tokens, stale }. `stale`: it was summarised since. */
function storedContext(task) {
  const messages = Array.isArray(task?.messages) ? task.messages : [];
  const compaction = normalizeCompaction(task?.compaction);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const metrics = message?.role === 'assistant' ? normalizeMetrics(message.metrics) : null;
    const tokens = metrics ? contextTokensOf(metrics) : null;
    if (!tokens) continue;
    const stale = Boolean(compaction) && (compaction.time && Number.isFinite(message.time) ? message.time < compaction.time : index < compaction.through);
    return stale ? { tokens: null, stale: true } : { tokens, stale: false };
  }
  return { tokens: null, stale: Boolean(compaction) };
}

const isMedia = (message) => Boolean(message?.mediaJob || message?.media);
/** The chat's newest answer, unless it is a picture or a video. */
function newestReply(task) {
  const message = (Array.isArray(task?.messages) ? task.messages : []).findLast((item) => item?.role === 'assistant');
  return message && !isMedia(message) ? message : null;
}

// ---- The figures of the chat on screen ---------------------------------------------------------------

// How long the first word of a reply took, by request: kept while the window is open, because a
// stored reply (`run`) does not say.
const firstWords = new Map();
/** Milliseconds from Send to the first piece of an answer, by its request; null when it was not seen here. */
export const firstWordOf = (requestId) => firstWords.get(requestId) ?? null;

// A chat's ledger is worked out again when its messages changed, not four times a second.
let ledgerMemory = null;
function ledgerOf(app, task) {
  const messages = Array.isArray(task?.messages) ? task.messages : [];
  const key = [task, messages, messages.length, messages.at(-1)?.metrics, task?.compaction, task?.versions, app.provider?.officialPrices];
  if (!ledgerMemory || key.some((value, index) => value !== ledgerMemory.key[index])) {
    ledgerMemory = { key, ledger: chatLedger(task, (id) => officialRates(app, id)) };
  }
  return ledgerMemory.ledger;
}

/**
 * The figures of the chat on screen, for whoever draws them:
 *   running   a reply works now
 *   speed     { tps, live } or null; `live` false: the average of the newest reply
 *   context   { tokens|null, stale, limit|null, window|null, held } where the chat is summarised, what the
 *             model holds, and whether the model's size and not the setting decides
 *   price     { nano, partial, estimated } or null
 *   ledger    chatLedger, without the reply that works
 *   reply     { tps, firstWordMs, elapsedMs } of the reply that works, else of the newest one; null each when not known
 *   model     the id of the model that answers, step: its rates above so many tokens, or null
 */
export function chatFigures(app, now = Date.now()) {
  const task = app.currentTask?.() || null;
  const working = app.currentReply?.() || null;
  const reply = working && working.kind !== 'media' ? working : null;
  const live = reply?.meter || null;
  const ledger = ledgerOf(app, task);
  const newest = newestReply(task);
  const stored = normalizeMetrics(newest?.metrics);
  const model = (live && reply.meterModel) || app.provider?.model || stored?.model || '';

  const entry = modelEntry(app, model);
  const summarises = app.settings?.autoCompact !== false;
  const own = contextLimits({ contextWindow: entry?.contextWindow, maxOutputTokens: entry?.maxOutputTokens, compactTokens: app.settings?.compactTokens });
  const window = live ? live.window ?? own.window : own.window;
  const limit = summarises ? (live ? live.limit ?? own.limit : own.limit) : null;

  // The first reply of a chat: its figures come together, once the first piece of the answer is there.
  const early = Boolean(live) && live.official === null && !live.writing && !ledger.replies && Boolean(officialRates(app, model));
  const kept = storedContext(task);
  const tokens = live && live.context && !early ? live.context : kept.tokens;

  const running = live?.official || 0;
  const nano = (ledger.official || 0) + running;
  // While another model answers, the last reply's speed says nothing about it.
  const same = !reply || !stored?.model || !reply.meterModel || sameModelId(stored.model, reply.meterModel);
  const speed = live?.tps ? { tps: live.tps, live: true } : (stored?.tps && same ? { tps: stored.tps, live: false } : null);
  const rates = officialRates(app, model);
  return {
    now,
    running: Boolean(reply),
    speed,
    context: { tokens, stale: kept.stale && tokens === null, summarised: Boolean(normalizeCompaction(task?.compaction)), limit, window, held: Boolean(window && limit !== null && limit < compactTokensOf(app.settings)) },
    price: nano > 0 ? {
      nano,
      running,
      partial: ledger.unpriced > 0 || ledger.unreported > 0 || Boolean(live?.officialPartial),
      estimated: ledger.unfinished > 0,
    } : null,
    ledger,
    reply: reply
      ? { tps: live?.tps ?? null, firstWordMs: firstWordOf(reply.requestId), elapsedMs: Number.isFinite(reply.startedAt) ? Math.max(0, now - reply.startedAt) : null }
      : { tps: stored?.tps ?? null, firstWordMs: count(newest?.firstWordMs) ?? firstWordOf(newest?.run), elapsedMs: count(newest?.elapsedMs) },
    model,
    step: count(rates?.long?.above) && (limit ?? window ?? Infinity) > rates.long.above ? rates.long.above : null,
    ownKey: app.provider?.kind !== 'scalemax',
  };
}

/** Where the chat is summarised, in one sentence (header hint and Usage tab). */
export function contextNote({ context, model }, name = (id) => id) {
  const { limit, window, held, summarised } = context;
  if (limit === null) return window ? `Summarising is off. ${name(model)} holds ${tokenText(window)}.` : 'Summarising is off.';
  const first = summarised ? `Older messages were summarised. Next time at ${tokenText(limit)}.` : `Older messages are summarised at ${tokenText(limit)}.`;
  return held ? `${first} ${name(model)} holds ${tokenText(window)}.` : first;
}

/**
 * The words of the three figures in the header: { speed, context, price }, each { figure, words,
 * noun?, hint, quiet? } or null. `noun` is the word that goes first when there is little room.
 */
export function headerWords(figures, name) {
  const { speed, context, price, ownKey } = figures;
  const of = tokenText(context.limit ?? context.window);
  const hint = contextNote(figures, name);
  return {
    speed: speed && speedText(speed.tps) ? {
      figure: speedText(speed.tps), words: ' tokens/s', quiet: !speed.live,
      hint: speed.live ? 'How fast this reply is written' : 'Average speed of the last reply',
    } : null,
    context: context.tokens !== null ? { figure: tokenText(context.tokens), words: of ? ` of ${of}` : '', noun: ' context', hint }
      : context.stale ? { figure: '', words: 'Context summarised', hint } : null,
    price: price ? {
      figure: `${priceText(price.nano)}${price.partial ? '+' : ''}`, words: ' at official price',
      hint: [
        "What this chat costs at the model maker's official API price.",
        ownKey ? '' : 'Not what is taken from your balance.',
        price.partial ? 'A part of it has no known price and is not in the amount.' : '',
      ].filter(Boolean).join(' '),
    } : null,
  };
}

/**
 * One reply's tokens and official price in a line, for its details and for a saved transcript:
 * "62k in (50k cached) · 900 out · $0.53 at official price". `exact`: the amount in full.
 * `interrupted`: how it ended ('stopped', 'failed'), for a part whose tokens nobody reported.
 */
export function replyUsageText(value, { exact = false, interrupted = '' } = {}) {
  const metrics = normalizeMetrics(value);
  if (!metrics) return '';
  const usage = metrics.usage || {};
  const both = count(usage.inputTokens) !== null && count(usage.outputTokens) !== null;
  const tokens = both
    ? `${tokenText(usage.inputTokens)} in${usage.cachedTokens ? ` (${tokenText(usage.cachedTokens)} cached)` : ''} · ${tokenText(usage.outputTokens)} out`
    : count(usage.totalTokens) !== null ? `${tokenText(usage.totalTokens)} tokens` : '';
  const nano = metrics.officialStatus === 'none' ? null : count(metrics.officialNanoUsd);
  const amount = nano ? (exact ? formatUsd(nano).exact : priceText(nano)) : '';
  const price = amount ? `${amount}${metrics.officialStatus === 'partial' ? '+' : ''} at official price` : '';
  const unknown = metrics.unreportedCalls && !metrics.officialEstimated
    ? `tokens of the ${interrupted === 'stopped' ? 'stopped' : 'unfinished'} part not known` : '';
  return [tokens, price, unknown].filter(Boolean).join(' · ');
}

// ---- The pace --------------------------------------------------------------------------------------------

const painters = new Set();
const pace = { last: -Infinity, timer: 0, at: 0 };

/** `paint(app, figures)` draws them; it may return milliseconds after which it wants to draw again (a clock). */
export function onFigures(paint) {
  painters.add(paint);
  return () => painters.delete(paint);
}

function plan(app, wait) {
  const at = Date.now() + wait;
  if (pace.timer && pace.at <= at) return;
  clearTimeout(pace.timer);
  pace.at = at;
  pace.timer = setTimeout(() => {
    pace.timer = 0;
    paintFigures(app);
  }, wait);
}

/** Draws the figures of the chat on screen now. */
export function paintFigures(app) {
  clearTimeout(pace.timer);
  pace.timer = 0;
  const now = Date.now();
  pace.last = now;
  const figures = chatFigures(app, now);
  const waits = [...painters].map((paint) => paint(app, figures)).filter((wait) => Number.isFinite(wait));
  if (waits.length) plan(app, Math.max(PACE_MS, Math.min(...waits)));
}

/** Draws them soon: at once when nothing was drawn for a moment, else when the moment is over. */
export function paintSoon(app) {
  const since = Date.now() - pace.last;
  // (A clock set back does not stop them.)
  if (since >= PACE_MS || since < 0) paintFigures(app);
  else plan(app, PACE_MS - since);
}

/** A 'meter' event of a running reply: its figures are kept with the reply and drawn when it is on screen. */
export function noteMeter(app, reply, event) {
  if (!reply || !isRecord(event) || event.phase !== 'meter') return;
  const tps = typeof event.tps === 'number' && Number.isFinite(event.tps) && event.tps > 0 ? event.tps : null;
  reply.meter = {
    tps, writing: event.writing === true, context: count(event.context), limit: count(event.limit) || null, window: count(event.window) || null,
    official: count(event.official), officialPartial: event.officialPartial === true,
  };
  reply.meterModel ??= app.provider?.model || '';
  // The first piece of the answer. A reply this window attached to may have begun long before.
  if (reply.meter.writing && !reply.mainOwned && typeof reply.requestId === 'string' && !firstWords.has(reply.requestId) && Number.isFinite(reply.startedAt)) {
    firstWords.set(reply.requestId, Math.max(0, Date.now() - reply.startedAt));
    if (firstWords.size > MAX_FIRST_WORDS) firstWords.delete(firstWords.keys().next().value);
  }
  if (reply.taskId === app.currentTaskId) paintSoon(app);
}
