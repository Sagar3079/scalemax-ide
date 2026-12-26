'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveMeter, createSideCalls, estimateTokens } = require('../lib/live-meter.cjs');
const { priceFor, officialNano } = require('../lib/official-prices.cjs');

const EVENT = ['context', 'contextEstimated', 'limit', 'official', 'officialEstimated', 'officialPartial', 'phase', 'tps', 'window', 'writing'];
// $1 in, $0.1 cached, $10 out per million: 1,000 / 100 / 10,000 nano a token.
const RATES = { in: 1, cached: 0.1, out: 10 };

/** A meter on a clock of its own, with everything it told. */
function bench(options = {}) {
  const clock = { at: 1_000_000 };
  const events = [];
  const meter = createLiveMeter({
    now: () => clock.at, price: (usage) => officialNano(usage, RATES, 0), model: 'm', chat: 'c', memory: new Map(),
    emit: (event) => events.push({ at: clock.at, ...event }), ...options,
  });
  // `count` tokens at `tps`, `chars` characters a token, one token a piece, first piece after `wait`.
  const write = (count, { tps = 60, chars = 3.2, wait = 2000, type = 'text' } = {}) => {
    clock.at += wait;
    let sent = 0;
    for (let index = 1; index <= count; index += 1) {
      const until = Math.round(index * chars);
      meter.piece({ type, index: 0, text: 'x'.repeat(until - sent) });
      sent = until;
      if (index < count) clock.at += 1000 / tps;
    }
  };
  return { meter, clock, events, write, last: () => events.at(-1) };
}
const usage = (prompt, completion, more = {}) => ({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, ...more });
const near = (value, wanted, off = 0.5) => assert.ok(Math.abs(value - wanted) <= off, `${value} is not ${wanted}`);

test('the live speed learns the tokenizer, and the average leaves tools and waiting out', () => {
  const { meter, clock, write, events } = bench();
  const live = [];
  for (let call = 0; call < 3; call += 1) {
    meter.start({ context: 10_000, limit: 400_000, window: 1_000_000 });
    write(600);
    live.push(events.filter((event) => event.writing).at(-1).tps);
    meter.end({ usage: usage(10_000, 600), officialNanoUsd: 16_000_000 });
    near(meter.snapshot().tps, 60);
    clock.at += 40_000;
  }
  // 3.2 characters a token against the 4 it starts with: too slow by a fifth, then half of that.
  near(live[0], 48, 0.6);
  near(live[1], 54, 0.6);
  near(live[2], 57, 0.6);
  assert.deepEqual([...live].sort((a, b) => a - b), live);
});

test('text that comes in one burst after a long silence is measured over the whole call', () => {
  // 13 s of thinking nobody sees, then 340 tokens within a second: 883 tokens in all.
  const silent = bench();
  silent.meter.start({ context: 2000 });
  silent.write(340, { tps: 350, wait: 13_000 });
  assert.ok(silent.last().tps < 40, `while it writes: ${silent.last().tps}`);
  silent.meter.end({ usage: usage(2000, 883) });
  near(silent.meter.snapshot().tps, 883 / (13 + 339 / 350), 8);
  // A server that holds the answer back for two seconds.
  const held = bench();
  held.meter.start({ context: 2000 });
  held.write(278, { tps: 560, wait: 1580 });
  held.meter.end({ usage: usage(2000, 278) });
  near(held.meter.snapshot().tps, 278 / (1.58 + 277 / 560), 2);
  // A fast model that writes for longer than it waited keeps its own speed, and so does a slow one after a long wait.
  const fast = bench();
  fast.meter.start({ context: 2000 });
  fast.write(900, { tps: 300, wait: 1500 });
  fast.meter.end({ usage: usage(2000, 900) });
  near(fast.meter.snapshot().tps, 300, 2);
  const slow = bench();
  slow.meter.start({ context: 2000 });
  slow.write(120, { tps: 60, wait: 12_000 });
  slow.meter.end({ usage: usage(2000, 120) });
  near(slow.meter.snapshot().tps, 60, 1);
});

