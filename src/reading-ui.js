/**
 * Reading a conversation in peace. While a reply is being written the page follows it, unless the
 * reader has scrolled up or is selecting text; "Latest" goes back to the end. Drawing the chat again
 * keeps what was selected, unfolded and focused, and does not format every reply again. Also the
 * marks between the days, and the notes under a reply (why it failed, the pages it read).
 */
import { renderMarkdown } from './markdown.js';
import { keepSelection, morphInto } from './morph.js';
import { failureHelp } from './balance.mjs';
import { dayLabel, friendlyFailure, fullTime, sameDay, sourcesOf } from './reply-text.mjs';

// So close to the end counts as being there; so far up shows the way back.
const END_PX = 8;
const AWAY_PX = 240;
const SVG = 'http://www.w3.org/2000/svg';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

// ---- Following a reply, or not ----------------------------------------------------------------

const reader = { thread: null, pill: null, away: false, top: 0, size: '', height: 0, frame: 0 };
const sizeOf = (node) => `${node.clientWidth} ${node.clientHeight}`;
const gapOf = (node) => node.scrollHeight - node.scrollTop - node.clientHeight;

function selecting(container) {
  const selection = globalThis.document?.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && container.contains(selection.anchorNode));
}

/** The reader is reading further up, or selecting text: nothing may move the page under them. */
export function holdsPlace(container) {
  if (!container || container !== reader.thread) return false;
  return (reader.away && gapOf(container) > END_PX) || selecting(container);
}

function showPill() {
  const { thread, pill } = reader;
  if (!thread || !pill) return;
  const live = Boolean(thread.querySelector('.live-reply'));
  const gap = gapOf(thread);
  const shown = thread.clientHeight > 0 && (gap > AWAY_PX || (live && holdsPlace(thread) && gap > 48));
  if (pill.hidden === shown) pill.hidden = !shown;
  pill.classList.toggle('is-live', live);
}

function toEnd() {
  const { thread } = reader;
  reader.away = false;
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || thread.querySelector('.live-reply');
  thread.scrollTo({ top: thread.scrollHeight, behavior: calm ? 'instant' : 'smooth' });
  thread.focus({ preventScroll: true });
}

