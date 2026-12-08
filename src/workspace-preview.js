/**
 * The Workspace tab's other ways to show a file, over the editor:
 *   - a file the editor cannot show (a ZIP, a program, text over 1 MB): a tidy card with Open,
 *     Download and Show in folder, in place of an error;
 *   - a picture, a sound, a video, a PDF, a Word, Excel or PowerPoint file: itself;
 *   - Preview for Markdown, tables (CSV), drawings (SVG) and web pages, with the text a click away.
 * Documents and pages are in a frame of their own (src/page-viewer.js).
 * Pictures come from main through scalemax-media: (lib/file-actions.cjs), only for files inside
 * the open folder. DOM by createElement only.
 */
import { extensionOf, fileKind, parseCsv, showsInWindow, sizeText } from './file-kinds.mjs';
import { copyWords, bridge, downloadFiles, fullPath, openOutside, revealFile, viewPictures, viewerItem } from './file-bridge.js';
import { element, fileIcon, iconButton, openMenu } from './file-menu.js';
import { renderMarkdown } from './markdown.js';
import { canView, createFrame, pagesBridge } from './page-viewer.js';

const $ = (selector) => document.querySelector(selector);
const MARKDOWN = new Set(['md', 'mdx', 'markdown']);
const TABLES = new Set(['csv', 'tsv']);
const TABLE_ROWS = 500;
// Text kinds are tried in the editor first; these never are.
const NEVER_TEXT = new Set(['document', 'pdf', 'slides', 'archive', 'audio', 'video', 'book', 'data', 'program']);

/** Whether a file is shown without trying the editor: pictures, sounds, documents, archives. */
export function previewsOnly(path) {
  const { kind, ext } = fileKind(path);
  if (ext === 'bat' || ext === 'cmd') return false;
  if (NEVER_TEXT.has(kind)) return true;
  if (kind === 'sheet') return !TABLES.has(ext);
  return kind === 'image' && ext !== 'svg';
}

/** Error codes of a read that mean "not a text file" (lib/workspace.cjs): shown as a card instead. */
export function previewReason(code) {
  if (code === 'BINARY_FILE' || code === 'INVALID_UTF8') return 'binary';
  return code === 'FILE_TOO_LARGE' ? 'large' : '';
}

/** What Preview shows for a text file: 'markdown', 'table', 'drawing', 'page', or '' when it has none. */
export function previewMode(path) {
  const ext = extensionOf(path);
  if (MARKDOWN.has(ext)) return 'markdown';
  if (TABLES.has(ext)) return 'table';
  if (ext === 'svg') return 'drawing';
  return canView(path) === 'page' ? 'page' : '';
}

// ---------------------------------------------------------------------------
// The head's buttons: Preview / Edit, Open in browser, and "…"
// ---------------------------------------------------------------------------

function actionsHost() {
  const head = $('#editor-tab');
  const save = $('#editor-save');
  if (!head?.insertBefore || !save) return null;
  let host = head.querySelector('.ws-editor-actions');
  if (!host) {
    host = element('div', 'ws-editor-actions');
    head.insertBefore(host, save);
  }
  return host;
}

/** The menu of a file that is open (or any file of the open folder). */
export function fileMenuItems(app, path, { opens = true } = {}) {
  const page = fileKind(path).kind === 'page';
  return [
    opens ? { label: page ? 'Open in browser' : 'Open in its app', icon: page ? 'page' : 'open', run: () => void openOutside(app, null, path) } : null,
    { label: 'Show in folder', icon: 'folder', run: () => void revealFile(app, null, path) },
    { label: 'Download a copy', icon: 'download', run: () => void downloadFiles(app, null, [path]) },
    null,
    { label: 'Copy path', icon: 'copy', run: () => void copyWords(app, fullPath(app.workspace.root, path), 'Path copied') },
    { label: 'Copy relative path', icon: 'copy', run: () => void copyWords(app, path, 'Path copied') },
  ].filter((item, index) => item || index > 1);
}

function renderActions(app, tab, redraw) {
  const host = actionsHost();
  if (!host) return;
  if (!tab || !bridge()) {
    host.replaceChildren();
    return;
  }
  const buttons = [];
  const mode = tab.preview ? '' : previewMode(tab.path);
  if (mode) {
    const toggle = element('button', 'button secondary compact ws-preview-toggle', tab.previewing ? 'Edit' : 'Preview');
    toggle.title = tab.previewing ? 'Back to the text' : mode === 'table' ? 'See it as a table' : mode === 'drawing' ? 'See the drawing' : mode === 'page' ? 'See the page' : 'See it as a page';
    toggle.addEventListener('click', () => {
      tab.previewing = !tab.previewing;
      redraw();
      host.querySelector('.ws-preview-toggle')?.focus();
    });
    buttons.push(toggle);
  }
  if (!tab.preview && fileKind(tab.path).kind === 'page') {
    const browse = element('button', 'button secondary compact', 'Open in browser');
    browse.addEventListener('click', () => void openOutside(app, null, tab.path));
    buttons.push(browse);
  }
  const more = iconButton('more', 'More', 'ws-icon-button', (_event, button) => openMenu({ anchor: button, items: fileMenuItems(app, tab.path), label: tab.name }), { iconOnly: true, hint: 'More' });
  more.setAttribute('aria-haspopup', 'menu');
  buttons.push(more);
  host.replaceChildren(...buttons);
}

