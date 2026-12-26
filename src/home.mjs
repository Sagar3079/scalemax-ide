/**
 * Home without its DOM (src/home-ui.js draws it): which chats it lists under which day, the
 * project folders beside them, and how a time is written there. Chats stand by the time they were
 * last used, whatever their order in the state file is.
 */
import { folderName, isRecord } from './domain.mjs';
import { isArchived, isPinned } from './task-list.mjs';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const usedAt = (task) => (Number.isFinite(task.updatedAt) ? task.updatedAt : 0);
const newestFirst = (left, right) => usedAt(right) - usedAt(left);
const shown = (task) => isRecord(task) && typeof task.id === 'string' && Array.isArray(task.messages) && task.messages.length > 0;
const never = () => false;
const pathOf = (task) => (typeof task.folder?.path === 'string' ? task.folder.path : '');

/** How many days ago `time` was, by the calendar: 0 today (and anything later), 1 yesterday. */
export function daysAgo(time, now = Date.now()) {
  const day = (value) => {
    const date = new Date(value);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  };
  return Math.max(0, Math.round((day(now) - day(time)) / 86_400_000));
}

const clock = (date) => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;

/** A chat's time under its day: "11:20" today and yesterday, then "19 Dec", with the year of an older one. */
export function listTime(time, now = Date.now()) {
  if (!Number.isFinite(time) || time <= 0) return '';
  const date = new Date(time);
  if (daysAgo(time, now) < 2) return clock(date);
  return fullDay(time, now);
}

/** "19 Dec", with the year of another one. */
export function fullDay(time, now = Date.now()) {
  const date = new Date(time);
  const day = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return date.getFullYear() === new Date(now).getFullYear() ? day : `${day} ${date.getFullYear()}`;
}

/** "08:12": how the app writes a time of day. */
export const hourText = (time) => clock(new Date(time));

/** The same where no day stands above it: "Now", "11:20", "Yesterday", "19 Dec". */
export function recentTime(time, now = Date.now()) {
  if (!Number.isFinite(time) || time <= 0) return '';
  if (now - time < 60_000) return 'Now';
  return daysAgo(time, now) === 1 ? 'Yesterday' : listTime(time, now);
}

/** The moment of one reply among others: "11:20" today, "yesterday, 18:42", "19 Dec, 18:42". */
export function replyTime(time, now = Date.now()) {
  if (!Number.isFinite(time) || time <= 0) return '';
  const days = daysAgo(time, now);
  if (days === 0) return clock(new Date(time));
  return `${days === 1 ? 'yesterday' : listTime(time, now)}, ${clock(new Date(time))}`;
}

// Finds `query` in any case. A pattern, not a lower-case copy of every message: with hundreds of
// long chats each key would copy megabytes.
function finder(query) {
  const needle = String(query ?? '').trim();
  if (!needle) return null;
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/\s+/g, '\\s+'), 'iu');
  return (text) => typeof text === 'string' && pattern.test(text);
}

const namedLike = (task, has) => has(task.title) || has(task.folder?.name);

/** Whether a chat has `query` in its name, its folder's name or its messages. */
export function chatMatches(task, query, has = finder(query)) {
  return !has || namedLike(task, has) || task.messages.some((message) => has(message?.text));
}

/** Whether only what was written in a chat has `query`: its row then shows where. */
export function foundInside(task, query) {
  const has = finder(query);
  return Boolean(has) && !namedLike(task, has);
}

/** `text` from shortly before the place `query` is in it, so a narrow row still shows that place. */
export function nearMatch(text, query, before = 18) {
  const at = text.toLowerCase().indexOf(String(query ?? '').trim().toLowerCase());
  if (at <= before) return text;
  // From the start of a word.
  const from = text.indexOf(' ', at - before) + 1;
  return `…${text.slice(from > 0 && from <= at ? from : at)}`;
}

/**
 * The groups of the list: [{ id, name, tasks }], pinned chats first (in the order they were pinned),
 * then by day, the archived ones last. Groups without a chat are left out; so is an empty chat (it is
 * a tab), but for one whose tab was closed on a message that was not sent (`drafted`).
 * @param {{ folder?: string, query?: string, now?: number, drafted?: (task: object) => boolean }} options only the chats of one folder, or that match
 */
export function homeSections(tasks, { folder = '', query = '', now = Date.now(), drafted = never } = {}) {
  const has = finder(query);
  const list = (Array.isArray(tasks) ? tasks : []).filter((task) => (shown(task) || drafted(task)) && (!folder || pathOf(task) === folder) && chatMatches(task, query, has));
  const live = list.filter((task) => !isArchived(task));
  const pinned = live.filter(isPinned).sort((left, right) => left.pinned - right.pinned);
  const rest = live.filter((task) => !isPinned(task)).sort(newestFirst);
  const on = (test) => rest.filter((task) => test(daysAgo(usedAt(task), now)));
  return [
    { id: 'pinned', name: 'Pinned', tasks: pinned },
    { id: 'today', name: 'Today', tasks: on((days) => days === 0) },
    { id: 'yesterday', name: 'Yesterday', tasks: on((days) => days === 1) },
    { id: 'older', name: 'Older', tasks: on((days) => days > 1) },
    { id: 'archived', name: 'Archived', tasks: list.filter(isArchived).sort((left, right) => right.archived - left.archived) },
  ].filter((group) => group.tasks.length);
}

/** The project folders with chats that are not put away: [{ path, name, count }], the last used first. */
export function projectsOf(tasks) {
  const byPath = new Map();
  for (const task of (Array.isArray(tasks) ? tasks : []).filter(shown).sort(newestFirst)) {
    const path = pathOf(task);
    if (!path || isArchived(task)) continue;
    const project = byPath.get(path) || { path, name: task.folder.name || folderName(path), count: 0 };
    project.count += 1;
    byPath.set(path, project);
  }
  return [...byPath.values()];
}

/** The last chats of a folder, for the empty chat. */
export function recentChats(tasks, folder, limit = 3) {
  if (!folder) return [];
  return (Array.isArray(tasks) ? tasks : []).filter((task) => shown(task) && !isArchived(task) && pathOf(task) === folder)
    .sort(newestFirst).slice(0, limit);
}
