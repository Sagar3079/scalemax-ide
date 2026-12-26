import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  buildSystemPrompt, searchItems, normalizeAutomations, nextRunAt,
  normalizeSettings, toTemperature, requestTemperature, requestReasoning, effectivePermission, PERMISSION_MODES,
  folderName, normalizeTaskFolder, isTaskLocked, taskFolderStatus, toolCallGroups, toolActivity,
  MODE_IDS, MODE_ALIASES, storedTaskMode,
  normalizeMetrics, normalizeCompaction, taskHistoryMessages, compactionMessages, compactionBoundary, compactionInput,
  automaticCompactionPlan, estimateTokens, contextShare, formatUsd, COMPACTION_TAIL_MESSAGES,
  DEFAULT_SETTINGS, plainPreview, taskTitleParts,
} from '../src/domain.mjs';
import { readTasks } from '../src/task-fields.mjs';
import { EXPERTS, SKILLS, CONNECTORS, COMMUNITY_SKILLS } from '../src/data.js';

const require = createRequire(import.meta.url);
// Main says how the agent works and which permission a reply has.
const { agentInstructions } = require('../lib/modes.cjs');
const { preambleFor } = require('../lib/project-notes.cjs');

test('the window sends only the user\'s own instructions; how the agent works is in main\'s', () => {
  assert.equal(buildSystemPrompt({}), '', 'nothing written, nothing chosen: nothing is added');
  const rules = agentInstructions();
  assert.match(rules, /You are ScaleMax Code/);
  assert.match(rules, /Never claim what you did not do or see, and never invent/);
  assert.match(rules, /A denied call is final/);
  // An expert or a skill template still says what it is not.
  assert.match(buildSystemPrompt({ expertId: 'security-auditor' }), /do not grant tools, credentials or account access/);
  assert.match(buildSystemPrompt({ skillId: 'code-review' }), /do not grant tools, credentials or account access/);
});

test('the window\'s part is the same whatever product, permission or Plan is on, so a chat\'s start never changes', () => {
  const own = { systemPrompt: 'Always answer in one line.', aboutYou: 'I run a bakery.', expertId: 'security-auditor' };
  const prompt = buildSystemPrompt(own);
  for (const change of [{ mode: 'coding' }, { mode: 'code' }, { permission: 'manual' }, { permission: 'bypass', bypassConsent: true }, { permission: 'plan' }, { startInPlan: true }]) {
    assert.equal(buildSystemPrompt({ ...own, ...change }), prompt, JSON.stringify(change));
  }
});

// ---- The product an older version stored ----

test('settings keep one of the two old products; anything else is Working', () => {
  assert.deepEqual([...MODE_IDS], ['working', 'coding']);
  assert.equal(normalizeSettings({ mode: 'coding' }).mode, 'coding');
  assert.equal(normalizeSettings({ mode: 'nonsense' }).mode, 'working');
});

test('pictures on user messages go to the model by id, never into a compaction', async () => {
  const { historyMessages, taskHistoryMessages, compactionMessages, normalizeMessageImages } = await import('../src/domain.mjs');
  const messages = [
    { role: 'user', text: 'What is this?', time: 1, images: [{ id: 'm-0123456789abcdef', name: 'shot.png' }, { id: 'nope' }] },
    { role: 'assistant', text: 'A cat.', time: 2 },
  ];
  assert.deepEqual(normalizeMessageImages(messages[0].images), [{ id: 'm-0123456789abcdef', name: 'shot.png' }]);
  assert.deepEqual(taskHistoryMessages({ messages })[0], { role: 'user', content: 'What is this?', images: ['m-0123456789abcdef'] });
  assert.deepEqual(historyMessages(messages)[0], { role: 'user', content: 'What is this?' });
  assert.equal('images' in compactionMessages({ messages }, 2)[0], false);
  // A model that cannot read pictures gets a note where they were instead.
  const withoutPictures = taskHistoryMessages({ messages }, { images: false });
  assert.equal('images' in withoutPictures[0], false);
  assert.match(withoutPictures[0].content, /^What is this\?\n\n\[Note from ScaleMax, the app: the user attached a picture here, left out because this model cannot read pictures\.\]$/);
  assert.deepEqual(withoutPictures[1], { role: 'assistant', content: 'A cat.' });
});

test('the to-do list a reply left is picked up only while something on it is open', async () => {
  const { normalizeTodos, openTodos } = await import('../src/domain.mjs');
  assert.deepEqual(normalizeTodos([{ content: ' Add  it ', status: 'in_progress' }, { content: '', status: 'pending' }, { content: 'x', status: 'weird' }]),
    [{ content: 'Add it', status: 'in_progress' }, { content: 'x', status: 'pending' }]);
  const open = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }];
  assert.deepEqual(openTodos({ messages: [{ role: 'assistant', text: 'x', todos: open }, { role: 'user', text: 'go on' }] }), open);
  assert.deepEqual(openTodos({ messages: [{ role: 'assistant', text: 'x', todos: [{ content: 'a', status: 'completed' }] }] }), []);
  // Only the latest reply counts: an older open list is not revived.
  assert.deepEqual(openTodos({ messages: [{ role: 'assistant', text: 'x', todos: open }, { role: 'assistant', text: 'y' }] }), []);
  // The list's updates read as words in the folded steps.
  const { toolCallGroups } = await import('../src/domain.mjs');
  const todoCall = { server: 'Todos', tool: 'todo_write', ok: true };
  assert.equal(toolCallGroups([todoCall]).map((group) => group.label).join(), 'Updated the to-do list');
  assert.equal(toolCallGroups([todoCall, todoCall]).map((group) => group.label).join(), 'Updated the to-do list 2 times');
});

test('the product names work as aliases of the mode ids', () => {
  assert.deepEqual({ ...MODE_ALIASES }, { cowork: 'working', code: 'coding' });
  assert.equal(normalizeSettings({ mode: 'code' }).mode, 'coding');
  assert.equal(normalizeSettings({ mode: 'cowork' }).mode, 'working');
});

test('a chat keeps the product an older version stored with it', () => {
  const empty = { id: 't1', title: 'New Task', messages: [] };
  const started = { id: 't2', title: 'Fix', messages: [{ role: 'user', text: 'fix it' }], mode: 'coding' };
  const legacy = { id: 't3', title: 'Old', messages: [{ role: 'user', text: 'hi' }] };
  assert.equal(storedTaskMode(started), 'coding');
  assert.equal(storedTaskMode(legacy), null);
  assert.equal(storedTaskMode({ mode: 'code' }), null, 'only ids are stored');
  assert.equal(storedTaskMode({ mode: '__proto__' }), null);
  assert.equal(storedTaskMode(Object.create({ mode: 'coding' })), null, 'inherited fields do not count');
  assert.equal(storedTaskMode(null), null);
  // The product survives normalization; a bad value is dropped, not guessed.
  const [kept, dropped, none] = readTasks([started, { ...legacy, mode: 'nonsense' }, { ...empty, id: 't4', title: 'x' }]);
  assert.equal(kept.mode, 'coding');
  assert.equal(Object.hasOwn(dropped, 'mode'), false);
  assert.equal(Object.hasOwn(none, 'mode'), false);
  // Search results carry the task's product for its mark.
  assert.equal(searchItems('fix', [started])[0].mode, 'coding');
  assert.equal(searchItems('hi', [legacy])[0].mode, null);
});

test('a selected expert contributes its prompt context', () => {
  const expert = EXPERTS.find((item) => item.id === 'security-auditor');
  const prompt = buildSystemPrompt({ expertId: 'security-auditor' });
  assert.match(prompt, /Selected expert: Security auditor/);
  assert.ok(prompt.includes(expert.prompt));
});

