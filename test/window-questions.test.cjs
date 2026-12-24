'use strict';
// Questions the main process asks in the app window's own sheet instead of a system message box
// (lib/window-questions.cjs): leaving with unsaved work, quitting while replies work, keeping
// replies working after the window closes, saving a browser download. A page that cannot show
// the sheet gets the old system box, so nothing is ever left unasked or unanswerable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createWindowQuestions, cleanQuestion, nativeBox, leaveQuestion, quitQuestion, keepWorkingQuestion, downloadQuestion,
  leaveIntent, sizeLabel, SHOWN_WAIT_MS, LOAD_WAIT_MS, LEAVE_CONFIRMED_MS,
} = require('../lib/window-questions.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Timers the test fires by hand. */
function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {
    setTimer: (run, ms) => { const id = next++; timers.set(id, { run, ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    waiting: () => [...timers.values()].map((timer) => timer.ms),
    fire(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms !== ms) continue;
        timers.delete(id);
        timer.run();
      }
    },
  };
}

/** A window's contents: what it was sent, and the events it was asked to tell about. */
function fakeContents(id, { loading = false, url = 'file:///app/src/index.html' } = {}) {
  const once = {};
  return {
    id,
    sent: [],
    loading,
    url,
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    isLoading() { return this.loading; },
    getURL() { return this.url; },
    send(channel, payload) {
      if (this.destroyed) throw new Error('Object has been destroyed');
      this.sent.push({ channel, payload });
    },
    once(event, run) { (once[event] ||= []).push(run); },
    emit(event) { for (const run of (once[event] || []).splice(0)) run(); },
    asked() { return this.sent.filter((item) => item.channel === 'app:question').map((item) => item.payload); },
    takenBack() { return this.sent.filter((item) => item.channel === 'app:question-cancel').map((item) => item.payload.token); },
  };
}

function setup(options = {}) {
  const timers = fakeTimers();
  let count = 0;
  const questions = createWindowQuestions({ randomId: () => `token-${++count}`, setTimer: timers.setTimer, clearTimer: timers.clearTimer, ...options });
  return { timers, questions };
}

test('the page is sent the question, says it is showing, and its answer is the answer', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(7);
  let fellBack = 0;
  const asked = questions.ask(contents, leaveQuestion('close'), { fallback: () => { fellBack += 1; return 'confirm'; } });
  await tick();
  const [sent] = contents.asked();
  assert.equal(sent.token, 'token-1');
  assert.equal(sent.question.kind, 'leave');
  assert.equal(sent.question.title, 'Close the window?');
  assert.deepEqual(timers.waiting(), [SHOWN_WAIT_MS], 'the page has a moment to say the sheet is up');
  assert.equal(questions.shown('token-1', 7), true);
  assert.deepEqual(timers.waiting(), [], 'once the sheet is up the answer is waited for, however long');
  assert.equal(questions.pending(), 1);
  assert.equal(questions.answer('token-1', 7, 'confirm'), true);
  assert.equal(await asked, 'confirm');
  assert.equal(questions.pending(), 0);
  assert.equal(fellBack, 0, 'the system box is not shown');
  assert.equal(questions.answer('token-1', 7, 'cancel'), false, 'a second answer counts for nothing');
});

test('an answer may come without "showing" first; anything but the three answers is "cancel"', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(1);
  const first = questions.ask(contents, keepWorkingQuestion(2));
  await tick();
  questions.answer('token-1', 1, 'other');
  assert.equal(await first, 'other');
  assert.deepEqual(timers.waiting(), []);
  const second = questions.ask(contents, quitQuestion(1));
  await tick();
  questions.answer('token-2', 1, 'yes please');
  assert.equal(await second, 'cancel');
});

test('a page that does not show the sheet in time: the question is taken back and asked the old way', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(3);
  const asked = questions.ask(contents, quitQuestion(2), { fallback: async () => 'confirm' });
  await tick();
  timers.fire(SHOWN_WAIT_MS);
  assert.equal(await asked, 'confirm', 'the answer of the system box');
  assert.deepEqual(contents.takenBack(), ['token-1'], 'a sheet that comes up late closes again');
  assert.equal(questions.answer('token-1', 3, 'cancel'), false, 'a late answer of the page counts for nothing');
  assert.equal(questions.shown('token-1', 3), false);
  assert.equal(questions.pending(), 0);
});

test('with no other way to ask, an unanswered question is "cancel"; a failing fallback is "cancel" too', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(3);
  const bare = questions.ask(contents, quitQuestion(1));
  await tick();
  timers.fire(SHOWN_WAIT_MS);
  assert.equal(await bare, 'cancel');
  const failing = questions.ask(contents, quitQuestion(1), { fallback: () => { throw new Error('no window'); } });
  await tick();
  timers.fire(SHOWN_WAIT_MS);
  assert.equal(await failing, 'cancel');
  const odd = questions.ask(contents, quitQuestion(1), { fallback: () => 'whatever' });
  await tick();
  timers.fire(SHOWN_WAIT_MS);
  assert.equal(await odd, 'cancel');
});

