/**
 * What waits in the message box, kept for each task: the words, the pictures and the files, and the
 * earlier messages being rewritten (src/message-edit.js). Going to another task and back, or closing
 * the app, loses nothing. Kept in this computer's
 * localStorage (the conversation itself is in the app's state file); without it a draft lasts as
 * long as the window.
 */
import { normalizeMessageFiles, normalizeMessageImages } from './domain.mjs';
import { keepStorage } from './keep-storage.js';

const KEY = 'scalemax-drafts';
const MAX_DRAFTS = 40;
const MAX_TEXT = 200_000;
const MAX_EDITS = 20;
const SAVE_MS = 400;

const drafts = new Map();
let timer = 0;
const box = () => document.querySelector('#chat-input');

/** The draft of a task: { text, images, files, edits? }. The caller may change it in place (then noteDraft). */
export function draftOf(taskId) {
  const id = typeof taskId === 'string' ? taskId : '';
  let draft = drafts.get(id);
  if (!draft) {
    draft = { text: '', images: [], files: [], at: 0 };
    drafts.set(id, draft);
  }
  return draft;
}

// (A file that is gone from this computer, `lost`, stays in the message, so that it can say so.)
const readyFiles = (draft) => normalizeMessageFiles(draft.files.filter((entry) => entry.status === 'ready' || entry.lost).map((entry) => entry.file));
const isEmpty = (draft) => !draft.text.trim() && !draft.images.length && !draft.files.length && !draft.edits?.length;

/** The task whose message box holds this file entry ('' for none). */
export function ownerOf(entry) {
  for (const [id, draft] of drafts) if (draft.files.includes(entry)) return id;
  return '';
}

// Rewritten messages: { at: which message, was: how it began, text }.
function readEdits(list) {
  return (Array.isArray(list) ? list : []).filter((item) => Number.isSafeInteger(item?.at) && item.at >= 0 && typeof item.was === 'string' && typeof item.text === 'string')
    .slice(0, MAX_EDITS).map(({ at, was, text }) => ({ at, was, text: text.slice(0, MAX_TEXT) }));
}

/** Whether something waits in a task: words, pictures or files in its message box, or a rewritten message. */
export const hasDraft = (taskId) => drafts.has(taskId) && !isEmpty(drafts.get(taskId));

/** The files that wait in the message boxes of all chats. */
export const draftedFiles = () => [...drafts.values()].flatMap((draft) => draft.files.map((entry) => entry.file).filter(Boolean));

/** A name for a chat that has nothing but a draft: the first line of its words. */
export function draftTitle(taskId) {
  const line = draftOf(taskId).text.split('\n').map((part) => part.trim()).find(Boolean) || '';
  return line ? (line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line) : 'New chat';
}

/** The drafts worth keeping, newest first, as the JSON that is stored. */
export function draftsJson(map) {
  const kept = [...map].filter(([id, draft]) => id && !isEmpty(draft)).sort((one, two) => two[1].at - one[1].at).slice(0, MAX_DRAFTS);
  return JSON.stringify(kept.map(([id, draft]) => ({
    id, at: draft.at, text: draft.text.slice(0, MAX_TEXT), images: normalizeMessageImages(draft.images), files: readyFiles(draft),
    ...(draft.edits?.length ? { edits: readEdits(draft.edits) } : {}),
  })));
}

/** Stored drafts read back as a Map, only those of tasks that still exist (`known`: their ids). */
export function readDrafts(json, known) {
  const result = new Map();
  let list;
  try { list = JSON.parse(json); } catch { return result; }
  for (const item of Array.isArray(list) ? list.slice(0, MAX_DRAFTS) : []) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !known.has(item.id)) continue;
    result.set(item.id, {
      text: typeof item.text === 'string' ? item.text.slice(0, MAX_TEXT) : '',
      images: normalizeMessageImages(item.images),
      files: normalizeMessageFiles(item.files).map((file) => ({ key: file.id, status: 'ready', name: file.name, bytes: file.bytes, file })),
      ...(item.edits ? { edits: readEdits(item.edits) } : {}),
      at: Number.isFinite(item.at) ? item.at : 0,
    });
  }
  return result;
}

function save(soon) {
  clearTimeout(timer);
  timer = 0;
  try { window.localStorage?.setItem(KEY, draftsJson(drafts)); } catch { /* full or off: kept for this session */ }
  keepStorage(soon);
}

/** A task's draft changed: it is stored in a moment. */
export function noteDraft(taskId) {
  draftOf(taskId).at = Date.now();
  if (!timer) {
    timer = setTimeout(() => save(), SAVE_MS);
    timer.unref?.();
  }
}

/** The words in the message box belong to the task on screen. */
export function keepDraft(app) {
  const input = box();
  if (!input || typeof app?.currentTaskId !== 'string') return;
  const draft = draftOf(app.currentTaskId);
  if (draft.text === input.value) return;
  draft.text = input.value;
  noteDraft(app.currentTaskId);
}

/** The words that wait in the message box of a task, on screen or not. */
export function boxText(app, taskId = app?.currentTaskId) {
  const input = box();
  return input && taskId === app.currentTaskId ? input.value : draftOf(taskId).text;
}

/** Puts words in the message box of a task; another one that is on screen is left alone. */
export function fillBox(app, taskId, text) {
  draftOf(taskId).text = text;
  noteDraft(taskId);
  const input = box();
  if (input && taskId === app.currentTaskId) input.value = text;
}

/** Puts the words of the task on screen in the message box. */
export function showDraft(app) {
  const input = box();
  if (input) input.value = draftOf(app.currentTaskId).text;
}

/** `text` was sent from a task: it is no longer its draft, whichever task is on screen now. */
export function sentDraft(app, taskId, text) {
  const draft = draftOf(taskId);
  const input = box();
  if (draft.text.trim() === text) draft.text = '';
  if (input && app.currentTaskId === taskId && input.value.trim() === text) input.value = '';
  // At once, as the message itself: after a crash it must not stand in the box as well.
  draft.at = Date.now();
  save({ now: true });
}

/** Reads the stored drafts at start, and shows the one of the task on screen. */
export function loadDrafts(app) {
  const known = new Set((app.tasks || []).map((task) => task.id));
  let json = '';
  try { json = window.localStorage?.getItem(KEY) || ''; } catch { /* kept for this session only */ }
  for (const [id, draft] of readDrafts(json, known)) if (!drafts.has(id) || isEmpty(drafts.get(id))) drafts.set(id, draft);
  const input = box();
  if (input && !input.value) showDraft(app);
  window.addEventListener?.('pagehide', () => { keepDraft(app); save(); });
}
