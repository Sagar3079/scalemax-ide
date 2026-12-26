/**
 * The head of a chat: its name (a click renames it), its folder, and at the right what it uses, in
 * one button that opens Usage in the side panel. src/meter-ui.js works the figures out and keeps the
 * pace; this file writes them, and only what changed. src/app.js calls renderChatCrumb and
 * renderContextMeter whenever the chat, its usage or the model changes.
 */
import { isUserDraft } from './domain.mjs';
import { MAX_TASK_NAME } from './task-list.mjs';
import { contextWindowOf, headerWords, modelTitle, onFigures, paintFigures } from './meter-ui.js';
import { renameTask } from './task-menu-ui.js';
import { usageShown } from './usage-tab.js';

export { contextWindowOf };

// A title gives way to the folder and the figures only from this width on, and never below the least.
const TITLE_ROOM = 320;
const TITLE_LEAST = 80;
// The field for a new name wants this much.
const FIELD_ROOM = 200;
// A folder with a long name is cut, but says at least this much.
const FOLDER_LEAST = 80;
// What has left the header when there is little room, in this order: nothing, "at official price", the
// word "context", the speed (then the title shortens), the folder, which stands in the tray under the
// message box from then on, the context. The amount stays (meter.css).
const FIT_STEPS = 5;
const TITLE_SHORTENS = 3;
const FOLDER_LEAVES = 4;

const $ = (selector) => document.querySelector(selector);

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

// ---- The name and the folder ------------------------------------------------------------------------

const naming = { id: '', input: null };
let drawnCrumb = '';

/** The line above the conversation. */
export function renderChatCrumb(app) {
  const crumb = $('#chat-crumb');
  if (!crumb) return;
  const task = app.currentTask();
  if (naming.input && naming.id !== task?.id) endNaming(app, { save: true });
  const folder = app.taskFolderShown();
  const name = task && !isUserDraft(task) ? task.title : 'New chat';
  const path = folder ? [folder.path, app.workspace?.branch && folder.path === app.workspace.root ? `Branch ${app.workspace.branch}` : ''].filter(Boolean).join(' · ') : '';
  const drawn = JSON.stringify([task?.id, name, folder?.name, path]);
  // Drawn again only when it says something else: the keyboard focus on the name stays.
  if (!naming.input && (drawn !== drawnCrumb || !crumb.firstChild)) {
    const focused = crumb.contains?.(document.activeElement);
    const title = element('button', 'chat-crumb-title', name);
    title.dataset.hint = 'Rename';
    title.title = 'Rename';
    title.addEventListener('click', () => startNaming(app));
    const place = folder ? element('span', 'chat-crumb-folder', folder.name) : null;
    if (place) place.title = path;
    crumb.replaceChildren(title, ...(place ? [place] : []));
    drawnCrumb = drawn;
    if (focused) title.focus();
    fitHeader();
  }
  paintFigures(app);
}

/** A field in place of the name: Enter or leaving it saves, Escape keeps the old one. */
function startNaming(app) {
  const task = app.currentTask();
  const crumb = $('#chat-crumb');
  if (!task || !crumb || isUserDraft(task) || naming.input) return;
  const input = element('input', 'chat-crumb-name');
  input.type = 'text';
  input.maxLength = MAX_TASK_NAME;
  input.value = task.title;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Name of this chat');
  input.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();
    endNaming(app, { save: event.key === 'Enter', focus: true });
  });
  // Not when the whole window loses the focus: the name is still being written.
  input.addEventListener('blur', () => { if (naming.input === input && document.hasFocus()) endNaming(app, { save: true }); });
  Object.assign(naming, { id: task.id, input });
  crumb.replaceChildren(input);
  fitHeader();
  input.focus();
  input.select();
}

function endNaming(app, { save = false, focus = false } = {}) {
  const { id, input } = naming;
  Object.assign(naming, { id: '', input: null });
  drawnCrumb = '';
  const task = app.tasks.find((item) => item.id === id);
  if (save && task) renameTask(app, task, input.value);
  if (id === app.currentTaskId) renderChatCrumb(app);
  if (focus) $('.chat-crumb-title')?.focus();
}

// ---- The figures --------------------------------------------------------------------------------------

// The widest each figure was while the reply works, digits as zeros (they are all as wide): the slot
// keeps that room, so "98" and "102" do not push what stands beside them.
const rooms = { chat: '', speed: '', context: '', price: '' };
const SLOTS = [['speed', '#chat-meter-figures', '#chat-meter-figures'], ['context', '#context-meter', '#context-meter-label'], ['price', '#price-meter', '#price-meter']];
const slotNodes = new WeakMap();

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// The three pieces of one figure, made once: the number in ink, its words muted, and the word that
// leaves first.
function piecesOf(host) {
  let pieces = slotNodes.get(host);
  if (!pieces) {
    const make = (figure, words) => [element('span', 'context-meter-figure', figure), element('span', 'context-meter-words', words)];
    const [figure, words] = make('', '');
    const noun = element('span', 'context-meter-words context-meter-noun', '');
    host.replaceChildren(figure, words, noun);
    pieces = { figure, words, noun, hint: '' };
    slotNodes.set(host, pieces);
  }
  return pieces;
}

const shapeOf = (figure) => figure.replace(/\d/g, '0');

