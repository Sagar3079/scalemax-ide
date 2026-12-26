/**
 * Files that go with a message: the attach menu, files and folders dropped anywhere on the window or pasted,
 * long pasted text as a file, the chips above the message box and under a sent message, and the
 * viewer that shows what was read of a file (a PDF or an Office file is shown as it looks, by
 * src/page-viewer.js).
 *
 * The window never sees a file's path. Main keeps a copy of each file and its text (lib/attachments.cjs)
 * and answers with an id; the text joins the message when it goes to the model. DOM is built with
 * createElement and textContent only.
 */
import { normalizeMessageFiles } from './domain.mjs';
import { draftOf, draftedFiles, noteDraft, ownerOf } from './drafts.js';
import { bindPopover, bindArrowKeys, switchComposer } from './composer-ui.js';
import { offered } from './composer-help.js';
import { closeButton } from './dialog-close.js';
import { separateCopy, toggleSeparateCopy } from './gitflow-ui.js';
import { mediaMode } from './media-ui.js';
import { canView, viewAttachment } from './page-viewer.js';

const $ = (selector) => document.querySelector(selector);
const SVG = 'http://www.w3.org/2000/svg';
export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Longer pasted text becomes a file, so the message stays readable.
export const LONG_PASTE = 4000;
const PICTURE = /^image\/(?:png|jpeg|webp|gif)$/;
// Pictures the window can turn into PNG itself.
const CONVERTIBLE = /^image\/(?:bmp|x-ms-bmp|avif|x-icon|vnd\.microsoft\.icon)$/;

// `host` is src/context-ui.js: pictures are its.
const state = { app: null, host: null, counter: 0, undo: null, plainPaste: 0, drag: false };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function icon(...paths) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
const SHEET_OF_PAPER = ['M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z', 'M14 3v4h4'];
const ICONS = {
  word: [...SHEET_OF_PAPER, 'M8.5 12h6M8.5 16h4'],
  sheet: [...SHEET_OF_PAPER, 'M8 12h8M8 16h8M12 11v7'],
  slides: ['M4 5h16v10H4Z', 'M12 15v4M9 20h6', 'M8 11l2.5-2 2 1.5L16 8'],
  pdf: [...SHEET_OF_PAPER, 'M8.5 17c2-1 3.5-3.6 3.5-6 0 2.4 1.5 4.6 3.5 5.4-2.4-.4-4.9-.2-7 .6Z'],
  code: ['m9 8-4 4 4 4', 'm15 8 4 4-4 4'],
  zip: ['M4 8h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8Z', 'M3 4h18v4H3Z', 'M10 12h4'],
  text: [...SHEET_OF_PAPER, 'M8.5 12h6M8.5 16h6'],
  folder: ['M3 7a2 2 0 0 1 2-2h4.5l2 2.5H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z'],
  bad: ['M12 8v5M12 16.5v.01', 'M12 3.5 21 19.5H3Z'],
};
const KINDS = [
  ['word', 'Word', 'docx docm dotx'], ['sheet', 'Excel', 'xlsx xlsm xltx'], ['sheet', '', 'csv tsv'], ['slides', 'PowerPoint', 'pptx pptm potx'],
  ['pdf', 'PDF', 'pdf'], ['zip', 'ZIP', 'zip'],
  ['code', '', 'js mjs cjs jsx ts mts cts tsx vue svelte py pyi ipynb java go rs c h cpp cc hpp cs php rb sh bash sql css scss less swift kt scala dart lua r html htm json jsonl yaml yml xml toml'],
].flatMap(([kind, label, list]) => list.split(' ').map((ext) => [ext, { kind, label: label || ext.toUpperCase() }]));
const KIND_OF = new Map(KINDS);