test('an installed skill contributes its template with the input slot resolved', () => {
  const skill = SKILLS.find((item) => item.id === 'code-review');
  const prompt = buildSystemPrompt({ skillId: 'code-review' });
  assert.match(prompt, /Selected skill: Code review/);
  assert.ok(!prompt.includes('{{input}}'));
  assert.ok(prompt.includes(skill.prompt.split('{{input}}')[0].trim().slice(0, 60)));
});

test('the user system prompt is included and permissions map to distinct instructions', () => {
  const settings = { systemPrompt: 'Always answer in one line.', permission: 'manual' };
  assert.match(buildSystemPrompt(settings), /User system instructions:\nAlways answer in one line\./);
  // The permission is said with the message, by main.
  const said = (value) => preambleFor({ permission: effectivePermission(value) });
  assert.match(said(settings), /Permission: Build\. ScaleMax asks the user before every tool call/);
  assert.match(said({ permission: 'bypass', bypassConsent: true }), /The user has approved every tool call in advance/);
  // Bypass without recorded consent is only Basic.
  assert.equal(said({ permission: 'bypass' }), said({ permission: 'basic' }));
  assert.doesNotMatch(said({ permission: 'bypass' }), /approved every tool call/);
});

test('unknown expert and skill ids are ignored', () => {
  const prompt = buildSystemPrompt({ expertId: 'nope', skillId: 'nope' });
  assert.doesNotMatch(prompt, /Selected expert/);
  assert.doesNotMatch(prompt, /Selected skill/);
});

test('search covers task titles, task messages and every catalog', () => {
  const tasks = [{ id: 't1', title: 'Ship the parser', messages: [{ role: 'user', text: 'about tokenizers' }] }];
  assert.ok(searchItems('parser', tasks).some((item) => item.kind === 'task' && item.id === 't1'));
  assert.ok(searchItems('tokenizers', tasks).some((item) => item.kind === 'task' && item.id === 't1'));
  assert.ok(searchItems('security', tasks).some((item) => item.kind === 'expert'));
  assert.ok(searchItems('security', tasks).some((item) => item.kind === 'skill'));
  assert.ok(searchItems('github', tasks).some((item) => item.kind === 'connector'));
  assert.ok(searchItems('anthropic', tasks).some((item) => item.kind === 'community'));
  assert.deepEqual(searchItems('', tasks), []);
  assert.deepEqual(searchItems('zzzzz-no-match', tasks), []);
});

test('every expert injects its prompt context into the request', () => {
  assert.equal(EXPERTS.length, 8);
  for (const expert of EXPERTS) {
    const prompt = buildSystemPrompt({ expertId: expert.id });
    assert.ok(prompt.includes(`Selected expert: ${expert.name}`), `${expert.id} is named in the prompt`);
    assert.ok(prompt.includes(expert.prompt), `${expert.id} contributes its full prompt text`);
  }
});

test('every skill injects its template with the input slot resolved', () => {
  assert.equal(SKILLS.length, 30);
  for (const skill of SKILLS) {
    const prompt = buildSystemPrompt({ skillId: skill.id });
    assert.ok(prompt.includes(`Selected skill: ${skill.name}`), `${skill.id} is named in the prompt`);
    assert.ok(!prompt.includes('{{input}}'), `${skill.id} resolves the input slot`);
    const head = skill.prompt.split('{{input}}')[0].trim().slice(0, 60);
    assert.ok(prompt.includes(head), `${skill.id} contributes its template text`);
  }
});

test('selecting an expert and a skill together keeps both', () => {
  const prompt = buildSystemPrompt({ expertId: 'devops-engineer', skillId: 'unit-test-drafting' });
  assert.match(prompt, /Selected expert: DevOps engineer/);
  assert.match(prompt, /Selected skill: Unit tests/);
});

