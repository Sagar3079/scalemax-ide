/**
 * What goes with a message besides its text:
 *   - pictures: pasted, dropped or picked, kept in the app's media folder by id (main reads them
 *     and gives the model image parts, main.js withImages);
 *   - files (src/attachments-ui.js), kept in the app's own data by id the same way;
 *   - files named with @: typing "@" opens a menu of the open folder's files (workspace:find)
 *     and its running background commands ("job:j1 · npm run dev"); on send, each file still
 *     named in the text goes along as its contents (read through the workspace service, so
 *     secret files and links are refused there);
 *   - "@folder/" goes along as what is in that folder (two levels), "@https://…" as the page's
 *     text (fetched by main with web_open's guards) and "@job:j2" as a background command's
 *     recent output (only one of this folder): main resolves them (mention:resolve).
 * DOM is built with createElement and textContent only (no HTML).
 */
import { normalizeMessageImages, normalizeMessageFiles } from './domain.mjs';
import { openConversation, openRow, pictureButton } from './media-view.js';
import { draftOf, noteDraft, loadDrafts } from './drafts.js';
import { bindAttachments, renderFiles, takeFiles, putFiles, readyFiles, filesReading, filesFailed, filesProblem, holdDraftFiles, pickFiles } from './attachments-ui.js';
import { bindDictation } from './dictation-ui.js';
import { bindVoice } from './voice-ui.js';
import { bindComposerHelp } from './composer-help.js';
import { bindPersonalize } from './personalize-ui.js';
import { activeTabContent } from './workspace-ui.js';
import { placeOf } from './chat-folder.mjs';
import { mediaMode, startFromPicture } from './media-ui.js';
import { onCloseMenus } from './menus.js';

