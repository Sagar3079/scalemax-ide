// What happens when main cannot save (its file is full): the window keeps the newer chats, says
// so once, and starts from them next time. With the real store (lib/state.cjs) and the real app
// singleton on a stand-in page; the pure half is src/saved-state.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { FALLBACK_KEY, dropFallback, keepFallback, newestState, readFallback } from '../src/saved-state.mjs';

const { createStore } = createRequire(import.meta.url)('../lib/state.cjs');

// As much as a browser gives one page: 10 MB, two bytes a letter.
function storage(limit = 5 * 1024 * 1024) {
  const items = new Map();
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem(key, value) {
      if (String(key).length + String(value).length > limit) throw new Error('QuotaExceededError');
      items.set(key, String(value));
    },
    removeItem: (key) => items.delete(key),
  };
}

function node() {
  return {
    dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    addEventListener() {}, setAttribute() {}, append() {}, replaceChildren() {}, appendChild: (child) => child,
  };
}
globalThis.window = globalThis;
globalThis.document = {
  addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], activeElement: null,
  createElement: node, createElementNS: node, createTextNode: node,
};
const local = storage();
Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true, writable: true });
const { default: app } = await import('../src/app.js');

const FOLDER = { name: 'shop', path: '/shop' };
const message = (text, time, more = {}) => ({ role: 'user', text, time, ...more });
const chat = (id, messages, more = {}) => ({ id, title: id, messages, createdAt: 1, updatedAt: messages.at(-1)?.time || 1, folder: { ...FOLDER }, mode: 'coding', ...more });

// A window starting on `file`: what main answers is what main.js store:get and store:set answer.
async function start(file) {
  const store = createStore(file);
  const toasts = [];
  Object.assign(app, {
    tasks: [], automations: [], currentTaskId: null, replies: new Map(), saveVersions: {}, savedNow: {}, saveQueue: Promise.resolve(),
    refusedKeys: new Set(), tasksInFile: null, saidNotSaved: new Set(), saveAgain: new Set(), leaving: false,
    showToast: (text, options) => { toasts.push({ text, ...options }); },
  });
  for (const name of ['renderChat', 'renderFolder', 'renderTasks']) app[name] = () => {};
  window.scalemaxAPI = { store: {
    get: async (key) => { try { return store.get(key); } catch { return undefined; } },
    set: async (key, value) => { try { store.set(key, value); return true; } catch { return false; } },
  } };
  await app.loadState();
  await app.saveQueue;
  return { store, toasts };
}
function stateFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-saved-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  local.removeItem(FALLBACK_KEY);
  return path.join(dir, 'state.json');
}
const texts = (id) => app.tasks.find((task) => task.id === id)?.messages.map((item) => item.text);

test('work done while the state file is full is there after a restart, and the user was told once', async (t) => {
  const file = stateFile(t);
  // Almost 12 MB of older chats: more than fits in the window's own storage too.
  const old = Array.from({ length: 23 }, (_, index) => chat(`old-${index}`, [message('x'.repeat(512 * 1024), 10 + index)]));
  createStore(file).set('tasks', [chat('today', [message('Hello', 1000)]), chat('tiny', [message('Bye', 20)]), ...old]);

  let { toasts } = await start(file);
  assert.equal(app.tasks.length, 25);
  app.appendMessage('user', `Please keep this: ${'y'.repeat(600 * 1024)}`, 'today');
  await app.saveQueue;
  app.appendMessage('assistant', 'Kept.', 'today');
  app.tasks = app.tasks.filter((task) => task.id !== 'tiny');
  await app.persist('tasks');
  assert.equal(toasts.length, 1, 'told once, not at every save');
  assert.equal(toasts[0].text, 'Your chats could not be saved. Delete some old chats or export them.');
  assert.equal(toasts[0].stay, true, 'until it is closed');
  assert.deepEqual(toasts[0].actions.map((action) => action.label), ['Show chats', 'Close']);
  assert.equal(createStore(file).get('tasks')[0].messages.length, 1, 'main\'s file is the older one');
  assert.equal(readFallback(local).tasks.length, 1, 'only the chat that differs from it is kept in the window');

  // Still full at the next starts: nothing lost, and told again.
  for (let round = 0; round < 2; round += 1) {
    ({ toasts } = await start(file));
    assert.equal(texts('today').length, 3, `start ${round}`);
    assert.match(texts('today')[1], /^Please keep this/);
    assert.equal(texts('today')[2], 'Kept.');
    assert.equal(app.tasks.length, 24, 'a deleted chat stays deleted');
    assert.equal(toasts.length, 1, `start ${round}`);
  }

  // Room made by deleting chats: everything is in main's file again, and the window keeps no copy.
  app.tasks = app.tasks.filter((task) => !['old-1', 'old-2'].includes(task.id));
  await app.persist('tasks');
  assert.deepEqual(readFallback(local), {});
  assert.equal(createStore(file).get('tasks').length, 22);
  assert.equal(createStore(file).get('tasks').find((task) => task.id === 'today').messages.length, 3);
  ({ toasts } = await start(file));
  assert.equal(texts('today').length, 3);
  assert.equal(toasts.length, 0);
});

