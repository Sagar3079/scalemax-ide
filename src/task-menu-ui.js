/**
 * The list of chats on Home: the "…" menu (also the right-click one) of a chat, renaming it in
 * place, pinning, archiving with Undo, deleting, copying, and the keys that move through the list.
 * src/home-ui.js draws the rows; what a task remembers is in src/task-list.mjs.
 * DOM by createElement only.
 */
import { askConfirm } from './confirm-dialog.js';
import { placePanel } from './controls.mjs';
import { isUserDraft } from './domain.mjs';
import { deleteTaskQuestion, forkedTask, fullTaskTitle, transcriptMarkdown } from './sessions.mjs';
import { showSaved } from './file-bridge.js';
import { onCloseMenus } from './menus.js';
import { makeTabs, moveTab, openTab } from './tabs.mjs';
import { runningCommands, stopTerminal } from './terminal.js';
import { MAX_TASK_NAME, cleanTaskName, isArchived, isPinned, matchPieces, neighbourTask, taskAfter, windowTitle } from './task-list.mjs';

const $ = (selector) => document.querySelector(selector);
const SVG_NS = 'http://www.w3.org/2000/svg';

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function dots() {
  const node = document.createElementNS(SVG_NS, 'svg');
  node.setAttribute('class', 'task-more-icon');
  node.setAttribute('viewBox', '0 0 16 16');
  node.setAttribute('aria-hidden', 'true');
  node.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M3.3 8h.4M7.8 8h.4M12.3 8h.4');
  node.append(path);
  return node;
}

const taskOf = (app, id) => app.tasks.find((task) => task.id === id) || null;
const rowSelector = (id) => `.task-item[data-task-id="${CSS.escape(id)}"]`;

// ---- The rows ----------------------------------------------------------------------------------

// The task whose name is being typed, and its field: the same one while the list is drawn again.
const rename = { id: '', input: null, moving: false, range: null };

/** A row of the list with its "…" button; the field while its name is being typed. */
export function taskRowShell(app, task, row) {
  const shell = element('div', 'task-row');
  if (rename.input && rename.id === task.id) {
    // The field moves from the old list to the new one: its blur on the way means nothing.
    rename.moving = true;
    rename.range = [rename.input.selectionStart, rename.input.selectionEnd];
    shell.classList.add('is-renaming');
    shell.append(rename.input);
    return shell;
  }
  shell.append(row);
  if (isUserDraft(task)) return shell;
  const more = element('button', 'task-more');
  more.dataset.taskId = task.id;
  more.tabIndex = -1;
  more.setAttribute('aria-label', `More for ${task.title}`);
  more.setAttribute('aria-haspopup', 'menu');
  more.title = 'More';
  more.append(dots());
  shell.append(more);
  return shell;
}

/** Puts the drawn groups in the list: one row takes the Tab key, and a name being typed goes on. */
export function drawTaskList(app, list, nodes) {
  list.replaceChildren(...nodes);
  const rows = [...list.querySelectorAll('.task-item')];
  const tabbed = rows.find((row) => row.dataset.taskId === app.currentTaskId) || rows[0];
  for (const row of rows) row.tabIndex = row === tabbed ? 0 : -1;
  if (rename.moving) {
    rename.moving = false;
    if (rename.input?.isConnected) {
      rename.input.focus();
      rename.input.setSelectionRange(...rename.range);
    } else {
      // Its task is gone.
      rename.id = '';
      rename.input = null;
    }
  }
  const title = windowTitle(nameOf(taskOf(app, app.currentTaskId)));
  if (document.title !== title) document.title = title;
}

function nameOf(task) {
  return !task || isUserDraft(task) ? '' : task.title;
}

/** The tasks in the order the list shows them, the archived ones left out. */
function listedIds() {
  return [...document.querySelectorAll('#tasks-list .task-group:not(.task-group-archived) .task-item[data-task-id]')]
    .filter((row) => !row.closest('.task-group-rows')?.hidden)
    .map((row) => row.dataset.taskId);
}

/** The chat to show in place of `id`, which is leaving and had no other tab beside it: its neighbour in the list. */
function nextAfter(id) {
  const row = document.querySelector(`#tasks-list ${rowSelector(id)}`);
  const near = [...(row?.closest('.task-group:not(.task-group-archived)')?.querySelectorAll('.task-item[data-task-id]') || [])].map((node) => node.dataset.taskId);
  return near.length > 1 ? taskAfter(near, id) : taskAfter(listedIds(), id);
}

