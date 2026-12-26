/**
 * Small helps of the message box:
 *   - words that clearly ask for a picture or a video, in a chat: one press switches to making one,
 *     with the words kept (a chat model can only describe it). An offer, never in the way;
 *   - the Up arrow in an empty box brings back the last message, again for the one before it.
 */
import { typedWords } from './domain.mjs';
import { mediaModels, currentMediaModel, switchComposer } from './composer-ui.js';
import { mediaMode } from './media-ui.js';
import { draftOf } from './drafts.js';

const $ = (selector) => document.querySelector(selector);
const LOOK_MS = 350;

// ---- Asking for a picture ---------------------------------------------------------------
// The web chat's rules (its lib/chat/image-intent.ts), tuned to be quiet: a missed request costs
// nothing, a false alarm nags. English, Hindi in Latin letters and in Devanagari.

const set = (words) => new Set(words.split(' '));
const MAKE = set('make create generate design render produce draw paint sketch illustrate');
// These say "picture" without naming one ("draw a cat").
const DRAW = set('draw paint sketch illustrate');
const PICTURE = set('image images img picture pictures pic pics photo photos poster posters logo logos banner banners illustration '
  + 'illustrations drawing drawings artwork painting wallpaper wallpapers thumbnail thumbnails flyer flyers sticker stickers avatar '
  + 'avatars icon icons meme memes sketch portrait cartoon infographic tasveer tasvir tasveeren chitra photu foto '
  + 'तस्वीर फोटो फ़ोटो इमेज पोस्टर लोगो चित्र बैनर पिक्चर');
const VIDEO = set('video videos clip clips reel reels animation animations वीडियो विडियो');
// "make the picture bigger" is about one that exists.
const EXISTING = set('the this that these those my your his her its our their it');
// Drawn as text, not as a picture.
const NOT_DRAWN = set('conclusion conclusions attention up out near back table tables chart charts graph graphs diagram diagrams flowchart '
  + 'flowcharts line lines comparison parallel parallels lesson lessons plan blood money salary water');