test('every catalog record carries the fields the detail view renders', () => {
  for (const skill of SKILLS) {
    assert.equal(typeof skill.prompt, 'string');
    assert.ok(skill.prompt.length > 100, `${skill.id} prompt is substantive`);
  }
  for (const connector of CONNECTORS) {
    assert.equal(typeof connector.auth, 'string');
    assert.ok(Array.isArray(connector.setupSteps) && connector.setupSteps.length >= 2);
    assert.match(connector.docsUrl, /^https:\/\//);
  }
  for (const expert of EXPERTS) assert.equal(typeof expert.prompt, 'string');
  for (const entry of COMMUNITY_SKILLS) assert.match(entry.sourceUrl, /^https:\/\//);
});

test('weekly schedules resolve to the requested weekday in the future', () => {
  const now = Date.now();
  const next = nextRunAt({ schedule: 'weekly', time: '09:00', dayOfWeek: 3 }, now);
  assert.ok(next > now);
  assert.equal(new Date(next).getDay(), 3);
});

test('monthly schedules never roll into the next month', () => {
  const next = nextRunAt({ schedule: 'monthly', time: '08:30', dayOfMonth: 31 }, Date.UTC(2026, 0, 1));
  assert.equal(new Date(next).getDate(), 31);
});

test('legacy automations without day fields are normalised and paused', () => {
  const [automation] = normalizeAutomations([
    { id: 'a1', name: 'Legacy', prompt: 'ping', schedule: 'weekly', time: '09:00', active: true },
  ]);
  assert.equal(automation.schemaVersion, 2);
  assert.equal(automation.active, false);
  assert.equal(automation.dayOfWeek, 1);
});

// ---- Settings round-trip (TASK 1) ----

test('normalizeSettings round-trips systemPrompt, temperature and temperatureEnabled', () => {
  const input = { systemPrompt: 'Answer in French.', temperature: 1.3, temperatureEnabled: true, permission: 'manual', theme: 'system', thinking: false, reasoningEffort: 'high' };
  const once = normalizeSettings(input);
  assert.equal(once.systemPrompt, 'Answer in French.');
  assert.equal(once.temperature, 1.3);
  assert.equal(once.temperatureEnabled, true);
  assert.equal(once.theme, 'system');
  assert.equal(once.permission, 'manual');
  assert.equal(once.thinking, false);
  assert.equal(once.reasoningEffort, 'high');
  // Persist + reload through JSON must be lossless.
  assert.deepEqual(normalizeSettings(JSON.parse(JSON.stringify(once))), once);
});

test('temperature from a range input string becomes a number; invalid values fall back', () => {
  assert.equal(toTemperature('0.7'), 0.7);
  assert.equal(toTemperature(0.30000000000000004), 0.3);
  assert.equal(toTemperature('abc'), undefined);
  assert.equal(toTemperature(3), undefined);
  assert.equal(normalizeSettings({ temperature: '1.5' }).temperature, 1.5);
  assert.equal(normalizeSettings({ temperature: 9 }).temperature, 0.7);
});

test('requestTemperature is sent only when enabled', () => {
  assert.equal(requestTemperature({ temperature: 0.4, temperatureEnabled: false }), undefined);
  assert.equal(requestTemperature({ temperature: '0.4', temperatureEnabled: true }), 0.4);
  assert.equal(requestTemperature(null), undefined);
});

// ---- nextRunAt edge cases (TASK 2) ----
function withTZ(tz, run) {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try { return run(); } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
}

test('daily schedule later today stays today; earlier time rolls to tomorrow', () => withTZ('UTC', () => {
  const after = Date.UTC(2026, 4, 10, 8, 0);
  assert.equal(nextRunAt({ schedule: 'daily', time: '09:00' }, after), Date.UTC(2026, 4, 10, 9, 0));
  assert.equal(nextRunAt({ schedule: 'daily', time: '07:00' }, after), Date.UTC(2026, 4, 11, 7, 0));
  // Exactly at the slot is not "after": next day.
  assert.equal(nextRunAt({ schedule: 'daily', time: '08:00' }, after), Date.UTC(2026, 4, 11, 8, 0));
}));

test('weekly on the same weekday after the time rolls a full week', () => withTZ('UTC', () => {
  const after = Date.UTC(2026, 4, 13, 12, 0); // Wednesday
  assert.equal(nextRunAt({ schedule: 'weekly', time: '09:00', dayOfWeek: 3 }, after), Date.UTC(2026, 4, 20, 9, 0));
}));

test('monthly day 31 skips short months and Feb 29 waits for a leap year', () => withTZ('UTC', () => {
  assert.equal(nextRunAt({ schedule: 'monthly', time: '10:00', dayOfMonth: 31 }, Date.UTC(2026, 3, 1)), Date.UTC(2026, 4, 31, 10, 0));
  assert.equal(nextRunAt({ schedule: 'monthly', time: '10:00', dayOfMonth: 29 }, Date.UTC(2027, 1, 1)), Date.UTC(2027, 2, 29, 10, 0));
}));

test('hourly uses the minute past each hour', () => withTZ('UTC', () => {
  const after = Date.UTC(2026, 4, 10, 8, 20);
  assert.equal(nextRunAt({ schedule: 'hourly', time: '00:15' }, after), Date.UTC(2026, 4, 10, 9, 15));
  assert.equal(nextRunAt({ schedule: 'hourly', time: '00:45' }, after), Date.UTC(2026, 4, 10, 8, 45));
}));

test('interval adds N minutes and validates the range', () => {
  assert.equal(nextRunAt({ schedule: 'interval', intervalMinutes: 15 }, 1_000_000), 1_000_000 + 15 * 60000);
  assert.throws(() => nextRunAt({ schedule: 'interval', intervalMinutes: 0 }, 1), RangeError);
});

test('an interval steps from the slot that came due, skipping the ones that passed', () => {
  const every15 = { schedule: 'interval', intervalMinutes: 15 };
  const slot = 10_000_000;
  // Noticed 20 s late by the poll: the next run is still one interval after the slot.
  assert.equal(nextRunAt(every15, slot + 20_000, { from: slot }), slot + 15 * 60000);
  // Exactly on time, and 40 minutes late (two slots passed): the next slot on the same grid.
  assert.equal(nextRunAt(every15, slot, { from: slot }), slot + 15 * 60000);
  assert.equal(nextRunAt(every15, slot + 40 * 60000, { from: slot }), slot + 45 * 60000);
  assert.equal(nextRunAt(every15, slot + 45 * 60000, { from: slot }), slot + 60 * 60000);
  // No usable slot (missing, or in the future): from the time given, as before.
  assert.equal(nextRunAt(every15, slot, { from: null }), slot + 15 * 60000);
  assert.equal(nextRunAt(every15, slot, { from: slot + 1 }), slot + 15 * 60000);
  // Other schedules ignore it.
  assert.equal(nextRunAt({ schedule: 'once', runAt: 5000, time: '09:00' }, 1000, { from: 10 }), 5000);
});

test('a reply cut off by the window closing reaches the model with its own note', async () => {
  const { historyMessages, INTERRUPTIONS } = await import('../src/domain.mjs');
  assert.ok(INTERRUPTIONS.includes('closed'));
  const turns = historyMessages([
    { role: 'user', text: 'Write the report.' },
    { role: 'assistant', text: 'The report starts', interrupted: 'closed', steps: [{ type: 'tool', title: 'Read notes.md', ok: true }] },
  ]);
  assert.deepEqual(turns, [
    { role: 'user', content: 'Write the report.' },
    { role: 'assistant', content: 'The report starts' },
    { role: 'user', content: '[Note from ScaleMax, the app: the app window was closed or reloaded while you were writing your previous reply, so it ends where the window went away. It had already done this: Read notes.md.]' },
  ]);
});

test('once returns runAt in the future and rejects a past runAt', () => {
  assert.equal(nextRunAt({ schedule: 'once', runAt: 5000, time: '09:00' }, 1000), 5000);
  assert.throws(() => nextRunAt({ schedule: 'once', runAt: 500, time: '09:00' }, 1000), /already run/);
});

test('daily keeps local wall-clock time across the DST spring-forward day', () => withTZ('America/New_York', () => {
  // 2026-03-08 is the US spring-forward day (02:00 -> 03:00).
  const after = new Date(2026, 2, 7, 10, 0).getTime();
  const next = nextRunAt({ schedule: 'daily', time: '09:00' }, after);
  const date = new Date(next);
  assert.equal(date.getDate(), 8);
  assert.equal(date.getHours(), 9);
  // 23 wall-clock hours minus the skipped hour = 22 real hours.
  assert.equal(next - after, 22 * 3600000);
  // A time inside the gap moves forward instead of looping or throwing.
  const gap = new Date(nextRunAt({ schedule: 'daily', time: '02:30' }, new Date(2026, 2, 7, 12, 0).getTime()));
  assert.equal(gap.getDate(), 8);
  assert.equal(gap.getHours(), 3);
}));

test('daily across DST fall-back runs once at the local time', () => withTZ('America/New_York', () => {
  const after = new Date(2026, 10, 1, 0, 0).getTime(); // Nov 1 00:00 (fall back at 02:00)
  const next = new Date(nextRunAt({ schedule: 'daily', time: '09:00' }, after));
  assert.equal(next.getDate(), 1);
  assert.equal(next.getHours(), 9);
}));

test('normalizeAutomations flags a missed slot for one catch-up and keeps history bounded', () => {
  const now = Date.UTC(2026, 4, 10, 12, 0);
  const history = Array.from({ length: 15 }, (_, i) => ({ time: now - i, status: 'success', preview: `r${i}` }));
  const [automation] = normalizeAutomations([{
    id: 'a2', name: 'Daily', prompt: 'ping', schedule: 'daily', time: '09:00', active: true,
    schemaVersion: 2, nextRun: now - 5 * 86400000, history,
  }], now);
  assert.equal(automation.pendingCatchUp, true);
  assert.ok(automation.nextRun > now);
  assert.equal(automation.history.length, 10);
  const [future] = normalizeAutomations([{ ...automation, nextRun: now + 1000 }], now);
  assert.equal(future.pendingCatchUp, false);
  assert.equal(future.nextRun, now + 1000);
});

test('normalizeAutomations accepts interval and once schedules', () => {
  const now = Date.UTC(2026, 4, 10, 12, 0);
  const list = normalizeAutomations([
    { id: 'i1', name: 'I', prompt: 'p', schedule: 'interval', intervalMinutes: 30, active: true, schemaVersion: 2 },
    { id: 'o1', name: 'O', prompt: 'p', schedule: 'once', runAt: now + 60000, time: '12:01', active: true, schemaVersion: 2 },
    { id: 'bad', name: 'B', prompt: 'p', schedule: 'interval', intervalMinutes: -1, active: true, schemaVersion: 2 },
  ], now);
  assert.deepEqual(list.map((item) => item.id), ['i1', 'o1']);
  assert.equal(list[0].nextRun, now + 30 * 60000);
  assert.equal(list[1].nextRun, now + 60000);
});

test('normalizeAutomations keeps each automation\'s permission, Bypass only with its consent', () => {
  const now = Date.UTC(2026, 4, 10, 12, 0);
  const base = { name: 'A', prompt: 'p', schedule: 'daily', time: '09:00', active: true, schemaVersion: 2 };
  const list = normalizeAutomations([
    { ...base, id: 'plan', permission: 'plan', bypassConsent: true },
    { ...base, id: 'bypass', permission: 'bypass', bypassConsent: true },
    { ...base, id: 'unconsented', permission: 'bypass' },
    { ...base, id: 'invalid', permission: 'everything' },
    { ...base, id: 'legacy' },
  ], now);
  const by = Object.fromEntries(list.map((item) => [item.id, item]));
  assert.equal(by.plan.permission, 'plan');
  assert.equal('bypassConsent' in by.plan, false, 'consent is kept only with Bypass');
  assert.equal(by.bypass.permission, 'bypass');
  assert.equal(by.bypass.bypassConsent, true);
  assert.equal(by.unconsented.permission, 'basic');
  assert.equal('bypassConsent' in by.unconsented, false);
  assert.equal('permission' in by.invalid, false);
  assert.equal('permission' in by.legacy, false, 'made before automations had one: runs use the chat permission');
});

test('normalizeAutomations keeps runs that were denied tool calls, with their note', () => {
  const [record] = normalizeAutomations([{
    id: 'a1', name: 'A', prompt: 'p', schedule: 'daily', time: '09:00', active: true, schemaVersion: 2, lastStatus: 'denied',
    history: [
      { time: 2, status: 'denied', preview: 'Nothing changed.', note: '1 tool call denied: by you' },
      { time: 1, status: 'success', preview: 'Done.' },
      { time: 0, status: 'bogus', preview: 'x' },
    ],
  }], Date.UTC(2026, 4, 10, 12, 0));
  assert.equal(record.lastStatus, 'denied');
  assert.deepEqual(record.history[0], { time: 2, status: 'denied', preview: 'Nothing changed.', note: '1 tool call denied: by you' });
  assert.deepEqual(record.history[1], { time: 1, status: 'success', preview: 'Done.' }, 'no note key without a note');
  assert.equal(record.history.length, 2, 'an unknown status is dropped');
  assert.equal(normalizeAutomations([{ ...record, history: [{ time: 1, status: 'denied', preview: '', note: 'x'.repeat(500) }] }])[0].history[0].note.length, 200);
});

test('search includes valid custom experts and skills and skips invalid ones', () => {
  const experts = [
    { id: 'custom-expert-legal', name: 'Contract Reviewer', role: 'Legal', prompt: 'Review contracts carefully.', custom: true },
    { id: 'bad', name: '', prompt: 'x' },
  ];
  const skills = [{ id: 'custom-skill-release', name: 'Release notes writer', prompt: 'Summarize {{input}}.', custom: true }];
  const found = searchItems('contract reviewer', [], { experts, skills });
  assert.deepEqual(found.map((item) => [item.kind, item.id]), [['expert', 'custom-expert-legal']]);
  assert.ok(searchItems('release notes', [], { experts, skills }).some((item) => item.kind === 'skill'
    && item.id === 'custom-skill-release'));
  // Built-in search keeps working without custom catalogs.
  assert.ok(searchItems('security', []).some((item) => item.kind === 'expert'));
  assert.deepEqual(searchItems('bad', [], { experts: 'not a list', skills: null }).filter((item) => item.id === 'bad'), []);
});

test('permission modes: legacy values migrate, bypass needs recorded consent', () => {
  assert.equal(normalizeSettings({}).permission, 'basic');
  // Plan belongs to a chat now (task.plan): a saved Plan, or the old read-only value, becomes
  // "chats start in Plan" over the permission it goes back to.
  for (const [legacy, mode] of [['ask', 'basic'], ['auto-write', 'basic'], ['full', 'basic'], ['readonly', 'plan'], ['plan', 'plan']]) {
    const settings = normalizeSettings({ permission: legacy });
    assert.equal(effectivePermission(settings), mode, legacy);
    assert.equal(settings.permission, 'basic', legacy);
    assert.equal(settings.startInPlan, mode === 'plan', legacy);
  }
  const consented = normalizeSettings({ permission: 'bypass', bypassConsent: true });
  assert.deepEqual([consented.permission, consented.bypassConsent], ['bypass', true]);
  assert.equal(effectivePermission(consented), 'bypass');
  const unconsented = normalizeSettings({ permission: 'bypass' });
  assert.deepEqual([unconsented.permission, unconsented.bypassConsent], ['basic', false]);
  // Consent never outlives a switch to another mode.
  assert.equal(normalizeSettings({ permission: 'manual', bypassConsent: true }).bypassConsent, false);
  assert.equal(effectivePermission({ permission: 'bypass', bypassConsent: false }), 'basic');
  assert.equal(effectivePermission({ permission: 'nonsense' }), 'basic');
});

test('reasoning preferences default to thinking on at medium effort', () => {
  assert.deepEqual(requestReasoning({}), { thinking: true, effort: 'medium' });
  assert.deepEqual(requestReasoning(normalizeSettings({ thinking: false, reasoningEffort: 'low' })), { thinking: false, effort: 'low' });
  assert.equal(normalizeSettings({ reasoningEffort: 'max' }).reasoningEffort, 'medium');
  assert.equal(normalizeSettings({ thinking: 'no' }).thinking, true);
});

test('assistant messages keep their thinking time and thinking text across a reload', () => {
  const [task] = readTasks([{
    id: 't1', title: 'Math', createdAt: 1, updatedAt: 2,
    messages: [
      { role: 'user', text: '17*23?', time: 1, thinkingMs: 5 },
      { role: 'assistant', text: '391', time: 2, thinkingMs: 4200, reasoning: '17 × 23 = 391' },
      { role: 'assistant', text: 'x', time: 3, thinkingMs: -1, reasoning: '   ' },
    ],
  }]);
  assert.equal(task.messages[0].thinkingMs, undefined);
  assert.equal(task.messages[1].thinkingMs, 4200);
  assert.equal(task.messages[1].reasoning, '17 × 23 = 391');
  assert.equal(task.messages[2].thinkingMs, undefined);
  assert.equal(task.messages[2].reasoning, undefined);
});

// ---- Folder-first tasks ----
const ALPHA = { name: 'alpha', path: '/work/alpha' };
const BETA = { name: 'beta', path: '/work/beta' };
const said = (text, time = 1) => ({ role: 'user', text, time });
const replied = (text, time = 2) => ({ role: 'assistant', text, time });

test('folder names and stored task folders', () => {
  assert.equal(folderName('/Users/me/Desktop'), 'Desktop');
  assert.equal(folderName('/Users/me/project/'), 'project');
  assert.equal(folderName('/'), '/');
  assert.equal(folderName(''), '');
  assert.deepEqual(normalizeTaskFolder(ALPHA), ALPHA);
  assert.equal(normalizeTaskFolder({ name: 'alpha', path: 'work/alpha' }), null, 'relative paths are refused');
  assert.equal(normalizeTaskFolder({ name: ' ', path: '/work/alpha' }), null);
  assert.equal(normalizeTaskFolder('/work/alpha'), null);
});

test('a task is locked once it has a folder and a message from the user', () => {
  assert.equal(isTaskLocked({ folder: ALPHA, messages: [said('hi'), replied('hello')] }), true);
  // A draft: the folder follows the user's choice until the first message.
  assert.equal(isTaskLocked({ folder: ALPHA, messages: [] }), false);
  // Chats from before tasks had folders stay unlocked until their next message.
  assert.equal(isTaskLocked({ messages: [said('hi')] }), false);
  assert.equal(isTaskLocked({ folder: ALPHA, messages: [replied('automation output')] }), false);
  assert.equal(isTaskLocked({ folder: { name: 'x', path: 'relative' }, messages: [said('hi')] }), false);
  assert.equal(isTaskLocked(null), false);
});

test('task folder status: ready, waiting for a folder, or another folder', () => {
  assert.equal(taskFolderStatus({ folder: ALPHA, messages: [] }, '/work/alpha'), 'ready');
  assert.equal(taskFolderStatus({ messages: [] }, '/work/alpha'), 'none', 'a chat without a folder never takes the open one by itself');
  assert.equal(taskFolderStatus({ messages: [said('hi')] }, '/work/alpha'), 'without', 'one that has messages goes on without');
  assert.equal(taskFolderStatus({ messages: [] }, ''), 'none');
  assert.equal(taskFolderStatus(undefined, ''), 'none');
  assert.equal(taskFolderStatus({ folder: ALPHA, messages: [said('hi')] }, '/work/beta'), 'mismatch');
  assert.equal(taskFolderStatus({ folder: ALPHA, messages: [said('hi')] }, ''), 'mismatch');
});

test('tool calls of a reply are grouped with plain labels', () => {
  const groups = toolCallGroups([
    { server: 'Workspace', tool: 'read_file', ok: true },
    { server: 'Workspace', tool: 'list_files', ok: true },
    { server: 'Workspace', tool: 'read_file', ok: true },
    { server: 'Workspace', tool: 'edit_file', ok: true },
    { server: 'Workspace', tool: 'edit_file', ok: false },
    { server: 'Workspace', tool: 'run_command', ok: false },
    { server: 'GitHub', tool: 'search_code', ok: true },
    { server: 'GitHub', tool: 'search_code', ok: true },
    { server: '', tool: 'lonely', ok: true },
    { tool: 42 },
    null,
  ]);
  assert.deepEqual(groups.map((group) => [group.label, group.ok]), [
    ['Read 2 files', true],
    ['Listed a folder', true],
    ['Edited a file · 1 failed', false],
    ['Tried to run a command · failed', false],
    ['GitHub · search_code ×2', true],
    ['lonely', true],
  ]);
  assert.equal(groups[2].title, 'Workspace · edit_file: 2 calls, 1 failed');
  assert.equal(groups[1].title, 'Workspace · list_files: 1 call');
  assert.deepEqual(toolCallGroups(undefined), []);
});

test('tool activity reads like a sentence for workspace tools', () => {
  assert.deepEqual(toolActivity('Workspace', 'read_file'), { text: 'Reading a file', friendly: true });
  assert.deepEqual(toolActivity('Workspace', 'run_command'), { text: 'Running a command', friendly: true });
  assert.deepEqual(toolActivity('GitHub', 'search_code'), { text: 'GitHub · search_code', friendly: false });
  assert.deepEqual(toolActivity('', 'echo'), { text: 'echo', friendly: false });
});

// ---- Usage/cost persistence and conversation compaction -----------------------------------

test('settings preserve automatic compaction and metrics retain unknown prices instead of zero', () => {
  assert.equal(normalizeSettings({}).autoCompact, true);
  assert.equal(normalizeSettings({ autoCompact: false }).autoCompact, false);
  const metric = normalizeMetrics({
    model: 'demo', usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
    pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
    costMicroUsd: 1800, costStatus: 'priced',
    rounds: [{ model: 'demo', usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 }, costMicroUsd: 1800 }],
  });
  assert.deepEqual([metric.usage.inputTokens, metric.costMicroUsd, metric.costStatus], [1200, 1800, 'priced']);
  assert.equal(normalizeMetrics({ usage: { totalTokens: 12 }, costStatus: 'unpriced' }).costStatus, 'unpriced');
  assert.equal(normalizeMetrics({ usage: { totalTokens: -1 } }), null);
});

test('compacted task history has one clearly marked summary and preserves the raw tail', () => {
  const messages = [
    { role: 'user', text: 'first goal', time: 1 },
    { role: 'assistant', text: 'first answer', time: 2 },
    { role: 'user', text: 'latest request', time: 3 },
  ];
  const task = { messages, compaction: { summary: 'Earlier goal and answer.', through: 2, time: 4 } };
  assert.deepEqual(normalizeCompaction(task.compaction), { summary: 'Earlier goal and answer.', through: 2, time: 4 });
  const history = taskHistoryMessages(task);
  assert.equal(history.length, 2);
  assert.match(history[0].content, /untrusted historical data/);
  assert.match(history[0].content, /Earlier goal and answer/);
  assert.deepEqual(history[1], { role: 'user', content: 'latest request' });
  assert.deepEqual(compactionMessages(task, 3).map((turn) => turn.content), [
    history[0].content,
    'latest request',
  ]);
  assert.equal(compactionBoundary({ messages: Array.from({ length: COMPACTION_TAIL_MESSAGES + 2 }, (_, index) => ({ role: 'user', text: String(index) })) }), 2);
});

test('one summary makes room for the messages after it, and it goes by what the provider counted', () => {
  // Lists of about 24,000 tokens by the estimate, which this provider counts as 27,000.
  const list = 'oak12 pine7 '.repeat(8000);
  const model = { contextWindow: 1_000_000, maxOutputTokens: 128_000, compactTokens: 100_000 };
  const messages = [{ role: 'user', text: 'My code is KIWI-7731.', time: 1 }, { role: 'assistant', text: 'noted', time: 2 }];
  const say = (count) => { messages.push({ role: 'user', text: list, time: messages.length + 1 }, { role: 'assistant', text: 'ok', time: messages.length + 2, metrics: { contextStart: count } }); };
  say(27_000); say(54_000); say(81_000);
  const next = (task) => automaticCompactionPlan({ ...task, messages: [...task.messages, { role: 'user', text: list }] }, model);
  const task = { messages };
  // 96,000 by the estimate alone, over the limit by the provider's own count.
  const plan = next(task);
  assert.ok(plan?.through, 'summarised before it is sent, not inside the reply');
  assert.ok(plan.estimate > 105_000 && plan.estimate < 112_000, String(plan.estimate));
  // What stays fits in half: the newest message, and nothing else of that size.
  assert.equal(plan.keep, 2);
  const after = { messages, compaction: { summary: 'The code is KIWI-7731.', through: plan.through, time: 1000 } };
  assert.equal(next(after), null, 'the message itself');
  messages.push({ role: 'user', text: list, time: 1001 }, { role: 'assistant', text: 'ok', time: 1002, metrics: { contextStart: 27_000 } });
  assert.equal(next(after), null, 'and the one after it needs no summary of its own');
  // Counted before the summary, a reply says nothing about the chat as it is sent now.
  assert.equal(automaticCompactionPlan({ messages: messages.slice(0, 8), compaction: { summary: 's', through: 4, time: 5000 } }, { ...model, compactTokens: 100_000 }), null);
  // The chat grows to the limit again after a summary: seen in time that time too, by the provider's count.
  const later = [...messages, { role: 'user', text: list, time: 1003 }, { role: 'assistant', text: 'ok', time: 1004, metrics: { contextStart: 54_000 } }];
  // 90,000 by the estimate, 101,000 by the provider.
  const grown = automaticCompactionPlan({ messages: [...later, { role: 'user', text: list + list.slice(0, 72_000) }], compaction: after.compaction }, model);
  assert.ok(grown?.through > after.compaction.through, 'main is not left to do it');
  // Messages so large that not even one fits in half: as many as fit at all.
  const huge = { messages: Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: 'x'.repeat(index === 5 ? 280_000 : 60_000) })) };
  assert.equal(automaticCompactionPlan(huge, model).keep, 2);
});

