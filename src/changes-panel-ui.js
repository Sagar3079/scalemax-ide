/**
 * The side panel's Changes: the files the chat on screen changed and, in a Git folder, the others
 * that are not committed, each with the lines added and removed; a file's name opens its lines
 * under it. Below them "Undo all…", "Commit…" and, behind "⋯", what else Git can do. What stands in
 * the list is src/changes-list.mjs; undoing and keeping go through the replies' records
 * (src/changes-ui.js); Git's own buttons and dialogs are src/gitflow-ui.js, which draws them out of
 * sight here and answers their clicks. DOM by createElement only.
 */
import { addedText, canUndo, chatChanges, filesChanged, numberWidth, panelRows, parseGitDiff, undoSteps } from './changes-list.mjs';
import { counts, keepFiles, openReview, undoSeveral, whenChanged } from './changes-ui.js';
import { askConfirm } from './confirm-dialog.js';
import { baseName, folderOf } from './file-kinds.mjs';
import { copyWords, fullPath, revealFile, saveTextFile } from './file-bridge.js';
import { iconButton, openMenu } from './file-menu.js';
import { replyTime } from './home.mjs';
import { folderState, folderWords, placeOf, takeWayOut } from './chat-folder.mjs';

const $ = (selector) => document.querySelector(selector);
// More lines than this of one file are not drawn; the editor has them all.
const MAX_LINES = 2000;
const NAMES_SHOWN = 8;
const WAIT = 'Available when the reply ends';
const SVG = 'http://www.w3.org/2000/svg';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

// Says that the lines stand under the name; it points at the name while they do not (workspace.css).
function foldSign() {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of [['class', 'change-fold'], ['viewBox', '0 0 16 16'], ['aria-hidden', 'true'], ['focusable', 'false']]) svg.setAttribute(name, value);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M4 6l4 4 4-4');
  svg.append(path);
  return svg;
}

// The chat shown, the files open in the list (`touched`: by the user), and what Git said last:
// { root, isRepo, files, error, text, diff }; null: not asked yet.
const view = { shown: false, chat: '', open: new Set(), touched: false, git: null, gitToken: 0, rows: { chat: [], other: [] }, drawn: '' };
// Lines already loaded: what names a file's change -> its node.
const loaded = new Map();

const chatFolder = (app) => app.currentTask()?.folder?.path || '';
// Git answers for the folder on screen, which is this chat's own or none (src/chat-folder.mjs).
const gitHere = (app) => (view.git && view.git.root === app.workspace?.root && view.git.root === chatFolder(app) ? view.git : null);

/** Whether a reply works in the folder of the chat on screen: nothing is undone or committed under it. */
function working(app) {
  const folder = chatFolder(app);
  for (const id of app.replies?.keys?.() || []) {
    if (id === app.currentTaskId || (folder && app.tasks.find((task) => task.id === id)?.folder?.path === folder)) return true;
  }
  return false;
}

/** What Git says about the open folder (setGitDecorations in src/workspace-ui.js passes it on). */
export function showGitFiles(app, { files = [], isRepo = false, branch = '', error = '' } = {}) {
  view.git = { root: app.workspace?.root || '', isRepo: Boolean(isRepo), branch: branch || '', files, error, text: '', diff: null, sum: '' };
  // No Commit under a reply either, where there is no Git (src/changes-ui.js; changes.css).
  $('#view-chat')?.classList.toggle('no-git', !isRepo);
  if (view.shown) void loadGitDiff(app);
}

// Whether Git's diff is still the same text.
function sumOf(text) {
  let sum = 0;
  for (let at = 0; at < text.length; at += 1) sum = (Math.imul(sum, 31) + text.charCodeAt(at)) | 0;
  return `${text.length} ${sum}`;
}

