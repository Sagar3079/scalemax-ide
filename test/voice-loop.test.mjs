import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

// Voice mode's loop (src/voice-ui.js) and dictation's hands-free recording (src/dictation-ui.js),
// run together without a browser: the page is the stand-in DOM of test/picture-dom.mjs; the
// microphone, the recorder, Web Audio, the clock and the bridge to main are small fakes below.
// The clock moves only when a test says so (advance), one recording tick (90 ms) at a time.

const body = installDom();

// ---- Events on the window and the document ------------------------------------------------

function bus() {
  const listeners = {};
  return {
    add: (type, listener) => { (listeners[type] ||= []).push(listener); },
    remove: (type, listener) => { listeners[type] = (listeners[type] || []).filter((each) => each !== listener); },
    fire(event) {
      for (const listener of [...(listeners[event.type] || [])]) listener(event);
      return !event.defaultPrevented;
    },
  };
}
const windowEvents = bus();
globalThis.addEventListener = windowEvents.add;
globalThis.removeEventListener = windowEvents.remove;
globalThis.dispatchEvent = windowEvents.fire;
const documentEvents = bus();
document.addEventListener = documentEvents.add;
document.removeEventListener = documentEvents.remove;

/** A key pressed in the page (push-to-talk, Escape). */
function key(type, fields = {}) {
  const event = {
    type, key: '', code: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false,
    defaultPrevented: false, target: document.body, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...fields,
  };
  documentEvents.fire(event);
  return event;
}
const pushToTalk = (type) => key(type, { key: ' ', code: 'Space', metaKey: type === 'keydown', shiftKey: type === 'keydown' });

// ---- The page ------------------------------------------------------------------------------

function add(tag, id) {
  const node = new FakeElement(tag);
  node.setAttribute('id', id);
  body.append(node);
  return node;
}
const speakerButton = add('button', 'read-aloud-btn');
const modeButton = add('button', 'voice-mode-btn');
const voiceBar = add('div', 'voice-bar');
add('div', 'voice-status');
add('button', 'dictate-btn');
const dictationBar = add('div', 'dictation-bar');
add('div', 'dictation-status');
const input = add('textarea', 'chat-input');
Object.assign(input, {
  selectionStart: 0,
  selectionEnd: 0,
  setSelectionRange(from, to) { this.selectionStart = from; this.selectionEnd = to; },
  dispatchEvent: () => true,
});

/** The buttons of the strip above the message box, by their words. */
function stripButton(bar, words) {
  return bar.querySelectorAll('button').find((node) => node.textContent === words) || null;
}
const stripText = () => voiceBar.querySelector('.voice-bar-text')?.textContent || '';

// ---- Clock, microphone, recorder, sound --------------------------------------------------------

const clock = { now: 0 };
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock.now }, configurable: true, writable: true });
const intervals = new Map();
let nextInterval = 1;
globalThis.setInterval = (run) => { const id = nextInterval; nextInterval += 1; intervals.set(id, run); return id; };
globalThis.clearInterval = (id) => { intervals.delete(id); };

const flush = async (rounds = 8) => { for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** Moves the clock on by `ms`, one recording tick at a time. */
async function advance(ms) {
  for (let spent = 0; spent < ms; spent += 90) {
    clock.now += 90;
    for (const run of [...intervals.values()]) run();
    await flush(2);
  }
  await flush();
}

const sound = { level: 0, sources: [], recorders: [] };
class FakeSource {
  constructor() { this.listeners = []; this.started = false; this.stopped = false; }
  connect() {}
  addEventListener(type, listener) { if (type === 'ended') this.listeners.push(listener); }
  start() { this.started = true; }
  stop() { this.stopped = true; queueMicrotask(() => this.end()); }
  end() { const listeners = this.listeners; this.listeners = []; for (const listener of listeners) listener(); }
}
globalThis.AudioContext = class {
  constructor() { this.state = 'running'; this.destination = {}; }
  resume() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
  createAnalyser() { return { fftSize: 1024, getFloatTimeDomainData: (samples) => samples.fill(sound.level) }; }
  createMediaStreamSource() { return { connect() {} }; }
  async decodeAudioData() { return { duration: 1 }; }
  createBufferSource() { const source = new FakeSource(); sound.sources.push(source); return source; }
};
globalThis.OfflineAudioContext = class {
  async decodeAudioData() { return { getChannelData: () => new Float32Array(16_000).fill(0.1) }; }
};
globalThis.MediaRecorder = class {
  constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; this.listeners = {}; sound.recorders.push(this); }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  start() { this.state = 'recording'; }
  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    queueMicrotask(() => {
      for (const listener of this.listeners.dataavailable || []) listener({ data: new Blob([new Uint8Array([1, 2, 3])]) });
      for (const listener of this.listeners.stop || []) listener({});
    });
  }
};
const microphone = { open: 0 };
Object.defineProperty(globalThis, 'navigator', {
  value: {
    language: 'en-GB',
    platform: 'MacIntel',
    mediaDevices: {
      getUserMedia: async () => {
        microphone.open += 1;
        const track = { stop() { microphone.open -= 1; }, addEventListener() {} };
        return { getTracks: () => [track] };
      },
    },
  },
  configurable: true,
  writable: true,
});

