/**
 * Files in the window, the way a person expects them:
 *   - the cards under a reply for what it made (a Word document, a sheet, a picture…): Open (here,
 *     when the window can show it: src/page-viewer.js), Download, Show in folder;
 *   - everything that is saved or downloaded: where it went, with Open and Show in folder;
 *   - a link to a file in a reply (the 'scalemax:open-file' event): code and text open in the
 *     Workspace tab, documents and pages over the window, the rest in their own app; folders and
 *     programs are shown.
 * Main checks every path and does the work (lib/file-actions.cjs). What gets a card is decided in
 * src/file-kinds.mjs. DOM by createElement and textContent only.
 */
import {
  baseName, cardsCoverChanges, fileKind, folderOf, isEditable, normalizeReplyFiles, parseFileTarget, repliesToLookUp, replyFiles,
  showsInWindow, sizeText,
} from './file-kinds.mjs';
import { ask, bridge, copyWords, downloadFiles, fullPath, inTask, isCoding, openOutside, revealFile, showSaved, taskOf, viewPictures, viewerItem } from './file-bridge.js';
import { closeMenu, element, fileIcon, iconButton, openMenu } from './file-menu.js';
import { bindFileTree } from './workspace-files.js';
import { openFileInTab } from './workspace-ui.js';
import { undoFiles } from './changes-ui.js';
import { bindPageViewer, canView, viewFile } from './page-viewer.js';

export { saveTextFile, saveBytesFile } from './file-bridge.js';

const MAX_EDITOR_BYTES = 1024 * 1024;
const FIRST_CARDS = 4;
const MAX_KNOWN = 600;

// ---------------------------------------------------------------------------
// Opening what a reply points at
// ---------------------------------------------------------------------------

/** Opens a file of a task's folder in the side panel's editor. */
export async function openInEditor(app, taskId, path, place = {}) {
  const task = taskOf(app, taskId);
  if (task?.folder && task.folder.path !== app.workspace.root) {
    const outcome = await app.openTaskFolder(task);
    if (outcome !== 'ready') return false;
  }
  if (!app.workspace.root) return false;
  app.switchView('workspace');
  return openFileInTab(app, path, place);
}

// "app.js" where the reply meant "src/app.js": the only file of that name in the folder.
async function findByName(app, taskId, path) {
  const { folder, taskId: chat } = inTask(app, taskId);
  if (!folder || !window.scalemaxAPI?.workspace?.find) return null;
  const clean = path.replace(/\\/g, '/').replace(/^(?:\.?\/)+/, '');
  let result = null;
  try { result = await window.scalemaxAPI.workspace.find(baseName(clean), { folder, chat }); } catch { result = null; }
  const files = (result?.ok && Array.isArray(result.data?.files) ? result.data.files : []).map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean);
  const same = files.filter((item) => item === clean || item.endsWith(`/${clean}`));
  return same.length === 1 ? same[0] : null;
}

/**
 * Opens a file a reply names: "src/app.js:12", a full path, a file: address. Code and text open
 * in the Workspace tab (at the line), a document or a page over the window, a picture in its own
 * app; a folder is shown, and so is anything that would run. Resolves to whether something opened.
 */
export async function openLocalFile(app, value, { taskId = app.currentTaskId, line = 0, column = 0 } = {}) {
  const target = parseFileTarget(value);
  if (!target) return false;
  const where = inTask(app, taskId);
  const names = [...new Set([target.path, String(value).trim()])];
  const data = await ask(app, 'info', { ...where, paths: names }, 'That file could not be opened.');
  if (!data) return false;
  let found = data.files.find((item) => item.exists);
  if (!found) {
    const other = await findByName(app, taskId, target.path);
    if (other) found = (await ask(app, 'info', { ...where, paths: [other] }))?.files.find((item) => item.exists);
  }
  if (!found) {
    // Main says why in plain words: moved or deleted, or not in this folder.
    await openOutside(app, taskId, target.path);
    return false;
  }
  if (found.type === 'directory') return revealFile(app, taskId, found.relative);
  const at = { line: target.line || line, column: target.column || column };
  const { kind, ext } = fileKind(found.relative);
  const shownOutside = ['csv', 'tsv', 'ics', 'vcf'].includes(ext) || (kind === 'page' && !isCoding(app, taskId)) || ext === 'svg';
  if (isEditable(found.relative) && found.size <= MAX_EDITOR_BYTES && (at.line > 0 || !shownOutside)) {
    return openInEditor(app, taskId, found.relative, at);
  }
  return showFile(app, taskId, found.relative, found.size);
}