async function loadGitDiff(app) {
  const { git } = view;
  const token = (view.gitToken += 1);
  if (git?.isRepo && git.files.length && !git.diff) {
    let result = null;
    try { result = await window.scalemaxAPI?.workspace?.gitDiff?.('', placeOf(app)); } catch { result = null; }
    if (token !== view.gitToken || view.git !== git) return;
    git.text = result?.ok ? result.data?.diff || '' : '';
    git.diff = parseGitDiff(git.text);
    git.sum = sumOf(git.text);
  }
  drawChanges(app);
}

// ---- A file's lines ------------------------------------------------------------------------------

const note = (text) => element('p', 'change-note', text);

function lines(hunks) {
  const box = element('div', 'change-diff');
  box.tabIndex = 0;
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', 'Changed lines');
  box.style.setProperty('--digits', String(numberWidth(hunks)));
  const list = element('div', 'change-diff-lines');
  let left = MAX_LINES;
  for (const [index, hunk] of hunks.entries()) {
    if (left <= 0) break;
    if (index) list.append(element('div', 'change-gap'));
    for (const line of hunk.lines.slice(0, left)) {
      if (line.noNewline) continue;
      const kind = line.type === '+' ? 'add' : line.type === '-' ? 'del' : 'same';
      const row = element('div', `change-line is-${kind}`);
      const text = element('span', 'change-text');
      const sign = element('span', 'change-sign', kind === 'add' ? '+' : kind === 'del' ? '−' : ' ');
      if (kind !== 'same') sign.setAttribute('aria-label', kind === 'add' ? 'Added' : 'Removed');
      text.append(sign, line.text);
      row.append(element('span', 'change-num', String((kind === 'del' ? line.oldLine : line.newLine) || '')), text);
      list.append(row);
    }
    left -= hunk.lines.length;
  }
  box.append(list);
  return left < 0 ? [box, note('The rest is too long to show here. The editor has the whole file.')] : [box];
}

function diffNodes(data) {
  if (data.untracked) return [note('This file was too big to record, so its lines cannot be shown.')];
  if (data.noDiff) return [note('This change is too big to show here.')];
  if (data.binary) return [note('This file has no lines of text to show.')];
  if (!data.hunks?.length) return [note(data.kind === 'created' ? 'The file is new and empty.' : 'No lines differ.')];
  const nodes = lines(data.hunks);
  if (data.truncated) nodes.push(note('The rest of this change is too long to show here.'));
  return nodes;
}

const NOW = {
  changed: 'This file changed again since, so it cannot be undone here.',
  original: 'This file is already back as it was.',
  missing: 'This file is not there any more.',
};

// A file the chat changed: each reply's lines, the oldest first.
async function chatLines(app, entry) {
  const nodes = [];
  for (const [index, part] of entry.parts.entries()) {
    let result;
    try {
      result = await window.scalemaxAPI?.checkpoints?.diff?.({ id: part.id, path: entry.path });
    } catch (error) {
      result = { ok: false, error: { message: error?.message } };
    }
    if (entry.parts.length > 1) nodes.push(element('p', 'change-part', part.time ? `Reply from ${replyTime(part.time)}` : `Reply ${index + 1}`));
    if (!result?.ok) {
      nodes.push(note(result?.error?.message || 'The lines of this file could not be loaded.'));
      continue;
    }
    nodes.push(...diffNodes(result.data));
    if (index === entry.parts.length - 1 && NOW[result.data.current]) nodes.push(note(NOW[result.data.current]));
  }
  return nodes;
}

// A file only Git knows about: its diff, or the whole of a new one.
async function gitLines(app, entry) {
  const diff = gitHere(app)?.diff?.get(entry.path);
  if (diff) return diffNodes(diff);
  if (entry.status !== '??') return [note('This change is marked for the next version in Git. Commit… takes it along.')];
  let result = null;
  try { result = await window.scalemaxAPI?.workspace?.read?.(entry.path, placeOf(app)); } catch { result = null; }
  if (result?.ok) return diffNodes({ kind: 'created', ...addedText(result.data.content) });
  return [note(result?.error?.code === 'BINARY_FILE' || result?.error?.code === 'INVALID_UTF8' ? 'This file has no lines of text to show.' : 'This is new. Open Files to look into it.')];
}