/** The current playing part ends, as if it was heard to the end. */
async function partHeard() {
  await flush();
  const source = sound.sources.findLast((each) => each.started && !each.stopped);
  assert.ok(source, 'a part is playing');
  source.end();
  await flush();
}
const playing = () => sound.sources.some((each) => each.started && !each.stopped && each.listeners.length > 0);

// ---- The bridge to main ----------------------------------------------------------------------

const bridge = {
  transcript: 'Please tidy the readme file',
  transcribed: [],
  spoken: [],
  cancelled: [],
  speak: null,
  status: { ok: true, data: { available: true } },
  statusAsked: 0,
};
const sayBack = () => ({ ok: true, data: { audio: new Uint8Array([1, 2, 3, 4]), mime: 'audio/mpeg' } });
window.scalemaxAPI = {
  dictation: {
    arm: async () => ({ ok: true }),
    transcribe: async (request) => {
      bridge.transcribed.push(request);
      const text = typeof bridge.transcript === 'function' ? bridge.transcript() : bridge.transcript;
      return text && typeof text === 'object' ? text : { ok: true, data: { text } };
    },
    cancel: async () => ({ ok: true }),
    open: async () => ({ ok: true, data: { opened: true } }),
  },
  voice: {
    speak: async (request) => {
      bridge.spoken.push(request);
      return (bridge.speak || sayBack)(request);
    },
    cancel: async (id) => { bridge.cancelled.push(id); return { ok: true, data: { cancelled: true } }; },
    voices: async () => ({ ok: true, data: { voices: [] } }),
    preview: async () => ({ ok: false }),
    status: async () => { bridge.statusAsked += 1; return bridge.status; },
  },
};

// ---- The app -----------------------------------------------------------------------------------

const app = {
  settings: { composerMode: 'chat', voiceAutoSend: false, voiceReadAloud: false, permission: 'basic' },
  provider: { kind: 'scalemax', hasKey: true },
  currentTaskId: 'A',
  tasks: [{ id: 'A', title: 'First' }, { id: 'B', title: 'Second' }],
  replies: new Set(),
  sent: [],
  toasts: [],
  topUps: [],
  sendResult: true,
  async persist() {},
  showToast(text) { this.toasts.push(text); },
  async topUp(options) { this.topUps.push(options); },
  // As src/app.js: a sent message's reply runs, and handleSend resolves once it has ended (after
  // 'scalemax:reply-ended'); replyEnded below ends it.
  async handleSend() {
    if (!this.sendResult) return false;
    const taskId = this.currentTaskId;
    this.sent.push({ taskId, text: input.value });
    input.value = '';
    this.replies.add(taskId);
    return new Promise((resolve) => { running.set(taskId, resolve); });
  },
};
const running = new Map();

const { bindDictation, dictationPhase, renderDictation } = await import('../src/dictation-ui.js');
const voice = await import('../src/voice-ui.js');
bindDictation(app);
voice.bindVoice(app);
await flush();