/** Wires the conversation up, once. */
export function bindReading() {
  const thread = document.querySelector('#chat-messages');
  if (!thread || reader.thread) return;
  reader.thread = thread;
  const dock = element('div', 'chat-latest-dock');
  const pill = element('button', 'chat-latest');
  pill.hidden = true;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M8 3v9.4M3.8 8.4 8 12.6l4.2-4.2');
  svg.append(path);
  pill.append(svg, element('span', '', 'Latest'));
  pill.setAttribute('aria-label', 'Go to the latest message');
  pill.addEventListener('click', toEnd);
  dock.append(pill);
  thread.after(dock);
  reader.pill = pill;
  thread.addEventListener('scroll', () => {
    if (gapOf(thread) <= END_PX) reader.away = false;
    // (When the box changed or the text got shorter, it was the layout that moved the page.)
    else if (thread.scrollTop < reader.top - 1 && reader.size === sizeOf(thread) && thread.scrollHeight >= reader.height) reader.away = true;
    reader.top = thread.scrollTop;
    reader.size = sizeOf(thread);
    reader.height = thread.scrollHeight;
    showPill();
  }, { passive: true });
  const soon = () => {
    if (reader.frame) return;
    reader.frame = window.requestAnimationFrame(() => {
      reader.frame = 0;
      showPill();
    });
  };
  new MutationObserver(soon).observe(thread, { childList: true, subtree: true, characterData: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(soon).observe(thread);
  document.addEventListener('selectionchange', soon);
}

// ---- Drawing the chat again ---------------------------------------------------------------------

const bubbles = new WeakMap();
/** Which message a bubble shows; a screen reader hears whose it is. */
export function markBubble(bubble, message) {
  bubbles.set(bubble, message);
  bubble.setAttribute?.('role', 'article');
  bubble.setAttribute?.('aria-label', message?.role === 'user' ? 'You' : 'ScaleMax Code');
  return bubble;
}
/** The message the bubble around `node` shows, or null. */
export function messageOf(node) {
  return bubbles.get(node?.closest?.('.chat-bubble')) || null;
}

/**
 * Before the chat is drawn again: what is selected, unfolded and focused in it, and whether the
 * reader's place must not move. `restore()` puts the first three back afterwards.
 */
export function keepReading(container) {
  const held = holdsPlace(container);
  const restoreSelection = keepSelection(container);
  const focus = globalThis.document?.activeElement;
  const focused = focus && focus !== container && container.contains(focus) ? focus : null;
  const focusMessage = focused ? messageOf(focused) : null;
  const focusAction = focused?.dataset?.action || '';
  const unfolded = new Map();
  for (const bubble of container.children) {
    const message = bubbles.get(bubble);
    const states = message ? [...bubble.querySelectorAll('details')].map((item) => item.open) : [];
    if (states.some(Boolean)) unfolded.set(message, states);
  }
  return {
    held,
    restore() {
      let again = null;
      for (const bubble of container.children) {
        const message = bubbles.get(bubble);
        if (!message) continue;
        const states = unfolded.get(message);
        const items = states ? [...bubble.querySelectorAll('details')] : [];
        if (states && items.length === states.length) items.forEach((item, index) => { item.open = states[index]; });
        if (message === focusMessage && focusAction) again = bubble.querySelector(`[data-action="${focusAction}"]:not(:disabled)`);
      }
      const target = focused?.isConnected ? focused : again;
      if (target && document.activeElement !== target) target.focus({ preventScroll: true });
      restoreSelection();
    },
  };
}

// The formatted text of each reply, as long as the reply is there.
const bodies = new WeakMap();
// The last words of a reply that has just been written, where they are on the page.
let written = null;

/** A live reply is over: its last words stay where they are while the message takes its place. */
export function keepWritten(reply) {
  const item = [...(reply?.items || [])].reverse().find((entry) => entry.type === 'text');
  const node = item ? reply.view?.nodes?.get(item) : null;
  written = node?.isConnected ? { taskId: reply.taskId, text: item.text.trim(), node } : null;
}

// Stand-ins for texts that are on the page already, until showMessages.
const places = new WeakMap();

/** The text of a reply, formatted: built once and kept. One that is on the page stays there (showMessages). */
export function replyBody(message, taskId = '') {
  const kept = bodies.get(message);
  if (kept && kept.text === message.text) {
    if (!kept.node.isConnected || bubbles.get(kept.node.parentNode) !== message) return kept.node;
    const place = document.createComment('');
    places.set(place, kept.node);
    return place;
  }
  let node;
  if (written && written.taskId === taskId && written.text === message.text.trim()) {
    ({ node } = written);
    written = null;
    node.classList.remove('live-text');
    morphInto(node, 0, [...renderMarkdown(message.text, document, { fold: false }).childNodes]);
  } else {
    node = element('div', 'msg-text md');
    node.append(renderMarkdown(message.text));
  }
  bodies.set(message, { text: message.text, node });
  return node;
}

// The bubble to show for `bubble`: the one on the page, with everything but its text new.
function settled(container, bubble) {
  const place = [...bubble.childNodes].find((node) => places.has(node));
  if (!place) return bubble;
  const body = places.get(place);
  const shown = body.parentNode;
  if (shown?.parentNode !== container) {
    place.replaceWith(body);
    return bubble;
  }
  const nodes = [...bubble.childNodes];
  const at = nodes.indexOf(place);
  for (const node of [...shown.childNodes]) if (node !== body) node.remove();
  body.before(...nodes.slice(0, at));
  body.after(...nodes.slice(at + 1));
  shown.className = bubble.className;
  return shown;
}

/**
 * Shows `nodes` (bubbles and day marks) in place of what `container` shows. The texts of replies
 * stay on the page: laying those out again is what would make a long chat slow.
 */
export function showMessages(container, nodes) {
  const next = nodes.map((node) => settled(container, node));
  const kept = new Set(next);
  for (const node of [...container.childNodes]) if (!kept.has(node)) node.remove();
  let here = container.firstChild;
  for (const node of next) {
    if (node === here) here = here.nextSibling;
    else container.insertBefore(node, here);
  }
}

/** The bubbles with a mark where a new day begins. A chat that is all from today has none. */
export function withDays(messages, drawn, now = Date.now()) {
  const nodes = [];
  messages.forEach((message, index) => {
    const before = index ? messages[index - 1].time : now;
    if (!sameDay(before, message.time)) {
      const mark = element('div', 'chat-day', dayLabel(message.time, now));
      mark.title = fullTime(message.time);
      nodes.push(mark);
    }
    nodes.push(drawn[index]);
  });
  return nodes;
}

// ---- Under a reply ----------------------------------------------------------------------------------

/**
 * A message's note; a reply that failed says why in plain words, with what helps under the newest one
 * (`last`): under an older one it is over.
 */
export function renderNotice(app, message, { last = true } = {}) {
  const failed = message.role === 'assistant' && message.interrupted === 'failed';
  const { text, action: helps, detail } = failed ? friendlyFailure(message.notice, { began: Boolean(message.text || message.steps?.length) }) : { text: message.notice, action: '', detail: '' };
  const action = !last ? '' : helps || { credit: 'topup', key: 'assistant' }[failureHelp(message)] || '';
  const notice = element('span', `msg-notice${failed ? ' is-failed' : ''}`, text);
  notice.setAttribute('role', 'note');
  const nodes = [notice];
  // Credit is ScaleMax's; another provider's bill is paid elsewhere.
  if (['topup', 'renew'].includes(action) && app.provider?.kind === 'scalemax') {
    const button = element('button', 'button secondary compact msg-help-btn', action === 'renew' ? 'Renew' : 'Add credit');
    button.addEventListener('click', () => void app.topUp());
    nodes.push(button);
  } else if (action === 'assistant') {
    const button = element('button', 'button secondary compact msg-help-btn', 'Open Settings');
    button.addEventListener('click', () => app.openAssistant());
    nodes.push(button);
  } else if (action === 'model') {
    const button = element('button', 'button secondary compact msg-help-btn', 'Choose a model');
    button.addEventListener('click', () => document.querySelector('#model-button')?.click());
    nodes.push(button);
  }
  // What the app was told, word for word, for whoever helps.
  if (detail && detail !== text) notice.title = detail;
  return nodes;
}

/** The web pages a reply read, as links; null when it read none. */
export function renderSources(steps) {
  const sources = sourcesOf(steps);
  if (!sources.length) return null;
  const row = element('div', 'msg-sources');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Sources');
  row.append(element('span', 'msg-sources-label', 'Sources'));
  for (const source of sources) {
    const link = element('a', 'msg-source', source.host);
    link.href = source.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = source.title ? `${source.title} · ${source.href}` : source.href;
    row.append(link);
  }
  return row;
}
