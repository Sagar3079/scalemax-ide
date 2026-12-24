'use strict';

// Dictation: the user presses the microphone in the message box, speaks, and the words land in the
// box as text they can still change.
//
// The window records and hands over a small WAV; this module sends it to ScaleMax Transcribe with
// the saved key (lib/provider.cjs mediaFetch: the key never reaches the window) and gives back the
// words. Nothing is written to disk. Voice mode (src/voice-ui.js) listens through the same channel:
// push-to-talk, and the hands-free loop.
//
// The microphone is off for the window except for a few seconds after the button was pressed
// (`arm`): main.js asks `allows` before Chromium may open it, and that only ever says yes to sound,
// never to the camera or the screen, and only to the app's own page.

const { randomBytes } = require('node:crypto');

const ARMED_MS = 10_000;
const ANSWER_MS = 180_000;
// Five minutes of 16 kHz 16-bit sound is 9.6 MB.
const MAX_SECONDS = 5 * 60;
const MAX_WAV_BYTES = 44 + (MAX_SECONDS + 2) * 16_000 * 2;
const MIN_WAV_BYTES = 44 + 2;
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 40_000;
// ScaleMax Transcribe 1. A gateway that does not offer it yet refuses the model by name (400,
// param "model"): the recording is sent once more with the older id it has always taken.
const MODEL = 'scalemax-transcribe-1';
const FALLBACK_MODEL = 'whisper-1';
const ID = /^d-[a-z0-9]{6,40}$/;
const CREDITS_URL = 'https://dashboard.scalemax.pro/voice/credits';
// Where each system keeps "which apps may use the microphone".
const SETTINGS_URLS = Object.freeze({
  darwin: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  win32: 'ms-settings:privacy-microphone',
});

class DictationError extends Error {
  constructor(message, code = 'DICTATION_FAILED') {
    super(message);
    this.name = 'DictationError';
    this.code = code;
  }
}

const words = {
  key: () => new DictationError('Dictation needs a ScaleMax key. Add it in Settings.', 'NO_KEY'),
  audio: () => new DictationError('That recording could not be read. Try again.', 'INVALID_AUDIO'),
  long: () => new DictationError(`That recording is too long. Keep it under ${MAX_SECONDS / 60} minutes.`, 'TOO_LONG'),
  slow: () => new DictationError('Writing it down is taking too long. Try again.', 'TIMEOUT'),
  offline: () => new DictationError('ScaleMax could not be reached. Check your internet connection, then try again.', 'OFFLINE'),
  cancelled: () => new DictationError('Cancelled.', 'CANCELLED'),
  failed: () => new DictationError('Your words could not be written down. Try again.'),
};

/** The words for an answer that is not a transcript. `error` is the `error` object of its body. */
function refusal(status, error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  if (code === 'insufficient_transcription_minutes') {
    return new DictationError('You are out of transcription minutes. Add credit to keep talking to ScaleMax.', 'NO_MINUTES');
  }
  if (code === 'insufficient_voice_credits' || (status === 402 && code !== 'spend_cap_reached')) {
    return new DictationError('You are out of voice credits. Add credit to keep talking to ScaleMax.', 'NO_CREDITS');
  }
  if (code === 'spend_cap_reached') return new DictationError('This key has reached its spending limit. Raise the limit on the ScaleMax website, then try again.', 'SPEND_LIMIT');
  if (status === 401) return new DictationError('ScaleMax did not accept your key. Check it in Settings.', 'KEY_REFUSED');
  if (status === 403) return new DictationError('This ScaleMax key cannot be used for dictation. Pick another key in Settings.', 'KEY_REFUSED');
  if (status === 413) return words.long();
  if (status === 429) return new DictationError('That was a lot at once. Wait a few seconds, then try again.', 'BUSY');
  if (status === 504 || code === 'upstream_timeout') return words.slow();
  return words.failed();
}

/** The bytes of a 16-bit mono WAV, whatever kind of array the window sent; null for anything else. */
function wavBytes(value) {
  const bytes = value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : (value instanceof ArrayBuffer ? Buffer.from(value) : null);
  if (!bytes || bytes.length < MIN_WAV_BYTES) return null;
  return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE' ? bytes : null;
}

/** Whether a refusal is about the model's name only (a gateway without ScaleMax Transcribe yet). */
function refusesModel(status, error) {
  if (status !== 400 || !error || typeof error !== 'object') return false;
  return error.param === 'model' || (typeof error.message === 'string' && /\bmodel\b/i.test(error.message) && /unknown|accepted/i.test(error.message));
}

/** A multipart/form-data body: the fields, then the recording. */
function multipart(fields, wav, boundary) {
  const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  return Buffer.concat([
    Buffer.from(`${parts.join('')}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dictation.wav"\r\nContent-Type: audio/wav\r\n\r\n`, 'latin1'),
    wav,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
  ]);
}

