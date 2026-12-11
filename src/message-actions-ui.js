/**
 * What can be done with a message of the conversation, as small icon buttons under it:
 *   - your message: Copy, Edit (send it again in other words), Rewind, Fork;
 *   - a reply: Copy, Copy for WhatsApp, Read aloud, Try again (with another model too), Fork.
 * Editing and trying again never lose anything: what was there stays as a version, reached with the
 * arrows under the message (src/versions.mjs). When replies changed files, the app asks what to do
 * about those first. The pure halves are src/versions.mjs, src/sessions.mjs and src/reply-text.mjs.
 */
import { askChoice, askConfirm } from './confirm-dialog.js';
import { placePanel } from './controls.mjs';
import { chatModelOptions } from './composer-ui.js';
import { normalizeChanges } from './domain.mjs';
import { reviewProjectHooks } from './hooks-ui.js';
import { runSlashCommand } from './slash-ui.js';
import { changedReplies, rewindReport, undoOrder, unsharedChangeIds } from './sessions.mjs';
import { forkFrom, openRewind, taskBusy } from './sessions-ui.js';
import { isMediaMessage } from './media-job.mjs';
import { titleFromMessage } from './task-list.mjs';
import { canKeepVersion, showVersion, startVersion, undoVersion, versionsAt } from './versions.mjs';
import { bindFind } from './find-ui.js';
import { bindReading } from './reading-ui.js';
import { bindReplyTools, copyRich } from './reply-tools.js';
import { richHtml, scriptLanguage, speakableText, speechPieces, whatsappText } from './reply-text.mjs';
import { reloadTabs } from './workspace-ui.js';

const COPIED_MS = 1500;
const DETAILS_KEY = 'scalemax.chat.details';
const SVG = 'http://www.w3.org/2000/svg';

const ICONS = {
  copy: 'M6 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zM3.3 10.4a1 1 0 0 1-.8-1V3.5a1 1 0 0 1 1-1h5.9a1 1 0 0 1 1 .8',
  done: 'M3 8.6l3.2 3.2L13 4.8',
  edit: 'M3 13l.6-2.8 7.1-7.1a1.2 1.2 0 0 1 1.7 0l.5.5a1.2 1.2 0 0 1 0 1.7l-7.1 7.1L3 13zM9.6 4.2l2.2 2.2',
  rewind: 'M6 3.2 2.8 6.4 6 9.6M3 6.4h6.4a3.6 3.6 0 0 1 0 7.2H6.2',
  fork: 'M4.5 2a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 11a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM11.5 2a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 5v6M11.5 5v.7a2.6 2.6 0 0 1-2.6 2.6H7.1A2.6 2.6 0 0 0 4.5 10.9',
  whatsapp: 'M8 2.2a5.8 5.8 0 0 0-5 8.7l-.8 2.9 3-.8A5.8 5.8 0 1 0 8 2.2zM6 5.5c-.4 1 .2 2.3 1.2 3.3s2.3 1.6 3.3 1.2l.2-1.1-1.3-.7-.7.6c-.7-.3-1.2-.8-1.5-1.5l.6-.7L7.1 5.3z',
  read: 'M2.8 6.2h2L8 3.4v9.2L4.8 9.8h-2zM10.4 6a2.8 2.8 0 0 1 0 4M12.2 4.2a5.4 5.4 0 0 1 0 7.6',
  stop: 'M5 4.5h6a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-.5.5H5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5z',
  again: 'M13 8a5 5 0 1 1-1.5-3.6L13 5.8M13 2.8v3h-3',
  pick: 'M4.8 6.4 8 9.6l3.2-3.2',
  left: 'M9.6 4 5.6 8l4 4',
  right: 'M6.4 4l4 4-4 4',
  info: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 2.2zM8 7.4v3.4M8 5.2h.01',
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function drawIcon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'msg-icon-drawing');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

/** A small icon button under a message. (Its tooltip is its name too: src/tooltip-ui.js.) */
export function actionButton(name, label, onClick) {
  const button = element('button', 'msg-icon');
  button.dataset.action = name;
  button.title = label;
  button.append(drawIcon(name));
  button.addEventListener('click', (event) => onClick(event.currentTarget));
  return button;
}
function relabel(button, name, label) {
  button.replaceChildren(drawIcon(name));
  button.title = label;
}