/** What a file is, from its name: { kind (for its icon and colour), label }. */
export function fileKind(name) {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''))?.[1].toLowerCase() || '';
  return KIND_OF.get(ext) || { kind: 'text', label: ext && ext.length <= 5 ? ext.toUpperCase() : 'Text' };
}
/** "840 B", "24 KB", "1.2 MB". */
export function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}
/** The small line of a chip: "PDF · 12 pages", "JS · 4 KB · first part only". */
export function fileLine(file) {
  return [file.folder ? 'Folder' : fileKind(file.name).label, file.facts || fileSize(file.bytes), file.cut ? 'first part only' : ''].filter(Boolean).join(' · ');
}

// ---- What waits in the message box --------------------------------------------------------

const entries = (taskId = state.app?.currentTaskId) => draftOf(taskId).files;
/** The files that go with the task's next message. */
export function readyFiles(taskId) {
  return normalizeMessageFiles(entries(taskId).filter((entry) => entry.status === 'ready').map((entry) => entry.file));
}
export const filesReading = (taskId) => entries(taskId).some((entry) => entry.status === 'reading');
export const filesFailed = (taskId) => entries(taskId).some((entry) => entry.status === 'error');

// ---- Files that are gone from this computer ------------------------------------------------------

// Ids that main was asked about, and those of them it does not have any more.
const asked = new Set();
const lost = new Set();
const LOST = 'It is no longer on this computer. Attach it again to use it.';
export const isLost = (file) => lost.has(file?.id);
const markLost = (entry) => Object.assign(entry, { status: 'error', lost: true, message: LOST });
const entryOf = (file) => {
  const entry = { key: file.id, status: 'ready', name: file.name, bytes: file.bytes, file };
  return isLost(file) ? markLost(entry) : entry;
};

async function askMissing(run, ids) {
  for (const id of ids) asked.add(id);
  const result = await Promise.resolve().then(() => run?.({ ids })).catch(() => null);
  const missing = result?.ok && Array.isArray(result.data?.missing) ? result.data.missing : [];
  for (const id of missing) lost.add(id);
  return missing.length > 0;
}

/**
 * Tells main which files the messages hold that are not sent yet, so that it keeps them, and marks
 * those that are gone (once, when the drafts are read).
 */
export async function holdDraftFiles(app) {
  const waiting = (app.tasks || []).flatMap((task) => (task.queue || []).flatMap((item) => item.files || []));
  const some = await askMissing(bridge()?.hold, [...draftedFiles(), ...waiting].map((file) => file.id));
  if (!some) return;
  for (const task of app.tasks) for (const entry of draftOf(task.id).files) if (entry.file && isLost(entry.file)) markLost(entry);
  renderFiles();
  app.updateSendEnabled?.();
}

/** Why the files in the message box cannot go with the message, or ''. */
export function filesProblem(taskId) {
  const entry = entries(taskId).find((item) => item.status === 'error');
  if (!entry) return '';
  return entry.lost ? `“${entry.name}” is no longer on this computer. Attach it again, or remove it from the message.`
    : `“${entry.name}” could not be read. Remove it from the message, then send.`;
}
/** Takes the task's files for the message being sent. */
export function takeFiles(taskId) {
  const files = readyFiles(taskId);
  draftOf(taskId).files = [];
  noteDraft(taskId);
  return files;
}
/** Puts files back in the task's message box (a message taken back, a fork). */
export function putFiles(taskId, files) {
  draftOf(taskId).files = normalizeMessageFiles(files).map(entryOf);
  noteDraft(taskId);
}

function bridge() {
  return window.scalemaxAPI?.attachments || null;
}
function say(message) {
  state.app?.showToast?.(message);
}