test('short bursts count with their waiting, and a fast model\'s figure rises without a jump', () => {
  // Six tool calls of 120 tokens at 300 a second, each after three seconds: too short to say how fast
  // they were written, so it is what the reply made in its time.
  const tools = bench();
  for (let call = 0; call < 6; call += 1) {
    tools.meter.start({ context: 2000 });
    tools.write(120, { tps: 300, wait: 3000 });
    tools.meter.end({ usage: usage(2000, 120) });
  }
  near(tools.meter.snapshot().tps, 720 / (6 * 3.4), 1);
  // A long answer of the same model: no step of the live figure is more than half as large again.
  const long = bench({ minMs: 0 });
  long.meter.start({ context: 2000 });
  long.write(1500, { tps: 300, chars: 4, wait: 3000 });
  const seen = long.events.map((event) => event.tps).filter((value) => value !== null);
  seen.reduce((before, now) => { assert.ok(now <= before * 1.5 && now >= before * 0.9, `${before} then ${now}`); return now; });
  near(seen.at(-1), 300, 5);
  // And in the next call of the same reply it stays, instead of starting low again.
  long.meter.end({ usage: usage(2000, 1500) });
  const from = long.events.length;
  long.meter.start({ context: 4000 });
  long.write(1500, { tps: 300, chars: 4, wait: 3000 });
  for (const { tps } of long.events.slice(from)) near(tps, 300, 6);
  // Much thinking nobody sees and a short answer is no short call: all of it counts.
  const silent = bench();
  for (let call = 0; call < 3; call += 1) {
    silent.meter.start({ context: 2000 });
    silent.write(120, { tps: 400, wait: 7000 });
    silent.meter.end({ usage: usage(2000, 620) });
  }
  near(silent.meter.snapshot().tps, 620 / 7.3, 8);
  // One token more or less does not change what an answer shows.
  const shown = (count) => { const one = bench(); one.meter.start({ context: 2000 }); one.write(count, { tps: 300, wait: 3000 }); one.meter.end({ usage: usage(2000, count) }); return one.meter.snapshot().tps; };
  for (const count of [250, 290, 300, 450, 600, 900]) near(shown(count + 1), shown(count), 3);
});

test('no speed before 400 ms and three pieces', () => {
  const { meter, clock, last } = bench({ minMs: 0 });
  meter.start({ context: 1000 });
  meter.piece({ type: 'text', text: 'x'.repeat(40) });
  clock.at += 500;
  meter.piece({ type: 'text', text: 'x'.repeat(40) });
  assert.equal(last().tps, null, 'two pieces');
  clock.at += 500;
  meter.piece({ type: 'text', text: 'x'.repeat(40) });
  assert.equal(last().tps, 20, '20 tokens in the second after the first piece');
  const quick = bench({ minMs: 0 });
  quick.meter.start({ context: 1000 });
  for (let index = 0; index < 5; index += 1) { quick.meter.piece({ type: 'text', text: 'x'.repeat(40) }); quick.clock.at += 90; }
  assert.equal(quick.last().tps, null, '360 ms');
});

test('thinking nobody saw does not make the answer look fast', () => {
  const { meter, write, clock } = bench();
  meter.start({ context: 1000 });
  clock.at += 60_000;
  write(300);
  meter.end({ usage: usage(1000, 4300, { reasoning_tokens: 4000 }), officialNanoUsd: 1 });
  near(meter.snapshot().tps, 60);
  // The same without a word about the thinking: the estimate from what was seen stays.
  const silent = bench();
  silent.meter.start({ context: 1000 });
  silent.write(300);
  silent.meter.end({ usage: usage(1000, 4300), officialNanoUsd: 1 });
  near(silent.meter.snapshot().tps, 48, 0.6);
  // Thinking that was shown counts with its time.
  const shown = bench();
  shown.meter.start({ context: 1000 });
  shown.write(300, { type: 'reasoning' });
  shown.write(300, { wait: 1000 / 60 });
  shown.meter.end({ usage: usage(1000, 600, { reasoning_tokens: 300 }), officialNanoUsd: 1 });
  near(shown.meter.snapshot().tps, 60);
});