// What names a change: the same words, the same lines.
const keyOf = (entry) => (entry.parts
  ? `chat\n${entry.path}\n${entry.parts.map((part) => `${part.id} ${part.file.added} ${part.file.removed} ${part.file.partly?.changes || 0}`).join('\n')}`
  // (Git's diff leaves new files out: an open one is read again each time.)
  : `git\n${entry.path}\n${entry.status === '??' && view.open.has(entry.path) ? view.gitToken : view.git?.sum}`);

function fillLines(app, entry, host) {
  const key = keyOf(entry);
  const known = loaded.get(key);
  if (known) {
    host.replaceChildren(...known);
    return;
  }
  // Said only when it takes a moment.
  const wait = window.setTimeout(() => { if (!host.childElementCount) host.append(note('Loading…')); }, 200);
  void (entry.parts ? chatLines(app, entry) : gitLines(app, entry)).then((nodes) => {
    window.clearTimeout(wait);
    if (!host.isConnected || host.dataset.key !== key) return;
    // Only what is on screen is worth keeping.
    if (loaded.size > 30) loaded.clear();
    loaded.set(key, nodes);
    host.replaceChildren(...nodes);
  });
}

// ---- The rows ---------------------------------------------------------------------------------------

async function openInFiles(app, path) {
  if (app.currentTask()?.folder && app.currentTask().folder.path !== app.workspace?.root) {
    if ((await app.openTaskFolder?.()) !== 'ready') return;
  }
  app.openSide('files');
  await app.openFile(path);
}

function rowMenu(app, entry, where) {
  const { parts, path } = entry;
  const id = app.currentTaskId;
  const busy = working(app);
  const gone = entry.kind === 'deleted';
  openMenu({
    ...where,
    label: path,
    returnFocus: () => rowOf(path)?.querySelector('.change-open') || $('#side-tab-changes'),
    items: [
      { label: 'Open the file', disabled: gone, run: () => void openInFiles(app, path) },
      ...(parts ? [{ label: 'Compare in a window…', run: () => void openReview(app, id, parts.at(-1).id, path, rowOf(path)?.querySelector('.change-open')) }] : []),
      { label: 'Show in folder', disabled: gone, run: () => void revealFile(app, parts ? id : null, path) },
      { label: 'Copy path', run: () => void copyWords(app, fullPath(chatFolder(app), path), 'Path copied') },
      ...(parts ? [
        null,
        { label: 'Keep', disabled: busy, run: () => void keepEntries(app, id, [entry]) },
        { label: 'Undo', disabled: busy || !canUndo(entry), danger: true, run: () => void undoSeveral(app, id, undoSteps([entry])) },
      ] : []),
    ],
  });
}

const rowOf = (path) => [...document.querySelectorAll('#changes-list .change')].find((row) => row.dataset.path === path) || null;

async function keepEntries(app, taskId, entries) {
  const byId = new Map();
  for (const entry of entries) for (const part of entry.parts.filter(({ file }) => !file.untracked)) byId.set(part.id, [...(byId.get(part.id) || []), entry.path]);
  let kept = true;
  for (const [id, paths] of byId) kept = (await keepFiles(app, taskId, id, paths, { all: true })) && kept;
  if (kept) app.showToast(entries.length === 1 ? `Kept the changes to ${baseName(entries[0].path)}` : `Kept the changes to ${entries.length} files`);
}