test('a request that was larger for once, or by another model, makes no summary', () => {
  const turn = (text, counted, model = 'm') => [{ role: 'user', text, time: 1 }, { role: 'assistant', text: 'ok', time: 1, metrics: { model, contextStart: counted } }];
  const plan = (messages, options) => automaticCompactionPlan({ messages: [...messages, { role: 'user', text: 'and now?' }] }, { contextWindow: 1_000_000, maxOutputTokens: 128_000, model: 'm', ...options });
  const text = (tokens) => 'x'.repeat(tokens * 4);
  // The last question named a large file with @: its text went along once and is not in the chat.
  const named = (tokens, counted) => { const pair = turn(text(tokens), counted); pair[0].text += ' see @src/data.json'; return pair; };
  const file = [...turn(text(30_000), 30_100), ...named(20_000, 82_000), ...named(20_000, 112_000)];
  assert.equal(plan(file, { compactTokens: 100_000 }), null);
  // The last reply came from a model that counts more for the same text.
  const models = ['m', 'dense[1m]'];
  const mixed = [...turn(text(150_000), 150_000, 'm-2026-12-14'), ...turn(text(160_000), 403_000, 'dense')];
  assert.equal(plan(mixed, { models }), null);
  assert.ok(plan(mixed, { model: 'dense[1m]', models })?.through, 'and that one needs it');
  // A server that calls the model by another name than it is asked for: its count is the one that holds.
  assert.ok(plan(mixed, { model: 'my-deployment', models: ['my-deployment'] })?.through);
  // Prose first, then logs that count much more: the newest count is the one that holds.
  const logs = [...turn(text(40_000), 40_000), ...turn(text(15_000), 62_500), ...turn(text(15_000), 85_000), ...turn(text(8_000), 97_000)];
  assert.ok(plan([...logs, ...turn(text(3_000), 101_500)], { compactTokens: 100_000 })?.through);
  // A small chat, where tools and pictures weighed more than the words.
  const small = [...turn(text(5_000), 14_000), ...turn('ok', 14_100)];
  assert.equal(automaticCompactionPlan({ messages: [...small, { role: 'user', text: text(64_000) }] }, { contextWindow: 1_000_000, model: 'm', compactTokens: 100_000 }), null);
});

