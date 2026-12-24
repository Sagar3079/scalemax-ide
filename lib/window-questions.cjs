'use strict';

/**
 * Questions the main process asks in the app window's own sheet (src/confirm-dialog.js, through
 * src/questions-ui.js) instead of a system message box:
 *   - leaving (close, quit, reload) with unsaved editor changes or a reply still running;
 *   - quitting while replies work in the background;
 *   - keeping replies working after the window closes (Windows and Linux);
 *   - saving a download the user started in the ScaleMax Browser;
 *   - bringing back chats an older version put aside (lib/state-rescue.cjs lostQuestion).
 *
 * The page is asked with `app:question` and says `app:question-shown` once its sheet is up, then
 * `app:question-answer`. A page that cannot show it (still loading and never ready, no sheet,
 * hung) does not say "shown" in time: the question is taken back and asked the old way, by the
 * `fallback` the caller gives (the system box). So the worst case is what the app did before, and
 * nobody is ever left with a window that cannot be closed.
 *
 * A window is asked one question at a time; the next waits. A page that reloads, crashes or
 * closes with a question open has answered "cancel", which is the safe answer to all of them.
 * No Electron in this file: the window's contents and the timers are given, so node --test
 * covers it (test/window-questions.test.cjs).
 */

const SHOWN_WAIT_MS = 2500;
const LOAD_WAIT_MS = 10_000;
const CHOICES = new Set(['confirm', 'other', 'cancel']);
const KINDS = new Set(['leave', 'quit', 'keep-working', 'download', 'bring-back']);

const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** A question as the page may be sent it: known fields, plain strings, bounded lengths. */
function cleanQuestion(question = {}) {
  const details = (Array.isArray(question.details) ? question.details : [])
    .map((item) => text(item, 300)).filter(Boolean).slice(0, 8);
  return {
    kind: KINDS.has(question.kind) ? question.kind : '',
    title: text(question.title, 160) || 'Are you sure?',
    context: text(question.context, 200),
    message: text(question.message, 600),
    details,
    note: text(question.note, 300),
    confirmLabel: text(question.confirmLabel, 40) || 'OK',
    otherLabel: text(question.otherLabel, 40),
    cancelLabel: text(question.cancelLabel, 40) || 'Cancel',
    danger: question.danger === true,
    // The button a system box has ready for Return (the sheet always starts on Cancel).
    defaultChoice: question.defaultChoice === 'confirm' ? 'confirm' : 'cancel',
  };
}

const choiceOf = (value) => (CHOICES.has(value) ? value : 'cancel');

// --- The four questions -----------------------------------------------------------------------

/** Leaving with unsaved editor changes or a reply still running. `intent`: close, quit or reload. */
function leaveQuestion(intent = 'close') {
  const words = {
    quit: { title: 'Quit ScaleMax?', confirmLabel: 'Quit anyway' },
    reload: { title: 'Reload the window?', confirmLabel: 'Reload anyway' },
    close: { title: 'Close the window?', confirmLabel: 'Close anyway' },
  }[intent] || { title: 'Close the window?', confirmLabel: 'Close anyway' };
  return cleanQuestion({
    kind: 'leave',
    ...words,
    message: 'There are unsaved changes, or a reply is still running. Unsaved editor changes are lost.',
    note: 'Replies that may keep working (Settings > General) go on and are saved in their chats. Any other reply stops. What it wrote so far is kept.',
    cancelLabel: 'Cancel',
    danger: true,
  });
}

const replies = (count) => (count === 1 ? '1 reply is' : `${count} replies are`);

/** Quitting while replies work in the background. */
function quitQuestion(count) {
  const working = Number.isSafeInteger(count) && count > 0 ? count : 1;
  return cleanQuestion({
    kind: 'quit',
    title: 'Quit ScaleMax?',
    message: `${replies(working)} still working. Quitting stops ${working === 1 ? 'it' : 'them'}.`,
    note: `What ${working === 1 ? 'it' : 'they'} wrote so far is kept in ${working === 1 ? 'its chat' : 'their chats'}.`,
    confirmLabel: 'Quit',
    cancelLabel: 'Cancel',
    danger: true,
  });
}

