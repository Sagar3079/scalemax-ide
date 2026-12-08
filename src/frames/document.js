/**
 * The document viewer, in a frame of its own (lib/page-frames.cjs): shows a PDF, Word, Excel or
 * PowerPoint file. It has no bridge to the app and no internet; it fetches the one file it was
 * opened for from its own address. This is the part all kinds share: the message while it opens,
 * the bar with the page number and the zoom, the tabs of a workbook, the theme. The kinds are drawn
 * by pdf-view.js, word-view.js, sheet-view.js and slides-view.js.
 */
const VIEWS = { pdf: './pdf-view.js', word: './word-view.js', sheet: './sheet-view.js', slides: './slides-view.js' };
const ZOOMS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4];
const SVG = 'http://www.w3.org/2000/svg';

const params = new URLSearchParams(location.search);
const stage = document.getElementById('stage');
const message = document.getElementById('message');

const tell = (type, more = {}) => { if (window.parent !== window) window.parent.postMessage({ scalemax: 'document', type, ...more }, '*'); };

export function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function icon(d) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}
function button(label, d, run) {
  const node = el('button', 'bar-button');
  node.append(icon(d));
  node.setAttribute('aria-label', label);
  node.title = label;
  node.addEventListener('click', run);
  return node;
}

/** A file that cannot be shown, in words for the user. */
export class ViewError extends Error {}

function say(text) {
  document.body.dataset.state = 'failed';
  document.getElementById('message-text').textContent = text;
  message.hidden = false;
  message.querySelector('.spinner')?.remove();
  tell('failed', { text });
}

// ---- The shell the views draw in ------------------------------------------------------------

let zoom = 1;
let view = null;
let counter = null;
let percent = null;