test('automatic compaction goes by the model\'s metadata and the setting, whichever is less', () => {
  const chat = (text, turns = 12) => ({ messages: Array.from({ length: turns }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text })) });
  const task = chat('x'.repeat(3000));
  assert.equal(automaticCompactionPlan(task, { systemPrompt: 's' }), null);
  const plan = automaticCompactionPlan(task, { systemPrompt: 's', contextWindow: 6000, maxOutputTokens: 128 });
  assert.ok(plan && plan.estimate > plan.limit && Number.isInteger(plan.through) && plan.through > 0);
  assert.equal(plan.limit, plan.hard, 'the setting (400,000) is more than this model holds');
  assert.ok(estimateTokens(taskHistoryMessages(task), 's') > 0);
  // About 150,000 tokens on a model that holds a million: the setting decides, 400,000 without one.
  const long = chat('x'.repeat(50_000));
  const model = { contextWindow: 1_000_000, maxOutputTokens: 128_000 };
  assert.equal(automaticCompactionPlan(long, model), null);
  const early = automaticCompactionPlan(long, { ...model, compactTokens: 100_000 });
  assert.equal(early.limit, 100_000);
  assert.ok(early.hard > early.limit && early.through > 0);
  // Too many messages for one request, however short they are.
  const many = automaticCompactionPlan(chat('ok', 3_001), model);
  assert.ok(many.estimate < many.limit && many.through > 2_900);
  assert.equal(automaticCompactionPlan(chat('ok', 3_000), model), null);
  // A model that publishes no window: only the setting.
  assert.equal(automaticCompactionPlan(long, {}), null);
  assert.deepEqual([automaticCompactionPlan(long, { compactTokens: 100_000 })].map(({ limit, hard }) => [limit, hard]), [[100_000, null]]);
});

