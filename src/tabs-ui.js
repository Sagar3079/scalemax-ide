/**
 * The open chats in the strip (#tabs): a button a chat, as wide as its name, and a slot at its
 * right for what the chat is doing (chatState) or, on the one in front, on hover and on focus, its
 * ×. Which chats are open is src/tabs.mjs; app.openTask, app.closeTab and app.newChat (src/app.js)
 * change it. A tab moves with the mouse, from its menu and with Ctrl+Shift+Page Up / Page Down.
 * DOM by createElement only.
 */
import { isUserDraft } from './domain.mjs';
import { draftTitle } from './drafts.js';
import { askName, openMenu } from './file-menu.js';
import { taskMascotState } from './mascot.js';
import { uncover } from './side-panel-ui.js';
import { closeTabs, dragStep, moveTab, orderTabs } from './tabs.mjs';
import { archiveTask, deleteTask, renameTask, saveChat } from './task-menu-ui.js';

const $ = (selector) => document.querySelector(selector);
const SVG_NS = 'http://www.w3.org/2000/svg';
// A press that moves less than this is a click.
const DRAG_FROM = 4;
// The widest a tab gets (shell.css).
const TAB_MOST = 300;
// This near an end of a strip that scrolls, a dragged tab pulls it along.
const DRAG_EDGE = 32;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function cross() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M4.5 4.5l7 7M11.5 4.5l-7 7');
  svg.append(path);
  return svg;
}

// What a chat is doing, in words: on Home, in a tab's name for a screen reader and in its tooltip.
// "Needs you" and "Failed" stand in the tab itself, too; the other two are a sign there.
export const STATE_WORDS = Object.freeze({ working: 'Working', unread: 'New reply', waiting: 'Needs you', failed: 'Failed' });

/** 'working', 'waiting' (it asks something), 'unread' (a reply not seen yet), 'failed' (nor its failure), or ''. */
export function chatState(app, id) {
  const reply = app.replies.get(id) || null;
  // (Its older messages are being summarised.)
  if (!reply && app.compactingTasks?.has(id)) return 'working';
  const unread = !reply && app.unreadTasks.has(id);
  const last = unread ? app.tasks.find((task) => task.id === id)?.messages.at(-1) : null;
  const mood = taskMascotState({ reply, unread, failed: last?.role === 'assistant' && last.interrupted === 'failed' });
  if (reply) return mood === 'waiting' ? 'waiting' : 'working';
  if (!unread) return '';
  return mood === 'error' ? 'failed' : 'unread';
}

/** A chat's name in its tab; one in which nothing was sent goes by the words that wait in it, as on Home. */
export function tabTitle(task) {
  if (!task) return 'New chat';
  return isUserDraft(task) ? draftTitle(task.id) : task.title;
}

const taskOf = (app, id) => app.tasks.find((task) => task.id === id) || null;

// Whether closing a tab does something: the only one, an empty chat in which nothing waits, stays
// (src/app.js closeTab), so it has no ×.
const closes = (app, id) => app.tabs.open.length > 1 || !isUserDraft(taskOf(app, id)) || Boolean(app.holdsUnsent?.(id));

/** The × of the only tab, as words come into its message box and go. */
export function renderTabClose(app) {
  const strip = $('#tabs');
  if (strip?.children.length !== 1 || !app.tabs) return;
  const close = strip.children[0].children[1];
  const off = !closes(app, strip.children[0].dataset.taskId);
  if (close.hidden !== off) close.hidden = off;
}

function makeTab(id) {
  const tab = element('div', 'tab');
  tab.dataset.taskId = id;
  tab.setAttribute('role', 'listitem');
  const open = element('button', 'tab-open');
  open.append(element('span', 'tab-title'), element('span', 'tab-state'));
  const close = element('button', 'tab-close');
  close.title = 'Close tab. The chat stays on Home.';
  // The keyboard closes with Delete on the tab itself: one stop a tab.
  close.tabIndex = -1;
  close.append(cross());
  tab.append(open, close);
  return tab;
}

function drawTab(app, tab, front) {
  const [open, close] = tab.children;
  const [title, sign] = open.children;
  const task = taskOf(app, tab.dataset.taskId);
  // (While its first message is being written the name holds still: it is that of the words afterwards.)
  const writing = front && isUserDraft(task) && tab.classList.contains('is-front') && document.activeElement?.id === 'chat-input';
  const name = (writing && title.textContent) || tabTitle(task);
  const state = chatState(app, tab.dataset.taskId);
  const said = state ? `${name}, ${STATE_WORDS[state].toLowerCase()}` : name;
  if (title.textContent !== name) title.textContent = name;
  // Measured in the weight of the tab in front (shell.css), so its width never changes.
  title.dataset.name = name;
  const word = state === 'waiting' || state === 'failed' ? STATE_WORDS[state] : '';
  if (sign.textContent !== word) sign.textContent = word;
  tab.dataset.state = state;
  tab.classList.toggle('is-front', front);
  if (front) open.setAttribute('aria-current', 'page');
  else open.removeAttribute('aria-current');
  open.setAttribute('aria-label', said);
  close.setAttribute('aria-label', `Close ${name}`);
  close.hidden = !closes(app, tab.dataset.taskId);
}