test('an answer that comes in one piece, or all at once, is measured over its whole call', () => {
  const { meter, clock } = bench();
  meter.start({ context: 1000 });
  clock.at += 9000;
  meter.piece({ type: 'text', text: 'x'.repeat(8000) });
  assert.equal(meter.snapshot().tps, null, 'nothing to say while it is there');
  meter.end({ usage: usage(1000, 2000), officialNanoUsd: 21_000_000 });
  near(meter.snapshot().tps, 2000 / 9);
  meter.start({ context: 1000 });
  for (let index = 0; index < 50; index += 1) { meter.piece({ type: 'text', text: 'x'.repeat(400) }); clock.at += 1; }
  meter.end({ usage: usage(1000, 5000), officialNanoUsd: 51_000_000 });
  near(meter.snapshot().tps, 2000 / 9, 0.5);
});

test('every reply of more than a few words has a speed, also a short one that comes in one go', () => {
  // One sentence of 40 tokens, there within a tenth of a second after two seconds of silence.
  const sentence = bench();
  sentence.meter.start({ context: 2000 });
  sentence.write(40, { tps: 600, wait: 1900 });
  sentence.meter.end({ usage: usage(2000, 40) });
  near(sentence.meter.snapshot().tps, 40 / 1.965, 0.5);
  assert.equal(sentence.last().tps, sentence.meter.snapshot().tps, 'the header says the same');
  // "Blue." says nothing about how fast a model is.
  const word = bench();
  word.meter.start({ context: 2000 });
  word.write(3, { tps: 600, wait: 1900 });
  word.meter.end({ usage: usage(2000, 3) });
  assert.equal(word.meter.snapshot().tps, null);
  // Once a part of the reply could be measured, that is the speed.
  sentence.meter.start({ context: 2100 });
  sentence.write(600);
  sentence.meter.end({ usage: usage(2100, 600) });
  near(sentence.meter.snapshot().tps, 60, 1);
});

test('the arguments and the name of a tool call count as output', () => {
  const { meter, write, last, clock } = bench();
  meter.start({ context: 1000 });
  meter.piece({ type: 'tool', index: 0, name: 'workspace_write' });
  write(600, { type: 'tool-args', wait: 10 });
  assert.ok(last().tps > 40, 'a file being written is not silence');
  assert.ok(last().context > 1400);
  meter.piece({ type: 'retry-something', text: 'ignored' });
  meter.piece(null);
  meter.end({ usage: usage(1000, 604), officialNanoUsd: 1 });
  near(meter.snapshot().tps, 60, 1);
  clock.at += 1;
});

test('one event at most every 250 ms while writing, one at each call\'s end, all with the agreed fields', () => {
  const { meter, clock, events } = bench();
  meter.start({ context: 5000, limit: 400_000, window: 1_000_000 });
  assert.deepEqual(Object.keys(events[0]).filter((key) => key !== 'at').sort(), EVENT);
  assert.deepEqual([events[0].writing, events[0].context, events[0].contextEstimated, events[0].official, events[0].limit, events[0].window], [false, 5000, true, null, 400_000, 1_000_000]);
  for (let index = 0; index < 5000; index += 1) { clock.at += 1; meter.piece({ type: 'text', text: 'abcd' }); }
  assert.ok(events.length >= 20 && events.length <= 21, `${events.length} events in 5 s`);
  for (let index = 1; index < events.length; index += 1) assert.ok(events[index].at - events[index - 1].at >= 250);
  const before = events.length;
  clock.at += 1;
  meter.end({ usage: usage(5000, 5000), officialNanoUsd: 55_000_000 });
  assert.equal(events.length, before + 1, 'the end is told at once');
  assert.deepEqual([events.at(-1).writing, events.at(-1).context, events.at(-1).contextEstimated, events.at(-1).official, events.at(-1).officialEstimated], [false, 10_000, false, 55_000_000, false]);
  clock.at += 1;
  meter.add({ officialNanoUsd: 5 });
  assert.equal(events.at(-1).official, 55_000_005, 'so is the end of a call beside it');
  meter.end({ usage: usage(1, 1) });
  assert.equal(events.length, before + 2, 'an end without a call says nothing');
  // A listener that fails never breaks the reply.
  const broken = createLiveMeter({ emit: () => { throw new Error('gone'); } });
  broken.start({ context: 1 });
  broken.end();
});