// A tick on the button for a moment.
async function copyFrom(app, button, name, label, copy) {
  try {
    await copy();
  } catch {
    app.showToast('That could not be copied. Select the text and copy it instead.');
    return;
  }
  relabel(button, 'done', 'Copied');
  button.classList.add('is-done');
  clearTimeout(button.copyTimer);
  button.copyTimer = setTimeout(() => {
    relabel(button, name, label);
    button.classList.remove('is-done');
  }, COPIED_MS);
}

// ---- The rows under a message ------------------------------------------------------------------

/** What the user typed, when the sent text is not theirs; null for text the app wrote itself. */
export function ownWords(message) {
  if (message?.role !== 'user') return null;
  if (typeof message.typed === 'string') return message.typed || null;
  return message.text;
}

/** The reply's own place in the conversation: the message that asked for it, or -1. */
export function askedIndex(messages, index) {
  for (let at = index - 1; at >= 0; at -= 1) if (messages[at]?.role === 'user') return at;
  return -1;
}

/** Under one of the user's messages (src/app.js renderChat). */
export function renderUserActions(app, task, index) {
  const message = task?.messages[index];
  if (message?.role !== 'user') return null;
  const row = element('div', 'msg-actions');
  const words = ownWords(message);
  if (words !== null) row.append(actionButton('copy', 'Copy', (button) => copyFrom(app, button, 'copy', 'Copy', () => copyRich(words))));
  if (words !== null && !asksForMedia(task, index)) row.append(actionButton('edit', 'Edit', () => startEdit(app, task.id, message)));
  const back = actionButton('rewind', 'Rewind to here', (button) => openRewind(app, task.id, task.messages.indexOf(message), button));
  back.dataset.sessionAction = 'rewind';
  const fork = actionButton('fork', 'Fork into a new task from here', () => forkFrom(app, task.id, task.messages.indexOf(message)));
  fork.dataset.sessionAction = 'fork';
  const pager = renderVersions(app, task, index);
  row.append(back, fork, ...(pager ? [pager] : []));
  return row;
}

/** Under a reply, after its time (src/app.js renderChat). */
export function renderReplyActions(app, task, index) {
  const message = task?.messages[index];
  if (message?.role !== 'assistant') return null;
  const row = element('div', 'msg-actions is-reply');
  const asked = askedIndex(task.messages, index);
  // Tried again: the versions begin at the first reply to the message that was asked.
  const pager = asked >= 0 && index === asked + 1 ? renderVersions(app, task, index) : null;
  if (pager) row.append(pager);
  // A picture or a video has its own buttons (src/media-chat.js).
  const media = isMediaMessage(message);
  if (message.text && !media) {
    row.append(
      actionButton('copy', 'Copy', (button) => copyFrom(app, button, 'copy', 'Copy', () => copyRich(message.text, richHtml(message.text)))),
      actionButton('whatsapp', 'Copy for WhatsApp', (button) => copyFrom(app, button, 'whatsapp', 'Copy for WhatsApp', () => copyRich(whatsappText(message.text)))),
    );
    const read = actionButton('read', 'Read aloud', () => toggleReading(app, task.id, message));
    read.dataset.readAloud = '';
    readers.set(read, message);
    showReading(read);
    row.append(read);
  }
  if (asked >= 0 && !media) {
    const again = actionButton('again', 'Try again', (button) => tryAgain(app, task.id, message, { opener: button }));
    const others = actionButton('pick', 'Try again with another model', (button) => openModels(app, task.id, message, button));
    others.classList.add('msg-icon-narrow');
    others.setAttribute('aria-haspopup', 'menu');
    const pair = element('span', 'msg-icon-pair');
    pair.append(again, ...(chatModelOptions(app).length > 1 ? [others] : []));
    row.append(pair);
  }
  row.append(actionButton('fork', 'Fork into a new task from here', () => forkFrom(app, task.id, task.messages.indexOf(message))));
  if (message.metrics || message.elapsedMs) {
    const details = actionButton('info', detailsShown() ? 'Hide details' : 'Show details', (button) => {
      showDetails(!detailsShown());
      button.focus();
    });
    details.dataset.replyDetails = '';
    row.append(details);
  }
  return row;
}

