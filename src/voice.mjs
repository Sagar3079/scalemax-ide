/**
 * Voice mode, the parts without a page (src/voice-ui.js draws and plays; lib/voice.cjs and
 * lib/dictation.cjs talk to ScaleMax):
 *   - what of an answer is read aloud (speakableAnswer) and in which parts (speechParts);
 *   - the push-to-talk keys (pttMatches, pttReleased, pttLabel);
 *   - the settings' choices and what to say when voice does not work (voiceNotice).
 */
import { speakableText } from './reply-text.mjs';
import { PTT_SHORTCUTS, voiceSettings } from './voice-settings.mjs';

/** How much of one answer is read aloud; the rest stays on screen. */
export const READ_LIMIT = 1500;
export const REST_ON_SCREEN = 'The rest is on screen.';
export const CODE_ON_SCREEN = 'The code is on screen.';

/** Speeds offered in Settings (the gateway takes 0.6 to 1.5). */
export const VOICE_SPEEDS = Object.freeze([0.8, 0.9, 1, 1.1, 1.2, 1.4]);
const SPEED_NAMES = Object.freeze({ 0.8: 'Slow', 0.9: 'A little slower', 1: 'Normal', 1.1: 'A little faster', 1.2: 'Fast', 1.4: 'Very fast' });

export { PTT_SHORTCUTS, voiceSettings };

/** "Normal (1×)". */
export function speedLabel(speed) {
  const name = SPEED_NAMES[speed];
  const times = `${String(speed).replace(/\.0$/, '')}×`;
  return name ? `${name} (${times})` : times;
}

// ---- What is read aloud --------------------------------------------------------------------

// What src/reply-text.mjs speakableText says in place of a code block or a formula.
const LEFT_OUT = /^(?:Code block omitted|Formula omitted)\.$/;

