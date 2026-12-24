/**
 * The page's half of the window (lib/window-setup.cjs is main's): the zoom note and the title bar
 * at any zoom, what the right-click menu offers over a message or its code, files dropped in the
 * wrong place, the mouse's back and forward buttons, and the badge for replies not seen yet.
 */

const $ = (selector) => document.querySelector(selector);
const NOTE_MS = 1400;

/** "110%" for a zoom factor of 1.1. */
export function zoomText(zoom) {
  return `${Math.round((Number.isFinite(zoom) && zoom > 0 ? zoom : 1) * 100)}%`;
}

/** What a right-click landed on, as the menu knows it: 'code' and/or 'message', in one string. */
export function underPointer(target) {
  const found = [];
  if (target?.closest?.('.md-code, .chat-bubble pre')) found.push('code');
  if (target?.closest?.('.chat-bubble:not(.live-reply)')?.querySelector('.msg-text')) found.push('message');
  return found.join(' ');
}

/** The text "Copy code" or "Copy message" copies for what was right-clicked. */
export function textUnder(target, what) {
  if (what === 'code') {
    const block = target?.closest?.('.md-code, .chat-bubble pre');
    const code = block?.querySelector?.('pre') || block;
    return String(code?.textContent || '').replace(/\n$/, '');
  }
  // Read as it reads: without the buttons and figures around it.
  const body = target?.closest?.('.chat-bubble')?.querySelector('.msg-text');
  return String(body?.innerText ?? body?.textContent ?? '').trim();
}

/** True when a drag carries files (not text dragged from one field to another). */
export function carriesFiles(transfer) {
  return Array.from(transfer?.types || []).includes('Files');
}

/** How many replies the badge counts: tasks with one not seen, and one that ended here while the window was away. */
export function badgeCountFor({ unread = [], archived = () => false, away = false } = {}) {
  let count = away ? 1 : 0;
  for (const id of unread) if (!archived(id)) count += 1;
  return count;
}

export function bindWindowUi(app) {
  const root = document.documentElement;
  const api = window.scalemaxAPI?.appWindow;
  let under = null;

  // ---- Right-click: main's menu asks what is there (lib/context-menu.cjs UNDER_SCRIPT) ----
  document.addEventListener('contextmenu', (event) => {
    under = event.target;
    root.dataset.smUnder = underPointer(event.target);
  }, true);

  async function copyUnder(what) {
    const button = under?.closest?.('.chat-bubble')?.querySelector('.msg-copy');
    // A reply's own Copy has its Markdown as it was written.
    if (what === 'message' && button) {
      button.click();
      app.showToast('Message copied');
      return;
    }
    const text = textUnder(under, what);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      app.showToast(what === 'code' ? 'Code copied' : 'Message copied');
    } catch {
      app.showToast('That could not be copied. Select it and copy it instead.');
    }
  }

  // ---- Zoom ----
  let note = null;
  let timer = 0;
  function showZoom(zoom) {
    if (!note) {
      note = document.createElement('div');
      note.className = 'zoom-note';
      note.setAttribute('role', 'status');
      note.setAttribute('popover', 'manual');
      document.body.append(note);
    }
    note.textContent = zoomText(zoom);
    // In the top layer, over any dialog; shown again it comes to the front.
    if (note.matches(':popover-open')) note.hidePopover();
    note.showPopover();
    window.clearTimeout(timer);
    timer = window.setTimeout(() => note.hidePopover(), NOTE_MS);
  }
  // The room the traffic lights need stays the same on the glass, so it shrinks on a zoomed page.
  function setZoom(zoom) {
    if (Number.isFinite(zoom) && zoom > 0) root.style.setProperty('--sm-zoom', String(zoom));
  }
  function setFullScreen(on) {
    root.toggleAttribute('data-full-screen', on === true);
  }

  api?.onEvent?.((event) => {
    if (event?.type === 'zoom') {
      setZoom(event.zoom);
      if (event.shown) showZoom(event.zoom);
    } else if (event?.type === 'full-screen') setFullScreen(event.on);
    else if (event?.type === 'note' && typeof event.message === 'string') app.showToast(event.message);
    else if (event?.type === 'copy-under' && (event.what === 'code' || event.what === 'message')) void copyUnder(event.what);
  });
  void Promise.resolve(api?.state?.()).then((result) => {
    if (!result?.ok) return;
    setZoom(result.data.zoom);
    setFullScreen(result.data.fullScreen);
  }, () => {});

  // A toast on screen stays over the page as the window changes.
  window.addEventListener('resize', () => {
    const toast = $('#toast.show');
    if (toast) app.placeToast(toast, toast.closest('dialog'));
  });

  // ---- A file dropped where nothing takes it: nothing happens (the message box takes its own) ----
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (event) => {
      if (event.defaultPrevented || !carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'none';
    });
  }

  // ---- F10 opens the menu of a window without a menu bar, as Alt or F10 do elsewhere on Windows ----
  document.addEventListener('keydown', (event) => {
    const button = $('#app-menu-btn');
    if (event.key !== 'F10' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented || !button || button.hidden) return;
    event.preventDefault();
    button.click();
  });

  // ---- The mouse's back and forward buttons: the app is one page ----
  for (const type of ['mousedown', 'mouseup', 'auxclick']) {
    window.addEventListener(type, (event) => { if (event.button === 3 || event.button === 4) event.preventDefault(); });
  }

  // ---- The badge ----
  let running = false;
  let away = false;
  let shown = 0;
  function badge() {
    const now = app.replies.has(app.currentTaskId);
    if (running && !now && !document.hasFocus()) away = true;
    if (now) away = false;
    running = now;
    const put = new Set(app.tasks.filter((task) => task.archived).map((task) => task.id));
    // (The chat in front counts once, seen on Home or not.)
    const count = badgeCountFor({ unread: app.unreadTasks, archived: (id) => put.has(id), away: away && !app.unreadTasks.has(app.currentTaskId) });
    if (count === shown) return;
    shown = count;
    void Promise.resolve(api?.badge?.({ count })).catch(() => {});
  }
  window.addEventListener('focus', () => { away = false; badge(); });
  // The list is drawn again whenever a reply starts, ends or is seen.
  const list = $('#tasks-list');
  if (api?.badge && list && typeof MutationObserver === 'function') new MutationObserver(badge).observe(list, { childList: true });
}
