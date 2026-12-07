import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSystemPrompt, searchItems, normalizeAutomations, nextRunAt,
  normalizeSettings, toTemperature, requestTemperature, requestReasoning, effectivePermission, normalizeTasks, PERMISSION_MODES,
  folderName, normalizeTaskFolder, isTaskLocked, taskFolderStatus, taskGroups, taskTime, toolCallGroups, toolActivity,
  MODE_IDS, MODE_ALIASES, MODE_TOOLS, modeInfo, modeSummary, normalizeMode, isModeWord, storedTaskMode, taskMode, isTaskModeFixed,
  normalizeMetrics, normalizeCompaction, taskHistoryMessages, compactionMessages, compactionBoundary, compactionInput,
  automaticCompactionPlan, estimateTokens, metricsLabel, taskMetrics, taskMetricsLabel, formatUsd, COMPACTION_TAIL_MESSAGES,
  DEFAULT_SETTINGS, plainPreview, taskTitleParts,
} from '../src/domain.mjs';
import { EXPERTS, SKILLS, CONNECTORS, COMMUNITY_SKILLS } from '../src/data.js';

test('system prompt carries the base contract and the basic-permission default', () => {
  const prompt = buildSystemPrompt({});
  assert.match(prompt, /You are ScaleMax, an assistant/);
  assert.match(prompt, /ScaleMax Cowork:/);
  assert.match(prompt, /Basic permission/);
  assert.match(prompt, /Never pretend tools executed/);
});

test('coding mode switches the mode paragraph', () => {
  const prompt = buildSystemPrompt({ mode: 'coding' });
  assert.match(prompt, /ScaleMax Code:/);
  assert.doesNotMatch(prompt, /ScaleMax Cowork/);
  // The task's product, not the window's, is what a request sends: the alias says the same.
  assert.equal(buildSystemPrompt({ mode: 'code' }), prompt);
});

// ---- The mode shown in the composer (pills, chip, menu) ----

test('only the two modes exist and anything else is Working', () => {
  assert.deepEqual([...MODE_IDS], ['working', 'coding']);
  assert.equal(normalizeMode('coding'), 'coding');
  assert.equal(normalizeMode('Working'), 'working');
  assert.equal(normalizeMode(undefined), 'working');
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
  const { normalizeTodos, openTodos, metricsLabel } = await import('../src/domain.mjs');
  assert.deepEqual(normalizeTodos([{ content: ' Add  it ', status: 'in_progress' }, { content: '', status: 'pending' }, { content: 'x', status: 'weird' }]),
    [{ content: 'Add it', status: 'in_progress' }, { content: 'x', status: 'pending' }]);
  const open = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }];
  assert.deepEqual(openTodos({ messages: [{ role: 'assistant', text: 'x', todos: open }, { role: 'user', text: 'go on' }] }), open);
  assert.deepEqual(openTodos({ messages: [{ role: 'assistant', text: 'x', todos: [{ content: 'a', status: 'completed' }] }] }), []);
  // Only the latest reply counts: an older open list is not revived.
  assert.deepEqual(openTodos({ messages: [{ role: 'assistant', text: 'x', todos: open }, { role: 'assistant', text: 'y' }] }), []);
  // Cached prompt tokens show in the footer.
  assert.match(metricsLabel({ usage: { inputTokens: 1200, outputTokens: 5, cachedTokens: 1024 } }), /1\.2k in \(1k cached\) · 5 out/);
  // The list's updates read as words in the folded steps.
  const { toolCallGroups } = await import('../src/domain.mjs');
  const todoCall = { server: 'Todos', tool: 'todo_write', ok: true };
  assert.equal(toolCallGroups([todoCall]).map((group) => group.label).join(), 'Updated the to-do list');
  assert.equal(toolCallGroups([todoCall, todoCall]).map((group) => group.label).join(), 'Updated the to-do list 2 times');
});

test('modeSummary names the tool families the mode can use', () => {
  // Final review F3 I3: the line said "Files · Web · Clipboard · Specs" while main gave Cowork
  // skills, Google, the browser and documents. It is made from the families now.
  assert.deepEqual([...MODE_TOOLS.working], ['Files', 'Web', 'Clipboard', 'Specs', 'Subagents', 'Skills', 'Google', 'Browser', 'Documents', 'Connected apps']);
  assert.deepEqual([...MODE_TOOLS.coding], ['Files', 'Web', 'Specs', 'Subagents', 'Skills', 'Browser', 'Documents', 'Connected apps']);
  // Coding has no computer tools and no Google (lib/modes.cjs).
  assert.equal(modeSummary('working'), 'Files · Web · Clipboard · Specs · Subagents · Skills · Google · Browser · Documents · Connected apps');
  assert.equal(modeSummary('coding'), 'Files · Web · Specs · Subagents · Skills · Browser · Documents · Connected apps');
  assert.equal(modeSummary('nonsense'), modeSummary('working'));
});

