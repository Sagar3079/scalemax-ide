/**
 * The versions of a conversation: when a message is edited or an answer asked for again, what was
 * there stays with the task and can be shown again (the "1 of 2" arrows). Pure functions, tested in
 * test/versions.test.mjs.
 *
 * A task holds the conversation on show in `messages` as ever. `versions` is a list of places where
 * it can be shown another way:
 *   { at, current, tails }   `at`: the message it starts at; `tails`: one entry per version, what
 *                            follows there ({ messages, versions?, compaction? }), or null for the
 *                            one on show (`current`), whose messages are in the task itself.
 * A tail holds the places further down its own conversation, so the groups of a task are always for
 * messages that are on show.
 */
import { isRecord, normalizeCompaction } from './domain.mjs';

// Saved with everything else, and that has an end (lib/state.cjs): so many versions of one place,
// and so many letters of them in a task.
export const MAX_VERSIONS = 9;
export const MAX_TAIL_CHARS = 400_000;
const MAX_DEPTH = 6;

const copy = (value) => JSON.parse(JSON.stringify(value));
const groupsOf = (task) => (Array.isArray(task?.versions) ? task.versions : []);

function setGroups(task, groups) {
  if (groups.length) task.versions = [...groups].sort((left, right) => left.at - right.at);
  else delete task.versions;
}
// The summary of older turns, while it still has turns after it.
function setCompaction(task, compaction) {
  const kept = normalizeCompaction(compaction);
  if (kept && kept.through < task.messages.length) task.compaction = kept;
  else delete task.compaction;
}

/** How long the versions of a task are when saved. */
const sizeOf = (value) => JSON.stringify(value)?.length || 0;

// How many versions lie within versions.
const depthOf = (groups) => groups.reduce((most, group) => Math.max(most, 1 + Math.max(0, ...group.tails.filter(Boolean).map((tail) => depthOf(groupsOf(tail))))), 0);

/** Whether what follows `at` is short enough to be kept as a version. */
export function canKeepVersion(task, at) {
  if (depthOf(groupsOf(task).filter((group) => group.at > at)) >= MAX_DEPTH) return false;
  return sizeOf((task?.messages || []).slice(at)) + groupsOf(task).filter((group) => group.at > at).reduce((sum, group) => sum + sizeOf(group), 0) <= MAX_TAIL_CHARS;
}

// What follows `at` now, as a tail.
function tailOf(task, at) {
  const nested = groupsOf(task).filter((group) => group.at > at);
  const compaction = normalizeCompaction(task.compaction);
  return copy({
    messages: task.messages.slice(at),
    ...(nested.length ? { versions: nested } : {}),
    ...(compaction && compaction.through >= at ? { compaction } : {}),
  });
}

/**
 * Cuts `task` at message `at` so that it can go on another way; what followed becomes a version.
 * Returns the messages of versions that had to go to make room (their recorded changes too).
 */
export function startVersion(task, at) {
  if (!Number.isSafeInteger(at) || at < 0 || at >= task.messages.length) return null;
  const tail = tailOf(task, at);
  const groups = groupsOf(task).filter((group) => group.at < at);
  const place = groupsOf(task).find((group) => group.at === at);
  const tails = place ? place.tails.map((entry, index) => (index === place.current ? tail : entry)) : [tail];
  const dropped = [];
  while (tails.length >= MAX_VERSIONS || (tails.length > 1 && sizeOf(tails) > MAX_TAIL_CHARS * 2)) dropped.push(...tailMessages(tails.shift()));
  tails.push(null);
  groups.push({ at, current: tails.length - 1, tails });
  const compaction = task.compaction;
  task.messages = task.messages.slice(0, at);
  setGroups(task, groups);
  setCompaction(task, compaction);
  return dropped;
}

/** Which version of message `index` is on show: { at, current, count }, or null when there is one only. */
export function versionsAt(task, index) {
  const group = groupsOf(task).find((item) => item.at === index);
  return group ? { at: index, current: group.current, count: group.tails.length } : null;
}

