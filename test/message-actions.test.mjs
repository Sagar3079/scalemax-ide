import test from 'node:test';
import assert from 'node:assert/strict';

// A small stand-in for the page: the app's own question sheet (src/confirm-dialog.js), and nothing else.
const listeners = {};
const part = (id) => ({ id, textContent: '', hidden: false, isConnected: true, classList: { toggle() {} }, focus() {}, replaceChildren(...nodes) { this.children = nodes; }, addEventListener(type, run) { (listeners[`${id}:${type}`] ||= []).push(run); } });
const parts = Object.fromEntries(['confirm-title', 'confirm-context', 'confirm-message', 'confirm-details', 'confirm-note', 'confirm-cancel', 'confirm-other', 'confirm-accept'].map((id) => [id, part(id)]));
const dialog = { ...part('confirm-dialog'), open: false, querySelector: (selector) => parts[selector.slice(1)] || null, close() { this.open = false; } };
// The questions that were asked, each answered at once with the next of `answers`.
const asked = [];
const answers = [];
dialog.showModal = () => {
  dialog.open = true;
  asked.push(parts['confirm-title'].textContent);
  const press = { confirm: 'confirm-accept', other: 'confirm-other', cancel: 'confirm-cancel' }[answers.shift() || 'cancel'];
  setTimeout(() => listeners[`${press}:click`].forEach((run) => run()), 0);
};
globalThis.HTMLElement ??= class {};
globalThis.window = globalThis;
globalThis.document = {
  addEventListener() {}, activeElement: null, querySelector: () => null, querySelectorAll: () => [],
  getElementById: (id) => (id === 'confirm-dialog' ? dialog : null), createElement: (tag) => part(tag),
};

const { askedIndex, modelName, ownWords, pickVoice, sendEdited, tryAgain } = await import('../src/message-actions-ui.js');
const { showVersion, versionsAt } = await import('../src/versions.mjs');

const user = (text, extra = {}) => ({ role: 'user', text, time: 1, ...extra });
const reply = (text, extra = {}) => ({ role: 'assistant', text, time: 2, ...extra });
const changed = (id, ...files) => ({ changes: { id, files: files.map((path) => ({ path, status: 'modified', added: 1, removed: 0 })) } });
const words = (task) => task.messages.map((message) => message.text);

// An app with one task whose replies come from `answer` (its text, or null for none).
function setup(messages, { answer = () => 'new answer', undo, compact = async () => true, ...extra } = {}) {
  const task = { id: 't', title: 'My task', messages, folder: { path: '/p', name: 'p' }, updatedAt: 1 };
  const log = { sent: [], toasts: [], undone: [], removed: [] };
  asked.length = 0;
  answers.length = 0;
  const app = {
    tasks: [task], replies: new Map(), compactingTasks: new Set(), demoBusy: false, leaving: false, currentTaskId: 't',
    workspace: { root: '', tabs: [] }, provider: { model: 'a' }, providerCatalog: [],
    currentTask: () => task, canReply: () => true, isBrowserPreview: () => false, replyFolder: async () => '/p',
    compactIfNeeded: compact, renderChat() {}, updateTask() {}, updateSendEnabled() {}, showConnectModel() { log.connect = true; },
    showToast: (text) => log.toasts.push(text),
    appendMessage(role, text, id, more = {}) {
      task.messages.push({ role, text, time: 3, ...(more.images?.length ? { images: more.images } : {}), ...(more.typed ? { typed: more.typed } : {}) });
    },
    async runReply(of, request) {
      log.sent.push({ ...request, words: words(of) });
      const text = await answer(request);
      if (text !== null) of.messages.push(reply(text));
      return text !== null;
    },
    ...extra,
  };
  window.scalemaxAPI = {
    checkpoints: {
      undo: async ({ id }) => { log.undone.push(id); return undo ? undo(id) : { ok: true, data: { results: [{ path: 'a.js', ok: true }] } }; },
      remove: async ({ ids }) => { log.removed.push(...ids); return { ok: true }; },
    },
  };
  return { app, task, log };
}