function endSentence(line) {
  const text = line.trim();
  if (!text) return '';
  return /[.!?:;…。！？।]["'”’)\]]*$/.test(text) ? text : `${text}.`;
}

/**
 * An answer as words to be read aloud, from the app's own Markdown reader (src/reply-text.mjs
 * speakableText: links are their words, tables their cells, a list item a sentence): no code
 * blocks (one "The code is on screen." at the end instead), no Markdown signs, no addresses. Past
 * `limit` characters it ends at a sentence and says the rest is on screen. '' when nothing is left.
 */
export function speakableAnswer(markdown, { limit = READ_LIMIT } = {}) {
  let code = false;
  const lines = [];
  for (const raw of speakableText(String(markdown ?? '')).split('\n')) {
    const line = raw.replace(/\bhttps?:\/\/[^\s)\]>]+/g, 'the link on screen').replace(/[*_~`#|]{2,}/g, ' ').replace(/\s+/g, ' ').trim();
    if (LEFT_OUT.test(line)) { code = true; continue; }
    if (line) lines.push(endSentence(line));
  }
  const text = lines.join(' ').replace(/\s+([.,!?;:])/g, '$1').trim();
  if (text.length > limit) {
    const room = Math.max(0, limit - REST_ON_SCREEN.length - 1);
    const head = text.slice(0, room + 1);
    const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
    const cut = sentence > room * 0.5 ? head.slice(0, sentence + 1) : `${head.slice(0, Math.max(head.lastIndexOf(' '), 1)).trim()}…`;
    return `${cut.trim()} ${REST_ON_SCREEN}`;
  }
  if (code) return text ? `${text} ${CODE_ON_SCREEN}` : CODE_ON_SCREEN;
  return text;
}

/**
 * Text in the parts it is read in: the first part short, so the voice starts soon, the next ones
 * up to `max` characters, each ending at a sentence (or, for a very long one, at a comma or space).
 */
export function speechParts(text, { first = 220, max = 600 } = {}) {
  const sentences = String(text ?? '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?…]["'”’)\]]*) /).filter(Boolean);
  const pieces = [];
  for (const raw of sentences) {
    let sentence = raw.trim();
    while (sentence.length > max) {
      const head = sentence.slice(0, max);
      const at = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '));
      const cut = at > max * 0.4 ? at + 1 : Math.max(head.lastIndexOf(' '), Math.floor(max * 0.6));
      pieces.push(sentence.slice(0, cut).trim());
      sentence = sentence.slice(cut).trim();
    }
    if (sentence) pieces.push(sentence);
  }
  const parts = [];
  let current = '';
  for (const piece of pieces) {
    const limit = parts.length ? max : first;
    if (current && current.length + 1 + piece.length > limit) {
      parts.push(current);
      current = piece;
    } else {
      current = current ? `${current} ${piece}` : piece;
    }
  }
  if (current) parts.push(current);
  return parts;
}

// ---- Push-to-talk ----------------------------------------------------------------------------

/** The keys of a push-to-talk choice on this system, or null when it is off. */
export function pttKeys(id, { mac = true } = {}) {
  const choice = id === 'default' || !PTT_SHORTCUTS.includes(id) ? (mac ? 'mod-shift-space' : 'ctrl-space') : id;
  if (choice === 'off') return null;
  if (choice === 'ctrl-space') return { ctrl: true, meta: false, shift: false, alt: false };
  if (choice === 'alt-space') return { ctrl: false, meta: false, shift: false, alt: true };
  return { ctrl: !mac, meta: mac, shift: true, alt: false };
}

const isSpace = (event) => event?.code === 'Space' || event?.key === ' ' || event?.key === 'Spacebar';

/** Whether a keydown is the push-to-talk keys (exactly those modifiers, and Space). */
export function pttMatches(event, id, { mac = true } = {}) {
  const keys = pttKeys(id, { mac });
  if (!keys || !event || event.isComposing || !isSpace(event)) return false;
  return Boolean(event.ctrlKey) === keys.ctrl && Boolean(event.metaKey) === keys.meta
    && Boolean(event.shiftKey) === keys.shift && Boolean(event.altKey) === keys.alt;
}

/** Whether a keyup lets go of the push-to-talk keys (Space, or one of its modifiers). */
export function pttReleased(event, id, { mac = true } = {}) {
  const keys = pttKeys(id, { mac });
  if (!keys || !event) return false;
  if (isSpace(event)) return true;
  return (keys.ctrl && event.key === 'Control') || (keys.meta && event.key === 'Meta')
    || (keys.shift && event.key === 'Shift') || (keys.alt && event.key === 'Alt');
}

/** How the keys are written: "⌘⇧Space" on a Mac, "Ctrl+Space" elsewhere; '' when off. */
export function pttLabel(id, { mac = true } = {}) {
  const keys = pttKeys(id, { mac });
  if (!keys) return '';
  if (mac) return `${keys.ctrl ? '⌃' : ''}${keys.alt ? '⌥' : ''}${keys.shift ? '⇧' : ''}${keys.meta ? '⌘' : ''}Space`;
  return [keys.ctrl ? 'Ctrl' : '', keys.alt ? 'Alt' : '', keys.shift ? 'Shift' : '', 'Space'].filter(Boolean).join('+');
}

/** The words of each choice in Settings. */
export function pttChoices({ mac = true } = {}) {
  return PTT_SHORTCUTS.map((id) => ({
    id,
    label: id === 'off' ? 'Off' : id === 'default' ? `${pttLabel(id, { mac })} (suggested)` : pttLabel(id, { mac }),
  })).filter((choice, index, all) => choice.id === 'default' || choice.id === 'off'
    || choice.label !== all[0].label.replace(' (suggested)', ''));
}

// ---- What hands-free sends by itself ----------------------------------------------------------

// Hands-free with nobody at the keyboard or the mouse: after this many answers in a row, or this
// long, voice mode asks before it sends again (a television or a colleague can be heard too).
export const HANDS_FREE_TURNS = 5;
export const HANDS_FREE_MS = 10 * 60_000;

// What a quiet or noisy room is often written down as. Heard alone, it is not a message.
const FILLERS = new Set([
  'you', 'thank you', 'thank you very much', 'thank you so much', 'thanks', 'thanks for watching', 'thank you for watching',
  'thank you so much for watching', 'subscribe', 'please subscribe', 'like and subscribe', 'bye', 'bye bye', 'the end',
  'uh', 'um', 'hmm', 'mm', 'mhm', 'ah', 'oh', 'music', 'applause', 'laughter', 'silence',
]);

/** How many words were heard. */
export function transcriptWords(text) {
  return (String(text ?? '').match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}]+)*/gu) || []).length;
}

/** Whether what was heard is only filler ("Thank you.", "you", "[Music]") or no words at all. */
export function fillerTranscript(text) {
  const plain = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return !plain || FILLERS.has(plain);
}

/**
 * What hands-free voice mode does with the words it heard: 'send', or why it does not send them
 * by itself: 'filler' (nothing a person would send), 'short' (one word alone), 'bypass' (Bypass
 * permissions are on: the user presses Send), 'unattended' (HANDS_FREE_TURNS answers or
 * HANDS_FREE_MS with no key or click). `hands`: the recording ended by itself (false: a person
 * ended it, so a word alone is meant).
 */
export function handsFreeWords(text, { hands = true, permission = 'basic', turns = 0, idleMs = 0 } = {}) {
  if (hands && fillerTranscript(text)) return 'filler';
  if (hands && transcriptWords(text) < 2) return 'short';
  if (permission === 'bypass') return 'bypass';
  if (turns >= HANDS_FREE_TURNS || idleMs >= HANDS_FREE_MS) return 'unattended';
  return 'send';
}

// ---- When voice does not work ------------------------------------------------------------

/**
 * Where voice's Top up goes (src/app.js topUp, lib/topup-link.cjs): the Voice credits page, which
 * sells voice characters and transcription minutes. The rail's Top up page sells the key's tokens
 * or credit, which voice does not use.
 */
export const VOICE_TOP_UP = Object.freeze({ next: '/voice/credits' });

/** What to say, and which button to offer ('topup', 'settings', 'retry'), for main's refusal. */
export function voiceNotice(error, { canRetry = false } = {}) {
  const text = typeof error?.message === 'string' && error.message ? error.message : 'Voice did not work. Try again.';
  if (error?.code === 'NO_CREDITS' || error?.code === 'NO_MINUTES') return { text, action: 'topup' };
  if (error?.code === 'MIC_BLOCKED') return { text, action: 'settings' };
  const final = ['NO_KEY', 'KEY_REFUSED', 'SPEND_LIMIT', 'MONTHLY_CAP', 'INVALID_INPUT', 'TOO_LONG', 'CANCELLED'].includes(error?.code);
  return { text, ...(canRetry && !final ? { action: 'retry' } : {}) };
}
