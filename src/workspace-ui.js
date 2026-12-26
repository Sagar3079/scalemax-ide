/**
 * ScaleMax IDE: the side panel's Files, for the folder of the chat on screen (src/chat-folder.mjs).
 *
 * Tabbed code editor (CodeMirror 6, set up in src/editor.js: each tab keeps its own editor
 * state, so switching tabs keeps its undo history, selection and scroll position), dirty state
 * from the text itself, revision-checked saves, the review of a reply's changes inside the
 * editor (Keep / Undo per change), ARIA file tree with filtering and Git decorations, a resizable
 * explorer and keyboard shortcuts. It lives in the side panel's Files (src/side-panel-ui.js).
 *
 * The open files, the open folders and the place in the list stay with their folder while a chat of
 * another one is on screen (showFolderTabs), unsaved words included; the words of the search stay
 * with their chat (showChatSearch).
 *
 * app.workspace.openPath / revision / dirty always describe the active tab,
 * so runSkill() and saveFile() keep their meaning.
 * All DOM is built with createElement + textContent. Importing this module
 * never touches the DOM; src/editor.js, which needs a real page, is imported once the Workspace
 * is bound, and until it has loaded (or when it cannot) the plain #editor-input textarea is the
 * editor. The pure helpers are unit-tested in Node.
 */
import { askChoice } from './confirm-dialog.js';
import { folderState, folderWords, placeOf, takeWayOut } from './chat-folder.mjs';
import { saveTextFile } from './file-bridge.js';
import { fileKind } from './file-kinds.mjs';
import { iconButton, openMenu } from './file-menu.js';
import { previewReason, previewsOnly, renderPreview } from './workspace-preview.js';
import { showGitFiles } from './changes-panel-ui.js';

const LAYOUT_KEY = 'scalemax-workspace-layout';
const MAX_TABS = 12;
// The folders whose open files are kept while they are not on screen (those with unsaved ones always are).
const MAX_KEPT = 20;
const SEARCH_WAIT_MS = 120;
const EXPLORER_MIN = 160;
const EXPLORER_MAX = 480;
const KEY_STEP = 16;

// ---------------------------------------------------------------------------
// Pure helpers (no DOM)
// ---------------------------------------------------------------------------