/** Back to the start: voice mode off, nothing recording or playing, nothing said. */
async function reset() {
  await voice.setVoiceMode(false);
  voice.stopSpeaking({ quiet: true });
  stripButton(voiceBar, 'Close')?.click();
  dictationBar.querySelector('.dictation-close')?.click();
  Object.assign(app.settings, { composerMode: 'chat', voiceAutoSend: false, voiceReadAloud: false, permission: 'basic', bypassConsent: false });
  Object.assign(app, { currentTaskId: 'A', sent: [], toasts: [], topUps: [], sendResult: true });
  app.provider = { kind: 'scalemax', hasKey: true };
  app.replies.clear();
  for (const done of running.values()) done(false);
  running.clear();
  Object.assign(bridge, {
    transcript: 'Please tidy the readme file', transcribed: [], spoken: [], cancelled: [], speak: null, status: { ok: true, data: { available: true } },
  });
  if (speakerButton.getAttribute('aria-checked') === 'true') speakerButton.click();
  input.value = '';
  sound.level = 0;
  // ScaleMax Voice is switched on again (an earlier test may have said it is not).
  await reconnect({ ok: true, data: { available: true } });
}

/** Talks for a moment and then stops, as a person does. */
async function talk(ms = 600) {
  sound.level = 0.2;
  await advance(ms);
  sound.level = 0;
  await advance(1500);
}

/** The answer of a task ends (src/app.js sends this after every reply). */
async function replyEnded(taskId, text = 'Done. The readme is tidy now.', { ok = true, cancelled = false } = {}) {
  app.replies.delete(taskId);
  window.dispatchEvent(new CustomEvent('scalemax:reply-ended', { detail: { taskId, ok, cancelled, text } }));
  running.get(taskId)?.(true);
  running.delete(taskId);
  await flush();
}

async function voiceModeOn() {
  modeButton.click();
  await flush();
}

// ---- Top up --------------------------------------------------------------------------------------

test('voice mode\'s Top up asks for the Voice credits page, not the token page', async () => {
  await reset();
  await voiceModeOn();
  await talk();
  assert.equal(app.sent.length, 1);
  bridge.speak = () => ({ ok: false, error: { code: 'NO_CREDITS', message: 'You are out of voice characters. Top up to keep hearing answers.' } });
  await replyEnded('A');
  assert.match(stripText(), /out of voice characters/);
  stripButton(voiceBar, 'Add credit').click();
  assert.deepEqual(app.topUps, [{ next: '/voice/credits' }]);
});

test('dictation\'s Top up asks for the Voice credits page too', async () => {
  await reset();
  bridge.transcript = () => ({ ok: false, error: { code: 'NO_MINUTES', message: 'You are out of transcription minutes.' } });
  assert.equal(pushToTalk('keydown').defaultPrevented, true);
  await advance(900);
  pushToTalk('keyup');
  await flush();
  assert.equal(dictationPhase(), 'failed');
  stripButton(dictationBar, 'Add credit').click();
  assert.deepEqual(app.topUps, [{ next: '/voice/credits' }]);
});

// ---- An answer never plays while the microphone is open -----------------------------------------

test('listening in another task forgets the answer it waited for: that answer is not read into the microphone', async () => {
  await reset();
  await voiceModeOn();
  await talk();
  assert.deepEqual(app.sent.map((each) => each.taskId), ['A']);
  assert.equal(modeButton.getAttribute('aria-checked'), 'true');
  // The user moves to task B and talks there while A's answer is still being written.
  app.currentTaskId = 'B';
  pushToTalk('keydown');
  await flush();
  assert.equal(dictationPhase(), 'recording');
  await replyEnded('A');
  assert.equal(bridge.spoken.length, 0, 'A\'s answer is not read aloud while B\'s recording is open');
  assert.equal(playing(), false);
  assert.equal(dictationPhase(), 'recording');
  bridge.transcript = 'And now the changelog please';
  await talk();
  assert.deepEqual(app.sent.map((each) => [each.taskId, each.text]), [['A', 'Please tidy the readme file'], ['B', 'And now the changelog please']]);
  assert.equal(bridge.spoken.length, 0);
  await replyEnded('B');
  assert.equal(bridge.spoken.length, 1, 'B\'s own answer is read');
});

test('the microphone button pressed while voice mode waits: the answer is not read into that recording', async () => {
  await reset();
  await voiceModeOn();
  await talk();
  body.querySelector('#dictate-btn').click();
  await flush();
  assert.equal(dictationPhase(), 'recording');
  await replyEnded('A');
  assert.equal(bridge.spoken.length, 0);
  assert.equal(playing(), false);
  assert.equal(dictationPhase(), 'recording');
});

