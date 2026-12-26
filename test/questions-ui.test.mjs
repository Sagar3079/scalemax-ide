import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Questions the main process asks in the window's own sheet (src/questions-ui.js): the page shows
// main's question, says at once that it is showing, and sends the answer. A stand-in for the page:
// the sheet's parts and the preload bridge (window.scalemaxAPI.questions).
class FakeNode {
  constructor(id) {
    this.id = id;
    this.textContent = '';
    this.hidden = false;
    this.children = [];
    this.listeners = {};
    this.isConnected = true;
    this.classList = { toggle() {}, contains: () => false };
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ type }); }
  focus() { page.active = this; }
  replaceChildren(...nodes) { this.children = nodes; }
}
const page = { active: null, sheet: true };
globalThis.HTMLElement ??= FakeNode;
const parts = Object.fromEntries(['confirm-title', 'confirm-context', 'confirm-message', 'confirm-details', 'confirm-note', 'confirm-cancel', 'confirm-other', 'confirm-accept']
  .map((id) => [id, new FakeNode(id)]));
const dialog = new FakeNode('confirm-dialog');
dialog.open = false;
dialog.querySelector = (selector) => parts[selector.slice(1)] || null;
dialog.showModal = () => { dialog.open = true; };
dialog.close = () => {
  if (!dialog.open) return;
  dialog.open = false;
  queueMicrotask(() => dialog.dispatch('close'));
};
globalThis.document = {
  getElementById: (id) => (id === 'confirm-dialog' && page.sheet ? dialog : null),
  createElement: () => new FakeNode(''),
  get activeElement() { return page.active; },
};

const calls = [];
const bridge = {
  ask: null,
  cancel: null,
  onQuestion: (callback) => { bridge.ask = callback; },
  onCancel: (callback) => { bridge.cancel = callback; },
  shown: async (token) => { calls.push(['shown', token]); },
  answer: async (token, choice) => { calls.push(['answer', token, choice]); },
};
globalThis.window = { scalemaxAPI: { questions: bridge } };

const { describeQuestion, describeLeave, shortList, sheetQuestion, bindQuestions } = await import('../src/questions-ui.js');
const settle = () => new Promise((resolve) => setImmediate(resolve));
const take = () => calls.splice(0);

const LEAVE = {
  kind: 'leave', title: 'Close the window?', context: '', message: 'There are unsaved changes, or a reply is still running.',
  details: [], note: 'Replies that keep working in the background go on.', confirmLabel: 'Close anyway', otherLabel: '', cancelLabel: 'Cancel', danger: true,
};

test('the page answers main by itself once it loads, and only once', () => {
  assert.equal(typeof bridge.ask, 'function', 'bound when the module loaded');
  assert.equal(typeof bridge.cancel, 'function');
  assert.equal(bindQuestions(), false, 'a second bind does nothing');
});

test("main's question is shown in the sheet; the page says so at once, then sends the answer", async () => {
  bridge.ask({ token: 't1', question: LEAVE });
  await settle();
  assert.equal(dialog.open, true);
  assert.equal(parts['confirm-title'].textContent, 'Close the window?');
  assert.equal(parts['confirm-accept'].textContent, 'Close anyway');
  assert.equal(parts['confirm-other'].hidden, true);
  assert.deepEqual(take(), [['shown', 't1']], 'main stops waiting to ask another way');
  parts['confirm-accept'].dispatch('click');
  await settle();
  assert.deepEqual(take(), [['answer', 't1', 'confirm']]);
  assert.equal(dialog.open, false);
});

test('three answers: the second action and Cancel are told apart', async () => {
  const keep = { kind: 'keep-working', title: 'Keep working in the background?', message: 'A reply is still running.', confirmLabel: 'Keep working', otherLabel: 'Stop and close', cancelLabel: 'Cancel' };
  bridge.ask({ token: 't2', question: keep });
  await settle();
  assert.equal(parts['confirm-other'].textContent, 'Stop and close');
  assert.equal(parts['confirm-other'].hidden, false);
  parts['confirm-other'].dispatch('click');
  await settle();
  assert.deepEqual(take(), [['shown', 't2'], ['answer', 't2', 'other']]);

  bridge.ask({ token: 't3', question: keep });
  await settle();
  dialog.close(); // Escape
  await settle();
  assert.deepEqual(take(), [['shown', 't3'], ['answer', 't3', 'cancel']]);
});

test('the page adds what only it knows: the files with unsaved changes', async () => {
  describeQuestion('leave', () => describeLeave({ unsaved: ['src/a.js', 'notes.md'], replies: 1 }));
  bridge.ask({ token: 't4', question: LEAVE });
  await settle();
  assert.equal(parts['confirm-message'].textContent, '2 files have changes you have not saved, and a reply is still running. The unsaved changes will be lost.');
  assert.deepEqual(parts['confirm-details'].children.map((row) => row.textContent), ['src/a.js', 'notes.md']);
  assert.equal(parts['confirm-details'].hidden, false);
  assert.equal(parts['confirm-note'].textContent, LEAVE.note, "main's note stays while a reply runs");
  parts['confirm-cancel'].dispatch('click');
  await settle();
  assert.deepEqual(take(), [['shown', 't4'], ['answer', 't4', 'cancel']]);

  // A describer that fails, or one taken away: main's own words are enough.
  describeQuestion('leave', () => { throw new Error('no workspace'); });
  bridge.ask({ token: 't5', question: LEAVE });
  await settle();
  assert.equal(parts['confirm-message'].textContent, LEAVE.message);
  assert.equal(parts['confirm-details'].hidden, true);
  parts['confirm-cancel'].dispatch('click');
  await settle();
  take();
  describeQuestion('leave', null);
});

