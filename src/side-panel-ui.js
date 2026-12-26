/**
 * The side panel beside the chat (#side-panel): the files of the chat's folder and the editor, what
 * changed, commands in it, and what the chat used (Usage, src/usage-tab.js). app.openSide(tab) and
 * app.closeSide() are its two doors; for the user they are the button at the right end of the strip,
 * there for every chat, and "Hide" in the panel itself. It shows beside the chat only, and each chat
 * remembers whether it is open: a new one starts without it. In a window too narrow for both it covers
 * the chat (shell.css): then it opens only when it is asked for, "Back to chat" stands in it, and
 * anything that brings up a chat puts it away. The parts stay in the page while it is closed.
 *
 * Says 'scalemax:side' on the document with { tab } as it opens or changes, { tab: null } closed.
 */
import { bindChangesPanel } from './changes-panel-ui.js';

export const SIDE_TABS = Object.freeze(['files', 'changes', 'terminal', 'usage']);
export const PANEL_MIN = 320;
export const PANEL_DEFAULT = 400;
export const CHAT_MIN = 400;
export const PANEL_GAP = 8;
// A narrower window has no room for both (the same width as in shell.css).
export const COVER_UNDER = 780;
const KEY = 'scalemax-side-panel';
const KEY_STEP = 16;

const $ = (selector) => document.querySelector(selector);
// covers: there is no room for both; parked: it was put away for that, and comes back with the room.
// chat: the one on screen; last: whether it was open in the last chat that is not a new one.
const state = { open: false, tab: 'files', width: PANEL_DEFAULT, covers: false, parked: false, chat: '', last: false };
// By chat, in this session: { open, tab }.
const chats = new Map();

/** A panel width that leaves the chat its least width in a row of `row` pixels. */
export function panelWidth(width, row) {
  const most = Math.max(PANEL_MIN, (Number.isFinite(row) ? row : Infinity) - CHAT_MIN - PANEL_GAP);
  return Math.round(Math.min(Math.max(Number.isFinite(width) ? width : PANEL_DEFAULT, PANEL_MIN), most));
}

function read() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(KEY) || '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function save() {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ open: state.last, tab: state.tab, width: state.width }));
  } catch { /* it opens as usual next time */ }
}

/** The tab on screen, or null while the panel is closed. */
export function sideTab() {
  return state.open ? state.tab : null;
}

/** Whether the panel hides the chat now. */
export function sideCovers() {
  return state.open && state.covers;
}

// The room for the chat and the panel together: the row without its margins.
function rowWidth() {
  const row = $('#main-content');
  return row?.clientWidth ? row.clientWidth - 2 * PANEL_GAP : Infinity;
}