function chip(entry, { onRemove = null, extra = null } = {}) {
  const kind = entry.folder || entry.file?.folder ? 'folder' : fileKind(entry.name).kind;
  const node = element('div', `file-chip is-${entry.status}`);
  node.dataset.kind = entry.status === 'error' ? 'bad' : kind;
  const open = element(entry.status === 'ready' ? 'button' : 'span', 'file-chip-open');
  const mark = element('span', 'file-chip-icon');
  if (entry.status === 'reading') mark.append(element('span', 'file-chip-spinner'));
  else mark.append(icon(...ICONS[node.dataset.kind]));
  const words = element('span', 'file-chip-words');
  const line = entry.status === 'reading' ? 'Reading…' : entry.status === 'error' ? entry.message : fileLine(entry.file);
  words.append(element('span', 'file-chip-name', entry.name), element('span', 'file-chip-line', line));
  open.append(mark, words);
  if (entry.status === 'ready') {
    open.setAttribute('aria-label', `${entry.name}, ${line}. Look inside`);
    open.title = entry.name;
    open.addEventListener('click', () => void lookInside(entry.file, open));
  }
  node.append(open);
  if (extra) node.append(extra);
  if (onRemove) {
    const remove = element('button', 'file-chip-remove');
    remove.append(icon('M7 7l10 10M17 7 7 17'));
    remove.setAttribute('aria-label', `Remove ${entry.name}`);
    remove.addEventListener('click', onRemove);
    node.append(remove);
  }
  return node;
}

/** Draws the chips of the task on screen. */
export function renderFiles() {
  const row = $('#attachment-row');
  if (!row) return;
  const list = entries();
  row.hidden = !list.length;
  row.replaceChildren(...list.map((entry) => {
    let extra = null;
    if (typeof entry.pasted === 'string' && entry.status === 'ready') {
      extra = element('button', 'file-chip-action', 'Put it in the message');
      extra.addEventListener('click', () => unpaste(entry));
    }
    return chip(entry, { extra, onRemove: () => {
      drop(entry);
      $('#chat-input')?.focus();
    } });
  }));
}

function changed(taskId) {
  noteDraft(taskId);
  if (taskId === state.app?.currentTaskId) renderFiles();
  state.host?.changed?.(taskId);
}
function drop(entry) {
  entry.gone = true;
  const taskId = ownerOf(entry);
  const draft = draftOf(taskId);
  draft.files = draft.files.filter((item) => item !== entry);
  if (state.undo?.entry === entry) state.undo = null;
  changed(taskId);
}

/** Room for one more file in the task's message box (says so when there is none). */
function hasRoom(taskId) {
  if (entries(taskId).filter((entry) => entry.status !== 'error').length < MAX_FILES) return true;
  say(`A message can carry ${MAX_FILES} files. Send these first, then attach the rest.`);
  return false;
}

// One file on its way in: a chip that says "Reading…", then the file, or why it could not be read.
async function bringIn(taskId, { name, bytes, pasted, folder = false }, load) {
  const entry = { key: `new-${state.counter += 1}`, status: 'reading', name, bytes, ...(folder ? { folder } : {}), ...(typeof pasted === 'string' ? { pasted } : {}) };
  draftOf(taskId).files.push(entry);
  changed(taskId);
  let result;
  try {
    result = await load();
  } catch {
    result = null;
  }
  // Removed while it was read. (A new task may have taken the whole draft along meanwhile.)
  const owner = ownerOf(entry);
  if (entry.gone || !owner) return null;
  if (result?.ok && result.data?.picture) {
    drop(entry);
    state.host?.acceptPicture?.(owner, result.data.picture);
  } else if (result?.ok && result.data?.pictures) {
    // A folder with only pictures in it.
    drop(entry);
    for (const picture of result.data.pictures) if (state.host?.acceptPicture?.(owner, picture) === false) break;
    if (result.data.left > 0) say(`Only the first ${result.data.pictures.length} pictures of "${name}" were added.`);
  } else {
    const [file] = result?.ok ? normalizeMessageFiles([result.data?.file]) : [];
    if (file) Object.assign(entry, { status: 'ready', file, name: file.name, bytes: file.bytes });
    else {
      // The chip has the name already.
      const why = result?.error?.message || `This ${folder ? 'folder' : 'file'} could not be read. Try attaching it again.`;
      Object.assign(entry, { status: 'error', message: why.replace(`"${name}" `, folder ? 'This folder ' : 'This file ') });
    }
    changed(owner);
  }
  return entry;
}

