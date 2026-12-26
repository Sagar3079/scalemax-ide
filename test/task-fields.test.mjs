// The one list of what is kept of a chat, a message and a run (src/task-fields.mjs), read against a
// state as beta 12 left it, and against main's half of the list (lib/reply-fields.cjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { effectivePermission, metricCalls, normalizeAutomations, normalizeMetrics, normalizeSettings } from '../src/domain.mjs';
import { MESSAGE_FIELDS, TASK_FIELDS, messageFields, normalizeAddOns, normalizeQueue, readMessage, readTasks, requestAddOns } from '../src/task-fields.mjs';
import { unpackVersions } from '../src/versions.mjs';
import { forkedTask } from '../src/sessions.mjs';
import { mergeRun } from '../src/scheduler.js';
import { BETA_12 } from './fixtures/state-beta12.mjs';

const require = createRequire(import.meta.url);
const { replyFields, questionFields } = require('../lib/reply-fields.cjs');
const { createBackgroundReplies } = require('../lib/background.cjs');
const { requestPermission } = require('../lib/permissions.cjs');
const { runPermission } = require('../lib/automations.cjs');
const { normalizeChatAddOns } = require('../lib/add-ons.cjs');

const load = (saved) => {
  const { tasks, pack } = unpackVersions(saved);
  return pack(readTasks(tasks));
};
// Only the long ledgers change: 64 rounds become 12 with the same sums.
const withoutRounds = (value) => JSON.parse(JSON.stringify(value, (key, item) => (key === 'rounds' && Array.isArray(item) ? undefined : item)));

test('a state saved by beta 12 loads unchanged: chats, summaries, versions, media, worktrees, runs', () => {
  const saved = BETA_12();
  const tasks = load(saved.tasks);
  assert.deepEqual(withoutRounds(tasks), withoutRounds(BETA_12().tasks));
  assert.deepEqual(saved, BETA_12(), 'reading changes nothing in what was read');
  // Usage adds up as before; the longest ledger is folded.
  const sums = (task) => task.messages.filter((message) => message.metrics).map(({ metrics }) => [normalizeMetrics(metrics).usage, normalizeMetrics(metrics).costNanoUsd]);
  saved.tasks.forEach((task, index) => assert.deepEqual(sums(tasks[index]), sums(task)));
  const long = tasks[0].messages[3].metrics;
  assert.equal(long.rounds.length, 12);
  assert.equal(metricCalls(long), 64);
  // Loaded, saved and loaded again: nothing more happens.
  const again = JSON.parse(JSON.stringify(tasks));
  assert.deepEqual(load(again), tasks);
  assert.deepEqual(normalizeAutomations(saved.automations, saved.automations[0].createdAt), saved.automations);
});

test('beta 12 settings: Plan stays Plan for chats and for schedules without a permission of their own', () => {
  const { settings: before, automations } = BETA_12();
  const settings = normalizeSettings(before);
  const { permission, startInPlan, compactTokens, ...rest } = settings;
  assert.deepEqual([permission, startInPlan, compactTokens], ['manual', true, 400_000]);
  assert.equal(effectivePermission(settings), 'plan');
  // (The app writes no project notes by itself any more, so its switch goes.)
  // Nor does the box of every chat make pictures: that belongs to one chat now (task.making).
  const { permission: old, projectNotes: _gone, composerMode, ...kept } = before;
  assert.deepEqual([old, composerMode, rest.composerMode], ['plan', 'image', 'chat']);
  for (const [key, value] of Object.entries(kept)) assert.deepEqual(rest[key], value, key);
  const [without, own] = normalizeAutomations(automations);
  for (const saved of [before, settings]) {
    assert.equal(requestPermission({ own: runPermission(without), settings: () => saved }), 'plan');
    assert.equal(requestPermission({ own: runPermission(own), settings: () => saved }), 'bypass', 'its own, with its own yes');
  }
});