test('read aloud waits for nobody: an answer that ends while you dictate stays on screen', async () => {
  await reset();
  speakerButton.click();
  pushToTalk('keydown');
  await flush();
  assert.equal(dictationPhase(), 'recording');
  await replyEnded('A');
  assert.equal(bridge.spoken.length, 0);
  assert.equal(playing(), false);
});

test('starting to dictate stops an answer being read aloud', async () => {
  await reset();
  speakerButton.click();
  await replyEnded('A', 'One sentence here. Another sentence there.');
  await flush();
  assert.equal(playing(), true);
  body.querySelector('#dictate-btn').click();
  await flush();
  assert.equal(playing(), false, 'talking over the voice stops it, from the button too');
  assert.equal(dictationPhase(), 'recording');
});

// ---- Nobody at the computer ----------------------------------------------------------------------

/** One hands-free turn: talk, the words go, the answer ends and is read, voice mode listens again. */
async function turn(taskId = 'A') {
  await talk();
  await replyEnded(taskId);
  await partHeard();
}

test('after five answers with nobody at the keyboard or mouse, voice mode asks before it sends again', async () => {
  await reset();
  await voiceModeOn();
  for (let count = 0; count < 5; count += 1) await turn();
  assert.equal(app.sent.length, 5);
  assert.equal(dictationPhase(), 'recording', 'it listened again');
  bridge.transcript = 'Delete the old branch';
  await talk();
  assert.equal(app.sent.length, 5, 'the sixth is not sent by itself');
  assert.equal(input.value, 'Delete the old branch');
  assert.match(stripText(), /still there/i);
  assert.ok(stripButton(voiceBar, 'Listen'), 'it waits for Listen');
  assert.equal(dictationPhase(), 'idle');
  // A person pressed Listen: it goes on, five more.
  stripButton(voiceBar, 'Listen').click();
  await flush();
  assert.equal(dictationPhase(), 'recording');
});

test('a key or a click counts as someone there', async () => {
  await reset();
  await voiceModeOn();
  for (let count = 0; count < 4; count += 1) await turn();
  documentEvents.fire({ type: 'pointerdown', target: document.body });
  for (let count = 0; count < 4; count += 1) await turn();
  assert.equal(app.sent.length, 8);
  key('keydown', { key: 'a', code: 'KeyA' });
  await turn();
  assert.equal(app.sent.length, 9);
});

test('ten minutes with nobody at the keyboard or mouse: voice mode asks too', async () => {
  await reset();
  await voiceModeOn();
  await talk();
  clock.now += 10 * 60_000;
  await replyEnded('A');
  await partHeard();
  await talk();
  assert.equal(app.sent.length, 1);
  assert.match(stripText(), /still there/i);
});

test('with Bypass permissions, voice mode never sends by itself: the words wait for a tap', async () => {
  await reset();
  Object.assign(app.settings, { permission: 'bypass', bypassConsent: true });
  await voiceModeOn();
  await talk();
  assert.equal(app.sent.length, 0);
  assert.equal(input.value, 'Please tidy the readme file');
  assert.match(stripText(), /never asks/);
  assert.ok(stripButton(voiceBar, 'Listen'));
  assert.equal(dictationPhase(), 'idle', 'the microphone is shut');
});

test('Bypass without its consent is Basic: hands-free sends', async () => {
  await reset();
  Object.assign(app.settings, { permission: 'bypass', bypassConsent: false });
  await voiceModeOn();
  await talk();
  assert.equal(app.sent.length, 1);
});

test('"Thank you." and "you" heard in a quiet room are nothing: not written, not sent, listened again', async () => {
  await reset();
  await voiceModeOn();
  for (const heard of ['Thank you.', 'you', '[Music]']) {
    bridge.transcript = heard;
    await talk();
    assert.equal(app.sent.length, 0, heard);
    assert.equal(input.value, '', heard);
  }
  assert.match(stripText(), /No words were heard/, 'three in a row: it waits for Listen');
  assert.equal(dictationPhase(), 'idle');
});

test('one word alone is not sent by itself: it waits in the message box for a tap', async () => {
  await reset();
  await voiceModeOn();
  bridge.transcript = 'Yes.';
  await talk();
  assert.equal(app.sent.length, 0);
  assert.equal(input.value, 'Yes.');
  assert.match(stripText(), /message box/);
  assert.ok(stripButton(voiceBar, 'Listen'));
});