// ---------------------------------------------------------------------------
// The pane over the editor
// ---------------------------------------------------------------------------

let drawn = 0;
// The document or page on screen: { path, root, kind, frame }.
let mounted = null;

function unmount() {
  mounted?.frame.close();
  mounted = null;
}
// What of a tab is in a frame: 'document', 'page' or ''.
function framedAs(tab, mode) {
  if (mode === 'page') return 'page';
  const shows = tab?.preview && tab.reason === 'file' ? canView(tab.path) : '';
  return shows && shows !== 'page' ? 'document' : '';
}

/** Puts a document or a page over the editor; false when main could not show it. */
async function mount(app, tab, host, token, kind, text) {
  const root = app.workspace.root;
  // Asked for again later, it is the text of then.
  const load = () => {
    const words = mounted?.path === tab.path ? mounted.text : text;
    return kind === 'page' ? pagesBridge().web({ path: tab.path, ...(typeof words === 'string' ? { text: words } : {}) }) : pagesBridge().document({ path: tab.path });
  };
  let result = null;
  try { result = await load(); } catch { result = null; }
  if (token !== drawn || !host.isConnected || app.workspace.root !== root) {
    if (result?.ok) void pagesBridge().close({ token: result.data.token });
    return true;
  }
  if (!result?.ok) return false;
  unmount();
  const frame = createFrame({ kind, name: tab.name, data: result.data, again: load });
  mounted = { path: tab.path, root, kind, frame, text: typeof text === 'string' ? text : null };
  host.classList.add('is-framed');
  if (frame.tools) {
    const strip = element('div', 'ws-page-strip');
    strip.append(frame.tools);
    host.replaceChildren(strip, frame.node);
  } else host.replaceChildren(frame.node);
  return true;
}

function pane() {
  const body = $('.ws-editor-body');
  if (!body?.append || typeof body.querySelector !== 'function') return null;
  let host = body.querySelector('#editor-preview');
  if (!host) {
    host = element('div', 'ws-preview');
    host.id = 'editor-preview';
    host.tabIndex = -1;
    host.setAttribute('role', 'region');
    body.append(host);
  }
  return host;
}

/**
 * Draws what the active tab shows besides its text: nothing for a plain text tab. `text()` is the
 * tab's text with unsaved edits, `redraw()` draws the tab again (Preview / Edit was pressed).
 */