test('while it is written the price is input plus output so far, and input counts from the first piece on', () => {
  const { meter, clock, last } = bench({ minMs: 0 });
  meter.start({ context: 10_000 });
  assert.equal(last().official, null);
  meter.piece({ type: 'text', text: 'x'.repeat(400) });
  assert.deepEqual([last().official, last().officialEstimated, last().officialPartial], [10_000 * 1000 + 100 * 10_000, true, false]);
  clock.at += 10;
  meter.end({ usage: usage(9_000, 110), officialNanoUsd: 10_100_000 });
  assert.deepEqual([last().official, last().officialEstimated], [10_100_000, false], 'the reported price takes its place');
  // A request that fails before it answers costs nothing and holds nothing.
  meter.start({ context: 12_000 });
  meter.end();
  assert.deepEqual([last().official, last().officialEstimated, last().context], [10_100_000, false, 9_110]);
});

test('Stop keeps the estimate, marked', () => {
  const { meter, last } = bench({ minMs: 0 });
  meter.start({ context: 10_000 });
  meter.piece({ type: 'text', text: 'x'.repeat(400) });
  const shown = last().official;
  meter.end();
  assert.equal(last().official, shown, 'the figure does not fall when Stop is pressed');
  assert.deepEqual(meter.snapshot(), {
    tps: null, contextTokens: 10_100, contextStart: 10_000, officialNanoUsd: shown, officialStatus: 'priced', officialEstimated: true,
  });
});

test('a call that broke off is paid for and asked again; an empty answer is not counted twice', () => {
  const broken = bench({ minMs: 0 });
  broken.meter.start({ context: 1000 });
  broken.meter.piece({ type: 'text', text: 'x'.repeat(400) });
  broken.meter.retry({ type: 'retry', reason: 'CUT_OFF', reset: true });
  const once = 1000 * 1000 + 100 * 10_000;
  assert.equal(broken.last().official, once);
  assert.equal(broken.last().context, 1000, 'what it wrote is gone from the context');
  broken.write(120);
  broken.meter.end({ usage: usage(1000, 120), officialNanoUsd: 2_200_000 });
  const figures = broken.meter.snapshot();
  assert.deepEqual([figures.officialNanoUsd, figures.officialEstimated, figures.contextTokens], [once + 2_200_000, true, 1120]);
  near(figures.tps, 60, 1);

  // A retry of a request that never began to answer costs nothing.
  const refused = bench();
  refused.meter.start({ context: 1000 });
  refused.meter.retry({ reason: 'RATE_LIMITED' });
  refused.meter.end({ usage: usage(1000, 10), officialNanoUsd: 1_100_000 });
  assert.deepEqual([refused.meter.snapshot().officialNanoUsd, refused.meter.snapshot().officialEstimated], [1_100_000, false]);

  // Empty first: `usage` and the price hold both requests, the context only the one that answered.
  const empty = bench();
  empty.meter.start({ context: 1000 });
  empty.meter.piece({ type: 'reasoning', text: 'x'.repeat(400) });
  empty.meter.retry({ reason: 'EMPTY' });
  empty.meter.piece({ type: 'text', text: 'Answer.' });
  empty.meter.end({ usage: usage(2000, 110), lastUsage: usage(1000, 10), officialNanoUsd: 3_100_000 });
  const both = empty.meter.snapshot();
  assert.deepEqual([both.officialNanoUsd, both.officialEstimated, both.contextTokens, both.contextStart], [3_100_000, false, 1010, 1000]);

  // Empty first, then stopped: nobody reports either.
  const stopped = bench({ minMs: 0 });
  stopped.meter.start({ context: 1000 });
  stopped.meter.piece({ type: 'reasoning', text: 'x'.repeat(400) });
  stopped.meter.retry({ reason: 'EMPTY' });
  assert.deepEqual([stopped.last().official, stopped.last().officialEstimated, stopped.last().writing], [once, true, false], 'the figure does not fall while it is asked again');
  stopped.meter.end();
  assert.deepEqual([stopped.meter.snapshot().officialNanoUsd, stopped.meter.snapshot().officialEstimated], [once, true]);
});

