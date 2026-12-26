/**
 * Voice mode in the message box, with the user's ScaleMax key:
 *   - push-to-talk: hold the keys (⌘⇧Space on a Mac, Ctrl+Space elsewhere; Settings > Voice) and
 *     talk, let go and the words land in the message box (a short tap listens until the next one);
 *     "Send what I say at once" sends them too. The microphone button does the same with a click
 *     (src/dictation-ui.js records and writes the words down).
 *   - read aloud: the speaker beside the microphone reads each finished answer of the task on
 *     screen, cleaned of code and Markdown and cut at about 1,500 characters (src/voice.mjs);
 *     the sound comes from main as bytes (lib/voice.cjs), part by part, the next part asked for
 *     while one plays. Stop (or Escape) ends it.
 *   - hands-free (composerMode 'voice'): listen, write it down, send, read the answer aloud,
 *     listen again; the strip above the message box says what it is doing, with Stop always there.
 *     It never opens the microphone by itself after a start of the app: it waits for Listen.
 *   - Settings > Voice: the voice (and a sample of it), its speed, sending at once, reading
 *     aloud from the start, and the push-to-talk keys.
 * The speaker, voice mode and push-to-talk show only once main says the gateway has ScaleMax Voice
 * switched on (lib/voice.cjs status); an answer refused for that reason hides them again.
 * Nothing names who makes the voices: ScaleMax Voice and ScaleMax Transcribe are ScaleMax's own.
 */
import {
  cancelDictation, dictationPhase, finishDictation, onDictation, startDictation,
} from './dictation-ui.js';
import { chatPermission, mediaMode, renderModelButton, setMaking } from './composer-ui.js';
import { DEFAULT_VOICE_ID } from './voice-settings.mjs';
import {
  PTT_SHORTCUTS, VOICE_SPEEDS, VOICE_TOP_UP, handsFreeWords, pttChoices, pttLabel, pttMatches, pttReleased, speakableAnswer, speechParts, speedLabel,
  voiceNotice,
} from './voice.mjs';

const $ = (selector) => document.querySelector(selector);
// A press of the push-to-talk keys shorter than this is a tap: it listens until the next tap.
const TAP_MS = 350;
// Hands-free: after this many recordings in a row with no words in them, it waits for Listen
// (each one is written down, and a noisy room should not keep paying for nothing).
const EMPTY_RUNS = 3;
// Whether ScaleMax Voice is switched on: not known (main could not ask) is asked again after
// RETRY_MS, "no" after RECHECK_MS (it is switched on at the gateway, not in the app).
const RETRY_MS = 30_000;
const RECHECK_MS = 10 * 60_000;

const LOOP_TEXT = {
  paused: 'Voice mode is on. Press Listen when you are ready.',
  listening: 'Listening… stop talking for a moment when you are done.',
  waiting: 'Sent. Waiting for the answer…',
  speaking: 'Reading the answer aloud',
};

// Hands-free heard words it does not send by itself (src/voice.mjs handsFreeWords): they wait in
// the message box, and voice mode waits for Send or Listen.
const HELD_TEXT = {
  filler: 'Your words are in the message box. Press Send, or Listen to go on.',
  short: 'Your words are in the message box. Press Send, or Listen to go on.',
  bypass: 'ScaleMax never asks before it acts now, so voice mode does not send by itself. Your words are in the message box: press Send.',
  unattended: 'Are you still there? Your words are in the message box. Press Send, or Listen to go on.',
};

const state = {
  app: null,
  readAloud: false,
  // Answers waiting to be read: { taskId, parts }.
  queue: [],
  // The answer being read: { item, source, requests: Set }.
  speaking: null,
  session: 0,
  context: null,
  // Hands-free: 'off' | 'paused' | 'listening' | 'waiting' | 'speaking'.
  loop: 'off',
  waitingTask: '',
  pausedText: '',
  emptyRuns: 0,
  // Hands-free answers sent since the last key or click, and when that was (performance.now()).
  attention: { turns: 0, at: 0 },
  ptt: { down: false, at: 0 },
  notice: null,
  voices: null,
  standardVoice: '',
  voicesState: 'idle',
  previewing: null,
  lastAvailable: null,
  // Main's answer to "is ScaleMax Voice switched on": 'unknown' | 'checking' | 'yes' | 'no'.
  capability: { state: 'unknown', at: -Infinity },
  lastUsable: null,
};

