'use strict';
// Going back to an older version and coming again (lib/state-rescue.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { keepCopy, findLost, bringBack, rescueOf, settleRescue, lostQuestion, copyPath, COPY_DAYS } = require('../lib/state-rescue.cjs');
const { createStore } = require('../lib/state.cjs');

const chat = (id, text = 'Hi') => ({ id, title: id, messages: text ? [{ role: 'user', text }] : [] });
const read = (file) => createStore(file).readAll();
function setup(t, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-rescue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'scalemax-state.json');
  if (state) fs.writeFileSync(file, JSON.stringify(state));
  return { dir, file };
}

test('the file an older version left is copied once, before anything is written, and goes after 30 days', (t) => {
  const old = { tasks: [chat('a')], settings: { permission: 'basic' } };
  const { file } = setup(t, old);
  assert.equal(keepCopy(file, old), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(copyPath(file), 'utf8')), old);
  if (process.platform !== 'win32') assert.equal(fs.statSync(copyPath(file)).mode & 0o777, 0o600);
  fs.writeFileSync(file, '{}');
  assert.equal(keepCopy(file, old), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(copyPath(file), 'utf8')), old, 'never written again');
  keepCopy(file, old, { now: Date.now() + (COPY_DAYS + 1) * 86_400_000 });
  assert.equal(fs.existsSync(copyPath(file)), false);
  // Nothing to keep: this version's own file, or no chats.
  for (const state of [{ tasks: [chat('a')], settings: { compactTokens: 400_000 } }, { tasks: [chat('a', '')] }, {}]) {
    const other = setup(t, state);
    assert.equal(keepCopy(other.file, state), false);
  }
});

test('chats an older version put aside are found and come back, with key and settings', (t) => {
  const lost = {
    tasks: [chat('a'), chat('b')], settings: { theme: 'dark', compactTokens: 200_000 }, provider: { kind: 'scalemax', encryptedKey: 'x' },
    providerProfiles: { activeId: 'p', profiles: [] }, mcpServers: { one: {} }, currentTaskId: 'a',
  };
  // More values than the older version takes: that is why it put the file aside.
  lost.tasks[0].messages[0].steps = Array.from({ length: 120_000 }, () => 1);
  const { dir, file } = setup(t, { tasks: [chat('new', '')], settings: { theme: 'light' }, mcpServers: {} });
  fs.writeFileSync(`${file}.corrupt-1798099642393`, JSON.stringify(lost));
  fs.writeFileSync(`${file}.corrupt-1798099642999`, '{ broken');
  fs.writeFileSync(`${file}.corrupt-old`, '{}');
  const store = createStore(file);
  const found = findLost(file, store.readAll(), { read });
  assert.equal(found.name, 'scalemax-state.json.corrupt-1798099642393');
  assert.equal(found.chats, 2);
  const question = lostQuestion(found);
  assert.match(question.message, /^2 chats from before \d+ December were found on this computer\./);
  assert.match(lostQuestion({ chats: 1, time: Number.NaN }).message, /^1 chat was found/);
  // Yes: done at the next start.
  store.update((draft) => { draft.stateRescue = { done: [], bring: found.name }; });
  assert.equal(settleRescue(file, store, { read }), true);
  const now = store.readAll();
  assert.deepEqual(now.tasks.map((task) => task.id), ['a', 'b']);
  assert.deepEqual([now.settings.theme, now.provider.encryptedKey, now.providerProfiles.activeId, Object.keys(now.mcpServers), now.currentTaskId], ['dark', 'x', 'p', ['one'], 'a']);
  assert.deepEqual(rescueOf(now), { bring: '', done: [found.name] });
  assert.equal(findLost(file, now, { read, done: rescueOf(now).done }), null, 'asked once');
  assert.equal(settleRescue(file, store, { read }), false);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-')).length, 3, 'the files stay');
});

test('what is here now is never lost: chats, key and settings of today win', () => {
  const draft = { tasks: [chat('b', 'Today'), chat('c')], settings: { theme: 'light' }, provider: { kind: 'custom', baseUrl: 'http://x' }, customSkills: [] };
  bringBack(draft, { tasks: [chat('a'), chat('b', 'Then')], settings: { theme: 'dark' }, provider: { kind: 'scalemax' }, providerProfiles: { activeId: 'old' }, customSkills: [{ id: 's' }], stateRescue: { done: ['x'] } });
  assert.deepEqual(draft.tasks.map((task) => [task.id, task.messages[0].text]), [['b', 'Today'], ['c', 'Hi'], ['a', 'Hi']]);
  assert.equal(draft.settings.theme, 'light');
  assert.equal(draft.provider.kind, 'custom');
  assert.equal(draft.providerProfiles, undefined, 'the profiles of another provider do not come alone');
  assert.deepEqual(draft.customSkills, [{ id: 's' }]);
  assert.equal(draft.stateRescue, undefined);
  assert.equal(findLost('/nowhere/scalemax-state.json', {}, { read }), null);
});
