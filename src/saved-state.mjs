/**
 * The second place the window saves to, for when main refuses a save (the state file is full,
 * lib/state.cjs, or the disk is), and which of the two is right at the next start.
 *
 * It is one JSON object in localStorage with the same keys as main's store, and `refusedAt`: for
 * each key main refused last, when that was. A save main takes removes its key again, so a key
 * with a time in `refusedAt` is always newer than main's file. Files from before beta 13 have no
 * times; for those the chats themselves say which is newer.
 *
 * localStorage holds less than main's file, and a full file is the usual reason for a refusal. So
 * of the chats only those are kept here that differ from main's file, with `taskIds`, the ids of
 * all of them in order (a chat that is not in it was deleted).
 *
 * Pure but for the storage passed in; tested in test/saved-state.test.mjs.
 */
import { isRecord } from './domain.mjs';

export const FALLBACK_KEY = 'scalemax-fallback';

const isTask = (task) => isRecord(task) && typeof task.id === 'string';

/** What is kept there: the values by key, and `refusedAt`. An empty object when there is nothing usable. */
export function readFallback(storage) {
  try {
    const state = JSON.parse(storage.getItem(FALLBACK_KEY) || '{}');
    return isRecord(state) ? state : {};
  } catch {
    return {};
  }
}

const refusedAtOf = (state, key) => {
  const at = isRecord(state.refusedAt) ? state.refusedAt[key] : undefined;
  return Number.isFinite(at) ? at : 0;
};

/**
 * Keeps `value` there. `refused`: main was asked and said no (without main, in a plain browser,
 * this is simply where things are saved); `saved`: for the chats, those in main's file, which are
 * still there at the next start. False when there is no room here either; what was kept before
 * then stays, and still counts as newer than main's file.
 */
export function keepFallback(storage, key, value, { refused = false, saved = null, now = Date.now() } = {}) {
  try {
    const { taskIds, ...state } = readFallback(storage);
    if (key !== 'tasks' && taskIds) state.taskIds = taskIds;
    state[key] = value;
    if (refused) {
      state.refusedAt = { ...(isRecord(state.refusedAt) ? state.refusedAt : {}), [key]: now };
      if (key === 'tasks' && Array.isArray(value)) {
        const there = new Map((Array.isArray(saved) ? saved : []).filter(isTask).map((task) => [task.id, JSON.stringify(task)]));
        state.taskIds = value.filter(isTask).map((task) => task.id);
        state.tasks = value.filter((task) => isTask(task) && there.get(task.id) !== JSON.stringify(task));
      }
    }
    storage.setItem(FALLBACK_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/** Main has saved `key`: what is kept here is old now. */
export function dropFallback(storage, key) {
  try {
    const state = readFallback(storage);
    if (!Object.hasOwn(state, key)) return;
    const { [key]: gone, taskIds, refusedAt, ...rest } = state;
    const { [key]: time, ...times } = isRecord(refusedAt) ? refusedAt : {};
    if (key !== 'tasks' && taskIds) rest.taskIds = taskIds;
    if (Object.keys(times).length) rest.refusedAt = times;
    storage.setItem(FALLBACK_KEY, JSON.stringify(rest));
  } catch { /* main's copy is the good one; this one is looked at again at the next save */ }
}

const changedAt = (task) => (Number.isFinite(task.updatedAt) ? task.updatedAt : 0);
const messagesOf = (task) => (Array.isArray(task.messages) ? task.messages.filter(isRecord) : []);

// All chats of the window again: those kept here, and the rest as they are in main's file.
function wholeList(saved, kept, ids) {
  const byId = new Map([...saved, ...kept].filter(isTask).map((task) => [task.id, task]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

// The window's chats, with what main alone wrote to its file after they were kept here: the runs
// of schedules and the replies it finished while no window was open (lib/automations.cjs).
function withRunsOf(saved, kept, at) {
  const later = (task) => new Set(messagesOf(task).filter((message) => typeof message.run === 'string' && message.time > at).map((message) => message.run));
  const byId = new Map(saved.filter(isTask).map((task) => [task.id, task]));
  const tasks = kept.filter(isTask).map((task) => {
    const other = byId.get(task.id);
    if (!other || other === task) return task;
    const runs = later(other);
    const own = messagesOf(task);
    const missing = messagesOf(other).filter((message) => runs.has(message.run)
      && !own.some((item) => item.run === message.run && item.role === message.role));
    return missing.length ? { ...task, messages: [...own, ...missing], updatedAt: Math.max(changedAt(task), changedAt(other)) } : task;
  });
  const ids = new Set(tasks.map((task) => task.id));
  // A schedule's first run made its chat meanwhile. Any other chat that is only in main's file was
  // deleted in the window.
  const made = saved.filter((task) => isTask(task) && !ids.has(task.id) && typeof task.automationId === 'string' && later(task).size);
  return [...made, ...tasks];
}

// Both without a time: chats kept here that were worked in after anything in main's file, and of a
// chat in both the newer copy. Nothing is taken away.
function newerOfBoth(saved, kept) {
  const newest = Math.max(0, ...saved.filter(isTask).map(changedAt));
  if (!kept.some((task) => isTask(task) && changedAt(task) > newest)) return saved;
  const tasks = new Map(saved.filter(isTask).map((task) => [task.id, task]));
  for (const task of kept.filter(isTask)) {
    const other = tasks.get(task.id);
    if (other ? changedAt(task) > changedAt(other) : changedAt(task) > newest) tasks.set(task.id, task);
  }
  return [...tasks.values()].sort((left, right) => changedAt(right) - changedAt(left));
}

/**
 * The value of `key` to start with: `saved` is main's (undefined or null for none), `state` what
 * readFallback gave. `fallback`: something kept here was newer, so it should be saved again.
 * @returns {{ value: unknown, fallback: boolean }}
 */
export function newestState(key, saved, state) {
  const kept = isRecord(state) && Object.hasOwn(state, key) ? state[key] : null;
  if (kept === null || kept === undefined) return { value: saved ?? undefined, fallback: false };
  if (saved === null || saved === undefined) return { value: kept, fallback: true };
  const at = refusedAtOf(state, key);
  if (key === 'tasks' && Array.isArray(saved) && Array.isArray(kept)) {
    if (at) return { value: withRunsOf(saved, Array.isArray(state.taskIds) ? wholeList(saved, kept, state.taskIds) : kept, at), fallback: true };
    const value = newerOfBoth(saved, kept);
    return { value, fallback: value !== saved };
  }
  return at ? { value: kept, fallback: true } : { value: saved, fallback: false };
}