test('a reload in the middle of it keeps the newest too (persistNow)', async (t) => {
  const file = stateFile(t);
  await start(file);
  app.tasks = [chat('today', [message('Hello', 1000)])];
  await app.persist('tasks');
  window.scalemaxAPI.store.set = async () => false;
  app.appendMessage('user', 'One', 'today');
  await app.saveQueue;
  app.appendMessage('user', 'Two', 'today');
  app.persistNow('tasks');
  await start(file);
  assert.deepEqual(texts('today'), ['Hello', 'One', 'Two']);
});

test('settings main refused win at the next start; without a refusal main\'s always do', async (t) => {
  const file = stateFile(t);
  createStore(file).set('settings', { theme: 'dark' });
  // Left behind by an earlier version, nobody knows when.
  local.setItem(FALLBACK_KEY, JSON.stringify({ settings: { theme: 'light' } }));
  await start(file);
  assert.equal(app.settings.theme, 'dark');
  const { toasts } = await start(file);
  window.scalemaxAPI.store.set = async () => false;
  app.settings.theme = 'system';
  await app.persist('settings');
  assert.equal(toasts[0].text, 'Your changes could not be saved. Delete some old chats or export them.');
  await start(file);
  assert.equal(app.settings.theme, 'system');
  assert.equal(createStore(file).get('settings').theme, 'system', 'and saved again');
});

test('what main wrote alone meanwhile is not lost either: runs, and replies it finished with the window closed', () => {
  const run = (id, time) => [message('Sum up', time - 5, { run: id }), { role: 'assistant', text: `Run ${id}`, time, run: id }];
  const saved = [
    chat('made', run('new-run', 2100), { automationId: 'a2' }),
    chat('gone', [message('Deleted in the window', 900)]),
    chat('morning', [...run('first', 500), ...run('second', 2200)], { automationId: 'a1' }),
    chat('talk', [message('Hi', 800), { role: 'assistant', text: 'Finished in the background', time: 2300, run: 'chat-talk-1', main: true }]),
  ];
  const kept = [
    chat('talk', [message('Hi', 800), message('More', 1900)]),
    chat('morning', run('first', 500), { automationId: 'a1' }),
  ];
  const state = { tasks: kept, taskIds: ['talk', 'morning'], refusedAt: { tasks: 2000 } };
  const { value, fallback } = newestState('tasks', saved, state);
  assert.equal(fallback, true);
  assert.deepEqual(value.map((task) => task.id), ['made', 'talk', 'morning']);
  assert.deepEqual(value[1].messages.map((item) => item.text), ['Hi', 'More', 'Finished in the background']);
  assert.deepEqual(value[2].messages.map((item) => item.text), ['Sum up', 'Run first', 'Sum up', 'Run second']);
  // The same again adds nothing twice.
  assert.deepEqual(newestState('tasks', saved, { ...state, tasks: value.slice(1) }).value.map((task) => task.messages.length), [2, 3, 4]);
});

test('a copy from before beta 13 says nothing about when: the chats decide, and none is dropped', () => {
  const saved = [chat('a', [message('old', 100)]), chat('b', [message('newer in the file', 300)])];
  const older = [chat('a', [message('old', 100)]), chat('c', [message('long gone', 50)])];
  assert.equal(newestState('tasks', saved, { tasks: older }).value, saved, 'an old leftover never wins');
  const newer = [chat('a', [message('old', 100), message('worked on', 900)]), chat('b', [message('b', 200)]), chat('d', [message('new', 950)])];
  const { value } = newestState('tasks', saved, { tasks: newer });
  assert.deepEqual(value.map((task) => [task.id, task.messages.at(-1).text]), [['d', 'new'], ['a', 'worked on'], ['b', 'newer in the file']]);
});

test('no room, no storage, nonsense in it: never an error', () => {
  const small = storage(200);
  assert.equal(keepFallback(small, 'settings', { a: 1 }, { refused: true, now: 5 }), true);
  assert.equal(keepFallback(small, 'settings', { a: 'x'.repeat(500) }, { refused: true, now: 9 }), false);
  assert.deepEqual(readFallback(small), { settings: { a: 1 }, refusedAt: { settings: 5 } }, 'what was there stays');
  dropFallback(small, 'settings');
  assert.deepEqual(readFallback(small), {});
  assert.deepEqual(readFallback(null), {});
  assert.equal(keepFallback(null, 'tasks', []), false);
  dropFallback(undefined, 'tasks');
  small.setItem(FALLBACK_KEY, '{broken');
  assert.deepEqual(readFallback(small), {});
  assert.deepEqual(newestState('tasks', undefined, {}), { value: undefined, fallback: false });
  assert.deepEqual(newestState('tasks', null, { tasks: [] }), { value: [], fallback: true });
});