/** The next (1) or previous (-1) task of the list. */
export function stepTask(app, step) {
  const id = neighbourTask(listedIds(), app.currentTaskId, step);
  if (id) app.openTask(id);
}

/** Adds `text` to `node` with every place `query` is in it marked (Search, Recent sessions). */
export function appendMatches(node, text, query) {
  for (const piece of matchPieces(text, query)) node.append(piece.hit ? element('mark', 'search-hit', piece.text) : piece.text);
  return node;
}

// ---- What the menu does ------------------------------------------------------------------------

// The chats are on screen, not one of the pages: putting a chat away on Home stays on Home.
const chatShows = () => $('#view-chat')?.classList.contains('active') !== false;

// The chat in front leaves: the one under it takes its place, else a new one.
function showAnother(app, after) {
  const show = chatShows();
  const next = taskOf(app, after);
  if (next && !isArchived(next)) {
    app.selectTask(next.id, { show });
    return;
  }
  const other = app.tasks.find((task) => !isArchived(task) && task.messages.length && task.folder);
  if (other) app.selectTask(other.id, { show });
  else app.startTaskIn(app.rootFolder(), { show });
}

function saveTasks(app) {
  void app.persist('tasks');
  app.renderTasks();
}

export function pinTask(app, task) {
  if (isPinned(task)) delete task.pinned;
  else task.pinned = Date.now();
  saveTasks(app);
}

/** Puts a task away: out of the list, kept under Archived, until it is brought back or used again. */
export function archiveTask(app, task) {
  const current = app.currentTaskId === task.id;
  const after = current ? app.tabAfter?.(task.id) || nextAfter(task.id) : '';
  const place = app.tabs?.open.indexOf(task.id) ?? -1;
  task.archived = Date.now();
  app.unreadTasks.delete(task.id);
  saveTasks(app);
  if (current) showAnother(app, after);
  app.showToast('Archived', {
    action: {
      label: 'Undo',
      run: () => {
        const back = taskOf(app, task.id);
        if (!back) return;
        delete back.archived;
        // Its tab, too, where it was; the chat in front now stays there.
        if (place >= 0) app.setTabs(makeTabs({ ...moveTab(openTab(app.tabs, back.id), back.id, place), active: app.tabs.active }));
        saveTasks(app);
        if (current) app.selectTask(back.id, { show: chatShows() });
      },
    },
  });
}

export function unarchiveTask(app, task) {
  delete task.archived;
  saveTasks(app);
  app.showToast('Back in the list');
}

/** Asks, then deletes a task (the toolbar's button and the menu). */
export async function deleteTask(app, task) {
  // Names the task and says what happens to its folder (src/sessions.mjs deleteTaskQuestion).
  const sure = await askConfirm({ ...deleteTaskQuestion(task, { tasks: app.tasks, running: Boolean(app.replies?.has(task.id)), command: runningCommands().some((item) => item.chat === task.id) }), confirmLabel: 'Delete chat' });
  // Gone meanwhile (deleted elsewhere): nothing left to do.
  if (!sure || !app.tasks.includes(task)) return;
  const current = app.currentTaskId === task.id;
  const after = current ? app.tabAfter?.(task.id) || nextAfter(task.id) : '';
  // A reply still working in the task stops with it, and its recorded changes are forgotten.
  app.discardReply?.(task.id);
  stopTerminal(task.id);
  app.forgetTaskChanges?.(task);
  app.unreadTasks?.delete?.(task.id);
  app.tasks = app.tasks.filter((item) => item.id !== task.id);
  if (!app.tasks.length) app.tasks.push(app.makeTask('New chat'));
  saveTasks(app);
  if (current) showAnother(app, after);
  app.showToast('Chat deleted');
}

export async function copyChat(app, task) {
  let copied = false;
  try {
    await navigator.clipboard.writeText(transcriptMarkdown(task));
    copied = true;
  } catch { /* said below */ }
  app.showToast(copied ? 'Chat copied. Paste it anywhere to share it.' : 'The chat could not be copied. Try Save as file instead.');
}