const isPicture = (file) => PICTURE.test(file.type) || (!file.type && /\.(?:png|jpe?g|webp|gif)$/i.test(file.name || ''));
async function asPng(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/png'); });
    return blob ? new File([blob], `${String(file.name || 'picture').replace(/\.[^.]*$/, '')}.png`, { type: 'image/png' }) : file;
  } catch {
    return file;
  }
}

/** Files the user dropped or pasted: pictures go with the pictures, everything else is read. */
export async function addFiles(files) {
  const { app, host } = state;
  const taskId = app?.currentTaskId;
  if (!app || !files.length) return;
  // (No wait when there is nothing to convert: Send may be pressed right after the paste.)
  const converts = [...files].some((file) => CONVERTIBLE.test(file.type));
  if (converts) host?.busy?.(taskId, 1);
  const ready = converts ? await Promise.all([...files].map((file) => (CONVERTIBLE.test(file.type) ? asPng(file) : file))) : [...files];
  const pictures = ready.filter(isPicture);
  const others = ready.filter((file) => !isPicture(file));
  const work = pictures.length ? [host?.addPictures?.(pictures, taskId)] : [];
  if (others.length && onlyPictures()) say('Only pictures can be added while you make an image or a video.');
  else {
    for (const file of others) {
      const api = bridge();
      if (!api?.add) { say('Attaching files needs the desktop app.'); break; }
      if (entries(taskId).some((entry) => entry.status !== 'error' && entry.name === file.name && entry.bytes === file.size)) continue;
      if (!hasRoom(taskId)) break;
      work.push(bringIn(taskId, { name: file.name || 'file.txt', bytes: file.size }, async () => {
        if (file.size > MAX_FILE_BYTES) return { ok: false, error: { message: `This file is too big. A file can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB.` } };
        return api.add({ name: file.name || 'file.txt', data: new Uint8Array(await file.arrayBuffer()) });
      }));
    }
  }
  if (converts) host?.busy?.(taskId, -1);
  $('#chat-input')?.focus();
  await Promise.all(work);
}

/** The system's file picker. Resolves once what was picked has been read. */
export async function pickFiles({ pictures = false } = {}) {
  const { app } = state;
  const taskId = app?.currentTaskId;
  const api = bridge();
  if (!api?.pick) { say('Attaching files needs the desktop app.'); return []; }
  let picked;
  try {
    picked = await api.pick({ pictures });
  } catch {
    picked = null;
  }
  if (!picked?.ok) { say(picked?.error?.message || 'The file picker could not be opened. Try again.'); return []; }
  const work = [];
  for (const file of picked.data?.files || []) {
    if (!hasRoom(taskId)) break;
    work.push(bringIn(taskId, { name: file.name, bytes: file.bytes }, () => api.add({ ticket: file.ticket })));
  }
  if (picked.data?.left > 0) say(`A message can carry ${MAX_FILES} files, so only the first ${MAX_FILES} were added.`);
  $('#chat-input')?.focus();
  return Promise.all(work);
}

/**
 * A file for a message the app writes itself (a skill's Run): `open` ({ name, text }, what the
 * editor holds), else what the system's picker gives. Resolves to { images, files }, or null when
 * there is none (said why); the message box is left alone.
 */
export async function pickMaterial(open = null) {
  const api = bridge();
  if (!api?.add || !api.pick) { say('Attaching files needs the desktop app.'); return null; }
  const got = { images: [], files: [] };
  const take = async (load) => {
    const result = await Promise.resolve().then(load).catch(() => null);
    if (result?.ok && result.data?.picture) got.images.push(result.data.picture);
    else if (result?.ok && result.data?.file) got.files.push(...normalizeMessageFiles([result.data.file]));
    else say(result?.error?.message || 'This file could not be read. Try another one.');
  };
  if (open) await take(() => api.add({ name: open.name, data: new TextEncoder().encode(open.text) }));
  else {
    const picked = await Promise.resolve().then(() => api.pick({ pictures: false })).catch(() => null);
    if (!picked?.ok) { say(picked?.error?.message || 'The file picker could not be opened. Try again.'); return null; }
    for (const file of (picked.data?.files || []).slice(0, MAX_FILES)) await take(() => api.add({ ticket: file.ticket }));
  }
  return got.images.length || got.files.length ? got : null;
}

