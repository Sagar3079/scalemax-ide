/**
 * The ScaleMax Browser in the app window (lib/browser.cjs is the window itself): the Browser button
 * in the title bar shows it (with how many pages are open), and Add-ons > Tools holds its switch
 * ("Chats may use Browser") and "Browser data". Main owns the setting and the pages;
 * this module only shows their state (`browser:changed`) and asks main to act. It binds itself
 * when the page loads, so app.js needs nothing for it. DOM by createElement / textContent only.
 */
import { askConfirm } from './confirm-dialog.js';
import { focusLost } from './menus.js';

const $ = (selector) => document.querySelector(selector);
const state = { enabled: true, tabs: 0, known: false, busy: false, bound: false };

function bridge() {
  return typeof window !== 'undefined' ? window.scalemaxAPI?.browser || null : null;
}

/** What the Browser button says to a screen reader: "Browser", "Browser, 2 pages open". */
export function browserButtonLabel(tabs) {
  const count = Number.isSafeInteger(tabs) && tabs > 0 ? tabs : 0;
  if (!count) return 'Show the ScaleMax Browser';
  return `Show the ScaleMax Browser, ${count} page${count === 1 ? '' : 's'} open`;
}

/** The state main sent, or null when it is not one: { enabled, tabs, open }. */
export function browserState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    enabled: value.enabled !== false,
    tabs: Number.isSafeInteger(value.tabs) && value.tabs > 0 ? value.tabs : 0,
    open: value.open === true,
  };
}

function setStatus(text) {
  const status = $('#browser-status');
  if (status) status.textContent = text || '';
}

function render() {
  const button = $('#browser-btn');
  if (button) {
    // In the strip only while it is in use: a window of its own, or pages open in it.
    button.hidden = !state.known || !(state.open || state.tabs);
    button.setAttribute('aria-label', browserButtonLabel(state.tabs));
    button.title = state.enabled
      ? 'Show the ScaleMax Browser'
      : 'Show the ScaleMax Browser. Chats may not use it: Add-ons, Tools.';
  }
  const count = $('#browser-btn-count');
  if (count) {
    count.hidden = !state.tabs;
    count.textContent = state.tabs ? String(state.tabs) : '';
  }
  const toggle = $('#browser-enabled-toggle');
  if (toggle) {
    toggle.setAttribute('aria-checked', String(state.enabled));
    toggle.disabled = !state.known || state.busy;
  }
  const clear = $('#browser-clear-btn');
  if (clear) clear.disabled = !state.known || state.busy;
}

function apply(result) {
  const next = result?.ok ? browserState(result.data) : null;
  if (!next) return false;
  Object.assign(state, next, { known: true });
  render();
  return true;
}

async function refresh() {
  const api = bridge();
  if (!api) return;
  try {
    apply(await api.get());
  } catch { /* the button stays hidden */ }
}

async function show() {
  const api = bridge();
  if (!api) return;
  const result = await api.show().catch(() => null);
  if (!apply(result)) setStatus('The ScaleMax Browser could not be shown.');
}

async function flip() {
  const api = bridge();
  if (!api || state.busy) return;
  const toggle = $('#browser-enabled-toggle');
  const had = document.activeElement === toggle;
  state.busy = true;
  render();
  const wanted = !state.enabled;
  try {
    const result = await api.setEnabled(wanted);
    if (apply(result)) setStatus(wanted ? '' : 'Chats do not use the browser now. Its pages were closed.');
    else setStatus(result?.error?.message || 'The setting could not be saved.');
  } catch {
    setStatus('The setting could not be saved.');
  } finally {
    state.busy = false;
    render();
    // (Off while it was saved.)
    if (had && focusLost()) toggle.focus();
  }
}

async function clearData(event) {
  const api = bridge();
  if (!api || state.busy) return;
  const confirmed = await askConfirm({
    title: 'Clear browser data?',
    message: 'You are signed out of every site in the ScaleMax Browser. Its cookies, site data and cache are removed and its pages close.',
    note: 'Your chats, settings and files stay.',
    confirmLabel: 'Clear',
    danger: true,
    returnFocus: event?.currentTarget || null,
  });
  if (!confirmed) return;
  state.busy = true;
  render();
  try {
    const result = await api.clearData();
    if (apply(result)) setStatus('Browser data cleared.');
    else setStatus(result?.error?.message || 'The browser data could not be cleared.');
  } catch {
    setStatus('The browser data could not be cleared.');
  } finally {
    state.busy = false;
    render();
  }
}

export function bindBrowserUi() {
  const api = bridge();
  if (state.bound || !api || typeof document === 'undefined') return;
  state.bound = true;
  $('#browser-btn')?.addEventListener('click', () => void show());
  $('#browser-enabled-toggle')?.addEventListener('click', () => void flip());
  $('#browser-clear-btn')?.addEventListener('click', (event) => void clearData(event));
  api.onChanged?.((value) => {
    const next = browserState(value);
    if (!next) return;
    Object.assign(state, next, { known: true });
    render();
  });
  render();
  void refresh();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') bindBrowserUi();
