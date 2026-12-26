/**
 * Find in this chat: a small bar over the conversation with a count, next and previous. It opens on
 * the page's "scalemax:find" event (Cmd/Ctrl+F). Matches are marked with the browser's own
 * highlights, so the conversation itself is not changed by looking through it. It belongs to the chat it
 * was opened in: when another one comes up, it closes.
 */
const SVG = 'http://www.w3.org/2000/svg';
const MAX_MATCHES = 2000;
const REFRESH_MS = 250;
// Text is joined up inside these, so that words half in bold are found too.
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, dt, dd, .msg-text';
const NOT_TEXT = 'button, .md-code-head, .md-code-tools, .md-table-tools, .msg-edit';

/** The places `query` is found in the text made of `pieces`: [{ from: [piece, offset], to: [piece, offset] }]. */
export function matchesIn(pieces, query, limit = MAX_MATCHES) {
  const words = String(query || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const pattern = new RegExp(words.map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('\\s+'), 'giu');
  const starts = [];
  let whole = '';
  for (const piece of pieces) {
    starts.push(whole.length);
    whole += piece;
  }
  // Where a letter of the whole text is: the piece it is in and how far along.
  const place = (at, end) => {
    let index = starts.length - 1;
    while (index > 0 && (end ? starts[index] >= at : starts[index] > at)) index -= 1;
    return [index, at - starts[index]];
  };
  const found = [];
  for (const match of whole.matchAll(pattern)) {
    found.push({ from: place(match.index, false), to: place(match.index + match[0].length, true) });
    if (found.length >= limit) break;
  }
  return found;
}

/** "2 of 14", "No matches" or ''. */
export function countLabel(current, count, query) {
  if (!String(query || '').trim()) return '';
  if (!count) return 'No matches';
  return `${current + 1} of ${count >= MAX_MATCHES ? `${MAX_MATCHES}+` : count}`;
}

const find = { thread: null, bar: null, input: null, count: null, buttons: [], ranges: [], current: 0, back: null, timer: 0, observer: null };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function icon(d) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}
function iconButton(label, d, run) {
  const button = element('button', 'msg-icon');
  button.title = label;
  button.append(icon(d));
  button.addEventListener('click', run);
  return button;
}

// Every match in the conversation, in order.
function search(query) {
  const ranges = [];
  for (const root of find.thread.querySelectorAll('.msg-text')) {
    const blocks = new Map();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.data || parent.closest(NOT_TEXT)) continue;
      const block = parent.closest(BLOCKS) || root;
      if (!blocks.has(block)) blocks.set(block, []);
      blocks.get(block).push(node);
    }
    for (const nodes of blocks.values()) {
      for (const { from, to } of matchesIn(nodes.map((node) => node.data), query, MAX_MATCHES - ranges.length)) {
        const range = document.createRange();
        range.setStart(nodes[from[0]], from[1]);
        range.setEnd(nodes[to[0]], to[1]);
        ranges.push(range);
      }
      if (ranges.length >= MAX_MATCHES) return ranges;
    }
  }
  return ranges;
}

function mark() {
  const highlights = globalThis.CSS?.highlights;
  if (!highlights || typeof Highlight !== 'function') return;
  const current = find.ranges[find.current];
  highlights.set('sm-find', new Highlight(...find.ranges.filter((range) => range !== current)));
  highlights.set('sm-find-current', new Highlight(...(current ? [current] : [])));
}

function show() {
  find.count.textContent = countLabel(find.current, find.ranges.length, find.input.value);
  find.bar.classList.toggle('is-empty', Boolean(find.input.value.trim()) && !find.ranges.length);
  for (const button of find.buttons) button.disabled = find.ranges.length < 2;
  mark();
}

// Brings the match that is shown into the middle of the page.
function reveal() {
  const range = find.ranges[find.current];
  if (!range) return;
  const folded = range.startContainer.parentElement?.closest('.md-code.is-folded');
  folded?.querySelector('[data-md-action="unfold"]')?.click();
  const box = range.getBoundingClientRect();
  const view = find.thread.getBoundingClientRect();
  if (box.top >= view.top + 64 && box.bottom <= view.bottom - 24) return;
  find.thread.scrollTop += box.top - view.top - view.height / 3;
}