async function readText(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return (await response.text()).slice(0, MAX_ANSWER_BYTES);
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      reader.cancel().catch(() => {});
      throw words.failed();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * provider        lib/provider.cjs: `get()` says whether it is ScaleMax with a key, `mediaFetch` sends
 * askMicrophone   the system's own question (macOS): resolves to whether the app may use it
 * openExternal    opens an address outside the app
 */
function createDictation({
  provider, askMicrophone = async () => true, openExternal = async () => {}, platform = process.platform, now = Date.now, answerMs = ANSWER_MS,
}) {
  const running = new Map();
  let armedUntil = 0;

  function ready() {
    let info = null;
    try { info = provider.get(); } catch { /* not readable: no key */ }
    if (info?.kind !== 'scalemax' || !info.hasKey) throw words.key();
  }

  /** The button was pressed: asks the system if it has to, then the microphone may be opened. */
  async function arm() {
    ready();
    armedUntil = 0;
    if (!(await askMicrophone())) {
      throw new DictationError('The microphone is off for ScaleMax. Turn it on in your computer’s settings, then try again.', 'MIC_BLOCKED');
    }
    armedUntil = now() + ARMED_MS;
    return { seconds: MAX_SECONDS };
  }

  /**
   * Whether Chromium may have what the page asks for. `details` is Electron's: a request lists
   * `mediaTypes`, a check names one `mediaType`.
   */
  function allows(permission, details) {
    if (permission !== 'media' || now() >= armedUntil || !details || details.isMainFrame === false) return false;
    const types = Array.isArray(details.mediaTypes) ? details.mediaTypes : [details.mediaType];
    return types.length > 0 && types.every((type) => type === 'audio');
  }

  async function transcribe(input) {
    const id = typeof input?.id === 'string' && ID.test(input.id) ? input.id : '';
    if (!id || running.has(id)) throw words.audio();
    const wav = wavBytes(input.audio);
    if (!wav) throw words.audio();
    if (wav.length > MAX_WAV_BYTES) throw words.long();
    ready();
    const language = typeof input.language === 'string' && /^[a-z]{2}$/.test(input.language) ? input.language : 'en';
    const boundary = `scalemax${randomBytes(16).toString('hex')}`;
    const controller = new AbortController();
    let late = false;
    const timer = setTimeout(() => { late = true; controller.abort(); }, answerMs);
    running.set(id, controller);
    const send = async (model) => {
      const response = await provider.mediaFetch('audio/transcriptions', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: multipart({ model, language, response_format: 'json' }, wav, boundary),
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) throw words.failed();
      const text = await readText(response);
      let data = null;
      try { data = JSON.parse(text.trim()); } catch { /* handled below */ }
      return { status: response.status, data };
    };
    const work = async () => {
      let { status, data } = await send(MODEL);
      if (refusesModel(status, data?.error)) ({ status, data } = await send(FALLBACK_MODEL));
      // A long recording is answered 200 right away and may still end in an error.
      if (status < 200 || status >= 300 || data?.error) throw refusal(status, data?.error);
      if (typeof data?.text !== 'string') throw words.failed();
      return { text: data.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS) };
    };
    const stopped = new Promise((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(late ? words.slow() : words.cancelled()), { once: true });
    });
    stopped.catch(() => {});
    try {
      return await Promise.race([work(), stopped]);
    } catch (error) {
      if (controller.signal.aborted) throw late ? words.slow() : words.cancelled();
      throw error instanceof DictationError ? error : words.offline();
    } finally {
      clearTimeout(timer);
      running.delete(id);
    }
  }

  function cancel(id) {
    const controller = typeof id === 'string' ? running.get(id) : null;
    controller?.abort();
    return { cancelled: Boolean(controller) };
  }

  /** The two places outside the app a dictation message can send the user to. */
  async function open(place) {
    const url = place === 'credits' ? CREDITS_URL : (place === 'settings' ? SETTINGS_URLS[platform] : '');
    if (!url) return { opened: false };
    await openExternal(url);
    return { opened: true };
  }

  return { arm, allows, transcribe, cancel, open };
}

/** The IPC channels (main.js). */
function dictationChannels(dictation) {
  return {
    'dictation:arm': () => dictation.arm(),
    'dictation:transcribe': (_event, input) => dictation.transcribe(input),
    'dictation:cancel': (_event, id) => dictation.cancel(id),
    'dictation:open': (_event, place) => dictation.open(place),
  };
}

module.exports = {
  createDictation, dictationChannels, refusal, refusesModel, multipart, wavBytes, MAX_SECONDS, MAX_WAV_BYTES, MODEL, FALLBACK_MODEL,
};