/** The model that wrote a reply, as people know it; '' when that was not kept. */
export function modelName(app, message) {
  const id = message?.metrics?.model;
  if (typeof id !== 'string' || !id) return '';
  return (app.providerCatalog || []).find((item) => item?.id === id)?.displayName || id.split('/').pop();
}

function asksForMedia(task, index) {
  return isMediaMessage(task.messages[index]) || isMediaMessage(task.messages[index + 1]);
}

function refuseBusy(app, taskId) {
  if (!taskBusy(app, taskId)) return false;
  app.showToast('Wait for the reply to finish, or stop it first.');
  return true;
}

// ---- Tokens, cost and time: shown when asked for ------------------------------------------------

function detailsShown() {
  return document.body.classList.contains('show-reply-details');
}
function showDetails(on) {
  document.body.classList.toggle('show-reply-details', on);
  try { window.localStorage.setItem(DETAILS_KEY, on ? '1' : ''); } catch { /* for this run only then */ }
  for (const button of document.querySelectorAll('[data-reply-details]')) relabel(button, 'info', on ? 'Hide details' : 'Show details');
}

// ---- Versions: ‹ 1/2 › ----------------------------------------------------------------------------

function renderVersions(app, task, index) {
  const found = versionsAt(task, index);
  if (!found) return null;
  const pager = element('span', 'msg-versions');
  pager.setAttribute('role', 'group');
  pager.setAttribute('aria-label', 'Versions');
  const step = (by, name, label) => {
    const button = actionButton(name, label, () => switchVersion(app, task.id, index, found.current + by, name));
    button.disabled = found.current + by < 0 || found.current + by >= found.count;
    return button;
  };
  const count = element('span', 'msg-versions-count', `${found.current + 1}/${found.count}`);
  count.setAttribute('aria-label', `Version ${found.current + 1} of ${found.count}`);
  pager.append(step(-1, 'left', 'Show the version before'), count, step(1, 'right', 'Show the next version'));
  pager.dataset.versionsAt = String(index);
  return pager;
}

function switchVersion(app, taskId, at, index, focus) {
  const task = app.tasks.find((item) => item.id === taskId);
  if (!task || refuseBusy(app, taskId)) return;
  stopReading();
  const before = changedReplies(task.messages.slice(at)).length;
  if (!showVersion(task, at, index)) return;
  app.updateTask(task, task.updatedAt);
  app.renderChat();
  app.renderFolder?.();
  const pager = document.querySelector(`.msg-versions[data-versions-at="${at}"]`);
  (pager?.querySelector(`[data-action="${focus}"]:not(:disabled)`) || pager?.querySelector('button:not(:disabled)'))?.focus();
  pager?.closest('.chat-bubble')?.scrollIntoView({ block: 'nearest' });
  if (before || changedReplies(task.messages.slice(at)).length) app.showToast('Files in the folder stay as they are now.');
}

/**
 * Under the last message when an answer that was asked for again never came: the one before is a
 * press away.
 */
export function renderMissingVersion(app, task) {
  const length = task?.messages.length || 0;
  const found = length ? versionsAt(task, length) : null;
  if (!found || taskBusy(app, task.id)) return null;
  const row = element('div', 'msg-missing-version');
  row.append(element('span', '', 'No new answer came.'));
  const back = element('button', 'button secondary compact', 'Show the earlier one');
  back.addEventListener('click', () => switchVersion(app, task.id, length, found.current > 0 ? found.current - 1 : found.current + 1, 'left'));
  row.append(back);
  return row;
}

// ---- Files that replies changed ---------------------------------------------------------------------

// Before replies are set aside: what to do about the files they changed. True to go on.
async function settleFiles(app, task, at, opener) {
  const replies = changedReplies(task.messages.slice(at)).filter((reply) => reply.files.length);
  const files = [...new Set(replies.flatMap((reply) => reply.files))];
  if (!files.length) return true;
  const choice = await askChoice({
    title: 'What about the changed files?',
    context: task.title,
    message: `The answer you are replacing changed ${plural(files.length, 'file')}. Put ${files.length === 1 ? 'it' : 'them'} back as ${files.length === 1 ? 'it was' : 'they were'} before, or keep the changes and go on from there.`,
    details: files.length > 6 ? [...files.slice(0, 5), `and ${files.length - 5} more`] : files,
    note: 'A file you changed yourself since is left as it is.',
    confirmLabel: 'Put files back',
    otherLabel: 'Keep changes',
    cancelLabel: 'Cancel',
    returnFocus: opener,
  });
  if (choice === 'other') return true;
  if (choice !== 'confirm') return false;
  return putBack(app, task, replies, files);
}