const NEW_METRICS = { model: 'm', costStatus: 'priced', tps: 61.4, contextTokens: 312_000, contextStart: 20_000, officialNanoUsd: 118_000_000, officialStatus: 'partial', officialEstimated: true };
// One good value for every field that is kept, so a new field without a line here fails below.
const MESSAGE = {
  assistant: {
    tools: [{ server: 'Workspace', tool: 'read_file', ok: true }], steps: [{ type: 'note', text: 'Looking' }], interrupted: 'stopped',
    changes: { id: 'r1', files: [{ path: 'a.js', kind: 'created', added: 1, removed: 0, status: 'changed' }] }, thinkingMs: 5, reasoning: 'Because', elapsedMs: 9, firstWordMs: 4,
    metrics: NEW_METRICS, plan: true, planRun: true, limit: { reason: 'context' }, todos: [{ content: 'Test it', status: 'pending' }],
    addOns: [{ id: 'documents' }, { id: 'app:linear', tools: ['linear_list_issues'] }], files: [{ path: 'out.pdf', size: 3 }],
    media: [{ id: 'm-00000000000000aa', kind: 'image', mime: 'image/png' }], mediaRequest: 'Picture', mediaJob: { kind: 'image', model: 'i', modelName: '', mode: 'generate', prompt: 'x', options: {} },
    notice: 'Note', run: 'chat-t-1', main: true,
  },
  user: {
    tools: [{ server: '', tool: 'x', ok: false }], images: [{ id: 'm-00000000000000aa' }], files: [{ id: 'a-0123456789abcdef', name: 'a.txt', bytes: 2, read: 2 }], command: 'team:fix', typed: '/fix 4',
    preamble: 'Today is 24 December 2026.\n  Folder: shop\n\n', media: [{ id: 'm-00000000000000aa', kind: 'image', mime: 'image/png' }], mediaRequest: 'Picture',
    mediaJob: { kind: 'image', model: 'i', modelName: '', mode: 'generate', prompt: 'x', options: {} }, notice: 'Note', run: 'chat-t-1',
  },
};
const TASK = {
  folder: { name: 'shop', path: '/shop' }, pinned: 5, archived: 6, named: true, unread: true, mode: 'coding', plan: true, making: 'image', makingBy: { profileId: 'p-1a2b', model: 'painter' },
  makingFrom: { mode: 'edit', source: { id: 'm-00000000000000aa', kind: 'image', label: 'From this chat', width: 600, height: 400 }, shape: { size: '1536x1024' } }, addOns: { off: ['browser'], on: ['mcp:my-server'] },
  queue: [{ id: 'q1', text: 'Then the tests', images: [{ id: 'm-00000000000000aa' }], typed: '/tests' }, { id: 'q2', text: 'And say hi', time: 4 }],
  automationId: 'auto-1', compaction: { summary: 'Before', through: 1 },
  worktree: { path: '/w/1', branch: 'scalemax/x', base: null, mainRoot: '/shop', mainName: 'shop', createdAt: 1 },
};
const chat = () => structuredClone({
  id: 't1', title: 'Chat', createdAt: 1, updatedAt: 2, ...TASK,
  messages: [{ role: 'user', text: 'Hi', time: 1, ...MESSAGE.user }, { role: 'assistant', text: 'Hello', time: 2, ...MESSAGE.assistant }],
});

test('every field in the list survives being saved and read, for each role', () => {
  for (const role of ['user', 'assistant']) {
    const keys = Object.entries(MESSAGE_FIELDS).filter(([, field]) => !field.role || field.role === role).map(([key]) => key);
    assert.deepEqual(Object.keys(MESSAGE[role]).sort(), keys.sort(), `a value for every ${role} field`);
    assert.deepEqual(messageFields(MESSAGE[role], role), MESSAGE[role]);
  }
  assert.deepEqual(Object.keys(TASK).sort(), Object.keys(TASK_FIELDS).sort());
  assert.deepEqual(readTasks(JSON.parse(JSON.stringify([chat()]))), [chat()]);
  assert.equal(readTasks([chat()])[0].messages[0].preamble, MESSAGE.user.preamble, 'sent again byte for byte');
  // Fields of the other role, and anything not in the list, are not kept.
  assert.deepEqual(messageFields({ ...MESSAGE.assistant, other: 1 }, 'user').metrics, undefined);
  assert.equal('other' in readMessage({ role: 'user', text: 'x', other: 1 }), false);
  assert.equal(messageFields({ planRun: true }, 'assistant').planRun, undefined, 'only under a plan');
});

test('values that make no sense are left out, never repaired into something else', () => {
  const bad = { metrics: { tps: Infinity, contextTokens: -1, contextStart: 1.5, officialNanoUsd: 'much', officialStatus: 'free', officialEstimated: 'yes' }, addOns: [{ id: '' }, { id: 'a b' }, 'documents', null], plan: 'true', preamble: 7 };
  assert.deepEqual(messageFields(bad, 'assistant'), {});
  assert.deepEqual(messageFields({ preamble: 7 }, 'user'), {});
  assert.deepEqual(normalizeMetrics({ ...NEW_METRICS, officialStatus: 'none' }).officialNanoUsd, undefined, 'no official price is never an amount');
  assert.deepEqual(normalizeAddOns([{ id: 'documents', tools: ['a', 'a', 'b c', 4] }, { id: 'documents' }]), [{ id: 'documents', tools: ['a'] }]);
  assert.deepEqual(normalizeQueue([{ id: 'q', text: '  ' }, { id: 'q', text: 'x' }, { id: 'q', text: 'twice' }, { text: 'no id' }, 5]), [{ id: 'q', text: 'x' }]);
  const [task] = readTasks([{ id: 't', title: 'T', messages: [{ role: 'user', text: 'x', time: 1 }, { role: 'system', text: 'y' }, 4], plan: 1, addOns: { off: [], on: [] }, queue: [], compaction: { summary: 's', through: 1 } }], 9);
  assert.deepEqual(task, { id: 't', title: 'T', messages: [{ role: 'user', text: 'x', time: 1 }], createdAt: 9, updatedAt: 9 });
  assert.deepEqual(readTasks([{ id: 4, title: 'x' }, { id: 't' }, null]), []);
  assert.deepEqual(readTasks('x'), []);
});

