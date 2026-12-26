/**
 * Messages that wait for the running reply (#queue-tray, over the message box). While a reply works,
 * Send and Enter put the message in the chat's queue (task.queue, saved with the chat); each one is
 * sent when the reply before it ended well. After a reply that failed, was stopped or reached a limit,
 * and after a restart, what waits stays: it says "Not sent", and the user sends, edits or removes it.
 * src/app.js asks here before it refuses a message sent while a reply works. While older messages are
 * being summarised the same place says so, and the message they are summarised for waits there too.
 */
import { composerBusy, composerContext, contextOnlyText, fillComposerContext, sendWhenReady, takeComposerContext } from './context-ui.js';
import { isLost } from './attachments-ui.js';
import { renderPermission, setMaking } from './composer-ui.js';
import { boxText, sentDraft } from './drafts.js';
import { reviewProjectHooks } from './hooks-ui.js';
import { mediaMode } from './media-ui.js';
import { noCommandWords, runSlashCommand } from './slash-ui.js';

const $ = (selector) => document.querySelector(selector);
const SVG = 'http://www.w3.org/2000/svg';
const MAX_WAITING = 50;
// A reply that ended says so at once; one main took over never does.
const SETTLE_MS = 1500;
const ICONS = {
  edit: 'M3 13l.6-2.7L10.8 3l2.2 2.2-7.3 7.2z',
  remove: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
};

// The messages that go by themselves when their time comes: queued in this window, and no reply of
// their chat went wrong since. Never read back from the saved chats.
const armed = new Set();
// Chats whose next message is on its way, and those where a command is being looked up for one.
const sending = new Set();
const lookingUp = new Set();
// What waits as the window closes and its replies work on (src/background-ui.js): the ids, so that
// a window opened while they still work goes on with them.
const WAITING_KEY = 'scalemax-waiting';
let drawn = '';

const queueOf = (task) => (Array.isArray(task?.queue) ? task.queue : []);
const chatOf = (app, id) => (app.tasks || []).find((task) => task.id === id) || null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function keep(app, task, queue) {
  if (queue.length) task.queue = queue;
  else delete task.queue;
  void app.persist?.('tasks');
}

