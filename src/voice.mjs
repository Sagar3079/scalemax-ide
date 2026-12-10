/**
 * Voice mode, the parts without a page (src/voice-ui.js draws and plays; lib/voice.cjs and
 * lib/dictation.cjs talk to ScaleMax):
 *   - what of an answer is read aloud (speakableAnswer) and in which parts (speechParts);
 *   - the push-to-talk keys (pttMatches, pttReleased, pttLabel);
 *   - the settings' choices and what to say when voice does not work (voiceNotice).
 */

/** How much of one answer is read aloud; the rest stays on screen. */
export const READ_LIMIT = 1500;
export const REST_ON_SCREEN = 'The rest is on screen.';
export const CODE_ON_SCREEN = 'The code is on screen.';

/** Speeds offered in Settings (the gateway takes 0.6 to 1.5). */
export const VOICE_SPEEDS = Object.freeze([0.8, 0.9, 1, 1.1, 1.2, 1.4]);
const SPEED_NAMES = Object.freeze({ 0.8: 'Slow', 0.9: 'A little slower', 1: 'Normal', 1.1: 'A little faster', 1.2: 'Fast', 1.4: 'Very fast' });

/** The push-to-talk keys a person can pick ('default' is ⌘⇧Space on a Mac, Ctrl+Space elsewhere). */
export const PTT_SHORTCUTS = Object.freeze(['default', 'ctrl-space', 'mod-shift-space', 'alt-space', 'off']);

const VOICE_ID = /^smv_[0-9a-f]{10}$/;

/** The voice settings, cleaned (src/domain.mjs normalizeSettings keeps them with the others). */
export function voiceSettings(value) {
  const source = value && typeof value === 'object' ? value : {};
  const speed = Number(source.voiceSpeed);
  return {
    voiceId: typeof source.voiceId === 'string' && VOICE_ID.test(source.voiceId) ? source.voiceId : '',
    voiceSpeed: Number.isFinite(speed) && speed >= 0.6 && speed <= 1.5 ? Math.round(speed * 20) / 20 : 1,
    voiceAutoSend: source.voiceAutoSend === true,
    voiceReadAloud: source.voiceReadAloud === true,
    voiceShortcut: PTT_SHORTCUTS.includes(source.voiceShortcut) ? source.voiceShortcut : 'default',
  };
}

/** "Normal (1×)". */
export function speedLabel(speed) {
  const name = SPEED_NAMES[speed];
  const times = `${String(speed).replace(/\.0$/, '')}×`;
  return name ? `${name} (${times})` : times;
}

// ---- What is read aloud --------------------------------------------------------------------