test('modeInfo gives each mode one short line for the pills and the menu', () => {
  for (const id of MODE_IDS) {
    const info = modeInfo(id);
    assert.equal(info.id, id);
    for (const key of ['label', 'note', 'desc', 'detail']) {
      assert.equal(typeof info[key], 'string');
      assert.ok(info[key].trim().length > 0, `${id} has a ${key}`);
      assert.ok(info[key].length <= 80, `${id} keeps ${key} short`);
    }
    assert.deepEqual(info.tools, [...MODE_TOOLS[id]]);
  }
  assert.equal(modeInfo('working').label, 'ScaleMax Cowork');
  assert.equal(modeInfo('coding').label, 'ScaleMax Code');
  assert.equal(modeInfo('working').short, 'Cowork');
  assert.equal(modeInfo('coding').short, 'Code');
  assert.match(modeInfo('coding').note, /runs your tests/);
  // The returned lists are copies: a caller cannot edit the shared labels.
  const info = modeInfo('working');
  info.tools.push('Nope');
  assert.equal(MODE_TOOLS.working.includes('Nope'), false);
});

test('the product names work as aliases of the mode ids', () => {
  assert.deepEqual({ ...MODE_ALIASES }, { cowork: 'working', code: 'coding' });
  assert.equal(normalizeMode('code'), 'coding');
  assert.equal(normalizeMode('cowork'), 'working');
  assert.equal(normalizeMode('Code'), 'working');
  assert.equal(normalizeSettings({ mode: 'code' }).mode, 'coding');
  assert.equal(normalizeSettings({ mode: 'cowork' }).mode, 'working');
  for (const word of ['working', 'coding', 'cowork', 'code', ' Code ', 'CODING']) assert.equal(isModeWord(word), true, word);
  for (const word of ['', 'plan', 'scalemax', 'constructor', '__proto__', null, 3]) assert.equal(isModeWord(word), false, String(word));
});

test('each product says what it is for and offers three example prompts', () => {
  for (const id of MODE_IDS) {
    const info = modeInfo(id);
    assert.match(info.purpose, /^[A-Z].*\.$/, id);
    assert.equal(info.purpose.split(/\.\s/).length, 1, `${id}: one sentence`);
    assert.ok(info.purpose.startsWith(info.short), id);
    assert.equal(info.examples.length, 3, id);
    for (const example of info.examples) {
      assert.ok(example.label.length > 0 && example.label.length <= 24, `${id}: ${example.label}`);
      assert.ok(example.prompt.trim().length > 10, `${id}: ${example.label}`);
    }
  }
  assert.notDeepEqual(modeInfo('working').examples, modeInfo('coding').examples);
  // Copies: a caller cannot change the shared examples.
  modeInfo('coding').examples[0].prompt = 'changed';
  assert.notEqual(modeInfo('coding').examples[0].prompt, 'changed');
});

test('a task keeps the product it was started in; one saved before takes the window\'s', () => {
  const empty = { id: 't1', title: 'New Task', messages: [] };
  const started = { id: 't2', title: 'Fix', messages: [{ role: 'user', text: 'fix it' }], mode: 'coding' };
  const legacy = { id: 't3', title: 'Old', messages: [{ role: 'user', text: 'hi' }] };
  assert.equal(storedTaskMode(started), 'coding');
  assert.equal(storedTaskMode(legacy), null);
  assert.equal(storedTaskMode({ mode: 'code' }), null, 'only ids are stored');
  assert.equal(storedTaskMode({ mode: '__proto__' }), null);
  assert.equal(storedTaskMode(Object.create({ mode: 'coding' })), null, 'inherited fields do not count');
  assert.equal(storedTaskMode(null), null);
  assert.equal(taskMode(started, 'working'), 'coding');
  assert.equal(taskMode(legacy, 'coding'), 'coding');
  assert.equal(taskMode(legacy, 'code'), 'coding');
  assert.equal(taskMode(empty, undefined), 'working');
  assert.equal(isTaskModeFixed(empty), false);
  assert.equal(isTaskModeFixed(started), true);
  assert.equal(isTaskModeFixed(legacy), true);
  assert.equal(isTaskModeFixed(null), false);
  // The product survives normalization; a bad value is dropped, not guessed.
  const [kept, dropped, none] = normalizeTasks([started, { ...legacy, mode: 'nonsense' }, { ...empty, id: 't4', title: 'x' }]);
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
  assert.match(prompt, /Selected expert: Security Auditor/);
  assert.ok(prompt.includes(expert.prompt));
});