test('push-to-talk with "Send what I say at once" still sends one word: a person held the keys', async () => {
  await reset();
  app.settings.voiceAutoSend = true;
  bridge.transcript = 'Yes.';
  pushToTalk('keydown');
  await advance(900);
  pushToTalk('keyup');
  await flush();
  assert.deepEqual(app.sent.map((each) => each.text), ['Yes.']);
});

// ---- Only where ScaleMax Voice is switched on ----------------------------------------------------

/** A new provider: voice asks main again whether ScaleMax Voice is there. */
async function reconnect(status) {
  bridge.status = status;
  app.provider = { kind: 'custom', hasKey: true };
  voice.renderVoice(app);
  app.provider = { kind: 'scalemax', hasKey: true };
  voice.renderVoice(app);
  await flush();
}

test('the speaker and voice mode show only once main says ScaleMax Voice is switched on', async () => {
  await reset();
  await reconnect({ ok: true, data: { available: false } });
  assert.equal(speakerButton.hidden, true);
  assert.equal(modeButton.hidden, true);
  pushToTalk('keydown');
  await flush();
  assert.equal(dictationPhase(), 'idle', 'no push-to-talk either');
  await reconnect({ ok: false, error: { code: 'OFFLINE', message: 'No.' } });
  assert.equal(speakerButton.hidden, true, 'not known yet: hidden');
  await reconnect({ ok: true, data: { available: true } });
  assert.equal(speakerButton.hidden, false);
  assert.equal(modeButton.hidden, false);
});

test('an answer the gateway cannot read (no ScaleMax Voice there) hides voice and stops the loop', async () => {
  await reset();
  await reconnect({ ok: true, data: { available: true } });
  await voiceModeOn();
  await talk();
  bridge.speak = () => ({ ok: false, error: { code: 'NOT_AVAILABLE', message: 'ScaleMax Voice is not ready yet. Answers stay on screen until it is.' } });
  await replyEnded('A');
  assert.equal(speakerButton.hidden, true);
  assert.equal(modeButton.hidden, true);
  assert.equal(dictationPhase(), 'idle', 'it does not listen again');
  assert.match(voiceBar.textContent, /not ready yet/);
  await replyEnded('A');
  assert.equal(bridge.spoken.length, 1, 'nothing more is asked of it');
});

// ---- The loop, step by step -------------------------------------------------------------------

test('a hands-free turn: listen, end on a pause, send, wait, read in parts (the next asked for while one plays), listen again', async () => {
  await reset();
  await voiceModeOn();
  assert.equal(voiceBar.dataset.loop, 'listening');
  assert.equal(dictationPhase(), 'recording');
  assert.equal(microphone.open, 1);
  sound.level = 0.2;
  await advance(600);
  sound.level = 0;
  await advance(1200);
  assert.equal(dictationPhase(), 'recording', 'a short pause is not the end');
  await advance(400);
  assert.equal(bridge.transcribed.length, 1, 'about 1.4 s of quiet after words ends it');
  assert.equal(microphone.open, 0, 'the microphone is let go');
  assert.deepEqual(app.sent.map((each) => each.text), ['Please tidy the readme file']);
  assert.equal(voiceBar.dataset.loop, 'waiting');
  const sentence = `${'This sentence is a little over a hundred and fifty characters long, so that the answer has to be read in more than one part. '.repeat(1).trim()}`;
  await replyEnded('A', [sentence, sentence, sentence].join(' '));
  assert.equal(voiceBar.dataset.loop, 'speaking');
  await flush();
  assert.equal(bridge.spoken.length, 2, 'the second part is asked for while the first plays');
  assert.ok(bridge.spoken[0].text.length <= 220);
  assert.equal(playing(), true);
  await partHeard();
  assert.equal(voiceBar.dataset.loop, 'speaking');
  await partHeard();
  assert.equal(voiceBar.dataset.loop, 'listening', 'then it listens again');
  assert.equal(dictationPhase(), 'recording');
});

test('three recordings in a row without words: voice mode waits for Listen', async () => {
  await reset();
  bridge.transcript = '';
  await voiceModeOn();
  await talk();
  await talk();
  assert.equal(dictationPhase(), 'recording', 'twice: it listens again');
  await talk();
  assert.equal(dictationPhase(), 'idle');
  assert.match(stripText(), /No words were heard/);
  assert.equal(bridge.transcribed.length, 3);
  assert.equal(app.sent.length, 0);
});