// One folder. `path`: where it is, when that is known: it can be the task's folder too.
async function bringFolder(name, path, load) {
  const { app } = state;
  const taskId = app?.currentTaskId;
  if (onlyPictures()) { say('Only pictures can be added while you make an image or a video.'); return null; }
  if (!hasRoom(taskId)) return null;
  const entry = await bringIn(taskId, { name, bytes: 0, folder: true }, load);
  if (entry && !entry.gone && path && app.currentTaskId === ownerOf(entry) && app.workspace?.root !== path) {
    app.showToast(entry.status === 'ready' ? `A copy of "${name}" goes with your message.` : `"${name}" can be the folder to work in.`, {
      action: {
        label: 'Work in it instead',
        run: async () => {
          const opened = await app.openFolderForTask?.(path);
          if (opened?.ok && !entry.gone) drop(entry);
        },
      },
    });
  }
  return entry;
}

/** Folders the user dropped or pasted. */
export async function addFolders(folders) {
  const api = bridge();
  if (!folders.length) return;
  if (!api?.addFolder) { say('Attaching folders needs the desktop app.'); return; }
  $('#chat-input')?.focus();
  // One after another: the toast is about one of them.
  for (const folder of folders) await bringFolder(folder.name || 'Folder', folders.length === 1 ? api.folderPath?.(folder) : '', () => api.addFolder(folder));
}

/** The system's folder picker. */
export async function pickFolder() {
  const api = bridge();
  if (!api?.pickFolder) { say('Attaching folders needs the desktop app.'); return; }
  let picked;
  try { picked = await api.pickFolder(); } catch { picked = null; }
  if (!picked?.ok) { say(picked?.error?.message || 'The folder picker could not be opened. Try again.'); return; }
  if (!picked.data) return;
  $('#chat-input')?.focus();
  await bringFolder(picked.data.name, picked.data.path, () => api.addFolder({ ticket: picked.data.ticket }));
}

/** Text the app already has (a long paste, the file open in the editor) as a file. */
export async function addText(name, text, { pasted = false } = {}) {
  const taskId = state.app?.currentTaskId;
  const api = bridge();
  if (!api?.add || !hasRoom(taskId)) return null;
  const data = new TextEncoder().encode(text);
  return bringIn(taskId, { name, bytes: data.length, ...(pasted ? { pasted: text } : {}) }, () => api.add({ name, data }));
}

// Making an image or a video takes pictures only.
const onlyPictures = () => Boolean(mediaMode(state.app));

// ---- Paste ------------------------------------------------------------------------------

/**
 * What a paste is: 'files' (attach them), 'long' (long text: a file of its own) or '' (the box
 * takes it as it is). Word, Excel and browsers put a picture of the text beside the text: the text
 * is what is meant then. A file copied in the Finder or Explorer brings its name as text.
 */