function draw() {
  const panel = $('#side-panel');
  const splitter = $('#side-splitter');
  if (!panel) return;
  panel.hidden = !state.open;
  if (splitter) {
    const row = rowWidth();
    splitter.hidden = !state.open;
    splitter.setAttribute('aria-valuemin', String(PANEL_MIN));
    splitter.setAttribute('aria-valuemax', String(panelWidth(10_000, Number.isFinite(row) ? row : 1600)));
    splitter.setAttribute('aria-valuenow', String(panelWidth(state.width, row)));
  }
  panel.style.setProperty('--side-width', `${state.width}px`);
  const button = $('#side-btn');
  button?.setAttribute('aria-expanded', String(state.open));
  button?.classList?.toggle('is-on', state.open);
  // What is covered is out of the way of the keyboard, too; Home and the other pages never are.
  const card = $('#page-card');
  if (card) card.inert = sideCovers() && card.dataset.view === 'chat';
  for (const tab of document.querySelectorAll('.side-tabs [data-side]')) {
    const selected = tab.dataset.side === state.tab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  for (const view of document.querySelectorAll('.side-view[data-side-view]')) view.hidden = view.dataset.sideView !== state.tab;
}

// A new chat, in which nothing was sent yet.
const isNew = (app) => {
  const task = app?.currentTask?.();
  return Boolean(task) && !task.messages?.length;
};

function note(app) {
  if (!isNew(app)) state.last = state.open;
  save();
}

function tell() {
  document.dispatchEvent?.(new CustomEvent('scalemax:side', { detail: { tab: sideTab() } }));
}

/** Opens the panel at `tab` (the one it showed last for anything else). */
export function openSide(app, tab = state.tab) {
  const panel = $('#side-panel');
  if (!panel) return;
  const next = SIDE_TABS.includes(tab) ? tab : state.tab;
  const opens = !state.open;
  const changed = opens || next !== state.tab;
  Object.assign(state, { open: true, tab: next, parked: false });
  draw();
  // It comes in from the side as it opens, not as its tabs change (shell.css).
  if (opens) panel.classList?.add('is-opening');
  if (!changed) return;
  note(app);
  if (sideCovers()) $(`#side-tab-${next}`)?.focus();
  if (next === 'changes') void app.refreshGit?.({ quiet: true });
  tell();
}

export function closeSide(app, { keep = true } = {}) {
  if (!state.open) return;
  const panel = $('#side-panel');
  const inside = panel?.contains(document.activeElement);
  panel?.classList?.remove('is-opening');
  state.open = false;
  draw();
  if (keep) note(app);
  // The keyboard goes to the button that opens it again, or, should that not be there, to the message box.
  if (inside) {
    const button = $('#side-btn');
    (button?.getClientRects?.().length === 0 ? $('#chat-input') : button)?.focus();
  }
  tell();
}

// Another chat is on screen: the panel as it was in that one.
function showChat(app, id) {
  if (!id || id === state.chat) return;
  if (state.chat) chats.set(state.chat, { open: state.open || state.parked, tab: state.tab });
  state.chat = id;
  const own = chats.get(id) || { open: !isNew(app) && state.last, tab: state.tab };
  const before = sideTab();
  $('#side-panel')?.classList?.remove('is-opening');
  // (One that covers the chat waits until it is asked for, or there is room.)
  Object.assign(state, { open: own.open && !state.covers, parked: own.open && state.covers, tab: own.tab });
  draw();
  if (sideTab() !== before) tell();
}

/** An empty chat is used again as a new one: it starts without the panel, like any new chat. */
export function forgetSide(id) {
  if (id !== state.chat) chats.delete(id);
}

/** A chat was asked for: a panel that covers it goes. */
export function uncover(app) {
  if (sideCovers()) closeSide(app, { keep: false });
}

// The window got narrower or wider. A panel the user is working in stays, over the chat; any other
// makes way for the chat and comes back when there is room again.
function follow(app, width) {
  const covers = width > 0 && width < COVER_UNDER;
  if (covers !== state.covers) {
    state.covers = covers;
    if (covers && state.open && !$('#side-panel')?.contains(document.activeElement)) {
      closeSide(app, { keep: false });
      state.parked = true;
      return;
    }
    if (!covers && state.parked) {
      openSide(app);
      return;
    }
  }
  if (state.open) draw();
}

function bindSplitter() {
  const splitter = $('#side-splitter');
  const panel = $('#side-panel');
  if (!splitter || !panel) return;
  const set = (width, { keep = false } = {}) => {
    state.width = panelWidth(width, rowWidth());
    panel.style.setProperty('--side-width', `${state.width}px`);
    splitter.setAttribute('aria-valuenow', String(state.width));
    if (keep) save();
  };
  splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
    const from = event.clientX;
    const width = panel.getBoundingClientRect().width;
    const move = (next) => set(width - (next.clientX - from));
    const up = () => {
      splitter.classList.remove('is-dragging');
      for (const [type, listener] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) splitter.removeEventListener(type, listener);
      save();
    };
    splitter.classList.add('is-dragging');
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up);
    splitter.addEventListener('pointercancel', up);
  });
  splitter.addEventListener('keydown', (event) => {
    const width = panel.getBoundingClientRect().width;
    const to = { ArrowLeft: width + KEY_STEP, ArrowRight: width - KEY_STEP, Home: 10_000, End: PANEL_MIN }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    set(to, { keep: true });
  });
  splitter.addEventListener('dblclick', () => set(PANEL_DEFAULT, { keep: true }));
}