// ---- Small DOM helpers -----------------------------------------------------------------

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

function say(text) {
  const live = $('#voice-status');
  if (live) live.textContent = text;
}

function isMac() {
  const app = state.app;
  if (typeof app?.isMac === 'function') return app.isMac();
  return /Mac/i.test(globalThis.navigator?.platform || '');
}

/** Voice could work here: the desktop app, ScaleMax connected with a key. */
function usable(app = state.app) {
  return Boolean(window.scalemaxAPI?.voice && window.scalemaxAPI?.dictation && app?.provider?.kind === 'scalemax' && app?.provider?.hasKey);
}

/** Voice works here: it could, and main said the gateway has ScaleMax Voice switched on. */
function available(app = state.app) {
  return usable(app) && state.capability.state === 'yes';
}

/** Whether the speaker, voice mode and the push-to-talk keys are offered (src/app.js shortcut list). */
export function voiceReady() {
  return available();
}

/** Asks main whether ScaleMax Voice is switched on, then draws the buttons again. */
async function checkVoice({ fresh = false } = {}) {
  const api = window.scalemaxAPI?.voice;
  const asked = { state: 'checking', at: performance.now() };
  state.capability = asked;
  const result = typeof api?.status === 'function' ? await api.status({ fresh }).catch(() => null) : null;
  // A newer question (another provider or key) was asked meanwhile: its answer counts.
  if (state.capability !== asked) return;
  const answer = result?.ok ? (result.data?.available === true ? 'yes' : 'no') : 'unknown';
  state.capability = { state: answer, at: performance.now() };
  if (state.app) renderVoice(state.app);
}

/** The gateway refused ScaleMax Voice for a speech request: voice hides, and says why once. */
function voiceMissing(notice) {
  state.capability = { state: 'no', at: performance.now() };
  if (state.loop !== 'off') {
    state.loop = 'off';
    state.waitingTask = '';
    if (dictating()) cancelDictation();
  }
  stopSpeaking({ quiet: true });
  showNotice(notice);
  if (state.app) renderVoice(state.app);
}

function settings() {
  return state.app?.settings || {};
}

/** The microphone is open, or what it heard is being written down. */
function dictating() {
  return ['asking', 'recording', 'writing'].includes(dictationPhase());
}

// ---- Sound -------------------------------------------------------------------------------

/** The page's one AudioContext, woken by a click or a key (the system may keep it asleep before). */
function audioContext() {
  if (!state.context && typeof AudioContext === 'function') state.context = new AudioContext();
  if (state.context?.state === 'suspended') void state.context.resume().catch(() => {});
  return state.context;
}

/** Plays MP3 or WAV bytes; resolves true when they were heard to the end, false when stopped. */
async function playBytes(bytes, session, onSource) {
  const context = audioContext();
  if (!context || !bytes?.byteLength) return false;
  const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const buffer = await context.decodeAudioData(data);
  if (state.session !== session) return false;
  return new Promise((resolve) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.addEventListener('ended', () => resolve(state.session === session), { once: true });
    onSource(source);
    source.start();
  });
}