test('the price of an EMPTY_REPLY error is counted', () => {
  const { meter } = bench();
  meter.start({ context: 1000 });
  meter.end(Object.assign(new Error('empty'), { usage: usage(2000, 20), lastUsage: usage(1000, 10), officialNanoUsd: 2_200_000 }));
  assert.deepEqual([meter.snapshot().officialNanoUsd, meter.snapshot().contextTokens], [2_200_000, 1010]);
});

test('the cache is counted on for five minutes, for the same chat and model, unless it was not used when it could be', () => {
  const memory = new Map();
  const clock = { at: 5_000_000 };
  const first = (options, before = () => {}) => {
    const events = [];
    const meter = createLiveMeter({ now: () => clock.at, price: (used) => officialNano(used, RATES, 0), model: 'm', chat: 'c', memory, minMs: 0, emit: (event) => events.push(event), ...options });
    before(meter);
    meter.start({ context: 20_000, ...(options?.start || {}) });
    meter.piece({ type: 'text', text: 'abcd' });
    const cost = events.at(-1).official - 10_000;
    meter.end();
    return cost;
  };
  const fresh = 20_000 * 1000;
  assert.equal(first(), fresh, 'nothing is known yet');
  const report = (cached) => (meter) => { meter.start({ context: 15_000 }); meter.end({ usage: usage(15_000, 0, { cached_tokens: cached }), officialNanoUsd: 0 }); };
  const cached = 15_000 * 100 + 5000 * 1000;
  assert.equal(first({}, report(0)), cached, 'a first request reads nothing, the second one does');
  assert.equal(first({}, report(0)), fresh, 'the second one read nothing either: no cache there');
  assert.equal(first({}, report(9000)), 15_000 * 100 + 5000 * 1000, 'the whole last prompt, not only what was cached then');
  clock.at += 4 * 60_000;
  assert.equal(first(), 15_000 * 100 + 5000 * 1000, 'also for the next reply of the chat');
  assert.equal(first({ chat: 'other' }), fresh);
  assert.equal(first({ chat: '' }), fresh, 'a reply without a chat id borrows nothing');
  assert.equal(first({ model: 'other' }), fresh);
  assert.equal(first({ start: { fresh: true } }), fresh, 'after a summary, or with other tools');
  clock.at += 60_001;
  assert.equal(first(), fresh, 'over five minutes');
});

test('the price does not fall in the first reply that uses a tool', () => {
  const clock = { at: 5_000_000 };
  const events = [];
  const meter = createLiveMeter({ now: () => clock.at, price: (used) => officialNano(used, RATES, 0), model: 'm', chat: 'c', memory: new Map(), minMs: 0, emit: (event) => events.push(event) });
  const answer = (context, used) => {
    meter.start({ context });
    for (let i = 0; i < 40; i += 1) { clock.at += 20; meter.piece({ type: 'text', text: 'abcd' }); }
    meter.end({ usage: used, officialNanoUsd: officialNano(used, RATES, 0) });
  };
  answer(20_000, usage(20_000, 40));
  answer(21_000, usage(21_000, 40, { cached_tokens: 19_968 }));
  answer(22_000, usage(22_000, 40, { cached_tokens: 20_992 }));
  const prices = events.map((event) => event.official).filter((value) => value !== null);
  for (let i = 1; i < prices.length; i += 1) assert.ok(prices[i] >= prices[i - 1], `${prices[i - 1]} then ${prices[i]}`);
  assert.equal(prices.at(-1), 20_000 * 1000 + (1032 + 1008) * 1000 + (19_968 + 20_992) * 100 + 120 * 10_000);
});