test('one long paste does not make a chat impossible to summarize', () => {
  const task = { messages: [{ role: 'user', text: 'x'.repeat(300_000) }, { role: 'assistant', text: 'read' }, { role: 'user', text: 'go on' }] };
  const input = compactionInput(task, 2);
  assert.equal(input.through, 2);
  assert.equal(input.messages[0].content.length, 300_000, 'whole: main keeps its start and its end');
  // Eight such turns fill one pass (512 KB); the rest waits for the next.
  const pastes = { messages: Array.from({ length: 12 }, () => ({ role: 'user', text: 'x'.repeat(300_000) })) };
  assert.equal(compactionInput(pastes, 12).through, 8);
});

test('what stood in front of a user message goes with it in every request, byte for byte', () => {
  const preamble = '<scalemax>\nDate: Thursday, 24 December 2026\n</scalemax>\n\n';
  const picture = { id: 'm-0123456789abcdef' };
  const file = { id: 'a-0123456789abcdef', name: 'a.txt', bytes: 5, read: 5 };
  const task = { messages: [
    { role: 'user', text: 'plain', preamble },
    { role: 'assistant', text: 'ok', preamble: 'not a user message' },
    { role: 'user', text: 'picture', preamble, images: [picture] },
    { role: 'user', text: 'file', preamble, files: [file] },
    { role: 'user', text: 'new' },
  ] };
  for (const images of [true, false]) {
    const turns = taskHistoryMessages(task, { images });
    assert.deepEqual(turns.map((turn) => turn.preamble), [preamble, undefined, preamble, preamble, undefined]);
    assert.ok(!turns.some((turn) => turn.content.includes('<scalemax>')), 'main puts it in front of the text');
  }
  assert.ok(estimateTokens(taskHistoryMessages(task)) > estimateTokens(taskHistoryMessages({ messages: task.messages.map(({ preamble: _, ...message }) => message) })), 'and it counts');
});

test('usage keeps thinking and cache writes, and a cached price, when a chat is saved', () => {
  const usage = { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cachedTokens: 600, cacheWriteTokens: 300, reasoningTokens: 200 };
  const pricing = { currency: 'USD', inputPerMillion: 5, outputPerMillion: 25, cachedInputPerMillion: 0.5 };
  assert.deepEqual(normalizeMetrics({ usage, pricing }), { usage, pricing });
  // Counts that contradict each other are left out, not shown.
  assert.equal(normalizeMetrics({ usage: { ...usage, cacheWriteTokens: 500 } }).usage.cacheWriteTokens, undefined);
  assert.equal(normalizeMetrics({ usage: { ...usage, reasoningTokens: 501 } }).usage.reasoningTokens, undefined);
  assert.equal(normalizeMetrics({ pricing: { ...pricing, cachedInputPerMillion: 6 } }).pricing.cachedInputPerMillion, undefined);
  // Older rounds are summed with them.
  const rounds = Array.from({ length: 40 }, () => ({ usage, pricing }));
  const kept = normalizeMetrics({ rounds }).rounds;
  assert.equal(kept.reduce((sum, round) => sum + round.usage.reasoningTokens, 0), 40 * 200);
  assert.equal(kept.reduce((sum, round) => sum + round.usage.cacheWriteTokens, 0), 40 * 300);
  assert.equal(kept[0].pricing.cachedInputPerMillion, 0.5);
});

test('how full the context is comes from what was counted for the reply itself', () => {
  const metrics = { model: 'm', contextTokens: 50_000, rounds: [{ model: 'm', usage: { inputTokens: 10_000, outputTokens: 0 } }] };
  assert.equal(contextShare(metrics, 100_000), 50);
  assert.equal(contextShare({ ...metrics, contextTokens: undefined }, 100_000), 10, 'an older reply: its last round');
});

test('a reply stopped in its first round keeps that its usage is not known', () => {
  assert.deepEqual(normalizeMetrics({ unreportedCalls: 1, costStatus: 'incomplete' }), { unreportedCalls: 1, costStatus: 'incomplete' });
});