const $ = (selector) => document.querySelector(selector);
const MEDIA_ID = /^m-[a-f0-9]{16}$/;
const MAX_PENDING_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
// A file named with @ is sent up to this size, and all of a message's files together up to
// MAX_MENTIONS_BYTES (the rest is left out, and the model is told), so a message stays well under
// the 1 MB a message may have.
const MAX_MENTION_BYTES = 128 * 1024;
const MAX_MENTIONS_BYTES = 512 * 1024;
const MAX_MENTIONS = 8;
// "@path" right before the caret: start of the text or after a space, no spaces inside.
const MENTION_AT_CARET = /(^|\s)@([^\s@]*)$/;
// Every "@…" in a message: a web address, a background command ("job:j2"), or a path with
// letters, digits and . _ - / only (a folder when it ends in "/").
const MENTION_IN_TEXT = /(^|\s)@(?:(https?:\/\/[^\s<>"'`]+)|job:(j\d{1,9})(?![\w\-/])|([\w.\-/]+[\w\-/]))/g;
// Folders offered in the menu besides the files.
const MAX_FOLDER_SUGGESTIONS = 5;
// Running background commands offered in the menu besides the files.
const MAX_JOB_SUGGESTIONS = 5;

const state = { app: null, busy: new Map(), sendFor: '', menu: null, results: [], details: new Map(), running: new Set(), active: 0, token: 0, timer: null };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

// ---- Pictures ---------------------------------------------------------------------------

/**
 * The selected chat model cannot read pictures: its entry says so, or it refused one this
 * session (unknown counts as "may").
 */
function modelRefusesPictures(app, id = app.provider?.model) {
  if (app.noPictureModels?.has(id)) return true;
  const model = (app.providerCatalog || []).find((item) => item.id === id);
  return model?.vision === false;
}
/** Whether the task's pictures go to the selected model (src/app.js handleSend). */
export function picturesAllowed(app, id = app.provider?.model) {
  return !modelRefusesPictures(app, id);
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

// The pictures waiting in the message box of the task on screen (each task has its own, src/drafts.js).
const pending = () => draftOf(state.app?.currentTaskId).images;

/** Draws what waits in the message box of the task on screen: its pictures and its files. */
export function renderPending() {
  renderFiles();
  const row = $('#image-row');
  if (row) {
    const adding = state.busy.get(state.app?.currentTaskId) || 0;
    row.hidden = !pending().length && !adding;
    row.replaceChildren(...pending().map((picture) => {
      const item = element('div', 'composer-image');
      const img = pictureButton({
        id: picture.id, name: picture.name || 'Attached picture', className: 'composer-image-open', imageClass: 'composer-image-thumb',
        onOpen: (from) => openRow(state.app, row, from),
      });
      const remove = element('button', 'composer-image-remove', '×');
      remove.setAttribute('aria-label', `Remove ${picture.name || 'the picture'}`);
      remove.addEventListener('click', () => {
        const draft = draftOf(state.app?.currentTaskId);
        draft.images = draft.images.filter((item) => item.id !== picture.id);
        noteDraft(state.app?.currentTaskId);
        renderPending();
        $('#chat-input')?.focus();
      });
      item.append(img, remove);
      return item;
    }), ...(adding ? [element('span', 'composer-image-busy', adding > 1 ? 'Adding the pictures…' : 'Adding the picture…')] : []));
  }
  state.app?.updateSendEnabled?.();
}

function accept(taskId, item) {
  if (!item || !MEDIA_ID.test(item.id)) return false;
  const { app } = state;
  if (modelRefusesPictures(app) && !mediaMode(app)) {
    app.showToast?.('This model cannot read pictures. Pick another model to send one.');
    return false;
  }
  // Making an image or a video: the picture is the one to start from.
  if (mediaMode(app) && taskId === app.currentTaskId) return startFromPicture(app, item);
  const { images } = draftOf(taskId);
  if (images.length >= MAX_PENDING_IMAGES) {
    app?.showToast?.(`A message can carry ${MAX_PENDING_IMAGES} pictures. Send these first, then add the rest.`);
    return false;
  }
  if (!images.some((picture) => picture.id === item.id)) images.push({ id: item.id, ...(item.name ? { name: item.name } : {}) });
  noteDraft(taskId);
  return true;
}

// `by` more (or fewer) things are being added to a task's message: Send waits for them.
function busy(taskId, by) {
  state.busy.set(taskId, Math.max(0, (state.busy.get(taskId) || 0) + by));
  renderPending();
  sendIfReady(taskId);
}

// A picture belongs to the task it was added in, also when another one is open by then.
async function addPictures(files, taskId = state.app?.currentTaskId) {
  const app = state.app;
  const api = window.scalemaxAPI?.media;
  if (!api?.importImage) { app?.showToast?.('Pictures need the desktop app'); return; }
  if (modelRefusesPictures(app) && !mediaMode(app)) { app.showToast('This model cannot read pictures. Pick another model to send one.'); return; }
  const pictures = files.filter((file) => file.size <= MAX_IMAGE_BYTES);
  if (pictures.length < files.length) app.showToast('That picture is larger than 20 MB');
  if (!pictures.length) return;
  // All of them from the start: a message does not go after the first one.
  busy(taskId, pictures.length);
  for (const file of pictures) {
    try {
      const data = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
      const result = await api.importImage({ data, name: file.name || 'pasted picture' });
      if (!result?.ok) app.showToast(result?.error?.message || 'That picture could not be added');
      else accept(taskId, result.data);
    } catch {
      app.showToast('That picture could not be read');
    } finally {
      busy(taskId, -1);
    }
  }
}

async function pickImage() {
  const app = state.app;
  if (modelRefusesPictures(app) && !mediaMode(app)) { app.showToast('This model cannot read pictures. Pick another model to send one.'); return; }
  if (window.scalemaxAPI?.attachments?.pick) { await pickFiles({ pictures: true }); return; }
  const api = window.scalemaxAPI?.media;
  if (!api?.pickImage) { app?.showToast?.('Pictures need the desktop app'); return; }
  const taskId = app.currentTaskId;
  const result = await api.pickImage();
  if (!result?.ok) { app.showToast(result?.error?.message || 'That picture could not be added'); return; }
  if (result.data && accept(taskId, result.data)) renderPending();
  $('#chat-input')?.focus();
}

/** What waits in the message box of a task: { images, files }. */
export function composerContext(taskId = state.app?.currentTaskId) {
  return { images: normalizeMessageImages(draftOf(taskId).images), files: readyFiles(taskId) };
}

/** Takes what waits in the message box for the message being sent (and empties the box). */
export function takeComposerContext(app, taskId = app?.currentTaskId) {
  const images = normalizeMessageImages(draftOf(taskId).images);
  draftOf(taskId).images = [];
  const files = takeFiles(taskId);
  renderPending();
  return { images, files };
}

/** Puts a message's pictures and files back in the box of the task on screen (rewind, fork, edit). */
export function fillComposerContext(app, { images, files } = {}) {
  const taskId = app?.currentTaskId;
  draftOf(taskId).images = normalizeMessageImages(images);
  putFiles(taskId, normalizeMessageFiles(files));
  renderPending();
}

/** Something waits in the message box besides words, so a message can go without any. */
export function hasComposerContext(app) {
  const { images, files } = composerContext(app?.currentTaskId);
  return images.length > 0 || files.length > 0;
}

/** What goes out when only pictures or files do. */
export function contextOnlyText({ images = [], files = [] } = {}) {
  if (files.length) return files.length === 1 && !images.length ? `Please look at the attached ${files[0].folder ? 'folder' : 'file'}.` : 'Please look at what I attached.';
  return images.length === 1 ? 'Please look at the attached picture.' : 'Please look at the attached pictures.';
}

/** Pictures under a sent message. */
export function renderMessageImages(images) {
  const box = element('div', 'msg-images');
  for (const picture of normalizeMessageImages(images)) {
    box.append(pictureButton({
      id: picture.id, name: picture.name || 'Attached picture', className: 'msg-image-open', imageClass: 'msg-image', lazy: true,
      onOpen: (from) => openConversation(state.app, picture.id, { from }),
    }));
  }
  return box;
}

/** True while a picture or file of the task on screen is still being added (Send waits for it). */
export function composerBusy(taskId = state.app?.currentTaskId) {
  return (state.busy.get(taskId) || 0) > 0 || filesReading(taskId);
}

/** A file in the message box that cannot go is never left out in silence: says why, and what to do. True when there is one. */
export function refuseFiles(app, taskId = app?.currentTaskId) {
  const problem = filesProblem(taskId);
  if (problem) app.showToast(problem);
  return Boolean(problem);
}

/** Send was pressed while something is still being added: the message goes once it is there. */
export function sendWhenReady(app) {
  state.sendFor = app.currentTaskId;
  app.showToast('Sending as soon as it is read…');
}
function sendIfReady(taskId) {
  if (!state.sendFor || taskId !== state.sendFor || composerBusy(taskId)) return;
  state.sendFor = '';
  // Another task is open now, or a file could not be read: the user decides.
  if (state.app?.currentTaskId === taskId && !filesFailed(taskId)) void state.app.handleSend();
}

// ---- @-mentions -------------------------------------------------------------------------

// The menu is a manual popover (bindComposerContext), like the "/" menu (src/slash-ui.js): it
// prints in the top layer, over the empty task's starter chips and everything else, and never
// takes the focus from the message box. It opens below the box when it fits there (or there is
// more room below), otherwise above it, and scrolls instead of leaving the window.
const MENU_CAP = 240;
const MENU_MIN = 96;
const MENU_MARGIN = 8;
const MENU_GAP = 4;
const MENU_INSET = 12;

function isPopover(menu) {
  return typeof menu?.showPopover === 'function' && Boolean(menu.hasAttribute?.('popover'));
}

function popoverOpen(menu) {
  try {
    return Boolean(menu?.matches?.(':popover-open'));
  } catch {
    return false;
  }
}

/** Places the open @ menu by the message box, inside the window. */
export function placeMentionMenu(menu, input) {
  if (!isPopover(menu) || typeof input?.getBoundingClientRect !== 'function') return;
  const rect = input.getBoundingClientRect();
  // As wide as the composer card, inset like the old in-card menu.
  const card = $('#chat-card');
  const frame = typeof card?.getBoundingClientRect === 'function' ? card.getBoundingClientRect() : rect;
  const height = window.innerHeight;
  const spaceBelow = height - rect.bottom - MENU_GAP - MENU_MARGIN;
  const spaceAbove = rect.top - MENU_GAP - MENU_MARGIN;
  for (const property of ['max-height', 'top', 'bottom']) menu.style.removeProperty(property);
  const natural = Math.min(menu.scrollHeight || 0, MENU_CAP);
  const below = natural <= spaceBelow || spaceBelow >= spaceAbove;
  const room = Math.max(MENU_MIN, Math.min(MENU_CAP, below ? spaceBelow : spaceAbove));
  menu.dataset.side = below ? 'below' : 'above';
  menu.style.setProperty('max-height', `${Math.round(room)}px`);
  if (below) menu.style.setProperty('top', `${Math.round(rect.bottom + MENU_GAP)}px`);
  else menu.style.setProperty('bottom', `${Math.round(height - rect.top + MENU_GAP)}px`);
  const width = Math.max(160, frame.width - MENU_INSET * 2);
  const left = Math.max(MENU_MARGIN, Math.min(frame.left + MENU_INSET, window.innerWidth - width - MENU_MARGIN));
  menu.style.setProperty('left', `${Math.round(left)}px`);
  menu.style.setProperty('width', `${Math.round(Math.min(width, window.innerWidth - MENU_MARGIN * 2))}px`);
}

function closeMenu() {
  state.menu = null;
  state.results = [];
  const menu = $('#mention-menu');
  if (menu) {
    menu.hidden = true;
    if (isPopover(menu) && popoverOpen(menu)) menu.hidePopover();
  }
  $('#chat-input')?.removeAttribute('aria-activedescendant');
}

function renderMenu() {
  const menu = $('#mention-menu');
  const input = $('#chat-input');
  if (!menu || !input) return;
  if (!state.menu) { closeMenu(); return; }
  // `hidden` goes first: the app's [hidden] rule would keep even an open popover out of sight.
  menu.hidden = false;
  if (isPopover(menu) && !popoverOpen(menu)) menu.showPopover();
  if (!state.results.length) {
    const jobs = /^job:/i.test(state.menu.query);
    menu.replaceChildren(element('div', 'mention-empty', state.menu.loading ? 'Looking for files…'
      : jobs ? 'No background command in this folder'
        // (Never "there is none" of a folder that was too big to look through.)
        : state.complete === false ? 'Not found so far. This folder is too big to look through all of it.' : 'No file or background command by that name in this folder'));
    input.removeAttribute('aria-activedescendant');
    placeMentionMenu(menu, input);
    return;
  }
  menu.replaceChildren(...state.results.map((path, index) => {
    const job = path.startsWith('job:');
    const option = element('div', `mention-option${job ? ' is-job' : ''}${index === state.active ? ' is-active' : ''}`);
    option.id = `mention-option-${index}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(index === state.active));
    option.dataset.path = path;
    const label = mentionLabel(path);
    // A running background command: "job:j1 · npm run dev", with the jobs bar's dot.
    if (job && state.running.has(path)) {
      const dot = element('span', 'mention-job-dot');
      dot.setAttribute('aria-hidden', 'true');
      option.append(dot);
    }
    option.append(element('span', 'mention-name', label.name), element('span', 'mention-dir', job && label.dir ? ` · ${label.dir}` : label.dir));
    if (job) option.title = `Background command ${label.name}${label.dir ? `: ${label.dir}` : ''}. Its recent output goes with the message.`;
    return option;
  }));
  input.setAttribute('aria-activedescendant', `mention-option-${state.active}`);
  // Placed before the active row scrolls into view: the height it gets decides the scrolling.
  placeMentionMenu(menu, input);
  menu.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' });
}

// How a suggestion shows in the menu: a file or folder by its name and where it is, a background
// command by its id and command line.
function mentionLabel(path) {
  if (path.startsWith('job:')) return { name: path, dir: state.details.get(path) || '' };
  const folder = path.endsWith('/');
  const trimmed = folder ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf('/');
  return { name: `${trimmed.slice(slash + 1)}${folder ? '/' : ''}`, dir: slash > 0 ? trimmed.slice(0, slash) : '' };
}

/**
 * Folders to offer besides the files found for `query` ("@src" → src/): the folders of those files
 * whose name has the query in it or whose path starts with it, or with nothing typed the top-level
 * ones; at most MAX_FOLDER_SUGGESTIONS, in the order of the files.
 */
export function folderSuggestions(files, query) {
  const wanted = String(query ?? '').toLowerCase().replace(/\/+$/, '');
  const folders = [];
  for (const file of Array.isArray(files) ? files : []) {
    const parts = String(file).split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = `${parts.slice(0, depth).join('/')}/`;
      if (folders.includes(folder)) continue;
      const fits = wanted ? parts[depth - 1].toLowerCase().includes(wanted) || folder.toLowerCase().startsWith(wanted) : depth === 1;
      if (fits) folders.push(folder);
      if (folders.length >= MAX_FOLDER_SUGGESTIONS) return folders;
    }
  }
  return folders;
}

/**
 * Background commands of the folder at `root` to offer for `query`, as
 * [{ path: 'job:j1', detail: 'npm run dev', running }]. After "job:" every command of the folder
 * whose id starts with the rest, or whose command line has it (up to 20). Otherwise the running
 * ones (at most MAX_JOB_SUGGESTIONS), so "@" shows them beside the files: all of them with
 * nothing typed, else those whose "job:<id>" starts with the query ("@j", "@job"), whose id does,
 * or whose command line has it ("@dev"; two letters at least).
 */
export function jobSuggestions(jobs, query, root) {
  const list = (Array.isArray(jobs) ? jobs : []).filter((job) => job && typeof job.id === 'string' && job.id && job.root === root);
  const text = String(query ?? '').toLowerCase();
  const entry = (job) => ({ path: `job:${job.id}`, detail: String(job.command || ''), running: job.status === 'running' });
  if (text.startsWith('job:')) {
    const wanted = text.slice(4);
    return list.filter((job) => !wanted || job.id.toLowerCase().startsWith(wanted) || String(job.command || '').toLowerCase().includes(wanted))
      .slice(0, 20).map(entry);
  }
  return list.filter((job) => job.status === 'running' && (!text || `job:${job.id}`.toLowerCase().startsWith(text)
    || job.id.toLowerCase().startsWith(text) || (text.length >= 2 && String(job.command || '').toLowerCase().includes(text))))
    .slice(0, MAX_JOB_SUGGESTIONS).map(entry);
}

// The background commands main runs ([] when it cannot say).
async function listJobs() {
  try {
    const listed = await window.scalemaxAPI?.jobs?.list?.();
    return listed?.ok && Array.isArray(listed.data) ? listed.data : [];
  } catch {
    return [];
  }
}

// What the menu offers for `query`: background commands of this folder only after "job:";
// otherwise its running commands that fit, then folders and files of it (`place`: src/chat-folder.mjs).
async function mentionSuggestions(query, place) {
  const details = new Map();
  const running = new Set();
  const jobsOnly = /^job:/i.test(query);
  let complete = true;
  const findFiles = async () => {
    if (jobsOnly) return [];
    try {
      const result = await window.scalemaxAPI?.workspace?.find?.(query, place);
      complete = result?.ok === true && result.data?.complete !== false;
      return result?.ok && Array.isArray(result.data?.files) ? result.data.files : [];
    } catch {
      complete = false;
      return [];
    }
  };
  const [jobs, files] = await Promise.all([listJobs(), findFiles()]);
  const commands = jobSuggestions(jobs, query, place.folder);
  for (const job of commands) {
    details.set(job.path, job.detail);
    if (job.running) running.add(job.path);
  }
  const found = [...commands.map((job) => job.path), ...(jobsOnly ? [] : [...folderSuggestions(files, query), ...files])];
  return { found, details, running, complete };
}

function updateMention() {
  const input = $('#chat-input');
  const app = state.app;
  if (!input || !app?.workspace?.root || input.selectionStart !== input.selectionEnd) { closeMenu(); return; }
  const before = input.value.slice(0, input.selectionStart);
  const match = MENTION_AT_CARET.exec(before);
  // A web address has nothing to choose from.
  if (!match || /^https?:/i.test(match[2])) { closeMenu(); return; }
  const query = match[2];
  state.menu = { start: before.length - query.length - 1, query, loading: true };
  const token = (state.token += 1);
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    let suggestions = { found: [], details: new Map(), running: new Set(), complete: false };
    try {
      suggestions = await mentionSuggestions(query, placeOf(app));
    } catch { /* shown as no results */ }
    if (token !== state.token || !state.menu) return;
    state.results = suggestions.found;
    state.details = suggestions.details;
    state.running = suggestions.running;
    state.complete = suggestions.complete;
    state.active = 0;
    state.menu.loading = false;
    renderMenu();
  }, 90);
  renderMenu();
}

function choose(path) {
  const input = $('#chat-input');
  if (!input || !state.menu || typeof path !== 'string') return;
  const { start } = state.menu;
  const end = input.selectionStart;
  const insert = `@${path} `;
  input.value = `${input.value.slice(0, start)}${insert}${input.value.slice(end)}`;
  const caret = start + insert.length;
  input.setSelectionRange(caret, caret);
  closeMenu();
  input.focus();
  state.app?.updateSendEnabled?.();
}

// Runs before the message box's own keys (capture on its parent), so Enter picks a file
// instead of sending while the menu is open.
function onKeydown(event) {
  if (event.target !== $('#chat-input') || !state.menu) return;
  const count = state.results.length;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeMenu();
  } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
    event.preventDefault();
    event.stopPropagation();
    state.active = (state.active + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
    renderMenu();
  } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.isComposing && count) {
    event.preventDefault();
    event.stopPropagation();
    choose(state.results[state.active]);
  }
}

const encoder = new TextEncoder();
const utf8Bytes = (text) => encoder.encode(text).length;
/** The longest start of `text` of at most `limit` UTF-8 bytes, never splitting a character. */
function utf8Head(text, limit) {
  const bytes = encoder.encode(text);
  if (bytes.length <= limit) return text;
  let end = limit;
  // Back up over continuation bytes (10xxxxxx) to the start of a character.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/**
 * What is named with @ in `text`, in order and once each (at most MAX_MENTIONS):
 * { kind: 'file' | 'folder' | 'url' | 'job', value }. A trailing . , ; : ! ? ) or ] after a web
 * address is the sentence's, not the address's.
 */
export function mentionTargets(text) {
  const targets = [];
  const seen = new Set();
  for (const match of String(text || '').matchAll(MENTION_IN_TEXT)) {
    const target = match[2] ? { kind: 'url', value: match[2].replace(/[.,;:!?)\]]+$/, '') }
      : match[3] ? { kind: 'job', value: match[3] }
        : { kind: match[4].endsWith('/') ? 'folder' : 'file', value: match[4] };
    const key = `${target.kind}:${target.value}`;
    if (!target.value || seen.has(key)) continue;
    seen.add(key);
    targets.push(target);
    if (targets.length >= MAX_MENTIONS) break;
  }
  return targets;
}

const MENTION_HEADINGS = {
  folder: (label) => `Folder ${label} (named by the user with @; what is in it, two levels deep, secret files left out):`,
  url: (label) => `Web page ${label} (named by the user with @; read by ScaleMax just now, as text):`,
  job: (label) => `Background command ${label} (named by the user with @; its most recent output):`,
};
// A folder, a web page or a background command named with @, as main resolves it; a block for the
// model and its size, or null (the user is told why it did not go along).
async function otherMention(app, target, folder, room) {
  const api = window.scalemaxAPI?.mentions;
  if (!api?.resolve) return null;
  let result;
  try {
    result = await api.resolve({ folder, kind: target.kind, value: target.value });
  } catch {
    result = null;
  }
  if (!result?.ok || typeof result.data?.text !== 'string') {
    const name = target.kind === 'job' ? `job:${target.value}` : target.value;
    app.showToast?.(`@${name} did not go along: ${result?.error?.message || 'it could not be read'}`);
    return null;
  }
  let content = result.data.text;
  let note = '';
  const limit = Math.min(MAX_MENTION_BYTES, room);
  if (utf8Bytes(content) > limit) {
    content = utf8Head(content, limit);
    note = '\n[… the rest was left out]';
  }
  const fence = content.includes('```') ? '~~~~' : '```';
  const label = typeof result.data.label === 'string' && result.data.label ? result.data.label : target.value;
  return { text: `${MENTION_HEADINGS[target.kind](label)}\n${fence}\n${content}\n${fence}${note}`, bytes: utf8Bytes(content) };
}

/**
 * What is named with @ in `text`, as blocks for the model: a file as "File src/app.js:" and its
 * text, a folder as its listing, a web page as its text, a background command as its output.
 * Paths that are not files of the folder are left alone (an e-mail address, a handle).
 */
export async function mentionBlocks(app, text, folder, chat = '') {
  const api = window.scalemaxAPI?.workspace;
  if (!api?.read || !folder) return '';
  // (The chat the message is sent in may not be the one on screen any more.)
  const place = { folder, chat: chat || app.currentTaskId || '' };
  const blocks = [];
  let room = MAX_MENTIONS_BYTES;
  for (const target of mentionTargets(text)) {
    if (room <= 0) break;
    if (target.kind !== 'file') {
      const block = await otherMention(app, target, folder, room);
      if (block) {
        blocks.push(block.text);
        room -= block.bytes;
      }
      continue;
    }
    const path = target.value;
    let result;
    try {
      result = await api.read(path, place);
    } catch {
      continue;
    }
    if (!result?.ok || typeof result.data?.content !== 'string') continue;
    let content = result.data.content;
    let note = '';
    const limit = Math.min(MAX_MENTION_BYTES, room);
    if (utf8Bytes(content) > limit) {
      content = utf8Head(content, limit);
      note = '\n[… the rest of this file was left out; read it with workspace_read if you need it]';
    }
    room -= utf8Bytes(content);
    const fence = content.includes('```') ? '~~~~' : '```';
    blocks.push(`File ${result.data.path || path} (named by the user with @):\n${fence}\n${content}\n${fence}${note}`);
  }
  return blocks.join('\n\n');
}

export function bindComposerContext(app) {
  state.app = app;
  const input = $('#chat-input');
  if (!input) return;
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', 'mention-menu');
  // Typing on takes a message that was waiting for its files back: it is sent when asked again.
  input.addEventListener('input', () => { state.sendFor = ''; });
  loadDrafts(app);
  // Switched to making an image or a video with a picture waiting: it is the one to start from.
  window.addEventListener?.('scalemax:composer-mode', () => {
    const draft = draftOf(app.currentTaskId);
    if (!mediaMode(app) || !draft.images.length || !startFromPicture(app, draft.images[0])) return;
    draft.images = draft.images.slice(1);
    noteDraft(app.currentTaskId);
    renderPending();
  });
  // Pictures and files: pasted, dropped anywhere on the window, or picked (src/attachments-ui.js).
  bindAttachments(app, {
    addPictures,
    busy,
    acceptPicture: (taskId, item) => {
      const taken = accept(taskId, item);
      if (taken) renderPending();
      return taken;
    },
    changed: (taskId) => {
      if (taskId === app.currentTaskId) app.updateSendEnabled?.();
      sendIfReady(taskId);
    },
    openFile: () => {
      const open = app.workspace?.openPath;
      const content = open && app.workspace.root ? activeTabContent() : null;
      return typeof content === 'string' && content.trim() ? { name: open.split('/').pop(), content } : null;
    },
  });
  $('#image-btn')?.addEventListener('click', () => void pickImage());
  // @-mentions.
  input.addEventListener('input', updateMention);
  input.addEventListener('click', updateMention);
  input.addEventListener('blur', () => window.setTimeout(closeMenu, 150));
  input.parentElement?.addEventListener('keydown', onKeydown, true);
  onCloseMenus(() => { if (state.menu) closeMenu(); });
  const menu = $('#mention-menu');
  // In the top layer, so the starter chips and headings of an empty task never print over it.
  // Manual: it neither takes the focus nor closes on its own; the message box drives it.
  if (menu && typeof menu.showPopover === 'function' && !menu.hasAttribute?.('popover')) menu.setAttribute('popover', 'manual');
  window.addEventListener?.('resize', () => { if (state.menu && menu && !menu.hidden) placeMentionMenu(menu, input); });
  // A click on the menu must not take the focus (and close it) before it picks the file.
  menu?.addEventListener('mousedown', (event) => event.preventDefault());
  menu?.addEventListener('click', (event) => {
    const option = event.target.closest('[data-path]');
    if (option) choose(option.dataset.path);
  });
  void holdDraftFiles(app);
  bindDictation(app);
  // Push-to-talk, the speaker and hands-free voice mode, on top of dictation (src/voice-ui.js).
  bindVoice(app);
  bindComposerHelp(app);
  bindPersonalize(app);
  renderPending();
}