function makeRow(app, entry) {
  const row = element('div', 'change');
  row.dataset.path = entry.path;
  row.dataset.kind = entry.kind;
  row.setAttribute('role', 'listitem');
  const open = view.open.has(entry.path);
  const head = element('div', 'change-head');
  const name = element('button', 'change-open');
  name.setAttribute('aria-expanded', String(open));
  name.append(foldSign(), element('span', 'change-name', baseName(entry.path)));
  const folder = folderOf(entry.path);
  if (folder) name.append(element('span', 'change-folder', folder));
  name.title = folder ? entry.path : '';
  const more = iconButton('more', 'More', 'icon-button change-more', (_event, button) => rowMenu(app, entry, { anchor: button }), { iconOnly: true, hint: `More for ${entry.path}` });
  more.setAttribute('aria-haspopup', 'menu');
  // As on Home: one file takes the Tab key, ↑ ↓ go to the others and → to its "⋯".
  more.tabIndex = -1;
  // Lines say it in numbers; where there are none, a word does.
  const plain = !entry.parts && !entry.added && !entry.removed;
  const word = entry.kind === 'deleted' ? 'Deleted' : entry.kind === 'created' ? 'New' : 'Changed';
  const side = plain || entry.kind === 'deleted' ? element('span', 'changes-counts') : counts(entry);
  if (!side.childElementCount) side.append(element('span', 'changes-zero', word));
  // What the columns say to the eye.
  const lines = [entry.added ? `${entry.added} ${entry.added === 1 ? 'line' : 'lines'} added` : '', entry.removed ? `${entry.removed} removed` : ''].filter(Boolean);
  name.setAttribute('aria-label', [baseName(entry.path), ...(folder ? [`in ${folder}`] : []), ...(plain || entry.kind === 'deleted' || !lines.length ? [word.toLowerCase()] : lines)].join(', '));
  head.append(name, more, side);
  row.append(head);
  if (open) {
    const box = element('div', 'change-lines');
    box.dataset.key = keyOf(entry);
    row.append(box);
    fillLines(app, entry, box);
  }
  return row;
}

// Why there is no Commit, in a folder that has Git.
const gitTrouble = (git) => git.error.replace(/^fatal:\s*(.)/i, (_all, letter) => `Git says: ${letter}`);

// The file the keyboard enters the list at.
function oneStop(list, path = '') {
  const names = [...list.querySelectorAll('.change-open')];
  const stop = names.find((name) => name.closest('.change').dataset.path === path) || names[0];
  for (const name of names) name.tabIndex = name === stop ? 0 : -1;
}

function emptyWords(app, git) {
  const { text } = folderWords(app);
  if (text || folderState(app) === 'opening') return text;
  if (git?.error) return gitTrouble(git);
  return git?.isRepo ? 'Nothing has changed since the last commit.' : 'Files this chat changes are listed here. You can look at the lines and undo them.';
}

// With no folder to look into: why, and the way out.
function emptyNodes(app, git) {
  const words = element('p', 'panel-empty', emptyWords(app, git));
  const { action, label } = folderWords(app);
  if (!action) return [words];
  const button = element('button', 'button secondary', label);
  button.addEventListener('click', () => void takeWayOut(app, action));
  const box = element('div', 'panel-way-out');
  box.append(button);
  return [words, box];
}

/** Draws the list again when it is on screen; the place, the open files and the keyboard stay. */
export function drawChanges(app) {
  const list = $('#changes-list');
  if (!list || !view.shown) return;
  const task = app.currentTask();
  const git = gitHere(app);
  if (view.chat !== (task?.id || '')) {
    Object.assign(view, { chat: task?.id || '', touched: false, drawn: '' });
    view.open.clear();
  }
  view.rows = panelRows(chatChanges(task), git);
  const { chat, other } = view.rows;
  const all = [...chat, ...other];
  // The first file is open to start with, so the panel says something at once.
  if (!view.touched) view.open = new Set(all.length ? [all[0].path] : []);
  // The same files with the same numbers: the lines being read are left alone.
  const drawn = JSON.stringify([view.chat, git?.error, git?.isRepo, chatFolder(app), folderState(app), [...view.open], all.map((entry) => [keyOf(entry), entry.kind, entry.added, entry.removed])]);
  if (drawn !== view.drawn) {
    view.drawn = drawn;
    const active = list.contains(document.activeElement) ? document.activeElement : null;
    const held = active?.closest('.change')?.dataset.path;
    const part = active?.classList.contains('change-more') ? '.change-more' : '.change-open';
    const top = list.scrollTop;
    const head = (text) => element('h2', 'group-head change-group', text);
    list.replaceChildren(
      ...(chat.length && other.length ? [head('This chat')] : []), ...chat.map((entry) => makeRow(app, entry)),
      ...(chat.length && other.length ? [head('Also in this folder')] : []), ...other.map((entry) => makeRow(app, entry)),
      ...(!all.length ? emptyNodes(app, git) : folderWords(app).text ? [element('p', 'change-note git-trouble', folderWords(app).text)] : git?.error ? [element('p', 'change-note git-trouble', gitTrouble(git))] : []),
    );
    oneStop(list, held);
    list.scrollTop = top;
    if (held) rowOf(held)?.querySelector(part)?.focus({ preventScroll: true });
  }
  drawFoot(app, git, all.length);
}

