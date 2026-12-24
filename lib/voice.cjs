'use strict';

// Voice mode (main process): ScaleMax reads answers aloud, and lists the voices it can use.
//
//   status   GET voice/models?engine=scalemax → whether scalemax-voice-1 is switched on there
//   speak    POST audio/speech { model: scalemax-voice-1, input, voice, speed } → the audio bytes
//   voices   GET voice/voices?engine=scalemax&library=system → name, language and id of each voice
//   preview  GET voice/voices/scalemax/<id>/preview → a few seconds of that voice
//
// The window shows the speaker and voice mode only once `status` says yes: a gateway without the
// ScaleMax engine answers 400 to the list, and one with it switched off lists nothing; either way
// every answer would fail. A speech request refused for its model (404 or 400, param "model")
// says NOT_AVAILABLE, and `status` then says no without asking (both kept LIST_KEEP_MS, per key).
//
// Every request goes through lib/provider.cjs mediaFetch with the saved ScaleMax key: the key never
// reaches the window, and the window (whose policy forbids the network) only ever sees bytes and
// plain words. What the user hears from the window is spoken from these bytes (src/voice-ui.js).
// Listening (speech to text) is lib/dictation.cjs.

const MODEL = 'scalemax-voice-1';
const VOICE_ID = /^smv_[0-9a-f]{10}$/;
const REQUEST_ID = /^v-[a-z0-9]{6,40}$/;
// English, female: the voice used until the user picks one (the gateway's own English default). The
// library changes now and then, ids too: one that is gone is replaced from the list (standardVoice).
const DEFAULT_VOICE = 'smv_0e40b2b268';
const SPEED = Object.freeze({ min: 0.6, max: 1.5, default: 1 });
// One request reads one part of an answer (src/voice.mjs splits it); the gateway takes 5,000.
const MAX_SPEAK_CHARS = 2000;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_VOICES = 300;
const ANSWER_MS = 95_000;
const LIST_MS = 20_000;
const LIST_KEEP_MS = 10 * 60_000;
const LANGUAGES = Object.freeze({
  hi: 'Hindi', en: 'English', ta: 'Tamil', te: 'Telugu', mr: 'Marathi', kn: 'Kannada', ml: 'Malayalam', bn: 'Bengali', gu: 'Gujarati', pa: 'Punjabi',
});

class VoiceError extends Error {
  constructor(message, code = 'VOICE_FAILED') {
    super(message);
    this.name = 'VoiceError';
    this.code = code;
  }
}

const words = {
  key: () => new VoiceError('Reading aloud needs a ScaleMax key. Add it in Settings.', 'NO_KEY'),
  input: () => new VoiceError('There was nothing to read aloud.', 'INVALID_INPUT'),
  slow: () => new VoiceError('The voice is taking too long. Try again.', 'TIMEOUT'),
  offline: () => new VoiceError('ScaleMax could not be reached. Check your internet connection, then try again.', 'OFFLINE'),
  cancelled: () => new VoiceError('Cancelled.', 'CANCELLED'),
  failed: () => new VoiceError('This answer could not be read aloud. Try again.'),
  list: () => new VoiceError('The voices could not be loaded. Try again in a moment.', 'LIST_FAILED'),
  missing: () => new VoiceError('ScaleMax Voice is not ready yet. Answers stay on screen until it is.', 'NOT_AVAILABLE'),
};

