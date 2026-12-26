/**
 * Documents and web pages in the window: a PDF, Word, Excel or PowerPoint file, a page of the
 * task's folder, the HTML of a code block. Each is in a frame of its own that main serves
 * (lib/page-frames.cjs): no bridge to the app, no other file than it was given, and for a web page
 * no internet unless the user lets that one page use it. What is shown follows the file: when it
 * changes on the disk, the frame loads it again.
 *
 *   openPageViewer(app, …)   over the whole window (a card under a reply, a code block, a chip)
 *   createFrame(…)           only the frame (the Workspace tab puts it over the editor)
 *
 * Look: src/page-viewer.css. DOM by createElement and textContent only.
 */
import { closeButton } from './dialog-close.js';
import { baseName, fileKind, sizeText, viewerKind } from './file-kinds.mjs';
import { downloadFiles, inTask, openOutside } from './file-bridge.js';
import { element, fileIcon, iconButton } from './file-menu.js';

const POLL_MS = 1000;

export const pagesBridge = () => globalThis.window?.scalemaxAPI?.pages || null;
/** What the window shows a file as: 'pdf', 'word', 'sheet', 'slides', 'page', or '' when it cannot. */
export function canView(path) {
  return pagesBridge() ? viewerKind(path) : '';
}

// ---- All frames --------------------------------------------------------------------------------

const frames = new Set();
let bound = false;
const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

