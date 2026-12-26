/**
 * Questions the main process asks in this window's own sheet instead of a system message box
 * (lib/window-questions.cjs): leaving with unsaved work, quitting while replies work in the
 * background, keeping replies working after the window closes, and saving a download of the
 * ScaleMax Browser.
 *
 * Main sends the question; this page shows it in the confirmation sheet (src/confirm-dialog.js),
 * says at once that it is showing, and sends the answer. If main takes the question back, the
 * sheet closes. A page with no sheet says nothing, and main asks the old way after a moment.
 *
 * The page may add what only it knows: describeQuestion('leave', …) in src/app.js names the files
 * with unsaved changes. It binds itself when the page loads. Nothing here draws anything itself.
 */
import { askChoice, dismissQuestion } from './confirm-dialog.js';

const describers = new Map();
const state = { bound: false, token: '' };
const CHOICES = new Set(['confirm', 'other', 'cancel']);
const MAX_DETAILS = 6;

function bridge() {
  return typeof window !== 'undefined' ? window.scalemaxAPI?.questions || null : null;
}

/**
 * Lets the page add to one kind of question ('leave', 'quit', 'keep-working', 'download') what
 * only it knows. `describe(question)` returns { message?, details?, note? } or nothing; with other
 * buttons ({ confirmLabel, otherLabel, danger }) also `decide(choice)`, the answer main is given.
 */
export function describeQuestion(kind, describe) {
  if (typeof kind !== 'string' || !kind) return;
  if (typeof describe === 'function') describers.set(kind, describe);
  else describers.delete(kind);
}

const line = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** A short list for the sheet: at most six items, then how many more there are. */
export function shortList(items, max = MAX_DETAILS) {
  const all = (Array.isArray(items) ? items : []).map((item) => line(item, 300)).filter(Boolean);
  if (all.length <= max) return all;
  return [...all.slice(0, max - 1), `and ${all.length - (max - 1)} more`];
}

/** What the sheet is given: main's question, with what the page added (text only, bounded). */
export function sheetQuestion(question, extra) {
  const base = question && typeof question === 'object' ? question : {};
  const added = extra && typeof extra === 'object' ? extra : {};
  const details = shortList(Array.isArray(added.details) && added.details.length ? added.details : base.details);
  return {
    title: line(base.title, 160) || 'Are you sure?',
    context: line(base.context, 200),
    message: line(added.message, 600) || line(base.message, 600),
    details,
    // The page may take main's note away ('') when it does not apply to what it found.
    note: typeof added.note === 'string' ? line(added.note, 300) : line(base.note, 300),
    confirmLabel: line(added.confirmLabel, 40) || line(base.confirmLabel, 40) || 'OK',
    otherLabel: line(added.otherLabel, 40) || line(base.otherLabel, 40),
    cancelLabel: line(base.cancelLabel, 40) || 'Cancel',
    danger: (typeof added.danger === 'boolean' ? added.danger : base.danger) === true,
  };
}

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/**
 * What this page knows about leaving, for the 'leave' question: the files with unsaved changes, how
 * many replies still run here (a compaction before a reply counts as one) and how many commands in
 * Terminal. Returns what to put in place of main's general words, or null when it has nothing to
 * name. With `save` (saves the files: true when all of them are) the question is Save, Don't save or
 * Cancel, and `decide` turns that into the answer main understands.
 */
export function describeLeave({ unsaved = [], replies = 0, compacting = 0, commands = 0, save = null } = {}) {
  const files = [...new Set((Array.isArray(unsaved) ? unsaved : []).map((item) => line(item, 300)).filter(Boolean))];
  const working = count(replies) + count(compacting);
  const running = count(commands);
  if (!files.length && !working && !running) return null;
  const going = [
    working ? (working === 1 ? 'a reply is still running' : `${working} replies are still running`) : '',
    running ? (running === 1 ? 'a command is still running in Terminal' : `${running} commands are still running in Terminal`) : '',
  ].filter(Boolean).join(', and ');
  // (Main's note says what becomes of the replies.)
  const rest = running ? [`The ${running === 1 ? 'command' : 'commands'} will be stopped.`] : [];
  const note = working ? {} : { note: '' };
  if (!files.length) return { message: [`${going[0].toUpperCase()}${going.slice(1)}.`, ...rest].join(' '), ...note };
  const fileWords = `${files.length === 1 ? '1 file has' : `${files.length} files have`} changes you have not saved`;
  if (typeof save !== 'function') {
    return { message: [going ? `${fileWords}, and ${going}. The unsaved changes will be lost.` : `${fileWords}. They will be lost.`, ...rest].join(' '), details: files, ...note };
  }
  return {
    message: [`${fileWords}${going ? `, and ${going}` : ''}.`, ...rest].join(' '),
    details: files,
    ...note,
    confirmLabel: 'Save',
    otherLabel: "Don't save",
    danger: false,
    decide: async (choice) => (choice === 'other' || (choice === 'confirm' && await save()) ? 'confirm' : 'cancel'),
  };
}

async function show(api, { token, question } = {}) {
  if (typeof token !== 'string' || !token || !question || typeof question !== 'object') return;
  let extra = null;
  try {
    extra = describers.get(question.kind)?.(question) || null;
  } catch {
    extra = null; // main's own words are enough
  }
  // The sheet is up before askChoice returns its promise; null: this page has none.
  const asked = askChoice(sheetQuestion(question, extra));
  state.token = token;
  const first = await Promise.race([asked, Promise.resolve('showing')]);
  if (first === null) {
    state.token = '';
    return; // no sheet: main asks the old way
  }
  void api.shown?.(token);
  let choice = await asked;
  if (state.token === token) state.token = '';
  if (typeof extra?.decide === 'function') {
    try { choice = await extra.decide(choice); } catch { choice = 'cancel'; }
  }
  void api.answer?.(token, CHOICES.has(choice) ? choice : 'cancel');
}

/** Starts answering main's questions. Safe to call twice. */
export function bindQuestions() {
  const api = bridge();
  if (state.bound || !api || typeof api.onQuestion !== 'function') return false;
  state.bound = true;
  api.onQuestion((payload) => { void show(api, payload); });
  // Main stopped waiting (it asks another way): the sheet for that question closes.
  api.onCancel?.((payload) => {
    if (payload?.token && payload.token === state.token) dismissQuestion();
  });
  return true;
}

bindQuestions();