/** Writes the figures into the header; its room is looked at again only when a slot got wider, came or went. */
function drawHeader(app, figures) {
  const button = $('#chat-meter');
  if (!button) return undefined;
  const chat = app.currentTaskId || '';
  const words = headerWords(figures, (id) => modelTitle(app, id));
  const keep = figures.running && rooms.chat === chat;
  if (rooms.chat !== chat) rooms.chat = chat;
  let changed = false;
  for (const [key, slotId, hostId] of SLOTS) {
    const slot = $(slotId);
    const host = $(hostId);
    if (!slot || !host) continue;
    const value = words[key];
    if (slot.hidden !== !value) {
      slot.hidden = !value;
      changed = true;
    }
    if (!value) {
      rooms[key] = '';
      continue;
    }
    const pieces = piecesOf(host);
    const shape = shapeOf(value.figure);
    const room = keep && rooms[key].length > shape.length ? rooms[key] : shape;
    if (room !== rooms[key]) changed = true;
    rooms[key] = room;
    if (pieces.figure.dataset.room !== room) pieces.figure.dataset.room = room;
    setText(pieces.figure, value.figure);
    if (pieces.words.textContent !== value.words) changed = true;
    setText(pieces.words, value.words);
    // Without a limit "62k context" needs its noun.
    const noun = value.noun || '';
    setText(pieces.noun, noun);
    pieces.noun.classList.toggle('is-needed', !value.words);
    slot.classList.toggle('is-quiet', Boolean(value.quiet));
    if (pieces.hint !== value.hint) {
      pieces.hint = value.hint;
      slot.title = value.hint;
    }
  }
  const shown = SLOTS.map(([key]) => words[key]).filter(Boolean);
  if (button.hidden !== !shown.length) {
    button.hidden = !shown.length;
    changed = true;
  }
  // Its name says the figures when they rest. While they move it stays the same, or a screen reader
  // would read every step of a focused button.
  const label = figures.running ? 'Usage of this chat'
    : `Usage of this chat: ${shown.map((value) => `${value.figure}${value.words}${value.noun || ''}`.replace('tokens/s', 'tokens a second')).join(', ')}`;
  if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
  if (changed) fitHeader();
  return undefined;
}
onFigures(drawHeader);

/**
 * Lets the parts of the header go, in the order of FIT_STEPS, until the rest fits: measured, because
 * a short name needs less room than a long one. Where the chat works is always said, here or in the tray.
 */
export function fitHeader(header = $('#chat-header')) {
  if (!header?.clientWidth) return null;
  const title = header.querySelector('.chat-crumb-title');
  const field = header.querySelector('.chat-crumb-name');
  const folder = header.querySelector('.chat-crumb-folder');
  const cut = (node, room = Infinity) => Boolean(node) && node.clientWidth < Math.min(node.scrollWidth, room) - 1;
  const spills = () => header.scrollWidth > header.clientWidth;
  header.dataset.fit = '0';
  if (title) title.style.minWidth = '0px';
  if (folder) folder.style.minWidth = `${Math.min(FOLDER_LEAST, folder.scrollWidth)}px`;
  let step = 0;
  for (; step < FIT_STEPS; step += 1) {
    header.dataset.fit = String(step);
    if (spills()) continue;
    if (field ? field.clientWidth >= FIELD_ROOM : !cut(title, step < TITLE_SHORTENS ? TITLE_ROOM : TITLE_LEAST) && !(step < FOLDER_LEAVES && cut(folder, FOLDER_LEAST))) break;
  }
  header.dataset.fit = String(step);
  // (While the name is being written the folder is not drawn: it stays where it was.)
  if (!field) $('.chat-page')?.classList.toggle('folder-in-tray', Boolean(folder) && step >= FOLDER_LEAVES);
  if (title) {
    title.style.minWidth = `${Math.min(TITLE_LEAST, title.scrollWidth)}px`;
    // Its hint says what a click does, and the whole name only where it is cut.
    const hint = cut(title) ? `Rename "${title.textContent}"` : 'Rename';
    if (title.dataset.hint !== hint) {
      title.dataset.hint = hint;
      title.title = hint;
    }
  }
  return step;
}

/** The figures of the chat on screen (src/app.js, src/composer-ui.js: the chat, a reply or the model changed). */
export function renderContextMeter(app) {
  paintFigures(app);
}

export function bindChatHeader(app) {
  const button = $('#chat-meter');
  // The figures open Usage; pressed again they put it away, like the panel button beside them.
  button?.addEventListener('click', () => { if (usageShown()) app.closeSide(); else app.openSide('usage'); });
  const mark = () => {
    if (!button) return;
    const open = usageShown();
    if (button.getAttribute('aria-expanded') === String(open)) return;
    button.setAttribute('aria-expanded', String(open));
    button.title = open ? 'Hide usage' : 'Show usage';
  };
  mark();
  document.addEventListener('scalemax:side', () => {
    mark();
    if (!usageShown()) app.costPanelTaskId = '';
    paintFigures(app);
  });
  // Settings and the model may have changed on another page.
  document.addEventListener('scalemax:view', () => paintFigures(app));
  const header = $('#chat-header');
  if (header && typeof ResizeObserver === 'function') new ResizeObserver(() => fitHeader(header)).observe(header);
  document.fonts?.ready?.then(() => fitHeader(header));
}

// ---- /cost -------------------------------------------------------------------------------------------------

/** "/cost" opens Usage beside the chat; Escape in the empty message box closes it again (app.composerEscape). */
export function showCostPanel(app) {
  app.openSide?.('usage');
  app.costPanelTaskId = app.currentTaskId || '';
}

export function closeCostPanel(app) {
  app.costPanelTaskId = '';
  if (usageShown()) app.closeSide?.();
}
