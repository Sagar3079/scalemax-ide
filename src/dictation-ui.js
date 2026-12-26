/**
 * Dictation: press the microphone in the message box, talk, press it again, and the words land
 * where the caret is, ready to change. Nothing is sent by itself unless the user turned on
 * "Send what I say at once" (Settings > Voice) or voice mode is on (src/voice-ui.js, which also
 * starts and ends recordings from the push-to-talk keys through startDictation / finishDictation).
 *
 * The page records and turns the recording into a small WAV (16 kHz, one channel); main sends it
 * with the saved ScaleMax key (lib/dictation.cjs) and gives back the words. The button is there
 * only when ScaleMax is the connected provider. Escape throws a recording away, Enter in the
 * message box finishes it. It belongs to the chat it was started in: when that chat leaves the screen
 * the microphone stops and the words go into its message box, and its line shows in no other chat.
 */
import { draftOf, keepDraft, noteDraft } from './drafts.js';
import { VOICE_TOP_UP, fillerTranscript } from './voice.mjs';

const RATE = 16_000;
const MAX_SECONDS = 5 * 60;
const MIN_SECONDS = 0.3;
// A recording quieter than this all the way through has no voice in it.
const SILENCE = 0.004;
const TICK_MS = 90;
const BARS = 72;

const $ = (selector) => document.querySelector(selector);
const state = {
  app: null, phase: 'idle', session: 0, taskId: '', heard: null, wav: null, requestId: '', levels: [], notice: null, hands: false, listener: null,
  // The chat left the screen while the microphone was on.
  left: false, drawn: 'idle|false|false',
};
// Hands-free (voice mode): a recording ends by itself after this much quiet once words were heard,
// and is let go when nobody spoke at all for a while.
const SPEAKING = 0.3;
const QUIET_MS = 1400;
const NOBODY_MS = 15_000;
const HANDS_MAX_SECONDS = 2 * 60;

const TOO_SHORT = 'That was too short. Press the microphone, speak, then press it again.';
const NO_SOUND = 'No sound was heard. Check your microphone, then try again.';
const NO_SPEECH = 'No words were heard. Try again a little closer to the microphone.';
const FAILED = 'Your words could not be written down. Try again.';

// ---- Pure parts -------------------------------------------------------------------------

/** The two-letter language the computer is set to, for the transcript ("en" when unclear). */
export function dictationLanguage(value) {
  const primary = String(value || '').trim().toLowerCase().split(/[-_]/)[0];
  return /^[a-z]{2}$/.test(primary) ? primary : 'en';
}

/** 75 -> "1:15". */
export function dictationClock(seconds) {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Where dictated words go: over the selection, or at the caret (the end without one), with a space
 * on either side only where there is none yet. Returns { from, to, insert, value, caret }.
 */
export function placeDictation(value, start, end, text) {
  const spoken = String(text || '').replace(/\s+/g, ' ').trim();
  const at = (number, otherwise) => (Number.isFinite(number) ? Math.min(value.length, Math.max(0, Math.floor(number))) : otherwise);
  let from = at(start, value.length);
  let to = at(end, from);
  if (to < from) [from, to] = [to, from];
  if (!spoken) return { from, to: from, insert: '', value, caret: from };
  const before = value.slice(0, from);
  const after = value.slice(to);
  const insert = `${before && !/\s$/.test(before) ? ' ' : ''}${spoken}${after && !/^\s/.test(after) ? ' ' : ''}`;
  const tail = /\s$/.test(insert) ? 1 : 0;
  return { from, to, insert, value: `${before}${insert}${after}`, caret: from + insert.length - tail };
}

/** A 16-bit one-channel WAV of `samples` (-1 … 1). */
export function encodeWav(samples, rate = RATE) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const word = (at, text) => { for (let index = 0; index < text.length; index += 1) bytes[at + index] = text.charCodeAt(index); };
  word(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  word(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // one channel
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  word(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] || 0));
    view.setInt16(44 + index * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return bytes;
}

/** How loud a moment was, 0 … 1, so that normal speech fills about half. */
export function loudness(samples) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
  return rms <= 0 ? 0 : Math.max(0, Math.min(1, 1 + Math.log10(rms) / 2));
}

/** What to say when the microphone could not be opened, from the browser's error name. */
export function microphoneMessage(name) {
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { text: 'The microphone is off for ScaleMax. Turn it on in your computer’s settings, then try again.', action: 'settings' };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return { text: 'No microphone was found. Connect one, then try again.' };
  if (name === 'NotReadableError' || name === 'AbortError') return { text: 'The microphone is busy. Close other apps that use it, then try again.' };
  return { text: 'The microphone could not be started. Try again.' };
}

