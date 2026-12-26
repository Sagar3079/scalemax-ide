'use strict';
// The live figures of a reply (speed, context, official price), counted in main while it is
// written, and the one size estimate the meter and the tool loop share, so what is shown is what
// decides. Main counts because it sees real arrival times, the arguments of tool calls (most of
// what a model writes when it codes) and the size of the request; the window only draws.
//
// Until a provider reports the usage of a request, its tokens are estimated from characters. How
// far off that is depends on the model's tokenizer, so every report corrects the next estimate.

// Characters a token: plain ASCII text, and everything else.
const ASCII_PER_TOKEN = 4;
const OTHER_PER_TOKEN = 1.6;
// A picture's place in the context, whatever its size in bytes; the frame around each message.
const PICTURE_TOKENS = 1200;
const MESSAGE_TOKENS = 4;
// These models' tokenizer makes about 30% more tokens of the same text (Claude since 4.7, not the
// ones before); a start, corrected later.
const DENSE_TOKENIZER = /^(?:claude|fable)\b(?!-(?:opus|sonnet|haiku)-4-[0-6](?!\d))/i;
const DENSE_START = 1.3;
// How far a correction may go. A request reported outside of this did not count what was sent (a
// server that leaves out cached input, say) and teaches nothing.
const OUTPUT_FACTOR = { min: 0.5, max: 2 };
const INPUT_FACTOR = { min: 0.4, max: 3.4 };
// Too little text to learn from: a word's worth of frame around it would count double.
const LEARN_OUTPUT = 20;
const LEARN_INPUT = 200;
// Thinking that was reported but not shown: more than this many times what was seen.
const HIDDEN_THINKING = 1.5;
// When a speed means something: while writing, and for a whole call.
const LIVE_AFTER_MS = 400;
const LIVE_PIECES = 3;
const MIN_WRITING_MS = 250;
// Text that was made long before it arrives comes in one go (a model that thinks unseen, a server
// that holds an answer back): faster than about this many tokens a second, and several times the
// speed over the whole call. Its arrival says nothing about the model, so the time before it counts
// too, the more the clearer it is. A short one says nothing at all.
const BURST_SPEED = [200, 300];
const BURST_TIMES = [2, 4];
const BURST_TOKENS = 200;
// Fewer tokens than this in a whole reply ("Yes.") have no speed worth a figure.
const SHORT_TOKENS = 12;
const between = (value, [from, to]) => Math.min(1, Math.max(0, (value - from) / (to - from)));
/** What counts of a call: { made, ms, share }, from the tokens written in `ms` to all of them in the whole time; null for nothing. */
function paced(made, ms, all, wholeMs) {
  const speed = made / (ms / 1000);
  const whole = wholeMs > 0 ? all / (wholeMs / 1000) : speed;
  const share = between(speed, BURST_SPEED) * (whole > 0 ? between(speed / whole, BURST_TIMES) : 0);
  if (share > 0.5 && all < BURST_TOKENS) return null;
  return { made: made + share * (all - made), ms: ms + share * (wholeMs - ms), share };
}
// A provider's cache is counted on this long after the chat's last request.
const CACHE_MS = 5 * 60_000;
const MAX_CHATS = 100;
const MAX_MODELS = 200;
// What was learned about each model, for all replies of this run (createLiveMeter's `memory`).
const learned = new Map();

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const held = (value, { min, max }) => Math.min(max, Math.max(min, value));

/** The tokens a text probably is, before any correction. */
function textTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  const units = text.length;
  // As many bytes as characters: all ASCII, the usual case and quick to see.
  if (Buffer.byteLength(text) === units) return units / ASCII_PER_TOKEN;
  let ascii = 0;
  for (let index = 0; index < units; index += 1) if (text.charCodeAt(index) < 128) ascii += 1;
  return ascii / ASCII_PER_TOKEN + (units - ascii) / OTHER_PER_TOKEN;
}