// Here, when the window can show it; else in its own app.
function showFile(app, taskId, path, size = 0, from = null) {
  return canView(path) ? viewFile(app, taskId, path, { size, from }) : openOutside(app, taskId, path);
}

// ---------------------------------------------------------------------------
// The cards under a reply
// ---------------------------------------------------------------------------

// What main last said about a file ("task\npath" → info), so a redraw shows it at once; the cards
// on screen, each with how to draw what main says; the replies looked up for what commands made.
const known = new Map();
const cards = new WeakMap();
const triedReplies = new WeakSet();
const unfolded = new WeakSet();
let infoTimer = 0;
let lookTimer = 0;

const keyOf = (app, taskId, path) => `${taskOf(app, taskId)?.folder?.path || app.workspace?.root || ''}\n${path}`;

function remember(key, info) {
  known.delete(key);
  known.set(key, info);
  if (known.size > MAX_KNOWN) known.delete(known.keys().next().value);
}

/** True when the cards show everything the changes card would (documents, with Undo in their menu). */
export function cardsReplaceChanges(app, message, taskId) {
  return Boolean(bridge()) && cardsCoverChanges(message, { coding: isCoding(app, taskId) });
}

/** The cards for what a reply made, or null when there is nothing a person would want. */
export function renderFileCards(app, message, taskId = app.tasks?.find((task) => task.messages?.includes(message))?.id || app.currentTaskId) {
  if (!message || message.role !== 'assistant' || !bridge()) return null;
  scheduleLookUp(app, taskId);
  const files = replyFiles(message, { coding: isCoding(app, taskId) });
  if (!files.length) return null;
  const pictures = files.filter((file) => file.kind === 'image' && showsInWindow(file.path));
  const others = files.filter((file) => !pictures.includes(file));
  const host = element('section', 'file-cards');
  host.setAttribute('aria-label', files.length === 1 ? 'File from this reply' : 'Files from this reply');
  if (files.length > 1) {
    const head = element('div', 'file-cards-head');
    head.append(element('span', 'file-cards-count', `${files.length} files`), iconButton('download', 'Download all', 'file-act', async (_event, button) => {
      button.disabled = true;
      const there = files.filter((file) => known.get(keyOf(app, taskId, file.path))?.exists !== false).map((file) => file.path);
      if (there.length) await downloadFiles(app, taskId, there);
      else app.showToast('Those files were moved or deleted.');
      button.disabled = false;
    }));
    host.append(head);
  }
  if (others.length) {
    const list = element('div', 'file-cards-list');
    const open = unfolded.has(message);
    others.forEach((file, index) => {
      const card = renderCard(app, taskId, file);
      if (!open && others.length > FIRST_CARDS + 1 && index >= FIRST_CARDS) card.hidden = true;
      list.append(card);
    });
    host.append(list);
    if (!open && others.length > FIRST_CARDS + 1) {
      const more = element('button', 'file-cards-more', `Show ${others.length - FIRST_CARDS} more`);
      more.addEventListener('click', () => {
        unfolded.add(message);
        const hidden = [...list.children].filter((card) => card.hidden);
        for (const card of hidden) card.hidden = false;
        more.remove();
        hidden[0]?.querySelector('button')?.focus();
      });
      host.append(more);
    }
  }
  if (pictures.length) {
    const grid = element('div', `file-pictures${pictures.length === 1 ? ' is-single' : ''}`);
    grid.append(...pictures.map((file) => renderPicture(app, taskId, file, pictures)));
    host.append(grid);
  }
  scheduleInfo(app);
  return host;
}