/** Asks where to keep a chat as a file (Markdown), and says where it went. */
export async function saveChat(app, task) {
  const api = window.scalemaxAPI?.sessions;
  if (!api?.exportTranscript) {
    app.showToast('Saving files needs the desktop app');
    return;
  }
  let result;
  try {
    result = await api.exportTranscript({ title: fullTaskTitle(task), markdown: transcriptMarkdown(task) });
  } catch (error) {
    result = { ok: false, error: { message: error?.message } };
  }
  if (!result?.ok) app.showToast(result?.error?.message || 'The chat could not be saved. Try another folder.');
  else if (result.data?.saved) showSaved(app, result.data);
}

/** The whole conversation again as a new task, to go another way with it. */
function forkChat(app, task) {
  const blank = app.makeTask('Fork');
  // A fork stops before one of the user's messages: before one that is not there yet, it has them all.
  const fork = forkedTask({ ...task, messages: [...task.messages, { role: 'user', text: '' }] }, task.messages.length, { id: blank.id, now: blank.createdAt });
  if (!fork) return;
  app.tasks = [fork, ...app.tasks];
  void app.persist('tasks');
  app.selectTask(fork.id);
  app.showToast('This is a copy. The first chat stays as it was.');
}

// ---- Rename ------------------------------------------------------------------------------------

/** Gives a chat the name the user typed; an empty one changes nothing. True when it has a new name. */
export function renameTask(app, task, value) {
  const name = cleanTaskName(value);
  if (!name || name === task.title) return false;
  task.title = name;
  task.named = true;
  saveTasks(app);
  // The name stands over the conversation, too.
  if (task.id === app.currentTaskId) app.renderChatCrumb?.();
  return true;
}

/** A field in place of the task's name: Enter or leaving it saves, Escape puts the old name back. */
export function startRename(app, id) {
  const task = taskOf(app, id);
  if (!task || isUserDraft(task) || rename.id) return;
  const input = element('input', 'task-rename');
  input.type = 'text';
  input.maxLength = MAX_TASK_NAME;
  input.value = task.title;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Name of this chat');
  input.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      endRename(app, { save: true, focus: true });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      endRename(app, { focus: true });
    }
  });
  input.addEventListener('blur', () => {
    // Not while the list is drawn again around it, nor when the whole window loses the focus.
    if (!rename.moving && rename.input === input && document.hasFocus()) endRename(app, { save: true });
  });
  rename.id = id;
  rename.input = input;
  app.renderTasks();
  input.focus();
  input.select();
}

function endRename(app, { save = false, focus = false } = {}) {
  const { id, input } = rename;
  if (!id) return;
  rename.id = '';
  rename.input = null;
  const task = taskOf(app, id);
  if (!save || !task || !renameTask(app, task, input.value)) app.renderTasks();
  if (focus) $(`#tasks-list ${rowSelector(id)}`)?.focus();
}

// ---- The menu ----------------------------------------------------------------------------------

/** The menu of a task, in groups: [[{ id, label, keys?, danger? }]]. */
export function taskMenu(task) {
  const archived = isArchived(task);
  return [
    [
      ...(archived ? [] : [{ id: 'pin', label: isPinned(task) ? 'Unpin' : 'Pin to top' }]),
      { id: 'rename', label: 'Rename', keys: 'F2' },
    ],
    [
      { id: 'copy', label: 'Copy chat' },
      { id: 'save', label: 'Save as file…' },
      { id: 'fork', label: 'Make a copy' },
    ],
    [
      archived ? { id: 'unarchive', label: 'Unarchive' } : { id: 'archive', label: 'Archive' },
      { id: 'delete', label: 'Delete…', danger: true },
    ],
  ];
}

const menu = { node: null, app: null, taskId: '', opener: null };

function closeMenu({ focus = false } = {}) {
  if (!menu.node || !menu.taskId) return;
  const { opener, taskId } = menu;
  menu.taskId = '';
  menu.opener = null;
  menu.node.hidePopover();
  document.querySelector('.task-row.has-menu')?.classList.remove('has-menu');
  for (const more of document.querySelectorAll('.task-more[aria-expanded]')) more.removeAttribute('aria-expanded');
  if (!focus) return;
  // The list may have been drawn again meanwhile.
  const back = opener?.isConnected ? opener : $(`#tasks-list ${rowSelector(taskId)}`);
  back?.focus();
}

