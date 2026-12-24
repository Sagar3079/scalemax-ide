/**
 * ScaleMax's own tooltip, in place of the system's. The app still writes its hints the plain
 * way, as a title (in index.html, or element.title = '…' in the code). This file takes every
 * title out of the page as it appears and keeps its words in data-sm-tip, so the system never
 * shows its own yellow box, and shows them in the app's look instead:
 *   - after a short rest of the pointer (at once when another hint was showing a moment ago),
 *     or when the keyboard moves focus onto the element;
 *   - under the element, above it when there is no room, never off the window;
 *   - gone on a press, a key, a scroll, or when the pointer or the focus leaves.
 * An element with no other name (an icon button) gets the words as its aria-label, so a screen
 * reader still has what the title gave it; one that has a name gets them as its description.
 *
 * To take a hint away, the app sets the title to '' (removing a title that was already moved out
 * changes nothing in the page, so it could not be seen here). tipOf(element) reads a hint back,
 * whether or not it was moved yet. DOM by createElement only.
 */
import { placePanel } from './controls.mjs';

const SHOW_AFTER_MS = 450;
const WARM_FOR_MS = 400;
// How many of an element's title removals are this file's own and not yet reported back by the
// observer: the way to tell them from the app taking a hint away (removeAttribute('title')).
const ownRemovals = new WeakMap();
let tip = null;
let anchor = null;
let timer = 0;
let hiddenAt = 0;
let started = false;

/** The hint an element carries: its title if the page still holds one, else what was moved out of it. */
export function tipOf(element) {
  if (!element || typeof element.getAttribute !== 'function') return '';
  return element.getAttribute('title') || element.dataset?.smTip || '';
}

function hasName(element) {
  if (element.hasAttribute('aria-labelledby')) return true;
  if (element.hasAttribute('aria-label') && !element.hasAttribute('data-sm-tip-named')) return true;
  if (element.matches('input, select, textarea')) return Boolean(element.labels?.length) || Boolean(element.getAttribute('placeholder'));
  return Boolean((element.textContent || '').trim()) || Boolean(element.querySelector('img[alt]:not([alt=""])'));
}

/** Moves one element's title into data-sm-tip (or forgets the hint when the app cleared it). */
function take(element) {
  if (!(element instanceof Element) || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;
  if (!element.hasAttribute('title')) return;
  const text = element.getAttribute('title') || '';
  ownRemovals.set(element, (ownRemovals.get(element) || 0) + 1);
  element.removeAttribute('title');
  if (!text.trim()) {
    forget(element);
    return;
  }
  element.dataset.smTip = text;
  if (!hasName(element)) {
    element.setAttribute('aria-label', text);
    element.setAttribute('data-sm-tip-named', '');
    element.removeAttribute('aria-description');
  } else if (!element.hasAttribute('data-sm-tip-named')) {
    // A hint that only shows the name would be read twice.
    const name = element.getAttribute('aria-label') || (element.textContent || '').trim();
    if (name === text) element.removeAttribute('aria-description');
    else element.setAttribute('aria-description', text);
  }
  if (anchor === element && tip?.matches(':popover-open')) show(element);
}

function forget(element) {
  delete element.dataset.smTip;
  if (element.hasAttribute('data-sm-tip-named')) {
    element.removeAttribute('aria-label');
    element.removeAttribute('data-sm-tip-named');
  }
  element.removeAttribute('aria-description');
  if (anchor === element) hide();
}

function show(element) {
  const text = element.dataset.smTip;
  if (!text || !element.isConnected || !tip) return;
  anchor = element;
  tip.textContent = text;
  if (!tip.matches(':popover-open')) tip.showPopover();
  const spot = placePanel({
    anchor: element.getBoundingClientRect(),
    panel: { width: tip.offsetWidth, height: tip.offsetHeight },
    viewport: { width: window.innerWidth, height: window.innerHeight },
    gap: 8,
    margin: 6,
    align: 'center',
    minHeight: 0,
  });
  tip.style.setProperty('left', `${spot.left}px`);
  tip.style.setProperty('top', `${spot.top}px`);
  tip.dataset.side = spot.side;
}

function hide() {
  clearTimeout(timer);
  timer = 0;
  if (tip?.matches(':popover-open')) {
    tip.hidePopover();
    hiddenAt = Date.now();
  }
  anchor = null;
}

function plan(element, delay) {
  clearTimeout(timer);
  if (anchor === element && tip?.matches(':popover-open')) return;
  const wait = Date.now() - hiddenAt < WARM_FOR_MS ? 0 : delay;
  const pending = element;
  if (tip?.matches(':popover-open')) hide();
  anchor = pending;
  timer = setTimeout(() => {
    timer = 0;
    if (anchor === pending) show(pending);
  }, wait);
}

const holder = (target) => (target instanceof Element ? target.closest('[data-sm-tip]') : null);

/** Starts the app's tooltips: every title in the page now, and every one set later. */
export function startTooltips() {
  if (started || typeof document === 'undefined') return;
  started = true;
  tip = document.createElement('div');
  tip.className = 'sm-tooltip';
  tip.setAttribute('popover', 'manual');
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('aria-hidden', 'true');
  document.body.append(tip);

  for (const element of document.querySelectorAll('[title]')) take(element);
  new MutationObserver((records) => {
    const changed = new Map();
    const added = [];
    for (const record of records) {
      if (record.type === 'attributes') changed.set(record.target, (changed.get(record.target) || 0) + 1);
      else added.push(...record.addedNodes);
    }
    // Per element, what matters is where its title ended up. This file's own removals come first
    // in the list (they were made before anything the app did since), so any change beyond them
    // is the app's: a title to take, or a hint it took away.
    for (const [element, count] of changed) {
      const own = Math.min(ownRemovals.get(element) || 0, count);
      ownRemovals.set(element, (ownRemovals.get(element) || 0) - own);
      if (element.hasAttribute('title')) take(element);
      else if (count > own && element instanceof HTMLElement && element.dataset.smTip !== undefined) forget(element);
    }
    // After the changes: a title set on a node that came in the same moment is in both lists, and its
    // own removal must not count as one of the changes above.
    for (const node of added) {
      if (!(node instanceof Element)) continue;
      take(node);
      for (const element of node.querySelectorAll('[title]')) take(element);
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['title'], childList: true, subtree: true });

  document.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    const element = holder(event.target);
    if (element) plan(element, SHOW_AFTER_MS);
    else if (anchor) hide();
  }, true);
  document.addEventListener('pointerout', (event) => {
    if (anchor && !holder(event.relatedTarget)) hide();
  }, true);
  document.addEventListener('focusin', (event) => {
    const element = holder(event.target);
    // Only for focus the keyboard moved: a click that focuses a button has just dismissed the hint.
    if (element && event.target instanceof Element && event.target.matches(':focus-visible')) plan(element, 150);
  });
  document.addEventListener('focusout', () => { if (anchor) hide(); });
  for (const name of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(name, () => { if (anchor) hide(); }, { capture: true, passive: true });
  document.addEventListener('scroll', () => { if (anchor) hide(); }, true);
  window.addEventListener('blur', () => { if (anchor) hide(); });
}
