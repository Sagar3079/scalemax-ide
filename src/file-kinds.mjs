/**
 * What files are, for the cards under a reply, the Workspace tab's previews and links to files in
 * a reply: their kind and plain name, a size in words, "src/app.js:12" taken apart, a small CSV
 * reader, and which of the files a reply touched a person would want to open or download. Pure
 * functions (no DOM, no bridge), tested in test/file-kinds.test.mjs.
 */

// kind → [what a person calls it, extensions with their own name]
const KINDS = {
  document: ['Document', { docx: 'Word document', docm: 'Word document', dotx: 'Word template', dotm: 'Word template', doc: 'Word document', odt: 'Document', rtf: 'Document', pages: 'Pages document' }],
  pdf: ['PDF', { pdf: 'PDF' }],
  sheet: ['Spreadsheet', { xlsx: 'Spreadsheet', xls: 'Spreadsheet', xlsm: 'Spreadsheet', xltx: 'Spreadsheet template', xltm: 'Spreadsheet template', ods: 'Spreadsheet', numbers: 'Numbers sheet', csv: 'Table (CSV)', tsv: 'Table (TSV)' }],
  slides: ['Slides', { pptx: 'Slides', pptm: 'Slides', potx: 'Slides template', ppsx: 'Slides', ppsm: 'Slides', ppt: 'Slides', odp: 'Slides' }],
  image: ['Picture', { png: 'Picture', jpg: 'Picture', jpeg: 'Picture', jfif: 'Picture', gif: 'Animated picture', webp: 'Picture', avif: 'Picture', bmp: 'Picture', ico: 'Icon', svg: 'Drawing (SVG)', heic: 'Photo', heif: 'Photo', tif: 'Picture', tiff: 'Picture', icns: 'Icon', psd: 'Photoshop file', ai: 'Illustrator file', eps: 'Drawing' }],
  audio: ['Sound', { mp3: 'Sound', wav: 'Sound', m4a: 'Sound', aac: 'Sound', flac: 'Sound', ogg: 'Sound', oga: 'Sound', opus: 'Sound', weba: 'Sound', aiff: 'Sound', mid: 'Music' }],
  video: ['Video', { mp4: 'Video', m4v: 'Video', mov: 'Video', webm: 'Video', mkv: 'Video', avi: 'Video', ogv: 'Video', wmv: 'Video' }],
  archive: ['Archive', { zip: 'ZIP file', tar: 'Archive', gz: 'Archive', tgz: 'Archive', bz2: 'Archive', xz: 'Archive', '7z': 'Archive', rar: 'Archive' }],
  page: ['Web page', { html: 'Web page', htm: 'Web page', xhtml: 'Web page' }],
  book: ['Book', { epub: 'Book', mobi: 'Book', azw3: 'Book' }],
  calendar: ['Calendar file', { ics: 'Calendar file', vcf: 'Contact card' }],
  text: ['Text', { txt: 'Text', md: 'Notes', markdown: 'Notes', mdx: 'Notes', log: 'Log', text: 'Text' }],
  // Files nothing in the editor can show.
  program: ['Program', { exe: 'Program', msi: 'Installer', app: 'App', dmg: 'Disk image', pkg: 'Installer', deb: 'Installer', rpm: 'Installer', appimage: 'Program', jar: 'Program', apk: 'Android app', iso: 'Disk image', img: 'Disk image', bat: 'Script', cmd: 'Script', lnk: 'Shortcut' }],
  data: ['File', { db: 'Database', sqlite: 'Database', sqlite3: 'Database', bin: 'File', wasm: 'File', so: 'File', dll: 'File', dylib: 'File', o: 'File', a: 'File', class: 'File', pyc: 'File', parquet: 'Data file', npy: 'Data file', pkl: 'Data file', onnx: 'File', safetensors: 'File', ttf: 'Font', otf: 'Font', woff: 'Font', woff2: 'Font', glb: '3D model', stl: '3D model', blend: '3D model', fig: 'Design file', sketch: 'Design file' }],
};
const BY_EXTENSION = new Map(Object.entries(KINDS).flatMap(([kind, [, names]]) => Object.entries(names).map(([ext, label]) => [ext, { kind, label }])));
// Pictures, sounds and videos the window shows itself (lib/file-actions.cjs previewType).
const SHOWN = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'weba', 'mp4', 'm4v', 'webm', 'ogv', 'mov']);