test('subagents and summaries change the price, never the speed or the context', () => {
  const { meter, write } = bench();
  meter.start({ context: 1000 });
  write(300);
  meter.end({ usage: usage(1000, 300), officialNanoUsd: 4_000_000 });
  const before = meter.snapshot();
  meter.add({ usage: usage(90_000, 9000), officialNanoUsd: 180_000_000 });
  assert.deepEqual(meter.snapshot(), { ...before, officialNanoUsd: 184_000_000 });
  meter.add({ usage: usage(90_000, 9000), officialNanoUsd: null });
  assert.deepEqual(meter.snapshot(), { ...before, officialNanoUsd: 184_000_000, officialStatus: 'partial' });
  meter.add();
  assert.equal(meter.snapshot().officialNanoUsd, 184_000_000);
});

test('a side call that breaks off is paid for as well: an estimate, marked, once', () => {
  const { meter } = bench();
  const clock = { at: 5_000_000 };
  const heard = [];
  const follow = createSideCalls({
    now: () => clock.at, price: (used) => officialNano(used, RATES, 0), model: 'm', memory: new Map(),
    lost: (cost) => { heard.push(cost); meter.add({ officialNanoUsd: cost, estimated: true }); },
  });
  const chat = [{ role: 'user', content: 'x'.repeat(39_984) }];
  const input = 10_000 * 1000;
  // Nothing was written: it cost nothing.
  follow(chat, []).fail(new Error('gone'));
  assert.deepEqual(heard, []);
  assert.equal(meter.snapshot().officialStatus, 'none');
  // Broken off and asked again, then answered.
  const passed = [];
  const call = follow(chat, [], (delta) => passed.push(delta.type));
  call.onDelta({ type: 'text', text: 'x'.repeat(4000) });
  call.onDelta({ type: 'retry', reason: 'CUT_OFF' });
  call.onDelta({ type: 'tool-args', text: 'x'.repeat(400) });
  call.done({ usage: usage(10_000, 100, { cached_tokens: 9_000 }) });
  call.fail();
  assert.deepEqual(passed, ['text', 'retry', 'tool-args'], 'the listener hears everything');
  assert.deepEqual(heard, [input + 1000 * 10_000]);
  // The next one stops for good: its start was in the cache a moment ago. Said twice, counted once.
  const stopped = follow(chat, []);
  stopped.onDelta({ type: 'reasoning', text: 'x'.repeat(400) });
  stopped.fail();
  stopped.fail(new Error('aborted'));
  assert.deepEqual(heard.slice(1), [10_000 * 100 + 100 * 10_000]);
  const { officialNanoUsd, officialStatus, officialEstimated } = meter.snapshot();
  assert.deepEqual([officialNanoUsd, officialStatus, officialEstimated], [heard[0] + heard[1], 'priced', true]);
  // An empty answer is reported with the next one, or with the error; only when neither says it, it is estimated.
  const empty = (end) => { const one = follow(chat, []); one.onDelta({ type: 'reasoning', text: 'x'.repeat(400) }); one.onDelta({ type: 'retry', reason: 'EMPTY' }); end(one); };
  empty((one) => one.done({ usage: usage(20_000, 200), lastUsage: usage(10_000, 100) }));
  empty((one) => one.fail(Object.assign(new Error('empty'), { code: 'EMPTY_REPLY', usage: usage(20_000, 200) })));
  assert.equal(heard.length, 2);
  empty((one) => one.fail(new Error('gone')));
  assert.equal(heard.length, 3);
});

test('a model without a known price shows none, never zero', () => {
  const { meter, write, events } = bench({ price: () => null });
  meter.start({ context: 1000 });
  write(100);
  meter.end({ usage: usage(1000, 100), officialNanoUsd: null });
  for (const event of events) assert.deepEqual([event.official, event.officialEstimated, event.officialPartial], [null, false, false]);
  assert.deepEqual([meter.snapshot().officialNanoUsd, meter.snapshot().officialStatus], [null, 'none']);
  // With a priced helper beside it the sum is a part of the whole.
  meter.add({ officialNanoUsd: 7 });
  assert.deepEqual([events.at(-1).official, events.at(-1).officialPartial, meter.snapshot().officialStatus], [7, true, 'partial']);
  // A price that throws is a price nobody knows.
  const broken = bench({ price: () => { throw new Error('no'); } });
  broken.meter.start({ context: 10 });
  broken.meter.piece({ type: 'text', text: 'abcd' });
  broken.meter.end();
  assert.equal(broken.meter.snapshot().officialStatus, 'none');
});