function requestId() {
  return `v-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Asks main for one part of an answer as sound. */
function fetchPart(text) {
  const id = requestId();
  state.speaking?.requests.add(id);
  const promise = window.scalemaxAPI.voice.speak({ id, text, voice: settings().voiceId || '', speed: settings().voiceSpeed || 1 })
    .catch(() => ({ ok: false, error: { message: 'Voice did not work. Try again.' } }));
  return promise.finally(() => state.speaking?.requests.delete(id));
}

/** Reads the next answer in the queue, part by part, the next part asked for while one plays. */
async function playNext() {
  const item = state.queue.shift();
  if (!item) {
    state.speaking = null;
    render();
    queueEmpty();
    return;
  }
  const session = state.session;
  state.speaking = { item, source: null, requests: new Set() };
  render();
  say('Reading the answer aloud.');
  // One voice at a time: a message's own "Read aloud" (the computer's voice) stops.
  window.dispatchEvent(new CustomEvent('scalemax:voice-reading'));
  let pending = fetchPart(item.parts[0]);
  for (let index = 0; index < item.parts.length; index += 1) {
    const result = await pending;
    if (state.session !== session) return;
    if (!result?.ok) {
      if (result?.error?.code === 'NOT_AVAILABLE') {
        voiceMissing(voiceNotice(result.error));
        return;
      }
      stopSpeaking({ quiet: true });
      showNotice(voiceNotice(result?.error));
      if (state.loop === 'speaking') pause('');
      return;
    }
    pending = index + 1 < item.parts.length ? fetchPart(item.parts[index + 1]) : null;
    let heard = false;
    try {
      heard = await playBytes(result.data?.audio, session, (source) => { if (state.speaking) state.speaking.source = source; });
    } catch {
      heard = false;
    }
    if (state.session !== session) return;
    if (!heard) {
      stopSpeaking({ quiet: true });
      showNotice({ text: 'This answer could not be played. Try again.' });
      if (state.loop === 'speaking') pause('');
      return;
    }
  }
  if (state.session === session) void playNext();
}

/**
 * Reads an answer aloud (after the ones already waiting). False when there was nothing to read,
 * or while the microphone is open: the voice would be recorded, so the answer stays on screen.
 */
export function speakAnswer(taskId, text) {
  if (!available() || dictating()) return false;
  const spoken = speakableAnswer(text);
  if (!spoken) return false;
  state.queue.push({ taskId, parts: speechParts(spoken) });
  if (!state.speaking) void playNext();
  return true;
}

/** Stops reading aloud: the part playing, the parts asked for, and the answers waiting. */
export function stopSpeaking({ quiet = false } = {}) {
  const speaking = state.speaking;
  state.session += 1;
  state.queue = [];
  state.speaking = null;
  if (speaking) {
    try { speaking.source?.stop(); } catch { /* already over */ }
    for (const id of speaking.requests) void window.scalemaxAPI?.voice?.cancel?.(id);
  }
  if (!quiet && speaking) say('Stopped reading aloud.');
  render();
}

function queueEmpty() {
  if (state.loop === 'speaking') listen();
}

// ---- Hands-free --------------------------------------------------------------------------

/** Someone pressed a key or clicked: hands-free may send by itself again. */
function noteAttention() {
  state.attention = { turns: 0, at: performance.now() };
}

function setLoop(loop) {
  state.loop = loop;
  render();
}

function pause(text = LOOP_TEXT.paused) {
  state.waitingTask = '';
  state.pausedText = text || LOOP_TEXT.paused;
  setLoop('paused');
}

/** Hands-free: opens the microphone (the user turned voice mode on, or pressed Listen). */
function listen() {
  if (state.loop === 'off' || !available()) return;
  // Behind Home or Settings nobody sees that it listens.
  if ($('#view-chat')?.classList?.contains('active') === false) {
    pause();
    return;
  }
  state.notice = null;
  if (state.app?.replies?.has?.(state.app.currentTaskId)) {
    state.waitingTask = state.app.currentTaskId;
    setLoop('waiting');
    return;
  }
  if (state.loop === 'paused') state.emptyRuns = 0;
  if (!startDictation({ hands: true })) {
    pause('The microphone is not ready. Press Listen to try again.');
    return;
  }
  // Listening here and now: an answer still running elsewhere is not read into this recording.
  state.waitingTask = '';
  setLoop('listening');
  say('Listening.');
}

/** The composer's mode, saved, and the parts of the page that follow it told. */
async function useComposerMode(mode) {
  const app = state.app;
  if (!app || app.settings.composerMode === mode) return;
  app.settings.composerMode = mode;
  await app.persist?.('settings');
  window.dispatchEvent(new CustomEvent('scalemax:composer-mode'));
  renderModelButton(app);
}

/** Turns hands-free voice mode on (it starts listening) or off (everything stops). */
export async function setVoiceMode(on) {
  const app = state.app;
  if (!app) return;
  if (on) {
    if (!available()) {
      app.showToast?.('Voice mode needs your ScaleMax key. Add it in Settings.');
      return;
    }
    audioContext();
    noteAttention();
    // What is said goes to the chat model: a box that makes pictures is a chat again.
    if (mediaMode(app)) setMaking(app, '');
    await useComposerMode('voice');
    state.loop = 'paused';
    listen();
    return;
  }
  const was = state.loop;
  state.loop = 'off';
  state.waitingTask = '';
  if (was === 'listening' || dictating()) cancelDictation();
  stopSpeaking({ quiet: true });
  if (app.settings.composerMode === 'voice') await useComposerMode('chat');
  say('Voice mode is off.');
  render();
}

/** Voice mode's Stop: stops listening and reading aloud, and waits for Listen. */
function stopAll() {
  if (dictating()) cancelDictation();
  stopSpeaking({ quiet: true });
  if (state.loop !== 'off') pause('Stopped. Press Listen to go on.');
  else render();
  say('Stopped.');
}

function handleDictation(event) {
  const app = state.app;
  if (!app) return;
  const handsFree = state.loop !== 'off';
  if (event.type === 'started') {
    // Talking over the voice stops it (the microphone button as well as the keys), and an answer
    // still to come is not read into the recording: voice mode listens now.
    if (state.speaking) stopSpeaking({ quiet: true });
    if (handsFree) {
      state.waitingTask = '';
      if (state.loop === 'waiting' || state.loop === 'speaking') setLoop('listening');
    }
    return;
  }
  if (event.type === 'words') {
    state.emptyRuns = 0;
    if (!event.inTask) {
      if (handsFree) pause('What you said is in the message box of its chat. Press Listen to go on.');
      return;
    }
    // (The words of a picture or a video wait for Send, always: each one costs.)
    if (!handsFree && (settings().voiceAutoSend !== true || mediaMode(app))) return;
    const taskId = app.currentTaskId;
    if (handsFree) {
      // Not sent by itself: one word alone, Bypass permissions, or nobody at the computer for a while.
      const verdict = handsFreeWords(event.text, {
        hands: event.hands !== false,
        permission: chatPermission(app),
        turns: state.attention.turns,
        idleMs: performance.now() - state.attention.at,
      });
      if (verdict !== 'send') {
        pause(HELD_TEXT[verdict] || HELD_TEXT.short);
        return;
      }
      state.attention.turns += 1;
      state.waitingTask = taskId;
      setLoop('waiting');
      say('Sent. Waiting for the answer.');
    }
    void Promise.resolve(app.handleSend?.()).then((sent) => {
      // The answer's end already moved voice mode on (handleReplyEnded) in every usual case.
      if (!handsFree || state.waitingTask !== taskId) return;
      // Not sent (a reply was still running, or no model): the words wait in the message box.
      pause(sent ? '' : 'Your words are in the message box. Press Send, or Listen to go on.');
    }).catch(() => {});
    return;
  }
  if (!handsFree) return;
  if (event.type === 'silence') {
    if (state.loop !== 'listening') return;
    state.emptyRuns += 1;
    if (event.nobody) pause('Nothing was heard, so voice mode is waiting. Press Listen to go on.');
    else if (state.emptyRuns >= EMPTY_RUNS) pause('No words were heard. Press Listen to go on.');
    else listen();
  } else if (event.type === 'failed' || event.type === 'cancelled') {
    if (state.loop === 'listening') pause(event.type === 'failed' ? '' : 'Stopped. Press Listen to go on.');
  }
}

function handleReplyEnded(event) {
  const detail = event?.detail || {};
  if (!detail.taskId) return;
  if (state.loop !== 'off' && detail.taskId === state.waitingTask) {
    state.waitingTask = '';
    // The microphone is open: the answer is not read into it (it stays on screen).
    if (dictating()) {
      setLoop('listening');
      return;
    }
    if (!detail.ok) {
      pause(detail.cancelled ? 'The answer was stopped. Press Listen to go on.' : 'The answer ended early. Press Listen to go on.');
      return;
    }
    setLoop('speaking');
    if (!speakAnswer(detail.taskId, detail.text)) listen();
    return;
  }
  if (detail.ok && state.readAloud && detail.taskId === state.app?.currentTaskId) speakAnswer(detail.taskId, detail.text);
}

// ---- Drawing ----------------------------------------------------------------------------

function showNotice(notice) {
  state.notice = notice && notice.text ? notice : null;
  if (state.notice) say(state.notice.text);
  render();
}

function noticeAction(notice) {
  // Voice characters and transcription minutes are sold on the Voice credits page.
  if (notice?.action === 'topup') return button('button secondary compact', 'Add credit', () => { void state.app?.topUp?.(VOICE_TOP_UP); });
  if (notice?.action === 'settings') {
    return button('button secondary compact', 'Open settings', () => { void window.scalemaxAPI?.dictation?.open?.('settings'); });
  }
  return null;
}

function stripContent() {
  const nodes = [];
  if (state.loop !== 'off') {
    const pill = element('span', 'voice-pill', 'Voice mode');
    pill.dataset.loop = state.loop;
    const text = state.loop === 'paused' ? (state.pausedText || LOOP_TEXT.paused) : LOOP_TEXT[state.loop];
    nodes.push(pill, element('span', 'voice-bar-text', state.notice?.text || text));
    const action = noticeAction(state.notice);
    if (action) nodes.push(action);
    if (state.loop === 'paused') {
      const go = button('button secondary compact voice-listen', 'Listen', () => { audioContext(); noteAttention(); listen(); });
      nodes.push(go);
    } else {
      const stop = button('button secondary compact voice-stop', 'Stop', () => stopAll());
      stop.setAttribute('aria-keyshortcuts', 'Escape');
      nodes.push(stop);
    }
    nodes.push(button('button compact voice-off', 'Turn off', () => { void setVoiceMode(false); }));
    return nodes;
  }
  if (state.speaking) {
    nodes.push(element('span', 'voice-bar-text', 'Reading the answer aloud'));
    const stop = button('button secondary compact voice-stop', 'Stop', () => stopSpeaking());
    stop.setAttribute('aria-keyshortcuts', 'Escape');
    nodes.push(stop);
    return nodes;
  }
  if (state.notice) {
    nodes.push(element('span', 'voice-bar-text', state.notice.text));
    const action = noticeAction(state.notice);
    if (action) nodes.push(action);
    const close = button('button compact voice-close', 'Close', () => showNotice(null));
    nodes.push(close);
  }
  return nodes;
}

/** Puts voice mode on screen: the two buttons in the message box and the strip above it. */
export function render() {
  const app = state.app;
  const works = available(app);
  const speaker = $('#read-aloud-btn');
  // Set only when it changes: this runs on every change of the message box, and a new title is
  // news to src/tooltip-ui.js.
  const label = (node, text) => {
    if (node.getAttribute('aria-label') === text) return;
    node.setAttribute('aria-label', text);
    node.title = text;
  };
  // Two things of the + menu that are on or off.
  const choice = (node, on) => {
    node.setAttribute('role', 'menuitemcheckbox');
    node.setAttribute('aria-checked', String(on));
    node.removeAttribute?.('aria-pressed');
  };
  if (speaker) {
    speaker.hidden = !works;
    choice(speaker, state.readAloud);
    label(speaker, 'Read answers aloud');
  }
  const mode = $('#voice-mode-btn');
  if (mode) {
    mode.hidden = !works;
    const on = state.loop !== 'off';
    choice(mode, on);
    label(mode, 'Voice mode: talk and listen, hands-free');
  }
  const bar = $('#voice-bar');
  if (!bar) return;
  // Drawn again only when what it says changed (this runs on every change of the message box).
  const signature = JSON.stringify([works, state.loop, state.pausedText, Boolean(state.speaking), state.notice?.text || '', state.notice?.action || '']);
  if (bar.dataset.signature === signature) return;
  bar.dataset.signature = signature;
  const focused = bar.contains(document.activeElement);
  const nodes = works || state.notice ? stripContent() : [];
  bar.hidden = nodes.length === 0;
  bar.dataset.loop = state.loop;
  bar.dataset.speaking = String(Boolean(state.speaking));
  bar.replaceChildren(...nodes);
  // The keyboard stays in the strip when its button changed (Stop became Listen).
  if (focused && !bar.contains(document.activeElement)) (bar.querySelector('button') || $('#chat-input'))?.focus();
}

/** Called whenever the provider or the composer changes (src/app.js updateSendEnabled). */
export function renderVoice(app) {
  if (!state.app) return;
  // A new provider or key: ask main again; otherwise again only after a while (see RETRY_MS).
  const could = usable(app);
  if (could !== state.lastUsable) {
    state.lastUsable = could;
    if (could) state.capability = { state: 'unknown', at: -Infinity };
  }
  if (could) {
    const { state: known, at } = state.capability;
    const age = performance.now() - at;
    if ((known === 'unknown' && age >= RETRY_MS) || (known === 'no' && age >= RECHECK_MS)) void checkVoice({ fresh: known === 'no' });
  }
  if (!available(app) && (state.loop !== 'off' || state.speaking)) {
    state.loop = 'off';
    stopSpeaking({ quiet: true });
  }
  // On a chat that makes pictures what is said would be paid for as one: voice mode ends there.
  if (app.settings?.composerMode === 'voice' && mediaMode(app)) {
    app.settings.composerMode = 'chat';
    void app.persist?.('settings');
  }
  // Another part of the app left voice mode (a model menu, an image): the loop stops too.
  if (state.loop !== 'off' && app.settings?.composerMode !== 'voice') {
    state.loop = 'off';
    state.waitingTask = '';
    if (dictating()) cancelDictation();
    stopSpeaking({ quiet: true });
  }
  if (state.loop === 'off' && app.settings?.composerMode === 'voice' && available(app)) {
    // Voice mode was on when the app last closed: it waits for Listen.
    state.loop = 'paused';
    state.pausedText = LOOP_TEXT.paused;
  }
  render();
  const works = available(app);
  const shown = `${works}|${could}|${state.capability.state}`;
  if (shown !== state.lastAvailable) {
    state.lastAvailable = shown;
    renderVoiceSettings();
    app.renderShortcutList?.();
  }
  if (works && state.voicesState === 'idle') void loadVoices();
}

// ---- Settings > Voice ---------------------------------------------------------------

function option(value, label) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  return node;
}

async function loadVoices({ fresh = false } = {}) {
  const api = window.scalemaxAPI?.voice;
  if (!api?.voices || state.voicesState === 'loading') return;
  state.voicesState = 'loading';
  renderVoiceSettings();
  const result = await api.voices({ fresh }).catch(() => null);
  if (result?.ok && Array.isArray(result.data?.voices)) {
    state.voices = result.data.voices;
    // The voice main uses for whoever picked none (lib/voice.cjs standardVoice).
    state.standardVoice = typeof result.data.standard === 'string' ? result.data.standard : '';
    state.voicesState = 'ready';
  } else {
    state.voicesState = 'failed';
  }
  renderVoiceSettings();
}

function voiceLabel(voice) {
  return voice.languageLabel ? `${voice.name} · ${voice.languageLabel}` : voice.name;
}

/** Settings > Voice, from the settings and the voices main listed. */
export function renderVoiceSettings() {
  const app = state.app;
  if (!app) return;
  const works = available(app);
  const values = settings();
  const note = $('#voice-settings-note');
  if (note) {
    let text = 'Answers are read aloud with ScaleMax Voice (voice characters). What you say is written down with ScaleMax Transcribe (transcription minutes). Both come from your ScaleMax key.';
    if (!usable(app)) text = 'Voice needs your ScaleMax key, in Models and keys.';
    else if (state.capability.state === 'no') text = 'ScaleMax Voice is not ready yet. The speaker and voice mode appear by themselves once it is.';
    else if (!works) text = 'Checking whether ScaleMax Voice is ready…';
    else if (state.voicesState === 'loading') text = 'Loading the voices…';
    else if (state.voicesState === 'failed') text = 'The voices could not be loaded. The default voice is used until they can be.';
    note.textContent = text;
  }
  const retry = $('#voice-reload');
  if (retry) retry.hidden = !(works && state.voicesState === 'failed');
  const select = $('#voice-select');
  if (select) {
    const voices = Array.isArray(state.voices) ? state.voices : [];
    const wanted = values.voiceId || '';
    const known = voices.some((voice) => voice.id === wanted);
    const standard = voices.find((voice) => voice.id === (state.standardVoice || DEFAULT_VOICE_ID));
    const options = [option('', standard ? `Default (${voiceLabel(standard)})` : 'Default voice'), ...voices.filter((voice) => voice !== standard).map((voice) => option(voice.id, voiceLabel(voice)))];
    if (wanted && !known) options.push(option(wanted, 'Your chosen voice'));
    const signature = options.map((node) => `${node.value}=${node.textContent}`).join('|');
    if (select.dataset.signature !== signature) {
      select.replaceChildren(...options);
      select.dataset.signature = signature;
    }
    // Whoever had picked the voice that is the default now.
    select.value = standard && wanted === standard.id ? '' : wanted;
    select.disabled = !works;
  }
  const play = $('#voice-preview-btn');
  if (play) {
    play.disabled = !works;
    play.textContent = state.previewing ? 'Stop' : 'Play a sample';
    play.setAttribute('aria-pressed', String(Boolean(state.previewing)));
  }
  const speed = $('#voice-speed');
  if (speed) {
    const current = values.voiceSpeed || 1;
    const speeds = VOICE_SPEEDS.includes(current) ? VOICE_SPEEDS : [...VOICE_SPEEDS, current].sort((a, b) => a - b);
    if (speed.options?.length !== speeds.length) speed.replaceChildren(...speeds.map((value) => option(String(value), speedLabel(value))));
    speed.value = String(current);
  }
  const keys = $('#voice-shortcut');
  if (keys) {
    const choices = pttChoices({ mac: isMac() });
    const signature = choices.map((choice) => `${choice.id}=${choice.label}`).join('|');
    if (keys.dataset.signature !== signature) {
      keys.replaceChildren(...choices.map((choice) => option(choice.id, choice.label)));
      keys.dataset.signature = signature;
    }
    const chosen = PTT_SHORTCUTS.includes(values.voiceShortcut) ? values.voiceShortcut : 'default';
    keys.value = choices.some((choice) => choice.id === chosen) ? chosen : 'default';
  }
  $('#voice-autosend-toggle')?.setAttribute('aria-checked', String(values.voiceAutoSend === true));
  $('#voice-readaloud-toggle')?.setAttribute('aria-checked', String(values.voiceReadAloud === true));
  const hint = $('#voice-shortcut-hint');
  if (hint) {
    const label = pttLabel(values.voiceShortcut || 'default', { mac: isMac() });
    hint.textContent = label
      ? `Hold ${label} and talk; let go to write it down. A quick tap listens until you tap again.`
      : 'Push-to-talk is off. The microphone button in the message box still works.';
  }
}

async function saveSetting(key, value) {
  const app = state.app;
  if (!app) return;
  app.settings[key] = value;
  // Turning "read answers aloud" on or off in Settings sets the speaker too.
  if (key === 'voiceReadAloud') {
    state.readAloud = value === true;
    if (!state.readAloud && state.loop === 'off') stopSpeaking({ quiet: true });
    render();
  }
  renderVoiceSettings();
  await app.persist?.('settings');
  if (key === 'voiceShortcut') app.renderShortcutList?.();
}

async function preview() {
  const api = window.scalemaxAPI?.voice;
  if (!api?.preview) return;
  if (state.previewing) {
    const playing = state.previewing;
    state.previewing = null;
    try { playing.source?.stop(); } catch { /* over */ }
    renderVoiceSettings();
    return;
  }
  audioContext();
  const voiceId = settings().voiceId || state.standardVoice || DEFAULT_VOICE_ID;
  const playing = { source: null };
  state.previewing = playing;
  renderVoiceSettings();
  const result = await api.preview(voiceId).catch(() => null);
  if (state.previewing !== playing) return;
  if (!result?.ok) {
    state.previewing = null;
    renderVoiceSettings();
    state.app?.showToast?.(result?.error?.message || 'That voice cannot be played right now.');
    return;
  }
  const context = audioContext();
  try {
    const bytes = result.data.audio;
    const buffer = await context.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    if (state.previewing !== playing) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.addEventListener('ended', () => {
      if (state.previewing === playing) state.previewing = null;
      renderVoiceSettings();
    }, { once: true });
    playing.source = source;
    source.start();
  } catch {
    if (state.previewing === playing) state.previewing = null;
    renderVoiceSettings();
    state.app?.showToast?.('That voice cannot be played right now.');
  }
}

function bindSettings() {
  $('#voice-select')?.addEventListener('change', (event) => {
    const value = String(event.target?.value || '');
    void saveSetting('voiceId', /^smv_[0-9a-f]{10}$/.test(value) ? value : '');
  });
  $('#voice-speed')?.addEventListener('change', (event) => {
    const value = Number(event.target?.value);
    if (Number.isFinite(value) && value >= 0.6 && value <= 1.5) void saveSetting('voiceSpeed', value);
  });
  $('#voice-shortcut')?.addEventListener('change', (event) => {
    const value = String(event.target?.value || '');
    if (PTT_SHORTCUTS.includes(value)) void saveSetting('voiceShortcut', value);
  });
  $('#voice-autosend-toggle')?.addEventListener('click', () => { void saveSetting('voiceAutoSend', settings().voiceAutoSend !== true); });
  $('#voice-readaloud-toggle')?.addEventListener('click', () => { void saveSetting('voiceReadAloud', settings().voiceReadAloud !== true); });
  $('#voice-preview-btn')?.addEventListener('click', () => { void preview(); });
  $('#voice-reload')?.addEventListener('click', () => { state.voicesState = 'idle'; void loadVoices({ fresh: true }); });
}

// ---- Keys ---------------------------------------------------------------------------------

function onKeyDown(event) {
  noteAttention();
  if (event.defaultPrevented) return;
  // Escape stops reading aloud before it stops a reply.
  if (event.key === 'Escape' && !event.isComposing && (state.speaking || state.loop === 'listening')) {
    if (document.querySelector('dialog[open]')) return;
    if (state.loop !== 'off') stopAll();
    else stopSpeaking();
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!pttMatches(event, settings().voiceShortcut || 'default', { mac: isMac() })) return;
  // The code editor keeps its own keys (Ctrl+Space completes there), and so does a dialog.
  if (!available() || document.querySelector('dialog[open]') || document.activeElement?.closest?.('#editor-view, #editor-input, .cm-editor, .xterm')) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  audioContext();
  // Talking over the voice stops it.
  if (state.speaking) stopSpeaking({ quiet: true });
  const phase = dictationPhase();
  if (state.loop !== 'off') {
    if (phase === 'recording') finishDictation();
    else if (phase !== 'asking' && phase !== 'writing') listen();
    return;
  }
  if (phase === 'recording') {
    state.ptt.down = false;
    finishDictation();
  } else if (phase === 'idle' || phase === 'failed') {
    if (startDictation()) state.ptt = { down: true, at: performance.now() };
  }
}

function onKeyUp(event) {
  if (!state.ptt.down || !pttReleased(event, settings().voiceShortcut || 'default', { mac: isMac() })) return;
  state.ptt.down = false;
  event.preventDefault();
  // A tap keeps listening until the next press; a hold ends when it is let go.
  if (performance.now() - state.ptt.at >= TAP_MS) finishDictation();
}

// ---- Wiring -------------------------------------------------------------------------------

export function bindVoice(app) {
  // Only where the message box has voice's buttons (not in a page made for one test).
  if (!app || state.app || !$('#read-aloud-btn') || !$('#voice-mode-btn')) return;
  state.app = app;
  state.readAloud = app.settings?.voiceReadAloud === true;
  onDictation(handleDictation);
  $('#read-aloud-btn')?.addEventListener('click', () => {
    state.readAloud = !state.readAloud;
    if (state.readAloud) audioContext();
    else if (state.loop === 'off') stopSpeaking({ quiet: true });
    say(state.readAloud ? 'Answers will be read aloud.' : 'Answers will not be read aloud.');
    render();
  });
  $('#voice-mode-btn')?.addEventListener('click', () => { void setVoiceMode(state.loop === 'off'); });
  window.addEventListener('scalemax:reply-ended', handleReplyEnded);
  window.addEventListener('scalemax:composer-mode', () => renderVoice(app));
  // A message's own "Read aloud" started (src/message-actions-ui.js): this voice stops for it.
  window.addEventListener('scalemax:system-reading', () => {
    if (!state.speaking) return;
    stopSpeaking({ quiet: true });
    if (state.loop === 'speaking') pause('');
  });
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp, true);
  // A click anywhere counts as someone at the computer (hands-free's unattended limit).
  document.addEventListener('pointerdown', noteAttention, true);
  // The window lost the keyboard while the keys were held: what was said is written down. While
  // the system still asks about the microphone (it takes the keyboard), it goes on as a tap.
  window.addEventListener('blur', () => {
    if (!state.ptt.down) return;
    state.ptt.down = false;
    if (dictationPhase() === 'recording') finishDictation();
  });
  window.addEventListener?.('pagehide', () => stopSpeaking({ quiet: true }));
  bindSettings();
  renderVoice(app);
  renderVoiceSettings();
}