async function putBack(app, task, replies, files) {
  const api = window.scalemaxAPI?.checkpoints;
  const folder = task.folder?.path || '';
  const unsaved = folder && folder === app.workspace.root ? (app.workspace.tabs || []).find((tab) => tab.dirty && files.includes(tab.path)) : null;
  if (unsaved) {
    app.showToast(`Save or close ${unsaved.path} in the editor first.`);
    return false;
  }
  if (!api?.undo) {
    app.showToast('Putting files back needs the desktop app.');
    return false;
  }
  // Newest reply first: a file two replies changed goes back one step at a time.
  const outcomes = [];
  for (const reply of undoOrder({ replies })) {
    let result;
    try {
      result = await api.undo({ id: reply.id });
    } catch (error) {
      result = { ok: false, error: { message: error?.message } };
    }
    outcomes.push({ id: reply.id, ok: Boolean(result?.ok), results: result?.data?.results || [], error: result?.error?.message || '', kept: [] });
    // The version that is set aside remembers that its files were put back.
    const message = task.messages.find((item) => item.changes?.id === reply.id);
    const changes = result?.ok ? normalizeChanges(result.data?.changes) : null;
    if (message && changes) message.changes = changes;
  }
  // Shown as put back, whatever is decided next.
  app.updateTask(task, task.updatedAt);
  if (app.currentTaskId === task.id) app.renderChat();
  const report = rewindReport(outcomes);
  if (folder && folder === app.workspace.root && report.restored.length) {
    void app.refreshWorkspace?.();
    void reloadTabs(app, report.restored);
  }
  if (!report.notRestored.length) return true;
  const left = report.notRestored;
  return askConfirm({
    title: `${plural(left.length, 'file')} could not be put back`,
    context: task.title,
    message: report.restored.length ? `${plural(report.restored.length, 'file was', 'files were')} put back. The rest stay as they are:` : 'They stay as they are:',
    details: left.slice(0, 6).map((item) => item.message),
    confirmLabel: 'Go on anyway',
    cancelLabel: 'Cancel',
  });
}

// What the app needs before it can ask a model: the folder, or '' when it cannot (and said why).
async function readyFolder(app, task) {
  if (!app.canReply() && !app.isBrowserPreview()) {
    app.showConnectModel();
    return '';
  }
  const folder = await app.replyFolder(task);
  if (folder && app.canReply()) await reviewProjectHooks(app, folder);
  return folder;
}

// A conversation too long to keep twice goes on in a copy of its own instead.
async function offerFork(app, task, index, opener) {
  const answer = await askConfirm({
    title: 'Go on in a new task?',
    context: task.title,
    message: 'This part of the conversation is too long to keep as a second version. A new task can start from here, and this one stays as it is.',
    confirmLabel: 'New task',
    cancelLabel: 'Cancel',
    returnFocus: opener,
  });
  if (answer) forkFrom(app, task.id, index);
}

function cut(app, task, at) {
  const dropped = startVersion(task, at);
  const forget = dropped?.length ? unsharedChangeIds(app.tasks, task, dropped) : [];
  if (forget.length) void window.scalemaxAPI?.checkpoints?.remove?.({ ids: forget });
  app.updateTask(task);
}
// Nothing came of it: the version before is on show again.
function uncut(app, task, at) {
  if (app.leaving || !app.tasks.includes(task) || !undoVersion(task, at)) return;
  app.updateTask(task, task.updatedAt);
  if (app.currentTaskId === task.id) app.renderChat();
}

// The answer itself; in the browser preview a labelled demo.
async function answer(app, task, request) {
  if (app.canReply()) return app.runReply(task, request);
  app.demoBusy = true;
  app.updateSendEnabled();
  await new Promise((resolve) => window.setTimeout(resolve, 400));
  app.appendMessage('assistant', app.localDemoReply(request.text), task.id);
  app.demoBusy = false;
  app.updateSendEnabled();
  return true;
}