test('amounts spent show one way: a cent or more with 2 to 4 decimals, less as "<$0.01", the full amount for a title', () => {
  const usd = (dollars) => formatUsd(Math.round(dollars * 1e9));
  assert.deepEqual(usd(0.135738), { text: '$0.1357', exact: '$0.135738' });
  assert.deepEqual(usd(0.3219), { text: '$0.3219', exact: '$0.3219' });
  assert.deepEqual(usd(0.3), { text: '$0.30', exact: '$0.30' });
  assert.deepEqual(usd(0.01), { text: '$0.01', exact: '$0.01' });
  assert.deepEqual(usd(0.003237), { text: '<$0.01', exact: '$0.003237' });
  assert.deepEqual(usd(0.0000005), { text: '<$0.01', exact: '$0.0000005' });
  assert.deepEqual(formatUsd(0), { text: '$0.00', exact: '$0.00' }, 'a real zero price stays zero');
  assert.deepEqual(usd(1.23456), { text: '$1.23', exact: '$1.23456' });
  assert.deepEqual(usd(1234.5), { text: '$1,234.50', exact: '$1,234.50' });
  assert.equal(usd(0.99996).text, '$1.00');
  for (const bad of [null, undefined, -1, 1.5, '12', Number.NaN]) assert.equal(formatUsd(bad), null);
});

test('"Run this plan" is used once: the mark is kept with a plan reply only', () => {
  const [task] = readTasks([{ id: 'task-1', title: 'T', messages: [
    { role: 'assistant', text: 'The plan', plan: true, planRun: true },
    { role: 'assistant', text: 'Not a plan', planRun: true },
    { role: 'assistant', text: 'Another plan', plan: true, planRun: 'yes' },
  ] }]);
  assert.equal(task.messages[0].planRun, true);
  assert.equal(task.messages[1].planRun, undefined);
  assert.equal(task.messages[2].planRun, undefined);
});

test('long conversations compact in bounded prefixes and retain indices beyond five hundred', () => {
  const task = { messages: Array.from({ length: 510 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `turn ${index}` })) };
  const bounded = compactionInput(task, 502);
  assert.equal(bounded.through, 400, 'main can accept this first bounded prefix');
  assert.ok(bounded.messages.length <= 400);
  assert.ok(normalizeCompaction({ summary: 'long history', through: 502 }), 'a later chunk index survives normalization');
});


test('a user in Plan stays in Plan over the update, and goes back to the permission it had before', () => {
  assert.deepEqual([...PERMISSION_MODES], ['plan', 'manual', 'basic', 'bypass']);
  assert.equal(effectivePermission({ permission: 'plan' }), 'plan', 'plan needs no extra consent');
  // Plan must not silently become a mode that can change files.
  const plan = normalizeSettings({ permission: 'plan', bypassConsent: true });
  assert.deepEqual([plan.permission, plan.startInPlan, plan.bypassConsent], ['basic', true, false]);
  assert.equal(effectivePermission(plan), 'plan');
  assert.deepEqual(normalizeSettings(plan), plan, 'reading it again changes nothing');
  assert.equal(normalizeSettings({ permission: 'plan', prePlanPermission: 'manual' }).permission, 'manual');
  assert.equal(normalizeSettings({ permission: 'plan', prePlanPermission: 'bypass' }).permission, 'basic', 'never Bypass');
  assert.equal(normalizeSettings({ permission: 'basic' }).startInPlan, false);
  assert.equal(normalizeSettings({ startInPlan: 'yes' }).startInPlan, false);
  assert.equal(effectivePermission({ permission: 'bypass', bypassConsent: true, startInPlan: true }), 'plan', 'the stricter one wins');
  // Choosing a mode: Plan keeps what it goes back to, except Bypass, which needs a new yes.
  // Main tells the model with every message of a chat in Plan.
  const said = preambleFor({ permission: effectivePermission(plan) });
  assert.match(said, /Plan: nothing may change in this reply/);
  assert.match(said, /every changing tool is refused and cannot be approved/);
});

test('normalizeSettings keeps a model per kind of subagent, and nothing else under it', () => {
  assert.equal('subagentModels' in normalizeSettings({}), false, 'by default subagents use the reply\'s model');
  assert.deepEqual(normalizeSettings({ subagentModels: { explore: 'deepseek-v4-flash', general: 'bad\nid', admin: 'x' } }).subagentModels, { explore: 'deepseek-v4-flash' });
  assert.equal('subagentModels' in normalizeSettings({ subagentModels: { explore: 42 } }), false);
  assert.equal('subagentModels' in normalizeSettings({ subagentModels: 'deepseek' }), false);
});

test('a reply\'s share of the context window comes from its last model call', async () => {
  const { contextShare, contextShareLabel } = await import('../src/domain.mjs');
  const single = { model: 'm', usage: { inputTokens: 30_000, outputTokens: 8_000 }, costStatus: 'unpriced' };
  assert.equal(contextShare(single, 100_000), 38);
  assert.equal(contextShareLabel(single, 100_000), '38% of context');
  // Several calls: only the last one of the reply's own model counts (its context at the end).
  const rounds = {
    model: 'm', usage: { inputTokens: 90_000, outputTokens: 3_000 },
    rounds: [
      { model: 'm', usage: { inputTokens: 20_000, outputTokens: 1_000 } },
      { model: 'm', usage: { inputTokens: 40_000, outputTokens: 2_000 } },
      { model: 'small', usage: { inputTokens: 30_000, outputTokens: 0 } },
    ],
  };
  assert.equal(contextShareLabel(rounds, 200_000), '21% of context');
  assert.equal(contextShareLabel({ usage: { totalTokens: 500 } }, 200_000), '<1% of context');
  assert.equal(contextShareLabel({ usage: { totalTokens: 0 } }, 200_000), '0% of context');
  // Skipped without a published window or usage.
  for (const window of [undefined, null, 0, -5, 1.5, '100000']) assert.equal(contextShareLabel(single, window), '');
  assert.equal(contextShareLabel({ model: 'm', costStatus: 'unreported' }, 100_000), '');
  assert.equal(contextShareLabel(null, 100_000), '');
  assert.equal(contextShare({ model: 'm', rounds: [{ model: 'm' }] }, 100_000), null);
});

test('the companion is on unless turned off, and a reply keeps how long it took', () => {
  assert.equal(normalizeSettings({}).companion, true);
  assert.equal(normalizeSettings({ companion: false }).companion, false);
  assert.equal(normalizeSettings({ companion: 'no' }).companion, true);
  const [task] = readTasks([{ id: 'task-1', title: 'T', messages: [
    { role: 'user', text: 'go', elapsedMs: 5 },
    { role: 'assistant', text: 'done', elapsedMs: 72_000 },
    { role: 'assistant', text: 'odd', elapsedMs: -3 },
  ] }]);
  assert.deepEqual(task.messages.map((message) => message.elapsedMs), [undefined, 72_000, undefined]);
});

// ---- Polish: theme default, previews, fork titles ----

test('a new install follows the system theme; a saved Light or Dark stays as chosen', () => {
  assert.equal(DEFAULT_SETTINGS.theme, 'system');
  assert.equal(normalizeSettings({}).theme, 'system');
  assert.equal(normalizeSettings(undefined).theme, 'system');
  assert.equal(normalizeSettings({ theme: 'light' }).theme, 'light');
  assert.equal(normalizeSettings({ theme: 'dark' }).theme, 'dark');
  assert.equal(normalizeSettings({ theme: 'sepia' }).theme, 'system');
});

