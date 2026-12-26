// An earlier message being rewritten (src/message-edit.js) is a draft like any other: it stays while
// another one is edited, while another chat is on screen and over a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
Object.assign(FakeElement.prototype, { setSelectionRange() {}, scrollIntoView() {}, requestSubmit() { this.fire('submit'); } });
const stored = new Map();
window.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
const { editForm, openEdit, restoreEdits } = await import('../src/message-edit.js');
const { draftOf, draftsJson, hasDraft, readDrafts } = await import('../src/drafts.js');

const user = (text) => ({ role: 'user', text });
const chat = (id, ...texts) => ({ id, title: id, messages: texts.flatMap((text) => [user(text), { role: 'assistant', text: 'ok' }]) });
const app = {
  tasks: [chat('a', 'first question of A', 'second question of A'), chat('b', 'question of B')], currentTaskId: 'a', toasts: [],
  // What src/app.js renderChat does with a message that is being edited.
  renderChat() { body.replaceChildren(...app.tasks.find((task) => task.id === app.currentTaskId).messages.map((message) => editForm(message) || new FakeElement('p'))); },
  showToast(text, options) { app.toasts.push([text, options]); },
};
const sent = [];
const ways = { send: (...args) => sent.push(args.slice(0, 3)), refocus() {} };
const [a, b] = app.tasks;
const edit = (task, at) => {
  app.currentTaskId = task.id;
  openEdit(app, task, task.messages[at], { words: task.messages[at].text, ...ways });
  return editForm(task.messages[at]).querySelector('textarea');
};
const type = (box, text) => { box.value = text; box.fire('input'); };

test('rewritten words stay when Edit is pressed on another message, in this chat or in another one', () => {
  type(edit(a, 0), 'a carefully rewritten first question');
  const other = edit(b, 0);
  other.fire('keydown', { key: 'Escape' });
  assert.equal(editForm(b.messages[0]), null);
  assert.deepEqual(app.toasts, [], 'nothing was typed there');
  app.currentTaskId = 'a';
  app.renderChat();
  assert.equal(body.querySelector('textarea').value, 'a carefully rewritten first question');
  // The second message of the same chat, too: both are open, and each keeps its words.
  edit(a, 2);
  assert.equal(body.querySelectorAll('textarea').length, 2);
  // One that was only opened closes when another one is.
  edit(a, 0);
  assert.deepEqual(body.querySelectorAll('textarea').map((box) => box.value), ['a carefully rewritten first question']);
});

test('Cancel can be taken back; Send again sends the words of its own message', () => {
  const form = editForm(a.messages[0]);
  form.querySelectorAll('button')[0].click();
  assert.equal(editForm(a.messages[0]), null);
  const [text, options] = app.toasts.pop();
  assert.equal(text, 'Your changes to this message are gone.');
  assert.deepEqual([options.chat, options.action.label], ['a', 'Undo']);
  options.action.run();
  assert.equal(editForm(a.messages[0]).querySelector('textarea').value, 'a carefully rewritten first question');
  editForm(a.messages[0]).querySelector('textarea').fire('keydown', { key: 'Enter' });
  assert.deepEqual(sent, [['a', a.messages[0], 'a carefully rewritten first question']]);
});

test('it is there again after a restart, and only on the message it was', () => {
  assert.equal(hasDraft('a'), true, 'so its tab is not the one that makes room');
  const back = readDrafts(draftsJson(new Map([['a', draftOf('a')]])), new Set(['a']));
  assert.deepEqual(back.get('a').edits, [{ at: 0, was: 'first question of A', text: 'a carefully rewritten first question' }]);
  // The app starts again: the same chats, read from the file.
  const again = { ...app, tasks: [chat('a', 'first question of A', 'second question of A')] };
  restoreEdits(again, { wordsOf: (message) => message.text, ...ways });
  assert.equal(editForm(again.tasks[0].messages[0]).querySelector('textarea').value, 'a carefully rewritten first question');
  const changed = { ...app, tasks: [chat('a', 'something else')] };
  restoreEdits(changed, { wordsOf: (message) => message.text, ...ways });
  assert.equal(editForm(changed.tasks[0].messages[0]), null);
  assert.equal(readDrafts('[{"id":"a","edits":[{"at":-1,"was":"","text":""},null,7,{"at":1,"was":"x"}]}]', new Set(['a'])).get('a').edits.length, 0);
});