test('only the window that was asked can answer', async () => {
  const { questions } = setup();
  const contents = fakeContents(5);
  const asked = questions.ask(contents, leaveQuestion('quit'));
  await tick();
  assert.equal(questions.shown('token-1', 6), false);
  assert.equal(questions.answer('token-1', 6, 'confirm'), false, 'another window');
  assert.equal(questions.answer('nope', 5, 'confirm'), false, 'an unknown question');
  assert.equal(questions.answer(undefined, 5, 'confirm'), false);
  assert.equal(questions.pending(), 1);
  questions.answer('token-1', 5, 'cancel');
  assert.equal(await asked, 'cancel');
});

test('a window is asked one question at a time; another window is not kept waiting', async () => {
  const { questions } = setup();
  const one = fakeContents(1);
  const two = fakeContents(2);
  const first = questions.ask(one, leaveQuestion('close'));
  const second = questions.ask(one, downloadQuestion({ fileName: 'a.zip' }));
  const elsewhere = questions.ask(two, quitQuestion(1));
  await tick();
  assert.equal(one.asked().length, 1, 'the second question waits for the first');
  assert.equal(two.asked().length, 1);
  questions.answer(one.asked()[0].token, 1, 'cancel');
  assert.equal(await first, 'cancel');
  await tick();
  assert.equal(one.asked().length, 2);
  assert.equal(one.asked()[1].question.kind, 'download');
  questions.answer(one.asked()[1].token, 1, 'confirm');
  assert.equal(await second, 'confirm');
  questions.answer(two.asked()[0].token, 2, 'confirm');
  assert.equal(await elsewhere, 'confirm');
});

test('a page that reloads, crashes or closes with a question open has answered "cancel"', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(9);
  const other = fakeContents(10);
  let fellBack = 0;
  const asked = questions.ask(contents, leaveQuestion('reload'), { fallback: () => { fellBack += 1; return 'confirm'; } });
  const kept = questions.ask(other, quitQuestion(1));
  await tick();
  questions.shown('token-1', 9);
  assert.equal(questions.gone(9), 1);
  assert.equal(await asked, 'cancel');
  assert.equal(fellBack, 0, 'no system box for a page that went away');
  assert.deepEqual(contents.takenBack(), ['token-1'], 'a page still there after all (a reload it held back) closes its sheet');
  assert.deepEqual(other.takenBack(), []);
  assert.equal(questions.gone(9), 0);
  assert.equal(questions.pending(), 1, 'the other window still has its question');
  assert.deepEqual(timers.waiting(), [SHOWN_WAIT_MS]);
  questions.answer('token-2', 10, 'confirm');
  assert.equal(await kept, 'confirm');
});

test('a window made a moment ago (no page yet) is asked once its page has loaded', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(4, { loading: true, url: '' });
  const asked = questions.ask(contents, quitQuestion(3), { fallback: () => 'cancel' });
  await tick();
  assert.equal(contents.asked().length, 0, 'nothing is sent to a page that is not there yet');
  assert.deepEqual(timers.waiting(), [LOAD_WAIT_MS]);
  contents.loading = false;
  contents.url = 'file:///app/src/index.html';
  contents.emit('did-finish-load');
  await tick();
  assert.equal(contents.asked().length, 1);
  assert.deepEqual(timers.waiting(), [SHOWN_WAIT_MS]);
  questions.answer('token-1', 4, 'confirm');
  assert.equal(await asked, 'confirm');
});

test('a reload the page is holding back counts as loading, and the page is asked at once all the same', async () => {
  // Seen in the app: after View > Reload the window "is loading" while its page holds the unload.
  const { timers, questions } = setup();
  const contents = fakeContents(4, { loading: true });
  const asked = questions.ask(contents, leaveQuestion('reload'), { fallback: () => 'cancel' });
  await tick();
  assert.equal(contents.asked().length, 1, 'not kept waiting for a load that never ends');
  assert.deepEqual(timers.waiting(), [SHOWN_WAIT_MS]);
  questions.shown('token-1', 4);
  questions.answer('token-1', 4, 'confirm');
  assert.equal(await asked, 'confirm');
});