// ---- The bar below ----------------------------------------------------------------------------------

function setOff(button, off, hint) {
  // Not `disabled`: the hint why has to be reachable, by the pointer and by the keyboard.
  button.setAttribute('aria-disabled', String(off));
  button.title = off ? WAIT : hint;
}

function drawFoot(app, git, count) {
  const foot = $('#changes-foot');
  if (!foot) return;
  const undo = $('#changes-undo-all');
  const commit = $('#git-commit');
  const busy = working(app);
  foot.hidden = !count && !git?.isRepo;
  const words = $('#changes-count');
  const said = count || !git?.branch ? filesChanged(count) : `Branch ${git.branch}`;
  if (words.textContent !== said) {
    // (A narrow panel shows "6 files": workspace.css.)
    const short = said.endsWith(' changed') ? said.slice(0, -' changed'.length) : '';
    words.replaceChildren(...(short ? [short, element('span', 'changes-count-more', ' changed')] : [said]));
  }
  // The branch, and how far it is from the one it is shared with (src/gitflow-ui.js).
  const branch = $('#workspace-branch');
  words.title = git?.isRepo && branch ? branch.title || branch.dataset.smTip || '' : '';
  undo.hidden = !view.rows.chat.some(canUndo);
  setOff(undo, busy, '');
  commit.hidden = !git?.isRepo || !count;
  setOff(commit, busy, 'Save these changes as a version in Git');
  $('#changes-more').hidden = !moreItems(app).length;
}

// Git's own buttons are out of sight (index.html); their state and what they do are src/gitflow-ui.js's.
function pressItem(label, selector) {
  const button = $(selector);
  return { label, disabled: !button || button.disabled, run: () => button.click() };
}

function moreItems(app) {
  const git = gitHere(app);
  const { chat } = view.rows;
  const busy = working(app);
  const behind = Number(/, (\d+) commits? to pull/.exec($('#workspace-branch')?.title || $('#workspace-branch')?.dataset.smTip || '')?.[1] || 0);
  const branch = $('#workspace-branch .ws-branch-name')?.textContent || '';
  const stash = $('#git-stash-restore');
  return [
    ...(chat.length > 1 ? [{ label: 'Keep all', disabled: busy, run: () => void keepEntries(app, app.currentTaskId, chat) }] : []),
    ...(git?.isRepo ? [
      ...(chat.length > 1 ? [null] : []),
      pressItem('Look for changes again', '#git-refresh'),
      pressItem(behind ? `Pull ${behind} ${behind === 1 ? 'commit' : 'commits'}` : 'Pull', '#git-pull'),
      pressItem(branch ? `Switch from ${branch}…` : 'Switch branch…', '#git-switch'),
      ...(stash && !stash.hidden ? [pressItem('Restore stashed changes', '#git-stash-restore')] : []),
      ...(git.text ? [null, { label: 'Save as a patch file…', run: () => void saveTextFile(app, `${baseName(git.root) || 'changes'}.patch`, git.text) }] : []),
    ] : []),
  ];
}