// Language ids, each highlighted by its CodeMirror package (LANGUAGE_SUPPORT in src/editor.js).
const LANGUAGES = {
  javascript: { label: 'JavaScript', exts: ['js', 'mjs', 'cjs'] },
  jsx: { label: 'JavaScript JSX', exts: ['jsx'] },
  typescript: { label: 'TypeScript', exts: ['ts', 'mts', 'cts'] },
  tsx: { label: 'TypeScript JSX', exts: ['tsx'] },
  json: { label: 'JSON', exts: ['json', 'jsonc', 'json5', 'webmanifest'] },
  css: { label: 'CSS', exts: ['css'] },
  scss: { label: 'SCSS', exts: ['scss'] },
  less: { label: 'Less', exts: ['less'] },
  html: { label: 'HTML', exts: ['html', 'htm', 'xhtml'] },
  markdown: { label: 'Markdown', exts: ['md', 'mdx', 'markdown'] },
  python: { label: 'Python', exts: ['py', 'pyw', 'pyi'] },
  rust: { label: 'Rust', exts: ['rs'] },
  go: { label: 'Go', exts: ['go'] },
  java: { label: 'Java', exts: ['java'] },
  c: { label: 'C', exts: ['c', 'h'] },
  cpp: { label: 'C++', exts: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'] },
  php: { label: 'PHP', exts: ['php', 'phtml'] },
  sql: { label: 'SQL', exts: ['sql'] },
  xml: { label: 'XML', exts: ['xml', 'svg', 'plist', 'xsd', 'xsl', 'xslt'] },
  yaml: { label: 'YAML', exts: ['yml', 'yaml'] },
  shell: { label: 'Shell', exts: ['sh', 'zsh', 'bash', 'command'] },
  toml: { label: 'TOML', exts: ['toml'] },
};
const EXT_TO_LANGUAGE = new Map();
for (const [id, language] of Object.entries(LANGUAGES)) {
  for (const ext of language.exts) EXT_TO_LANGUAGE.set(ext, id);
}
const FILENAME_LANGUAGES = new Map([
  ['.zshrc', 'shell'], ['.bashrc', 'shell'], ['.profile', 'shell'], ['dockerfile', 'shell'],
  ['makefile', 'shell'], ['.gitignore', 'shell'], ['.npmrc', 'shell'], ['.editorconfig', 'toml'],
  ['.babelrc', 'json'], ['.eslintrc', 'json'], ['.prettierrc', 'json'], ['cargo.lock', 'toml'], ['pipfile', 'toml'],
]);
// Names a Markdown code fence may use besides the language ids and file extensions.
const FENCE_NAMES = new Map([
  ['node', 'javascript'], ['bash', 'shell'], ['console', 'shell'], ['shellsession', 'shell'],
  ['golang', 'go'], ['c++', 'cpp'], ['yml', 'yaml'], ['svg', 'xml'],
]);
// Languages whose code is usually indented by four spaces (or a tab: Go) when a file shows none.
const FOUR_SPACES = new Set(['python', 'rust', 'java', 'c', 'cpp', 'php']);

/** Lowercase extension of a file name ('' when none; dotfiles have none). */
export function extOf(name) {
  const base = String(name || '').split('/').pop();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Language id for a path, or 'plain'. */
export function languageFor(path) {
  const base = String(path || '').split('/').pop().toLowerCase();
  if (FILENAME_LANGUAGES.has(base)) return FILENAME_LANGUAGES.get(base);
  return EXT_TO_LANGUAGE.get(extOf(base)) || 'plain';
}

export function languageLabel(language) {
  return LANGUAGES[language]?.label || 'Plain text';
}

/** Every language id but 'plain'. */
export function languageIds() {
  return Object.keys(LANGUAGES);
}

/** Language id for the info string of a Markdown code fence ("```ts"), or null. */
export function fenceLanguage(info) {
  const name = String(info || '').trim().split(/[\s{,]/)[0].toLowerCase();
  if (!name) return null;
  if (Object.hasOwn(LANGUAGES, name)) return name;
  return FENCE_NAMES.get(name) || EXT_TO_LANGUAGE.get(name) || null;
}

/**
 * The line break a text uses: '\r\n' when every line ends with one, '\r' for a file of old Mac
 * line breaks only, else '\n'. The editor keeps it, so saving writes the file's own line breaks
 * (a stray '\r' in a '\n' file stays a character of its line).
 */
export function lineBreakOf(text) {
  const value = String(text ?? '');
  let lf = 0;
  let crlf = 0;
  for (let at = value.indexOf('\n'); at !== -1; at = value.indexOf('\n', at + 1)) {
    lf += 1;
    if (at > 0 && value.charCodeAt(at - 1) === 13) crlf += 1;
  }
  let cr = 0;
  for (let at = value.indexOf('\r'); at !== -1; at = value.indexOf('\r', at + 1)) cr += 1;
  if (lf && crlf === lf && cr === crlf) return '\r\n';
  if (!lf && cr) return '\r';
  return '\n';
}

/**
 * The indentation a file already uses, like VS Code guesses it: a tab when more lines start
 * with one, else the step (2, 4 or 8 spaces) most lines indent by. A file without indented
 * lines gets its language's usual one.
 */
export function indentFor(text, language = 'plain') {
  let tabs = 0;
  let spaces = 0;
  let previous = 0;
  const steps = new Map();
  for (const line of String(text ?? '').split('\n', 2000)) {
    if (!line.trim()) continue;
    if (line.startsWith('\t')) { tabs += 1; previous = 0; continue; }
    const width = /^ */.exec(line)[0].length;
    if (width) spaces += 1;
    const step = Math.abs(width - previous);
    // Steps of 1 and 3 are alignment (" * " in block comments), not indentation.
    if (step === 2 || step === 4 || step === 8) steps.set(step, (steps.get(step) || 0) + 1);
    previous = width;
  }
  if (tabs > spaces) return '\t';
  let best = 0;
  for (const step of [2, 4, 8]) if ((steps.get(step) || 0) > (steps.get(best) || 0)) best = step;
  if (best) return ' '.repeat(best);
  if (language === 'go') return '\t';
  return FOUR_SPACES.has(language) ? '    ' : '  ';
}

/** 1-based line and column of an offset, plus the number of lines. */
export function cursorPosition(text, offset) {
  const value = String(text ?? '');
  const at = Math.max(0, Math.min(Number(offset) || 0, value.length));
  let line = 1;
  let lineStart = 0;
  for (let index = value.indexOf('\n'); index !== -1 && index < at; index = value.indexOf('\n', index + 1)) {
    line += 1;
    lineStart = index + 1;
  }
  return { line, column: at - lineStart + 1 };
}

/** The statusbar's "Ln 3, Col 7 (12 selected)", with the number of cursors when there are several. */
export function locationText({ line = 1, column = 1, selected = 0, cursors = 1 } = {}) {
  let text = `Ln ${line}, Col ${column}`;
  if (selected) text += ` (${selected} selected)`;
  if (cursors > 1) text += ` · ${cursors} cursors`;
  return text;
}

/**
 * The text a file had before a reply changed it, rebuilt from the text it has now (`after`,
 * exactly as the reply left it) and the reply's diff of the file (checkpoints.diff: hunks with
 * three lines of context and old/new line numbers, see lib/line-diff.cjs). File contents never
 * cross the bridge, so this is how the editor gets the earlier version. Every context and added
 * line is checked against `after`; null when they do not match, or when the diff cannot tell:
 * cut short (`truncated`), not recorded, or a file the reply emptied (the diff does not say
 * whether its earlier last line ended with a line break).
 */
export function originalFromHunks(after, diff) {
  if (!diff || diff.truncated || diff.noDiff || diff.untracked || !Array.isArray(diff.hunks)) return null;
  const text = String(after ?? '');
  // Lines as lib/line-diff.cjs splits them: a final line break ends the last line.
  const lines = text ? text.split('\n') : [];
  const newline = !text || lines[lines.length - 1] === '';
  if (text && newline) lines.pop();
  const before = [];
  let beforeNewline = newline;
  let next = 0;
  // Unchanged lines of `after` up to (not including) line index `end`.
  const copyTo = (end) => {
    if (!Number.isSafeInteger(end) || end < next || end > lines.length) return false;
    while (next < end) before.push(lines[next++]);
    return true;
  };
  for (const hunk of diff.hunks) {
    for (const line of Array.isArray(hunk?.lines) ? hunk.lines : []) {
      if (line?.noNewline) {
        // The marker stands in the version that lacks the final line break.
        if (line.type === '-') beforeNewline = false;
        else if (line.type === '+') beforeNewline = true;
        continue;
      }
      if (line?.type === '-') {
        if (!copyTo(next + (line.oldLine - 1 - before.length))) return null;
        before.push(String(line.text));
      } else if (line?.type === '+' || line?.type === ' ') {
        if (!copyTo(line.newLine - 1) || lines[next] !== line.text) return null;
        if (line.type === ' ') {
          if (before.length !== line.oldLine - 1) return null;
          before.push(lines[next]);
        }
        next += 1;
      } else {
        return null;
      }
    }
  }
  copyTo(lines.length);
  if (!text && before.length) return null;
  return before.length ? before.join('\n') + (beforeNewline ? '\n' : '') : '';
}

/**
 * The files of a reply's changes (normalizeChanges in src/domain.mjs) that can be reviewed in
 * the editor: still as the reply left them in its record (not undone or kept), recorded, and
 * open in a tab without unsaved edits. `paths` narrows them down.
 */
export function reviewTargets(changes, tabs, paths = null) {
  const open = new Map((Array.isArray(tabs) ? tabs : []).map((tab) => [tab.path, tab]));
  return (Array.isArray(changes?.files) ? changes.files : [])
    .filter((file) => file.status === 'changed' && !file.untracked && (!paths || paths.includes(file.path))
      && open.has(file.path) && !open.get(file.path).dirty)
    .map((file) => file.path);
}

const many = (count) => count.toLocaleString('en-US');
/** The line under a list that was cut ("1,000 of 5,213 shown. Search finds the others."), or ''. */
export function cutWords(shown, total) {
  return Number.isSafeInteger(total) && total > shown ? `${many(shown)} of ${many(total)} shown. Search finds the others.` : '';
}

/**
 * What the search over the files found (main's { entries, total, complete }) as rows for the tree:
 * each match under the folders it is in, which are not matches themselves unless they were found.
 */
export function foundRows(entries) {
  const root = { children: new Map() };
  for (const entry of Array.isArray(entries) ? entries : []) {
    let node = root;
    const parts = String(entry.path).split('/');
    parts.forEach((name, index) => {
      if (!node.children.has(name)) node.children.set(name, { name, path: parts.slice(0, index + 1).join('/'), type: 'directory', children: new Map() });
      node = node.children.get(name);
      if (index === parts.length - 1) node.type = entry.type === 'directory' ? 'directory' : 'file';
    });
  }
  const rows = [];
  const walk = (node, depth) => {
    const sorted = [...node.children.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
    for (const child of sorted) {
      rows.push({ entry: { path: child.path, name: child.name, type: child.type }, depth, kind: 'entry' });
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return rows;
}

/**
 * Rows for the tree: [{ entry, depth, kind: 'entry'|'empty'|'cut' }]. `total` and `totals` (by
 * folder) say how many entries there really are: a list that was cut ends with a line that says so.
 */
export function visibleTreeRows(files, { expanded = new Set(), tree = {}, total = 0, totals = {} } = {}) {
  const rows = [];
  const walk = (entries, depth, all) => {
    for (const entry of entries) {
      rows.push({ entry, depth, kind: 'entry' });
      if (entry.type !== 'directory' || !expanded.has(entry.path)) continue;
      const children = tree[entry.path];
      if (Array.isArray(children) && children.length) walk(children, depth + 1, totals?.[entry.path]);
      else rows.push({ entry: null, depth: depth + 1, kind: 'empty', parent: entry.path, loading: !Array.isArray(children) });
    }
    const words = cutWords(entries.length, all);
    if (words) rows.push({ entry: null, depth, kind: 'cut', words });
  };
  walk(Array.isArray(files) ? files : [], 0, total);
  return rows;
}

/**
 * The open folders after a refresh (src/app.js refreshWorkspace): each one stays open with its
 * listing read again (`listings`: path → entries, or null when it is gone or unreadable, which
 * closes it). A folder opened while the listings were read keeps the one it loaded then. Closed
 * folders lose their cached listing, so they load fresh when opened.
 * @returns {{ expanded: Set<string>, tree: Record<string, object[]> }}
 */
export function refreshedTree(expanded, listings, tree = {}) {
  const open = new Set();
  const next = {};
  for (const path of expanded instanceof Set ? expanded : []) {
    const fresh = listings instanceof Map && listings.has(path) ? listings.get(path) : undefined;
    if (Array.isArray(fresh)) next[path] = fresh;
    else if (fresh === undefined && Array.isArray(tree?.[path])) next[path] = tree[path];
    else continue;
    open.add(path);
  }
  return { expanded: open, tree: next };
}

// ---------------------------------------------------------------------------
// DOM layer
// ---------------------------------------------------------------------------

const $ = (selector) => document.querySelector(selector);
const state = {
  tabs: [],
  active: null,
  focusedPath: null,
  // The words of the search, and what main found for them ({ query, entries, total, complete }).
  query: '',
  found: null,
  git: new Map(),
  // The tab whose text the editor holds: the active one, once it is drawn.
  shown: null,
};
// By folder: what was open in it as another one came on screen ({ tabs, active, focusedPath, expanded, view, top }).
const kept = new Map();
// By chat: the words it searches its files for.
const searches = { chat: '', words: new Map(), token: 0, timer: 0 };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function setText(selector, text) {
  const node = $(selector);
  if (node) node.textContent = text;
}

// The editor's own line. "Ready." and the like are for a screen reader; what matters stands there
// for everyone (workspace.css .is-quiet).
const QUIET = new Set(['Ready.', 'Loaded.', 'Choose a file before editing or saving.']);
function setStatus(text) {
  setText('#editor-status', text);
  $('#editor-status')?.classList?.toggle('is-quiet', QUIET.has(text));
}

function readLayout() {
  try {
    const value = JSON.parse(window.localStorage.getItem(LAYOUT_KEY) || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function writeLayout(patch) {
  try {
    window.localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...readLayout(), ...patch }));
  } catch { /* storage unavailable: the layout just resets next time */ }
}

function activeTab() {
  return state.tabs.find((tab) => tab.path === state.active) || null;
}

/** Content of the active tab including unsaved edits, or null. */
export function activeTabContent() {
  const tab = activeTab();
  return tab && !tab.preview ? tabText(tab) : null;
}

/** Names the open folder in the search field over its files; its path is the field's hint. */
export function renderCrumb(root, label = '') {
  // A task worktree goes by its task's name ("app (fix-login)"), not its generated folder name.
  const name = label || root.split(/[\\/]/).filter(Boolean).pop() || root;
  setText('#workspace-path', root || 'No folder is open');
  const filter = $('#workspace-filter');
  if (filter) {
    filter.placeholder = root ? `Search in ${name}` : 'Search files';
    filter.title = root || '';
    filter.setAttribute?.('aria-label', filter.placeholder);
    filter.disabled = !root;
  }
}

// ---- Search over the files ---------------------------------------------------
// The tree loads one folder level at a time, and a very large one only in part, so main looks through
// every name (workspace.find with `names`). Until it answers, what it found before is narrowed down.

/** Asks main again for the words in the search field (the files changed, or another chat is on screen). */
export async function searchFiles(app) {
  window.clearTimeout(searches.timer);
  const token = (searches.token += 1);
  const query = state.query.trim();
  const place = placeOf(app);
  const bridge = window.scalemaxAPI?.workspace;
  if (!query || !place.folder || !bridge?.find) {
    state.found = null;
    return;
  }
  let result = null;
  try { result = await bridge.find(query, { ...place, names: true }); } catch { result = null; }
  if (token !== searches.token || app.workspace.root !== place.folder || state.query.trim() !== query) return;
  const data = result?.ok ? result.data : null;
  state.found = { query, entries: Array.isArray(data?.entries) ? data.entries : [], total: data?.total || 0, complete: data?.complete === true };
  renderTree(app);
}

function typeSearch(app, words) {
  state.query = words;
  window.clearTimeout(searches.timer);
  searches.token += 1;
  if (!words.trim()) state.found = null;
  else searches.timer = window.setTimeout(() => void searchFiles(app), SEARCH_WAIT_MS);
  renderTree(app);
}

function clearSearch(app) {
  const filter = $('#workspace-filter');
  if (filter) filter.value = '';
  typeSearch(app, '');
}

/** Another chat is on screen (src/app.js selectTask): the words it searches for, not the other one's. */
export function showChatSearch(app) {
  const chat = app.currentTaskId || '';
  if (searches.chat === chat) return;
  if (state.query.trim()) searches.words.set(searches.chat, state.query);
  else searches.words.delete(searches.chat);
  searches.chat = chat;
  state.query = searches.words.get(chat) || '';
  state.found = null;
  const filter = $('#workspace-filter');
  if (filter) filter.value = state.query;
  if (state.query) void searchFiles(app);
}

// The rows of the search: main's answer to these words, or meanwhile the part of the last one that
// still fits. Null while there is nothing to show yet.
function searchRows() {
  const query = state.query.trim();
  if (!state.found) return null;
  if (state.found.query === query) return foundRows(state.found.entries);
  const needle = query.toLowerCase();
  const rows = foundRows(state.found.entries.filter((entry) => entry.name.toLowerCase().includes(needle)));
  return rows.length ? rows : null;
}

function syncApp(app) {
  const tab = activeTab();
  app.workspace.openPath = tab ? tab.path : '';
  app.workspace.revision = tab ? tab.revision : '';
  app.workspace.dirty = Boolean(tab?.dirty);
  app.workspace.tabs = state.tabs.map((item) => ({ path: item.path, dirty: item.dirty }));
}

function gitClass(status) {
  if (!status) return '';
  if (status === '??') return 'is-untracked';
  const letter = status.trim().charAt(0);
  if (letter === 'M') return 'is-modified';
  if (letter === 'A') return 'is-added';
  if (letter === 'D') return 'is-deleted';
  return '';
}

// Git's letters in a word: "new" is a file it does not know yet, or one just added.
function gitWord(status) {
  if (status === '??') return 'new';
  return { A: 'new', D: 'deleted', U: 'conflict' }[status.trim().charAt(0)] || 'changed';
}

// Name with the filter match wrapped in <mark>, built from text nodes.
function nameNode(name) {
  const label = element('span', 'file-name');
  const needle = state.query.trim().toLowerCase();
  const index = needle ? name.toLowerCase().indexOf(needle) : -1;
  if (index === -1) {
    label.textContent = name;
    return label;
  }
  label.append(
    document.createTextNode(name.slice(0, index)),
    element('mark', '', name.slice(index, index + needle.length)),
    document.createTextNode(name.slice(index + needle.length)),
  );
  return label;
}

// The "…" button of a row (src/workspace-files.js).
let rowButton = null;
export function setRowButton(make) {
  rowButton = make;
}

export function renderTree(app) {
  const tree = $('#file-tree');
  if (!tree) return;
  renderEmptyState(app);
  const files = app.workspace.files || [];
  const say = (words) => tree.replaceChildren(...(words ? [element('p', 'tree-message', words)] : []));
  // Not the chat's folder, or none: nothing is listed. The editor's place says why (renderEmptyState).
  if (!app.workspace.root || folderState(app) !== 'open') {
    say(app.workspace.root ? folderWords(app).text : '');
    return;
  }
  const query = state.query.trim();
  if (!files.length && !query) {
    say('This folder is empty.');
    return;
  }
  const rows = query ? searchRows() : visibleTreeRows(files, {
    expanded: app.workspace.expanded || new Set(),
    tree: app.workspace.tree || {},
    total: app.workspace.total,
    totals: app.workspace.totals,
  });
  if (!rows) {
    say('Searching…');
    return;
  }
  const settled = query && state.found?.query === query;
  if (!rows.length) {
    // (Never "there is none" of a folder that was too big to look through.)
    say(settled && !state.found.complete ? 'Not found so far. This folder is too big to look through all of it.' : 'No file has that in its name.');
    return;
  }
  const paths = rows.filter((row) => row.kind === 'entry').map((row) => row.entry.path);
  if (!paths.includes(state.focusedPath)) state.focusedPath = paths.includes(state.active) ? state.active : paths[0];
  // Drawn again under the keyboard (Git's status came in): it stays on its row.
  const active = document.activeElement;
  const held = Boolean(active?.dataset?.filePath) && active !== tree && tree.contains?.(active);
  const top = tree.scrollTop;
  const unsaved = state.tabs.filter((tab) => tab.dirty).map((tab) => tab.path);
  tree.replaceChildren(...rows.map((row) => {
    if (row.kind !== 'entry') {
      const message = element('p', 'tree-message', row.kind === 'cut' ? row.words : row.loading ? 'Loading…' : 'Empty folder');
      message.style.setProperty('--depth', String(row.depth));
      return message;
    }
    const { entry, depth } = row;
    const directory = entry.type === 'directory';
    const item = element('div', 'tree-row');
    item.setAttribute('role', 'treeitem');
    item.setAttribute('aria-level', String(depth + 1));
    item.dataset.filePath = entry.path;
    item.dataset.fileKind = directory ? 'directory' : 'file';
    item.style.setProperty('--depth', String(depth));
    item.tabIndex = entry.path === state.focusedPath ? 0 : -1;
    // In a search every folder stands open over what was found in it.
    const expandedNow = directory && (query ? paths.some((path) => path.startsWith(`${entry.path}/`)) : Boolean(app.workspace.expanded?.has(entry.path)));
    if (directory) item.setAttribute('aria-expanded', String(Boolean(expandedNow)));
    const selected = !directory && entry.path === state.active;
    item.setAttribute('aria-selected', String(selected));
    if (selected) item.classList.add('active');
    const chevron = element('span', directory ? 'tree-chevron' : 'tree-chevron is-leaf');
    chevron.setAttribute('aria-hidden', 'true');
    item.append(chevron, nameNode(entry.name));
    // What is not saved comes before what Git knows; a closed folder says it for the files in it.
    const waits = directory ? !expandedNow && unsaved.some((path) => path.startsWith(`${entry.path}/`)) : unsaved.includes(entry.path);
    const status = waits ? '' : state.git.get(entry.path);
    if (waits) item.append(element('span', 'tree-git is-unsaved', 'not saved'));
    else if (status) item.append(element('span', `tree-git ${gitClass(status)}`, gitWord(status)));
    // (Its name alone needs no hint; where it is does.)
    if (query && entry.path !== entry.name) item.title = entry.path;
    const button = rowButton?.(entry, item);
    if (button) item.append(button);
    return item;
  }));
  if (settled && state.found.total > state.found.entries.length) {
    tree.append(element('p', 'tree-message', `${many(state.found.entries.length)} of ${many(state.found.total)} shown. Type more of the name.`));
  } else if (settled && !state.found.complete) {
    tree.append(element('p', 'tree-message', 'There may be more: this folder is too big to look through all of it.'));
  }
  if (tree.scrollTop !== top) tree.scrollTop = top;
  if (held) treeRows().find((row) => row.dataset.filePath === state.focusedPath)?.focus({ preventScroll: true });
}

// ---- Editor ----------------------------------------------------------------
// The editor shows one tab at a time (state.shown). With CodeMirror a hidden tab keeps its
// editor state and scroll snapshot in tab.view; with the textarea, its text in tab.content.
// tab.content is also the text a tab's first editor state is made from. tab.saved is the text
// on disk as last read or written, and tab.dirty says whether the tab's text differs from it.

let codemirror = null;
let codemirrorLoading = null;

/** Loads CodeMirror (src/editor.js) into #editor-view once; resolves to null when it cannot. */
function loadCodeMirror(app) {
  if (codemirrorLoading) return codemirrorLoading;
  const host = $('#editor-view');
  // A page without a real DOM (the unit tests' stand-in) keeps the textarea.
  if (typeof HTMLElement !== 'function' || !(host instanceof HTMLElement)) {
    codemirrorLoading = Promise.resolve(null);
    return codemirrorLoading;
  }
  codemirrorLoading = import('./editor.js')
    .then((module) => useEditor(app, module, (onUpdate) => module.createEditor(host, { onUpdate })))
    .catch((error) => {
      console.error('[ScaleMax] The code editor did not load; the plain text editor is used instead.', error);
      return null;
    });
  return codemirrorLoading;
}

/**
 * Makes CodeMirror the editor: `module` is src/editor.js, `create(onUpdate)` makes the view
 * (module.createEditor; the unit tests pass a stand-in view over real editor states).
 */
export function useEditor(app, module, create) {
  // A tab already shown in the textarea carries its text over.
  captureShown();
  const editor = create((update) => onEditorUpdate(app, update));
  codemirror = { module, editor };
  codemirrorLoading = Promise.resolve(codemirror);
  const input = $('#editor-input');
  if (input) input.hidden = true;
  loadActive(app);
  return codemirror;
}

function shownTab() {
  return state.tabs.includes(state.shown) ? state.shown : null;
}

// The CodeMirror state of a tab: the editor's while it is shown, else the one it keeps.
function editorState(tab) {
  if (!codemirror) return null;
  return tab === state.shown ? codemirror.editor.view.state : tab.view?.state || null;
}

/** A tab's text including unsaved edits ('' for a file the editor cannot show: tab.preview). */
function tabText(tab) {
  if (tab.preview) return '';
  if (codemirror) {
    const current = editorState(tab);
    return current ? codemirror.module.textOf(current) : tab.content;
  }
  const input = $('#editor-input');
  return tab === state.shown && input ? input.value : tab.content;
}

function markSaved(tab, text) {
  tab.saved = text;
  // CodeMirror's copy of it, made when the tab is next compared (isDirty).
  tab.savedDoc = null;
}

function isDirty(tab) {
  const current = editorState(tab);
  if (!current) return tabText(tab) !== tab.saved;
  if (!tab.savedDoc) tab.savedDoc = codemirror.module.savedDoc(current, tab.saved);
  return !codemirror.module.unchanged(current, tab.savedDoc);
}

// Applies a transaction to a tab's editor state, on screen or kept (its scroll snapshot follows).
function updateTab(tab, spec) {
  if (!codemirror) return;
  if (tab === state.shown) {
    codemirror.editor.dispatch(spec);
  } else if (tab.view) {
    const transaction = tab.view.state.update(spec);
    tab.view = { state: transaction.state, scroll: tab.view.scroll?.map(transaction.changes) || null };
  }
}

// The file changed on disk: the tab shows `text`. In CodeMirror that is one undoable change, so
// the selection and scroll position stay; a file whose line breaks changed kind starts afresh.
// A review ends with it: what is on disk now is no longer what one reply left, so marking it
// against that reply's earlier text would mix in whatever changed it since (another reply, an
// undo, a command). A reply that changed it reviews it anew (reviewReplyChanges).
function loadText(tab, text) {
  tab.content = text;
  markSaved(tab, text);
  forgetEditorUndos(tab);
  const current = editorState(tab);
  if (current) {
    const spec = codemirror.module.reloadSpec(current, text);
    if (spec) {
      if (tab.review) {
        tab.review = null;
        Object.assign(spec, codemirror.module.reviewSpec(current, null));
      }
      updateTab(tab, spec);
      return;
    }
    tab.review = null;
    tab.view = { state: codemirror.module.createTabState(text, { path: tab.path }), scroll: null };
    if (tab === state.shown) codemirror.editor.show(tab.view.state);
    return;
  }
  const input = $('#editor-input');
  if (tab === state.shown && input) input.value = text;
}

// The tab on screen keeps its editor state (or the textarea's text, selection and scroll).
function captureShown() {
  const tab = shownTab();
  if (!tab || tab.preview) return;
  if (codemirror) {
    tab.view = codemirror.editor.snapshot();
    return;
  }
  const input = $('#editor-input');
  if (!input) return;
  tab.content = input.value;
  tab.scrollTop = input.scrollTop;
  tab.scrollLeft = input.scrollLeft;
  tab.selectionStart = input.selectionStart;
  tab.selectionEnd = input.selectionEnd;
}

// Puts the active tab on screen.
function showActive() {
  // A preview (src/workspace-preview.js) has no text: the editor under it is empty.
  const tab = activeTab()?.preview ? null : activeTab();
  state.shown = tab;
  if (codemirror) {
    const { module, editor } = codemirror;
    if (tab && !tab.view) {
      tab.view = { state: module.createTabState(tab.content, { path: tab.path, review: tab.review?.original ?? null }), scroll: null };
    }
    editor.show(tab ? tab.view.state : null, tab ? tab.view.scroll : null);
    return;
  }
  const input = $('#editor-input');
  if (!input) return;
  input.value = tab ? tab.content : '';
  if (tab) {
    input.setSelectionRange(tab.selectionStart || 0, tab.selectionEnd || 0);
    input.scrollTop = tab.scrollTop || 0;
    input.scrollLeft = tab.scrollLeft || 0;
  }
}

function focusEditor() {
  const tab = activeTab();
  if (tab?.preview || tab?.previewing) $('#editor-preview')?.focus?.({ preventScroll: true });
  else if (codemirror) codemirror.editor.focus();
  else $('#editor-input')?.focus();
}

// Typing, a selection, an undone change of a review: the tab's state follows.
function onEditorUpdate(app, update) {
  const tab = shownTab();
  if (!tab) return;
  if (update.docChanged) {
    const wasDirty = tab.dirty;
    const dirty = isDirty(tab);
    if (dirty !== tab.dirty) {
      tab.dirty = dirty;
      renderTabs(app);
      renderTree(app);
    }
    setStatus(dirty ? 'Unsaved changes.' : 'Ready.');
    // An undone change of a reply is saved straight away (after this update).
    const reverts = update.transactions.filter((transaction) => transaction.isUserEvent('revert'));
    noteEditorUndos(tab, update.transactions, reverts, wasDirty);
    if (reverts.length) {
      queueMicrotask(() => { if (state.tabs.includes(tab)) void saveActiveTab(app); });
    }
  }
  if (update.docChanged || update.selectionSet) updateLocation();
  if (tab.review) renderReview(app);
}

// ---- Editor chrome -------------------------------------------------------

function updateLocation() {
  const node = $('#editor-location');
  if (!node) return;
  const tab = activeTab();
  node.hidden = Boolean(tab?.preview || tab?.previewing);
  if (!tab || tab !== state.shown) { node.textContent = locationText(); return; }
  if (codemirror) {
    node.textContent = locationText(codemirror.module.location(codemirror.editor.view.state));
    return;
  }
  const input = $('#editor-input');
  if (!input) return;
  const { line, column } = cursorPosition(input.value, input.selectionStart);
  node.textContent = locationText({ line, column, selected: Math.abs(input.selectionEnd - input.selectionStart) });
}

// What stands in the editor's place while no file is open: how to open one, or, where the chat has no
// folder to show, why and the way out.
function renderEmptyState(app) {
  const empty = $('#workspace-empty');
  if (!empty) return;
  const words = folderWords(app);
  empty.hidden = Boolean(activeTab());
  // One sentence says it; the title would say it again.
  const title = $('#workspace-empty-title');
  if (title) title.hidden = true;
  setText('#workspace-empty-text', words.text || (app.workspace.root ? 'Choose a file from the list.' : ''));
  const open = $('#workspace-open-empty');
  if (open) {
    open.hidden = !words.action;
    open.textContent = words.label;
    open.dataset.wayOut = words.action;
  }
}

function renderTabs(app) {
  const host = $('#editor-tabs');
  if (!host) return;
  host.replaceChildren(...state.tabs.map((tab) => {
    const active = tab.path === state.active;
    const button = element('div', `ws-tab${tab.dirty ? ' is-dirty' : ''}`);
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    button.dataset.tabPath = tab.path;
    button.title = tab.path === tab.name ? '' : tab.path;
    const label = element('span', 'ws-tab-name', tab.name);
    const close = element('button', 'ws-tab-close');
    close.dataset.tabClose = tab.path;
    close.setAttribute('aria-label', `Close ${tab.name}${tab.dirty ? ' (unsaved changes)' : ''}`);
    close.tabIndex = -1;
    close.append(element('span', 'ws-tab-x', '×'));
    button.append(label, close);
    button.setAttribute('aria-label', `${tab.name}${tab.dirty ? ', unsaved changes' : ''}`);
    return button;
  }));
  host.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  fadeTabs(host);
  const save = $('#editor-save');
  if (save) save.hidden = !activeTab()?.dirty || Boolean(activeTab()?.preview);
  syncApp(app);
}

// The open files go on past an end: they fade out there (shell.css).
function fadeTabs(host) {
  host.classList?.toggle('has-before', host.scrollLeft > 1);
  host.classList?.toggle('has-after', host.scrollLeft + host.clientWidth < host.scrollWidth - 1);
}

function renderEditorChrome(app) {
  const tab = activeTab();
  setText('#editor-title', tab ? tab.name : 'Editor');
  // The folder it is in, behind the name.
  setText('#editor-path', tab && tab.path.includes('/') ? tab.path.slice(0, tab.path.lastIndexOf('/')) : '');
  setText('#editor-language', tab?.preview ? fileKind(tab.path).label : tab ? languageLabel(languageFor(tab.path)) : 'Plain text');
  const save = $('#editor-save');
  if (save) {
    // There while there is something to save.
    save.disabled = !tab || Boolean(tab.preview);
    save.hidden = !tab?.dirty || Boolean(tab.preview);
  }
  const input = $('#editor-input');
  if (input) input.readOnly = !tab || Boolean(tab.preview);
  renderEmptyState(app);
  updateLocation();
  drawPreview(app);
}

// The active tab's preview, over the editor (src/workspace-preview.js).
function drawPreview(app) {
  const tab = activeTab();
  const place = $('#editor-location');
  if (place) place.hidden = Boolean(tab?.preview || tab?.previewing);
  renderPreview(app, tab, { text: () => (tab ? tabText(tab) : ''), redraw: () => { drawPreview(app); if (!tab?.previewing) focusEditor(); }, close: tab ? () => void closeTab(app, tab.path) : null });
}

// The cursor at a line of the open file ("src/app.js:12" in a reply).
function goTo({ line = 0, column = 0 } = {}) {
  const tab = activeTab();
  if (!(line > 0) || !tab || tab.preview || tab !== state.shown) return;
  if (codemirror) {
    const { doc } = codemirror.editor.view.state;
    const at = doc.line(Math.min(line, doc.lines));
    codemirror.editor.dispatch({ selection: { anchor: Math.min(at.to, at.from + Math.max(0, column - 1)) }, scrollIntoView: true });
    return;
  }
  const input = $('#editor-input');
  if (!input) return;
  const before = input.value.split('\n').slice(0, line - 1).join('\n').length;
  const offset = Math.min(input.value.length, before + (line > 1 ? 1 : 0) + Math.max(0, column - 1));
  input.setSelectionRange(offset, offset);
}

function loadActive(app) {
  showActive();
  renderTabs(app);
  renderEditorChrome(app);
  renderReview(app);
  renderTree(app);
  // The last file closed: the tree again.
  if (!state.tabs.length) showEditor(app, false);
}

function activate(app, path) {
  if (path === state.active) return;
  captureShown();
  state.active = path;
  const tab = activeTab();
  if (tab) tab.usedAt = Date.now();
  loadActive(app);
  if (tab) showEditor(app, true);
  setStatus(tab ? (tab.dirty ? 'Unsaved changes.' : 'Ready.') : 'Choose a file before editing or saving.');
}

/**
 * Opens a file in a tab (or focuses its tab), at `line` and `column` when given. One the editor
 * cannot show (a picture, a document, a file over 1 MB) opens as a preview.
 */
export async function openFileInTab(app, path, { line = 0, column = 0 } = {}) {
  const bridge = window.scalemaxAPI?.workspace;
  if (!bridge || !path) return false;
  const root = app.workspace.root;
  // The first file waits for the editor, so it opens straight in CodeMirror.
  await loadCodeMirror(app);
  if (app.workspace.root !== root) return false;
  const open = state.tabs.find((tab) => tab.path === path);
  if (open) {
    activate(app, path);
    showEditor(app, true);
    if (line > 0 && open.previewing) {
      open.previewing = false;
      drawPreview(app);
    }
    goTo({ line, column });
    focusEditor();
    // A clean tab shows the file as it is on disk now: a reply or a command may have changed it
    // since it was loaded. Unsaved edits are never replaced (reloadTabs).
    if (!open.dirty) void reloadTabs(app, [path]);
    return true;
  }
  if (state.tabs.length >= MAX_TABS) {
    // Make room by closing the least recently used clean tab.
    const candidates = state.tabs.filter((tab) => !tab.dirty && tab.path !== state.active)
      .sort((left, right) => (left.usedAt || 0) - (right.usedAt || 0));
    if (!candidates.length) { app.showToast(`Save or close a tab first (at most ${MAX_TABS} open files)`); return false; }
    state.tabs = state.tabs.filter((tab) => tab !== candidates[0]);
  }
  const only = Boolean(window.scalemaxAPI.files) && previewsOnly(path);
  const result = only ? null : await bridge.read(path, placeOf(app));
  const reason = only ? 'file' : window.scalemaxAPI.files ? previewReason(result?.error?.code) : '';
  // The folder may have changed while the file was loading.
  if (app.workspace.root !== root) return false;
  if (reason) {
    if (!state.tabs.some((tab) => tab.path === path)) state.tabs.push({ ...blankTab(path, root), preview: true, reason });
    activate(app, path);
    setStatus('Ready.');
    focusEditor();
    return true;
  }
  if (!result?.ok) {
    const gone = result?.error?.code === 'ENOENT';
    app.showToast(gone ? `${path.split('/').pop()} was moved or deleted.` : result?.error?.message || 'Could not open that file', { chat: app.currentTaskId });
    // The list still had it.
    if (gone) void app.refreshWorkspace?.();
    return false;
  }
  if (!state.tabs.some((tab) => tab.path === result.data.path)) {
    state.tabs.push({ ...blankTab(result.data.path, root), content: result.data.content, saved: result.data.content, revision: result.data.revision });
  }
  activate(app, result.data.path);
  setStatus('Loaded.');
  goTo({ line, column });
  // Keyboard focus goes to the file's text, as for a tab already open: the tree is drawn again
  // when a file opens, so focus would otherwise be nowhere and the next Tab would indent line 1.
  focusEditor();
  return true;
}

function blankTab(path, root) {
  return {
    // root: the folder it is in, wherever it is saved from.
    root, path, name: path.split('/').pop(), content: '', saved: '', revision: '', dirty: false, usedAt: Date.now(), view: null, review: null, undos: [], undoText: null,
    // preview: a file the editor cannot show; previewing: a text file seen as a page or a table.
    preview: false, previewing: false,
  };
}

/**
 * A file or folder was renamed (`to`) or deleted (`to` null) in the tree: its tabs follow it, or
 * close. Unsaved edits of a renamed file stay.
 */
export function moveTabs(app, from, to) {
  const inside = (path) => path === from || path.startsWith(`${from}/`);
  const moved = (path) => (inside(path) ? `${to}${path.slice(from.length)}` : path);
  if (state.focusedPath && inside(state.focusedPath)) state.focusedPath = to === null ? null : moved(state.focusedPath);
  if (!state.tabs.some((tab) => inside(tab.path))) return;
  captureShown();
  if (to === null) {
    const at = state.tabs.findIndex((tab) => tab.path === state.active);
    const left = state.tabs.filter((tab) => !inside(tab.path));
    if (state.active && inside(state.active)) state.active = (state.tabs.slice(at + 1).find((tab) => !inside(tab.path)) || left.at(-1))?.path || null;
    state.tabs = left;
  } else {
    for (const tab of state.tabs.filter((item) => inside(item.path))) {
      tab.path = moved(tab.path);
      tab.name = tab.path.split('/').pop();
      // It may be another kind of file now: its editor starts afresh, unless that would lose edits.
      if (!tab.dirty) Object.assign(tab, { content: tab.saved, view: null, savedDoc: null, review: null });
      if (tab.reason === 'file' && !previewsOnly(tab.path)) tab.reason = 'binary';
    }
    if (state.active && inside(state.active)) state.active = moved(state.active);
  }
  state.shown = null;
  loadActive(app);
}

/** The open tabs with unsaved edits in a file or folder. */
export function unsavedIn(path) {
  return state.tabs.filter((tab) => tab.dirty && (tab.path === path || tab.path.startsWith(`${path}/`))).map((tab) => tab.path);
}

/** Closes every folder of the tree. */
export function collapseTree(app) {
  app.workspace.expanded = new Set();
  renderTree(app);
}

/** Puts the keyboard on a row of the file tree. */
export function focusTreeRow(path) {
  state.focusedPath = path;
  focusRow(treeRows().find((row) => row.dataset.filePath === path));
}

/**
 * Loads open tabs of `paths` again from disk after something else changed them there (a reply,
 * an undo of a reply's changes, a ticked spec task). Tabs with unsaved edits are left alone; a
 * file that is gone closes. With `review` (a reply's changes, normalizeChanges), the files the
 * reply changed are then marked in the editor for review (reviewReplyChanges).
 */
export async function reloadTabs(app, paths, { review = null } = {}) {
  const bridge = window.scalemaxAPI?.workspace;
  const wanted = new Set(Array.isArray(paths) ? paths : []);
  if (!bridge?.read || !wanted.size) return;
  const root = app.workspace.root;
  let changed = false;
  let closed = false;
  for (const tab of [...state.tabs]) {
    if (!wanted.has(tab.path) || tab.dirty || !state.tabs.includes(tab)) continue;
    if (tab.preview) {
      // Drawn again as the file is now.
      if (tab.path === state.active) drawPreview(app);
      continue;
    }
    const result = await bridge.read(tab.path, placeOf(app));
    if (app.workspace.root !== root) return;
    // Typed into while the file was read: the user's edits win.
    if (tab.dirty || !state.tabs.includes(tab)) continue;
    if (result?.ok) {
      if (result.data.revision === tab.revision) continue;
      tab.revision = result.data.revision;
      loadText(tab, result.data.content);
      changed = true;
    } else if (result?.error?.code === 'ENOENT') {
      state.tabs = state.tabs.filter((item) => item !== tab);
      if (state.active === tab.path) state.active = state.tabs[state.tabs.length - 1]?.path || null;
      closed = true;
    }
  }
  if (closed) loadActive(app);
  else if (changed) {
    renderTabs(app);
    updateLocation();
    renderReview(app);
    drawPreview(app);
  }
  if (review) await reviewReplyChanges(app, review);
}

/**
 * Asks about files that are not saved, by name: Save, Don't save or Cancel. True once nothing of them
 * waits any more; false when the user cancelled, or a file could not be saved (it said why).
 */
async function settleTabs(app, tabs, { message = '', returnFocus = null } = {}) {
  const waiting = tabs.filter((tab) => tab.dirty);
  if (!waiting.length) return true;
  const [first] = waiting;
  const choice = await askChoice({
    title: waiting.length === 1 ? `Save ${first.name}?` : `Save ${waiting.length} files?`,
    context: waiting.length === 1 && first.path !== first.name ? first.path : '',
    message: message || 'Without saving, what you changed is lost.',
    details: waiting.length > 1 ? waiting.map((tab) => tab.path) : [],
    confirmLabel: 'Save',
    otherLabel: "Don't save",
    returnFocus,
  });
  if (choice === 'confirm') {
    for (const tab of waiting) if (tab.dirty && !(await saveTab(app, tab))) return false;
    return true;
  }
  if (choice !== 'other') return false;
  // As they are on disk.
  for (const tab of waiting) {
    loadText(tab, tab.saved);
    tab.dirty = false;
  }
  if (waiting.some((tab) => state.tabs.includes(tab))) {
    renderTabs(app);
    renderTree(app);
    if (activeTab()) setStatus('Ready.');
  }
  return true;
}

/** The same for every unsaved file of the folder on screen, before Git changes what is on disk. */
export function settleUnsaved(app, options = {}) {
  return settleTabs(app, state.tabs, options);
}

export async function closeTab(app, path) {
  const open = state.tabs.find((tab) => tab.path === path);
  if (!open) return;
  if (open.dirty && !(await settleTabs(app, [open]))) return;
  // Looked up again: tabs may have opened or closed while the question was showing.
  const index = state.tabs.indexOf(open);
  if (index === -1) return;
  state.tabs.splice(index, 1);
  if (state.active === path) {
    state.active = null;
    const next = state.tabs[index] || state.tabs[index - 1] || null;
    if (next) {
      state.active = next.path;
      next.usedAt = Date.now();
    }
    loadActive(app);
    setStatus(state.active ? 'Ready.' : 'Choose a file before editing or saving.');
  } else {
    renderTabs(app);
  }
}

/**
 * Saves the active tab with optimistic concurrency (the stored revision). Saves of one tab run
 * one after another: a second save started while the first is on its way (Cmd+S twice, or an
 * undone change of a review) carries the revision the first one returned instead of failing as
 * a conflict.
 */
export async function saveActiveTab(app) {
  const bridge = window.scalemaxAPI?.workspace;
  const tab = activeTab();
  if (!bridge || !tab) { app.showToast('Open a file first'); return false; }
  if (tab.preview) return false;
  return saveTab(app, tab);
}

function saveTab(app, tab) {
  const saving = (tab.saving || Promise.resolve()).then(() => writeTab(app, window.scalemaxAPI?.workspace, tab));
  tab.saving = saving.catch(() => false);
  return saving;
}

// A chat that works in the folder: the one on screen, or any other one.
function chatIn(app, root) {
  const current = app.currentTask?.();
  if (current && current.folder?.path === root) return current.id;
  return (app.tasks || []).find((task) => task.folder?.path === root)?.id || 'none';
}

const FOLDER_LOST = new Set(['FOLDER_MISSING', 'ENOENT', 'NOT_DIRECTORY']);

// Its folder, or its place in it, is gone: what was typed can still be kept elsewhere.
async function saveElsewhere(app, tab) {
  const content = tabText(tab);
  const saved = await saveTextFile(app, tab.name, content);
  if (!saved?.saved) return;
  markSaved(tab, content);
  tab.dirty = isDirty(tab);
  if (state.tabs.includes(tab)) renderTabs(app);
}

// A file is written into its own folder, also while a chat of another one is on screen.
async function writeTab(app, bridge, tab) {
  const root = tab.root || app.workspace.root;
  const content = tabText(tab);
  const from = tab.revision;
  // Changes of a reply undone in the review that this save writes (and nothing else).
  const undone = takeEditorUndos(tab, content);
  const result = await bridge.write({ path: tab.path, content, revision: from, folder: root, chat: chatIn(app, root) });
  if (!result?.ok) {
    const lost = FOLDER_LOST.has(result?.error?.code);
    const words = lost ? `${tab.name} is not there any more, so it was not saved.` : result?.error?.message || 'Could not save that file';
    app.showToast(words, lost ? { action: { label: 'Save a copy…', run: () => void saveElsewhere(app, tab) }, chat: app.currentTaskId } : {});
    if (activeTab() === tab) setStatus(words);
    return false;
  }
  tab.revision = result.data.revision;
  markSaved(tab, content);
  // Edits typed while the write was in flight keep the tab dirty, also when the user switched to
  // another tab meanwhile: what the tab holds now is compared with what was written.
  tab.dirty = isDirty(tab);
  if (state.tabs.includes(tab)) {
    renderTabs(app);
    renderTree(app);
    if (activeTab() === tab) setStatus('Saved.');
    if (typeof app.refreshGit === 'function') void app.refreshGit({ quiet: true });
  }
  app.showToast('File saved');
  // The reply's changes card, its review and the note to the model learn what was undone. Waited
  // for, so the next save of this tab is recorded after this one.
  if (undone && from !== tab.revision) await recordEditorUndo(app, tab, undone, from, tab.revision);
  return true;
}

// ---- Changes undone in the review, for the reply's record ------------------------------------
// Undo on one change saves the tab (onEditorUpdate). When the tab held nothing else unsaved, that
// save is exactly the reply's version with that part put back, so the reply's record (main's
// lib/checkpoints.cjs editorUndo) takes it in: the changes card shows what is left and "Partly
// undone in the editor", the review dialog's diff and Undo work on what is left, and the model is
// told. A save that also carries typed edits is not recorded: the card then says the file
// changed since, and undo there never overwrites those edits.

function forgetEditorUndos(tab) {
  tab.undos = [];
  tab.undoText = null;
}

// The line (1-based, in the text after it) where each change of `transaction` starts.
function changedLines(transaction) {
  const lines = [];
  transaction.changes.iterChangedRanges((_fromA, _toA, fromB) => lines.push(transaction.state.doc.lineAt(fromB).number));
  return lines;
}

function noteEditorUndos(tab, transactions, reverts, wasDirty) {
  if (!tab.undos) forgetEditorUndos(tab);
  // Anything else typed, pasted or undone: the text is no longer only the reply's with parts put back.
  if (!reverts.length || reverts.length !== transactions.length || !tab.review || !codemirror) {
    forgetEditorUndos(tab);
    return;
  }
  const { textOf } = codemirror.module;
  // Clean before, or holding only undone changes not yet saved.
  const clean = !wasDirty || (tab.undoText != null && textOf(reverts[0].startState) === tab.undoText);
  if (!clean) {
    forgetEditorUndos(tab);
    return;
  }
  for (const transaction of reverts) {
    tab.undoText = textOf(transaction.state);
    tab.undos.push({ id: tab.review.id, text: tab.undoText, lines: changedLines(transaction) });
  }
}

// The undone changes a save of `content` writes, taken off the tab's list; null when none (or
// when the text holds more than undone changes).
function takeEditorUndos(tab, content) {
  const list = tab.undos || [];
  let last = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].text === content) { last = index; break; }
  }
  if (last === -1) return null;
  const taken = list.splice(0, last + 1);
  // One reply's changes at a time (a new review of another reply forgets the list).
  return { id: taken[0].id, changes: taken.length, lines: taken.flatMap((item) => item.lines).slice(0, 20) };
}

async function recordEditorUndo(app, tab, undone, from, revision) {
  try {
    const { recordEditorUndo: record } = await import('./changes-ui.js');
    await record(app, { id: undone.id, path: tab.path, from, revision, changes: undone.changes, lines: undone.lines });
  } catch (error) {
    console.error('[ScaleMax] The undone change could not be recorded.', error);
  }
}

/** Closes every tab of the folder on screen. */
export function resetTabs(app) {
  state.tabs = [];
  state.active = null;
  state.focusedPath = null;
  state.git = new Map();
  setStatus('Choose a file before editing or saving.');
  loadActive(app);
}

/**
 * Another folder comes on screen (`root`, '' for none; src/app.js applyWorkspace): what is open in the
 * one before stays with it, and what was open in this one is there again.
 */
export function showFolderTabs(app, root) {
  captureShown();
  const { workspace } = app;
  const files = $('#side-files');
  const tree = $('#file-tree');
  if (workspace.root) {
    kept.delete(workspace.root);
    kept.set(workspace.root, {
      tabs: state.tabs, active: state.active, focusedPath: state.focusedPath, expanded: workspace.expanded || new Set(),
      view: files?.dataset.files || 'tree', top: tree?.scrollTop || 0,
    });
    for (const [folder, item] of kept) {
      if (kept.size <= MAX_KEPT) break;
      if (!item.tabs.some((tab) => tab.dirty)) kept.delete(folder);
    }
  }
  const own = kept.get(root) || null;
  kept.delete(root);
  Object.assign(state, { tabs: own?.tabs || [], active: own?.active || null, focusedPath: own?.focusedPath || null, git: new Map(), found: null, shown: null });
  Object.assign(workspace, { root, files: [], total: 0, tree: {}, totals: {}, expanded: own?.expanded || new Set() });
  loadActive(app);
  showEditor(app, own?.view === 'editor' && Boolean(activeTab()));
  setStatus(activeTab()?.dirty ? 'Unsaved changes.' : activeTab() ? 'Ready.' : 'Choose a file before editing or saving.');
  // Its files may have changed meanwhile; unsaved words stay (reloadTabs).
  if (state.tabs.length) void reloadTabs(app, state.tabs.map((tab) => tab.path));
  if (state.query.trim()) void searchFiles(app);
  if (own?.top) window.requestAnimationFrame?.(() => { if (tree && workspace.root === root) tree.scrollTop = own.top; });
}

const everyTab = () => [...state.tabs, ...[...kept.values()].flatMap((item) => item.tabs)];

/** The files with unsaved words, of every folder: [{ root, path }]. */
export function unsavedFiles() {
  return everyTab().filter((tab) => tab.dirty).map((tab) => ({ root: tab.root || '', path: tab.path }));
}

/** Saves them all (leaving the app); false as soon as one could not be saved. */
export async function saveUnsaved(app) {
  for (const tab of everyTab()) if (tab.dirty && !(await saveTab(app, tab))) return false;
  return true;
}

/** What Git says about the open folder: the marks in the tree and the side panel's Changes. */
export function setGitDecorations(app, files, branch, isRepo, error = '') {
  state.git = new Map();
  for (const file of Array.isArray(files) ? files : []) {
    const path = typeof file === 'string' ? file : file?.path;
    const status = typeof file === 'string' ? 'M' : (file?.status || '');
    if (path) state.git.set(path, status);
  }
  renderTree(app);
  showGitFiles(app, { files: [...state.git].map(([path, status]) => ({ path, status })), isRepo, branch, error });
}

// ---- Review of a reply's changes ----------------------------------------------
// Like Cursor's and Claude Code's inline review: a file a reply changed shows, in its tab, each
// change against the file as it was just before that reply (CodeMirror's unified merge view),
// with Keep and Undo on each change and a bar above the editor for all of them. A review shows
// one reply's changes, the same as that reply's review dialog: when another reply changes the
// file, its review starts afresh against the text from before it. Undo on one change puts that
// part back and saves through the normal, revision-checked save, and the reply's record learns
// which part was undone (recordEditorUndo). Keep all and Undo all, and a review that ends with
// every change kept, go through the same keep and undo as the reply's changes card
// (src/changes-ui.js), so the card, the review dialog and the note to the model agree.

/**
 * Marks in the editor what a reply (`changes`: normalizeChanges) changed in files open in clean
 * tabs, each still exactly as the reply left it. The earlier text is rebuilt from the reply's
 * diff (originalFromHunks), so the marks are exactly that reply's changes; a review of another
 * reply in the same tab is replaced.
 */
export async function reviewReplyChanges(app, changes, paths = null) {
  const api = window.scalemaxAPI?.checkpoints;
  if (!api?.diff || !changes?.id) return;
  await codemirrorLoading;
  if (!codemirror) return;
  const root = app.workspace.root;
  for (const path of reviewTargets(changes, state.tabs, paths)) {
    let result;
    try {
      result = await api.diff({ id: changes.id, path });
    } catch {
      continue;
    }
    if (app.workspace.root !== root) return;
    const tab = state.tabs.find((item) => item.path === path);
    if (!tab || tab.preview || tab.dirty || !result?.ok || result.data.current !== 'same') continue;
    // Already showing this reply's changes (Open in editor from its review dialog).
    if (tab.review?.id === changes.id) continue;
    const text = tabText(tab);
    const original = originalFromHunks(text, result.data);
    if (original === null || original === text) {
      // The file is as this reply left it: another reply's marks would not be its changes.
      if (tab.review) endReview(app, tab);
      continue;
    }
    forgetEditorUndos(tab);
    tab.review = { id: changes.id, original };
    // A tab never shown yet gets it with its first editor state (showActive).
    const current = editorState(tab);
    if (current) updateTab(tab, codemirror.module.reviewSpec(current, original));
    if (tab === state.shown) renderReview(app);
  }
}

/**
 * Ends the editor's review of files of a reply (request id `id`) that are no longer open for
 * keep or undo in its record (`changes`, normalizeChanges: kept or undone from its card or
 * review dialog, or the reply's changes are gone).
 */
export function settleReviews(app, id, changes) {
  const open = new Set((changes?.files || []).filter((file) => file.status === 'changed').map((file) => file.path));
  for (const tab of state.tabs) {
    if (tab.review?.id === id && !open.has(tab.path)) endReview(app, tab);
  }
}

function endReview(app, tab) {
  if (!tab.review) return;
  tab.review = null;
  const current = editorState(tab);
  if (current) updateTab(tab, codemirror.module.reviewSpec(current, null));
  const bar = $('#editor-review');
  const hadFocus = Boolean(bar?.contains?.(document.activeElement));
  renderReview(app);
  if (hadFocus) focusEditor();
}

// The bar above the editor while the shown tab is under review.
function renderReview(app) {
  const bar = $('#editor-review');
  if (!bar) return;
  const tab = activeTab();
  const changes = tab?.review && tab === state.shown && codemirror
    ? codemirror.module.reviewChanges(codemirror.editor.view.state) : null;
  if (!changes?.length) {
    bar.hidden = true;
    // Every change kept or undone (or typed away): the review is over.
    if (changes) queueMicrotask(() => finishReview(app, tab));
    return;
  }
  bar.hidden = false;
  setText('#editor-review-label', `${changes.length} ${changes.length === 1 ? 'change' : 'changes'} from the reply`);
}

// No change left to decide. When that came from the review alone (no edits of the user's own),
// the reply's record says so too: kept, or undone when every change was undone (recordEditorUndo
// has already said that). It waits for the save of a change just undone.
function finishReview(app, tab) {
  const current = editorState(tab);
  if (!tab.review || !current || codemirror.module.reviewChanges(current)?.length) return;
  const { id } = tab.review;
  const reviewOnly = !tab.dirty || (tab.undoText != null && tabText(tab) === tab.undoText);
  endReview(app, tab);
  if (!reviewOnly) return;
  void (async () => {
    await tab.saving;
    if (!state.tabs.includes(tab)) return;
    const { keepEditorReview } = await import('./changes-ui.js');
    await keepEditorReview(app, id, tab.path, { quiet: true });
  })();
}

/**
 * Runs an action of the review bar (#editor-review: previous, next, keep, undo, keep-all,
 * undo-all, open) on the shown tab.
 */
export async function reviewAction(app, action) {
  const tab = activeTab();
  if (!tab?.review || !codemirror || tab !== state.shown) return;
  const { module, editor } = codemirror;
  const current = editor.view.state;
  if (action === 'next' || action === 'previous') {
    editor.nextChange(action === 'next' ? 1 : -1);
  } else if (action === 'keep' || action === 'undo') {
    const spec = action === 'keep' ? module.keepChangeSpec(current) : module.undoChangeSpec(current);
    if (!spec) {
      setStatus('Put the cursor in a change first (Next change).');
      return;
    }
    editor.dispatch(spec);
    // Back in the text, on the next change: F7, Keep and Undo go on from there.
    focusEditor();
    if (module.reviewChanges(editor.view.state)?.length) editor.nextChange(1);
  } else if (action === 'keep-all' || action === 'undo-all') {
    // The same keep and undo as the reply's changes card, for this file.
    const { id } = tab.review;
    await tab.saving;
    const { keepEditorReview, undoEditorReview } = await import('./changes-ui.js');
    const done = action === 'keep-all'
      ? await keepEditorReview(app, id, tab.path)
      : await undoEditorReview(app, id, tab.path, { unsaved: tab.dirty });
    if (done && action === 'keep-all' && tab.review?.id === id) endReview(app, tab);
    if (state.tabs.includes(tab) && tab === state.shown) focusEditor();
  } else if (action === 'open') {
    void openFullReview(app, tab);
  }
}

// The reply's review dialog (src/changes-ui.js) for this file.
async function openFullReview(app, tab) {
  const id = tab.review?.id;
  const task = (app.tasks || []).find((item) => item.messages?.some((message) => message.changes?.id === id));
  if (!task) { app.showToast('That reply is no longer in a chat.'); return; }
  const { openReview } = await import('./changes-ui.js');
  await openReview(app, task.id, id, tab.path, $('#editor-review-more'));
}

// ---- The tree or the editor ----------------------------------------------------
// A narrow side panel shows one of the two: the tree, or the file opened from it (workspace.css
// shows both where there is room). Without a folder the editor's place says how to open one.

function showEditor(app, on) {
  const files = $('#side-files');
  if (files) files.dataset.files = on || !app.workspace.root ? 'editor' : 'tree';
  const back = $('#files-back');
  if (back) back.hidden = !app.workspace.root;
}

// ---- Splitters ---------------------------------------------------------------

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function bindSplitters() {
  const root = $('.ws');
  const explorerSplitter = $('#ws-splitter-explorer');
  if (!root) return;
  const explorer = () => $('.ws-explorer');
  const explorerMax = () => Math.min(EXPLORER_MAX, ($('.ws-body')?.clientWidth || 1200) - 240);

  const setExplorer = (width, persist = false) => {
    const next = Math.round(clamp(width, EXPLORER_MIN, explorerMax()));
    root.style.setProperty('--ws-explorer-width', `${next}px`);
    explorerSplitter?.setAttribute('aria-valuenow', String(next));
    if (persist) writeLayout({ explorer: next });
  };
  const layout = readLayout();
  explorerSplitter?.setAttribute('aria-valuemin', String(EXPLORER_MIN));
  explorerSplitter?.setAttribute('aria-valuemax', String(EXPLORER_MAX));
  if (Number.isFinite(layout.explorer)) root.style.setProperty('--ws-explorer-width', `${Math.round(clamp(layout.explorer, EXPLORER_MIN, EXPLORER_MAX))}px`);
  explorerSplitter?.setAttribute('aria-valuenow', String(Math.round(explorer()?.getBoundingClientRect().width || 0)
    || parseInt(getComputedStyle(root).getPropertyValue('--ws-explorer-width'), 10) || 260));

  const drag = (splitter, onMove, onDone) => {
    splitter?.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      splitter.setPointerCapture(event.pointerId);
      splitter.classList.add('is-dragging');
      root.classList.add('is-resizing');
      const start = { x: event.clientX, y: event.clientY };
      const move = (moveEvent) => onMove(moveEvent, start);
      const up = (upEvent) => {
        splitter.releasePointerCapture?.(upEvent.pointerId);
        splitter.classList.remove('is-dragging');
        root.classList.remove('is-resizing');
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('pointerup', up);
        splitter.removeEventListener('pointercancel', up);
        onDone();
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up);
      splitter.addEventListener('pointercancel', up);
    });
  };

  let explorerStart = 0;
  explorerSplitter?.addEventListener('pointerdown', () => { explorerStart = explorer()?.getBoundingClientRect().width || 260; });
  drag(explorerSplitter, (event, start) => setExplorer(explorerStart + (event.clientX - start.x)),
    () => setExplorer(explorer()?.getBoundingClientRect().width || 260, true));

  explorerSplitter?.addEventListener('keydown', (event) => {
    const width = explorer()?.getBoundingClientRect().width || 260;
    if (event.key === 'ArrowLeft') setExplorer(width - KEY_STEP, true);
    else if (event.key === 'ArrowRight') setExplorer(width + KEY_STEP, true);
    else if (event.key === 'Home') setExplorer(EXPLORER_MIN, true);
    else if (event.key === 'End') setExplorer(EXPLORER_MAX, true);
    else return;
    event.preventDefault();
  });
}

// ---- Tree interaction ------------------------------------------------------

function treeRows() {
  return [...document.querySelectorAll('#file-tree .tree-row[data-file-path]')];
}

function focusRow(row) {
  if (!row) return;
  for (const item of treeRows()) item.tabIndex = item === row ? 0 : -1;
  state.focusedPath = row.dataset.filePath;
  row.focus();
}

async function activateRow(app, row) {
  if (!row) return;
  state.focusedPath = row.dataset.filePath;
  if (row.dataset.fileKind === 'directory') {
    if (state.query.trim()) {
      // A folder that was found opens in the whole list.
      const path = row.dataset.filePath;
      const parts = path.split('/');
      clearSearch(app);
      for (let depth = 1; depth <= parts.length; depth += 1) {
        const folder = parts.slice(0, depth).join('/');
        if (!app.workspace.expanded?.has(folder)) await app.toggleFolder(folder);
      }
      state.focusedPath = path;
    } else await app.toggleFolder(row.dataset.filePath);
    focusRow(treeRows().find((item) => item.dataset.filePath === state.focusedPath));
  } else {
    await openFileInTab(app, row.dataset.filePath);
  }
}

function bindTree(app) {
  const tree = $('#file-tree');
  if (!tree) return;
  tree.addEventListener('click', (event) => {
    const row = event.target.closest('.tree-row[data-file-path]');
    if (row) void activateRow(app, row);
  });
  tree.addEventListener('keydown', async (event) => {
    const row = event.target.closest('.tree-row[data-file-path]');
    if (!row) return;
    const rows = treeRows();
    const index = rows.indexOf(row);
    const directory = row.dataset.fileKind === 'directory';
    const expanded = row.getAttribute('aria-expanded') === 'true';
    const level = Number(row.getAttribute('aria-level'));
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); focusRow(rows[index + 1]); break;
      case 'ArrowUp': event.preventDefault(); focusRow(rows[index - 1]); break;
      case 'Home': event.preventDefault(); focusRow(rows[0]); break;
      case 'End': event.preventDefault(); focusRow(rows[rows.length - 1]); break;
      case 'ArrowRight':
        event.preventDefault();
        if (directory && !expanded) await activateRow(app, row);
        else if (directory) focusRow(rows[index + 1]);
        break;
      case 'ArrowLeft': {
        event.preventDefault();
        if (directory && expanded) { await activateRow(app, row); break; }
        const parent = rows.slice(0, index).reverse().find((item) => Number(item.getAttribute('aria-level')) === level - 1);
        focusRow(parent);
        break;
      }
      case 'Enter':
      case ' ':
        event.preventDefault();
        await activateRow(app, row);
        break;
      default:
    }
  });
  const filter = $('#workspace-filter');
  filter?.addEventListener('input', () => {
    typeSearch(app, filter.value);
  });
  filter?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && filter.value) {
      event.preventDefault();
      clearSearch(app);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusRow(treeRows()[0]);
    }
  });
  $('#files-back')?.addEventListener('click', () => {
    showEditor(app, false);
    focusRow(treeRows().find((row) => row.dataset.filePath === state.active) || treeRows()[0]);
  });
}