// Documents and pages the window shows in a frame (src/page-viewer.js); the same as lib/page-frames.cjs.
const VIEWED = new Map([['pdf', 'pdf'], ['word', 'docx docm dotx dotm'], ['sheet', 'xlsx xlsm xltx xltm'], ['slides', 'pptx pptm potx ppsx ppsm'], ['page', 'html htm xhtml']]
  .flatMap(([kind, list]) => list.split(' ').map((ext) => [ext, kind])));

export function baseName(path) {
  return String(path || '').replace(/[/\\]+$/, '').split(/[/\\]/).pop() || '';
}
export function folderOf(path) {
  const parts = String(path || '').split('/');
  parts.pop();
  return parts.join('/');
}
export function extensionOf(path) {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * A file's kind: { kind, label, ext }. Anything the table does not know is 'code': text the
 * editor opens (and, when it turns out not to be text, shows as a card).
 */
export function fileKind(path) {
  const ext = extensionOf(path);
  const known = BY_EXTENSION.get(ext);
  return known ? { ...known, ext } : { kind: 'code', label: ext ? `${ext.toUpperCase()} file` : 'File', ext };
}

/** True when the window can show the picture, sound or video itself. */
export function showsInWindow(path) {
  return SHOWN.has(extensionOf(path));
}

/** What the window shows a document or a page as: 'pdf', 'word', 'sheet', 'slides', 'page', or ''. */
export function viewerKind(path) {
  return VIEWED.get(extensionOf(path)) || '';
}

/** True for a file whose place is the editor: code and plain text. */
export function isEditable(path) {
  const { kind, ext } = fileKind(path);
  return kind === 'code' || kind === 'text' || kind === 'page' || ext === 'csv' || ext === 'tsv' || ext === 'svg' || ext === 'ics' || ext === 'vcf';
}

/** "24 KB", "1.2 MB"; '' when it is not known. */
export function sizeText(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1000) return `${Math.round(bytes)} ${Math.round(bytes) === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1).replace(/\.0$/, '') : Math.round(value)} ${units[unit]}`;
}

/**
 * A file as a reply or a link names it, taken apart: "src/app.js:12:4", "app.js#L12-L20",
 * "app.js(12,4)", "file:///…/app.js:3" → { path, line?, column? }. Null when there is no path.
 */