test('whose words a message is, and what a reply answers', () => {
  assert.equal(ownWords(user('hello')), 'hello');
  assert.equal(ownWords(user('a long prompt', { typed: '/plan it' })), '/plan it');
  assert.equal(ownWords(user('written by the app', { typed: '' })), null);
  assert.equal(ownWords(reply('x')), null);
  const messages = [user('q'), reply('a'), reply('b'), user('r'), reply('c')];
  assert.deepEqual([1, 2, 4].map((index) => askedIndex(messages, index)), [0, 0, 3]);
  assert.equal(askedIndex([reply('a')], 0), -1);
});

test('the name of the model that answered', () => {
  const app = { providerCatalog: [{ id: 'lab/one', displayName: 'Model One' }] };
  assert.equal(modelName(app, reply('x', { metrics: { model: 'lab/one' } })), 'Model One');
  assert.equal(modelName(app, reply('x', { metrics: { model: 'lab/two' } })), 'two');
  assert.equal(modelName(app, reply('x')), '');
});

test('Try again asks the same question; the first answer stays as a version', async () => {
  const { app, task, log } = setup([user('q'), reply('first')]);
  assert.equal(await tryAgain(app, 't', task.messages[1], { model: 'b' }), true);
  assert.deepEqual(words(task), ['q', 'new answer']);
  assert.deepEqual(log.sent, [{ text: 'q', command: '', folder: '/p', model: 'b', words: ['q'] }], 'the answer being replaced is not shown to the model');
  assert.deepEqual(versionsAt(task, 1), { at: 1, current: 1, count: 2 });
  assert.deepEqual(asked, []);
  showVersion(task, 1, 0);
  assert.deepEqual(words(task), ['q', 'first']);
});

test('Try again on an earlier reply sets the later messages aside, and says so', async () => {
  const { app, task, log } = setup([user('q'), reply('first'), user('more'), reply('second')]);
  await tryAgain(app, 't', task.messages[1]);
  assert.deepEqual(words(task), ['q', 'new answer']);
  assert.match(log.toasts[0], /arrows/);
  showVersion(task, 1, 0);
  assert.deepEqual(words(task), ['q', 'first', 'more', 'second']);
});

test('no new answer came: the one before is back', async () => {
  for (const options of [{ answer: () => null }, { compact: async () => false }]) {
    const { app, task } = setup([user('q'), reply('first')], options);
    await tryAgain(app, 't', task.messages[1]);
    assert.deepEqual(words(task), ['q', 'first']);
    assert.equal(task.versions?.length || 0, 0);
  }
});

test('nothing starts while a reply is on its way, or without a model', async () => {
  const busy = setup([user('q'), reply('first')]);
  busy.app.replies.set('t', {});
  assert.equal(await tryAgain(busy.app, 't', busy.task.messages[1]), false);
  assert.match(busy.log.toasts[0], /Wait for the reply/);
  const none = setup([user('q'), reply('first')], { canReply: () => false });
  assert.equal(await tryAgain(none.app, 't', none.task.messages[1]), false);
  assert.equal(none.log.connect, true);
  assert.deepEqual(words(none.task), ['q', 'first']);
  // Two presses are one request.
  let release;
  const twice = setup([user('q'), reply('first')], { answer: () => new Promise((resolve) => { release = () => resolve('late'); }) });
  const first = tryAgain(twice.app, 't', twice.task.messages[1]);
  const message = twice.task.messages[1];
  assert.equal(await tryAgain(twice.app, 't', message), false);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  release();
  await first;
  assert.equal(twice.log.sent.length, 1);
});