test('an installed skill contributes its template with the input slot resolved', () => {
  const skill = SKILLS.find((item) => item.id === 'code-review');
  const prompt = buildSystemPrompt({ skillId: 'code-review' });
  assert.match(prompt, /Selected skill: Focused Code Review/);
  assert.ok(!prompt.includes('{{input}}'));
  assert.ok(prompt.includes(skill.prompt.split('{{input}}')[0].trim().slice(0, 60)));
});

test('the user system prompt is included and permissions map to distinct instructions', () => {
  const prompt = buildSystemPrompt({ systemPrompt: 'Always answer in one line.', permission: 'manual' });
  assert.match(prompt, /User system instructions:\nAlways answer in one line\./);
  assert.match(prompt, /Manual permission/);
  assert.match(buildSystemPrompt({ permission: 'bypass', bypassConsent: true }), /Autonomous mode/);
  // Bypass without recorded consent is only Basic.
  assert.match(buildSystemPrompt({ permission: 'bypass' }), /Basic permission/);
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
  assert.match(prompt, /Selected expert: DevOps Engineer/);
  assert.match(prompt, /Selected skill: Unit Test Drafting/);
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
  // 'plan' is a real mode now, and the old read-only value is exactly that.
  for (const [legacy, mode] of [['ask', 'basic'], ['auto-write', 'basic'], ['full', 'basic'], ['readonly', 'plan'], ['plan', 'plan']]) {
    assert.equal(normalizeSettings({ permission: legacy }).permission, mode, legacy);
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
  const [task] = normalizeTasks([{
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
  assert.equal(taskFolderStatus({ messages: [] }, '/work/alpha'), 'ready', 'a task without a folder takes the open one');
  assert.equal(taskFolderStatus({ messages: [] }, ''), 'none');
  assert.equal(taskFolderStatus(undefined, ''), 'none');
  assert.equal(taskFolderStatus({ folder: ALPHA, messages: [said('hi')] }, '/work/beta'), 'mismatch');
  assert.equal(taskFolderStatus({ folder: ALPHA, messages: [said('hi')] }, ''), 'mismatch');
});

test('sidebar groups: folders by recent activity, tasks newest first, earlier chats last', () => {
  const tasks = [
    { id: 'a1', title: 'Old alpha', folder: ALPHA, messages: [said('a')], updatedAt: 100 },
    { id: 'b1', title: 'Beta', folder: BETA, messages: [said('b')], updatedAt: 300 },
    { id: 'a2', title: 'New alpha', folder: ALPHA, messages: [said('a')], updatedAt: 200 },
    { id: 'l1', title: 'Before folders', messages: [said('x')], updatedAt: 900 },
    { id: 'l2', title: 'Also before', messages: [said('y')], updatedAt: 950 },
    { id: 'e1', title: 'New Task', messages: [], updatedAt: 999 },
    { id: 'e2', title: 'New Task', folder: ALPHA, messages: [], updatedAt: 998 },
  ];
  const { groups, legacy } = taskGroups(tasks, 'b1');
  assert.deepEqual(groups.map((group) => [group.path, group.name, group.updatedAt]), [['/work/beta', 'beta', 300], ['/work/alpha', 'alpha', 200]]);
  assert.deepEqual(groups[1].tasks.map((task) => task.id), ['a2', 'a1']);
  // Empty tasks are not listed unless they are the current task with a folder.
  assert.deepEqual(legacy.map((task) => task.id), ['l2', 'l1']);
  assert.ok(!groups.some((group) => group.tasks.some((task) => task.id.startsWith('e'))));
  const withDraft = taskGroups(tasks, 'e2');
  assert.deepEqual(withDraft.groups.map((group) => group.path), ['/work/alpha', '/work/beta']);
  assert.deepEqual(withDraft.groups[0].tasks.map((task) => task.id), ['e2', 'a2', 'a1']);
  // The current empty task without a folder stays out.
  assert.equal(taskGroups(tasks, 'e1').groups.flatMap((group) => group.tasks).some((task) => task.id === 'e1'), false);
  assert.deepEqual(taskGroups('nope', null), { groups: [], legacy: [] });
});

test('sidebar task times are short and relative', () => {
  const now = new Date(2026, 4, 10, 15, 30).getTime();
  assert.equal(taskTime(now - 20000, now), 'Just now');
  assert.equal(taskTime(now + 5000, now), 'Just now');
  assert.equal(taskTime(now - 12 * 60000, now), '12m ago');
  assert.equal(taskTime(new Date(2026, 4, 10, 9, 5).getTime(), now), '09:05');
  assert.equal(taskTime(new Date(2026, 4, 9, 23, 59).getTime(), now), 'Yesterday');
  assert.equal(taskTime(new Date(2026, 3, 3, 12, 0).getTime(), now), 'Apr 3');
  assert.equal(taskTime(new Date(2025, 11, 24, 12, 0).getTime(), now), 'Dec 24, 2025');
  assert.equal(taskTime(Number.NaN, now), '');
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
  assert.equal(metricsLabel(metric), '1.2k in · 300 out · <$0.01');
  assert.equal(metricsLabel(metric, { exact: true }), '1.2k in · 300 out · $0.0018');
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

test('automatic compaction uses model metadata and never invents a threshold without it', () => {
  const task = { messages: Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: 'x'.repeat(3000) })) };
  assert.equal(automaticCompactionPlan(task, { systemPrompt: 's' }), null);
  const plan = automaticCompactionPlan(task, { systemPrompt: 's', contextWindow: 6000, maxOutputTokens: 128 });
  assert.ok(plan && plan.estimate > plan.limit && Number.isInteger(plan.through) && plan.through > 0);
  assert.ok(estimateTokens(taskHistoryMessages(task), 's') > 0);
});

test('task totals include compacting cost but report unknown provider prices honestly', () => {
  const task = {
    messages: [{ role: 'assistant', text: 'a', metrics: { usage: { totalTokens: 10 }, costStatus: 'unpriced' } }],
    compaction: { summary: 'old', through: 1, metrics: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, costMicroUsd: 20, costStatus: 'priced' } },
  };
  const totals = taskMetrics(task);
  assert.equal(totals.totalTokens, 25);
  assert.equal(totals.costNanoUsd, 20000);
  assert.equal(totals.unavailablePrice, true);
  assert.equal(taskMetricsLabel(task), '25 tokens · <$0.01 + unpriced');
  assert.equal(taskMetricsLabel(task, { exact: true }), '25 tokens · $0.00002 + unpriced');
});


test('task totals retain every prior compaction cost after a newer summary replaces it', () => {
  const task = {
    messages: [{ role: 'user', text: 'latest' }],
    compaction: {
      summary: 'new', through: 1,
      metrics: { usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, costNanoUsd: 300, costMicroUsd: 0, costStatus: 'priced' },
      priorMetrics: [{ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, costNanoUsd: 200, costMicroUsd: 0, costStatus: 'priced' }],
    },
  };
  const totals = taskMetrics(task);
  assert.equal(totals.compactions, 2);
  assert.equal(totals.totalTokens, 5);
  assert.equal(totals.costNanoUsd, 500);
  assert.equal(taskMetricsLabel(task), '5 tokens · <$0.01');
  assert.equal(taskMetricsLabel(task, { exact: true }), '5 tokens · $0.0000005');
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

test('the header counts every reply\'s tokens: input plus output when the provider reported no (or a zero) total', () => {
  const reply = (usage, extra = {}) => ({ role: 'assistant', text: 'a', metrics: { usage, ...extra } });
  // A provider that sends total_tokens: 0 next to real counts (the footer said "14k in · 369 out").
  const task = { messages: [
    { role: 'user', text: 'q' },
    reply({ inputTokens: 14000, outputTokens: 369, totalTokens: 0 }, { costStatus: 'priced', costNanoUsd: 15_397_000 }),
  ] };
  assert.equal(taskMetrics(task).totalTokens, 14369);
  assert.equal(taskMetricsLabel(task), '14k tokens · $0.0154');
  // One reply with only a total, one with only input and output: both count.
  const mixed = { messages: [reply({ totalTokens: 1000 }), reply({ inputTokens: 500, outputTokens: 20 }), reply({ outputTokens: 7 })] };
  assert.equal(taskMetrics(mixed).totalTokens, 1527);
  assert.equal(taskMetricsLabel(mixed), '1.5k tokens');
});

test('a reply stopped while the model answered says its usage is unknown, in its footer and in the header', () => {
  // Stopped in its first round: nothing reported at all.
  const bare = { unreportedCalls: 1, costStatus: 'incomplete' };
  assert.equal(normalizeMetrics(bare).unreportedCalls, 1);
  assert.equal(metricsLabel(bare, { interrupted: 'stopped' }), 'usage of the stopped part unknown');
  assert.equal(metricsLabel(bare, { interrupted: 'failed' }), 'usage of the unfinished part unknown');
  // Earlier rounds were reported: they stay, with what they cost.
  const partial = {
    usage: { inputTokens: 10000, outputTokens: 135 }, costNanoUsd: 33_237_000, costStatus: 'incomplete', unreportedCalls: 1,
  };
  assert.equal(metricsLabel(partial, { interrupted: 'stopped' }), '10k in · 135 out · $0.0332 · usage of the stopped part unknown');
  assert.equal(metricsLabel(partial, { interrupted: 'stopped', exact: true }), '10k in · 135 out · $0.033237 · usage of the stopped part unknown');
  // Without a lost call an incomplete cost still says so.
  assert.equal(metricsLabel({ ...partial, unreportedCalls: undefined }), '10k in · 135 out · $0.0332 + incomplete');
  const task = { messages: [
    { role: 'assistant', text: 'a', metrics: { usage: { inputTokens: 100000, outputTokens: 2000 }, costNanoUsd: 355_000_000, costStatus: 'priced' } },
    { role: 'assistant', text: 'b', interrupted: 'stopped', metrics: partial },
    { role: 'assistant', text: 'c', interrupted: 'stopped', metrics: bare },
  ] };
  const totals = taskMetrics(task);
  assert.equal(totals.unknownUsage, 2);
  assert.equal(totals.unavailablePrice, false, 'a stopped reply is not an unpriced one');
  assert.equal(taskMetricsLabel(task), '112k tokens · $0.3882 + unknown');
  assert.equal(taskMetricsLabel({ messages: [{ role: 'assistant', text: '', metrics: bare }] }), 'Usage unknown');
});

test('"Run this plan" is used once: the mark is kept with a plan reply only', () => {
  const [task] = normalizeTasks([{ id: 'task-1', title: 'T', messages: [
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


test('plan is a real permission mode and a read-only legacy value becomes it', () => {
  assert.deepEqual([...PERMISSION_MODES], ['plan', 'manual', 'basic', 'bypass']);
  assert.equal(normalizeSettings({ permission: 'plan' }).permission, 'plan');
  assert.equal(effectivePermission({ permission: 'plan' }), 'plan', 'plan needs no extra consent');
  assert.equal(normalizeSettings({ permission: 'readonly' }).permission, 'plan');
  // Plan must not silently become a mode that can change files.
  assert.equal(normalizeSettings({ permission: 'plan' }).bypassConsent, false);
  const prompt = buildSystemPrompt({ permission: 'plan' });
  assert.match(prompt, /Plan permission: read-only/);
  assert.match(prompt, /Run this plan/);
});

test('normalizeSettings keeps a model per kind of subagent, and nothing else under it', () => {
  assert.equal('subagentModels' in normalizeSettings({}), false, 'by default subagents use the reply\'s model');
  assert.deepEqual(normalizeSettings({ subagentModels: { explore: 'deepseek-v4-flash', general: 'bad\nid', admin: 'x' } }).subagentModels, { explore: 'deepseek-v4-flash' });
  assert.equal('subagentModels' in normalizeSettings({ subagentModels: { explore: 42 } }), false);
  assert.equal('subagentModels' in normalizeSettings({ subagentModels: 'deepseek' }), false);
});

test('durations read as running times, live and finished', async () => {
  const { durationText } = await import('../src/domain.mjs');
  assert.equal(durationText(40), '<0.1s');
  assert.equal(durationText(420), '0.4s');
  assert.equal(durationText(9_990), '9.9s');
  assert.equal(durationText(42_700), '42s');
  assert.equal(durationText(63_000), '1m 3s');
  assert.equal(durationText(2 * 3600_000 + 5 * 60_000), '2h 5m');
  assert.equal(durationText(420, { live: true }), '0s');
  assert.equal(durationText(72_000, { live: true }), '1m 12s');
  for (const bad of [undefined, null, -1, NaN, Infinity, '12']) assert.equal(durationText(bad), '');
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

test('the composer\'s context meter reads the task\'s newest reply that reported usage', async () => {
  const { taskContextShare } = await import('../src/domain.mjs');
  const windows = { big: 200_000, small: 100_000 };
  const windowOf = (model) => windows[model] ?? null;
  const reply = (model, input, output, time) => ({ role: 'assistant', text: 'ok', time, metrics: { model, usage: { inputTokens: input, outputTokens: output }, costStatus: 'unpriced' } });
  const task = { messages: [
    { role: 'user', text: 'a', time: 1 },
    reply('big', 10_000, 2_000, 2),
    { role: 'user', text: 'b', time: 3 },
    reply('small', 30_000, 8_000, 4),
    { role: 'user', text: 'c', time: 5 },
  ] };
  // The reply before ran on another model, so there is no earlier mark to overprint from.
  assert.deepEqual(taskContextShare(task, windowOf), { share: 38, percent: 38, label: '38% of context', start: null });
  // Same model: the meter starts the newest reply's own part where the one before left off.
  task.messages.push(reply('small', 40_000, 2_000, 4.5));
  assert.deepEqual(taskContextShare(task, windowOf), { share: 42, percent: 42, label: '42% of context', start: 38 });
  task.messages.pop();
  // A newer reply without usage is skipped; one whose model publishes no window hides the meter.
  task.messages.push({ role: 'assistant', text: 'no usage', time: 6 });
  assert.equal(taskContextShare(task, windowOf).label, '38% of context');
  task.messages.push(reply('unknown', 1_000, 0, 7));
  assert.equal(taskContextShare(task, windowOf), null);
  // Metrics without a model id use the fallback model (the one picked for the chat).
  task.messages.push({ role: 'assistant', text: 'x', time: 8, metrics: { usage: { totalTokens: 50_000 }, costStatus: 'unpriced' } });
  assert.equal(taskContextShare(task, windowOf, 'big').label, '25% of context');
  assert.equal(taskContextShare(task, windowOf, ''), null);
  // Over the window clamps the bar, not the words.
  assert.deepEqual(taskContextShare({ messages: [reply('small', 120_000, 0, 1)] }, windowOf), { share: 120, percent: 100, label: '120% of context', start: null });
  assert.equal(taskContextShare({ messages: [reply('small', 120_000, 0, 1), reply('small', 50_000, 0, 2)] }, windowOf).start, 50, 'start never passes the end');
  // Compacted after that reply: its figure is stale, so nothing shows until the next reply.
  const compacted = { messages: [reply('big', 100_000, 0, 10), { role: 'user', text: 'd', time: 11 }], compaction: { summary: 'sum', through: 1, time: 12 } };
  assert.equal(taskContextShare(compacted, windowOf), null);
  compacted.messages.push(reply('big', 20_000, 0, 13));
  assert.equal(taskContextShare(compacted, windowOf).label, '10% of context');
  assert.equal(taskContextShare(compacted, windowOf).start, null, 'nothing to compare with across a compaction');
  assert.equal(taskContextShare({ messages: [reply('big', 100_000, 0)], compaction: { summary: 'sum', through: 1 } }, windowOf), null);
  // No usage yet, odd input, a throwing lookup.
  for (const bad of [null, undefined, {}, { messages: 'x' }, { messages: [{ role: 'user', text: 'hi' }] }]) assert.equal(taskContextShare(bad, windowOf), null);
  assert.equal(taskContextShare(task, null), null);
  assert.equal(taskContextShare({ messages: [reply('big', 1, 0, 1)] }, () => { throw new Error('no'); }), null);
});

test('the companion is on unless turned off, and a reply keeps how long it took', () => {
  assert.equal(normalizeSettings({}).companion, true);
  assert.equal(normalizeSettings({ companion: false }).companion, false);
  assert.equal(normalizeSettings({ companion: 'no' }).companion, true);
  const [task] = normalizeTasks([{ id: 'task-1', title: 'T', messages: [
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

test('a fork\'s "(fork)" comes off the end of its title, to be shown before it', () => {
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
  assert.deepEqual(rewound, { id: 'a', title: 'New Task', messages: [] });
  assert.equal(isUserDraft(rewound), true);
  const other = { id: 'b', messages: [] };
  const running = { id: 'c', messages: [], automationId: 'weekly', placeholder: true };
  const leftover = { id: 'd', messages: [], automationId: 'monthly' };
  const full = { id: 'e', messages: [{ role: 'user', text: 'x' }], automationId: 'daily' };
  const kept = withOneDraft([rewound, other, running, leftover, full], rewound, (id) => id === 'c');
  assert.deepEqual(kept.map((task) => task.id), ['a', 'c', 'e']);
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
