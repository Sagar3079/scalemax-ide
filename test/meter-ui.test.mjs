import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PACE_MS, baseModelId, chatFigures, chatLedger, contextNote, contextWindowOf, headerWords, modelTitle, noteMeter, officialRates, onFigures,
  paintFigures, paintSoon, priceText, replyUsageText, secondsText, speedText, tokenText,
} from '../src/meter-ui.js';
import { usageSections } from '../src/usage-tab.js';
import { BETA_12 } from './fixtures/state-beta12.mjs';

// No page here: the Usage tab finds nothing to write into (test/chat-header-ui.test.mjs has one).
globalThis.document = { querySelector: () => null };

const ASTRA = { in: 8, cached: 0.4, write: 10, out: 40, long: { above: 272_000, in: 16, cached: 0.8, write: 20, out: 60 } };
const LUNA = { in: 0.2, cached: 0.02, out: 1.2 };
const nano = (rates, input, cached, output, factor = 1) => Math.round(((input - cached) * rates.in + cached * rates.cached + output * rates.out) * 1000 * factor);
const call = (model, rates, input, cached, output) => ({
  model, usage: { inputTokens: input, outputTokens: output, totalTokens: input + output, cachedTokens: cached }, ...(rates ? { officialNanoUsd: nano(rates, input, cached, output) } : {}),
});
/** A stored reply as main leaves it (lib/metrics.cjs createMetrics with the figures of lib/live-meter.cjs). */
function reply(rounds, extra = {}, message = {}) {
  const sum = (key) => rounds.reduce((value, round) => value + (round.usage[key] || 0), 0);
  const official = rounds.reduce((value, round) => value + (round.officialNanoUsd || 0), 0);
  const known = rounds.filter((round) => round.officialNanoUsd !== undefined).length;
  const own = rounds.filter((round) => round.model === rounds[0].model).at(-1);
  return {
    role: 'assistant', text: 'ok', time: 1000, elapsedMs: 38_000, ...message,
    metrics: {
      model: rounds[0].model, usage: { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), totalTokens: sum('totalTokens'), cachedTokens: sum('cachedTokens') }, rounds,
      tps: 48.3, contextTokens: own.usage.inputTokens + own.usage.outputTokens, contextStart: rounds[0].usage.inputTokens,
      ...(known ? { officialNanoUsd: official, officialStatus: known === rounds.length ? 'priced' : 'partial' } : { officialStatus: 'none' }), ...extra,
    },
  };
}
const CATALOG = [
  { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
  { id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', contextWindow: 200_000 },
  { id: 'local-model' },
];
function appWith(messages, { provider = {}, settings = {}, running = null, ...task } = {}) {
  const chat = { id: 't1', messages, ...task };
  return {
    currentTaskId: 't1', tasks: [chat], settings: { autoCompact: true, compactTokens: 400_000, ...settings }, providerCatalog: CATALOG,
    provider: { kind: 'scalemax', model: 'gpt-6.3-astra', officialPrices: { asOf: '2026-12-24', models: { 'gpt-6.3-astra': ASTRA, 'gpt-5.6-luna': LUNA } }, ...provider },
    currentTask: () => chat, currentReply: () => running,
  };
}
const words = (app) => {
  const all = headerWords(chatFigures(app), (id) => modelTitle(app, id));
  return Object.fromEntries(Object.entries(all).map(([key, value]) => [key, value && `${value.figure}${value.words}${value.noun || ''}`]));
};
const sections = (app) => usageSections(chatFigures(app), (id) => modelTitle(app, id));
const rows = (section) => section.rows.map((row) => [row.label, ...row.cells]);
const event = (extra = {}) => ({ phase: 'meter', tps: null, writing: false, context: null, contextEstimated: true, limit: 400_000, window: 1_000_000, official: null, officialEstimated: false, officialPartial: false, ...extra });
const DRAWING = [call('gpt-6.3-astra', ASTRA, 180_000, 140_000, 6000), call('gpt-6.3-astra', ASTRA, 60_000, 50_000, 3000)];

test('numbers in few characters: tokens, dollars, speed, time', () => {
  assert.deepEqual([0, 840, 9400, 9949, 9950, 62_104, 999_499, 999_500, 1_000_000, 1_240_000, 250_000_000].map(tokenText),
    ['0', '840', '9.4k', '9.9k', '10k', '62k', '999k', '1M', '1M', '1.2M', '250M']);
  assert.deepEqual([undefined, null, -1, 1.5, NaN].map(tokenText), ['', '', '', '', '']);
  assert.deepEqual([1, 9_999_999, 10_000_000, 836_000_000, 1_004_999_999, 12_345_678_900_000].map(priceText), ['<$0.01', '<$0.01', '$0.01', '$0.84', '$1.00', '$12,345.68']);
  assert.deepEqual([0, null, undefined, -5, NaN].map(priceText), ['', '', '', '', ''], 'nothing is never "$0.00"');
  assert.deepEqual([48.3, 9.7, 0.4, 1204.6].map(speedText), ['48', '10', '<1', '1,205']);
  assert.deepEqual([0, null, Infinity, -3].map(speedText), ['', '', '', '']);
  assert.deepEqual([40, 1234, 9949, 9950, 38_000, 63_000, 7_500_000].map((ms) => secondsText(ms)), ['0.1 s', '1.2 s', '9.9 s', '10 s', '38 s', '1 min 3 s', '2 h 5 min']);
  assert.deepEqual([[60_000], [59_999], [7_200_000], [60_000, { whole: true }]].map((args) => secondsText(...args)), ['1 min', '1 min', '2 h', '1 min 0 s'], 'a clock that runs keeps its seconds');
  assert.deepEqual([5_900_000, 3_520_000, 99_999, 10_000_000, 1].map((nano_) => priceText(nano_, { fine: true })), ['$0.0059', '$0.0035', '<$0.0001', '$0.0100', '<$0.0001']);
  assert.deepEqual([400, 1900, 61_999].map((ms) => secondsText(ms, { whole: true })), ['0 s', '1 s', '1 min 1 s']);
});

test('a model is the same with "[1m]" at its end: its window, its name, its rates', () => {
  const app = appWith([]);
  assert.equal(baseModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  assert.equal(contextWindowOf(app, 'gpt-6.3-astra[1m]'), 1_000_000);
  assert.equal(modelTitle(app, 'gpt-6.3-astra[1m]'), 'GPT-6.3 Astra');
  assert.equal(officialRates(app, 'gpt-6.3-astra[1m]'), ASTRA);
  // An exact id wins over a relative with another window.
  app.providerCatalog = [{ id: 'x[1m]', contextWindow: 1_000_000 }, { id: 'x', contextWindow: 200_000 }];
  assert.deepEqual([contextWindowOf(app, 'x'), contextWindowOf(app, 'x[1m]')], [200_000, 1_000_000]);
  // Dates stay, and nothing is looked up for an empty id.
  assert.equal(contextWindowOf(app, 'x-20251001'), null);
  for (const id of ['', '[1m]', null, undefined, 'toString']) {
    assert.equal(contextWindowOf(app, id), null);
    assert.equal(officialRates(app, id), null);
  }
  assert.equal(modelTitle(app, 'lab/two'), 'two');
});

test('a chat as it is drawn: three figures, and the table adds up to them', () => {
  const app = appWith([{ role: 'user', text: 'Add a search box' }, reply(DRAWING)]);
  assert.deepEqual(words(app), { speed: '48 tokens/s', context: '63k of 400k context', price: '$0.84 at official price' });
  const [context, price, answer] = sections(app);
  assert.deepEqual([context.head, context.aside, Math.round(context.bar), context.notes[0].text], ['Context', { figure: '63k', words: ' of 400k', hint: '63,000 of 400,000 tokens' }, 16, 'Older messages are summarised at 400k.']);
  assert.deepEqual([price.head, price.aside.words], ['Official API price', 'GPT-6.3 Astra']);
  assert.deepEqual(rows(price), [['New input', '50k', '$0.40'], ['Cached input', '190k', '$0.08'], ['Output', '9k', '$0.36'], ['This chat', '249k', '$0.84']]);
  assert.deepEqual(price.notes, [{ text: "What the model's maker charges for these tokens, not what is taken from your balance." }]);
  assert.deepEqual([answer.head, rows(answer)], ['This reply', [['Speed', '48 tokens/s'], ['Time', '38 s']]], 'the first word is left out: nobody kept it');
});

test('at rest the speed is the last reply\'s own, muted; a failed reply without one shows none', () => {
  const app = appWith([reply(DRAWING), reply(DRAWING, { tps: undefined }, { interrupted: 'failed' })]);
  assert.equal(words(app).speed, null);
  app.tasks[0].messages.pop();
  assert.equal(headerWords(chatFigures(app)).speed.quiet, true);
  // A picture made last has no speed of its own, and "This reply" has nothing to say.
  app.tasks[0].messages.push({ role: 'assistant', text: '1 image', media: [{ id: 'm-1' }], elapsedMs: 9000 });
  assert.equal(words(app).speed, null);
  assert.equal(words(app).context, '63k of 400k context', 'the context is still that of the last answer');
  assert.ok(!sections(app).some((section) => section.key === 'reply'));
});

test('while another model answers, the last reply\'s speed is not shown as its own', () => {
  const running = { kind: 'chat', requestId: 'r-another-model', taskId: 't1', startedAt: Date.now() - 2000 };
  const app = appWith([reply(DRAWING)], { running });
  app.replies = new Map();
  running.meterModel = 'another-model';
  noteMeter(app, running, event());
  assert.equal(words(app).speed, null);
  noteMeter(app, running, event({ tps: 90, writing: true }));
  assert.equal(words(app).speed, '90 tokens/s');
  // The same model under the name with the day of its version, or without "[1m]".
  const { model } = reply(DRAWING).metrics;
  for (const name of [`${model}-2026-12-14`, `${model}[1m]`]) {
    const again = { kind: 'chat', requestId: `r-${name}`, taskId: 't1', startedAt: Date.now() - 2000, meterModel: name };
    const other = appWith([reply(DRAWING)], { running: again });
    other.replies = new Map();
    noteMeter(other, again, event());
    assert.equal(words(other).speed, '48 tokens/s', name);
  }
});

test('while a reply works its figures come on top of the stored ones', () => {
  const running = { kind: 'chat', requestId: 'r1', taskId: 't1', startedAt: Date.now() - 14_000 };
  const app = appWith([reply(DRAWING)], { running });
  app.replies = new Map();
  noteMeter(app, running, event());
  assert.deepEqual(words(app), { speed: '48 tokens/s', context: '63k of 400k context', price: '$0.84 at official price' }, 'nothing jumps before the first figure');
  noteMeter(app, running, event({ tps: 61.7, writing: true, context: 70_400, official: 104_000_000, officialEstimated: true }));
  assert.deepEqual(words(app), { speed: '62 tokens/s', context: '70k of 400k context', price: '$0.94 at official price' });
  assert.equal(headerWords(chatFigures(app)).speed.quiet, false);
  const [, price, answer] = sections(app);
  assert.deepEqual(rows(price).slice(-2), [['Reply in progress', '', '$0.10'], ['This chat', '249k', '$0.94']]);
  assert.deepEqual(rows(answer).map(([label]) => label), ['Speed', 'First word after', 'Time']);
  assert.match(rows(answer)[1][1], /^14(\.\d)? s$/);
  // The model's own limit comes with the event and wins.
  noteMeter(app, running, event({ tps: 61.7, writing: true, context: 70_400, limit: 170_000, window: 200_000 }));
  assert.equal(words(app).context, '70k of 170k context');
});

test('the first reply of a chat: the figures come together with the first piece of the answer', () => {
  const running = { kind: 'chat', requestId: 'first', taskId: 't1', startedAt: Date.now() };
  const app = appWith([{ role: 'user', text: 'Hi' }], { running });
  assert.deepEqual(words(app), { speed: null, context: null, price: null });
  assert.deepEqual(sections(app).map((section) => section.key), ['context', 'reply']);
  noteMeter(app, running, event({ context: 2800 }));
  assert.equal(words(app).context, null, 'the price is on its way: the context does not come alone and get pushed aside');
  noteMeter(app, running, event({ context: 2810, writing: true, official: 22_400_000 }));
  assert.deepEqual(words(app), { speed: null, context: '2.8k of 400k context', price: '$0.02 at official price' });
  assert.deepEqual(rows(sections(app)[1]), [['This chat', '', '$0.02']]);
  // A model without a price does not wait for one.
  app.provider = { ...app.provider, model: 'local-model' };
  const other = { ...running, requestId: 'other', meter: undefined, meterModel: undefined };
  app.currentReply = () => other;
  noteMeter(app, other, event({ context: 2800, window: null }));
  assert.deepEqual(words(app), { speed: null, context: '2.8k of 400k context', price: null });
});

test('a price that is not known is left out, never a zero and never the provider\'s own', () => {
  const own = { costNanoUsd: 5_000_000_000, costStatus: 'priced', pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 } };
  const app = appWith([reply([call('local-model', null, 30_000, 0, 500)], own)], { provider: { kind: 'custom', model: 'local-model' } });
  assert.equal(words(app).price, null);
  const text = JSON.stringify(sections(app));
  assert.ok(!text.includes('$'), text);
  const section = sections(app)[1];
  assert.deepEqual([section.head, rows(section)], ['Tokens', [['New input', '30k'], ['Output', '500'], ['This chat', '31k']]]);
  assert.equal(section.notes[0].text, 'The official price of this model is not known.');
  assert.equal(replyUsageText(app.tasks[0].messages[0].metrics), '30k in · 500 out');
});

test('a part without a price is said, in the amount and in a row', () => {
  const app = appWith([reply(DRAWING), reply([call('local-model', null, 30_000, 0, 500)])]);
  assert.equal(words(app).price, '$0.84+ at official price');
  assert.match(headerWords(chatFigures(app)).price.hint, /A part of it has no known price/);
  const [, price, models] = sections(app);
  assert.deepEqual(rows(price).slice(-2), [['Without a known price', '31k', ''], ['This chat', '280k', '$0.84+']]);
  assert.equal(price.aside.words, '2 models');
  assert.doesNotMatch(price.notes[0].text, /without/, 'the row says it, the line does not say it again');
  assert.deepEqual([models.head, rows(models)], ['By model', [['GPT-6.3 Astra', '249k', '$0.84'], ['local-model', '31k', '']]]);
});

test('a chat of less than a cent: every amount to 1/10,000 of a dollar, so the rows say something', () => {
  const app = appWith([reply([call('gpt-5.6-luna', LUNA, 150_000, 140_000, 900)])], { provider: { model: 'gpt-5.6-luna' } });
  assert.equal(words(app).price, '<$0.01 at official price');
  const [, price] = sections(app);
  assert.deepEqual(rows(price), [['New input', '10k', '$0.0020'], ['Cached input', '140k', '$0.0028'], ['Output', '900', '$0.0011'], ['This chat', '151k', '$0.0059']]);
  // From a cent on the table is in cents, like the header.
  app.tasks[0].messages.push(reply([call('gpt-5.6-luna', LUNA, 50_000, 0, 0)]));
  assert.deepEqual(rows(sections(app)[1]).map((row) => row[2]), ['$0.01', '<$0.01', '<$0.01', '$0.02']);
});

test('the figures in full stand in the hints: tokens, thinking in the output, dollars', () => {
  const round = call('gpt-6.3-astra', ASTRA, 180_123, 140_000, 6000);
  const [context, price] = sections(appWith([reply([{ ...round, usage: { ...round.usage, reasoningTokens: 4100 } }])]));
  assert.equal(context.aside.hint, '186,123 of 400,000 tokens');
  assert.deepEqual(price.rows[0].hints, ['40,123 tokens', '$0.320984']);
  // (Thinking is there once src/domain.mjs keeps it, wire/A.md.)
  assert.match(price.rows[2].hints[0], /^6,000 tokens(, 4,100 of them thinking)?$/);
  assert.deepEqual(price.rows.at(-1).hints, ['186,123 tokens', '$0.616984']);
});

test('a part without a price and without tokens to show is said in words', () => {
  const running = { kind: 'chat', requestId: 'part', taskId: 't1', startedAt: Date.now() };
  const app = appWith([reply(DRAWING)], { running });
  noteMeter(app, running, event({ writing: true, official: 20_000_000, officialPartial: true }));
  assert.equal(rows(sections(app)[1]).at(-1)[2], '$0.86+');
  assert.match(sections(app)[1].notes[0].text, /A part of this chat has no known price\.$/);
});

test('helpers of a reply on another model: their price counts, their context and speed do not', () => {
  const app = appWith([reply([DRAWING[0], call('gpt-5.6-luna', LUNA, 90_000, 0, 2000), DRAWING[1]])]);
  assert.equal(words(app).context, '63k of 400k context');
  const [, price, models] = sections(app);
  assert.deepEqual(rows(models), [['GPT-6.3 Astra', '249k', '$0.84'], ['GPT-5.6 Luna', '92k', '$0.02']]);
  assert.deepEqual(rows(price), [['New input', '140k', '$0.42'], ['Cached input', '190k', '$0.08'], ['Output', '11k', '$0.36'], ['This chat', '341k', '$0.86']]);
});

test('the price is divided only where the rates give it exactly', () => {
  const long = { model: 'gpt-6.3-astra', usage: { inputTokens: 300_000, outputTokens: 1000, cachedTokens: 0 }, officialNanoUsd: nano(ASTRA.long, 300_000, 0, 1000) };
  const ratesOf = () => ASTRA;
  const split = (rounds, extra) => chatLedger({ messages: [reply(rounds, extra)] }, ratesOf).split;
  assert.deepEqual(split([long]), { fresh: 4_800_000_000, cached: 0, output: 60_000_000 }, 'the price for long input');
  // Many calls in one entry, some at each price: nobody can tell any more.
  assert.equal(split([{ ...long, folded: 9, officialNanoUsd: long.officialNanoUsd - 1_000_000 }]), null);
  // A price from another day, no rates at all, a peak hour, tokens written to the cache.
  assert.equal(split([{ ...DRAWING[0], officialNanoUsd: 1_000_000 }]), null);
  assert.equal(chatLedger({ messages: [reply(DRAWING)] }).split, null);
  assert.deepEqual(chatLedger({ messages: [reply([{ ...call('d', LUNA, 1000, 0, 0), officialNanoUsd: nano(LUNA, 1000, 0, 0, 2) }])] }, () => ({ ...LUNA, peak: { factor: 2 } })).split, { fresh: 400_000, cached: 0, output: 0 });
  const written = { model: 'm', usage: { inputTokens: 1000, outputTokens: 0, cachedTokens: 200, cacheWriteTokens: 300 }, officialNanoUsd: (500 * 8 + 300 * 10 + 200 * 0.4) * 1000 };
  assert.ok([null, 7_000_000].includes(split([written])?.fresh ?? null), 'the write rate, once such tokens are kept with a reply');
  // The rows keep their tokens, the sum its price.
  const app = appWith([reply([{ ...DRAWING[0], folded: 40, officialNanoUsd: 7_000_000_000 }])]);
  assert.deepEqual(rows(sections(app)[1]), [['New input', '40k', ''], ['Cached input', '140k', ''], ['Output', '6k', ''], ['This chat', '186k', '$7.00']]);
});

test('a stopped reply: what it cost is kept as an estimate, with its own row', () => {
  const known = DRAWING.reduce((sum, round) => sum + round.officialNanoUsd, 0);
  const app = appWith([reply(DRAWING, { officialNanoUsd: known + 20_000_000, officialEstimated: true, unreportedCalls: 1 }, { interrupted: 'stopped' })]);
  assert.equal(words(app).price, '$0.86 at official price');
  const price = sections(app)[1];
  assert.deepEqual(rows(price).slice(-2), [['Unfinished replies', '', '$0.02'], ['This chat', '249k', '$0.86']]);
  assert.match(price.notes[0].text, /The price of unfinished replies is estimated\.$/);
  assert.equal(replyUsageText(app.tasks[0].messages[0].metrics, { interrupted: 'stopped' }), '240k in (190k cached) · 9k out · $0.86 at official price');
  // Stopped before the first word: nothing was used, nothing is missing.
  const none = appWith([reply(DRAWING), { role: 'assistant', text: '', interrupted: 'stopped', metrics: { unreportedCalls: 1, costStatus: 'incomplete', officialStatus: 'none' } }]);
  assert.equal(words(none).price, '$0.84 at official price');
});

test('answers asked for again and summaries were paid for too', () => {
  const app = appWith([{ role: 'user', text: 'x' }, reply(DRAWING)], {
    versions: [{ at: 1, current: 1, tails: [{ messages: [reply(DRAWING)], versions: [{ at: 1, current: 1, tails: [{ messages: [reply(DRAWING)] }, null] }] }, null] }],
    compaction: { summary: 's', through: 1, time: 10, metrics: { model: 'gpt-6.3-astra', usage: DRAWING[1].usage, officialNanoUsd: DRAWING[1].officialNanoUsd, officialStatus: 'priced' } },
  });
  const ledger = chatFigures(app).ledger;
  assert.equal(ledger.replies, 4);
  assert.equal(ledger.official, 3 * DRAWING.reduce((sum, round) => sum + round.officialNanoUsd, 0) + DRAWING[1].officialNanoUsd);
  assert.ok(ledger.split);
});

test('after a summary the old context is not shown as if it were still there', () => {
  const app = appWith([reply(DRAWING)], { compaction: { summary: 's', through: 1, time: 2000 } });
  assert.equal(words(app).context, 'Context summarised');
  assert.equal(sections(app)[0].aside, null);
  assert.equal(sections(app)[0].bar, null);
  assert.equal(sections(app)[0].notes[0].text, 'Older messages were summarised. Next time at 400k.');
  app.tasks[0].messages.push(reply([call('gpt-6.3-astra', ASTRA, 8000, 0, 100)], {}, { time: 3000 }));
  assert.equal(words(app).context, '8.1k of 400k context');
});

test('where a chat is summarised: the setting, the model\'s size, off, and a size nobody published', () => {
  const note = (options) => { const app = appWith([reply(DRAWING)], options); return [words(app).context, contextNote(chatFigures(app), (id) => modelTitle(app, id))]; };
  assert.deepEqual(note({ settings: { compactTokens: 200_000 } }), ['63k of 200k context', 'Older messages are summarised at 200k.']);
  assert.deepEqual(note({ provider: { model: 'gpt-5.6-luna' } }), ['63k of 170k context', 'Older messages are summarised at 170k. GPT-5.6 Luna holds 200k.']);
  assert.deepEqual(note({ settings: { autoCompact: false } }), ['63k of 1M context', 'Summarising is off. GPT-6.3 Astra holds 1M.']);
  assert.deepEqual(note({ provider: { model: 'local-model' } }), ['63k of 400k context', 'Older messages are summarised at 400k.']);
  assert.deepEqual(note({ provider: { model: 'local-model' }, settings: { autoCompact: false } }), ['63k context', 'Summarising is off.']);
});

test('the price step is one line, and a warning once the chat is past it', () => {
  const lines = (tokens, options) => sections(appWith([reply([call('gpt-6.3-astra', ASTRA, tokens, 0, 0)])], options))[0].notes.slice(1);
  assert.deepEqual(lines(60_000), [{ text: 'GPT-6.3 Astra costs more per token above 272k.', warn: false }]);
  assert.equal(lines(300_000)[0].warn, true);
  assert.deepEqual(lines(60_000, { settings: { compactTokens: 200_000 } }), [], 'it is summarised before');
  assert.deepEqual(lines(60_000, { provider: { model: 'gpt-5.6-luna' } }), []);
});

test('the user\'s own key: no word about a balance', () => {
  const app = appWith([reply(DRAWING)], { provider: { kind: 'custom' } });
  assert.equal(sections(app)[1].notes[0].text, "What the model's maker charges for these tokens.");
  assert.doesNotMatch(headerWords(chatFigures(app)).price.hint, /balance/);
  assert.match(headerWords(chatFigures(appWith([reply(DRAWING)]))).price.hint, /Not what is taken from your balance\./);
});

test('chats of the version before: what they really say, and no price', () => {
  const [cart, printers, picture] = BETA_12().tasks;
  const app = appWith(cart.messages, { versions: cart.versions });
  assert.deepEqual(words(app), { speed: null, context: '1.5k of 400k context', price: null }, 'the last of its 64 calls');
  const [, tokens, answer] = sections(app);
  assert.equal(tokens.head, 'Tokens');
  assert.equal(tokens.rows.at(-1).cells.length, 1);
  assert.equal(tokens.notes[0].text, 'These replies are from an earlier version, which did not keep the official price.');
  assert.deepEqual(rows(answer), [['Time', '4 min']]);
  assert.ok(!JSON.stringify(sections(app)).includes('$'));
  // Its next reply has a price: only that one is in the amount.
  cart.messages.push(reply(DRAWING));
  assert.equal(words(app).price, '$0.84+ at official price');
  // A summarised chat with a stopped reply, a chat of pictures, a chat with nothing.
  const old = appWith(printers.messages, { compaction: printers.compaction });
  assert.equal(words(old).context, '910 of 400k context');
  assert.match(sections(old)[1].notes[0].text, /One unfinished reply did not report all its tokens\.$/);
  assert.deepEqual(sections(appWith(picture.messages)), []);
  assert.deepEqual(sections(appWith([])), []);
  assert.deepEqual(words(appWith([])), { speed: null, context: null, price: null });
});

test('junk in a chat or an event breaks nothing', () => {
  const app = appWith([null, 3, { role: 'assistant' }, { role: 'assistant', metrics: 'x' }, { role: 'assistant', metrics: { rounds: [{}], officialNanoUsd: -1, tps: 'fast' } }], { versions: [null, { tails: 'x' }] });
  assert.deepEqual(words(app), { speed: null, context: null, price: null });
  const running = { requestId: 'j', taskId: 't1', startedAt: NaN };
  for (const bad of [null, {}, { phase: 'delta' }, event({ tps: Infinity, context: -4, official: 1.5, limit: 'x', window: 0 })]) noteMeter(app, running, bad);
  noteMeter(app, null, event());
  assert.deepEqual(running.meter, { tps: null, writing: false, context: null, limit: null, window: null, official: null, officialPartial: false });
  assert.deepEqual(words({ currentTask: () => null, currentReply: () => null }), { speed: null, context: null, price: null }, 'no chat, no provider, no settings');
});

test('one reply in a line, for its details and a saved transcript', () => {
  const { metrics } = reply(DRAWING);
  assert.equal(replyUsageText(metrics), '240k in (190k cached) · 9k out · $0.84 at official price');
  assert.equal(replyUsageText(metrics, { exact: true }), '240k in (190k cached) · 9k out · $0.836 at official price');
  assert.equal(replyUsageText({ ...metrics, officialStatus: 'partial' }), '240k in (190k cached) · 9k out · $0.84+ at official price');
  assert.equal(replyUsageText({ usage: { totalTokens: 1200 }, unreportedCalls: 1 }, { interrupted: 'stopped' }), '1.2k tokens · tokens of the stopped part not known');
  assert.equal(replyUsageText({ unreportedCalls: 1 }, { interrupted: 'failed' }), 'tokens of the unfinished part not known');
  assert.equal(replyUsageText(null), '');
});

test('at most one repaint in 250 ms, the last figures always arrive, and only for the chat on screen', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const running = { kind: 'chat', requestId: 'p', taskId: 't1', startedAt: Date.now() };
  const app = appWith([reply(DRAWING)], { running });
  const drawn = [];
  const stop = onFigures((_app, figures) => { drawn.push([Date.now(), figures.speed.tps]); });
  try {
    paintFigures(app);
    for (let step = 1; step <= 100; step += 1) {
      t.mock.timers.tick(10);
      noteMeter(app, running, event({ tps: step, writing: true }));
    }
    t.mock.timers.tick(1000);
    assert.ok(drawn.length <= 6, `${drawn.length} repaints in a second`);
    for (let index = 1; index < drawn.length; index += 1) assert.ok(drawn[index][0] - drawn[index - 1][0] >= PACE_MS);
    assert.equal(drawn.at(-1)[1], 100);
    const before = drawn.length;
    t.mock.timers.tick(5000);
    assert.equal(drawn.length, before, 'nothing ticks when nothing changes');
    noteMeter(app, { ...running, taskId: 'another' }, event({ tps: 5 }));
    assert.equal(drawn.length, before, 'a chat in the background keeps its figures for later');
    paintSoon(app);
    assert.equal(drawn.length, before + 1);
  } finally { stop(); }
});

test('a clock on show ticks once a second and stops with it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5000 });
  let shown = true;
  let paints = 0;
  const stop = onFigures(() => { paints += 1; return shown ? 1000 : undefined; });
  try {
    paintFigures(appWith([]));
    for (let second = 0; second < 5; second += 1) t.mock.timers.tick(1000);
    assert.equal(paints, 6);
    shown = false;
    t.mock.timers.tick(1000);
    t.mock.timers.tick(10_000);
    assert.equal(paints, 7);
  } finally { stop(); }
});

test('the first word of a reply is timed here, not for one the window came to late', () => {
  const app = appWith([]);
  const time = (requestId, extra = {}) => {
    const running = { kind: 'chat', requestId, taskId: 't1', startedAt: Date.now() - 1200, ...extra };
    app.currentReply = () => running;
    noteMeter(app, running, event());
    noteMeter(app, running, event({ writing: true, tps: 5 }));
    return chatFigures(app).reply.firstWordMs;
  };
  assert.ok(Math.abs(time('w1') - 1200) < 100);
  assert.equal(time('w2', { mainOwned: true }), null);
  // The stored reply keeps it while the window is open (`run` is its request), or for good when it was saved.
  app.currentReply = () => null;
  const { messages } = app.tasks[0];
  messages.push(reply(DRAWING, {}, { run: 'w1' }));
  assert.ok(Math.abs(chatFigures(app).reply.firstWordMs - 1200) < 100);
  messages[0] = reply(DRAWING, {}, { run: 'gone', firstWordMs: 800 });
  assert.equal(chatFigures(app).reply.firstWordMs, 800);
});
