'use strict';

// Going back to an older version and coming again (1.0.0-beta.13 lets the state file hold ten times
// as many values as the versions before it).
//
// - keepCopy: before this version writes for the first time, the file an older version left is
//   copied beside it once (scalemax-state.before-beta-13.json). It is removed after 30 days.
// - findLost: an older version that cannot open the file puts it aside as
//   `scalemax-state.json.corrupt-<time>` and starts with nothing. When this version can read such a
//   file and chats in it are missing here, the user is asked whether to bring them back (main.js).
//   Yes is kept in the state (`stateRescue`) and done at the next start (settleRescue), before
//   anything else has read the file. The file that was put aside always stays.

const fs = require('node:fs');
const path = require('node:path');

const COPY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LOOKED_AT = 5;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const chatsOf = (state) => (Array.isArray(state?.tasks) ? state.tasks : [])
  .filter((task) => isRecord(task) && typeof task.id === 'string' && Array.isArray(task.messages) && task.messages.length);

const copyPath = (file) => path.join(path.dirname(file), `${path.basename(file, '.json')}.before-beta-13.json`);

/**
 * Copies the state file once, when it was written by a version before beta 13 (its settings do not
 * know `compactTokens`) and holds chats. Removes a copy older than 30 days. Best effort.
 */
function keepCopy(file, state, { io = fs, now = Date.now() } = {}) {
  const copy = copyPath(file);
  try {
    const kept = io.statSync(copy, { throwIfNoEntry: false });
    if (kept) {
      if (now - kept.mtimeMs > COPY_DAYS * DAY_MS) io.unlinkSync(copy);
      return false;
    }
    if (!chatsOf(state).length || (isRecord(state.settings) && Object.hasOwn(state.settings, 'compactTokens'))) return false;
    io.writeFileSync(copy, io.readFileSync(file), { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/**
 * The newest file an older version put aside whose chats are missing here:
 * { name, state, chats, time }, or null. `done`: names already brought back or left on purpose.
 * `only`: this one name. `read(file)` opens and checks a state file, or throws.
 */
function findLost(file, state, { read, done = [], only = '', io = fs }) {
  const start = `${path.basename(file)}.corrupt-`;
  let names;
  try { names = io.readdirSync(path.dirname(file)); } catch { return null; }
  const known = new Set((Array.isArray(state?.tasks) ? state.tasks : []).filter(isRecord).map((task) => task.id));
  const found = names.filter((name) => name.startsWith(start) && /^\d{10,16}$/.test(name.slice(start.length)) && !done.includes(name) && (!only || name === only))
    .sort((a, b) => Number(b.slice(start.length)) - Number(a.slice(start.length))).slice(0, MAX_LOOKED_AT);
  for (const name of found) {
    let lost;
    try { lost = read(path.join(path.dirname(file), name)); } catch { continue; }
    const chats = chatsOf(lost).filter((task) => !known.has(task.id)).length;
    if (chats) return { name, state: lost, chats, time: Number(name.slice(start.length)) };
  }
  return null;
}

const empty = (value) => value === undefined || value === null || value === ''
  || (Array.isArray(value) ? !value.length : isRecord(value) && !Object.keys(value).length);

/**
 * Both together, in `draft` (the state as it is now). Nothing of now is lost: a chat that is in both
 * stays as it is here, and so does everything set up meanwhile. When there is no chat here yet, the
 * settings come back too.
 */
function bringBack(draft, lost) {
  const fresh = !chatsOf(draft).length;
  const known = new Set((Array.isArray(draft.tasks) ? draft.tasks : []).filter(isRecord).map((task) => task.id));
  const mine = fresh ? [] : draft.tasks;
  const theirs = (Array.isArray(lost.tasks) ? lost.tasks : []).filter((task) => isRecord(task) && (fresh || !known.has(task.id)));
  // The connected model and its profiles belong together: today's, once one is set up.
  if (empty(draft.provider) && !empty(lost.provider)) delete draft.providerProfiles;
  for (const [key, value] of Object.entries(lost)) {
    if (['tasks', 'user', 'stateRescue'].includes(key)) continue;
    if (key === 'providerProfiles' && !empty(draft.provider) && draft.provider !== lost.provider) continue;
    if (empty(draft[key]) || (fresh && ['settings', 'currentTaskId'].includes(key))) draft[key] = value;
  }
  draft.tasks = [...mine, ...theirs];
  return draft;
}

/** What was decided so far: { bring, done } (`bring`: the file to bring back at this start). */
function rescueOf(state) {
  const kept = isRecord(state?.stateRescue) ? state.stateRescue : {};
  return {
    bring: typeof kept.bring === 'string' ? kept.bring : '',
    done: (Array.isArray(kept.done) ? kept.done : []).filter((name) => typeof name === 'string').slice(-20),
  };
}

/** Brings back what the user said yes to before the restart. True when chats came back. */
function settleRescue(file, store, { read }) {
  const { bring, done } = rescueOf(store.readAll());
  if (!bring) return false;
  const lost = findLost(file, store.readAll(), { read, done: done.filter((name) => name !== bring), only: bring });
  store.update((draft) => {
    if (lost) bringBack(draft, lost.state);
    draft.stateRescue = { done: [...done, bring] };
  });
  return Boolean(lost);
}

/** What the user is asked (lib/window-questions.cjs). */
function lostQuestion({ chats, time }) {
  const date = new Date(time);
  const day = Number.isNaN(date.getTime()) ? '' : ` from before ${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return {
    kind: 'bring-back',
    title: 'Bring your chats back?',
    message: `${chats === 1 ? '1 chat' : `${chats} chats`}${day} ${chats === 1 ? 'was' : 'were'} found on this computer. An older version of ScaleMax could not open ${chats === 1 ? 'it' : 'them'} and put ${chats === 1 ? 'it' : 'them'} aside.`,
    note: 'The chats that are here now stay.',
    confirmLabel: 'Bring them back',
    otherLabel: 'Do not ask again',
    cancelLabel: 'Not now',
    defaultChoice: 'confirm',
  };
}

module.exports = { keepCopy, findLost, bringBack, rescueOf, settleRescue, lostQuestion, copyPath, COPY_DAYS };