test('a question main takes back closes the sheet; another token does not', async () => {
  bridge.ask({ token: 't6', question: LEAVE });
  await settle();
  take();
  bridge.cancel({ token: 'someone-else' });
  await settle();
  assert.equal(dialog.open, true);
  bridge.cancel({ token: 't6' });
  await settle();
  assert.equal(dialog.open, false);
  assert.deepEqual(take(), [['answer', 't6', 'cancel']], 'main ignores it: the question is no longer open there');
});

test('a newer question of the page itself answers main "cancel"', async () => {
  const { askConfirm } = await import('../src/confirm-dialog.js');
  bridge.ask({ token: 't7', question: LEAVE });
  await settle();
  take();
  const own = askConfirm({ title: 'Delete task?' });
  await settle();
  assert.deepEqual(take(), [['answer', 't7', 'cancel']]);
  assert.equal(parts['confirm-title'].textContent, 'Delete task?');
  parts['confirm-accept'].dispatch('click');
  assert.equal(await own, true);
});

test('a page with no sheet says nothing, so main asks the old way', async () => {
  page.sheet = false;
  try {
    bridge.ask({ token: 't8', question: LEAVE });
    await settle();
    assert.deepEqual(take(), []);
    assert.equal(dialog.open, false);
  } finally {
    page.sheet = true;
  }
});

test('what is not a question is ignored', async () => {
  bridge.ask(undefined);
  bridge.ask({ token: '', question: LEAVE });
  bridge.ask({ token: 't9' });
  bridge.ask({ token: 7, question: LEAVE });
  await settle();
  assert.deepEqual(take(), []);
  assert.equal(dialog.open, false);
});

test('what the page knows about leaving, in plain words', () => {
  assert.equal(describeLeave({}), null, 'nothing to name: main says it');
  assert.equal(describeLeave(), null);
  assert.deepEqual(describeLeave({ replies: 1 }), { message: 'A reply is still running.' });
  assert.deepEqual(describeLeave({ replies: 2, compacting: 1 }), { message: '3 replies are still running.' });
  assert.deepEqual(describeLeave({ unsaved: ['a.js'] }), { message: '1 file has changes you have not saved. They will be lost.', details: ['a.js'], note: '' });
  assert.deepEqual(describeLeave({ unsaved: ['a.js', 'a.js', '', 4, 'b.js'], replies: -3 }).details, ['a.js', 'b.js']);
  assert.deepEqual(describeLeave({ commands: 1 }), { message: 'A command is still running in Terminal. The command will be stopped.', note: '' });
  assert.deepEqual(describeLeave({ commands: 2, replies: 1 }), { message: 'A reply is still running, and 2 commands are still running in Terminal. The commands will be stopped.' });
});

test('files that are not saved: Save, Don\'t save or Cancel, and Save saves before the window goes', async () => {
  const saves = [];
  let works = true;
  const save = async () => { saves.push('saved'); return works; };
  describeQuestion('leave', () => describeLeave({ unsaved: ['notes.md in shop-a'], save }));
  const ask = async (token, button) => {
    bridge.ask({ token, question: LEAVE });
    await settle();
    assert.deepEqual([parts['confirm-accept'].textContent, parts['confirm-other'].textContent, parts['confirm-cancel'].textContent], ['Save', "Don't save", 'Cancel']);
    assert.equal(parts['confirm-message'].textContent, '1 file has changes you have not saved.');
    parts[button].dispatch('click');
    await settle();
    return take().at(-1);
  };
  assert.deepEqual(await ask('s1', 'confirm-accept'), ['answer', 's1', 'confirm']);
  assert.deepEqual(saves, ['saved']);
  works = false;
  assert.deepEqual(await ask('s2', 'confirm-accept'), ['answer', 's2', 'cancel'], 'one that could not be saved keeps the window');
  saves.length = 0;
  assert.deepEqual(await ask('s3', 'confirm-other'), ['answer', 's3', 'confirm']);
  assert.deepEqual(await ask('s4', 'confirm-cancel'), ['answer', 's4', 'cancel']);
  assert.deepEqual(saves, []);
  describeQuestion('leave', null);
});

test('the sheet gets text only, bounded, and a short list', () => {
  assert.deepEqual(shortList(['a', 'b']), ['a', 'b']);
  assert.deepEqual(shortList(['1', '2', '3', '4', '5', '6', '7', '8']), ['1', '2', '3', '4', '5', 'and 3 more']);
  assert.deepEqual(shortList('nope'), []);
  const built = sheetQuestion({ ...LEAVE, title: 'x'.repeat(500), returnFocus: () => null, html: '<b>' }, { message: 7, details: [], note: '' });
  assert.equal(built.title.length, 160);
  assert.equal(built.message, LEAVE.message, 'a message that is not text is not used');
  assert.equal(built.note, '', "the page may take main's note away");
  assert.equal('returnFocus' in built, false);
  assert.equal('html' in built, false);
  assert.equal(sheetQuestion(null, null).title, 'Are you sure?');
});

test('the page is wired: the script is loaded and the app names its unsaved files', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(html, /<script type="module" src="questions-ui\.js"><\/script>/);
  assert.match(html, /<button id="confirm-other" class="button secondary" type="button" hidden><\/button>/);
  assert.match(app, /describeQuestion\('leave', \(\) => describeLeave\(this\.leaveState\(\)\)\)/);
});