/** The words for an answer that is not audio. `error` is the `error` object of its body. */
function speechRefusal(status, error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  // A gateway without ScaleMax Voice (or with it switched off) refuses the model by name.
  if ((status === 404 || status === 400) && error && typeof error === 'object' && error.param === 'model') return words.missing();
  if (code === 'insufficient_voice_credits' || (status === 402 && code !== 'spend_cap_reached')) {
    return new VoiceError('You are out of voice characters. Add credit to keep hearing answers.', 'NO_CREDITS');
  }
  if (code === 'spend_cap_reached') return new VoiceError('This key has reached its spending limit. Raise the limit on the ScaleMax website, then try again.', 'SPEND_LIMIT');
  if (code === 'voice_monthly_cap') return new VoiceError('This key has used its voice limit for this month. Contact support to raise it.', 'MONTHLY_CAP');
  if (code === 'voice_free_quota_busy') return new VoiceError('Free voice is busy today. Add credit to keep hearing answers right away.', 'NO_CREDITS');
  if (status === 401) return new VoiceError('ScaleMax did not accept your key. Check it in Settings.', 'KEY_REFUSED');
  if (status === 403) return new VoiceError('This ScaleMax key cannot be used for voice. Pick another key in Settings.', 'KEY_REFUSED');
  if (status === 429 || status === 503 || code === 'voice_busy' || code === 'voice_too_many_jobs') {
    return new VoiceError('Voice is busy right now. Try again in a minute.', 'BUSY');
  }
  if (status === 504 || code === 'upstream_timeout') return words.slow();
  return words.failed();
}

/** A speed the gateway takes: 0.6 to 1.5 in steps of 0.05 (1 for anything else). */
function voiceSpeed(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) return SPEED.default;
  return Math.round(Math.min(SPEED.max, Math.max(SPEED.min, number)) * 20) / 20;
}

/** Text that may be sent to be spoken: no control characters, on a reasonable number of lines. */
function speakable(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

/** Whether these bytes are sound a browser plays (MP3 with or without its tag, or a WAV). */
function isAudio(bytes) {
  if (!bytes || bytes.length < 4) return false;
  if (bytes.toString('latin1', 0, 3) === 'ID3') return true;
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return true;
  return bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE';
}

/** The body of a response, at most `max` bytes (`tooBig` is thrown past it). */
async function readBytes(response, max, tooBig) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const whole = Buffer.from(await response.arrayBuffer());
    if (whole.length > max) throw tooBig();
    return whole;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function parseJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8').trim()); } catch { return null; }
}

