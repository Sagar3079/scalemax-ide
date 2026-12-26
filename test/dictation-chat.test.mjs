// The microphone and its chat (src/dictation-ui.js): nothing is recorded that nobody sees, and what is
// said about one chat shows in no other.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
const add = (id, tag = 'div') => {
  const node = new FakeElement(tag);
  node.id = id;
  body.append(node);
  return node;
};
const view = add('view-chat');
view.classes.add('active');
const input = add('chat-input', 'textarea');
Object.assign(input, { setSelectionRange() {}, dispatchEvent() {} });
const mic = add('dictate-btn', 'button');
const bar = add('dictation-bar');
add('dictation-status');
const heard = {};
document.addEventListener = (type, listener) => { (heard[type] ||= []).push(listener); };
const tell = (type) => { for (const listener of heard[type] || []) listener({ type }); };

// A microphone that hears a second of sound.
const tracks = [];
let missing = false;
const speech = new Float32Array(16_000).fill(0.2);
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'en', mediaDevices: { getUserMedia: async () => {
  if (missing) throw Object.assign(new Error('none'), { name: 'NotFoundError' });
  const track = { stopped: false, stop() { this.stopped = true; }, addEventListener() {} };
  tracks.push(track);
  return { getTracks: () => [track] };
} } } });
globalThis.AudioContext = class { createAnalyser() { return { getFloatTimeDomainData() {} }; } createMediaStreamSource() { return { connect() {} }; } async resume() {} async close() {} };
globalThis.OfflineAudioContext = class { async decodeAudioData() { return { getChannelData: () => speech }; } };
globalThis.MediaRecorder = class {
  constructor() { this.state = 'inactive'; this.listeners = {}; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  start() { this.state = 'recording'; this.listeners.dataavailable({ data: { size: 1 } }); }
  stop() { this.state = 'inactive'; queueMicrotask(() => this.listeners.stop?.()); }
};
globalThis.Blob = class { async arrayBuffer() { return new ArrayBuffer(8); } };
let answer = async () => ({ ok: true, data: { text: 'ten blue chairs' } });
window.scalemaxAPI = { dictation: { arm: async () => ({ ok: true }), transcribe: (request) => answer(request), cancel: async () => ({ ok: true }) } };

const { bindDictation, dictationPhase, dismissDictation, startDictation } = await import('../src/dictation-ui.js');
const { draftOf } = await import('../src/drafts.js');
const app = {
  currentTaskId: 'a', tasks: [{ id: 'a', title: 'Shop' }, { id: 'b', title: 'Garden' }], provider: { kind: 'scalemax', hasKey: true }, toasts: [],
  showToast(text, options) { app.toasts.push([text, options]); }, updateSendEnabled() {},
  switchView(name) { view.classList.toggle('active', name === 'chat'); tell('scalemax:view'); },
};
bindDictation(app);
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const show = (id) => { app.currentTaskId = id; tell('scalemax:tabs'); };

test('its chat leaves the screen: the microphone stops, and the words are in that chat', async () => {
  mic.click();
  await settle();
  assert.equal(dictationPhase(), 'recording');
  assert.equal(bar.hidden, false);
  show('b');
  assert.equal(tracks.at(-1).stopped, true);
  assert.equal(bar.hidden, true, 'no line about it in the other chat');
  assert.deepEqual([mic.disabled, mic.title], [true, 'Writing down what you said in the other chat']);
  await settle();
  assert.equal(draftOf('a').text, 'ten blue chairs');
  assert.equal(input.value, '');
  assert.equal(app.toasts.pop()[0], 'Your words are in the message box of “Shop”.');
  assert.deepEqual([mic.disabled, mic.title, dictationPhase()], [false, 'Dictate', 'idle']);
});

test('Home and Settings are no place to listen unseen, either', async () => {
  startDictation();
  await settle();
  app.switchView('home');
  assert.equal(tracks.at(-1).stopped, true);
  await settle();
  assert.equal(input.value, 'ten blue chairs', 'in the box of its chat, which is behind the page');
  assert.equal(draftOf('b').text, 'ten blue chairs');
  // The talk keys on that page bring the chat up.
  startDictation();
  assert.equal(view.classList.contains('active'), true);
  await settle();
  // Before the microphone is on, leaving is enough.
  document.activeElement = body;
  app.switchView('home');
  await settle();
  input.value = '';
});

test('why it did not work is said in its own chat, until it is closed or Escape is pressed', async () => {
  app.switchView('chat');
  missing = true;
  mic.click();
  await settle();
  assert.match(bar.textContent, /No microphone was found/);
  show('a');
  assert.equal(bar.hidden, true);
  assert.equal(dismissDictation(), false, 'nothing to put away here');
  show('b');
  assert.match(bar.textContent, /No microphone was found/);
  assert.equal(dismissDictation(), true);
  assert.equal(bar.hidden, true);
  assert.equal(dismissDictation(), false);
  missing = false;
});

test('what could not be written down after the chat was left is said, with the way back; silence is not', async () => {
  answer = async () => ({ ok: false, error: { code: 'OFFLINE', message: 'No internet.' } });
  app.toasts.length = 0;
  mic.click();
  await settle();
  show('a');
  await settle();
  const [text, options] = app.toasts.pop();
  assert.equal(text, 'What you said in “Garden” could not be written down.');
  assert.equal(options.action.label, 'Open the chat');
  assert.equal(bar.hidden, true);
  show('b');
  assert.match(bar.textContent, /No internet\..*Try again/);
  dismissDictation();
  speech.fill(0);
  mic.click();
  await settle();
  show('a');
  await settle();
  assert.deepEqual([app.toasts, dictationPhase()], [[], 'idle']);
  speech.fill(0.2);
});

test('a chat deleted while its words are written down takes them with it', async () => {
  let give;
  answer = () => new Promise((resolve) => { give = () => resolve({ ok: true, data: { text: 'secret' } }); });
  input.value = '';
  mic.click();
  await settle();
  app.tasks = app.tasks.filter((task) => task.id !== 'a');
  show('b');
  await settle();
  give();
  await settle();
  assert.equal(input.value, '');
});