/** The tokens of a request before any correction: every message as it is sent, and the tools. */
function requestTokens(chat, tools) {
  let tokens = 0;
  for (const message of Array.isArray(chat) ? chat : []) {
    if (!isRecord(message)) continue;
    tokens += MESSAGE_TOKENS + textTokens(message.content);
    if (Array.isArray(message.content)) {
      for (const part of message.content) tokens += part?.type === 'image_url' ? PICTURE_TOKENS : textTokens(part?.text);
    }
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      tokens += MESSAGE_TOKENS + textTokens(call?.function?.name) + textTokens(call?.function?.arguments);
    }
    // Thinking passed back with tool calls: the loop only keeps what is really sent (lib/tool-loop.cjs).
    tokens += textTokens(message.reasoning_content);
  }
  if (Array.isArray(tools) && tools.length) tokens += textTokens(JSON.stringify(tools));
  return tokens;
}

// What is remembered of a model: how its reported tokens compare to the estimate (input, output),
// and the last request of each chat, to know how much of the next one its cache holds.
function recall(memory, model) {
  const id = typeof model === 'string' ? model : '';
  let entry = memory.get(id);
  if (!entry) {
    const start = DENSE_TOKENIZER.test(id) ? DENSE_START : 1;
    entry = { input: start, output: start, chats: new Map() };
    memory.set(id, entry);
    if (memory.size > MAX_MODELS) memory.delete(memory.keys().next().value);
  }
  return entry;
}

/**
 * How many tokens a request holds: the chat as it is sent and the tool definitions, corrected by
 * what this model reported before (createLiveMeter end). `memory`: only for tests.
 */
function estimateTokens(chat, tools, model, memory = learned) {
  return Math.round(requestTokens(chat, tools) * recall(memory, model).input);
}

/** The text of a piece of an answer as the provider tells its listener, '' for anything else. */
function writtenIn(delta) {
  if (!isRecord(delta) || !['text', 'reasoning', 'tool', 'tool-args'].includes(delta.type)) return '';
  const value = delta.type === 'tool' ? delta.name : delta.text;
  return typeof value === 'string' ? value : '';
}

/**
 * The model calls beside a reply's own (a subagent's, a summary). One that ends well reports what it
 * used, and the meter gets it (add). What an attempt wrote before it broke off or was stopped was paid
 * for too, though nobody will say how much: `lost(cost)` hears an estimate of it in nano-USD, null when
 * the model has no known price. `price`, `model`, `memory`, `now`: as for the meter.
 * @returns {(chat, tools, onDelta?) => { onDelta, done(reply), fail(error?) }} follows one call: `onDelta`
 *   goes to the provider in place of the given one; `fail` may come early (Stop) and counts once
 */
function createSideCalls({ now = Date.now, price = () => null, model = '', memory = learned, lost = () => {} } = {}) {
  let last = null;
  return function follow(chat, tools, onDelta) {
    let made = 0;
    let over = false;
    // Attempts that came back empty: their usage arrives with the next one, if that one ends well.
    let empty = [];
    const cost = () => {
      const usage = { prompt_tokens: estimateTokens(chat, tools, model, memory), completion_tokens: Math.round(made * recall(memory, model).output) };
      const age = last ? now() - last.at : -1;
      if (last && last.cached > 0 && age >= 0 && age < CACHE_MS) usage.cached_tokens = Math.min(last.prompt, usage.prompt_tokens);
      try { return count(price(usage)); } catch { return null; }
    };
    return {
      onDelta(delta) {
        if (!over && delta?.type === 'retry') {
          if (made && delta.reason === 'EMPTY') empty.push(cost());
          else if (made) lost(cost());
          made = 0;
        } else if (!over) made += textTokens(writtenIn(delta));
        if (typeof onDelta === 'function') onDelta(delta);
      },
      done(reply) {
        if (over) return;
        over = true;
        const usage = isRecord(reply?.lastUsage) ? reply.lastUsage : reply?.usage;
        if (count(usage?.prompt_tokens) === null) { for (const value of empty) lost(value); return; }
        last = { prompt: usage.prompt_tokens, cached: count(usage.cached_tokens) ?? 0, at: now() };
      },
      fail(error) {
        if (over) return;
        over = true;
        // Two empty answers in a row were reported with the error (lib/provider.cjs EMPTY_REPLY).
        if (error?.code === 'EMPTY_REPLY' && isRecord(error.usage)) return;
        for (const value of empty) lost(value);
        if (made) lost(cost());
        empty = [];
      },
    };
  };
}