export function pasteKind({ files = [], text = '', canAttach = true, plain = false } = {}) {
  if (files.length) {
    const words = text.trim();
    const names = words.split(/\r?\n/).map((line) => line.trim().split(/[\\/]/).pop());
    const namesOnly = !words || /^(?:file|https?):\/\//i.test(words) || names.every((name) => files.some((file) => file.name === name));
    if (namesOnly || files.some((file) => !/^image\//.test(file.type))) return 'files';
  }
  return canAttach && !plain && text.length > LONG_PASTE ? 'long' : '';
}

/** "Pasted text.txt", then "Pasted text 2.txt"… */
export function pastedName(taken) {
  for (let number = 1; ; number += 1) {
    const name = `Pasted text${number > 1 ? ` ${number}` : ''}.txt`;
    if (!taken.includes(name)) return name;
  }
}

function unpaste(entry) {
  const input = $('#chat-input');
  const text = entry.pasted;
  drop(entry);
  if (!input || typeof text !== 'string') return;
  input.focus();
  // The browser's own insert keeps the box's undo history.
  if (!document.execCommand?.('insertText', false, text)) input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
  state.app?.updateSendEnabled?.();
}

function onPaste(event) {
  const data = event.clipboardData;
  if (!data) return;
  const files = [...(data.files || [])];
  const text = data.getData('text/plain') || '';
  const kind = pasteKind({ files, text, canAttach: Boolean(bridge()?.add) && !onlyPictures(), plain: Date.now() - state.plainPaste < 1000 });
  if (kind === 'files') {
    event.preventDefault();
    const folders = folderNames(data.items);
    void addFolders(files.filter((file) => folders.includes(file.name)));
    const rest = files.filter((file) => !folders.includes(file.name));
    if (rest.length) void addFiles(rest);
  } else if (kind === 'long') {
    event.preventDefault();
    const name = pastedName(entries().map((entry) => entry.name));
    void addText(name, text, { pasted: true }).then((entry) => {
      if (entry?.status === 'ready') state.undo = { entry, value: $('#chat-input')?.value ?? '' };
    });
  }
}

// ---- Drop -------------------------------------------------------------------------------

function folderNames(items) {
  const names = [];
  for (const item of items || []) {
    let entry = null;
    try { entry = item.kind === 'file' ? item.webkitGetAsEntry?.() : null; } catch { entry = null; }
    if (entry?.isDirectory) names.push(entry.name);
  }
  return names;
}

function dropArea() {
  let area = $('#drop-area');
  if (area) return area;
  area = element('div', 'drop-area');
  area.id = 'drop-area';
  area.hidden = true;
  const card = element('div', 'drop-area-card');
  const mark = element('span', 'drop-area-icon');
  mark.append(icon('M12 4v11', 'm7.5 10.5 4.5 4.5 4.5-4.5', 'M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2'));
  card.append(mark, element('strong', 'drop-area-title', 'Drop it here'), element('span', 'drop-area-text', 'It goes with your next message.'));
  area.append(card);
  document.body.append(area);
  return area;
}
function showDrop(on) {
  if (state.drag === on) return;
  state.drag = on;
  const area = dropArea();
  area.hidden = !on;
  if (!on) return;
  const pictures = onlyPictures();
  area.querySelector('.drop-area-title').textContent = pictures ? 'Drop a picture here' : 'Drop files or folders here';
  area.querySelector('.drop-area-text').textContent = pictures ? 'It is the picture to start from.' : 'They go with your next message.';
}
const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
const modalOpen = () => Boolean(document.querySelector?.('dialog[open]'));

function bindDrop() {
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (!modalOpen()) showDrop(true);
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    // Always ours: a file dropped on the window must never replace the page.
    event.preventDefault();
    event.dataTransfer.dropEffect = modalOpen() ? 'none' : 'copy';
  });
  window.addEventListener('dragleave', (event) => { if (!event.relatedTarget) showDrop(false); });
  window.addEventListener('dragend', () => showDrop(false));
  window.addEventListener('blur', () => showDrop(false));
  window.addEventListener('drop', (event) => {
    showDrop(false);
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (modalOpen()) return;
    const names = folderNames(event.dataTransfer.items);
    const files = [...event.dataTransfer.files];
    const folders = files.filter((file) => names.includes(file.name));
    const rest = files.filter((file) => !names.includes(file.name));
    if (!files.length) return;
    if (!$('#view-chat')?.classList.contains('active')) state.app?.switchView?.('chat');
    if (rest.length) void addFiles(rest);
    void addFolders(folders);
  });
}

// ---- Sent messages and the viewer ----------------------------------------------------------

/** The chips under a message the user sent. */
export function renderMessageFiles(files) {
  const box = element('div', 'msg-files');
  const list = normalizeMessageFiles(files);
  const sent = (file) => chip(isLost(file) ? { status: 'error', name: file.name, file, message: 'No longer on this computer' } : { status: 'ready', name: file.name, bytes: file.bytes, file });
  box.append(...list.map(sent));
  const ids = list.map((file) => file.id).filter((id) => !asked.has(id));
  if (ids.length && bridge()?.missing) void askMissing(bridge().missing, ids).then((some) => { if (some) box.replaceChildren(...list.map(sent)); });
  return box;
}