export function bindSidePanel(app) {
  const panel = $('#side-panel');
  if (!panel) return;
  const saved = read();
  if (SIDE_TABS.includes(saved.tab)) state.tab = saved.tab;
  if (Number.isFinite(saved.width)) state.width = Math.max(PANEL_MIN, Math.min(1600, saved.width));
  const shell = $('#app-shell');
  state.covers = Boolean(shell?.clientWidth) && shell.clientWidth < COVER_UNDER;
  // A narrow window starts with the chat.
  // A new chat starts without it.
  state.last = saved.open === true;
  state.chat = app.currentTaskId || '';
  const wanted = state.last && !isNew(app);
  state.parked = wanted && state.covers;
  state.open = wanted && !state.covers;
  bindChangesPanel(app);
  draw();
  if (state.open) tell();
  $('#side-btn')?.addEventListener('click', () => { if (state.open) closeSide(app); else openSide(app); });
  $('#side-hide')?.addEventListener('click', () => closeSide(app));
  // Over the chat (a narrow window) the way back stands in the panel itself, and Escape goes it.
  $('#side-back')?.addEventListener('click', () => closeSide(app));
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !sideCovers()) return;
    // In a field or the editor it has a meaning of its own; so it has in a dialog.
    if (event.target?.closest?.('.cm-editor, input, textarea') || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    closeSide(app);
  });
  // F6 goes between the chat and the panel, out of the editor too, where Tab indents.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'F6' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented || panel.hidden) return;
    if (document.querySelector('dialog[open]') || !$('#view-chat')?.classList.contains('active')) return;
    event.preventDefault();
    if (!panel.contains(document.activeElement)) $(`#side-tab-${state.tab}`)?.focus();
    else if (sideCovers()) closeSide(app);
    else $('#chat-input')?.focus();
  });
  panel.addEventListener('animationend', (event) => { if (event.target === panel) panel.classList.remove('is-opening'); });
  // Another chat, a new one, or another page: a panel that covers the chat is not what was asked for.
  document.addEventListener('scalemax:tabs', () => showChat(app, app.currentTaskId));
  document.addEventListener('scalemax:view', () => { if (state.open) draw(); });
  $('#new-task-btn')?.addEventListener('click', () => uncover(app));
  // The files may have changed while they were not looked at: a command, a reply of another chat,
  // another app.
  const look = () => {
    if (!$('#view-chat')?.classList.contains('active')) return;
    void app.lookAtFolder?.();
    if (sideTab() === 'files') app.folderChanged?.();
    else if (sideTab() === 'changes') void app.refreshGit?.({ quiet: true });
  };
  document.addEventListener('scalemax:side', look);
  document.addEventListener('scalemax:view', look);
  window.addEventListener?.('focus', look);
  const tabs = $('.side-tablist');
  tabs?.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-side]');
    if (!tab) return;
    openSide(app, tab.dataset.side);
    // (Pressed again it changes nothing, but it is a look at the folder all the same.)
    void app.lookAtFolder?.();
  });
  tabs?.addEventListener('keydown', (event) => {
    const at = SIDE_TABS.indexOf(state.tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + SIDE_TABS.length, Home: 0, End: SIDE_TABS.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    openSide(app, SIDE_TABS[to % SIDE_TABS.length]);
    $(`#side-tab-${state.tab}`)?.focus();
  });
  bindSplitter();
  if (shell && typeof ResizeObserver === 'function') new ResizeObserver(() => follow(app, shell.clientWidth)).observe(shell);
}