const FILLER = set('me us a an some one ek two three cute simple nice beautiful small big little quick colourful colorful realistic');
const HINDI_HELPERS = set('do de dena dijiye dijie dein karo kar kardo karke chahiye sakte sakti sakta hai ho');
const HINDI_MAKE = /^(?:bana|bna|banaa)(?:o|do|de|dena|dijiye|dijie|iye|ie|ye|yein|ein|en|ke|na)?$|^बना(?:ओ|दो|इए|इये|एं|ये|ना|के|ो)?$/;
const WITH_KARO = set('generate create design draw make');
// How-to and coding questions, and things about a picture that are work in a file or on a page.
const NOT_A_REQUEST = /\b(?:how (?:do|can|to|should|would)|what(?:'s|’s| is| are)|why|css|html|svg|javascript|typescript|python|java|php|react|code|script|function|component|api|sql|(?<!for (?:my|our|the|a) )website|web page|landing page|slide|slides|presentation|resize|compress|crop|convert|upload|download|format|alt text|caption|extension|pixels?|file size|in excel|in word|folder|player|editor|transcript|summary)\b/;

/** 'image' or 'video' when the words clearly ask for a new one, else ''. */
export function askedFor(text) {
  const raw = String(text || '').trim();
  if (raw.length < 6 || raw.length > 600 || raw.startsWith('/') || raw.includes('```')) return '';
  const lower = raw.toLowerCase();
  if (NOT_A_REQUEST.test(lower)) return '';
  const words = lower.split(/[\s.,!?;:()"“”‘’'`[\]{}/\\|*_~<>=+-]+/).filter(Boolean).slice(0, 40);
  const kindOf = (word) => (VIDEO.has(word) ? 'video' : PICTURE.has(word) ? 'image' : '');
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (MAKE.has(word)) {
      for (const next of words.slice(index + 1, index + 7)) {
        if (EXISTING.has(next)) break;
        if (kindOf(next)) return kindOf(next);
      }
      if (DRAW.has(word)) {
        const head = words.slice(index + 1, index + 7).find((next) => !FILLER.has(next));
        if (head && HINDI_HELPERS.has(head)) {
          // "cat draw karo": the thing comes first in Hindi.
          if (index > 0 && !NOT_DRAWN.has(words[index - 1])) return 'image';
        } else if (head && !EXISTING.has(head) && !NOT_DRAWN.has(head)) return 'image';
      }
    }
    // "poster banao", "logo generate karo"
    if (kindOf(word)) {
      const after = words.slice(index + 1, index + 5);
      if (after.some((next, at) => HINDI_MAKE.test(next) || (WITH_KARO.has(next) && HINDI_HELPERS.has(words[index + at + 2] || '')))) return kindOf(word);
    }
  }
  return '';
}

/**
 * The message the arrow keys bring back. `list`: the task's messages, oldest first; `at`: the one
 * shown now (list.length: none). Returns { at, text } or null when there is nothing to show.
 */
export function recallStep(list, at, key) {
  if (key === 'ArrowUp') return at > 0 ? { at: at - 1, text: list[at - 1] } : null;
  if (key === 'ArrowDown' && at < list.length) return { at: at + 1, text: at + 1 < list.length ? list[at + 1] : '' };
  return null;
}

// ---- The offer --------------------------------------------------------------------------

// `chat`: whose words are looked at; `quiet`: the chats whose words stay a chat, as the user said.
const state = { app: null, chat: '', kind: '', quiet: new Set(), switched: '', timer: 0 };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function action(className, text, run) {
  const node = element('button', className, text);
  node.addEventListener('click', run);
  return node;
}

/** The model that makes a picture ('image') or a video: the last one used, else the first there is; null for none. */
export function offered(app, kind) {
  return currentMediaModel(app, kind) || mediaModels(app.providerCatalog, kind).find((model) => model.available !== false) || null;
}

function draw() {
  const strip = $('#composer-offer');
  if (!strip) return;
  const { kind, switched } = state;
  strip.hidden = !kind && !switched;
  if (strip.hidden) {
    strip.replaceChildren();
    return;
  }
  strip.dataset.kind = kind || switched;
  if (switched) {
    strip.replaceChildren(element('span', 'composer-offer-text', `Your words become ${switched === 'image' ? 'a picture' : 'a video'}.`),
      action('button compact', 'Back to chat', () => void back()));
    return;
  }
  strip.replaceChildren(element('span', 'composer-offer-text', `Make ${kind === 'image' ? 'a picture' : 'a video'} of this? A chat can only describe one.`),
    action('button secondary compact', kind === 'image' ? 'Make a picture' : 'Make a video', () => void accept()),
    action('button compact', 'Keep as chat', () => { state.quiet.add(state.chat); show(''); $('#chat-input')?.focus(); }));
}

function show(kind) {
  if (state.kind === kind) return;
  state.kind = kind;
  draw();
}

async function accept() {
  const { app, kind } = state;
  const model = offered(app, kind);
  if (!model) return;
  if (!(await switchComposer(app, kind, model.id))) return;
  state.kind = '';
  state.switched = kind;
  draw();
  $('#chat-input')?.focus();
}

async function back() {
  state.quiet.add(state.chat);
  if (!(await switchComposer(state.app, 'chat'))) return;
  state.switched = '';
  draw();
  $('#chat-input')?.focus();
}

/** Looks at what is in the message box now. */
function look() {
  const { app } = state;
  const text = $('#chat-input')?.value || '';
  if (!text.trim()) state.quiet.delete(state.chat);
  if (state.switched && mediaMode(app) !== state.switched) {
    state.switched = '';
    draw();
  }
  const draft = draftOf(app.currentTaskId);
  const fits = app.provider?.configured && !state.quiet.has(state.chat) && !state.switched && !mediaMode(app) && !draft.files.length;
  const kind = fits ? askedFor(text) : '';
  show(kind && offered(app, kind) ? kind : '');
}

function lookSoon() {
  clearTimeout(state.timer);
  // Gone at once when the box is emptied (sent); shown only once typing rests.
  if (!$('#chat-input')?.value.trim()) look();
  else state.timer = setTimeout(look, LOOK_MS);
}

// ---- The last message again -------------------------------------------------------------

const recall = { taskId: '', at: -1, text: '' };

function onArrow(event) {
  if (!['ArrowUp', 'ArrowDown'].includes(event.key) || event.defaultPrevented || event.isComposing
    || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
  const { app } = state;
  const input = event.target;
  const shown = recall.taskId === app.currentTaskId && recall.text !== '' && input.value === recall.text;
  if (input.value && !shown) return;
  // Inside a longer message the arrows move the caret first.
  if (shown && (input.selectionStart !== input.selectionEnd
    || (event.key === 'ArrowUp' ? input.value.slice(0, input.selectionStart) : input.value.slice(input.selectionEnd)).includes('\n'))) return;
  const list = typedWords(app.currentTask?.()?.messages);
  const step = recallStep(list, shown ? Math.min(recall.at, list.length) : list.length, event.key);
  if (!step) return;
  event.preventDefault();
  Object.assign(recall, { taskId: app.currentTaskId, at: step.at, text: step.text });
  input.value = step.text;
  input.setSelectionRange(step.text.length, step.text.length);
  app.updateSendEnabled?.();
}

export function bindComposerHelp(app) {
  const input = $('#chat-input');
  const bar = $('#dictation-bar');
  if (!input) return;
  state.app = app;
  state.chat = app.currentTaskId;
  if (bar?.before && !$('#composer-offer')) {
    const strip = element('div', 'composer-offer');
    strip.id = 'composer-offer';
    strip.setAttribute('role', 'status');
    strip.hidden = true;
    bar.before(strip);
  }
  input.addEventListener('input', lookSoon);
  input.addEventListener('keydown', onArrow);
  window.addEventListener?.('scalemax:composer-mode', look);
}

/** Something else emptied or filled the box: a message was sent, another task is on screen (src/app.js updateSendEnabled). */
export function renderComposerHelp() {
  if (!state.app) return;
  // The offer, and what became of it, belong to the chat they were made in.
  if (state.chat !== state.app.currentTaskId) {
    Object.assign(state, { chat: state.app.currentTaskId, kind: '', switched: '' });
    draw();
    lookSoon();
  } else if (state.kind || state.switched) lookSoon();
}