// How big things are drawn: to the window's width, then as the user zoomed.
function scaleNow() {
  const room = stage.clientWidth - (view.padding ?? 40);
  const fit = view.width ? Math.min(view.largest ?? 1, Math.max(0.2, room / view.width)) : 1;
  return fit * zoom;
}
let laid = 0;
function layout() {
  if (!view) return;
  const scale = scaleNow();
  if (Math.abs(scale - laid) < 0.001) return;
  // What is in the middle stays in the middle.
  const middle = stage.scrollHeight > stage.clientHeight ? (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight : 0;
  const across = stage.scrollWidth > stage.clientWidth ? (stage.scrollLeft + stage.clientWidth / 2) / stage.scrollWidth : 0.5;
  const first = !laid;
  laid = scale;
  view.layout(scale);
  if (!first && middle) stage.scrollTop = middle * stage.scrollHeight - stage.clientHeight / 2;
  stage.scrollLeft = across * stage.scrollWidth - stage.clientWidth / 2;
  count();
}
function setZoom(next) {
  zoom = Math.min(ZOOMS.at(-1), Math.max(ZOOMS[0], next));
  percent.textContent = `${Math.round(zoom * 100)}%`;
  layout();
}
const step = (by) => setZoom(by > 0 ? ZOOMS.find((item) => item > zoom + 0.01) ?? zoom : ZOOMS.findLast((item) => item < zoom - 0.01) ?? zoom);

// The page in the middle of the window.
function pageNow() {
  const middle = stage.getBoundingClientRect().top + stage.clientHeight / 2;
  let best = 0;
  for (let index = 0; index < view.pages.length; index += 1) {
    if (view.pages[index].getBoundingClientRect().top > middle) break;
    best = index;
  }
  return best;
}
function count() {
  if (!counter || !view.pages?.length) return;
  counter.textContent = `${pageNow() + 1} of ${view.pages.length}`;
}
export function goTo(index) {
  const page = view?.pages?.[Math.min(view.pages.length - 1, Math.max(0, index))];
  if (page) stage.scrollTop += page.getBoundingClientRect().top - stage.getBoundingClientRect().top - 16;
}

function bar() {
  const node = el('div', 'bar');
  node.setAttribute('role', 'toolbar');
  node.setAttribute('aria-label', 'View');
  if (view.pages?.length > 1) {
    const word = view.unit || 'page';
    counter = el('span', 'bar-count');
    node.append(button(`Previous ${word}`, 'm6 14 6-6 6 6', () => goTo(pageNow() - 1)), counter, button(`Next ${word}`, 'm6 10 6 6 6-6', () => goTo(pageNow() + 1)), el('span', 'bar-line'));
  }
  percent = el('button', 'bar-percent', '100%');
  percent.title = 'Back to the usual size';
  percent.addEventListener('click', () => setZoom(1));
  node.append(button('Smaller', 'M5 12h14', () => step(-1)), percent, button('Larger', 'M12 5v14M5 12h14', () => step(1)));
  return node;
}

/**
 * Puts a view on screen. `next`: { layout(scale), width (of the widest page, unscaled), pages (its
 * page elements), unit ('page'), largest (the biggest it is drawn to fit), tabs: { names, show(index) } }.
 */
function show(next) {
  view = next;
  document.body.dataset.state = 'ready';
  message.hidden = true;
  const foot = el('div', 'foot');
  if (view.tabs) {
    const tabs = el('div', 'tabs');
    tabs.setAttribute('role', 'tablist');
    const buttons = view.tabs.names.map((name, index) => {
      const tab = el('button', 'tab', name);
      tab.setAttribute('role', 'tab');
      tab.addEventListener('click', () => choose(index));
      return tab;
    });
    const choose = (index) => {
      buttons.forEach((tab, at) => {
        tab.setAttribute('aria-selected', String(at === index));
        tab.tabIndex = at === index ? 0 : -1;
      });
      buttons[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
      stage.scrollTo(0, 0);
      view.tabs.show(index);
    };
    tabs.addEventListener('keydown', (event) => {
      const by = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!by) return;
      const at = (buttons.indexOf(document.activeElement) + by + buttons.length) % buttons.length;
      choose(at);
      buttons[at].focus();
    });
    tabs.append(...buttons);
    foot.append(tabs);
    document.body.classList.add('has-tabs');
    choose(0);
  }
  foot.append(bar());
  document.body.append(foot);
  layout();
  count();
  stage.addEventListener('scroll', () => requestAnimationFrame(count), { passive: true });
  new ResizeObserver(() => layout()).observe(stage);
  // The arrow keys scroll it once the frame has the focus.
  stage.focus({ preventScroll: true });
  tell('ready', { pages: view.pages?.length || 0 });
}

// ---- Keys, links, theme ---------------------------------------------------------------------

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { tell('escape'); return; }
  if (!view || event.altKey) return;
  if (event.metaKey || event.ctrlKey) {
    const by = { '=': 1, '+': 1, '-': -1, 0: 0 }[event.key];
    if (by === undefined) return;
    event.preventDefault();
    if (by) step(by);
    else setZoom(1);
  }
});
// Pinching on a trackpad (which the browser reports as a wheel with Ctrl).
stage.addEventListener('wheel', (event) => {
  if (!view || !event.ctrlKey) return;
  event.preventDefault();
  setZoom(zoom * Math.exp(-event.deltaY / 200));
}, { passive: false });
// A link in a document never leaves this frame: the app opens it in the browser.
document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[href]');
  if (!link) return;
  const href = link.getAttribute('href');
  event.preventDefault();
  if (href.startsWith('#')) document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ block: 'start' });
  else if (/^(?:https?:|mailto:)/i.test(href)) tell('link', { url: href });
});
document.addEventListener('auxclick', (event) => { if (event.target.closest?.('a[href]')) event.preventDefault(); });
const setTheme = (theme) => { document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light'; };
setTheme(params.get('theme'));
window.addEventListener('message', (event) => {
  if (event.source === window.parent && event.data?.scalemax === 'theme') setTheme(event.data.theme);
});

// ---- Opening --------------------------------------------------------------------------------

const PLAIN = {
  pdf: 'This PDF could not be shown. It may be damaged. Try opening it in its own app.',
  word: 'This document could not be shown. Try opening it in its own app.',
  sheet: 'This spreadsheet could not be shown. Try opening it in its own app.',
  slides: 'These slides could not be shown. Try opening them in their own app.',
};

async function open() {
  const kind = Object.hasOwn(VIEWS, params.get('kind')) ? params.get('kind') : '';
  if (!kind) { say('This kind of file opens in its own app.'); return; }
  document.body.dataset.kind = kind;
  const name = params.get('name') || 'Document';
  document.title = name;
  stage.setAttribute('aria-label', name);
  try {
    // (Only the browser preview names another file.)
    const response = await fetch(params.get('file') || '../file');
    if (!response.ok) throw new ViewError('This file was moved or deleted.');
    const bytes = await response.arrayBuffer();
    if (!bytes.byteLength) throw new ViewError('This file is empty.');
    const { open: draw } = await import(VIEWS[kind]);
    await draw({ bytes, stage, show, message });
  } catch (error) {
    if (!(error instanceof ViewError)) console.error(error);
    say(error instanceof ViewError ? error.message : PLAIN[kind]);
  }
}
void open();