async function undoAll(app) {
  const taskId = app.currentTaskId;
  const entries = view.rows.chat.filter(canUndo);
  if (!entries.length) return;
  const names = entries.map((entry) => entry.path);
  const sure = await askConfirm({
    title: entries.length === 1 ? 'Undo the changes in 1 file?' : `Undo the changes in ${entries.length} files?`,
    message: 'They go back to what they were before this chat changed them. A file that was changed again since stays as it is.',
    details: names.length > NAMES_SHOWN + 1 ? [...names.slice(0, NAMES_SHOWN), `and ${names.length - NAMES_SHOWN} more`] : names,
    confirmLabel: 'Undo',
    cancelLabel: 'Keep changes',
    danger: true,
    returnFocus: () => ($('#changes-undo-all')?.hidden ? $('#side-tab-changes') : $('#changes-undo-all')),
  });
  if (!sure) return;
  // A reply may have started, or finished, while the question was open.
  if (working(app)) {
    app.showToast('A reply is working in this folder. Undo again when it ends.');
    return;
  }
  const task = app.tasks.find((item) => item.id === taskId);
  await undoSeveral(app, taskId, undoSteps(panelRows(chatChanges(task), app.currentTaskId === taskId ? gitHere(app) : null).chat.filter((entry) => names.includes(entry.path))));
}

function toggle(app, path) {
  view.touched = true;
  if (!view.open.delete(path)) view.open.add(path);
  drawChanges(app);
}

function show(app, on) {
  view.shown = on;
  if (!on) return;
  view.drawn = '';
  drawChanges(app);
  if (view.git?.isRepo && !view.git.diff) void loadGitDiff(app);
}

export function bindChangesPanel(app) {
  const list = $('#changes-list');
  const foot = $('#changes-foot');
  if (!list || !foot) return;
  const commit = $('#git-commit');
  if (commit.parentElement !== foot) foot.append(commit);
  commit.classList.remove('compact');
  // Why Git could not ask the shared copy what is new; anything else it says is not worth a line.
  const fetched = $('#git-fetch-state');
  if (fetched) foot.before(fetched);
  whenChanged(() => drawChanges(app));
  list.addEventListener('click', (event) => {
    const name = event.target.closest('.change-open');
    if (name) toggle(app, name.closest('.change').dataset.path);
  });
  list.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('.change-head')?.parentElement;
    if (!row) return;
    event.preventDefault();
    const entry = [...view.rows.chat, ...view.rows.other].find((item) => item.path === row.dataset.path);
    const box = row.getBoundingClientRect();
    if (entry) rowMenu(app, entry, { point: event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: box.left + 16, y: box.top + 36 } });
  });
  list.addEventListener('focusin', (event) => {
    const path = event.target.closest?.('.change')?.dataset.path;
    if (path) oneStop(list, path);
  });
  list.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const row = event.target.closest?.('.change-head');
    if (row && ((event.key === 'ArrowRight' && event.target.classList.contains('change-open')) || (event.key === 'ArrowLeft' && event.target.classList.contains('change-more')))) {
      event.preventDefault();
      row.querySelector(event.key === 'ArrowRight' ? '.change-more' : '.change-open').focus();
      return;
    }
    if (!event.target.classList?.contains('change-open')) return;
    const names = [...list.querySelectorAll('.change-open')];
    const at = names.indexOf(event.target);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: names.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    names[to]?.focus();
  });
  // Off while a reply works: nothing behind the button hears the press.
  foot.addEventListener('click', (event) => {
    if (!event.target.closest('[aria-disabled="true"]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  $('#changes-undo-all').addEventListener('click', () => void undoAll(app));
  $('#changes-more').addEventListener('click', (event) => openMenu({ anchor: event.currentTarget, items: moreItems(app), label: 'More' }));
  document.addEventListener('scalemax:side', (event) => show(app, event.detail.tab === 'changes'));
}