function bind() {
  if (bound) return;
  bound = true;
  // Only the app's own viewer (a document's frame) is listened to; a web page can say what it likes.
  window.addEventListener('message', (event) => {
    if (event.data?.scalemax !== 'document') return;
    for (const frame of frames) if (frame.kind === 'document' && frame.isFrom(event.source)) frame.heard(event.data);
  });
  new MutationObserver(() => { for (const frame of frames) if (frame.kind === 'document') frame.say({ scalemax: 'theme', theme: theme() }); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}
let toldLink = 0;
/** A link in a page that leads out of it: said, not followed. Escape in a page closes its viewer, as everywhere. */
export function bindPageViewer(app) {
  pagesBridge()?.onEscape?.(() => { for (const frame of [...frames]) if (frame.kind === 'page' && frame.hasFocus()) frame.escape(); });
  pagesBridge()?.onLink?.(() => {
    if (Date.now() - toldLink < 4000) return;
    toldLink = Date.now();
    app.showToast('That link goes to a website, so it does not open in the preview.');
  });
}

// ---- One frame ---------------------------------------------------------------------------------

/**
 * @param {{
 *   kind: 'document'|'page', name: string,
 *   data: { token: string, url: string, remote?: boolean },  what main answered
 *   again: () => Promise<object>,   asks main for it again (main forgets old ones)
 *   focus?: boolean, onEscape?: () => void,
 * }} options
 * @returns {{ node: HTMLElement, tools: HTMLElement|null, setText(text: string|null): Promise<void>, close(): void }}
 *   `tools`: a page's buttons (how wide, load again), for whoever shows the frame to place.
 */
export function createFrame({ kind, name, data, again, focus = false, onEscape = () => {} }) {
  bind();
  const page = kind === 'page';
  const api = pagesBridge();
  const node = element('div', `page-frame is-${kind}`);
  node.dataset.width = 'computer';
  const stage = element('div', 'page-frame-stage');
  const note = element('div', 'page-frame-note');
  note.hidden = true;
  node.append(note, stage);
  let iframe = null;
  let { token, url } = data;
  let internet = false;
  let version = null;
  let pending = null;
  let timer = 0;
  let closed = false;
  let wasOn = false;

  function draw() {
    const next = document.createElement('iframe');
    next.className = 'page-frame-view';
    // (Not a title: that would be a tooltip over all of it.)
    next.setAttribute('aria-label', name);
    // What a page may do: run its scripts in its own origin. No popups, no boxes over the window,
    // no downloads, and never the whole window.
    next.setAttribute('sandbox', page ? 'allow-scripts allow-same-origin allow-forms allow-pointer-lock' : 'allow-scripts allow-same-origin');
    next.setAttribute('referrerpolicy', 'no-referrer');
    next.src = page ? url : `${url}&theme=${theme()}`;
    if (iframe) iframe.replaceWith(next);
    else stage.append(next);
    iframe = next;
  }
  function showNote(remote) {
    note.hidden = !remote || internet;
    if (note.hidden || note.childElementCount) return;
    const load = element('button', 'button secondary compact', 'Load them');
    load.addEventListener('click', async () => {
      const result = await api.internet({ token, on: true }).catch(() => null);
      if (result?.ok && closed) void api.close({ token: result.data.token }).catch(() => {});
      if (!result?.ok || closed) return;
      ({ token, url } = result.data);
      version = null;
      pending = null;
      internet = true;
      note.hidden = true;
      draw();
    });
    note.append(element('span', '', 'This page uses things from the internet, so parts of it may be missing.'), load);
  }
  // Main forgot it (many others were opened since): asked for again.
  async function renew() {
    const result = await again().catch(() => null);
    if (closed || !result?.ok) return;
    ({ token, url } = result.data);
    version = null;
    internet = false;
    showNote(result.data.remote);
    draw();
  }
  async function look() {
    if (!node.isConnected) {
      if (wasOn) { frame.close(); return; }
    } else {
      wasOn = true;
      if (document.visibilityState !== 'hidden') {
        const result = await api.version({ token }).catch(() => null);
        if (closed) return;
        if (result?.error?.code === 'CLOSED') await renew();
        else if (result?.ok) {
          const now = result.data.version;
          if (version === null) version = now;
          else if (now === version) pending = null;
          // A file still being written is waited for: it loads once it stays as it is.
          else if (now === pending) { version = now; pending = null; draw(); } else pending = now;
        }
      }
    }
    if (!closed) timer = window.setTimeout(look, POLL_MS);
  }

  let tools = null;
  if (page) {
    tools = element('div', 'page-frame-tools');
    const group = element('div', 'segmented page-frame-widths');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'How wide');
    const options = [['computer', 'Computer'], ['phone', 'Phone']].map(([width, label]) => {
      const option = element('button', 'segmented-option');
      option.append(fileIcon(width));
      option.setAttribute('role', 'radio');
      option.setAttribute('aria-label', label);
      option.title = label;
      option.addEventListener('click', () => choose(width));
      option.dataset.width = width;
      return option;
    });
    const choose = (width, take = false) => {
      node.dataset.width = width;
      for (const option of options) {
        const on = option.dataset.width === width;
        option.setAttribute('aria-checked', String(on));
        option.tabIndex = on ? 0 : -1;
        if (on && take) option.focus();
      }
    };
    group.addEventListener('keydown', (event) => {
      if (!/^Arrow/.test(event.key)) return;
      event.preventDefault();
      choose(node.dataset.width === 'phone' ? 'computer' : 'phone', true);
    });
    choose('computer');
    group.append(...options);
    tools.append(group, iconButton('reload', 'Load again', 'page-viewer-icon', () => draw(), { iconOnly: true, hint: 'Load again' }));
  }

  const frame = {
    kind,
    node,
    tools,
    isFrom: (source) => Boolean(iframe && source === iframe.contentWindow),
    hasFocus: () => Boolean(iframe) && document.activeElement === iframe,
    escape: () => onEscape(),
    say: (message) => iframe?.contentWindow?.postMessage(message, '*'),
    heard(message) {
      if (message.type === 'escape') onEscape();
      else if (message.type === 'ready') { if (focus) iframe.focus(); } else if (message.type === 'link' && /^(?:https?:|mailto:)/i.test(message.url)) window.open(message.url, '_blank', 'noopener,noreferrer');
    },
    /** A page shown from the editor: its text now, with what is not saved (null: as it is saved). */
    async setText(text) {
      const result = await api.text({ token, text }).catch(() => null);
      if (closed || !result?.ok) return;
      if (result.data.remote !== undefined) showNote(result.data.remote);
      if (result.data.changed === false) return;
      version = null;
      pending = null;
      draw();
    },
    close() {
      if (closed) return;
      closed = true;
      window.clearTimeout(timer);
      frames.delete(frame);
      iframe?.remove();
      void api.close({ token }).catch(() => {});
    },
  };
  frames.add(frame);
  showNote(Boolean(data.remote));
  draw();
  timer = window.setTimeout(look, POLL_MS);
  return frame;
}

// ---- Over the whole window ---------------------------------------------------------------------

let closeOpened = null;

/**
 * @param {{ icon: string, name: string, meta?: string, kind: 'document'|'page', load: () => Promise<object>,
 *   buttons?: (close: () => void) => HTMLElement[], from?: HTMLElement|null }} what
 * @returns {Promise<{ ok: boolean, error?: object }>} main's answer; not ok when it could not be shown.
 */
export async function openPageViewer({ icon, name, meta = '', kind, load, buttons = () => [], from = null }) {
  let result;
  try { result = await load(); } catch (error) { result = { ok: false, error: { message: error?.message } }; }
  if (!result?.ok) return result || { ok: false };
  closeOpened?.();
  const dialog = element('dialog', 'page-viewer');
  dialog.setAttribute('aria-label', name);
  const close = () => dialog.close();
  const frame = createFrame({ kind, name, data: result.data, again: load, focus: kind === 'document', onEscape: close });
  const head = element('div', 'page-viewer-head');
  const tile = element('span', 'file-tile');
  tile.append(fileIcon(icon));
  head.dataset.kind = icon;
  const words = element('div', 'page-viewer-words');
  words.append(element('h2', 'page-viewer-name', name));
  if (meta) words.append(element('p', 'page-viewer-meta', meta));
  const acts = element('div', 'page-viewer-acts');
  if (frame.tools) acts.append(frame.tools);
  acts.append(...buttons(close));
  head.append(tile, words, acts, closeButton(close));
  dialog.append(head, frame.node);
  // A click beside the sheet closes it.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.addEventListener('close', () => {
    if (closeOpened === close) closeOpened = null;
    frame.close();
    dialog.remove();
    if (from?.isConnected) from.focus();
  });
  document.body.append(dialog);
  closeOpened = close;
  dialog.showModal();
  return result;
}