// ---- Try again --------------------------------------------------------------------------------------

const starting = new Set();
// One thing at a time per task, from the first press to the answer.
async function once(taskId, run) {
  if (starting.has(taskId)) return false;
  starting.add(taskId);
  try {
    return await run();
  } finally {
    starting.delete(taskId);
  }
}

/** Asks for a reply again: the same question, the same model or `model`. */
export function tryAgain(app, taskId, message, { model = '', opener = null } = {}) {
  return once(taskId, async () => {
    const task = app.tasks.find((item) => item.id === taskId);
    const index = task ? task.messages.indexOf(message) : -1;
    const asked = index < 0 ? -1 : askedIndex(task.messages, index);
    if (asked < 0 || refuseBusy(app, taskId)) return false;
    const at = asked + 1;
    const question = task.messages[asked];
    if (!canKeepVersion(task, at)) {
      await offerFork(app, task, asked, opener);
      return false;
    }
    const folder = await readyFolder(app, task);
    if (!folder || !(await settleFiles(app, task, at, opener))) return false;
    if (!app.tasks.includes(task) || app.leaving || taskBusy(app, taskId) || task.messages[index] !== message) return false;
    stopReading();
    const later = task.messages.length - 1 > index;
    cut(app, task, at);
    if (app.currentTaskId === taskId) app.renderChat({ toBottom: true });
    if (app.canReply() && !(await app.compactIfNeeded(task))) {
      uncut(app, task, at);
      return false;
    }
    if (!app.tasks.includes(task) || app.leaving) return false;
    if (later) app.showToast('The messages after it stay with the first answer: use the arrows to go back.');
    await answer(app, task, { text: question.text, command: typeof question.command === 'string' ? question.command : '', folder, model });
    uncut(app, task, at);
    return true;
  });
}

let menu = null;
function closeModels() {
  if (menu?.matches(':popover-open')) menu.hidePopover();
}
function openModels(app, taskId, message, opener) {
  if (menu?.matches(':popover-open') && menu.opener === opener) {
    closeModels();
    return;
  }
  if (refuseBusy(app, taskId)) return;
  menu?.remove();
  menu = element('div', 'composer-menu msg-model-menu');
  menu.popover = 'auto';
  menu.opener = opener;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Try again with another model');
  menu.append(element('div', 'composer-menu-title', 'Try again with'));
  const used = message.metrics?.model || app.provider?.model;
  for (const model of chatModelOptions(app)) {
    if (model.available === false) continue;
    const option = element('button', 'composer-menu-option');
    option.setAttribute('role', 'menuitem');
    option.append(element('span', 'composer-menu-option-name', model.displayName || model.id));
    if (model.id === used) option.append(element('span', 'composer-menu-option-desc', 'Wrote this answer'));
    option.addEventListener('click', () => {
      closeModels();
      void tryAgain(app, taskId, message, { model: model.id === app.provider?.model ? '' : model.id, opener });
    });
    menu.append(option);
  }
  menu.addEventListener('keydown', (event) => {
    const options = [...menu.querySelectorAll('.composer-menu-option')];
    const at = options.indexOf(document.activeElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: options.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    options[(next + options.length) % options.length]?.focus();
  });
  menu.addEventListener('toggle', (event) => {
    const open = event.newState === 'open';
    opener.setAttribute('aria-expanded', String(open));
    if (!open && menu?.contains(document.activeElement)) opener.focus();
  });
  document.body.append(menu);
  menu.showPopover();
  const spot = placePanel({
    anchor: opener.getBoundingClientRect(),
    panel: { width: menu.offsetWidth, height: menu.offsetHeight },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    prefer: 'above',
  });
  menu.style.setProperty('left', `${spot.left}px`);
  menu.style.setProperty('top', `${spot.top}px`);
  menu.style.setProperty('max-height', `${Math.min(spot.maxHeight, 360)}px`);
  menu.querySelector('.composer-menu-option')?.focus();
}

// ---- Edit ---------------------------------------------------------------------------------------------

// The message being edited and its form, which stays as it is while the conversation is drawn again.
const editing = { message: null, form: null };

/** The form in place of a message that is being edited, or null (src/app.js renderChat). */
export function editForm(message) {
  return message && editing.message === message ? editing.form : null;
}

function endEdit(app) {
  const message = editing.message;
  editing.message = null;
  editing.form = null;
  if (message) app.renderChat();
}

function startEdit(app, taskId, message) {
  if (refuseBusy(app, taskId)) return;
  const form = element('form', 'msg-edit');
  const box = element('textarea', 'msg-edit-text');
  box.setAttribute('aria-label', 'Your message');
  box.rows = 1;
  box.value = ownWords(message) || '';
  const row = element('div', 'msg-edit-actions');
  const cancel = element('button', 'button secondary compact', 'Cancel');
  const send = element('button', 'button primary compact', 'Send again');
  send.type = 'submit';
  row.append(element('span', 'msg-edit-hint', 'The old one is kept too'), cancel, send);
  form.append(box, row);
  const fit = () => {
    box.style.setProperty('height', 'auto');
    box.style.setProperty('height', `${Math.min(box.scrollHeight + 2, 320)}px`);
    send.disabled = !box.value.trim();
  };
  const close = () => {
    const index = app.currentTask()?.messages.indexOf(message) ?? -1;
    endEdit(app);
    document.querySelectorAll('.chat-bubble.user')[userOrdinal(app, index)]?.querySelector('[data-action="edit"]')?.focus();
  };
  box.addEventListener('input', fit);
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
    const text = box.value.trim();
    if (text) void sendEdited(app, taskId, message, text, send);
  });
  editing.message = message;
  editing.form = form;
  app.renderChat();
  fit();
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  form.scrollIntoView({ block: 'nearest' });
}