test('a fork takes the folder, worktree, Plan, add-ons and summary along, not the marks, schedule or waiting messages', () => {
  const fork = forkedTask(chat(), 1, { id: 't2', now: 50 });
  assert.deepEqual(Object.keys(fork).filter((key) => key in TASK).sort(), ['addOns', 'compaction', 'folder', 'mode', 'plan', 'worktree']);
  assert.deepEqual(fork.messages, chat().messages);
  assert.deepEqual([fork.plan, fork.addOns], [true, TASK.addOns]);
  assert.deepEqual(readTasks([fork])[0], fork);
  // Names an earlier version gave say it in the words of this one; the user's own stay.
  const names = [['Bakery list (fork) (fork)'], ['/init'], ['My (fork)', true], ['Bread (copy)'], ['Bread']].map(([title, named], index) => ({ id: `t${index}`, title, messages: [], ...(named ? { named } : {}) }));
  assert.deepEqual(readTasks(names).map((task) => task.title), ['Bakery list (copy)', 'Write project notes', 'My (fork)', 'Bread (copy)', 'Bread']);
  // Before the first message there is nothing the summary could stand for.
  assert.equal(forkedTask(chat(), 0, { id: 't3' }).compaction, undefined);
});

test('the next request names a chat\'s add-ons in the order they were first used', () => {
  const reply = (...addOns) => ({ role: 'assistant', text: 'x', addOns });
  const task = { messages: [
    { role: 'user', text: 'a', addOns: [{ id: 'gmail' }] },
    reply({ id: 'documents' }, { id: 'app:linear', tools: ['linear_b'] }),
    reply({ id: 'browser' }, { id: 'documents' }),
    reply({ id: 'documents' }, { id: 'app:linear', tools: ['linear_b', 'linear_a'] }, { id: 'not an id' }),
  ] };
  const loaded = [{ id: 'documents' }, { id: 'app:linear', tools: ['linear_b', 'linear_a'] }, { id: 'browser' }];
  assert.deepEqual(requestAddOns(task), { off: [], on: [], loaded });
  assert.deepEqual(requestAddOns({ ...task, addOns: { off: ['documents'], on: ['computer'] } }), { off: ['documents'], on: ['computer'], loaded: loaded.slice(1) });
  assert.deepEqual(requestAddOns(null), { off: [], on: [], loaded: [] });
  // Main reads exactly this.
  assert.deepEqual(normalizeChatAddOns(requestAddOns(task)), requestAddOns(task));
});

// What provider:send answers, with every field main has to keep.
const answer = () => {
  const data = { text: 'Hello', preamble: MESSAGE.user.preamble };
  for (const [key, field] of Object.entries(MESSAGE_FIELDS)) if (field.from) data[field.from] = structuredClone(MESSAGE[field.role === 'user' ? 'user' : 'assistant'][key]);
  return data;
};

test('main keeps the same fields of a reply and of a run as the window does', () => {
  const data = answer();
  const listed = (role) => Object.entries(MESSAGE_FIELDS).filter(([, field]) => field.from && (field.role || 'assistant') === role).map(([key]) => key).sort();
  assert.deepEqual(Object.keys(replyFields(data)).sort(), listed('assistant'));
  assert.deepEqual(Object.keys(questionFields(data)).sort(), listed('user'));
  // …with the same values, once the window has checked them.
  const window = Object.fromEntries(listed('assistant').map((key) => [key, MESSAGE.assistant[key]]));
  assert.deepEqual(messageFields(replyFields(data), 'assistant'), window);
  assert.deepEqual(replyFields(null), {});
  assert.deepEqual(replyFields({ toolCalls: [], steps: [], todos: [], addOns: [], plan: false, reasoning: ' ', thinkingMs: -1 }), {});

  // A reply whose window closed (lib/background.cjs), taken in by the next window.
  const replies = createBackgroundReplies({ now: () => 100 });
  const entry = replies.begin('chat-t1-7', { taskId: 't1' });
  const message = replies.message(entry, { result: data, time: 200 });
  const tasks = [{ id: 't1', title: 'Chat', messages: [], createdAt: 1, updatedAt: 1 }];
  const task = mergeRun(tasks, { chat: true, task: { id: 't1', title: 'Chat', updatedAt: 200 }, messages: [message] });
  assert.deepEqual(task.messages, [{ role: 'assistant', text: 'Hello', time: 200, run: 'chat-t1-7', main: true, elapsedMs: 100, ...window }]);
  // Stopped part way: the add-ons it had switched on stay with it.
  replies.progress('chat-t1-7', { phase: 'add-ons', items: [{ id: 'documents' }] });
  const cut = replies.message(entry, { error: Object.assign(new Error('x'), { code: 'CANCELLED' }), time: 300 });
  assert.deepEqual(readMessage(cut).addOns, [{ id: 'documents' }]);
});