// The tab that was in front at the last drawing: another one is brought into view.
let lastFront = '';

/** Draws the strip again. A tab that stays keeps its element, so a press or the focus on it goes on. */
export function renderTabs(app) {
  const strip = $('#tabs');
  if (!strip || !app.tabs) return;
  const front = $('#view-chat')?.classList.contains('active') ? app.tabs.active : '';
  const before = new Map([...strip.children].map((node) => [node.dataset.taskId, node]));
  // A tab in the hand keeps its place in the strip, unless a chat came or went meanwhile.
  const sameChats = app.tabs.open.length === before.size && app.tabs.open.every((id) => before.has(id));
  if (drag.moving && !sameChats) endDrag(app, { keep: false });
  const tabs = drag.moving ? [...strip.children] : app.tabs.open.map((id) => before.get(id) || makeTab(id));
  if (tabs.length !== strip.children.length || tabs.some((tab, index) => strip.children[index] !== tab)) {
    const focused = document.activeElement;
    strip.replaceChildren(...tabs);
    if (focused && focused !== document.activeElement && strip.contains(focused)) focused.focus();
  }
  // The keyboard enters the strip at the chat on screen; the arrow keys go on from there.
  const stop = tabs.find((tab) => tab.dataset.taskId === app.tabs.active) || tabs[0];
  for (const tab of tabs) {
    drawTab(app, tab, tab.dataset.taskId === front);
    tab.children[0].tabIndex = tab === stop ? 0 : -1;
  }
  fit(strip);
  if (front && front !== lastFront) {
    strip.querySelector('.tab.is-front')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    frontSeen = true;
  }
  lastFront = front;
}

// A name that is cut fades out at its end and has a tooltip; so does the strip where tabs go on past
// its end. A name that can be read as it is has neither.
function fit(strip) {
  // A tab that is narrower than its name wants: the strip is full, and what stands empty is given to the
  // names (shell.css). Measured as if it were not, so that one state does not lead to the other and back.
  strip.classList.remove('is-full');
  const full = [...strip.children].some((tab) => {
    const [title] = tab.children[0].children;
    return tab.offsetWidth < Math.min(TAB_MOST, title.scrollWidth + tab.offsetWidth - title.clientWidth) - 1;
  });
  strip.classList.toggle('is-full', full);
  for (const tab of strip.children) {
    const [open] = tab.children;
    const [title] = open.children;
    const cut = title.scrollWidth > title.clientWidth;
    title.classList.toggle('is-cut', cut);
    const hint = cut || tab.dataset.state ? open.getAttribute('aria-label') || '' : '';
    if ((open.title || open.dataset.smTip || '') !== hint) open.title = hint;
  }
  fadeEnds(strip);
}

// The strip gets narrower (a smaller window, a larger zoom): the tab in front stays in view if it was.
let frontSeen = true;
let stripWidth = 0;
function noteFront(strip) {
  // (A strip that just got narrower says nothing about where the user scrolled to.)
  if (strip.clientWidth !== stripWidth) return;
  const tab = strip.querySelector('.tab.is-front');
  const [box, shown] = [tab?.getBoundingClientRect(), strip.getBoundingClientRect()];
  frontSeen = !box || (box.left < shown.right && box.right > shown.left);
}