function endSentence(line) {
  const text = line.trim();
  if (!text) return '';
  return /[.!?:;…,]["'”’)\]]*$/.test(text) ? text : `${text}.`;
}

/**
 * An answer as words to be read aloud: no code blocks, no Markdown signs, a link becomes its text,
 * a table its cells, a list item a sentence. Past `limit` characters it ends at a sentence and
 * says the rest is on screen. '' when nothing is left to read.
 */
export function speakableAnswer(markdown, { limit = READ_LIMIT } = {}) {
  let text = String(markdown ?? '').replace(/\r\n?/g, '\n').replace(/[\u0001\u0002]/g, ' ');
  let code = false;
  // Fenced blocks (``` and ~~~), closed or running to the end; display maths.
  text = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[ \t]*(?=\n|$)|(?![\s\S]))/gm, () => { code = true; return '\n\n'; });
  text = text.replace(/\$\$[\s\S]*?\$\$/g, ' ');
  // Indented code: four spaces or a tab, after an empty line.
  text = text.replace(/(^|\n\n)((?:(?: {4}|\t)[^\n]*(?:\n|(?![\s\S])))+)/g, (_all, before) => { code = true; return `${before}\n`; });
  // Inline code keeps its words as they are: held aside until the signs around them are gone.
  const spans = [];
  text = text.replace(/`+([^`\n]+?)`+/g, (_all, inner) => `\u0001${spans.push(inner.trim()) - 1}\u0002`);
  // Addresses are not read out; HTML comments and tags go.
  text = text.replace(/<(?:https?|mailto):[^>\s]+>/g, 'the link on screen');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<\/?[A-Za-z][^>\n]*>/g, ' ');
  // Pictures say nothing; links say their text; reference definitions go.
  text = text.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ').replace(/!\[[^\]\n]*\]\[[^\]\n]*\]/g, ' ');
  text = text.replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1').replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1');
  text = text.replace(/^[ \t]*\[[^\]\n]+\]:[ \t]*\S+.*$/gm, '');
  text = text.replace(/\bhttps?:\/\/[^\s)\]>]+/g, 'the link on screen');
  const lines = [];
  for (let line of text.split('\n')) {
    if (/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/.test(line)) { lines.push(''); continue; }
    // A table: its separator row goes, the cells are read with a pause between them.
    if (/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/.test(line) && line.includes('-')) continue;
    if (/^[ \t]*\|.*\|[ \t]*$/.test(line)) {
      line = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()).filter(Boolean).join(', ');
      lines.push(endSentence(line));
      continue;
    }
    const heading = /^[ \t]*#{1,6}[ \t]+(.*?)[ \t#]*$/.exec(line);
    if (heading) { lines.push(endSentence(heading[1]), ''); continue; }
    line = line.replace(/^[ \t]*(>[ \t]?)+/, '');
    const item = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/.exec(line);
    if (item) { lines.push(endSentence(item[1]), ''); continue; }
    lines.push(line);
  }
  text = lines.join('\n');
  // Emphasis and strike-through keep their words; a stray sign is dropped.
  text = text.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2').replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1');
  text = text.replace(/(^|[\s(“"'])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,!?:;”"']|$)/g, '$1$2');
  text = text.replace(/(^|[\s(“"'])_(?=\S)([^_\n]*?\S)_(?=[\s).,!?:;”"']|$)/g, '$1$2');
  text = text.replace(/\*+/g, ' ').replace(/`+/g, ' ').replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');
  text = text.replace(/\u0001(\d+)\u0002/g, (_all, index) => spans[Number(index)] ?? '');
  // Paragraphs: an empty line ends a sentence; lines inside one run on.
  text = text.split(/\n[ \t]*\n+/).map((paragraph) => paragraph.replace(/\s+/g, ' ').trim()).filter(Boolean).map(endSentence).join(' ');
  text = text.replace(/\s+([.,!?;:])/g, '$1').replace(/([.!?])\.+(?=\s|$)/g, '$1').trim();
  if (text.length > limit) {
    const room = Math.max(0, limit - REST_ON_SCREEN.length - 1);
    const head = text.slice(0, room + 1);
    const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
    const cut = sentence > room * 0.5 ? head.slice(0, sentence + 1) : `${head.slice(0, Math.max(head.lastIndexOf(' '), 1)).trim()}…`;
    return `${cut.trim()} ${REST_ON_SCREEN}`;
  }
  if (code && text) return `${text} ${CODE_ON_SCREEN}`;
  return code ? CODE_ON_SCREEN : text;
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

// ---- When voice does not work ------------------------------------------------------------

/** What to say, and which button to offer ('topup', 'settings', 'retry'), for main's refusal. */
export function voiceNotice(error, { canRetry = false } = {}) {
  const text = typeof error?.message === 'string' && error.message ? error.message : 'Voice did not work. Try again.';
  if (error?.code === 'NO_CREDITS' || error?.code === 'NO_MINUTES') return { text, action: 'topup' };
  if (error?.code === 'MIC_BLOCKED') return { text, action: 'settings' };
  const final = ['NO_KEY', 'KEY_REFUSED', 'SPEND_LIMIT', 'MONTHLY_CAP', 'INVALID_INPUT', 'TOO_LONG', 'CANCELLED'].includes(error?.code);
  return { text, ...(canRetry && !final ? { action: 'retry' } : {}) };
}