// Which of the bubbles on the user's side message `index` is.
function userOrdinal(app, index) {
  return (app.currentTask()?.messages || []).slice(0, Math.max(0, index)).filter((message) => message.role === 'user').length;
}

// Whether a task's title was taken from this message (src/task-list.mjs; before that its first 40 letters).
const titledBy = (title, text) => title === titleFromMessage(text) || title === (text.length > 40 ? `${text.slice(0, 40)}…` : text);

/** Sends one of the user's messages again as `typed`; the one it was, and what followed, stay as a version. */
export function sendEdited(app, taskId, message, typed, opener = null) {
  return once(taskId, async () => {
    const task = app.tasks.find((item) => item.id === taskId);
    const at = task ? task.messages.indexOf(message) : -1;
    if (at < 0 || refuseBusy(app, taskId)) return false;
    let text = typed;
    let command = '';
    // A "/command" is written out the way the message box does it.
    if (typed.startsWith('/')) {
      const slash = await runSlashCommand(app, typed);
      if (slash?.handled) {
        endEdit(app);
        return false;
      }
      if (slash?.prompt) ({ prompt: text, command } = slash);
    }
    if (!canKeepVersion(task, at)) {
      await offerFork(app, task, at, opener);
      return false;
    }
    const folder = await readyFolder(app, task);
    if (!folder || !(await settleFiles(app, task, at, opener))) return false;
    if (!app.tasks.includes(task) || app.leaving || taskBusy(app, taskId) || task.messages[at] !== message) return false;
    stopReading();
    const title = titledBy(task.title, message.text) ? '' : task.title;
    const { mode } = task;
    cut(app, task, at);
    if (app.canReply() && !(await app.compactIfNeeded(task, text, message.files || []))) {
      uncut(app, task, at);
      return false;
    }
    if (!app.tasks.includes(task) || app.leaving) return false;
    editing.message = null;
    editing.form = null;
    app.appendMessage('user', text, taskId, { images: message.images, files: message.files, command, ...(command ? { typed } : {}) });
    // A name the user gave the task stays, and so does its product.
    if ((title && task.title !== title) || (mode && task.mode !== mode)) {
      if (title) task.title = title;
      if (mode) task.mode = mode;
      app.updateTask(task, task.updatedAt);
    }
    await answer(app, task, { text, command, folder });
    return true;
  });
}

// ---- Read aloud ------------------------------------------------------------------------------------------

// The message being read, and the buttons of the messages on the page.
const reading = { message: null, taskId: '', run: 0 };
const readers = new WeakMap();