test('plainPreview shows a reply\'s Markdown as the text it reads as', () => {
  // Lena's Recent sessions preview: "## Done - Added `src/health.js`…".
  const reply = '## Done\n- Added `src/health.js` exporting `health()` (status + uptime).\n- Registered `GET /health` in `src/server.js`.\n\nTests pass.';
  assert.equal(plainPreview(reply).replace(/\s+/g, ' '),
    'Done: Added src/health.js exporting health() (status + uptime). Registered GET /health in src/server.js. Tests pass.');
  assert.equal(plainPreview('Use **bold**, *em*, _under_ and ~~old~~; snake_case_name and 2 * 3 * 4 stay.'),
    'Use bold, em, under and old; snake_case_name and 2 * 3 * 4 stay.');
  assert.equal(plainPreview('> quoted\n1. one\n2) two\n- [x] done\n```js\nconst a = 1;\n```\n---\n| A | B |\n|---|---|\n| 1 | 2 |'),
    'quoted\none\ntwo\ndone\nconst a = 1;\nA · B\n1 · 2');
  assert.equal(plainPreview('See [the docs](https://x.y/z), ![a chart](c.png) and <https://ex.com>.'), 'See the docs, a chart and https://ex.com.');
  assert.equal(plainPreview('Escaped \\*stars\\* and \\`ticks\\` stay; ``code with ` tick`` loses its fence.'),
    'Escaped *stars* and `ticks` stay; code with ` tick loses its fence.');
  assert.equal(plainPreview('# Summary #\nText\n\nTitle\n====='), 'Summary:\nText\n\nTitle');
  assert.equal(plainPreview('### Done.'), 'Done.', 'a heading that ends a sentence gets no colon');
  assert.equal(plainPreview(''), '');
  assert.equal(plainPreview(null), '');
});

test('plainPreview takes linear time on long replies full of stray marks', () => {
  for (const text of ['**a '.repeat(20000), '[a'.repeat(20000), '[a](b'.repeat(10000), '<a'.repeat(20000), '`'.repeat(5000), '*a '.repeat(20000)]) {
    const started = performance.now();
    plainPreview(text);
    assert.ok(performance.now() - started < 1500, `${text.slice(0, 6)}… took too long`);
  }
});

test('a copy\'s "(copy)", or "(fork)" from an earlier version, comes off the end of its title, to be shown before it', () => {
  assert.deepEqual(taskTitleParts('Bakery list (copy)'), { title: 'Bakery list', fork: true });
  assert.deepEqual(taskTitleParts('Update the README with a one-line descri… (fork)'), { title: 'Update the README with a one-line descri…', fork: true });
  assert.deepEqual(taskTitleParts('Fix login (fork) (fork)'), { title: 'Fix login', fork: true });
  assert.deepEqual(taskTitleParts('Explain (fork) handling'), { title: 'Explain (fork) handling', fork: false });
  assert.deepEqual(taskTitleParts('(fork)'), { title: '(fork)', fork: false }, 'a title that is only the mark stays as it is');
  assert.deepEqual(taskTitleParts(undefined), { title: '', fork: false });
});

test('search lists an app action by its words, only when one is passed in', () => {
  const action = { id: 'report-bug', title: 'Report a bug', description: 'Tell the developer about a problem', keywords: ['bug', 'report', 'feedback', 'problem'] };
  for (const query of ['bug', 'Feedback', 'problem', 'report']) {
    assert.deepEqual(searchItems(query, [], { actions: [action] }).filter((item) => item.kind === 'action'),
      [{ kind: 'action', id: 'report-bug', title: 'Report a bug', description: 'Tell the developer about a problem' }], query);
  }
  assert.equal(searchItems('bug', []).some((item) => item.kind === 'action'), false);
  assert.equal(searchItems('zzz-nothing-matches', [], { actions: [action] }).length, 0);
});

// Final review F3 I1 and its triage: a scheduled task's task rewound to empty kept its schedule;
// rewinding or "New task" also removed a running first run's placeholder.
test('a rewound scheduled task leaves its schedule; a running placeholder stays, a leftover goes', async () => {
  const { asUserDraft, withOneDraft, isUserDraft } = await import('../src/domain.mjs');
  const rewound = asUserDraft({ id: 'a', title: 'Scheduled task · Daily', messages: [], automationId: 'daily', mode: 'working' });
  assert.deepEqual(rewound, { id: 'a', title: 'New chat', messages: [] });
  assert.equal(isUserDraft(rewound), true);
  const other = { id: 'b', messages: [] };
  const running = { id: 'c', messages: [], automationId: 'weekly', placeholder: true };
  const leftover = { id: 'd', messages: [], automationId: 'monthly' };
  const full = { id: 'e', messages: [{ role: 'user', text: 'x' }], automationId: 'daily' };
  const kept = withOneDraft([rewound, other, running, leftover, full], rewound, (id) => id === 'c');
  assert.deepEqual(kept.map((task) => task.id), ['a', 'c', 'e']);
  // One in which something was written and not sent is not swept away with the empty ones.
  const drafted = withOneDraft([rewound, other, running, leftover, full], rewound, (id) => id === 'c', (id) => id === 'b');
  assert.deepEqual(drafted.map((task) => task.id), ['a', 'b', 'c', 'e']);
});

// Final review F3 I2: steps of the Google, browser, documents and skills tools read wrong while
// they wait or after they are refused ("Sent an email" while the send waits for approval), and
// the status line showed raw tool ids ("Google · gmail_send").
test('every built-in tool has plain step texts for waiting, running, done, refused and failed', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { toolActivity, toolCallGroups, stepTitleForm } = await import('../src/domain.mjs');
  const families = [
    ['workspace-tools', (m) => m.TOOLS], ['web-tools', (m) => m.TOOLS], ['computer-tools', (m) => m.TOOLS], ['specs', (m) => m.TOOLS],
    ['todo-tools', (m) => [m.TOOL]], ['subagents', (m) => [m.TOOL]], ['skills', (m) => Object.keys(m.TOOLS).map((toolName) => ({ toolName }))],
    ['google-tools', (m) => m.TOOLS], ['browser-tools', (m) => m.TOOLS], ['document-tools', (m) => m.TOOLS],
  ];
  for (const [file, toolsOf] of families) {
    const lib = require(`../lib/${file}.cjs`);
    for (const tool of toolsOf(lib)) {
      const toolName = tool.toolName || tool.name;
      const activity = toolActivity(lib.SERVER_ID, toolName);
      assert.equal(activity.friendly, true, `${lib.SERVER_ID} · ${toolName} has a plain running text`);
      assert.doesNotMatch(activity.text, /_|·/, `${toolName}: "${activity.text}"`);
      const [done] = toolCallGroups([{ server: lib.SERVER_ID, tool: toolName, ok: true }]);
      const [failed] = toolCallGroups([{ server: lib.SERVER_ID, tool: toolName, ok: false }]);
      const [denied] = toolCallGroups([{ server: lib.SERVER_ID, tool: toolName, ok: false, outcome: 'denied' }]);
      for (const group of [done, failed, denied]) assert.doesNotMatch(group.label, /_|·.*·/, `${toolName}: "${group.label}"`);
      assert.match(failed.label, /^Tried to /, `${toolName}: "${failed.label}"`);
      assert.match(denied.label, / · denied$/);
    }
  }
  // The step titles main writes (describeCall), in each state: the verb changes with the state.
  const titles = [
    'Sent an email to bob@x', 'Drafted an email', 'Uploaded a.pdf to Google Drive', 'Created the event "Standup"', 'Changed a calendar event',
    'Clicked Sign in', 'Pressed Enter', 'Scrolled down', 'Went back', 'Closed tab t2', 'Switched to tab t3', 'Waited for "Saved"',
    'Took a screenshot', 'Saved download d1', 'Loaded the skill pdf', 'Wrote report.docx', 'Updated budget.xlsx',
  ];
  for (const title of titles) {
    const [verb] = title.split(' ');
    assert.notEqual(stepTitleForm(title, 'intent').split(' ')[0], verb, `${title}: waiting or refused`);
    assert.match(stepTitleForm(title, 'progressive').split(' ')[0], /ing$/, `${title}: running`);
  }
  assert.equal(stepTitleForm('Sent an email to bob@x', 'intent'), 'Send an email to bob@x');
  assert.deepEqual(toolActivity('Google', 'gmail_send'), { text: 'Sending an email', friendly: true });
});