function run({ stay = false } = {}) {
  const before = find.current;
  find.ranges = search(find.input.value);
  if (stay) {
    find.current = Math.min(before, Math.max(0, find.ranges.length - 1));
    show();
    return;
  }
  // From where the reader is, downwards.
  const top = find.thread.getBoundingClientRect().top;
  const next = find.ranges.findIndex((range) => range.getBoundingClientRect().bottom > top);
  find.current = next < 0 ? Math.max(0, find.ranges.length - 1) : next;
  show();
  reveal();
}

function step(by) {
  const count = find.ranges.length;
  if (!count) return;
  find.current = (find.current + by + count) % count;
  show();
  reveal();
}

function close({ focus = true } = {}) {
  if (!find.bar || find.bar.hidden) return;
  // (Another chat took its place: whoever brought that up says where the keyboard goes.)
  const held = focus || find.bar.contains(document.activeElement);
  find.bar.hidden = true;
  window.clearTimeout(find.timer);
  find.observer?.disconnect();
  globalThis.CSS?.highlights?.delete('sm-find');
  globalThis.CSS?.highlights?.delete('sm-find-current');
  find.ranges = [];
  const back = find.back?.isConnected ? find.back : document.querySelector('#chat-input');
  find.back = null;
  if (held) back?.focus({ preventScroll: true });
}

function build() {
  const dock = element('div', 'chat-find-dock');
  const bar = element('div', 'chat-find');
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', 'Find in this chat');
  bar.hidden = true;
  const input = element('input', 'chat-find-input');
  input.type = 'text';
  input.placeholder = 'Find in this chat';
  input.setAttribute('aria-label', 'Find in this chat');
  input.spellcheck = false;
  input.autocomplete = 'off';
  const count = element('span', 'chat-find-count');
  count.setAttribute('role', 'status');
  const before = iconButton('Previous match', 'M4 10l4-4 4 4', () => step(-1));
  const after = iconButton('Next match', 'M4 6l4 4 4-4', () => step(1));
  const lens = icon('M7 2.6a4.4 4.4 0 1 0 0 8.8 4.4 4.4 0 0 0 0-8.8zM10.2 10.2l3.2 3.2');
  lens.setAttribute('class', 'chat-find-lens');
  bar.append(lens, input, count, before, after, iconButton('Close', 'M4 4l8 8M12 4l-8 8', () => close()));
  dock.append(bar);
  find.thread.before(dock);
  Object.assign(find, { bar, input, count, buttons: [before, after] });
  input.addEventListener('input', () => run());
  bar.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if ((event.key === 'Enter' && event.target === input) || event.key === 'F3' || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'g')) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.target === input && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      step(event.key === 'ArrowUp' ? -1 : 1);
    }
  });
  // What is found follows the conversation: a reply being written, another task.
  find.observer = new MutationObserver(() => {
    window.clearTimeout(find.timer);
    find.timer = window.setTimeout(() => {
      if (find.bar.hidden) return;
      // (Gone back to before the first message: nothing is left to look through.)
      if (find.thread.childElementCount) run({ stay: true });
      else close({ focus: false });
    }, REFRESH_MS);
  });
}

/** Opens the bar (or goes back to it), with the words that are selected in the conversation. */
export function openFind() {
  if (!find.thread?.clientHeight || !find.thread.childElementCount) return false;
  if (!find.bar) build();
  const selection = document.getSelection();
  const words = selection && !selection.isCollapsed && find.thread.contains(selection.anchorNode) ? selection.toString().trim() : '';
  if (find.bar.hidden) {
    find.back = document.activeElement === document.body ? null : document.activeElement;
    find.bar.hidden = false;
    find.observer.observe(find.thread, { childList: true, subtree: true, characterData: true });
  }
  if (words && words.length < 120 && !words.includes('\n')) find.input.value = words;
  find.input.focus({ preventScroll: true });
  find.input.select();
  run();
  return true;
}

/** Wires the page up, once. */
export function bindFind(app) {
  find.thread = document.querySelector('#chat-messages');
  // (Not taken: there is no conversation to look through, src/app.js runCommand.)
  document.addEventListener('scalemax:find', (event) => { if (openFind()) event.preventDefault(); });
  let front = app?.currentTaskId;
  document.addEventListener('scalemax:tabs', (event) => {
    if (event.detail?.active === front) return;
    front = event.detail?.active;
    close({ focus: false });
  });
}