function viewer() {
  let dialog = $('#file-viewer');
  if (dialog) return dialog;
  dialog = element('dialog', 'file-viewer');
  dialog.id = 'file-viewer';
  dialog.setAttribute('aria-labelledby', 'file-viewer-title');
  const head = element('div', 'dialog-header');
  const words = element('div', 'file-viewer-words');
  const title = element('h2', 'file-viewer-title');
  title.id = 'file-viewer-title';
  words.append(title, element('p', 'file-viewer-line'));
  const copy = element('button', 'button secondary compact file-viewer-copy', 'Copy text');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(dialog.querySelector('.file-viewer-text').textContent);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy text'; }, 1600);
    } catch {
      say('The text could not be copied. Select it and copy it yourself.');
    }
  });
  head.append(words, copy, closeButton(() => dialog.close()));
  const body = element('div', 'dialog-body file-viewer-body');
  const note = element('p', 'file-viewer-note');
  note.hidden = true;
  const text = element('pre', 'file-viewer-text');
  text.tabIndex = 0;
  text.setAttribute('aria-label', 'What was read of the file');
  body.append(note, text);
  dialog.append(head, body);
  // A click beside the sheet closes it.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  document.body.append(dialog);
  return dialog;
}

// A PDF or an Office file as it looks; everything else as the text that was read of it.
function lookInside(file, from) {
  const shows = file.folder ? '' : canView(file.name);
  if (!shows || shows === 'page') return openFileViewer(file);
  return viewAttachment(file, { from, readText: () => void openFileViewer(file) });
}

/** Shows what was read of an attached file. The browser gives the focus back when it closes. */
export async function openFileViewer(file) {
  const dialog = viewer();
  const part = (name) => dialog.querySelector(`.file-viewer-${name}`);
  part('title').textContent = file.name;
  part('line').textContent = fileLine(file);
  part('note').hidden = true;
  part('text').textContent = '';
  part('text').dataset.state = 'loading';
  part('copy').hidden = true;
  dialog.dataset.file = file.id;
  if (!dialog.open) dialog.showModal();
  let result;
  try {
    result = await bridge()?.view?.({ id: file.id });
  } catch {
    result = null;
  }
  if (dialog.dataset.file !== file.id) return;
  delete part('text').dataset.state;
  const note = !result?.ok ? result?.error?.message || 'This file could not be shown. Attach it again to use it.'
    : result.data.cut ? 'This file is very long, so only its first part was read.'
      : result.data.more ? 'All of this file was read. Only its first part is shown here.' : '';
  part('note').hidden = !note;
  part('note').textContent = note;
  part('copy').hidden = !result?.ok;
  if (result?.ok) part('text').textContent = result.data.text;
  part('text').scrollTop = 0;
}

// ---- Wiring -------------------------------------------------------------------------------

// ---- The + menu ---------------------------------------------------------------------------------

function plusOption(id, label, note = '') {
  const option = element('button', 'composer-menu-option');
  option.id = id;
  option.setAttribute('role', 'menuitem');
  option.append(element('span', 'composer-menu-option-name', label));
  if (note) option.append(element('span', 'composer-menu-option-desc', note));
  return option;
}

/**
 * Everything that goes with a message or is needed now and then: files first, then what else the box
 * can make or do, then the add-ons. What does not apply to this chat is not in the list.
 */
