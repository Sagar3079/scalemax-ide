/**
 * An earlier message being rewritten, in its own place (Edit under it, src/message-actions-ui.js).
 * What is typed there is a draft like any other: it stays with its message while another one is
 * edited, while another chat is on screen and over a restart (src/drafts.js). Send again, Cancel and
 * Escape end it; Cancel can be taken back.
 */
import { draftOf, noteDraft } from './drafts.js';

// message -> { form, box, first: its words as Edit was pressed, fit() }
const edits = new WeakMap();
const WAS = 500;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
};
const changed = (edit) => edit.box.value !== edit.first;

/** The form in place of a message that is being edited, or null (src/app.js renderChat). */
export function editForm(message) {
  const edit = message ? edits.get(message) : null;
  if (!edit) return null;
  // As high as its words once it is on the page.
  if (!edit.box.style.height) queueMicrotask(edit.fit);
  return edit.form;
}

// The rewritten messages of a chat, as they are stored: where each one is, what it said, what it says now.
function note(task) {
  draftOf(task.id).edits = task.messages.flatMap((message, at) => {
    const edit = edits.get(message);
    return edit && changed(edit) ? [{ at, was: edit.first.slice(0, WAS), text: edit.box.value }] : [];
  });
  noteDraft(task.id);
}

/** A message is not being edited any more (it was sent, or the user let go of it). */
export function dropEdit(app, taskId, message) {
  if (!edits.delete(message)) return;
  const task = app.tasks.find((item) => item.id === taskId);
  if (task) note(task);
}

function make(app, task, message, { words, text = words, send, refocus }) {
  const form = el('form', 'msg-edit');
  const box = el('textarea', 'msg-edit-text');
  box.setAttribute('aria-label', 'Your message');
  box.rows = 1;
  box.value = text;
  const row = el('div', 'msg-edit-actions');
  const cancel = el('button', 'button secondary compact', 'Cancel');
  const submit = el('button', 'button primary compact', 'Send again');
  submit.type = 'submit';
  row.append(el('span', 'msg-edit-hint', 'The old one is kept too'), cancel, submit);
  form.append(box, row);
  const edit = {
    form, box, first: words,
    fit() {
      submit.disabled = !box.value.trim();
      if (!box.isConnected) return;
      box.style.setProperty('height', 'auto');
      box.style.setProperty('height', `${Math.min(box.scrollHeight + 2, 320)}px`);
    },
  };
  const close = () => {
    const typed = changed(edit) ? box.value : '';
    dropEdit(app, task.id, message);
    app.renderChat();
    refocus(message);
    if (typed.trim()) {
      app.showToast('Your changes to this message are gone.', {
        chat: task.id, action: { label: 'Undo', run: () => openEdit(app, task, message, { words, text: typed, send, refocus }) },
      });
    }
  };
  box.addEventListener('input', () => {
    edit.fit();
    note(task);
  });
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  cancel.addEventListener('click', close);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (box.value.trim()) send(task.id, message, box.value.trim(), submit);
  });
  edits.set(message, edit);
  return edit;
}

/**
 * Edit was pressed under a message: its words in a field. One that is open already comes back as it is;
 * another one of this chat stays open as long as it has changes.
 * `send(taskId, message, words, button)` sends it; `refocus(message)` puts the keyboard back on its Edit.
 */
export function openEdit(app, task, message, { words, text, send, refocus }) {
  if (!task.messages.includes(message)) return;
  for (const other of task.messages) if (other !== message && edits.has(other) && !changed(edits.get(other))) edits.delete(other);
  const edit = edits.get(message) || make(app, task, message, { words, text, send, refocus });
  note(task);
  app.renderChat();
  edit.fit();
  edit.box.focus();
  edit.box.setSelectionRange(edit.box.value.length, edit.box.value.length);
  edit.form.scrollIntoView({ block: 'nearest' });
}

/** The messages that were being rewritten as the app closed. `wordsOf(message)`: what the user typed. */
export function restoreEdits(app, { wordsOf, send, refocus }) {
  let here = false;
  for (const task of app.tasks) {
    for (const { at, was, text } of draftOf(task.id).edits || []) {
      const message = task.messages[at];
      const words = message ? wordsOf(message) : null;
      if (!words || words.slice(0, WAS) !== was || edits.has(message)) continue;
      make(app, task, message, { words, text, send, refocus });
      here ||= task.id === app.currentTaskId;
    }
  }
  if (here) app.renderChat();
}