test('nobody speaks for 15 seconds: the microphone is let go without writing anything down', async () => {
  await reset();
  await voiceModeOn();
  await advance(14_000);
  assert.equal(dictationPhase(), 'recording');
  await advance(1100);
  assert.equal(dictationPhase(), 'idle');
  assert.equal(microphone.open, 0);
  assert.equal(bridge.transcribed.length, 0, 'nothing was sent to be written down');
  assert.match(stripText(), /Nothing was heard/);
  assert.ok(stripButton(voiceBar, 'Listen'));
});

test('hands-free talk is cut at two minutes and written down', async () => {
  await reset();
  await voiceModeOn();
  sound.level = 0.2;
  await advance(119_000);
  assert.equal(bridge.transcribed.length, 0);
  await advance(1100);
  assert.equal(bridge.transcribed.length, 1);
  sound.level = 0;
});

test('push-to-talk tapped (not held) listens until the next tap: a pause does not end it', async () => {
  await reset();
  pushToTalk('keydown');
  await advance(90);
  pushToTalk('keyup');
  await talk();
  await advance(5000);
  assert.equal(dictationPhase(), 'recording');
  pushToTalk('keydown');
  await flush();
  assert.equal(bridge.transcribed.length, 1);
  assert.equal(input.value, 'Please tidy the readme file');
  assert.equal(app.sent.length, 0, '"Send what I say at once" is off');
});

test('words that could not be sent wait in the message box, and voice mode waits for Send or Listen', async () => {
  await reset();
  app.sendResult = false;
  await voiceModeOn();
  await talk();
  assert.equal(app.sent.length, 0);
  assert.equal(input.value, 'Please tidy the readme file');
  assert.match(stripText(), /message box/);
  assert.ok(stripButton(voiceBar, 'Listen'));
  assert.equal(dictationPhase(), 'idle');
});

test('an answer that ended early or was stopped is not read, and voice mode waits', async () => {
  await reset();
  await voiceModeOn();
  await talk();
  await replyEnded('A', '', { ok: false });
  assert.match(stripText(), /ended early/);
  assert.equal(bridge.spoken.length, 0);
  stripButton(voiceBar, 'Listen').click();
  await flush();
  await talk();
  await replyEnded('A', '', { ok: false, cancelled: true });
  assert.match(stripText(), /was stopped/);
});

test('out of voice characters: Top up is offered, nothing more is read, and the microphone stays shut', async () => {
  await reset();
  await voiceModeOn();
  await talk();
  bridge.speak = () => ({ ok: false, error: { code: 'NO_CREDITS', message: 'You are out of voice characters. Top up to keep hearing answers.' } });
  await replyEnded('A');
  assert.ok(stripButton(voiceBar, 'Add credit'));
  assert.ok(stripButton(voiceBar, 'Listen'), 'it waits');
  assert.equal(dictationPhase(), 'idle');
  assert.equal(microphone.open, 0);
  assert.equal(playing(), false);
});

test('Stop and Turn off cancel the parts already asked for', async () => {
  await reset();
  bridge.speak = () => new Promise(() => {});
  await voiceModeOn();
  await talk();
  await replyEnded('A');
  assert.equal(bridge.spoken.length, 1);
  stripButton(voiceBar, 'Stop').click();
  await flush();
  assert.deepEqual(bridge.cancelled, [bridge.spoken[0].id]);
  assert.match(stripText(), /Stopped/);
  stripButton(voiceBar, 'Listen').click();
  await flush();
  await talk();
  await replyEnded('A');
  assert.equal(bridge.spoken.length, 2);
  stripButton(voiceBar, 'Turn off').click();
  await flush();
  assert.deepEqual(bridge.cancelled, [bridge.spoken[0].id, bridge.spoken[1].id]);
  assert.equal(modeButton.getAttribute('aria-checked'), 'false');
  assert.equal(app.settings.composerMode, 'chat');
});

test('Escape while listening throws the recording away and waits for Listen', async () => {
  await reset();
  await voiceModeOn();
  sound.level = 0.2;
  await advance(300);
  key('keydown', { key: 'Escape' });
  await flush();
  sound.level = 0;
  assert.equal(dictationPhase(), 'idle');
  assert.equal(microphone.open, 0);
  assert.equal(bridge.transcribed.length, 0);
  assert.match(stripText(), /Stopped/);
});
