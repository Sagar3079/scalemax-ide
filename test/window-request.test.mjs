import test from 'node:test';
import assert from 'node:assert/strict';

// What the window (src/app.js) sends with a message and keeps of the answer, so that a chat's
// requests start alike: the preamble, the add-ons, Plan, and when the older part is summarized.
// A stand-in for the page: only the message box is there.
const element = (extra = {}) => ({
  value: '', disabled: false, hidden: false, dataset: {}, style: { setProperty() {} }, parentElement: null,
  classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, selectionStart: 0, selectionEnd: 0,
  addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {}, append() {},
  replaceChildren() {}, setSelectionRange() {}, querySelector: () => null, querySelectorAll: () => [], ...extra,
});
const input = element();
globalThis.window = globalThis;
globalThis.document = {
  addEventListener() {}, querySelector: (selector) => (selector === '#chat-input' ? input : null), querySelectorAll: () => [],
  createElement: () => element(), createElementNS: () => element({ appendChild: (child) => child }), createTextNode: () => element(), activeElement: null,
};
const { default: app } = await import('../src/app.js');

const ROOT = '/Users/you/project';
const PREAMBLE = '<scalemax>\nDate: Thursday, 24 December 2026\n</scalemax>\n\n';

function setup({ answer = () => ({}), compact = async () => ({ ok: true, data: { summary: 'What was said.', model: 'm' } }), settings = {}, messages = [], model = {} } = {}) {
  const log = { sent: [], compacted: [], toasts: [] };
  window.scalemaxAPI = {
    provider: {
      send: async (payload) => {
        log.sent.push(structuredClone(payload));
        const data = answer(log.sent.length);
        return data.error ? { ok: false, error: data.error } : { ok: true, data: { text: `answer ${log.sent.length}`, ...data } };
      },
      compact: async (request) => { log.compacted.push(request); return compact(request); },
    },
    store: { set: async () => true },
  };
  const task = { id: 'task-1', title: 'Chat', messages, createdAt: 0, updatedAt: 0, folder: { name: 'project', path: ROOT } };
  Object.assign(app, {
    tasks: [task], currentTaskId: task.id, replies: new Map(), compactingTasks: new Set(),
    provider: { configured: true, model: 'm' }, providerCatalog: [{ id: 'm', contextWindow: 1_000_000, maxOutputTokens: 64_000, ...model }], demoBusy: false, leaving: false,
    saveVersions: {}, savedNow: {}, saveQueue: Promise.resolve(),
    workspace: { root: ROOT, files: [], recent: [], openPath: '', revision: '', dirty: false, tree: {}, expanded: new Set() },
    settings: { ...app.settings, composerMode: 'chat', autoCompact: true, permission: 'basic', startInPlan: false, compactTokens: 400_000, ...settings },
  });
  for (const name of ['renderChat', 'renderFolder', 'renderTasks', 'renderReplyState', 'updateSendEnabled', 'refreshGit']) app[name] = () => {};
  app.showToast = (message) => log.toasts.push(message);
  return { task, log };
}
const send = (text) => { input.value = text; return app.handleSend(); };

test('what main put in front of a message is kept with it and sent again as it was', async () => {
  const { task, log } = setup({ answer: (count) => (count === 1 ? { preamble: PREAMBLE } : {}) });
  assert.equal(await send('one'), true);
  assert.equal(task.messages[0].preamble, PREAMBLE);
  assert.equal(await send('two'), true);
  assert.deepEqual(log.sent[1].messages, [{ role: 'user', content: 'one', preamble: PREAMBLE }, { role: 'assistant', content: 'answer 1' }, { role: 'user', content: 'two' }]);
  assert.equal('preamble' in task.messages[2], false, 'nothing new to say: none');
  assert.equal(log.sent[1].systemPrompt, log.sent[0].systemPrompt, 'the window\'s own part stays the same');
});

test('Try again replaces what stood in front of the message', async () => {
  const { task } = setup({ answer: (count) => [{ error: { code: 'PROVIDER_ERROR', message: 'busy' } }, { preamble: PREAMBLE }, {}][count - 1] });
  await send('one');
  assert.equal(task.messages.at(-1).interrupted, 'failed');
  task.messages[0].preamble = 'old';
  assert.equal(await app.retryReply(), true);
  assert.equal(task.messages[0].preamble, PREAMBLE);
});

test('a request names the add-ons in use, and Plan only for a chat in Plan', async () => {
  const { task, log } = setup({ answer: () => ({ addOns: [{ id: 'documents' }] }) });
  await send('one');
  task.addOns = { off: ['browser'], on: [] };
  task.plan = true;
  await send('two');
  assert.deepEqual(log.sent.map((payload) => payload.addOns), [{ off: [], on: [], loaded: [] }, { off: ['browser'], on: [], loaded: [{ id: 'documents' }] }]);
  assert.deepEqual(log.sent.map((payload) => payload.plan), [undefined, true]);
});

const long = (turns, size) => Array.from({ length: turns }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: 'x'.repeat(size), time: index }));

test('a chat over the setting is summarized before the next message, in as many passes as it takes', async () => {
  // About 500,000 tokens; a pass takes in 512 KB.
  const { task, log } = setup({ messages: long(40, 50_000), settings: { compactTokens: 100_000 } });
  assert.equal(await send('go on'), true);
  assert.ok(log.compacted.length > 1 && log.compacted.length <= 8, `${log.compacted.length} passes`);
  assert.equal(log.sent.length, 1);
  assert.match(log.sent[0].messages[0].content, /What was said\./);
  assert.ok(JSON.stringify(log.sent[0].messages).length / 4 <= 100_000);
  assert.ok(task.compaction.through > 0, 'and the summary stays with the chat');
  assert.deepEqual(setup({ messages: long(40, 30_000) }).log.compacted, []);
  assert.equal(await send('go on'), true);
  assert.equal(app.tasks[0].compaction, undefined, 'under the setting nothing is summarized');
});

test('a summary that fails, a long paste or no summaries at all never hold a message back', async () => {
  const failing = setup({ messages: long(40, 50_000), compact: async () => ({ ok: false, error: { message: 'busy' } }), settings: { compactTokens: 100_000 } });
  assert.equal(await send('go on'), true);
  assert.equal(failing.log.compacted.length, 1, 'tried once');
  assert.equal(failing.log.sent.length, 1);
  assert.ok(failing.log.toasts.includes('Could not shorten this time, so it was sent in full.'));

  const paste = setup({ messages: long(4, 300_000), model: { contextWindow: 200_000 }, settings: { compactTokens: 100_000 } });
  assert.equal(await send('go on'), true);
  assert.equal(paste.log.sent.length, 1);

  const off = setup({ messages: long(40, 50_000), settings: { compactTokens: 100_000, autoCompact: false } });
  assert.equal(await send('go on'), true);
  assert.deepEqual([off.log.compacted.length, off.log.sent.length], [0, 1]);
});