test('a window that never gets a page, or goes away before it has one: asked the old way', async () => {
  const { timers, questions } = setup();
  const slow = fakeContents(4, { loading: true, url: '' });
  const late = questions.ask(slow, quitQuestion(1), { fallback: () => 'confirm' });
  await tick();
  timers.fire(LOAD_WAIT_MS);
  assert.equal(await late, 'confirm');
  assert.equal(slow.asked().length, 0);

  const closing = fakeContents(5, { loading: true, url: '' });
  const lost = questions.ask(closing, quitQuestion(1), { fallback: () => 'cancel' });
  await tick();
  closing.destroyed = true;
  closing.emit('destroyed');
  assert.equal(await lost, 'cancel');
  assert.deepEqual(timers.waiting(), [], 'no timer is left behind');
});

test('no window, or one already destroyed: asked the old way at once', async () => {
  const { timers, questions } = setup();
  assert.equal(await questions.ask(null, quitQuestion(1), { fallback: () => 'confirm' }), 'confirm');
  assert.equal(await questions.ask(null, quitQuestion(1)), 'cancel');
  const dead = fakeContents(2);
  dead.destroyed = true;
  assert.equal(await questions.ask(dead, quitQuestion(1), { fallback: () => 'other' }), 'other');
  assert.equal(dead.sent.length, 0);
  assert.deepEqual(timers.waiting(), []);
});

test('a page that cannot be sent to is asked the old way, and the next question still goes out', async () => {
  const { timers, questions } = setup();
  const contents = fakeContents(8);
  contents.send = () => { throw new Error('render frame was disposed'); };
  assert.equal(await questions.ask(contents, quitQuestion(1), { fallback: () => 'confirm' }), 'confirm');
  assert.equal(questions.pending(), 0);
  assert.deepEqual(timers.waiting(), []);
  const working = fakeContents(8);
  const asked = questions.ask(working, quitQuestion(1));
  await tick();
  questions.answer(working.asked()[0].token, 8, 'confirm');
  assert.equal(await asked, 'confirm');
});

test('createWindowQuestions needs a way to make tokens', () => {
  assert.throws(() => createWindowQuestions(), TypeError);
});

test('the four questions say what happens, in plain words', () => {
  const close = leaveQuestion('close');
  assert.deepEqual([close.kind, close.title, close.confirmLabel, close.cancelLabel, close.danger], ['leave', 'Close the window?', 'Close anyway', 'Cancel', true]);
  assert.match(close.message, /unsaved changes/i);
  assert.equal(leaveQuestion('quit').title, 'Quit ScaleMax?');
  assert.equal(leaveQuestion('quit').confirmLabel, 'Quit anyway');
  assert.equal(leaveQuestion('reload').title, 'Reload the window?');
  assert.equal(leaveQuestion('reload').confirmLabel, 'Reload anyway');
  assert.equal(leaveQuestion('something else').title, 'Close the window?');

  const one = quitQuestion(1);
  assert.equal(one.message, '1 reply is still working. Quitting stops it.');
  assert.equal(quitQuestion(3).message, '3 replies are still working. Quitting stops them.');
  assert.equal(quitQuestion(0).message, one.message, 'a count that makes no sense reads as one');
  assert.deepEqual([one.kind, one.confirmLabel, one.danger, one.otherLabel], ['quit', 'Quit', true, '']);

  const keep = keepWorkingQuestion(2);
  assert.deepEqual([keep.kind, keep.confirmLabel, keep.otherLabel, keep.cancelLabel, keep.danger], ['keep-working', 'Keep working', 'Stop and close', 'Cancel', false]);
  assert.match(keep.message, /^2 replies are still running\./);
  assert.match(keepWorkingQuestion(1).message, /^A reply is still running\./);
  assert.match(keep.note, /Waiting messages are not sent until then/);
  assert.equal(keep.defaultChoice, 'confirm');

  const save = downloadQuestion({ fileName: 'report.pdf', size: 1536 * 1024, host: 'example.com' });
  assert.deepEqual([save.kind, save.title, save.context, save.confirmLabel], ['download', 'Save report.pdf (1.5 MB)?', 'From example.com', 'Save']);
  assert.equal(downloadQuestion({}).title, 'Save this file?');
  assert.equal(downloadQuestion({}).context, '');
});

test('sizes read as KB or MB, and an unknown size as nothing', () => {
  assert.equal(sizeLabel(0), '');
  assert.equal(sizeLabel(undefined), '');
  assert.equal(sizeLabel(10), '1 KB');
  assert.equal(sizeLabel(12 * 1024), '12 KB');
  assert.equal(sizeLabel(5 * 1024 * 1024), '5.0 MB');
});

