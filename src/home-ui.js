/**
 * Home: the chats by the day they were last used (#tasks-list), the project folders and "All
 * chats" beside them (#places), and the last chats on the shelf of an empty chat (#chat-recent).
 * What goes where is src/home.mjs; a row's menu, its name field and the keys of the list are
 * src/task-menu-ui.js. DOM by createElement only.
 *
 * The list is drawn while another page shows, too: the window's title (drawTaskList), the badge
 * (src/window-ui.js) and the chat that follows a deleted one read it.
 */
import { taskTitleParts, isUserDraft } from './domain.mjs';
import { draftTitle, hasDraft } from './drafts.js';
import { foundInside, homeSections, listTime, nearMatch, projectsOf, recentChats, recentTime } from './home.mjs';
import { drawChanges } from './changes-panel-ui.js';
import { fitShelf } from './front-fit.js';
import { sessionPreview } from './sessions-ui.js';
import { rowsShown } from './task-list.mjs';
import { appendMatches, drawTaskList, taskRowShell } from './task-menu-ui.js';
import { STATE_WORDS, chatState, renderTabs, updateTab } from './tabs-ui.js';

const $ = (selector) => document.querySelector(selector);
const SVG_NS = 'http://www.w3.org/2000/svg';
const FOLDER = 'M2 4.5h4l1.5 1.5H14v7H2Z';
const CHEVRON = 'M4 6l4 4 4-4';
// Folders beside the list; the others are one press away.
const FOLDERS_SHOWN = 10;
// Rows on the shelf of an empty chat, where there is room for them (src/front-fit.js).
const RECENT_SHOWN = 7;
// A key in the search field waits this long for the next one.
const SEARCH_AFTER_MS = 90;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function icon(d, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

/** The last column of a chat that is not at rest: the same signs and words as its tab, or null. */
function stateNode(app, task) {
  const state = chatState(app, task.id);
  if (state) app.taskMoods.set(task.id, state);
  else app.taskMoods.delete(task.id);
  if (!state) return null;
  const node = element('span', `task-status ${['working', 'waiting'].includes(state) ? 'is-running' : 'is-unread'}`, STATE_WORDS[state]);
  node.dataset.state = state;
  return node;
}

/** One chat: its name, its folder, and its state or the time it was last used (`dated`: a day stands above it). */
export function renderRow(app, task, { query = '', dated = true } = {}) {
  const row = element('button', 'task-item');
  row.dataset.taskId = task.id;
  const path = task.folder?.path || '';
  row.dataset.folderPath = path;
  const current = task.id === app.currentTaskId;
  row.classList.toggle('active', current);
  if (current) row.setAttribute('aria-current', 'true');
  // Its name has a hint only where the row cuts it (bindHome) or shows it another way.
  // A copy says so before its name: at the end, "(copy)" was the first thing the row cut off.
  const unsent = !task.messages.length;
  const parts = taskTitleParts(unsent ? draftTitle(task.id) : task.title);
  const title = element('span', 'task-title');
  if (parts.fork) title.append(element('span', 'task-fork-tag', 'copy'), ' ');
  if (parts.fork) row.title = task.title;
  title.append(appendMatches(element('span', 'task-name'), parts.title, query));
  // Found in what was written, not in its name: the words around it.
  if (query && foundInside(task, query)) title.append(appendMatches(element('span', 'task-found'), nearMatch(sessionPreview(task, query), query), query));
  row.append(title, element('span', 'task-folder', path ? app.taskFolderShown(task).name : ''),
    stateNode(app, task) || element('span', 'task-time', unsent ? 'Not sent' : (dated ? listTime : recentTime)(task.updatedAt)));
  return row;
}

/** A running reply changed what it is doing: its row and its tab follow in place, without a new list. */
export function updateMood(app, reply) {
  const state = chatState(app, reply.taskId);
  if (!state || app.taskMoods.get(reply.taskId) === state) return;
  app.taskMoods.set(reply.taskId, state);
  updateTab(app, reply.taskId);
  const escape = globalThis.CSS?.escape;
  if (typeof escape !== 'function') return;
  for (const list of ['#tasks-list .task-item', '#chat-recent-list .shelf-row']) {
    const node = document.querySelector(`${list}[data-task-id="${escape(reply.taskId)}"] .task-status`);
    if (!node) continue;
    node.dataset.state = state;
    if (node.textContent !== STATE_WORDS[state]) node.textContent = STATE_WORDS[state];
  }
}

// The same control after the list is drawn again: a row by its chat, a group's button by its group.
function listFocus(node) {
  const row = node.closest('.task-item[data-task-id], .task-more[data-task-id]');
  if (row) return `.${row.classList.contains('task-more') ? 'task-more' : 'task-item'}[data-task-id="${CSS.escape(row.dataset.taskId)}"]`;
  const group = node.closest('.task-group');
  const button = node.closest('.task-group-toggle, .task-group-all');
  return group && button ? `.task-group[data-group="${group.dataset.group}"] .${button.classList.contains('task-group-all') ? 'task-group-all' : 'task-group-toggle'}` : '';
}

function renderGroup(app, group, query) {
  const node = element('div', `task-group task-group-${group.id}`);
  node.dataset.group = group.id;
  // Only the archived chats fold away; a search opens them.
  const folds = group.id === 'archived';
  const collapsed = folds && !query && app.collapsedFolders.has(group.id);
  node.classList.toggle('is-collapsed', collapsed);
  const rows = element('div', 'task-group-rows');
  rows.id = `task-group-rows-${group.id}`;
  rows.hidden = collapsed;
  rows.setAttribute('role', 'group');
  rows.setAttribute('aria-label', group.name);
  // A folded group's rows are drawn when it opens; a very long one shows its newest.
  const shown = collapsed ? [] : rowsShown(group.tasks, app.currentTaskId, { all: app.wholeFolders.has(group.id) });
  // Under "Pinned" and "Archived" a clock alone would not say which day.
  const dated = !folds && group.id !== 'pinned';
  rows.append(...shown.map((task) => taskRowShell(app, task, renderRow(app, task, { query, dated }))));
  if (shown.length && shown.length < group.tasks.length) {
    rows.append(element('button', 'task-group-all', `Show ${group.tasks.length - shown.length} more`));
  }
  const head = element('h2', 'group-head');
  if (folds) {
    const toggle = element('button', 'task-group-toggle');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-controls', rows.id);
    toggle.append(element('span', 'task-group-name', group.name), element('span', 'task-group-count', String(group.tasks.length)), icon(CHEVRON, 'task-group-chevron'));
    head.append(toggle);
  } else head.append(element('span', 'task-group-name', group.name));
  node.append(head, rows);
  return node;
}

/** Folds the archived chats, or shows them, in place, so the focus stays on the button. */
export function toggleGroup(app, node) {
  const { group } = node.dataset;
  const collapse = !app.collapsedFolders.has(group);
  if (collapse) app.collapsedFolders.add(group);
  else app.collapsedFolders.delete(group);
  node.classList.toggle('is-collapsed', collapse);
  node.querySelector('.task-group-toggle')?.setAttribute('aria-expanded', String(!collapse));
  const rows = node.querySelector('.task-group-rows');
  if (rows) rows.hidden = collapse;
  // Its rows were not drawn while it was folded.
  if (rows && !collapse && !rows.firstElementChild) app.renderTasks();
}

// A worktree goes by its project and branch, whatever name its chats were given.
const projectName = (app, project) => (project ? app.worktreeLabel(project.path) || project.name : '');

function renderProjects(app) {
  const list = $('#projects-list');
  if (!list) return;
  const projects = projectsOf(app.tasks);
  // The folder that was picked has no chat left: all of them again.
  if (app.homeFolder && !projects.some((project) => project.path === app.homeFolder)) app.homeFolder = '';
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.folderPath : '';
  // The last used ones, and the picked one wherever it is.
  const all = app.wholeFolders.has('projects') || projects.length <= FOLDERS_SHOWN + 1;
  const shown = all ? projects : projects.filter((project, index) => index < FOLDERS_SHOWN || project.path === app.homeFolder);
  list.replaceChildren(...shown.map((project) => {
    const row = element('button', 'place project');
    row.dataset.folderPath = project.path;
    row.title = project.path;
    row.classList.toggle('active', project.path === app.homeFolder);
    if (project.path === app.homeFolder) row.setAttribute('aria-current', 'true');
    const name = projectName(app, project);
    const count = element('span', 'place-count', String(project.count));
    count.setAttribute('aria-label', `${project.count} ${project.count === 1 ? 'chat' : 'chats'}`);
    row.append(icon(FOLDER), element('span', 'place-name', name), count);
    return row;
  }));
  if (shown.length < projects.length) {
    const rest = element('button', 'place places-all');
    rest.append(element('span', 'place-name', `${projects.length - shown.length} more`));
    list.append(rest);
  }
  if (focused) [...list.children].find((node) => node.dataset.folderPath === focused)?.focus();
}

/** The last chats of all folders on the shelf of an empty chat; which rows fit is src/front-fit.js. */
export function renderRecent(app) {
  const list = $('#chat-recent-list');
  if (!list) return;
  const chats = recentChats(app.tasks);
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.taskId : '';
  list.replaceChildren(...chats.slice(0, RECENT_SHOWN).map((chat) => {
    const row = element('button', 'shelf-row');
    row.dataset.taskId = chat.id;
    row.append(element('span', 'shelf-name', chat.title), element('span', 'shelf-folder', chat.folder?.path ? app.taskFolderShown(chat).name : ''),
      stateNode(app, chat) || element('span', 'task-time', recentTime(chat.updatedAt)));
    return row;
  }));
  list.dataset.count = String(chats.length);
  fitShelf();
  if (focused) [...list.children].find((row) => row.dataset.taskId === focused && !row.hidden)?.focus();
}

/** Everything that lists chats: Home, the project folders, the shelf, the strip, and what the one on screen changed. */
export function renderHome(app) {
  const list = $('#tasks-list');
  const query = $('#home-search')?.value?.trim() || '';
  renderProjects(app);
  // A message that was written and not sent, in a chat whose tab was closed, is found here again.
  const drafted = (task) => isUserDraft(task) && (app.holdsUnsent?.(task.id) ?? hasDraft(task.id)) && !app.tabs?.open.includes(task.id);
  const groups = homeSections(app.tasks, { folder: app.homeFolder || '', query, drafted });
  if (list) {
    // Drawing the list again must not drop the keyboard focus from the row or button it is on.
    const focus = list.contains(document.activeElement) ? listFocus(document.activeElement) : '';
    const place = focus ? [...list.querySelectorAll('.task-item')].indexOf(document.activeElement.closest('.task-row')?.querySelector('.task-item')) : -1;
    drawTaskList(app, list, groups.map((group) => renderGroup(app, group, query)));
    if (focus) {
      // Its chat was archived or deleted: the one that stands there now.
      const rows = [...list.querySelectorAll('.task-item')];
      (list.querySelector(focus) || (place >= 0 ? rows[Math.min(place, rows.length - 1)] : null))?.focus();
    }
  }
  const count = groups.reduce((total, group) => total + group.tasks.length, 0);
  const counter = $('#task-count');
  if (counter && counter.textContent !== String(count)) {
    counter.textContent = String(count);
    counter.setAttribute('aria-label', `${count} ${count === 1 ? 'chat' : 'chats'}`);
  }
  // One folder picked: the field looks there, and says so.
  const folder = app.homeFolder ? projectName(app, projectsOf(app.tasks).find((project) => project.path === app.homeFolder)) : '';
  const field = $('#home-search');
  const label = folder ? `Search in ${folder}` : 'Search chats';
  if (field && field.placeholder !== label) {
    field.placeholder = label;
    field.setAttribute('aria-label', label);
  }
  const empty = $('#tasks-empty');
  if (empty) {
    empty.hidden = count > 0;
    const everywhere = element('button', 'button secondary home-everywhere', 'Search all folders');
    empty.replaceChildren(...(!query ? ['No chats yet. Every chat you start is listed here.']
      : folder ? [`No chat in ${folder} mentions “${query}”.`, everywhere] : [`No chat mentions “${query}”.`]));
  }
  renderPlaces(app);
  renderRecent(app);
  renderTabs(app);
  drawChanges(app);
}

/** The place that is on screen, in the list at the left. */
export function renderPlaces(app) {
  const card = $('#page-card');
  const view = card?.dataset.view || '';
  for (const item of document.querySelectorAll('#sidebar-nav .sidebar-item[data-view]')) {
    const selected = item.dataset.view === view && !(view === 'home' && app.homeFolder);
    item.classList.toggle('active', selected);
    if (selected) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
}

// A name that the row cuts has a hint with all of it; one that can be read has none.
function hintCut(event) {
  const row = event.target.closest?.('.task-item, .shelf-row');
  const name = row?.querySelector('.task-title, .shelf-name');
  if (!name || row.querySelector('.task-fork-tag')) return;
  // (The words a search found behind the name are not part of it.)
  const hint = name.scrollWidth > name.clientWidth ? (name.querySelector('.task-name') || name).textContent : '';
  if ((row.title || row.dataset.smTip || '') !== hint) row.title = hint;
}

/** Home with the keyboard in its search field. */
export function focusHomeSearch(app) {
  app.switchView('home');
  const field = $('#home-search');
  field?.focus();
  field?.select?.();
}

export function bindHome(app) {
  $('#tasks-list')?.addEventListener('click', (event) => {
    const toggle = event.target.closest('.task-group-toggle');
    const row = event.target.closest('.task-item[data-task-id]');
    if (toggle) app.toggleTaskGroup(toggle.closest('.task-group'));
    else if (row) app.openTask(row.dataset.taskId);
  });
  $('#chat-recent-list')?.addEventListener('click', (event) => {
    const row = event.target.closest('.shelf-row[data-task-id]');
    if (row) app.openTask(row.dataset.taskId);
  });
  $('#chat-recent-all')?.addEventListener('click', () => {
    app.homeFolder = '';
    app.switchView('home');
    renderHome(app);
  });
  // The place names switch views (src/app.js); "All chats" also lets go of the folder.
  $('#sidebar-nav')?.addEventListener('click', (event) => {
    if (!event.target.closest('[data-view="home"]') || !app.homeFolder) return;
    app.homeFolder = '';
    renderHome(app);
  });
  $('#projects-list')?.addEventListener('click', (event) => {
    if (event.target.closest('.places-all')) {
      const before = $('#projects-list').childElementCount - 1;
      app.wholeFolders.add('projects');
      renderHome(app);
      $('#projects-list').children[before]?.focus();
      return;
    }
    const row = event.target.closest('.project[data-folder-path]');
    if (!row) return;
    app.homeFolder = row.dataset.folderPath;
    app.switchView('home');
    renderHome(app);
  });
  $('#tasks-empty')?.addEventListener('click', (event) => {
    if (!event.target.closest('.home-everywhere')) return;
    app.homeFolder = '';
    renderHome(app);
    $('#home-search')?.focus();
  });
  $('#add-folder-btn')?.addEventListener('click', () => void app.openWorkspace({ here: false }));
  for (const id of ['#tasks-list', '#chat-recent-list']) {
    for (const type of ['pointerover', 'focusin']) $(id)?.addEventListener(type, hintCut);
  }
  const field = $('#home-search');
  let typing = 0;
  // Draws what was typed now, if it still waits.
  const settle = () => {
    if (!typing) return;
    window.clearTimeout(typing);
    typing = 0;
    renderHome(app);
  };
  field?.addEventListener('input', () => {
    window.clearTimeout(typing);
    typing = window.setTimeout(settle, SEARCH_AFTER_MS);
  });
  field?.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      settle();
      $('#tasks-list .task-item')?.focus();
    } else if (event.key === 'Enter' && !event.isComposing && field.value.trim()) {
      event.preventDefault();
      settle();
      $('#tasks-list .task-item')?.click();
    } else if (event.key === 'Escape' && field.value) {
      event.preventDefault();
      field.value = '';
      renderHome(app);
    }
  });
  $('#home-new-chat')?.addEventListener('click', () => {
    const name = app.homeFolder && projectsOf(app.tasks).find((project) => project.path === app.homeFolder)?.name;
    app.newChat(name ? { folder: { name, path: app.homeFolder } } : {});
  });
}