function register(node, app, taskId, file, draw) {
  node.dataset.file = file.path;
  cards.set(node, { taskId, path: file.path, draw });
  draw(known.get(keyOf(app, taskId, file.path)) || null);
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openCardMenu(app, taskId, file, { point: { x: event.clientX, y: event.clientY }, returnFocus: node.querySelector('button:not(:disabled)') });
  });
  // Dragged out of the window, the file itself goes along (to the desktop, a mail, another app).
  node.draggable = true;
  node.addEventListener('dragstart', (event) => {
    event.preventDefault();
    void bridge()?.drag?.({ ...inTask(app, taskId), path: file.path });
  });
}

const gone = (info) => Boolean(info && info.exists === false);
function goneWords(info) {
  if (info.reason === 'FOLDER_MISSING') return 'Its folder was moved or deleted';
  if (['FOLDER_NOT_OPENED', 'NO_WORKSPACE'].includes(info.reason)) return 'Open this chat’s folder to use it';
  return 'Moved or deleted';
}

// Download says "Saved" for a moment on the button itself.
async function downloadFrom(app, taskId, path, button) {
  button.disabled = true;
  const done = await downloadFiles(app, taskId, [path]);
  button.disabled = false;
  const icon = done.length ? button.querySelector('svg') : null;
  if (!icon) return;
  icon.replaceWith(fileIcon('check'));
  button.classList.add('is-done');
  window.setTimeout(() => {
    button.querySelector('svg')?.replaceWith(fileIcon('download'));
    button.classList.remove('is-done');
  }, 1800);
}

function renderCard(app, taskId, file) {
  const name = baseName(file.path);
  const card = element('div', 'file-card');
  card.dataset.kind = file.kind;
  const tile = element('span', 'file-tile');
  tile.append(fileIcon(file.kind));
  const words = element('button', 'file-words');
  const title = element('span', 'file-name', name);
  const meta = element('span', 'file-meta');
  words.append(title, meta);
  const seen = canView(file.path);
  const show = (from) => void showFile(app, taskId, file.path, known.get(keyOf(app, taskId, file.path))?.size || file.size, from);
  words.addEventListener('click', () => show(words));
  const acts = element('div', 'file-acts');
  const open = iconButton(seen ? 'eye' : 'open', 'Open', 'file-act', (_event, button) => show(button), { hint: `Open ${name}` });
  const download = iconButton('download', 'Download', 'file-act is-main', (_event, button) => void downloadFrom(app, taskId, file.path, button), { hint: `Download ${name}` });
  const folder = iconButton('folder', 'Show in folder', 'file-act is-icon', () => void revealFile(app, taskId, file.path), { iconOnly: true, hint: 'Show in folder' });
  const more = iconButton('more', 'More', 'file-act is-icon', (_event, button) => openCardMenu(app, taskId, file, { anchor: button }), { iconOnly: true, hint: 'More' });
  more.setAttribute('aria-haspopup', 'menu');
  acts.append(open, download, folder, more);
  card.append(tile, words, acts);
  register(card, app, taskId, file, (info) => {
    const missing = gone(info);
    card.classList.toggle('is-missing', missing);
    const size = sizeText(info?.exists ? info.size : file.size);
    const place = folderOf(info?.relative || file.path);
    meta.textContent = missing ? goneWords(info) : [file.label, size, place ? `in ${place}` : ''].filter(Boolean).join(' · ');
    words.disabled = missing;
    // (A document with macros in it runs in its own app, but is only looked at here.)
    words.title = missing ? '' : info?.runs && !seen ? 'Show in folder' : `Open ${name}`;
    acts.hidden = missing;
    open.hidden = Boolean(info?.runs) && !seen;
  });
  return card;
}