const newId = () => `queued-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Whether a message written now can wait: for the end of the reply that runs in this chat (the one on
 * screen, or `task`), for a summary of its older messages, or behind the waiting one that is just being sent.
 */
export function canQueue(app, task = null) {
  const id = task?.id ?? app?.currentTaskId;
  const reply = id === app?.currentTaskId ? app?.currentReply?.() : app.replies?.get(id);
  const works = reply ? reply.kind === 'chat' : Boolean(app?.compactingTasks?.has(id) || sending.has(id));
  return works && !(task ? mediaMode(app, task) : mediaMode(app)) && app.canReply?.() !== false;
}

/**
 * Takes the words and files of the message box as the next message. Resolves to true when it waits;
 * false when nothing did: the box is empty, a file is still being read, or it was a command of the
 * app's own ("/cost"), which acts at once. `task`: the chat it was written in, on screen or not.
 */
export async function queueMessage(app, task = app.currentTask?.()) {
  if (!$('#chat-input') || !task) return false;
  if (composerBusy(task.id)) {
    sendWhenReady(app, task.id);
    return false;
  }
  const line = boxText(app, task.id).trim();
  const context = composerContext(task.id);
  if (!line && !context.images.length && !context.files.length) return false;
  if (queueOf(task).length >= MAX_WAITING) {
    app.showToast?.(`${MAX_WAITING} messages wait already. Remove one first.`);
    return false;
  }
  if (line === '/compact') {
    app.showToast?.(app.compactingTasks?.has(task.id) ? 'The older messages are being summarised now.' : 'You can summarise older messages when this reply ends.');
    return false;
  }
  // (Enter pressed again while its command is looked up is the same message.)
  if (lookingUp.has(task.id)) return false;
  // Only files: the same words handleSend writes for them, and none of them the user's.
  const message = line ? { text: line } : { text: contextOnlyText(context), typed: '' };
  if (line.startsWith('/')) {
    lookingUp.add(task.id);
    let slash;
    try { slash = await runSlashCommand(app, line, task); } finally { lookingUp.delete(task.id); }
    if (slash?.handled) return false;
    if (slash?.prompt) Object.assign(message, { text: slash.prompt, typed: line }, slash.command ? { command: slash.command } : {});
    else if (mediaMode(app, task)) {
      app.showToast?.(noCommandWords(app, task));
      return false;
    }
    // The chat is gone, or its reply ended, while the command was looked up.
    if (!app.tasks.includes(task)) return false;
    if (!canQueue(app, task)) return app.sayWait?.(task) ? false : app.handleSend({ taskId: task.id });
  }
  const { images, files } = takeComposerContext(app, task.id);
  const id = newId();
  armed.add(id);
  keep(app, task, [...queueOf(task), { id, ...message, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), time: Date.now() }]);
  sentDraft(app, task.id, line);
  app.updateSendEnabled?.();
  renderQueue(app);
  return true;
}

/** What waits in this chat no longer goes by itself. */
function hold(app, taskId) {
  for (const item of queueOf(chatOf(app, taskId))) armed.delete(item.id);
  renderQueue(app);
}

function ready(app, task) {
  return Boolean(!app.leaving && app.tasks.includes(task) && app.canReply() && !app.replies.has(task.id) && !app.compactingTasks?.has(task.id));
}

/** Sends the first waiting message of a chat, or the one with `id`; false when it could not go. */
async function sendNext(app, taskId, id = '') {
  const task = chatOf(app, taskId);
  const item = queueOf(task).find((entry) => (id ? entry.id === id : armed.has(entry.id)));
  if (!item || sending.has(taskId)) return false;
  sending.add(taskId);
  let folder = '';
  try {
    if (ready(app, task)) {
      const gone = (item.files || []).find(isLost);
      if (gone) app.showToast(`“${gone.name}” is no longer on this computer, so the message was not sent. Press Edit on it to attach the file again.`, { chat: taskId });
      // (Null: a chat with no folder goes on without one.)
      folder = gone ? '' : await app.replyFolder(task);
      if (folder) await reviewProjectHooks(app, folder);
      if (folder !== '' && !(await app.compactIfNeeded(task, item.text, item.files || []))) folder = '';
    }
    // Removed or taken back meanwhile: nothing to send, and nothing went wrong.
    if (!queueOf(task).includes(item)) return false;
    if (folder === '' || !ready(app, task)) {
      hold(app, taskId);
      return false;
    }
    armed.delete(item.id);
    keep(app, task, queueOf(task).filter((entry) => entry !== item));
    app.appendMessage('user', item.text, taskId, {
      images: item.images, files: item.files, command: item.command, ...(item.typed !== undefined ? { typed: item.typed } : {}),
    });
  } finally {
    sending.delete(taskId);
    renderQueue(app);
  }
  return app.runReply(task, { text: item.text, command: item.command || '', folder });
}

/**
 * A message the older ones have to be summarised for first: it waits over the message box, in front
 * of whatever waits there, and goes once the summary is made (sendNext). Stopped, it stays there.
 * Resolves to true once its reply ended, false when it was not sent.
 */
export function sendAfterSummary(app, task, message) {
  const item = { id: newId(), ...message, time: Date.now() };
  armed.add(item.id);
  keep(app, task, [item, ...queueOf(task)]);
  app.updateSendEnabled?.();
  return sendNext(app, task.id, item.id);
}

/** What a chat was busy with is over (a reply, a summary): the next waiting message goes if it went well. */
export function sendWaiting(app, { taskId, ok } = {}) {
  const task = chatOf(app, taskId);
  if (!queueOf(task).length) return;
  // Stopped, failed, or out of rounds or time: the next message may not fit any more.
  if (!ok || task.messages?.at(-1)?.limit) hold(app, taskId);
  else void sendNext(app, taskId);
}

/** The window is closing and the replies of these chats work on: remembers what waits for them. */
export function keepWaiting(app, taskIds) {
  const ids = taskIds.flatMap((id) => queueOf(chatOf(app, id)).map((item) => item.id).filter((item) => armed.has(item)));
  try {
    if (ids.length) window.localStorage?.setItem(WAITING_KEY, JSON.stringify(ids));
    else window.localStorage?.removeItem(WAITING_KEY);
  } catch { /* they say "Not sent" then */ }
}

/** A window that opened shows a reply that still works: what waited for its end waits for it again. */
export function waitAgain(app, taskId) {
  let ids = [];
  try { ids = JSON.parse(window.localStorage?.getItem(WAITING_KEY) || '[]'); } catch { /* none */ }
  if (!Array.isArray(ids)) return;
  for (const item of queueOf(chatOf(app, taskId))) if (ids.includes(item.id)) armed.add(item.id);
  renderQueue(app);
}

/** Stop was pressed: what waits stays, and waits for the user. */
export function takeBackQueue(app) {
  hold(app, app.currentTaskId);
}

// ---- The rows ------------------------------------------------------------------------------------

function remove(app, task, id) {
  armed.delete(id);
  keep(app, task, queueOf(task).filter((item) => item.id !== id));
  renderQueue(app);
  app.updateSendEnabled?.();
}

// Back in the message box, in front of what is written there; nothing is lost. What waits is a message
// for the chat: a box that makes pictures is a chat again first, and its own words are not mixed with it.
function edit(app, task, item) {
  const input = $('#chat-input');
  if (!input) return;
  if (mediaMode(app, task)) {
    if (input.value.trim()) {
      app.showToast('There are other words in the message box. Send or clear them first.');
      return;
    }
    setMaking(app, '', task);
  }
  const there = composerContext(task.id);
  const words = item.typed ?? item.text;
  const draft = input.value.trim();
  remove(app, task, item.id);
  input.value = [words, draft].filter(Boolean).join('\n\n');
  fillComposerContext(app, { images: [...(item.images || []), ...there.images], files: [...(item.files || []), ...there.files] });
  app.updateSendEnabled?.();
  input.focus();
  input.setSelectionRange?.(words.length, words.length);
}

function iconButton(name, label, words, run) {
  const button = element('button', 'icon-button queue-action');
  button.dataset.queueAction = name;
  // (Which message, for who cannot see the row.)
  button.setAttribute('aria-label', `${label}: ${words.slice(0, 60)}`);
  button.title = label;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  button.append(svg);
  button.addEventListener('click', run);
  return button;
}

/** The words of a row, and how many files go along: { words, files }. */
export function queueWords(item) {
  const names = [...(item.files || []), ...(item.images || [])].map((file) => file.name).filter(Boolean);
  const count = (item.files?.length || 0) + (item.images?.length || 0);
  const words = item.typed ?? item.text;
  return {
    words: (words || names.join(', ') || item.text).replace(/\s+/g, ' ').trim(),
    files: words && count ? `${count} ${count === 1 ? 'file' : 'files'}` : '',
  };
}

function row(app, task, item) {
  const node = element('div', 'queue-row');
  node.setAttribute('role', 'listitem');
  node.dataset.queueId = item.id;
  const waits = armed.has(item.id);
  const { words, files } = queueWords(item);
  const state = element('span', 'queue-state', waits ? 'Waiting' : 'Not sent');
  const busy = () => Boolean(app.replies?.has(task.id) || app.compactingTasks?.has(task.id));
  if (!waits) state.title = busy() ? 'Press Send to send it when this reply ends' : 'It waits for you: send, edit or remove it';
  const text = element('span', 'queue-text', words);
  text.title = item.typed ?? item.text;
  node.append(state, text);
  if (files) node.append(element('span', 'queue-files', files));
  if (!waits) {
    const send = element('button', 'button compact queue-send', 'Send');
    send.dataset.queueAction = 'send';
    send.setAttribute('aria-label', `Send: ${words.slice(0, 60)}`);
    send.addEventListener('click', () => {
      // Nothing to send it to: said as Enter says it.
      if (app.canReply?.() === false) {
        app.showConnectModel?.();
        return;
      }
      armed.add(item.id);
      renderQueue(app);
      if (!busy()) void sendNext(app, task.id, item.id);
    });
    node.append(send);
  }
  node.append(iconButton('edit', 'Edit', words, () => edit(app, task, item)), iconButton('remove', 'Remove', words, () => {
    const next = node.nextElementSibling || node.previousElementSibling;
    remove(app, task, item.id);
    const place = next ? document.querySelector(`[data-queue-id="${next.dataset.queueId}"] [data-queue-action="remove"]`) : null;
    (place || $('#chat-input'))?.focus();
  }));
  return node;
}

// The older messages are being summarised (src/app.js compactTask), before a message or by /compact.
function summaryRow() {
  const node = element('div', 'queue-row');
  node.setAttribute('role', 'listitem');
  node.append(element('span', 'queue-note', 'Summarising older messages. This can take a minute.'));
  return node;
}

/** Draws the waiting messages of the chat on screen (called with every change of chat or reply). */
export function renderQueue(app) {
  // Build or Plan belongs to the chat too.
  renderPermission(app);
  const tray = $('#queue-tray');
  if (!tray) return;
  const task = app.currentTask?.() || null;
  const queue = queueOf(task);
  const running = Boolean(task && app.replies?.has(task.id));
  // (Drawn only when something changed, so the keyboard stays where it is.)
  const summarising = Boolean(task && app.compactingTasks?.has(task.id));
  const now = JSON.stringify([task?.id, running, summarising, queue.map((item) => [item.id, armed.has(item.id)])]);
  if (now !== drawn) {
    drawn = now;
    tray.hidden = !queue.length && !summarising;
    tray.replaceChildren(...queue.map((item) => row(app, task, item)), ...(summarising ? [summaryRow()] : []));
    tray.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
  }
  // A reply that ended without a word (main saved it after its window let go of it): nothing would
  // ever send what waits, so it says so.
  if (!running && !summarising && !sending.has(task?.id) && queue.some((item) => armed.has(item.id))) {
    window.setTimeout?.(() => {
      if (!app.replies?.has(task.id) && !sending.has(task.id) && !app.compactingTasks?.has(task.id)) hold(app, task.id);
    }, SETTLE_MS);
  }
}

export function bindQueue(app) {
  // Read out when a message starts to wait.
  $('#queue-tray')?.setAttribute('aria-live', 'polite');
  window.addEventListener?.('scalemax:reply-ended', (event) => sendWaiting(app, event.detail || {}));
  renderQueue(app);
}