// ---- Editor interaction ----------------------------------------------------

// The review bar's controls (#editor-review), built once; renderReview() shows the bar. Each change
// has its own Keep and Undo in the text; for the keyboard "⋯" has them for the one at the cursor.
const REVIEW_ACTIONS = [
  ['previous', 'M4 10l4-4 4 4', 'Previous change (Shift+F7)'],
  ['next', 'M4 6l4 4 4-4', 'Next change (F7)'],
  ['undo-all', '', 'Undo all changes in this file and save', 'Undo all'],
  ['keep-all', '', 'Keep all changes and close the review', 'Keep all'],
];
const REVIEW_MORE = [
  ['keep', 'Keep the change at the cursor'],
  ['undo', 'Undo the change at the cursor'],
  null,
  ['open', 'Compare in a window…'],
];
const SVG_NS = 'http://www.w3.org/2000/svg';

function arrow(d) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function bindReviewBar(app) {
  const bar = $('#editor-review');
  if (!bar) return;
  const label = element('span', 'ws-review-label');
  label.id = 'editor-review-label';
  const actions = element('div', 'ws-review-actions');
  for (const [action, d, title, text] of REVIEW_ACTIONS) {
    const button = element('button', d ? 'icon-button' : 'button', text);
    if (d) button.append(arrow(d));
    button.dataset.reviewAction = action;
    button.title = title;
    button.setAttribute('aria-label', title);
    actions.append(button);
  }
  const more = iconButton('more', 'More', 'icon-button', (_event, button) => openMenu({
    anchor: button, label: 'This review', items: REVIEW_MORE.map((item) => item && { label: item[1], run: () => void reviewAction(app, item[0]) }),
  }), { iconOnly: true });
  more.id = 'editor-review-more';
  more.setAttribute('aria-haspopup', 'menu');
  actions.append(more);
  bar.replaceChildren(label, actions);
  bar.addEventListener('click', (event) => {
    const button = event.target.closest('[data-review-action]');
    if (button) void reviewAction(app, button.dataset.reviewAction);
  });
}