/** Closing the window while replies run (Windows and Linux): keep them working, stop them, or stay. */
function keepWorkingQuestion(count) {
  const running = Number.isSafeInteger(count) && count > 0 ? count : 1;
  return cleanQuestion({
    kind: 'keep-working',
    title: 'Keep working in the background?',
    message: `${running === 1 ? 'A reply is' : `${running} replies are`} still running. ScaleMax can keep working without a window and save ${running === 1 ? 'the result in its chat' : 'the results in their chats'}.`,
    note: `Open ScaleMax again to see ${running === 1 ? 'it' : 'them'}. Waiting messages are not sent until then.`,
    confirmLabel: 'Keep working',
    otherLabel: 'Stop and close',
    cancelLabel: 'Cancel',
    defaultChoice: 'confirm',
  });
}

/** "1.4 MB", "12 KB", or '' when the size is not known. */
function sizeLabel(size) {
  if (!(Number(size) > 0)) return '';
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
}

/** Saving a download the user started in the ScaleMax Browser. */
function downloadQuestion({ fileName = '', size = 0, host = '' } = {}) {
  const name = text(fileName, 120) || 'this file';
  const amount = sizeLabel(size);
  return cleanQuestion({
    kind: 'download',
    title: `Save ${name}${amount ? ` (${amount})` : ''}?`,
    context: host ? `From ${text(host, 120)}` : '',
    message: 'It goes into your Downloads folder.',
    note: 'Open a downloaded file only if you trust the site it came from.',
    confirmLabel: 'Save',
    cancelLabel: 'Cancel',
  });
}

/**
 * The same question for a system message box (the fallback): `options` for dialog.showMessageBox
 * and `choices`, the answer each button index stands for.
 */
function nativeBox(question) {
  const asked = cleanQuestion(question);
  const choices = asked.otherLabel ? ['confirm', 'other', 'cancel'] : ['confirm', 'cancel'];
  const buttons = asked.otherLabel ? [asked.confirmLabel, asked.otherLabel, asked.cancelLabel] : [asked.confirmLabel, asked.cancelLabel];
  const detail = [asked.context, asked.message, ...asked.details, asked.note].filter(Boolean).join('\n\n');
  return {
    choices,
    options: {
      type: asked.danger ? 'warning' : 'question',
      buttons,
      defaultId: choices.indexOf(asked.defaultChoice),
      cancelId: choices.indexOf('cancel'),
      message: asked.title,
      ...(detail ? { detail } : {}),
    },
  };
}

// --- Asking -----------------------------------------------------------------------------------

/**
 * @param {{ randomId: () => string, setTimer?: Function, clearTimer?: Function, shownWaitMs?: number, loadWaitMs?: number }} options
 */