// A picture: itself, small; a click shows it large.
function renderPicture(app, taskId, file, all) {
  const name = baseName(file.path);
  const figure = element('figure', 'file-picture');
  const open = element('button', 'file-picture-open');
  open.setAttribute('aria-label', `Open ${name}`);
  const image = element('img');
  image.alt = '';
  image.decoding = 'async';
  image.draggable = false;
  image.hidden = true;
  const tile = element('span', 'file-tile');
  tile.append(fileIcon('image'));
  open.append(image, tile);
  image.addEventListener('load', () => { image.hidden = false; tile.hidden = true; });
  image.addEventListener('error', () => { image.hidden = true; tile.hidden = false; });
  open.addEventListener('click', async () => {
    const shown = all.map((item) => ({ item, info: known.get(keyOf(app, taskId, item.path)) })).filter(({ info }) => info?.preview);
    const index = shown.findIndex(({ item }) => item === file);
    if (index >= 0 && await viewPictures(app, shown.map(({ item, info }) => viewerItem(app, taskId, item.path, info.preview)), index, open)) return;
    await openOutside(app, taskId, file.path);
  });
  const caption = element('figcaption', 'file-picture-caption');
  const label = element('span', 'file-name', name);
  const meta = element('span', 'file-meta');
  const words = element('span', 'file-picture-words');
  words.append(label, meta);
  const acts = element('div', 'file-acts');
  const download = iconButton('download', 'Download', 'file-act is-icon', (_event, button) => void downloadFrom(app, taskId, file.path, button), { iconOnly: true, hint: 'Download' });
  const more = iconButton('more', 'More', 'file-act is-icon', (_event, button) => openCardMenu(app, taskId, file, { anchor: button }), { iconOnly: true, hint: 'More' });
  more.setAttribute('aria-haspopup', 'menu');
  acts.append(download, more);
  caption.append(words, acts);
  figure.append(open, caption);
  register(figure, app, taskId, file, (info) => {
    const missing = gone(info);
    figure.classList.toggle('is-missing', missing);
    open.disabled = missing;
    acts.hidden = missing;
    meta.textContent = missing ? goneWords(info) : sizeText(info?.exists ? info.size : file.size);
    const url = info?.preview?.url || '';
    if (!missing && url && image.getAttribute('src') !== url) image.src = url;
    if (missing) {
      image.removeAttribute('src');
      image.hidden = true;
      tile.hidden = false;
    }
  });
  return figure;
}

function openCardMenu(app, taskId, file, where) {
  const info = known.get(keyOf(app, taskId, file.path));
  const name = baseName(file.path);
  const there = !gone(info);
  const items = there ? [
    canView(file.path) ? { label: 'Open', icon: 'eye', run: () => void showFile(app, taskId, file.path, info?.size) } : null,
    info?.runs ? null : { label: !canView(file.path) ? 'Open' : file.kind === 'page' ? 'Open in browser' : 'Open in its app', icon: 'open', run: () => void openOutside(app, taskId, file.path) },
    isEditable(file.path) ? { label: 'Open in the editor', icon: 'edit', run: () => void openInEditor(app, taskId, info?.relative || file.path) } : null,
    { label: 'Show in folder', icon: 'folder', run: () => void revealFile(app, taskId, file.path) },
  ].filter(Boolean).concat([
    null,
    { label: 'Download', icon: 'download', run: () => void downloadFiles(app, taskId, [file.path]) },
    { label: 'Save as…', icon: 'download', run: () => void downloadFiles(app, taskId, [file.path], { ask: true }) },
  ]) : [];
  const root = taskOf(app, taskId)?.folder?.path || app.workspace.root || '';
  items.push(null, { label: 'Copy path', icon: 'copy', run: () => void copyWords(app, fullPath(root, info?.relative || file.path), 'Path copied') });
  if (there && file.undo) items.push(null, { label: 'Undo this file', icon: 'undo', danger: true, run: () => void undoFiles(app, taskId, file.undo, [file.path]) });
  openMenu({ ...where, items, label: name });
}