test('files a reply changed: put back, kept, or nothing happens', async () => {
  const messages = () => [user('q'), reply('one', changed('chat-1', 'a.js')), user('r'), reply('two', changed('chat-2', 'a.js', 'b.js'))];

  const cancel = setup(messages());
  answers.push('cancel');
  assert.equal(await tryAgain(cancel.app, 't', cancel.task.messages[1]), false);
  assert.deepEqual(asked, ['What about the changed files?']);
  assert.match(parts['confirm-message'].textContent, /changed 2 files/);
  assert.deepEqual([cancel.log.undone, cancel.log.sent, words(cancel.task)], [[], [], ['q', 'one', 'r', 'two']]);

  const keep = setup(messages());
  answers.push('other');
  await tryAgain(keep.app, 't', keep.task.messages[1]);
  assert.deepEqual([keep.log.undone, keep.log.sent.length], [[], 1]);

  const back = setup(messages());
  answers.push('confirm');
  await tryAgain(back.app, 't', back.task.messages[1]);
  assert.deepEqual(back.log.undone, ['chat-2', 'chat-1'], 'the newest first');
  assert.equal(back.log.sent.length, 1);
  assert.deepEqual(back.log.removed, [], 'the version that is set aside keeps its record');

  // Only what comes after the place it starts again counts.
  const later = setup(messages());
  answers.push('confirm');
  await tryAgain(later.app, 't', later.task.messages[3]);
  assert.deepEqual(later.log.undone, ['chat-2']);
});

test('a file that cannot be put back is asked about before going on', async () => {
  const undo = () => ({ ok: false, error: { message: 'The file was changed since.' } });
  const stop = setup([user('q'), reply('one', changed('chat-1', 'a.js'))], { undo });
  answers.push('confirm', 'cancel');
  assert.equal(await tryAgain(stop.app, 't', stop.task.messages[1]), false);
  assert.equal(asked.length, 2);
  assert.match(asked[1], /could not be put back/);
  assert.equal(stop.log.sent.length, 0);
  // Unsaved work in the editor is never written over.
  const dirty = setup([user('q'), reply('one', changed('chat-1', 'a.js'))]);
  dirty.app.workspace = { root: '/p', tabs: [{ path: 'a.js', dirty: true }] };
  answers.push('confirm');
  assert.equal(await tryAgain(dirty.app, 't', dirty.task.messages[1]), false);
  assert.deepEqual([dirty.log.undone, dirty.log.toasts], [[], ['Save or close a.js in the editor first.']]);
});

test('Edit sends the new words; the old message and its answer stay as a version', async () => {
  const picture = [{ id: 'm-0123456789abcdef', name: 'a.png' }];
  const { app, task, log } = setup([user('Hello', { images: picture }), reply('Hi'), user('more'), reply('yes')]);
  assert.equal(await sendEdited(app, 't', task.messages[0], 'Good evening'), true);
  assert.deepEqual(words(task), ['Good evening', 'new answer']);
  assert.deepEqual(task.messages[0].images, picture, 'its pictures go with it');
  assert.equal(task.title, 'My task', 'a name the user gave stays');
  assert.equal(log.sent[0].text, 'Good evening');
  assert.deepEqual(versionsAt(task, 0), { at: 0, current: 1, count: 2 });
  showVersion(task, 0, 0);
  assert.deepEqual(words(task), ['Hello', 'Hi', 'more', 'yes']);
});

test('an edited message stays, even when its answer does not come', async () => {
  const { app, task } = setup([user('Hello'), reply('Hi')], { answer: () => null });
  await sendEdited(app, 't', task.messages[0], 'Good evening');
  assert.deepEqual(words(task), ['Good evening']);
  assert.deepEqual(versionsAt(task, 0), { at: 0, current: 1, count: 2 });
  // A message that is not there any more changes nothing.
  assert.equal(await sendEdited(app, 't', user('gone'), 'x'), false);
});

test('a conversation too long to keep twice is offered as a new task', async () => {
  const { app, task, log } = setup([user('q'), reply('x'.repeat(500_000))]);
  answers.push('cancel');
  assert.equal(await tryAgain(app, 't', task.messages[1]), false);
  assert.deepEqual(asked, ['Go on in a new task?']);
  assert.equal(log.sent.length, 0);
  assert.equal(task.messages.length, 2);
});

test('the voice for a language', () => {
  const list = [{ lang: 'en-US', default: true, localService: true }, { lang: 'hi_IN', localService: false }, { lang: 'hi-IN', localService: true }, { lang: 'en-GB', localService: true }];
  assert.equal(pickVoice(list, 'hi'), list[2]);
  assert.equal(pickVoice(list, '', 'en-GB'), list[3]);
  assert.equal(pickVoice(list, '', 'en-IN'), list[0]);
  assert.equal(pickVoice(list, 'ja'), null);
});