export function renderPreview(app, tab, { text = () => '', redraw = () => {} } = {}) {
  renderActions(app, tab, redraw);
  const host = pane();
  if (!host) return;
  const token = (drawn += 1);
  const view = $('#editor-view');
  const mode = tab && !tab.preview && tab.previewing ? previewMode(tab.path) : '';
  const shown = Boolean(tab && (tab.preview || mode));
  const framed = framedAs(tab, mode);
  const stays = Boolean(mounted && framed === mounted.kind && tab.path === mounted.path && app.workspace.root === mounted.root && mounted.frame.node.isConnected);
  if (!stays) unmount();
  host.hidden = !shown;
  if (view) view.inert = shown;
  // A video or a sound stops when its tab goes.
  if (!shown || host.dataset.path !== tab.path) for (const media of host.querySelectorAll('audio, video')) media.pause();
  if (!shown) {
    host.replaceChildren();
    delete host.dataset.path;
    return;
  }
  host.setAttribute('aria-label', `Preview of ${tab.name}`);
  host.className = `ws-preview is-${mode || 'file'}${stays ? ' is-framed' : ''}`;
  const same = host.dataset.path === tab.path;
  host.dataset.path = tab.path;
  if (stays) {
    // Saved or changed: the page follows. (A document follows its file by itself.)
    const now = framed === 'page' && tab.dirty ? text() : null;
    if (framed === 'page' && now !== mounted.text) {
      mounted.text = now;
      void mounted.frame.setText(now);
    }
  } else if (framed === 'page') {
    host.replaceChildren();
    void mount(app, tab, host, token, 'page', tab.dirty ? text() : null).then((done) => {
      if (done || token !== drawn) return;
      app.showToast('That page could not be shown.');
      tab.previewing = false;
      redraw();
    });
  } else if (mode === 'markdown') {
    const at = same ? host.scrollTop : 0;
    const page = element('div', 'ws-preview-page md');
    page.append(renderMarkdown(text()));
    host.replaceChildren(page);
    host.scrollTop = at;
  } else if (mode === 'table') {
    host.replaceChildren(table(text(), extensionOf(tab.path)));
  } else if (mode === 'drawing') {
    const image = element('img', 'ws-preview-image');
    image.alt = tab.name;
    // As a picture, nothing in it can run or load anything.
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text())}`;
    const stage = element('div', 'ws-preview-stage');
    stage.append(image);
    host.replaceChildren(stage);
  } else {
    if (!same) host.replaceChildren(...(framed ? [] : [card(app, tab, null)]));
    void drawFile(app, tab, host, token, framed);
  }
}

function table(text, ext) {
  const { rows, columns, more } = parseCsv(text, { ext, limit: TABLE_ROWS });
  const wrap = element('div', 'ws-preview-table');
  if (!rows.length) {
    wrap.append(element('p', 'ws-preview-note', 'This table is empty.'));
    return wrap;
  }
  const grid = element('table');
  const head = element('thead');
  const body = element('tbody');
  rows.forEach((row, index) => {
    const line = element('tr');
    const number = element('th', 'ws-preview-number', index ? String(index) : '');
    number.scope = 'row';
    line.append(number);
    for (let column = 0; column < columns; column += 1) {
      const cell = element(index ? 'td' : 'th', '', row[column] ?? '');
      if (index && /^[-+]?[$€£₹]?\s?[\d.,]+%?$/.test((row[column] ?? '').trim())) cell.className = 'is-number';
      if (!index) cell.scope = 'col';
      line.append(cell);
    }
    (index ? body : head).append(line);
  });
  grid.append(head, body);
  wrap.append(grid);
  if (more) wrap.append(element('p', 'ws-preview-note', `The first ${TABLE_ROWS} rows. Open it in its app to see all of them.`));
  return wrap;
}

function reasonWords(tab, info) {
  if (info && !info.exists) return 'It was moved or deleted.';
  if (tab.reason === 'large') return 'It is too big for the editor. Open it in its own app.';
  const { kind } = fileKind(tab.path);
  if (info?.runs) return 'It can run on your computer, so ScaleMax only shows you where it is.';
  if (kind === 'code' || kind === 'text') return 'It is not a text file, so the editor cannot show it.';
  return 'It opens in its own app.';
}

// The tidy card for a file the editor cannot show.
function card(app, tab, info) {
  const { kind, label } = fileKind(tab.path);
  const gone = Boolean(info && !info.exists);
  const box = element('div', 'ws-file-card');
  box.dataset.kind = kind;
  const tile = element('span', 'file-tile');
  tile.append(fileIcon(kind));
  box.append(tile, element('h3', '', tab.name), element('p', 'ws-file-meta', [label, info?.exists ? sizeText(info.size) : ''].filter(Boolean).join(' · ')), element('p', 'ws-file-why', reasonWords(tab, info)));
  if (!gone) {
    const row = element('div', 'ws-file-acts');
    if (!info?.runs) {
      const open = element('button', 'button primary', 'Open');
      open.addEventListener('click', () => void openOutside(app, null, tab.path));
      row.append(open);
    }
    const download = element('button', 'button secondary', 'Download');
    download.addEventListener('click', () => void downloadFiles(app, null, [tab.path]));
    const folder = element('button', 'button secondary', 'Show in folder');
    folder.addEventListener('click', () => void revealFile(app, null, tab.path));
    row.append(download, folder);
    box.append(row);
  }
  return box;
}

async function drawFile(app, tab, host, token, framed) {
  if (framed && await mount(app, tab, host, token, framed)) return;
  if (token !== drawn || !host.isConnected) return;
  let result = null;
  try { result = await bridge()?.info({ paths: [tab.path], preview: true }); } catch { result = null; }
  if (token !== drawn || !host.isConnected) return;
  const info = result?.ok ? result.data.files[0] : null;
  const preview = info?.exists ? info.preview : null;
  if (!preview || !showsInWindow(tab.path)) {
    host.replaceChildren(card(app, tab, info));
    return;
  }
  // The same version is on screen already (and a video keeps playing).
  if (host.querySelector('[data-src]')?.dataset.src === preview.url) return;
  const stage = element('div', 'ws-preview-stage');
  const line = element('p', 'ws-preview-note', sizeText(info.size));
  let media;
  if (preview.kind === 'image') {
    media = element('button', 'ws-preview-open');
    media.setAttribute('aria-label', `See ${tab.name} large`);
    const image = element('img', 'ws-preview-image');
    image.alt = tab.name;
    image.addEventListener('load', () => {
      line.textContent = [image.naturalWidth ? `${image.naturalWidth} × ${image.naturalHeight}` : '', sizeText(info.size)].filter(Boolean).join(' · ');
    });
    image.src = preview.url;
    image.addEventListener('error', () => host.replaceChildren(card(app, tab, info)));
    media.append(image);
    media.addEventListener('click', async () => {
      if (!(await viewPictures(app, [viewerItem(app, null, tab.path, preview)], 0, media))) await openOutside(app, null, tab.path);
    });
  } else {
    media = element(preview.kind, 'ws-preview-media');
    media.controls = true;
    media.preload = 'metadata';
    media.src = preview.url;
    media.addEventListener('error', () => host.replaceChildren(card(app, tab, info)));
  }
  media.dataset.src = preview.url;
  stage.append(media, line);
  host.replaceChildren(stage);
}