test('a provider that never reports usage: estimates, marked, and a speed all the same', () => {
  const { meter, write } = bench();
  meter.start({ context: 1000 });
  write(600, { chars: 4 });
  meter.end({ content: 'text', toolCalls: [] });
  const figures = meter.snapshot();
  near(figures.tps, 60, 0.6);
  assert.deepEqual([figures.contextTokens, figures.officialNanoUsd, figures.officialEstimated], [1600, 1000 * 1000 + 600 * 10_000, true]);
});

test('context: the newest own request, and where the first one began', () => {
  const { meter, clock } = bench();
  assert.deepEqual(meter.snapshot(), { tps: null, contextTokens: null, contextStart: null, officialNanoUsd: null, officialStatus: 'none', officialEstimated: false });
  meter.start({ context: 1000 });
  meter.end({ usage: usage(1100, 50), officialNanoUsd: 1 });
  clock.at += 10;
  meter.start({ context: 9000 });
  assert.equal(meter.snapshot().contextTokens, 1150, 'a request nobody answered yet');
  meter.end({ usage: usage(9900, 100), officialNanoUsd: 1 });
  assert.deepEqual([meter.snapshot().contextTokens, meter.snapshot().contextStart], [10_000, 1100]);
});

test('the size of a request: text, tool calls, pictures and the tool definitions', () => {
  const memory = new Map();
  const size = (chat, tools) => estimateTokens(chat, tools, 'm', memory);
  assert.equal(size([], []), 0);
  assert.equal(size([{ role: 'user', content: 'x'.repeat(4000) }]), 1004);
  const tools = [{ type: 'function', function: { name: 'a', description: 'x'.repeat(4000), parameters: {} } }];
  assert.equal(size([{ role: 'user', content: '' }], tools), Math.round(4 + JSON.stringify(tools).length / 4), 'the tools are sent every time');
  assert.equal(size([{ role: 'user', content: [{ type: 'text', text: 'abcd' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(900_000)}` } }] }]), 1205, 'a picture is not its bytes');
  assert.equal(size([{ role: 'assistant', content: null, reasoning_content: 'x'.repeat(400), tool_calls: [{ function: { name: 'edit', arguments: 'x'.repeat(4000) } }] }]), 4 + 100 + 4 + 1 + 1000);
  for (const text of ['नमस्ते दुनिया, यह एक परीक्षण है', '你好世界，这是一个测试', '🙂🙂🙂']) {
    const tokens = size([{ role: 'user', content: text }]);
    assert.ok(Number.isInteger(tokens) && tokens > 4 + text.length / 4, `${text}: more tokens than as many plain letters`);
  }
});

test('a report corrects the next estimate of that model, and nonsense teaches nothing', () => {
  const memory = new Map();
  const chat = [{ role: 'user', content: 'x'.repeat(40_000) }];
  const size = (model = 'm') => estimateTokens(chat, [], model, memory);
  const report = (prompt) => {
    const meter = createLiveMeter({ model: 'm', memory });
    meter.start({ context: size() });
    meter.end({ usage: usage(prompt, 1) });
  };
  const plain = size();
  assert.equal(plain, 10_004);
  report(15_006);
  assert.equal(size(), 15_006, 'exactly as reported for the same request');
  report(15_006);
  assert.equal(size(), 15_006, 'and it stays there');
  assert.equal(size('other'), plain, 'each model has its own');
  report(500);
  assert.equal(size(), 15_006, 'a server that leaves out what it had cached');
  report(200_000);
  assert.equal(size(), 15_006);
  // These models make about 30% more tokens of the same text: said from the start.
  for (const id of ['claude-opus-5-5[1m]', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-opus-4-7', 'fable-5.2', 'claude-fable-5-2']) assert.equal(size(id), Math.round(plain * 1.3), id);
  for (const id of ['claude-opus-4-6', 'claude-sonnet-4-6[1m]', 'claude-haiku-4-5-20251001', 'gpt-6.2-sol']) assert.equal(size(id), plain, id);
});

test('the figure shown and the one that is corrected may differ: the correction goes by the estimate', () => {
  const memory = new Map();
  const chat = [{ role: 'user', content: 'x'.repeat(40_000) }];
  const size = () => estimateTokens(chat, [], 'm', memory);
  const events = [];
  const meter = createLiveMeter({ model: 'm', memory, emit: (event) => events.push(event) });
  // The loop knows the size from the last report (15,006); the estimate alone would say 10,004.
  meter.start({ context: 15_006, estimate: size() });
  assert.equal(events.at(-1).context, 15_006);
  meter.end({ usage: usage(15_006, 1) });
  assert.equal(size(), 15_006);
  meter.start({ context: 15_006, estimate: null });
  meter.end({ usage: usage(15_006, 1) });
  assert.equal(size(), 15_006, 'without one the figure shown is the estimate');
});

test('where the reply began is what was asked again, when the first request went unanswered', () => {
  const { meter } = bench();
  meter.start({ context: 500_000 });
  meter.end();
  meter.start({ context: 90_000 });
  meter.piece({ type: 'text', text: 'abcd' });
  meter.end();
  assert.equal(meter.snapshot().contextStart, 90_000);
});

test('Hindi is far off at first and right after one call', () => {
  const memory = new Map();
  const text = 'नमस्ते दुनिया यह एक परीक्षण है '.repeat(400);
  const size = () => estimateTokens([{ role: 'user', content: text }], [], 'm', memory);
  const real = Math.round(Buffer.byteLength(text) / 8.86);
  assert.ok(size() > real * 1.5);
  const meter = createLiveMeter({ model: 'm', memory });
  meter.start({ context: size() });
  meter.end({ usage: usage(real, 1) });
  near(size(), real, 1);
});

test('a tiny answer does not teach the speed of the next one', () => {
  const memory = new Map();
  const { meter, clock, write, events } = bench({ memory });
  meter.start({ context: 1000 });
  meter.piece({ type: 'text', text: 'OK' });
  clock.at += 10;
  meter.end({ usage: usage(1000, 9, { reasoning_tokens: 1 }), officialNanoUsd: 1 });
  meter.start({ context: 1000 });
  write(600, { chars: 4 });
  near(events.at(-1).tps, 60, 1);
});

test('what is remembered stays small', () => {
  const memory = new Map();
  for (let index = 0; index < 450; index += 1) estimateTokens([], [], `model-${index}`, memory);
  assert.equal(memory.size, 200);
  for (let index = 0; index < 250; index += 1) {
    const meter = createLiveMeter({ model: 'one', chat: `chat-${index}`, memory });
    meter.start({ context: 10 });
    meter.end({ usage: usage(10, 1) });
  }
  assert.equal(memory.get('one').chats.size, 100);
  assert.ok(memory.get('one').chats.has('chat-249'));
});

test('live and exact price of a real price list agree within three percent once the model is known', () => {
  const entry = { id: 'claude-opus-5-5[1m]' };
  const endpoint = { kind: 'custom', baseUrl: 'https://gateway.example/v1', at: 0 };
  const price = (used) => officialNano(used, priceFor(entry, endpoint), 0);
  const { meter, write, events } = bench({ price, model: entry.id });
  let context = 30_000;
  let live = 0;
  for (let call = 0; call < 6; call += 1) {
    meter.start({ context: Math.round(context) });
    const settled = meter.snapshot().officialNanoUsd ?? 0;
    write(500);
    live = events.at(-1).official - settled;
    const used = usage(Math.round(context), 500, { cached_tokens: call ? Math.round(context) - 500 : 0 });
    const exact = price(used);
    meter.end({ usage: used, officialNanoUsd: exact });
    if (call >= 3) assert.ok(Math.abs(live - exact) / exact < 0.03, `call ${call + 1}: ${live} against ${exact}`);
    context += 500;
  }
});