function showReading(button) {
  const on = Boolean(reading.message) && readers.get(button) === reading.message;
  if (button.classList.contains('is-on') === on && button.dataset.shown) return;
  button.dataset.shown = '1';
  button.classList.toggle('is-on', on);
  relabel(button, on ? 'stop' : 'read', on ? 'Stop reading' : 'Read aloud');
}
function showAllReading() {
  for (const button of document.querySelectorAll('[data-read-aloud]')) showReading(button);
}

/** Stops whatever is being read aloud. */
export function stopReading() {
  if (!reading.message) return;
  reading.run += 1;
  reading.message = null;
  window.speechSynthesis?.cancel();
  showAllReading();
}

// The voices come a moment after they are first asked for.
function voices() {
  const synth = window.speechSynthesis;
  const list = synth.getVoices();
  if (list.length) return Promise.resolve(list);
  return new Promise((resolve) => {
    const done = () => resolve(synth.getVoices());
    synth.addEventListener('voiceschanged', done, { once: true });
    window.setTimeout(done, 1500);
  });
}
/** The best of `list` for a language ("hi"): one on this computer, the default first. */
export function pickVoice(list, language, preferred = '') {
  const wanted = (language || preferred || 'en').toLowerCase();
  const score = (voice) => {
    const lang = String(voice.lang || '').toLowerCase().replace('_', '-');
    if (lang.split('-')[0] !== wanted.split('-')[0]) return -1;
    return (lang === wanted ? 4 : 0) + (voice.default ? 2 : 0) + (voice.localService ? 1 : 0);
  };
  return [...list].map((voice) => [score(voice), voice]).filter(([points]) => points >= 0).sort((left, right) => right[0] - left[0])[0]?.[1] || null;
}

async function toggleReading(app, taskId, message) {
  if (reading.message === message) {
    stopReading();
    return;
  }
  stopReading();
  const synth = window.speechSynthesis;
  const pieces = speechPieces(speakableText(message.text));
  if (!synth || typeof SpeechSynthesisUtterance !== 'function' || !pieces.length) {
    app.showToast(pieces.length ? 'This computer cannot read aloud.' : 'There are no words to read here.');
    return;
  }
  const run = reading.run += 1;
  reading.message = message;
  reading.taskId = taskId;
  showAllReading();
  // One voice at a time: ScaleMax Voice reading an answer (src/voice-ui.js) stops.
  window.dispatchEvent?.(new CustomEvent('scalemax:system-reading'));
  const list = await voices();
  if (reading.run !== run) return;
  if (!list.length) {
    stopReading();
    app.showToast('No voice is installed on this computer. Add one in its speech settings.');
    return;
  }
  const language = scriptLanguage(pieces.join(' '));
  const voice = pickVoice(list, language, language ? '' : navigator.language);
  const next = (index) => {
    if (reading.run !== run) return;
    if (index >= pieces.length) {
      stopReading();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(pieces[index]);
    if (voice) { utterance.voice = voice; utterance.lang = voice.lang; }
    else if (language) utterance.lang = language;
    utterance.onend = () => next(index + 1);
    utterance.onerror = (event) => {
      if (reading.run !== run) return;
      stopReading();
      if (event.error !== 'interrupted' && event.error !== 'canceled') app.showToast('Reading aloud stopped. Try again.');
    };
    // Kept, or the engine may drop it half way.
    reading.utterance = utterance;
    synth.speak(utterance);
  };
  synth.cancel();
  next(0);
}

/** The chat on screen changed: nothing is read from one that is gone. */
export function chatShown(taskId) {
  if (reading.message && reading.taskId !== taskId) stopReading();
  closeModels();
}

/** Wires the conversation up, once: what its messages offer, its code blocks and tables, and reading it. */
export function bindMessageUi(app) {
  bindReplyTools(app);
  // ScaleMax Voice started reading an answer aloud (src/voice-ui.js): the computer's voice stops.
  window.addEventListener?.('scalemax:voice-reading', () => stopReading());
  bindReading();
  bindFind();
  let shown = '';
  try { shown = window.localStorage.getItem(DETAILS_KEY) || ''; } catch { /* hidden then */ }
  document.body.classList.toggle('show-reply-details', shown === '1');
  window.addEventListener('pagehide', stopReading);
  document.querySelector('#chat-messages')?.addEventListener('scroll', closeModels, { passive: true });
}