/** One voice as the window gets it, or null for anything that is not a ScaleMax voice. */
function publicVoice(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = typeof entry.voice_id === 'string' ? entry.voice_id : '';
  if (!VOICE_ID.test(id)) return null;
  const clean = (value, max) => (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const name = clean(entry.name, 60) || 'Voice';
  const language = /^[a-z]{2}$/.test(entry.language) ? entry.language : '';
  const gender = ['female', 'male', 'neutral'].includes(entry.gender) ? entry.gender : '';
  return {
    id, name, language, languageLabel: LANGUAGES[language] || (language ? language.toUpperCase() : ''), gender, description: clean(entry.description, 160),
  };
}

/** The voice for whoever picked none, from the voices that are there: the usual one, else an English one, a woman's first; '' for none. */
function standardVoice(voices, gone = new Set()) {
  const there = voices.filter((voice) => !gone.has(voice.id));
  const english = there.filter((voice) => voice.language === 'en');
  return (there.find((voice) => voice.id === DEFAULT_VOICE) || english.find((voice) => voice.gender === 'female') || english[0] || there[0])?.id || '';
}

/**
 * provider   lib/provider.cjs: `get()` says whether it is ScaleMax with a key, `mediaFetch` sends
 */
function createVoice({ provider, now = Date.now, answerMs = ANSWER_MS, listMs = LIST_MS }) {
  const running = new Map();
  let list = null;
  // Voices ScaleMax said it no longer has.
  const gone = new Set();
  // Whether ScaleMax Voice is switched on: { at, account, available }.
  let known = null;

  function ready() {
    let info = null;
    try { info = provider.get(); } catch { /* not readable: no key */ }
    if (info?.kind !== 'scalemax' || !info.hasKey) throw words.key();
  }

  /** Which key is saved (a fingerprint that says nothing about it), so answers never cross keys. */
  function account() {
    try { return String(provider.hubAccount?.()?.fingerprint || ''); } catch { return ''; }
  }

  /**
   * Whether this key's gateway has ScaleMax Voice switched on: { available }. Kept for a few
   * minutes; a gateway that cannot be reached throws (the window asks again later).
   */
  async function status({ fresh = false } = {}) {
    ready();
    const key = account();
    if (!fresh && known && known.account === key && now() - known.at < LIST_KEEP_MS) return { available: known.available };
    const available = await guarded('', listMs, async (signal) => {
      const response = await provider.mediaFetch('voice/models?engine=scalemax', {
        method: 'GET', headers: { Accept: 'application/json' }, signal,
      });
      if (response.status >= 300 && response.status < 400) throw words.list();
      const bytes = await readBytes(response, MAX_LIST_BYTES, words.list);
      // No ScaleMax engine there (400), no voice routes (404), or a key that cannot use voice.
      if ([400, 401, 403, 404].includes(response.status)) return false;
      if (response.status < 200 || response.status >= 300) throw words.list();
      const data = parseJson(bytes);
      if (!Array.isArray(data?.data)) throw words.list();
      return data.data.some((row) => row && typeof row === 'object' && row.model_id === MODEL);
    });
    known = { at: now(), account: key, available };
    return { available };
  }

  /** Runs `work(signal)` with a time limit and a way to cancel it by `id` (when there is one). */
  async function guarded(id, limitMs, work) {
    const controller = new AbortController();
    let late = false;
    const timer = setTimeout(() => { late = true; controller.abort(); }, limitMs);
    if (id) running.set(id, controller);
    const stopped = new Promise((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(late ? words.slow() : words.cancelled()), { once: true });
    });
    stopped.catch(() => {});
    try {
      return await Promise.race([work(controller.signal), stopped]);
    } catch (error) {
      if (controller.signal.aborted) throw late ? words.slow() : words.cancelled();
      throw error instanceof VoiceError ? error : words.offline();
    } finally {
      clearTimeout(timer);
      if (id && running.get(id) === controller) running.delete(id);
    }
  }

  /** Reads `text` aloud with `voice` at `speed`: { audio: bytes, mime }. */
  async function speak(input) {
    const id = typeof input?.id === 'string' && REQUEST_ID.test(input.id) ? input.id : '';
    if (!id || running.has(id)) throw words.input();
    const text = speakable(input.text);
    if (!text) throw words.input();
    if (text.length > MAX_SPEAK_CHARS) throw new VoiceError('That part is too long to read aloud at once.', 'TOO_LONG');
    ready();
    const picked = typeof input.voice === 'string' && VOICE_ID.test(input.voice) ? input.voice : DEFAULT_VOICE;
    const speed = voiceSpeed(input.speed);
    return guarded(id, answerMs, async (signal) => {
      const other = () => (list ? standardVoice(list.voices, gone) : '');
      let voice = gone.has(picked) ? other() || picked : picked;
      for (let again = false; ; again = true) {
        const response = await provider.mediaFetch('audio/speech', {
          method: 'POST',
          headers: { Accept: 'audio/mpeg, application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: MODEL, input: text, voice, speed, response_format: 'mp3' }),
          signal,
        });
        if (response.status >= 300 && response.status < 400) throw words.failed();
        const bytes = await readBytes(response, MAX_AUDIO_BYTES, words.failed);
        const type = String(response.headers?.get?.('content-type') || '').toLowerCase();
        if (response.status >= 200 && response.status < 300 && isAudio(bytes)) {
          return { audio: bytes, mime: type.startsWith('audio/wav') || type.startsWith('audio/x-wav') ? 'audio/wav' : 'audio/mpeg' };
        }
        const said = parseJson(bytes)?.error;
        const refusal = speechRefusal(response.status, said);
        if (refusal.code === 'NOT_AVAILABLE') known = { at: now(), account: account(), available: false };
        // The voice left the library: the answer is read by another one, once.
        if (again || said?.param !== 'voice' || ![400, 404].includes(response.status)) throw refusal;
        gone.add(voice);
        await voices({ fresh: true }).catch(() => {});
        voice = other();
        if (!voice) throw refusal;
      }
    });
  }

  function cancel(id) {
    const controller = typeof id === 'string' ? running.get(id) : null;
    controller?.abort();
    return { cancelled: Boolean(controller) };
  }

  /** The voices this key can use, starter voices first, kept for a few minutes. */
  async function voices({ fresh = false } = {}) {
    ready();
    if (!fresh && list && now() - list.at < LIST_KEEP_MS) return { voices: list.voices, standard: standardVoice(list.voices, gone) };
    const result = await guarded('', listMs, async (signal) => {
      const response = await provider.mediaFetch('voice/voices?engine=scalemax&library=system', {
        method: 'GET', headers: { Accept: 'application/json' }, signal,
      });
      if (response.status >= 300 && response.status < 400) throw words.list();
      const bytes = await readBytes(response, MAX_LIST_BYTES, words.list);
      const data = parseJson(bytes);
      if (response.status === 401 || response.status === 403) throw speechRefusal(response.status, data?.error);
      if (response.status < 200 || response.status >= 300 || !Array.isArray(data?.data)) throw words.list();
      const seen = new Set();
      const found = [];
      for (const entry of data.data) {
        const voice = publicVoice(entry);
        if (!voice || seen.has(voice.id)) continue;
        seen.add(voice.id);
        found.push(voice);
        if (found.length >= MAX_VOICES) break;
      }
      return found;
    });
    list = { at: now(), voices: result };
    return { voices: result, standard: standardVoice(result, gone) };
  }

  /** A few seconds of a voice, to hear it before picking it: { audio: bytes, mime }. */
  async function preview(voiceId) {
    if (typeof voiceId !== 'string' || !VOICE_ID.test(voiceId)) throw words.input();
    ready();
    return guarded('', listMs * 2, async (signal) => {
      // Always the gateway's own address for it, with this key, never a link from a list.
      const response = await provider.mediaFetch(`voice/voices/scalemax/${voiceId}/preview`, {
        method: 'GET', headers: { Accept: 'audio/mpeg, audio/wav, application/json' }, signal,
      });
      if (response.status >= 300 && response.status < 400) throw new VoiceError('That voice cannot be played right now.', 'PREVIEW_FAILED');
      const bytes = await readBytes(response, MAX_PREVIEW_BYTES, () => new VoiceError('That voice cannot be played right now.', 'PREVIEW_FAILED'));
      if (response.status === 401 || response.status === 403) throw speechRefusal(response.status, parseJson(bytes)?.error);
      if (response.status < 200 || response.status >= 300 || !isAudio(bytes)) throw new VoiceError('That voice cannot be played right now.', 'PREVIEW_FAILED');
      const type = String(response.headers?.get?.('content-type') || '').toLowerCase();
      return { audio: bytes, mime: type.includes('wav') ? 'audio/wav' : 'audio/mpeg' };
    });
  }

  return { status, speak, cancel, voices, preview };
}

/** The IPC channels (main.js). */
function voiceChannels(voice) {
  return {
    'voice:status': (_event, options) => voice.status({ fresh: options?.fresh === true }),
    'voice:speak': (_event, input) => voice.speak(input),
    'voice:cancel': (_event, id) => voice.cancel(id),
    'voice:voices': (_event, options) => voice.voices({ fresh: options?.fresh === true }),
    'voice:preview': (_event, voiceId) => voice.preview(voiceId),
  };
}

module.exports = {
  createVoice, voiceChannels, speechRefusal, voiceSpeed, publicVoice, standardVoice, isAudio, MODEL, DEFAULT_VOICE, MAX_SPEAK_CHARS, SPEED,
};