/**
 * The meter of one reply. `now`: the clock; `price`: (usage) => nano-USD or null, for the reply's
 * own model; `model`, `chat`: whose tokenizer and whose cache it is; `memory`: what is remembered
 * per model between replies; `emit`: gets the event, at most every `minMs` while writing and once
 * at each call's end:
 *   { phase: 'meter', tps, writing, context, contextEstimated, limit, window,
 *     official, officialEstimated, officialPartial }
 */
function createLiveMeter({ now = Date.now, price = () => null, model = '', chat = '', memory = learned, emit = () => {}, minMs = 250 } = {}) {
  const known = recall(memory, model);
  // Without a chat's id only this reply's own requests are known to share a cache.
  const place = typeof chat === 'string' && chat ? chat : Symbol('reply');
  let limits = { limit: null, window: null };
  let context = null;
  let contextEstimated = false;
  let contextStart = null;
  // The reply's average so far: tokens written and the time they took, over its own calls.
  let tokens = 0;
  let writingMs = 0;
  // And of the calls too short to say how fast they were written: all their tokens and their whole
  // time. It is what is left to say of a reply that has no others.
  let shortTokens = 0;
  let shortMs = 0;
  // The price of what has ended, and whether a part of it is an estimate or has no price.
  let settled = 0;
  let priced = false;
  let unpriced = false;
  let estimated = false;
  let call = null;
  let lastEmit = null;

  const priceOf = (usage) => {
    let cost = null;
    try { cost = price(usage); } catch { /* no price then */ }
    return count(cost);
  };
  const settle = (cost, { guess = false } = {}) => {
    if (cost === null) { unpriced = true; return; }
    settled += cost;
    priced = true;
    if (guess) estimated = true;
  };

  // ---- The call that is being written ----
  const writing = () => call !== null && call.pieces > 0;
  const written = () => Math.round((call.thought + call.text) * known.output);
  // What it will have cost if it ended now. Input counts from the first piece on: a request that
  // fails before it answers costs nothing. The provider's cache is counted on when this chat's
  // last request was a moment ago, also when that one read nothing from it (a chat's first request
  // never does): without it the price is too high while the answer is written and falls when it
  // ends. Not on a provider that did not cache when it could have (`missed`).
  const lastRequest = () => {
    const last = known.chats.get(place);
    const age = last ? now() - last.at : -1;
    return !call.fresh && age >= 0 && age < CACHE_MS ? last : null;
  };
  const guess = () => {
    const usage = { prompt_tokens: call.input, completion_tokens: written() };
    const last = lastRequest();
    if (last && !last.missed) usage.cached_tokens = Math.min(last.prompt, call.input);
    return priceOf(usage);
  };
  const clearPieces = () => Object.assign(call, {
    at: now(), pieces: 0, first: 0, last: 0, firstTokens: 0, thought: 0, text: 0, textPieces: 0, textFirst: 0, textFirstTokens: 0,
  });

  const measured = () => (writingMs > 0 && tokens > 0 ? tokens / (writingMs / 1000) : null);
  const average = () => measured() ?? (shortMs > 0 && shortTokens >= SHORT_TOKENS ? shortTokens / (shortMs / 1000) : null);
  const speed = () => {
    if (writing() && call.pieces >= LIVE_PIECES) {
      // The first piece took its time before it came, so it is left out.
      const ms = now() - call.first;
      const made = (call.thought + call.text - call.firstTokens) * known.output;
      if (ms >= LIVE_AFTER_MS && made > 0) {
        const pace = paced(made, ms, written(), now() - call.at);
        // As long as it looks like a burst, what the calls before it showed is the better figure.
        if (!pace) return average();
        if (pace.share > 0 && measured() !== null) return measured();
        return pace.made / (pace.ms / 1000);
      }
    }
    return average();
  };
  const rounded = (value) => (value === null || value < 0.05 ? null : Math.round(value * 10) / 10);

  function figures() {
    const open = writing();
    // With what this call's empty attempts probably cost: the figure does not fall in between.
    const running = call ? [...call.guesses, ...(open ? [guess()] : [])] : [];
    const prices = running.filter((value) => value !== null);
    const cost = prices.length ? prices.reduce((sum, value) => sum + value, 0) : null;
    // Input known before the answer: the request as it stands.
    const size = call && (call.input || open) ? call.input + (open ? written() : 0) : context;
    const anyPrice = priced || cost !== null;
    const noPrice = unpriced || prices.length < running.length;
    return {
      tps: rounded(speed()),
      writing: open,
      context: size,
      contextEstimated: call ? true : contextEstimated,
      official: anyPrice ? settled + (cost ?? 0) : null,
      officialEstimated: anyPrice && (estimated || cost !== null),
      officialPartial: anyPrice && noPrice,
    };
  }
  function tell({ always = false } = {}) {
    const at = now();
    // (A clock set back does not silence it.)
    if (!always && lastEmit !== null && at >= lastEmit && at - lastEmit < minMs) return;
    lastEmit = at;
    const { tps, writing: open, context: size, contextEstimated: guessed, ...cost } = figures();
    try {
      emit({ phase: 'meter', tps, writing: open, context: size, contextEstimated: guessed, limit: limits.limit, window: limits.window, ...cost });
    } catch { /* a listener never breaks the reply */ }
  }

  // The speed of an ended call: only its writing time, from its first piece to its last one.
  function measure(usage) {
    const total = call.thought + call.text;
    const completion = usage.completion_tokens;
    const thinking = count(usage.reasoning_tokens);
    let made = completion;
    let raw = total;
    let { first, firstTokens, pieces } = call;
    if (thinking !== null && thinking > HIDDEN_THINKING * call.thought * known.output) {
      // Thinking nobody saw (or only a summary of it): the visible text and its time.
      made = completion - thinking;
      raw = call.text;
      first = call.textFirst;
      firstTokens = call.textFirstTokens;
      pieces = call.textPieces;
    } else if (thinking === null && completion > 2 * total * known.output) {
      // Far more than was seen, and no word about it: the estimate stays, and teaches nothing.
      made = total * known.output;
      raw = 0;
    }
    const ms = call.last - first;
    if (raw >= LEARN_OUTPUT && made > 0) known.output = held((known.output + made / raw) / 2, OUTPUT_FACTOR);
    // A whole answer at once (a server without streaming), or a few words in one go.
    const share = raw > 0 ? firstTokens / raw : firstTokens / total;
    const pace = pieces < 2 || ms < MIN_WRITING_MS || made <= 0 ? null : paced(made * (1 - share), ms, completion, call.last - call.at);
    if (!pace) {
      const whole = call.last - call.at;
      if (whole >= MIN_WRITING_MS) { shortTokens += completion; shortMs += whole; }
      return;
    }
    tokens += pace.made;
    writingMs += pace.ms;
  }

  // The estimates of this call's attempts that came back empty: their usage arrives with the last.
  const settleGuesses = () => { for (const cost of call.guesses) settle(cost, { guess: true }); };

  /** A request of the reply's own goes out ({ context, limit, window }: its size as the loop counts
   *  it, contextLimits; `estimate`: what estimateTokens says of it, which the report then corrects,
   *  when `context` is not that figure itself; `fresh`: its start is new, after a summary or with
   *  other tools, so nothing of it can be cached). */
  function start({ context: size, estimate, limit, window, fresh = false } = {}) {
    if (call) end();
    limits = { limit: count(limit), window: count(window) };
    call = { input: count(size) ?? 0, factor: known.input, fresh: fresh === true, guesses: [] };
    call.estimate = count(estimate) ?? call.input;
    // The chat's last request can be read from the cache by this one.
    call.follows = lastRequest() !== null;
    clearPieces();
    // The first request, or the first again when nobody answered it.
    call.startsReply = context === null;
    if (call.startsReply) contextStart = call.input || null;
    tell();
  }

  /** A piece of its answer arrived: what the provider tells its listener (text, thinking, the name
   *  and the arguments of a tool call). Anything else is ignored. */
  function piece(delta) {
    const value = call ? writtenIn(delta) : '';
    if (!value) return;
    const size = textTokens(value);
    const at = now();
    if (!call.pieces) { call.first = at; call.firstTokens = size; }
    call.pieces += 1;
    call.last = at;
    if (delta.type === 'reasoning') call.thought += size;
    else {
      if (!call.textPieces) { call.textFirst = at; call.textFirstTokens = size; }
      call.textPieces += 1;
      call.text += size;
    }
    tell();
  }

  /** The request broke off and is asked again ({ reason } as the provider tells it). What it wrote
   *  was paid for, though nobody will say how much, so the estimate stays. Only an answer that came
   *  back empty ('EMPTY') is reported, together with the next one. */
  function retry({ reason } = {}) {
    if (!call) return;
    if (writing()) {
      if (reason === 'EMPTY') call.guesses.push(guess());
      else settle(guess(), { guess: true });
    }
    clearPieces();
    tell();
  }

  /** It ended. `reply`: what the provider returned, or its error, with usage, lastUsage and
   *  officialNanoUsd; nothing when it was stopped or failed. */
  function end(reply) {
    if (!call) return;
    const all = isRecord(reply) || reply instanceof Error ? reply.usage : null;
    // After an empty answer that was asked again `usage` holds both requests, `lastUsage` this one.
    const usage = isRecord(reply?.lastUsage) ? reply.lastUsage : all;
    const input = count(usage?.prompt_tokens);
    const output = count(usage?.completion_tokens);
    if (input !== null && output !== null) {
      if (writing()) measure(usage);
      settle(reply.officialNanoUsd === undefined && usage === all ? priceOf(usage) : count(reply.officialNanoUsd));
      const raw = call.estimate / call.factor;
      const ratio = raw > 0 ? input / raw : 0;
      if (raw >= LEARN_INPUT && ratio >= INPUT_FACTOR.min && ratio <= INPUT_FACTOR.max) known.input = ratio;
      const cached = count(usage.cached_tokens) ?? 0;
      const missed = cached === 0 && Boolean(call.follows || known.chats.get(place)?.missed);
      known.chats.delete(place);
      known.chats.set(place, { prompt: input, missed, at: now() });
      if (known.chats.size > MAX_CHATS) known.chats.delete(known.chats.keys().next().value);
      context = input + output;
      contextEstimated = false;
      if (call.startsReply) contextStart = input;
    } else {
      settleGuesses();
      if (writing()) {
        settle(guess(), { guess: true });
        const ms = call.last - call.first;
        if (call.pieces >= LIVE_PIECES && ms >= MIN_WRITING_MS) {
          const pace = paced((call.thought + call.text - call.firstTokens) * known.output, ms, written(), call.last - call.at);
          if (pace) { tokens += pace.made; writingMs += pace.ms; }
        }
        context = call.input + written();
        contextEstimated = true;
      }
    }
    call = null;
    tell({ always: true });
  }

  /** A request beside the reply's own ended (a subagent's, a summary): it counts for the price
   *  only, never for the speed or the context. `estimated`: its price is one (createSideCalls). */
  function add(reply) {
    if (!isRecord(reply) && !(reply instanceof Error)) return;
    settle(count(reply.officialNanoUsd), { guess: reply.estimated === true });
    tell({ always: true });
  }

  /** The figures so far, as they are stored with the reply (src/domain.mjs normalizeMetrics). */
  function snapshot() {
    const state = figures();
    return {
      tps: state.tps,
      contextTokens: call && !writing() ? context : state.context,
      contextStart,
      officialNanoUsd: state.official,
      officialStatus: state.official === null ? 'none' : (state.officialPartial ? 'partial' : 'priced'),
      officialEstimated: state.officialEstimated,
    };
  }

  return { start, piece, retry, end, add, snapshot };
}

module.exports = { createLiveMeter, createSideCalls, estimateTokens };