function bindEditor(app) {
  // The plain textarea, the editor until CodeMirror has loaded (or when it cannot).
  const input = $('#editor-input');
  input?.addEventListener('input', () => {
    const tab = shownTab();
    if (!tab || codemirror) return;
    const dirty = isDirty(tab);
    if (dirty !== tab.dirty) {
      tab.dirty = dirty;
      renderTabs(app);
      renderTree(app);
    }
    setStatus(dirty ? 'Unsaved changes.' : 'Ready.');
    updateLocation();
  });
  for (const type of ['click', 'keyup', 'select', 'focus']) input?.addEventListener(type, updateLocation);
  document.addEventListener('selectionchange', () => {
    if (input && document.activeElement === input) updateLocation();
  });
  bindReviewBar(app);
  // While the editor has focus the statusbar says how to leave it (Tab indents there; Escape then
  // Tab moves on, CodeMirror's tab focus mode).
  const view = $('#editor-view');
  const hint = $('#editor-keys-hint');
  if (view && hint) {
    view.addEventListener('focusin', () => hint.classList.add('is-shown'));
    view.addEventListener('focusout', (event) => {
      if (!view.contains(event.relatedTarget)) hint.classList.remove('is-shown');
    });
  }

  const tabs = $('#editor-tabs');
  tabs?.addEventListener('click', (event) => {
    const close = event.target.closest('[data-tab-close]');
    if (close) {
      event.stopPropagation();
      void closeTab(app, close.dataset.tabClose);
      return;
    }
    const tab = event.target.closest('.ws-tab[data-tab-path]');
    if (tab) activate(app, tab.dataset.tabPath);
  });
  tabs?.addEventListener('scroll', () => fadeTabs(tabs), { passive: true });
  // Middle-click closes a tab, like most editors.
  tabs?.addEventListener('auxclick', (event) => {
    const tab = event.target.closest('.ws-tab[data-tab-path]');
    if (tab && event.button === 1) void closeTab(app, tab.dataset.tabPath);
  });
  tabs?.addEventListener('keydown', (event) => {
    const items = [...tabs.querySelectorAll('.ws-tab[data-tab-path]')];
    const index = items.findIndex((item) => item.dataset.tabPath === state.active);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % items.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + items.length) % items.length;
    else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      if (state.active) void closeTab(app, state.active);
      return;
    }
    if (next === -1 || !items.length) return;
    event.preventDefault();
    activate(app, items[next].dataset.tabPath);
    tabs.querySelector('.ws-tab[aria-selected="true"]')?.focus();
  });

  // Cmd/Ctrl+S saves while the side panel shows the files.
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 's') return;
    const files = $('#side-files');
    if (!files || files.hidden || $('#side-panel')?.hidden || !$('#view-chat')?.classList.contains('active')) return;
    event.preventDefault();
    void saveActiveTab(app);
  });
}

export function bindWorkspaceUi(app) {
  if (!$('#side-files')) return;
  bindSplitters();
  bindTree(app);
  bindEditor(app);
  $('#workspace-open-empty')?.addEventListener('click', (event) => void takeWayOut(app, event.currentTarget.dataset.wayOut));
  loadActive(app);
  // CodeMirror loads in the background; the first file opened waits for it (openFileInTab).
  void loadCodeMirror(app);
}