test('a question is cleaned before it goes to the page: known fields, plain text, bounded', () => {
  const cleaned = cleanQuestion({
    kind: 'format-disk', title: `  Save\n\tthis?  `, message: 'x'.repeat(5000), details: ['a', '', 7, ...Array(20).fill('b')],
    confirmLabel: 'y'.repeat(200), otherLabel: 42, danger: 'yes', defaultChoice: 'other', extra: { html: '<b>' },
  });
  assert.equal(cleaned.kind, '');
  assert.equal(cleaned.title, 'Save this?');
  assert.equal(cleaned.message.length, 600);
  assert.equal(cleaned.details.length, 8);
  assert.equal(cleaned.details[0], 'a');
  assert.equal(cleaned.confirmLabel.length, 40);
  assert.equal(cleaned.otherLabel, '');
  assert.equal(cleaned.danger, false);
  assert.equal(cleaned.defaultChoice, 'cancel');
  assert.equal('extra' in cleaned, false);
  assert.deepEqual([cleanQuestion().title, cleanQuestion().confirmLabel, cleanQuestion().cancelLabel], ['Are you sure?', 'OK', 'Cancel']);
});

test('the same question as a system box: buttons, the one Return picks, and what Escape means', () => {
  const leave = nativeBox(leaveQuestion('quit'));
  assert.deepEqual(leave.choices, ['confirm', 'cancel']);
  assert.deepEqual(leave.options.buttons, ['Quit anyway', 'Cancel']);
  assert.equal(leave.options.type, 'warning');
  assert.equal(leave.options.defaultId, 1, 'Return cancels');
  assert.equal(leave.options.cancelId, 1);
  assert.equal(leave.options.message, 'Quit ScaleMax?');
  assert.match(leave.options.detail, /unsaved changes/i);

  const keep = nativeBox(keepWorkingQuestion(1));
  assert.deepEqual(keep.choices, ['confirm', 'other', 'cancel']);
  assert.deepEqual(keep.options.buttons, ['Keep working', 'Stop and close', 'Cancel']);
  assert.equal(keep.options.defaultId, 0, 'as the box did before');
  assert.equal(keep.options.cancelId, 2);
  assert.equal(keep.options.type, 'question');

  const bare = nativeBox({ title: 'Sure?' });
  assert.equal('detail' in bare.options, false);
});

test('what was being left: a quit beats a close, a close a reload', () => {
  assert.equal(leaveIntent({ quitting: true, closing: true }), 'quit');
  assert.equal(leaveIntent({ quitting: true }), 'quit');
  assert.equal(leaveIntent({ closing: true }), 'close');
  assert.equal(leaveIntent({}), 'reload');
  assert.equal(leaveIntent(), 'reload');
  assert.ok(LEAVE_CONFIRMED_MS >= 1000 && LEAVE_CONFIRMED_MS <= 10_000, 'long enough for the close to come, too short to cover a later one');
});

// --- The wiring in main.js and preload.js ----------------------------------------------------

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');

test('main.js shows a system message box in one place only: the fallback', () => {
  assert.equal(main.includes('showMessageBoxSync'), false, 'no box that blocks the main process');
  const calls = main.match(/dialog\.showMessageBox\(/g) || [];
  assert.equal(calls.length, 1, 'only askNatively shows one');
  const at = main.indexOf('dialog.showMessageBox(');
  const before = main.lastIndexOf('function ', at);
  assert.match(main.slice(before, at), /^function askNatively\(/, 'and it is the fallback');
  assert.equal(main.includes('showErrorBox'), false);
});

test('each of the four questions is asked through the window, with the system box behind it', () => {
  for (const builder of ['leaveQuestion(', 'quitQuestion(', 'keepWorkingQuestion(', 'downloadQuestion(']) {
    assert.ok(main.includes(builder), `main.js asks ${builder.slice(0, -1)}`);
  }
  assert.match(main, /windowQuestions\.ask\(/);
  assert.match(main, /windowQuestions\.gone\(contentsId\)/, 'a page that goes away answers "cancel"');
  for (const channel of ['app:question-shown', 'app:question-answer']) {
    assert.ok(main.includes(`'${channel}'`), `main.js listens for ${channel}`);
    assert.ok(preload.includes(`'${channel}'`), `preload.js sends ${channel}`);
  }
  for (const channel of ['app:question', 'app:question-cancel']) {
    assert.ok(preload.includes(`'${channel}'`), `preload.js listens for ${channel}`);
  }
});

test('a smoke run still leaves without a question, and "leave anyway" stands only for a moment', () => {
  const at = main.indexOf("'will-prevent-unload'");
  assert.ok(at > 0);
  const handler = main.slice(at, at + 900);
  assert.match(handler, /SCALEMAX_SMOKE === '1' \|\| confirmed/);
  assert.match(handler, /scalemaxLeaveConfirmedUntil\) > Date\.now\(\)/);
  assert.match(handler, /scalemaxLeaveConfirmedUntil = 0/, 'used once');
});
