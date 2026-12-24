/**
 * What the side panel's Changes lists, without its DOM (src/changes-panel-ui.js draws it): the files
 * the replies of a chat changed and that are still open to undo (lib/checkpoints.cjs keeps them),
 * and, in a Git folder, every other file Git has not committed.
 */
import { isRecord, normalizeChanges } from './domain.mjs';

const MAX_TEXT_LINES = 2000;

/**
 * The files a chat's replies changed, neither kept nor undone, in the order they were first
 * changed: [{ path, kind, added, removed, parts: [{ id, time, file }] }]. A file that several
 * replies changed has a part a reply, the oldest first; its numbers are theirs together.
 */
export function chatChanges(task) {
  const byPath = new Map();
  for (const message of Array.isArray(task?.messages) ? task.messages : []) {
    const changes = isRecord(message) ? normalizeChanges(message.changes) : null;
    for (const file of changes?.files || []) {
      if (file.status !== 'changed') continue;
      const entry = byPath.get(file.path) || { path: file.path, kind: file.kind, added: 0, removed: 0, parts: [] };
      entry.added += file.added;
      entry.removed += file.removed;
      if (file.approximate) entry.approximate = true;
      if (file.binary) entry.binary = true;
      entry.parts.push({ id: changes.id, time: Number.isFinite(message.time) ? message.time : 0, file });
      byPath.set(file.path, entry);
    }
  }
  return [...byPath.values()];
}

/** Whether every reply's change of a file can be undone from its record. */
export const canUndo = (entry) => entry.parts.length > 0 && entry.parts.every(({ file }) => !file.untracked && !file.mixed);

/** What to undo, a reply at a time and the newest first, so a file two replies changed goes back step by step: [{ id, paths }]. */
export function undoSteps(entries) {
  const order = [];
  const byId = new Map();
  for (const entry of entries.filter(canUndo)) {
    for (const part of entry.parts) {
      if (!byId.has(part.id)) {
        byId.set(part.id, { id: part.id, time: part.time, paths: [] });
        order.push(byId.get(part.id));
      }
      byId.get(part.id).paths.push(entry.path);
    }
  }
  // Replies of the same moment stay in the order of the chat, turned round.
  return order.map((step, index) => ({ ...step, index })).sort((left, right) => right.time - left.time || right.index - left.index)
    .map(({ id, paths }) => ({ id, paths }));
}

// A path as Git writes it in a diff: in quotes, with octal bytes, when it has unusual letters.
function plainPath(text) {
  const value = text.replace(/\t$/, '');
  if (!/^".*"$/.test(value)) return value;
  const bytes = [];
  const named = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  const encoder = new TextEncoder();
  for (const match of value.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (match[1]) bytes.push(Number.parseInt(match[1], 8));
    else if (match[2]) bytes.push(named[match[2]] ?? match[2].charCodeAt(0));
    else bytes.push(...encoder.encode(match[3]));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

const withoutSide = (path) => (path === '/dev/null' ? '' : path.replace(/^[ab]\//, ''));

/** Git's diff of a folder by file: Map path -> { hunks, added, removed, binary } with the hunks of lib/line-diff.cjs. */
export function parseGitDiff(text) {
  const files = new Map();
  let file = null;
  let hunk = null;
  let from = '';
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const named = (path) => {
    if (!path || !file) return;
    file.path = path;
    files.set(path, file);
  };
  for (const line of String(text || '').split('\n')) {
    // Inside a hunk its own numbers say how far it goes: "--- a" there is a line that was removed.
    if (hunk && (oldLeft > 0 || newLeft > 0) && /^[ +-]/.test(line || ' ')) {
      const type = line[0] || ' ';
      hunk.lines.push({ type, text: line.slice(1).replace(/\r$/, ''), ...(type === '+' ? {} : { oldLine }), ...(type === '-' ? {} : { newLine }) });
      if (type !== '+') { oldLine += 1; oldLeft -= 1; }
      if (type !== '-') { newLine += 1; newLeft -= 1; }
      if (type === '+') file.added += 1;
      if (type === '-') file.removed += 1;
      continue;
    }
    if (line.startsWith('\\') && hunk?.lines.length) {
      hunk.lines.push({ type: hunk.lines.at(-1).type, text: '', noNewline: true });
      continue;
    }
    if (line.startsWith('diff --git ')) {
      file = { path: '', hunks: [], added: 0, removed: 0, binary: false };
      hunk = null;
      from = '';
      // A file without lines (a mode, an empty one, a binary) names itself here only.
      const same = /^diff --git (?:a\/(.+) b\/\1|("a\/.+") "b\/.+")$/.exec(line);
      if (same) named(same[1] ? same[1] : withoutSide(plainPath(same[2])));
      continue;
    }
    if (!file) continue;
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (head) {
      [oldLine, oldLeft, newLine, newLeft] = [Number(head[1]), Number(head[2] ?? 1), Number(head[3]), Number(head[4] ?? 1)];
      hunk = { oldStart: oldLine, oldLines: oldLeft, newStart: newLine, newLines: newLeft, lines: [] };
      file.hunks.push(hunk);
    } else if (line.startsWith('--- ')) from = withoutSide(plainPath(line.slice(4)));
    else if (line.startsWith('+++ ')) named(withoutSide(plainPath(line.slice(4))) || from);
    else if (line.startsWith('Binary files ')) file.binary = true;
  }
  return files;
}

/** A whole new file as the lines it adds, in the shape of a diff. */
export function addedText(text) {
  const lines = String(text ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const shown = lines.slice(0, MAX_TEXT_LINES);
  return {
    hunks: shown.length ? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: shown.length, lines: shown.map((line, index) => ({ type: '+', text: line.replace(/\r$/, ''), newLine: index + 1 })) }] : [],
    added: lines.length,
    truncated: shown.length < lines.length,
  };
}

const inside = (folder, path) => path.startsWith(`${folder}/`);

/**
 * The rows of the panel: { chat, other }.
 * @param {object[]} changes chatChanges' answer
 * @param {null | { isRepo: boolean, files: { path: string, status: string }[], diff?: Map<string, object> }} git
 *   what Git says about the chat's folder; null while it was not asked, or in a folder without Git
 */
export function panelRows(changes, git = null) {
  if (!git?.isRepo) return { chat: changes, other: [] };
  const open = git.files.map((file) => file.path);
  // What is committed (or put back by hand) is not a change any more, whatever the record says.
  const chat = changes.filter(({ path }) => open.some((item) => item === path || inside(item, path)));
  const mine = new Set(chat.map((entry) => entry.path));
  const other = git.files
    // (Git names a new folder, not the files in it: the chat's own files say more.)
    .filter(({ path, status }) => !mine.has(path) && !(status === '??' && chat.some((entry) => inside(path, entry.path))))
    .map(({ path, status }) => {
      const diff = git.diff?.get(path) || null;
      const kind = status === '??' || status.includes('A') ? 'created' : status.includes('D') ? 'deleted' : 'modified';
      return { path, status, kind, added: diff?.added || 0, removed: diff?.removed || 0, ...(diff?.binary ? { binary: true } : {}) };
    });
  return { chat, other };
}

/** "2 files changed". */
export const filesChanged = (count) => (count ? `${count} ${count === 1 ? 'file' : 'files'} changed` : 'No changes');

/** The width of the line numbers of a diff, in digits. */
export function numberWidth(hunks) {
  let most = 1;
  for (const hunk of hunks) for (const line of hunk.lines) most = Math.max(most, line.newLine || 0, line.oldLine || 0);
  return String(most).length;
}