/** What to say, and which button to offer, for main's refusal. */
export function dictationNotice(error, { canRetry = false } = {}) {
  const text = typeof error?.message === 'string' && error.message ? error.message : FAILED;
  if (error?.code === 'NO_CREDITS' || error?.code === 'NO_MINUTES') return { text, action: 'topup' };
  if (error?.code === 'MIC_BLOCKED') return { text, action: 'settings' };
  const final = ['NO_KEY', 'KEY_REFUSED', 'SPEND_LIMIT', 'TOO_LONG', 'INVALID_AUDIO'].includes(error?.code);
  return { text, ...(canRetry && !final ? { action: 'retry' } : {}) };
}

// ---- Drawing ----------------------------------------------------------------------------

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function button(className, text, run) {
  const node = element('button', className, text);
  node.addEventListener('click', run);
  return node;
}

function icon(...paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const ACTIONS = {
  // Transcription minutes are sold on the Voice credits page, not the rail's token page.
  topup: ['Add credit', () => { void state.app?.topUp?.(VOICE_TOP_UP); }],
  credits: ['Get voice credits', () => open('credits')],
  settings: ['Open settings', () => open('settings')],
  retry: ['Try again', () => { void write(state.session); }],
};

async function open(place) {
  const result = await window.scalemaxAPI?.dictation?.open?.(place);
  if (!result?.ok || !result.data?.opened) {
    state.app?.showToast?.(place === 'credits' ? 'The page could not be opened. Voice credits are on the ScaleMax website.' : 'Open your computer’s settings and turn on the microphone for ScaleMax.');
  }
}

function say(text) {
  const live = $('#dictation-status');
  if (live) live.textContent = text;
}

// Whether the chat that is spoken to is the one on screen.
const inFront = () => state.taskId === state.app?.currentTaskId;
const onScreen = () => inFront() && $('#view-chat')?.classList?.contains('active') !== false;

/** Moves on to a phase, and draws it. */
function show(phase, notice = null) {
  state.phase = phase;
  state.notice = notice;
  draw();
}

/** The button, and the strip above the message box's buttons: in the chat it is about, and nowhere else. */
function draw() {
  const { notice } = state;
  const elsewhere = !inFront();
  const phase = elsewhere ? 'idle' : state.phase;
  // (Drawn only when something changed, so the keyboard stays where it is.)
  const now = [phase, state.phase === 'writing', phase === 'failed' && notice?.text].join('|');
  if (now === state.drawn) return;
  state.drawn = now;
  const mic = $('#dictate-btn');
  const bar = $('#dictation-bar');
  if (mic) {
    // (One recording at a time: the words of the other chat are still being written down.)
    const waits = elsewhere && state.phase === 'writing';
    const label = waits ? 'Writing down what you said in the other chat'
      : { idle: 'Dictate', failed: 'Dictate', asking: 'Cancel dictation', recording: 'Finish dictating', writing: 'Writing down what you said' }[phase];
    mic.setAttribute('aria-label', label);
    mic.title = !waits && (phase === 'idle' || phase === 'failed') ? 'Dictate' : label;
    mic.setAttribute('aria-pressed', String(phase === 'recording' || phase === 'asking'));
    mic.dataset.phase = phase;
    mic.disabled = waits || phase === 'writing';
  }
  if (!bar) return;
  // A button of the strip that had the keyboard gives it to the message box.
  const focused = bar.contains(document.activeElement);
  bar.hidden = phase === 'idle';
  bar.dataset.phase = phase;
  bar.replaceChildren(...strip(phase, notice));
  if (focused && phase !== 'recording') $('#chat-input')?.focus();
}

function strip(phase, notice) {
  const cancelButton = () => {
    const node = button('button secondary compact dictation-cancel', 'Cancel', () => cancel());
    node.title = 'Throw this recording away (Esc)';
    return node;
  };
  if (phase === 'asking') {
    return [element('span', 'dictation-dot is-waiting'), element('span', 'dictation-text', 'Turning on the microphone…'), cancelButton()];
  }
  if (phase === 'recording') {
    const wave = element('span', 'dictation-wave');
    wave.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < BARS; index += 1) wave.append(element('span', 'dictation-level'));
    const time = element('span', 'dictation-time', '0:00');
    time.setAttribute('role', 'timer');
    time.setAttribute('aria-label', 'Recording time');
    const done = button('button secondary compact dictation-done', 'Done', () => { void finish(); });
    done.prepend(icon('m5 12.5 4.5 4.5L19 7.5'));
    done.title = 'Turn it into text (Enter)';
    return [element('span', 'dictation-dot'), time, wave, cancelButton(), done];
  }
  if (phase === 'writing') {
    const spinner = element('span', 'dictation-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    return [spinner, element('span', 'dictation-text', 'Writing down what you said…'), cancelButton()];
  }
  if (phase !== 'failed') return [];
  const [label, run] = ACTIONS[notice?.action] || [];
  const close = button('composer-icon-button dictation-close', '', () => dismiss());
  close.append(icon('M6 6l12 12M18 6 6 18'));
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close';
  return [element('span', 'dictation-text', notice?.text || FAILED), ...(label ? [button('button secondary compact', label, run)] : []), close];
}

/** Tells voice mode what became of a recording (src/voice-ui.js onDictation). */
function notify(event) {
  try { state.listener?.(event); } catch { /* voice mode's own trouble stays there */ }
}

function fail(notice) {
  release();
  if (notice.action !== 'retry') state.wav = null;
  if (state.left && !state.hands) {
    // Nobody is there to read it: nothing was said, or the words are still to be written down.
    state.left = false;
    show(state.wav ? 'failed' : 'idle', state.wav ? notice : null);
    const task = (state.app.tasks || []).find((item) => item.id === state.taskId);
    if (task && ![TOO_SHORT, NO_SOUND, NO_SPEECH].includes(notice.text)) {
      state.app.showToast?.(`What you said in “${task.title || 'the other chat'}” could not be written down.`, state.wav ? { action: { label: 'Open the chat', run: () => state.app.openTask?.(task.id) } } : {});
    }
    notify({ type: 'failed', notice });
    return;
  }
  state.left = false;
  // Hands-free: a recording with nothing in it is not worth a message; voice mode listens again.
  if (state.hands && [TOO_SHORT, NO_SOUND, NO_SPEECH].includes(notice.text)) {
    state.hands = false;
    show('idle');
    say('');
    notify({ type: 'silence' });
    return;
  }
  state.hands = false;
  show('failed', notice);
  say(notice.text);
  notify({ type: 'failed', notice });
}

function dismiss() {
  state.wav = null;
  state.left = false;
  show('idle');
  say('');
}

function tick() {
  const heard = state.heard;
  if (!heard || state.phase !== 'recording') return;
  const seconds = (performance.now() - heard.startedAt) / 1000;
  const time = $('#dictation-bar .dictation-time');
  if (time && time.textContent !== dictationClock(seconds)) time.textContent = dictationClock(seconds);
  heard.analyser.getFloatTimeDomainData(heard.samples);
  const level = loudness(heard.samples);
  state.levels.push(level);
  if (state.levels.length > BARS) state.levels.shift();
  const bars = document.querySelectorAll('#dictation-bar .dictation-level');
  bars.forEach((bar, index) => {
    const level = state.levels[state.levels.length - bars.length + index] || 0;
    bar.style.transform = `scaleY(${(0.08 + level * 0.92).toFixed(3)})`;
  });
  if (seconds >= (state.hands ? HANDS_MAX_SECONDS : MAX_SECONDS)) { void finish(); return; }
  if (!state.hands) return;
  // Hands-free: words were heard and then it went quiet, or nobody has spoken for a while.
  const now = performance.now();
  if (level >= SPEAKING) heard.spokeAt = now;
  if (heard.spokeAt && now - heard.spokeAt >= QUIET_MS) void finish();
  else if (!heard.spokeAt && now - heard.startedAt >= NOBODY_MS) quiet();
}

/** Hands-free, nobody spoke: the microphone is let go without a word, and voice mode is told. */
function quiet() {
  state.session += 1;
  state.wav = null;
  state.hands = false;
  release();
  show('idle');
  say('');
  notify({ type: 'silence', nobody: true });
}

// ---- Recording --------------------------------------------------------------------------

/** Lets go of the microphone. */
function release() {
  const heard = state.heard;
  state.heard = null;
  state.levels = [];
  if (!heard) return;
  clearInterval(heard.timer);
  try { if (heard.recorder.state !== 'inactive') heard.recorder.stop(); } catch { /* already stopped */ }
  for (const track of heard.stream.getTracks()) track.stop();
  void heard.context.close().catch(() => {});
}

async function start({ hands = false } = {}) {
  const api = window.scalemaxAPI?.dictation;
  if (!api) return;
  const session = state.session += 1;
  state.hands = hands === true;
  state.left = false;
  const stale = () => state.session !== session;
  state.taskId = state.app.currentTaskId;
  state.wav = null;
  show('asking');
  say('Turning on the microphone.');
  // Voice mode stops reading aloud, so its voice is not recorded.
  notify({ type: 'started', hands: state.hands });
  const armed = await api.arm();
  if (stale()) return;
  if (!armed?.ok) { fail(dictationNotice(armed?.error)); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (error) {
    if (!stale()) fail(microphoneMessage(error?.name));
    return;
  }
  if (stale()) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }
  try {
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    void context.resume().catch(() => {});
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.addEventListener('dataavailable', (event) => { if (event.data?.size) chunks.push(event.data); });
    recorder.start(1000);
    state.heard = {
      stream, context, analyser, recorder, chunks, samples: new Float32Array(analyser.fftSize), startedAt: performance.now(), timer: setInterval(tick, TICK_MS),
    };
    // The microphone was unplugged: what was said until then is kept.
    for (const track of stream.getTracks()) track.addEventListener('ended', () => { if (!stale()) void finish(); });
  } catch {
    for (const track of stream.getTracks()) track.stop();
    fail(microphoneMessage(''));
    return;
  }
  show('recording');
  say(state.hands ? 'Listening. Stop talking for a moment when you are done, or press Escape to stop.'
    : 'Listening. Press Enter in the message box when you are done, or Escape to cancel.');
}

/** The end of a recording: what was heard becomes a WAV, and the WAV becomes words. */
async function finish() {
  const heard = state.heard;
  if (state.phase !== 'recording' || !heard) return;
  const { session } = state;
  show('writing');
  say('Writing down what you said.');
  const stopped = new Promise((resolve) => {
    if (heard.recorder.state === 'inactive') resolve();
    else heard.recorder.addEventListener('stop', resolve, { once: true });
  });
  release();
  await stopped;
  let samples = null;
  try {
    const data = await new Blob(heard.chunks, { type: heard.recorder.mimeType }).arrayBuffer();
    const audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(data);
    samples = audio.getChannelData(0).subarray(0, MAX_SECONDS * RATE);
  } catch { /* nothing was recorded */ }
  if (state.session !== session) return;
  if (!samples || samples.length < MIN_SECONDS * RATE) { fail({ text: TOO_SHORT }); return; }
  if (!samples.some((value) => Math.abs(value) > SILENCE)) { fail({ text: NO_SOUND }); return; }
  state.wav = encodeWav(samples);
  await write(session);
}

/** Sends the recording and puts the words in the message box. "Try again" comes back here. */
async function write(session) {
  if (!state.wav || state.session !== session) return;
  if (state.phase !== 'writing') show('writing');
  state.requestId = `d-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  let result;
  try {
    result = await window.scalemaxAPI.dictation.transcribe({ id: state.requestId, audio: state.wav, language: dictationLanguage(navigator.language) });
  } catch {
    result = null;
  }
  if (state.session !== session || state.phase !== 'writing') return;
  state.requestId = '';
  if (!result?.ok) { fail(dictationNotice(result?.error, { canRetry: true })); return; }
  state.wav = null;
  if (!result.data?.text) { fail({ text: NO_SPEECH }); return; }
  // Hands-free: "Thank you." or "you" alone is how a quiet room is often written down. Nothing
  // lands in the message box, and voice mode counts it as nothing heard.
  if (state.hands && fillerTranscript(result.data.text)) { fail({ text: NO_SPEECH }); return; }
  show('idle');
  const hands = state.hands;
  state.hands = false;
  const inTask = put(result.data.text);
  say('Your words are in the message box.');
  notify({ type: 'words', text: result.data.text, taskId: state.taskId, inTask, hands });
}

/**
 * The words go to the task they were spoken in, also when another one is on screen by now. True
 * when they went into the message box on screen.
 */
function put(text) {
  const { app } = state;
  const input = $('#chat-input');
  const task = (app.tasks || []).find((item) => item.id === state.taskId);
  const { left } = state;
  state.left = false;
  if (!onScreen()) {
    // (Deleted meanwhile: its words go with it, not into another chat.)
    if (!task) return false;
    if (inFront()) {
      // (Its box is on the page, behind another one.)
      if (!input) return false;
      input.value = placeDictation(input.value, input.selectionStart, input.selectionEnd, text).value;
      keepDraft(app);
      app.updateSendEnabled?.();
    } else {
      const draft = draftOf(state.taskId);
      draft.text = placeDictation(draft.text, null, null, text).value;
      noteDraft(state.taskId);
    }
    app.showToast?.(`Your words are in the message box of “${task.title || 'the other chat'}”.`);
    return false;
  }
  if (!input) return false;
  const placed = placeDictation(input.value, input.selectionStart, input.selectionEnd, text);
  input.focus();
  input.setSelectionRange(placed.from, placed.to);
  // Typed in, so Undo takes it out again.
  let typed = false;
  try { typed = document.execCommand?.('insertText', false, placed.insert) === true && input.value === placed.value; } catch { /* set below */ }
  if (!typed) input.value = placed.value;
  input.setSelectionRange(placed.caret, placed.caret);
  if (!typed) input.dispatchEvent(new Event('input', { bubbles: true }));
  // (Its chat was left before the end and is back: the words wait there, they are not sent by themselves.)
  return !left;
}

function cancel({ focus = true } = {}) {
  if (state.phase === 'idle' || state.phase === 'failed') return;
  state.session += 1;
  state.wav = null;
  state.hands = false;
  if (state.requestId) void window.scalemaxAPI?.dictation?.cancel?.(state.requestId);
  state.requestId = '';
  release();
  show('idle');
  say('Dictation cancelled.');
  if (focus) $('#chat-input')?.focus();
  notify({ type: 'cancelled' });
}

/** A line that says what went wrong goes with Escape in the message box (src/app.js composerEscape). True when it did. */
export function dismissDictation() {
  if (state.phase !== 'failed' || !inFront()) return false;
  dismiss();
  return true;
}

// Another page or another chat came up: nothing is recorded that nobody sees.
function look() {
  if (!onScreen()) {
    if (state.phase === 'recording') {
      state.left = true;
      void finish();
    } else if (state.phase === 'asking') cancel({ focus: false });
  }
  draw();
}

function press() {
  if (state.phase === 'recording') void finish();
  else if (state.phase === 'asking') cancel();
  else if (state.phase !== 'writing') void start();
}

// ---- Voice mode (src/voice-ui.js) ----------------------------------------------------------

/** 'idle' | 'asking' | 'recording' | 'writing' | 'failed'. */
export function dictationPhase() {
  return state.phase;
}

/** Starts listening, as the microphone button does; `hands` ends it by itself after a pause. */
export function startDictation({ hands = false } = {}) {
  if (!state.app || ['asking', 'recording', 'writing'].includes(state.phase)) return false;
  if ($('#dictate-btn')?.hidden) return false;
  // The talk keys work on every page: the chat they speak to comes up, so that it is seen.
  if ($('#view-chat')?.classList?.contains('active') === false) state.app.switchView?.('chat');
  void start({ hands });
  return true;
}

/** Turns what was heard into words (the push-to-talk keys were let go, or pressed again). */
export function finishDictation() {
  if (state.phase === 'recording') void finish();
  else if (state.phase === 'asking') cancel();
}

/** Throws a recording away (voice mode's Stop). */
export function cancelDictation() {
  cancel();
}

/**
 * Voice mode hears when a recording starts ({ type: 'started', hands }) and what became of it:
 * { type: 'words', text, taskId, inTask, hands }, { type: 'failed', notice }, { type: 'cancelled' }
 * or { type: 'silence', nobody? }.
 */
export function onDictation(listener) {
  state.listener = typeof listener === 'function' ? listener : null;
}

// ---- Hooks ------------------------------------------------------------------------------

/** Shows the microphone only where dictation works: ScaleMax is connected (src/app.js updateSendEnabled). */
export function renderDictation(app) {
  const mic = $('#dictate-btn');
  if (!mic || !state.app) return;
  const works = Boolean(window.scalemaxAPI?.dictation && globalThis.navigator?.mediaDevices?.getUserMedia
    && typeof MediaRecorder === 'function' && app.provider?.kind === 'scalemax' && app.provider?.hasKey);
  if (mic.hidden === !works) return;
  mic.hidden = !works;
  if (!works) {
    cancel();
    dismiss();
  }
}

export function bindDictation(app) {
  const mic = $('#dictate-btn');
  if (!mic) return;
  state.app = app;
  mic.addEventListener('click', press);
  // Before the message box's own keys: Escape would stop a reply, Enter would send.
  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && ['asking', 'recording', 'writing'].includes(state.phase)) cancel();
    else if (event.key === 'Enter' && state.phase === 'recording' && event.target === $('#chat-input')
      && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) void finish();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  window.addEventListener?.('pagehide', () => { state.session += 1; release(); });
  document.addEventListener('scalemax:view', look);
  document.addEventListener('scalemax:tabs', look);
  renderDictation(app);
}