function keepFrontInView(strip) {
  if (strip.clientWidth === stripWidth) return;
  stripWidth = strip.clientWidth;
  if (frontSeen && !drag.moving) strip.querySelector('.tab.is-front')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function fadeEnds(strip) {
  strip.classList.toggle('has-before', strip.scrollLeft > 1);
  strip.classList.toggle('has-after', strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
}

/** One chat's tab after its reply changed what it is doing, without drawing the strip again. */
export function updateTab(app, id) {
  const strip = $('#tabs');
  const tab = [...(strip?.children || [])].find((node) => node.dataset.taskId === id);
  if (!tab || tab.dataset.state === chatState(app, id)) return;
  drawTab(app, tab, tab.classList.contains('is-front'));
  fit(strip);
}

const idAt = (event) => event.target.closest?.('.tab')?.dataset.taskId || '';
const buttonOf = (id) => [...($('#tabs')?.children || [])].find((tab) => tab.dataset.taskId === id)?.children[0] || null;

function setTabs(app, tabs) {
  if (tabs === app.tabs) return;
  app.setTabs(tabs);
  renderTabs(app);
}

/** Moves a chat's tab one place to the right (1) or to the left (-1). */
export function shiftTab(app, id, step) {
  const at = app.tabs.open.indexOf(id);
  const to = at + step;
  if (at < 0 || to < 0 || to >= app.tabs.open.length) return;
  setTabs(app, moveTab(app.tabs, id, to));
  buttonOf(id)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function closeMany(app, id, which) {
  const tabs = closeTabs(app.tabs, id, which);
  const other = tabs.active !== app.tabs.active;
  setTabs(app, tabs);
  // On Home, tidying up the tabs keeps Home.
  if (other) app.selectTask(tabs.active, { show: $('#view-chat')?.classList.contains('active') !== false });
}

// ---- Moving a tab with the mouse ---------------------------------------------------------------
// The tab follows the pointer; its neighbours change places with it as it passes their middle. The
// others move in the page, not the one that is held, so it keeps the focus.

// x, from, scroll: the pointer, the tab's left edge and the strip's scrolling as it was taken; at: the pointer now.
const drag = { tab: null, strip: null, moving: false, pointer: 0, x: 0, at: 0, from: 0, scroll: 0, frame: 0 };

function startDrag(strip, event) {
  if (event.button !== 0 || !event.target.closest?.('.tab-open')) return;
  const tab = event.target.closest('.tab');
  Object.assign(drag, { tab, strip, moving: false, pointer: event.pointerId, x: event.clientX, at: event.clientX, from: tab.offsetLeft, scroll: strip.scrollLeft });
}

function followDrag() {
  const { tab, strip } = drag;
  const first = strip.children[0];
  const last = strip.children[strip.children.length - 1];
  const wanted = drag.from + (drag.at - drag.x) + (strip.scrollLeft - drag.scroll);
  const left = Math.min(Math.max(wanted, first.offsetLeft), last.offsetLeft + last.offsetWidth - tab.offsetWidth);
  const box = (node) => (node ? { left: node.offsetLeft, width: node.offsetWidth } : null);
  for (let guard = strip.children.length; guard > 0; guard -= 1) {
    const step = dragStep({ left, width: tab.offsetWidth }, box(tab.previousElementSibling), box(tab.nextElementSibling));
    if (step > 0) tab.before(tab.nextElementSibling);
    else if (step < 0) tab.after(tab.previousElementSibling);
    else break;
  }
  tab.style.setProperty('transform', `translateX(${Math.round(left - tab.offsetLeft)}px)`);
}

// Held at an end of a strip that scrolls: it goes on.
function pullStrip() {
  if (!drag.moving) return;
  const box = drag.strip.getBoundingClientRect();
  const step = drag.at < box.left + DRAG_EDGE ? -8 : drag.at > box.right - DRAG_EDGE ? 8 : 0;
  if (step && drag.strip.scrollWidth > drag.strip.clientWidth) {
    drag.strip.scrollLeft += step;
    followDrag();
  }
  drag.frame = window.requestAnimationFrame(pullStrip);
}

function moveDrag(event) {
  if (!drag.tab || event.pointerId !== drag.pointer) return;
  drag.at = event.clientX;
  if (!drag.moving) {
    if (Math.abs(event.clientX - drag.x) < DRAG_FROM || drag.strip.children.length < 2) return;
    drag.moving = true;
    drag.strip.setPointerCapture?.(event.pointerId);
    drag.strip.classList.add('is-moving');
    drag.tab.classList.add('is-held');
    drag.frame = window.requestAnimationFrame?.(pullStrip) || 0;
  }
  followDrag();
}

function endDrag(app, { keep = true } = {}) {
  const { tab, strip, moving } = drag;
  Object.assign(drag, { tab: null, moving: false });
  if (!moving) return;
  window.cancelAnimationFrame?.(drag.frame);
  tab.style.removeProperty('transform');
  tab.classList.remove('is-held');
  strip.classList.remove('is-moving');
  if (keep) app.setTabs(orderTabs(app.tabs, [...strip.children].map((node) => node.dataset.taskId)));
  renderTabs(app);
}

// ---- A tab's menu --------------------------------------------------------------------------------

async function askTitle(app, id) {
  const task = taskOf(app, id);
  if (!task || isUserDraft(task)) return;
  const name = await askName({ title: 'Rename chat', label: 'Name', value: task.title, confirmLabel: 'Rename', returnFocus: buttonOf(id) });
  if (name && app.tasks.includes(task)) renameTask(app, task, name);
}

/** What can be done with a chat's tab, as openMenu (src/file-menu.js) takes it. */
export function tabMenu(app, id) {
  const { open, closed } = app.tabs;
  const at = open.indexOf(id);
  const task = taskOf(app, id);
  const chat = task && !isUserDraft(task);
  const again = [...closed].reverse().some((item) => app.isOpenable(item));
  return [
    ...(chat ? [{ label: 'Rename…', run: () => void askTitle(app, id) }, { label: 'Save as file…', run: () => void saveChat(app, task) }, null] : []),
    { label: 'Move left', disabled: at < 1, run: () => shiftTab(app, id, -1) },
    { label: 'Move right', disabled: at < 0 || at === open.length - 1, run: () => shiftTab(app, id, 1) },
    null,
    { label: 'Close tab', disabled: !closes(app, id), run: () => app.closeTab(id) },
    { label: 'Close other tabs', disabled: open.length < 2, run: () => closeMany(app, id, 'others') },
    { label: 'Close tabs to the right', disabled: at === open.length - 1, run: () => closeMany(app, id, 'right') },
    { label: 'Open closed tab again', disabled: !again, run: () => app.reopenTab() },
    ...(chat ? [null, { label: 'Archive', run: () => archiveTask(app, task) }, { label: 'Delete…', danger: true, run: () => void deleteTask(app, task) }] : []),
  ];
}

function showMenu(app, id, point) {
  if (!id) return;
  openMenu({ point, items: tabMenu(app, id), label: tabTitle(taskOf(app, id)), returnFocus: () => buttonOf(id) || $('#new-task-btn') });
}

// ---- The keyboard ----------------------------------------------------------------------------------

function stripKeys(app, strip, event) {
  const tab = event.target.closest?.('.tab');
  if (!tab) return;
  const id = tab.dataset.taskId;
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    event.preventDefault();
    const box = tab.getBoundingClientRect();
    showMenu(app, id, { x: box.left, y: box.bottom });
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const tabs = [...strip.children];
  const at = tabs.indexOf(tab);
  const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
  if (to !== undefined) {
    event.preventDefault();
    tabs[to]?.querySelector('.tab-open').focus();
  } else if (event.key === 'Delete') {
    event.preventDefault();
    app.closeTab(id);
    (strip.children[Math.min(at, strip.children.length - 1)]?.querySelector('.tab-open') || $('#new-task-btn'))?.focus();
  } else if (event.key === 'F2') {
    event.preventDefault();
    void askTitle(app, id);
  }
}

export function bindTabs(app) {
  const strip = $('#tabs');
  if (!strip) return;
  // A tab comes to the front as the button goes down, as in a browser; the keyboard clicks it.
  strip.addEventListener('mousedown', (event) => {
    const id = idAt(event);
    if (!id) return;
    // (No autoscroll under the middle button.)
    if (event.button === 1) event.preventDefault();
    else if (event.button === 0 && event.target.closest('.tab-open')) {
      uncover(app);
      app.openTask(id);
    }
  });
  strip.addEventListener('click', (event) => {
    const id = idAt(event);
    if (!id) return;
    if (event.target.closest('.tab-close')) app.closeTab(id);
    else if (event.detail === 0) {
      uncover(app);
      app.openTask(id);
    // The press put the keyboard on the tab; what is typed next is for the chat.
    } else if (event.target.closest('.tab-open')) app.focusComposer?.();
  });
  strip.addEventListener('auxclick', (event) => {
    if (event.button === 1 && idAt(event)) app.closeTab(idAt(event));
  });
  strip.addEventListener('contextmenu', (event) => {
    const id = idAt(event);
    if (!id) return;
    event.preventDefault();
    // (The keyboard's own menu key was answered in stripKeys.)
    if (event.clientX || event.clientY) showMenu(app, id, { x: event.clientX, y: event.clientY });
  });
  strip.addEventListener('keydown', (event) => stripKeys(app, strip, event));
  // The keys a browser moves its tabs with, from anywhere in the window.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && drag.moving) {
      event.preventDefault();
      endDrag(app, { keep: false });
    }
    if (event.defaultPrevented || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
    const step = { PageUp: -1, PageDown: 1 }[event.key];
    if (!step || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    shiftTab(app, app.tabs.active, step);
  });
  strip.addEventListener('pointerdown', (event) => startDrag(strip, event));
  strip.addEventListener('pointermove', moveDrag);
  strip.addEventListener('pointerup', () => endDrag(app));
  strip.addEventListener('pointercancel', () => endDrag(app, { keep: false }));
  // A wheel that only goes up and down moves a full strip sideways.
  strip.addEventListener('wheel', (event) => {
    if (strip.scrollWidth <= strip.clientWidth || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    strip.scrollLeft += event.deltaY;
  }, { passive: true });
  strip.addEventListener('scroll', () => { fadeEnds(strip); noteFront(strip); }, { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { fit(strip); keepFrontInView(strip); }).observe(strip);
  document.fonts?.ready?.then(() => fit(strip));
}