function createWindowQuestions({
  randomId, setTimer = setTimeout, clearTimer = clearTimeout, shownWaitMs = SHOWN_WAIT_MS, loadWaitMs = LOAD_WAIT_MS,
} = {}) {
  if (typeof randomId !== 'function') throw new TypeError('createWindowQuestions needs randomId.');
  const open = new Map(); // token → { contents, contentsId, timer, resolve }
  const lines = new Map(); // contentsId → the promise of the question before

  const viaFallback = (fallback) => Promise.resolve()
    .then(() => (typeof fallback === 'function' ? fallback() : 'cancel'))
    .then(choiceOf, () => 'cancel');

  const alive = (contents) => Boolean(contents) && !(typeof contents.isDestroyed === 'function' && contents.isDestroyed());

  /**
   * Resolves true once the window has a page to ask; false when it gets none within `loadWaitMs`.
   * A page is there as soon as the window has an address: preload.js keeps a question that comes
   * before the page's own scripts ran. Only a window made a moment ago has none yet. Whether the
   * window "is loading" says nothing here: a reload the page is holding back (the very thing
   * being asked about) counts as loading, and its page is there and stays.
   */
  function whenLoaded(contents) {
    if (typeof contents.getURL !== 'function' || contents.getURL()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        resolve(value);
      };
      timer = setTimer(() => done(false), loadWaitMs);
      contents.once('did-finish-load', () => done(true));
      contents.once('destroyed', () => done(false));
    });
  }

  /** Tells the page a question is no longer open: a sheet showing it closes. */
  function takeBack(contents, token) {
    try { if (alive(contents)) contents.send('app:question-cancel', { token }); } catch { /* the page is gone */ }
  }

  async function askNow(contents, question, fallback) {
    if (!alive(contents)) return viaFallback(fallback);
    if (!(await whenLoaded(contents)) || !alive(contents)) return viaFallback(fallback);
    const token = randomId();
    const contentsId = contents.id;
    return new Promise((resolve) => {
      const entry = { contents, contentsId, timer: null, resolve };
      entry.timer = setTimer(() => {
        // The page did not show it: taken back (a sheet that comes up late closes), asked the old way.
        entry.timer = null;
        open.delete(token);
        takeBack(contents, token);
        resolve(viaFallback(fallback));
      }, shownWaitMs);
      open.set(token, entry);
      try {
        contents.send('app:question', { token, question: cleanQuestion(question) });
      } catch {
        clearTimer(entry.timer);
        open.delete(token);
        resolve(viaFallback(fallback));
      }
    });
  }

  /**
   * Asks in the window's sheet; resolves 'confirm', 'other' or 'cancel'.
   * @param {{ id: number, send: Function, isDestroyed?: Function, getURL?: Function, once?: Function } | null} contents
   * @param {object} question  see cleanQuestion
   * @param {{ fallback?: () => Promise<string> | string }} [options]  asked instead when the page cannot show it
   */
  function ask(contents, question, { fallback } = {}) {
    if (!alive(contents)) return viaFallback(fallback);
    const key = contents.id;
    const before = lines.get(key) || Promise.resolve();
    const mine = before.then(() => askNow(contents, question, fallback));
    const tail = mine.then(() => {}, () => {});
    lines.set(key, tail);
    void tail.then(() => { if (lines.get(key) === tail) lines.delete(key); });
    return mine;
  }

  const entryOf = (token, contentsId) => {
    const entry = typeof token === 'string' ? open.get(token) : null;
    return entry && entry.contentsId === contentsId ? entry : null;
  };

  /** The page says its sheet is showing: from now on the answer is waited for, however long. */
  function shown(token, contentsId) {
    const entry = entryOf(token, contentsId);
    if (!entry) return false;
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = null;
    return true;
  }

  /** The page's answer. One that comes after the question was taken back counts for nothing. */
  function answer(token, contentsId, choice) {
    const entry = entryOf(token, contentsId);
    if (!entry) return false;
    if (entry.timer !== null) clearTimer(entry.timer);
    open.delete(token);
    entry.resolve(choiceOf(choice));
    return true;
  }

  /**
   * The page reloads, crashed or closed: every question open in it is answered "cancel". A page
   * that is still there after all (a reload it held back) is told, so its sheet does not stay up
   * for a question nobody waits on.
   */
  function gone(contentsId) {
    let count = 0;
    for (const [token, entry] of [...open]) {
      if (entry.contentsId !== contentsId) continue;
      if (entry.timer !== null) clearTimer(entry.timer);
      open.delete(token);
      takeBack(entry.contents, token);
      entry.resolve('cancel');
      count += 1;
    }
    return count;
  }

  return { ask, shown, answer, gone, pending: () => open.size };
}

/**
 * How long "leave anyway" stands. The unload it allows comes at once (the close, quit or reload
 * is asked for again right after the answer); an answer never used, because the page no longer
 * held its unload, must not let a later one through unasked.
 */
const LEAVE_CONFIRMED_MS = 5000;

/** What was being left when the page held its unload: a quit beats a close, a close a reload. */
function leaveIntent({ quitting = false, closing = false } = {}) {
  if (quitting) return 'quit';
  return closing ? 'close' : 'reload';
}

module.exports = {
  createWindowQuestions, cleanQuestion, nativeBox, leaveQuestion, quitQuestion, keepWorkingQuestion, downloadQuestion,
  leaveIntent, sizeLabel, SHOWN_WAIT_MS, LOAD_WAIT_MS, LEAVE_CONFIRMED_MS,
};