function runItem(id) {
  const { app, taskId } = menu;
  const task = taskOf(app, taskId);
  closeMenu({ focus: id !== 'rename' });
  if (!task) return;
  if (id === 'pin') pinTask(app, task);
  else if (id === 'rename') startRename(app, task.id);
  else if (id === 'copy') void copyChat(app, task);
  else if (id === 'save') void saveChat(app, task);
  else if (id === 'fork') forkChat(app, task);
  else if (id === 'archive') archiveTask(app, task);
  else if (id === 'unarchive') unarchiveTask(app, task);
  else if (id === 'delete') void deleteTask(app, task);
}

function menuNode() {
  if (menu.node) return menu.node;
  const node = element('div', 'composer-menu task-menu');
  node.id = 'task-menu';
  node.setAttribute('popover', 'manual');
  node.setAttribute('role', 'menu');
  document.body.append(node);
  node.addEventListener('click', (event) => {
    const item = event.target.closest('[data-item]');
    if (item) runItem(item.dataset.item);
  });
  node.addEventListener('contextmenu', (event) => event.preventDefault());
  node.addEventListener('keydown', (event) => {
    const items = [...node.querySelectorAll('[data-item]')];
    const at = items.indexOf(document.activeElement);
    const to = { ArrowDown: (at + 1) % items.length, ArrowUp: at <= 0 ? items.length - 1 : at - 1, Home: 0, End: items.length - 1 }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      items[to].focus();
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu({ focus: true });
    } else if (event.key === 'F2') {
      event.preventDefault();
      runItem('rename');
    }
  });
  // Anything outside puts it away: a press, a scroll, another window, a change of size.
  document.addEventListener('pointerdown', (event) => {
    // (Its own "…" button closes it with the click, so it does not open again at once.)
    if (!menu.taskId || node.contains(event.target) || event.target.closest?.('.task-more')?.dataset.taskId === menu.taskId) return;
    closeMenu();
  }, true);
  document.addEventListener('wheel', (event) => { if (menu.taskId && !node.contains(event.target)) closeMenu(); }, { capture: true, passive: true });
  window.addEventListener('resize', () => closeMenu());
  window.addEventListener('blur', () => closeMenu());
  // Escape, wherever the keyboard is by then.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menu.taskId) return;
    event.preventDefault();
    event.stopPropagation();
    closeMenu({ focus: true });
  }, true);
  onCloseMenus(() => closeMenu());
  menu.node = node;
  return node;
}

/** Opens the menu of `taskId` beside `anchor` (a rectangle: the "…" button, or a point under the pointer). */
export function openTaskMenu(app, taskId, anchor, opener = null) {
  const task = taskOf(app, taskId);
  if (!task || isUserDraft(task)) return;
  closeMenu();
  const node = menuNode();
  if (typeof node.showPopover !== 'function') return;
  node.setAttribute('aria-label', `“${task.title}”`);
  const items = [];
  for (const [index, group] of taskMenu(task).entries()) {
    if (index) {
      const line = element('div', 'task-menu-line');
      line.setAttribute('role', 'separator');
      items.push(line);
    }
    for (const entry of group) {
      const item = element('button', `composer-menu-option task-menu-item${entry.danger ? ' is-danger' : ''}`);
      item.dataset.item = entry.id;
      item.tabIndex = -1;
      item.setAttribute('role', 'menuitem');
      item.append(element('span', 'task-menu-label', entry.label));
      if (entry.keys) {
        const keys = element('span', 'task-menu-keys', entry.keys);
        keys.setAttribute('aria-hidden', 'true');
        item.append(keys);
      }
      items.push(item);
    }
  }
  node.replaceChildren(...items);
  Object.assign(menu, { app, taskId, opener });
  node.showPopover();
  const { left, top, maxHeight } = placePanel({
    anchor, panel: { width: node.offsetWidth, height: node.offsetHeight }, viewport: { width: window.innerWidth, height: window.innerHeight }, gap: 4,
    // Under its button the menu ends where the button ends.
    align: opener?.classList.contains('task-more') ? 'end' : 'start',
  });
  // No room for all of it on either side, but in the window: over its button, rather than cut off.
  const height = node.offsetHeight;
  const whole = height > maxHeight && height + 16 <= window.innerHeight;
  node.style.setProperty('left', `${left}px`);
  node.style.setProperty('top', `${whole ? window.innerHeight - 8 - height : top}px`);
  node.style.setProperty('max-height', `${whole ? height : maxHeight}px`);
  const row = document.querySelector(`#tasks-list ${rowSelector(taskId)}`)?.closest('.task-row');
  row?.classList.add('has-menu');
  row?.querySelector('.task-more')?.setAttribute('aria-expanded', 'true');
  node.querySelector('[data-item]')?.focus();
}