function bindPlusMenu(app, host) {
  const menu = $('#attach-menu');
  if (!menu) return;
  const image = plusOption('make-image', 'Make a picture');
  const video = plusOption('make-video', 'Make a video');
  const commands = plusOption('commands-open', 'Commands');
  const copy = plusOption('copy-open', 'Work in a separate copy', 'Your files stay as they are until you merge it.');
  const line = () => {
    const node = element('div', 'menu-line');
    node.setAttribute('role', 'separator');
    return node;
  };
  const there = (...ids) => ids.map((id) => $(`#${id}`)).filter(Boolean);
  for (const old of menu.querySelectorAll?.('.menu-line') || []) old.remove();
  menu.append(...there('attach-files', 'attach-folder', 'image-btn', 'attach-open-file'),
    line(), image, video, ...there('voice-mode-btn', 'read-aloud-btn'),
    line(), commands, ...there('specs-open'), copy, ...there('compact-btn'),
    line(), ...there('addons-menu', 'active-settings-indicator'));
  // A line stands only between two entries that show.
  const drawLines = () => {
    let some = false;
    for (const node of menu.children) {
      if (!node.classList.contains('menu-line')) some ||= !node.hidden;
      else {
        node.hidden = !some;
        some = false;
      }
    }
  };
  bindPopover('#attach-menu', '#attach-btn', 'start', () => {
    const making = onlyPictures();
    const files = $('#attach-files');
    if (files) files.hidden = making;
    const folder = $('#attach-folder');
    if (folder) folder.hidden = making || !bridge()?.pickFolder;
    const open = host.openFile?.() || null;
    const option = $('#attach-open-file');
    if (option) {
      option.hidden = !open || making;
      const desc = option.querySelector('.composer-menu-option-desc');
      if (open && desc) desc.textContent = open.name;
    }
    const mode = mediaMode(app);
    image.hidden = mode === 'image' || !offered(app, 'image');
    video.hidden = mode === 'video' || !offered(app, 'video');
    // They stand at the start of a message.
    commands.hidden = making || Boolean($('#chat-input')?.value.trim());
    const own = making ? null : separateCopy(app);
    copy.hidden = own === null;
    copy.setAttribute('role', 'menuitemcheckbox');
    copy.setAttribute('aria-checked', String(own === true));
    drawLines();
  });
  bindArrowKeys(menu, '.composer-menu-option:not([hidden])');
  menu.addEventListener('click', (event) => { if (event.target.closest('.composer-menu-option')) menu.hidePopover?.(); });
  const make = (kind) => {
    const model = offered(app, kind);
    if (model) void switchComposer(app, kind, model.id).then(() => $('#chat-input')?.focus());
  };
  image.addEventListener('click', () => make('image'));
  video.addEventListener('click', () => make('video'));
  copy.addEventListener('click', () => toggleSeparateCopy(app));
  commands.addEventListener('click', () => {
    const input = $('#chat-input');
    if (!input) return;
    input.value = '/';
    input.focus();
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/**
 * `host` (src/context-ui.js): addPictures(files), acceptPicture(taskId, item) and changed(taskId).
 * `openFile()`: { name, content } of the file open in the editor, or null.
 */
export function bindAttachments(app, host) {
  state.app = app;
  state.host = host;
  const input = $('#chat-input');
  input?.addEventListener('paste', onPaste);
  input?.addEventListener('keydown', (event) => {
    const mod = event.metaKey || event.ctrlKey;
    if (!mod || event.altKey) return;
    const key = String(event.key).toLowerCase();
    // Cmd/Ctrl+Shift+V pastes the words as they are, however long.
    if (key === 'v' && event.shiftKey) state.plainPaste = Date.now();
    // Undo right after a long paste puts the text in the box after all.
    if (key === 'z' && !event.shiftKey && state.undo && !state.undo.entry.gone && ownerOf(state.undo.entry) === app.currentTaskId && input.value === state.undo.value) {
      event.preventDefault();
      unpaste(state.undo.entry);
    }
  });
  bindPlusMenu(app, host);
  $('#attach-files')?.addEventListener('click', () => void pickFiles());
  $('#attach-folder')?.addEventListener('click', () => void pickFolder());
  $('#attach-open-file')?.addEventListener('click', () => {
    const open = host.openFile?.();
    if (open) void addText(open.name, open.content);
  });
  if (typeof window.addEventListener === 'function') bindDrop();
  renderFiles();
}