/** Shows version `index` of the place `at`. Returns false when there is no such version. */
export function showVersion(task, at, index) {
  const group = groupsOf(task).find((item) => item.at === at);
  const tail = group?.tails[index];
  if (!group || !tail || index === group.current) return false;
  // A place that was left empty (an answer that never came) is no version.
  const empty = at >= task.messages.length;
  const tails = group.tails.map((entry, position) => (position === group.current ? (empty ? null : tailOf(task, at)) : entry));
  tails[index] = null;
  let current = index;
  if (empty) {
    tails.splice(group.current, 1);
    if (group.current < index) current -= 1;
  }
  const groups = groupsOf(task).filter((item) => item.at < at);
  if (tails.length > 1) groups.push({ at, current, tails });
  // A summary of the version on show says nothing about the other one, unless it ends before they part.
  const own = normalizeCompaction(task.compaction);
  const compaction = tail.compaction || (own && own.through <= at ? own : null);
  task.messages = [...task.messages.slice(0, at), ...copy(tail.messages)];
  setGroups(task, [...groups, ...copy(tail.versions || [])]);
  setCompaction(task, compaction);
  return true;
}

/** Takes back startVersion when nothing came of it: the version before is on show again. */
export function undoVersion(task, at) {
  const group = groupsOf(task).find((item) => item.at === at);
  if (!group || task.messages.length > at) return false;
  const last = group.current > 0 ? group.current - 1 : group.tails.findIndex(Boolean);
  return showVersion(task, at, last);
}

/** The versions left when the conversation is cut to `length` messages. */
export function versionsBefore(task, length) {
  return groupsOf(task).filter((group) => group.at < length);
}

function tailMessages(tail) {
  if (!isRecord(tail)) return [];
  return [...(Array.isArray(tail.messages) ? tail.messages : []), ...versionMessages(tail)];
}
/** Every message a task (or tail) keeps in versions that are not on show; from `at` on only. */
export function versionMessages(task, at = 0) {
  return groupsOf(task).filter((group) => isRecord(group) && group.at >= at).flatMap((group) => (Array.isArray(group.tails) ? group.tails : []).flatMap(tailMessages));
}

// ---- Loading -----------------------------------------------------------------------------------
// src/app.js reads every saved message field by field. Versions go through the same reading: each
// tail is handed to it as a task of its own, and put back afterwards.

const VERSION_TASK = ' version ';

// The groups of a saved task that make sense, with their tails taken out as tasks.
function unpackGroups(saved, length, id, extra, depth) {
  if (depth > MAX_DEPTH || !Array.isArray(saved)) return [];
  const seen = new Set();
  return saved.filter((group) => isRecord(group) && Number.isSafeInteger(group.at) && group.at >= 0 && group.at <= length
    && !seen.has(group.at) && seen.add(group.at) && Array.isArray(group.tails) && group.tails.length > 1 && group.tails.length <= MAX_VERSIONS
    && Number.isSafeInteger(group.current) && group.tails[group.current] === null
    && group.tails.every((tail, index) => index === group.current || (isRecord(tail) && Array.isArray(tail.messages) && tail.messages.length)))
    .map((group) => ({
      at: group.at,
      current: group.current,
      tails: group.tails.map((tail, index) => {
        if (index === group.current) return null;
        const name = `${id}${VERSION_TASK}${extra.length}`;
        const entry = { id: name, title: 'Version', messages: tail.messages };
        extra.push(entry);
        return {
          task: name,
          versions: unpackGroups(tail.versions, group.at + tail.messages.length, id, extra, depth + 1),
          ...(isRecord(tail.compaction) ? { compaction: tail.compaction } : {}),
        };
      }),
    }));
}

/** The saved tasks with their versions set out as tasks after them, and what puts them back. */
export function unpackVersions(tasks) {
  if (!Array.isArray(tasks)) return { tasks, pack: (loaded) => loaded };
  const extra = [];
  const groups = new Map();
  for (const task of tasks) {
    if (!isRecord(task) || typeof task.id !== 'string' || !Array.isArray(task.messages)) continue;
    const found = unpackGroups(task.versions, task.messages.length, task.id, extra, 0);
    if (found.length) groups.set(task.id, found);
  }
  if (!extra.length) return { tasks, pack: (loaded) => loaded };
  const pack = (loaded) => {
    const byId = new Map(loaded.map((task) => [task.id, task]));
    const rebuilt = (list) => list.map((group) => ({
      ...group,
      tails: group.tails.map((tail) => {
        if (!tail) return null;
        const versions = rebuilt(tail.versions);
        const compaction = normalizeCompaction(tail.compaction);
        return { messages: byId.get(tail.task)?.messages || [], ...(versions.length ? { versions } : {}), ...(compaction ? { compaction } : {}) };
      }),
    }));
    return loaded.filter((task) => !task.id.includes(VERSION_TASK)).map((task) => (groups.has(task.id) ? { ...task, versions: rebuilt(groups.get(task.id)) } : task));
  };
  return { tasks: [...tasks, ...extra], pack };
}