// ---- The list's own mouse and keys ---------------------------------------------------------------

/** The rows and folder buttons ↑ ↓ move through: the ones on screen. */
function stops(list) {
  return [...list.querySelectorAll('.task-group-toggle, .task-item, .task-group-all')].filter((node) => !node.closest('.task-group-rows')?.hidden);
}

function listKeys(app, list, event) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const on = event.target.closest?.('.task-group-toggle, .task-item, .task-group-all, .task-more');
  if (!on) return;
  const row = on.closest('.task-row');
  const item = row?.querySelector('.task-item') || on;
  const id = row?.querySelector('.task-item')?.dataset.taskId;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
    const nodes = stops(list);
    const at = nodes.indexOf(item);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: nodes.length - 1 }[event.key];
    event.preventDefault();
    nodes[to]?.focus();
  } else if (event.key === 'ArrowRight' && row && on === item) {
    const more = row.querySelector('.task-more');
    if (more) event.preventDefault();
    more?.focus();
  } else if (event.key === 'ArrowLeft' && on.classList.contains('task-more')) {
    event.preventDefault();
    item.focus();
  } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && on.classList.contains('task-group-toggle')) {
    const open = on.getAttribute('aria-expanded') === 'true';
    if (open !== (event.key === 'ArrowLeft')) return;
    event.preventDefault();
    app.toggleTaskGroup(on.closest('.task-group'));
  } else if (event.key === 'F2' && id) {
    event.preventDefault();
    startRename(app, id);
  }
}

/** "Show 12 more": the whole group, with the keyboard on the first row it did not show. */
function showAllRows(app, list, group) {
  const { group: id } = group.dataset;
  const seen = new Set([...group.querySelectorAll('.task-item')].map((row) => row.dataset.taskId));
  app.wholeFolders.add(id);
  app.renderTasks();
  const whole = [...list.querySelectorAll('.task-group')].find((node) => node.dataset.group === id);
  [...(whole?.querySelectorAll('.task-item') || [])].find((row) => !seen.has(row.dataset.taskId))?.focus();
}

export function bindTaskList(app) {
  const list = $('#tasks-list');
  if (!list) return;
  // Before src/home-ui.js's own click handler: the second click of a double click names the task, and
  // the "…" button opens its menu.
  list.addEventListener('click', (event) => {
    const more = event.target.closest('.task-more');
    const row = event.target.closest('.task-item[data-task-id]');
    const all = event.target.closest('.task-group-all');
    if (all) {
      event.stopImmediatePropagation();
      showAllRows(app, list, all.closest('.task-group'));
    } else if (more) {
      event.stopImmediatePropagation();
      if (menu.taskId === more.dataset.taskId) closeMenu({ focus: true });
      else openTaskMenu(app, more.dataset.taskId, more.getBoundingClientRect(), more);
    } else if (row && event.detail === 2 && row.dataset.taskId === app.currentTaskId) {
      event.stopImmediatePropagation();
      startRename(app, row.dataset.taskId);
    }
  }, true);
  list.addEventListener('contextmenu', (event) => {
    const shell = event.target.closest('.task-row');
    const row = shell?.querySelector('.task-item[data-task-id]');
    if (!row) return;
    event.preventDefault();
    const box = row.getBoundingClientRect();
    const inside = event.clientX > box.left && event.clientX < box.right + 1 && event.clientY > box.top && event.clientY < box.bottom;
    const point = { left: event.clientX, right: event.clientX, top: event.clientY, bottom: event.clientY };
    openTaskMenu(app, row.dataset.taskId, inside ? point : box, row);
  });
  list.addEventListener('keydown', (event) => listKeys(app, list, event));
  // The chat toolbar's Export menu has it too.
  $('#copy-chat-btn')?.addEventListener('click', () => {
    const task = taskOf(app, app.currentTaskId);
    if (task?.messages.length) void copyChat(app, task);
    else app.showToast('There is nothing to copy yet. Send a message first.');
  });
}