/** A file of a task's folder. True when it is on screen (or opened in its own app, when it is too big to show). */
export async function viewFile(app, taskId, path, { size = 0, from = null } = {}) {
  const shows = canView(path);
  if (!shows) return false;
  const page = shows === 'page';
  const { kind, label } = fileKind(path);
  const input = { ...inTask(app, taskId), path };
  const result = await openPageViewer({
    icon: kind, name: baseName(path), meta: [label, sizeText(size || undefined)].filter(Boolean).join(' · '), kind: page ? 'page' : 'document', from,
    load: () => (page ? pagesBridge().web(input) : pagesBridge().document(input)),
    buttons: () => [
      iconButton('open', page ? 'Open in browser' : 'Open in its app', 'page-viewer-act', () => void openOutside(app, taskId, path)),
      iconButton('download', 'Download', 'page-viewer-act', () => void downloadFiles(app, taskId, [path])),
    ],
  });
  if (result.ok) return true;
  if (['TOO_LARGE', 'NOT_SHOWN'].includes(result.error?.code)) return openOutside(app, taskId, path);
  app.showToast(result.error?.message || 'That file could not be opened.');
  return false;
}

/** A file attached to a message, as it is. `readText`: shows what the model was given of it. */
export async function viewAttachment(file, { readText, from = null }) {
  const { kind, label } = fileKind(file.name);
  const result = await openPageViewer({
    icon: kind, name: file.name, meta: [label, sizeText(file.bytes)].filter(Boolean).join(' · '), kind: 'document', from,
    load: () => pagesBridge().document({ attachment: file.id }),
    buttons: (close) => [iconButton('text', 'Text only', 'page-viewer-act', () => { close(); readText(); }, { hint: 'See the text the model reads' })],
  });
  if (!result.ok) readText();
}

/** The HTML of a code block, with the style sheets and scripts of the blocks around it. */
export async function viewCode(app, html, files, from = null) {
  const result = await openPageViewer({ icon: 'page', name: 'Preview', kind: 'page', from, load: () => pagesBridge().code({ html, files }) });
  if (!result.ok) app.showToast(result.error?.message || 'That page could not be shown.');
}