export function parseFileTarget(value) {
  let path = typeof value === 'string' ? value.trim() : '';
  if ((path.startsWith('<') && path.endsWith('>')) || (path.startsWith('`') && path.endsWith('`') && path.length > 2)) path = path.slice(1, -1).trim();
  if (!path || path.length > 4096 || path.includes('\0')) return null;
  let line = 0;
  let column = 0;
  const hash = /#(?:L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?)?$/.exec(path);
  const colon = /:(\d{1,7})(?::(\d{1,5}))?(?:-\d{1,7})?:?$/.exec(path);
  const brackets = /\((\d{1,7})(?:,\s*(\d{1,5}))?\)$/.exec(path);
  // "report (2).docx" has brackets too, but never at its end; "Notes (2)" without an extension might.
  const found = hash || (colon && !/^[a-z]:$/i.test(path.slice(0, colon.index + 1)) ? colon : null)
    || (brackets && /\.[a-z0-9]+$/i.test(path.slice(0, brackets.index)) ? brackets : null);
  if (found) {
    line = Number(found[1]) || 0;
    column = Number(found[2]) || 0;
    path = path.slice(0, found.index);
  }
  // The anchor of a heading ("README.md#setup") and a query say nothing about the file.
  const anchor = /^([^#?]+\.[a-z0-9]{1,10})[#?].*$/i.exec(path);
  if (anchor) path = anchor[1];
  if (!path) return null;
  return { path, ...(line > 0 ? { line } : {}), ...(line > 0 && column > 0 ? { column } : {}) };
}

/**
 * The rows of a CSV or TSV text: { rows, columns, more }. Quoted fields may hold separators, line
 * breaks and doubled quotes; the separator (comma, semicolon, tab or bar) is the one the first
 * line has most of. At most `limit` rows; `more` says there are others.
 */
export function parseCsv(text, { ext = 'csv', limit = 500, columns: maxColumns = 60 } = {}) {
  const source = String(text ?? '').replace(/^﻿/, '');
  const separator = ext === 'tsv' ? '\t' : likelySeparator(source);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let more = false;
  const endField = () => { if (row.length < maxColumns) row.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at];
    if (quoted) {
      if (char === '"' && source[at + 1] === '"') { field += '"'; at += 1; } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === separator) endField();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[at + 1] === '\n') at += 1;
      endRow();
      if (rows.length >= limit) { more = /\S/.test(source.slice(at + 1, at + 20000)); break; }
    } else field += char;
  }
  if (!more && rows.length < limit && (field !== '' || row.length)) endRow();
  return { rows, columns: rows.reduce((most, item) => Math.max(most, item.length), 0), more };
}
function likelySeparator(source) {
  const line = source.slice(0, 5000).split(/\r?\n/).find((item) => item.trim()) || '';
  const outside = line.replace(/"(?:[^"]|"")*"/g, '');
  let best = ',';
  let most = 0;
  for (const separator of [',', ';', '\t', '|']) {
    const count = outside.split(separator).length - 1;
    if (count > most) { best = separator; most = count; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Which files of a reply get a card
// ---------------------------------------------------------------------------
const MAX_SAVED = 24;
const MAX_CARDS = 12;
// More pictures than this, none of them named in the reply, are a job's by-products.
const MAX_UNNAMED_PICTURES = 8;
const MAX_CODE_PAGES = 2;
const ALWAYS = new Set(['document', 'pdf', 'sheet', 'slides', 'image', 'audio', 'video', 'archive', 'book', 'calendar']);

/**
 * The files a reply's commands made, as saved with the message (`files`): [{ path, size }]; null
 * when they were never looked up. An empty list means they were, and there were none.
 */
export function normalizeReplyFiles(value) {
  if (!Array.isArray(value)) return null;
  const files = [];
  const seen = new Set();
  for (const item of value) {
    const path = item && typeof item === 'object' ? item.path : undefined;
    if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || seen.has(path)) continue;
    seen.add(path);
    files.push({ path, ...(Number.isSafeInteger(item.size) && item.size >= 0 ? { size: item.size } : {}) });
    if (files.length === MAX_SAVED) break;
  }
  return files;
}

function hidden(path) {
  return path.split('/').some((part) => part.startsWith('.') || part === 'node_modules');
}

/**
 * Whether a person would want to open or download this file: documents, sheets, slides, pictures,
 * sounds, videos, archives. Tables, web pages and notes too in Cowork; in Code those are usually
 * source files, so only a new table or page counts, and the changes card has the rest.
 */
export function wantedFile(path, { coding = false, created = true } = {}) {
  if (typeof path !== 'string' || !path || hidden(path)) return false;
  const { kind, ext } = fileKind(path);
  if (ext === 'svg' || ext === 'ico') return !coding;
  if (ext === 'csv' || ext === 'tsv' || kind === 'page') return !coding || created;
  if (ALWAYS.has(kind)) return true;
  return !coding && kind === 'text' && ext !== 'log';
}

/**
 * The files of a reply that get a card, best first: [{ path, kind, label, ext, size?, undo? }].
 * From the reply's recorded changes (documents, downloads, saved files) and what its commands
 * made. `undo` is the id of the changes the file can be undone in.
 */
export function replyFiles(message, { coding = false } = {}) {
  if (!message || message.role !== 'assistant') return [];
  const found = new Map();
  const changes = message.changes && Array.isArray(message.changes.files) ? message.changes : null;
  for (const file of changes?.files || []) {
    if (file?.status === 'undone' || !wantedFile(file?.path, { coding, created: file.kind === 'created' })) continue;
    found.set(file.path, { path: file.path, ...fileKind(file.path), created: file.kind === 'created', ...(file.status === 'changed' && !file.untracked && !file.mixed ? { undo: changes.id } : {}) });
  }
  const undone = new Set((changes?.files || []).filter((file) => file?.status === 'undone').map((file) => file.path));
  for (const file of normalizeReplyFiles(message.files) || []) {
    if (found.has(file.path) || undone.has(file.path) || !wantedFile(file.path, { coding })) continue;
    found.set(file.path, { path: file.path, ...fileKind(file.path), created: true, ...(file.size !== undefined ? { size: file.size } : {}) });
  }
  const text = typeof message.text === 'string' ? message.text : '';
  let files = [...found.values()].map((file, order) => {
    const at = text.indexOf(baseName(file.path));
    return { ...file, order, named: at >= 0, at };
  });
  const pictures = files.filter((file) => file.kind === 'image' && !file.named);
  if (pictures.length > MAX_UNNAMED_PICTURES) files = files.filter((file) => file.kind !== 'image' || file.named);
  if (coding) {
    const pages = files.filter((file) => file.kind === 'page');
    if (pages.length > MAX_CODE_PAGES) files = files.filter((file) => file.kind !== 'page' || file.named);
  }
  files.sort((a, b) => Number(b.named) - Number(a.named) || (a.named && b.named ? a.at - b.at : 0) || a.order - b.order);
  return files.slice(0, MAX_CARDS).map(({ order, named, at, created, ...file }) => file);
}

/** Every file of the changes card has a card of its own already (documents the reply made). */
export function cardsCoverChanges(message, options) {
  const changes = message?.changes?.files;
  if (!Array.isArray(changes) || !changes.length || message.changes.omitted) return false;
  const carded = new Set(replyFiles(message, options).filter((file) => file.undo).map((file) => file.path));
  return changes.every((file) => file.binary && carded.has(file.path));
}

// Tool calls that can leave files behind without being recorded: commands, and other apps' tools.
const MAKES_FILES = /run|command|shell|exec|bash|terminal|job|script|python|node|code|convert|export|download|save|write|create|generate|render|print/i;
const LOOKS_ONLY = /^(?:read_|list_files|search|find_|get_|web_|todo|spec_|write_|edit_file)/i;
function mayMakeFiles(steps, depth = 0) {
  return (Array.isArray(steps) ? steps : []).some((step) => {
    if (!step || typeof step !== 'object') return false;
    if (typeof step.tool === 'string' && MAKES_FILES.test(step.tool) && !LOOKS_ONLY.test(step.tool)) return true;
    return depth < 3 && mayMakeFiles(step.agent?.steps, depth + 1);
  });
}

/**
 * The replies of a task whose commands may have made files nobody looked for yet, newest first:
 * [{ message, since, until }], times in milliseconds around the reply.
 */
export function repliesToLookUp(messages, limit = 40) {
  const wanted = [];
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0 && wanted.length < limit; index -= 1) {
    const message = list[index];
    if (message?.role !== 'assistant' || normalizeReplyFiles(message.files) || !Number.isFinite(message.time)) continue;
    if (!mayMakeFiles(message.steps) && !mayMakeFiles(message.tools)) continue;
    let since = 0;
    if (Number.isFinite(message.elapsedMs)) since = message.time - message.elapsedMs;
    else if (list[index - 1]?.role === 'user' && Number.isFinite(list[index - 1].time)) since = list[index - 1].time;
    if (!since || since > message.time) continue;
    wanted.push({ message, since: since - 2000, until: message.time + 3000 });
  }
  return wanted;
}