// ---- What main says about the files on screen -----------------------------------------------

function scheduleInfo(app, delay = 30) {
  if (infoTimer) return;
  infoTimer = window.setTimeout(() => {
    infoTimer = 0;
    void refreshCards(app);
  }, delay);
}

async function refreshCards(app) {
  const nodes = [...document.querySelectorAll('[data-file]')].filter((node) => cards.has(node));
  const byTask = new Map();
  for (const node of nodes) {
    const { taskId, path } = cards.get(node);
    if (!byTask.has(taskId)) byTask.set(taskId, new Set());
    byTask.get(taskId).add(path);
  }
  for (const [taskId, set] of byTask) {
    const paths = [...set];
    for (let start = 0; start < paths.length; start += 100) {
      let result = null;
      try {
        result = await bridge()?.info({ ...inTask(app, taskId), paths: paths.slice(start, start + 100), preview: true });
      } catch { result = null; }
      if (!result?.ok) continue;
      // The folder changed on the way: what came back is about another one.
      const folder = taskOf(app, taskId)?.folder?.path || app.workspace?.root || '';
      if (result.data.root && folder && result.data.root !== folder && !sameFolder(result.data.root, folder)) continue;
      for (const info of result.data.files) remember(keyOf(app, taskId, info.path), info);
    }
  }
  for (const node of nodes) {
    const card = cards.get(node);
    const info = known.get(keyOf(app, card.taskId, card.path));
    if (info && node.isConnected) card.draw(info);
  }
}
const sameFolder = (a, b) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();

// ---- What a reply's commands made -----------------------------------------------------------
// The changes a reply records are its own writes; a file a command made (a script that writes a
// spreadsheet) is found by when it appeared. Once per reply: what was found is saved with it.

function scheduleLookUp(app, taskId) {
  if (lookTimer || !bridge()?.made) return;
  lookTimer = window.setTimeout(() => {
    lookTimer = 0;
    void lookUp(app, taskId);
  }, 150);
}

async function lookUp(app, taskId) {
  const task = taskOf(app, taskId);
  if (!task || (!task.folder && !app.workspace?.root)) return;
  const replies = repliesToLookUp(task.messages).filter(({ message }) => !triedReplies.has(message));
  if (!replies.length) return;
  for (const { message } of replies) triedReplies.add(message);
  let result = null;
  try {
    result = await bridge().made({ ...inTask(app, taskId), windows: replies.map(({ since, until }) => ({ since, until })) });
  } catch { result = null; }
  if (!result?.ok || !Array.isArray(result.data?.files)) return;
  let changed = false;
  let show = false;
  replies.forEach(({ message }, index) => {
    const files = normalizeReplyFiles(result.data.files[index]) || [];
    // A folder too big to look through may still hold something: it is looked through next time.
    if (!files.length && result.data.complete === false) return;
    const before = replyFiles(message, { coding: isCoding(app, taskId) }).length;
    message.files = files;
    changed = true;
    if (replyFiles(message, { coding: isCoding(app, taskId) }).length !== before) show = true;
  });
  if (!changed) return;
  void app.persist('tasks');
  if (show && app.currentTaskId === taskId) app.renderChat();
}

export function bindFilesUi(app) {
  bindFileTree(app);
  bindPageViewer(app);
  // A link to a file in a reply (src/markdown.js fires it).
  document.addEventListener('scalemax:open-file', (event) => {
    const detail = event.detail || {};
    if (typeof detail.path === 'string') void openLocalFile(app, detail.path, { line: Number(detail.line) || 0, column: Number(detail.column) || 0 });
  });
  // Files may have been moved or deleted while another app was in front.
  window.addEventListener('focus', () => scheduleInfo(app, 200));
  document.addEventListener('scalemax:view', closeMenu);
  bridge()?.onSaved?.((saved) => {
    if (saved?.saved) showSaved(app, saved);
    else app.showToast(`${saved?.name || 'That file'} could not be saved. Try again.`);
  });
}


