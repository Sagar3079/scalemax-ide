/**
 * Markdown for chat replies, rendered as DOM nodes.
 *
 * Replies from the model are untrusted text, so nothing here builds HTML: parseMarkdown turns the
 * text into plain objects (what the tests check) and renderMarkdown turns those into elements
 * with createElement / createTextNode only. Raw HTML in a reply stays literal text, and only
 * http:, https: and mailto: links become links (the main process opens them in the browser).
 *
 * Supported: paragraphs (a single newline is a line break, as in chat apps), ATX headings,
 * thematic breaks, fenced code blocks, bullet / ordered / task lists with nesting, blockquotes,
 * GitHub tables, code spans, strong / em / strikethrough, links, autolinks and bare URLs, <br>,
 * footnotes, maths ($…$, $$…$$, \( \) and \[ \], drawn by src/math.js), pictures (never loaded
 * from the web, see pictureNode) and the files a reply names (src/app.js:12), which open in the app.
 * A reply still being written is parsed with { streaming: true } (an unfinished table or formula
 * already looks like one) and drawn block by block (createMarkdownStream).
 * Tuned for model output: "_" only emphasises at word boundaries (snake_case and __init__.py stay
 * as written), "*" needs text right inside it (2 * 3 stays as written), a list may follow a
 * paragraph line directly, and nested items only need to be indented a little.
 */
import { mathNode } from './math.js';
import { morphInto } from './morph.js';
import { filePath, codePath, pictureSource } from './reply-links.mjs';

// Longer replies are shown as plain text; so are paragraphs past the inline limit.
const MAX_CHARS = 200000;
const MAX_INLINE_CHARS = 20000;
// Containers (lists, quotes) and inline spans nested deeper than this are shown as plain text.
const MAX_BLOCK_DEPTH = 12;
const MAX_INLINE_DEPTH = 8;
const MAX_URL_CHARS = 2048;
const MAX_TITLE_CHARS = 300;
const PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

const FENCE_OPEN = /^(\s*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TASK = /^\[([ xX])\][ \t]+/;
const TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const BARE_URL = /^https?:\/\/[^\s<>"'`]+/i;
const FOOTNOTE = /^ {0,3}\[\^([^\]\s^]{1,40})\]:[ \t]*(.*)$/;
const SAFE_HREF = /^(?:https?:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+)$/i;
// "_" closes emphasis only before these (or whitespace, the end, or a sentence-final ".").
const UNDERSCORE_CLOSE_AFTER = new Set([')', ']', '}', ',', ';', ':', '!', '?', '"', "'", '\u201d', '\u2019']);
const UNDERSCORE_OPEN_BEFORE = new Set(['(', '[', '{', '"', "'", '\u201c', '\u2018']);

const isBlank = (line) => !/\S/.test(line);
const isSpace = (char) => char === undefined || /\s/.test(char);

// What the text being parsed is: still being written, and the footnotes it defines (parseMarkdown
// sets both and parses in one go, so nothing else runs in between).
let streaming = false;
let footnotes = new Set();

/** Width of a line's leading whitespace (a tab counts to the next multiple of 4). */
function columns(line) {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') width += 1;
    else if (line[i] === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** Removes up to `count` columns of leading whitespace. */
function dedent(line, count) {
  let width = 0;
  let index = 0;
  while (index < line.length && width < count) {
    if (line[index] === ' ') width += 1;
    else if (line[index] === '\t') width += 4 - (width % 4);
    else break;
    index += 1;
  }
  return line.slice(index);
}

// ---- Blocks -----------------------------------------------------------------------------

function openFence(line) {
  const match = FENCE_OPEN.exec(line);
  if (!match) return null;
  const [, indent, marker, info] = match;
  if (marker[0] === '`' && info.includes('`')) return null;
  const [first = '', ...rest] = info.trim().split(/\s+/);
  const lang = /^[\w+#.-]{1,32}$/.test(first) ? first : first.match(/^[\w+#-]{1,32}(?=[:{,])/)?.[0] || '';
  // "```js title="app.js"" and "```src/app.js": the rest may name the file (src/reply-tools.js).
  const name = [first, ...rest].join(' ').slice(0, 200);
  return { indent: columns(indent), char: marker[0], length: marker.length, lang, info: name === lang ? '' : name };
}

function closesFence(line, fence) {
  const match = FENCE_CLOSE.exec(line);
  return Boolean(match) && match[1][0] === fence.char && match[1].length >= fence.length;
}

const isRule = (line) => line.length <= 200 && RULE.test(line);

function listItem(line) {
  if (isRule(line)) return null;
  const match = LIST_ITEM.exec(line);
  if (!match) return null;
  const [, indentText, marker, spacing = '', content = ''] = match;
  const ordered = marker.length > 1 || /\d/.test(marker);
  const indent = columns(indentText);
  const gap = spacing.length > 4 ? 1 : Math.max(1, spacing.length);
  return {
    indent,
    ordered,
    delimiter: ordered ? marker.slice(-1) : '',
    start: ordered ? Number.parseInt(marker, 10) : null,
    contentIndent: indent + marker.length + gap,
    content,
    empty: !content.trim(),
  };
}

/** GitHub table cells of one row; `\|` and a pipe inside `code` are literal pipes. */
function splitRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let cell = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '|') { cell += '|'; i += 1; continue; }
    if (text[i] === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      const end = closingTicks(text, i + run, run);
      // A code span is one piece of its cell (an unmatched backtick is only itself).
      const piece = end < 0 ? text.slice(i, i + run) : text.slice(i, end + run);
      cell += piece.replace(/\\\|/g, '|');
      i += piece.length - 1;
      continue;
    }
    if (text[i] === '|') { cells.push(cell.trim()); cell = ''; continue; }
    cell += text[i];
  }
  cells.push(cell.trim());
  return cells;
}

// Where a run of exactly `run` backticks starts at or after `from`, or -1 (a row is at most one line).
function closingTicks(text, from, run) {
  for (let at = text.indexOf('`', from); at >= 0;) {
    let length = 1;
    while (text[at + length] === '`') length += 1;
    if (length === run) return at;
    at = text.indexOf('`', at + length);
  }
  return -1;
}

const FULL_ROW = /^\s*\|.*\S.*\|\s*$/;
// The header of a table whose next line is still on its way: a table already, instead of a line of
// pipes that jumps into one a moment later.
function openTable(lines, i) {
  if (!streaming || !FULL_ROW.test(lines[i]) || splitRow(lines[i]).length < 2) return false;
  return i + 1 === lines.length || (i + 2 === lines.length && /^[ \t|:-]*$/.test(lines[i + 1]));
}

function tableStart(lines, i) {
  if (openTable(lines, i)) return true;
  if (i + 1 >= lines.length) return false;
  const head = lines[i];
  const delimiter = lines[i + 1];
  if (!head.includes('|') || !delimiter.includes('|') || delimiter.length > 4000 || !TABLE_DELIMITER.test(delimiter)) return false;
  return splitRow(head).length === splitRow(delimiter).length;
}

const startsBlock = (line) => Boolean(openFence(line)) || HEADING.test(line) || isRule(line) || QUOTE.test(line)
  || (footnotes.size > 0 && FOOTNOTE.test(line));

// ---- Maths on its own lines: $$ … $$ and \[ … \] ------------------------------------------

// For one list of lines: from which line to which no closing marker was found, so that a text full
// of unclosed openers is looked through once.
const openMaths = new WeakMap();

/**
 * The formula that starts on line `i`: { tex, open, next }, or null. It must close at the END of its
 * own or a later line, with no blank line between ("$$a$$ and $$b$$" is a paragraph with two
 * formulas). One that is not closed yet counts while the reply is being written.
 */
function mathBlock(lines, i) {
  const line = lines[i].trim();
  const open = line.startsWith('$$') ? '$$' : line.startsWith('\\[') ? '\\[' : '';
  if (!open) return null;
  const close = open === '$$' ? '$$' : '\\]';
  const rest = line.slice(2);
  if (rest.includes(close)) {
    const body = rest.slice(0, -2);
    const tex = body.trim();
    return rest.endsWith(close) && tex && !body.includes(close) ? { tex, open: false, next: i + 1 } : null;
  }
  const known = openMaths.get(lines)?.[open];
  if (known && i >= known.from && i < known.to) return null;
  const parts = [rest];
  let j = i + 1;
  for (; j < lines.length && !isBlank(lines[j]); j += 1) {
    const text = lines[j].trimEnd();
    if (text.includes(close)) {
      if (!text.endsWith(close) || text.indexOf(close) !== text.length - 2) return null;
      parts.push(text.slice(0, -2));
      const tex = parts.join('\n').trim();
      return tex ? { tex, open: false, next: j + 1 } : null;
    }
    parts.push(lines[j]);
  }
  if (streaming && j >= lines.length) return { tex: parts.join('\n').trim(), open: true, next: j };
  openMaths.set(lines, { ...openMaths.get(lines), [open]: { from: i, to: j } });
  return null;
}

// A line that ends the paragraph before it: another block, a bullet item, an ordered item
// starting at 1, or a table.
function interrupts(lines, i) {
  const line = lines[i];
  if (startsBlock(line)) return true;
  const item = listItem(line);
  if (item && !item.empty && (!item.ordered || item.start === 1)) return true;
  return tableStart(lines, i) || mathBlock(lines, i) !== null;
}

function paragraph(parts) {
  // A backslash at the end of a line is a Markdown hard break; every newline is one here anyway.
  const text = parts.map((part) => part.replace(/(^|[^\\])((?:\\\\)*)\\$/, '$1$2')).join('\n');
  return { type: 'paragraph', children: parseInline(text) };
}

function parseParagraph(lines, start, plain) {
  const parts = [lines[start].trim()];
  let i = start + 1;
  while (i < lines.length && !isBlank(lines[i]) && (plain || !interrupts(lines, i))) {
    parts.push(lines[i].trim());
    i += 1;
  }
  return { block: paragraph(parts), next: i };
}

function parseFence(lines, start, fence) {
  const body = [];
  let i = start + 1;
  while (i < lines.length && !closesFence(lines[i], fence)) {
    body.push(dedent(lines[i], fence.indent));
    i += 1;
  }
  const block = { type: 'code', lang: fence.lang, text: body.join('\n') };
  if (fence.info) block.info = fence.info;
  // Still being written (or never closed).
  if (i >= lines.length) block.open = true;
  return { block, next: i < lines.length ? i + 1 : i };
}

function parseQuote(lines, start, depth) {
  const inner = [];
  let i = start;
  let lazy = false;
  while (i < lines.length) {
    const match = QUOTE.exec(lines[i]);
    if (match) {
      inner.push(match[1]);
      lazy = !isBlank(match[1]);
      i += 1;
      continue;
    }
    // A paragraph inside the quote may continue on a line without ">".
    if (lazy && !isBlank(lines[i]) && !interrupts(lines, i) && !listItem(lines[i])) {
      inner.push(lines[i]);
      i += 1;
      continue;
    }
    break;
  }
  return { block: { type: 'blockquote', blocks: parseBlocks(inner, depth + 1) }, next: i };
}

function parseList(lines, start, first, depth) {
  const items = [];
  let current = null;
  let loose = false;
  let blankPending = false;
  // An open code fence inside the current item takes every line until it closes.
  let fence = null;
  // Lines indented at least this much belong to the current item (children and continuations).
  let limit = 0;
  const startItem = (item) => {
    if (current && blankPending) loose = true;
    current = { lines: [item.content] };
    items.push(current);
    limit = Math.min(item.contentIndent, item.indent + 2);
    blankPending = false;
    const opened = openFence(item.content);
    fence = opened || null;
  };
  startItem(first);
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (fence) {
      current.lines.push(dedent(line, limit));
      if (closesFence(line, fence)) fence = null;
      i += 1;
      continue;
    }
    if (isBlank(line)) {
      blankPending = true;
      current.lines.push('');
      i += 1;
      continue;
    }
    const indent = columns(line);
    const item = listItem(line);
    if (item && indent < limit) {
      // Another item of this list, or a different kind of list after it.
      if (item.ordered !== first.ordered || item.delimiter !== first.delimiter) break;
      startItem(item);
      i += 1;
      continue;
    }
    if (indent >= limit) {
      if (blankPending) loose = true;
      blankPending = false;
      const text = dedent(line, limit);
      fence = openFence(text) || null;
      current.lines.push(text);
      i += 1;
      continue;
    }
    // Not indented: a lazy continuation of the item's paragraph, or the end of the list.
    if (!blankPending && !interrupts(lines, i)) {
      current.lines.push(line.trim());
      i += 1;
      continue;
    }
    break;
  }
  const built = items.map((entry) => {
    let itemLines = entry.lines;
    let checked = null;
    const task = TASK.exec(itemLines[0]);
    if (task) {
      checked = task[1] !== ' ';
      itemLines = [itemLines[0].slice(task[0].length), ...itemLines.slice(1)];
    }
    return { checked, blocks: parseBlocks(itemLines, depth + 1) };
  });
  return {
    block: { type: 'list', ordered: first.ordered, start: first.ordered ? first.start : null, tight: !loose, items: built },
    next: i,
  };
}

function parseTable(lines, start) {
  const head = splitRow(lines[start]);
  if (openTable(lines, start)) {
    return { block: { type: 'table', align: head.map(() => null), head: head.map((cell) => parseInline(cell)), rows: [] }, next: lines.length };
  }
  const align = splitRow(lines[start + 1]).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return left ? 'left' : null;
  });
  const rows = [];
  let i = start + 2;
  while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|') && !startsBlock(lines[i])) {
    const cells = splitRow(lines[i]);
    rows.push(align.map((_, index) => parseInline(cells[index] ?? '')));
    i += 1;
  }
  return { block: { type: 'table', align, head: head.map((cell) => parseInline(cell)), rows }, next: i };
}

// A footnote's text: the rest of its line and the indented lines after it.
function parseFootnote(lines, start, match) {
  const parts = [match[2].trim()];
  let i = start + 1;
  while (i < lines.length && /^(?: {2,}|\t)\S/.test(lines[i])) {
    parts.push(lines[i].trim());
    i += 1;
  }
  return { block: { type: 'footnote', id: match[1], children: parseInline(parts.filter(Boolean).join('\n')) }, next: i };
}

// `marks` (the top level of a reply): where each block starts, for createMarkdownStream.
function parseBlocks(lines, depth, marks = null) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i += 1; continue; }
    let result = null;
    if (depth >= MAX_BLOCK_DEPTH) {
      result = parseParagraph(lines, i, true);
    } else {
      const fence = openFence(line);
      const heading = fence ? null : HEADING.exec(line);
      const item = fence || heading ? null : listItem(line);
      const maths = fence || heading || item ? null : mathBlock(lines, i);
      const note = footnotes.size ? FOOTNOTE.exec(line) : null;
      if (fence) result = parseFence(lines, i, fence);
      else if (heading) {
        const text = (heading[2] || '').trim().replace(/(?:^|[ \t]+)#+$/, '').trim();
        result = { block: { type: 'heading', level: heading[1].length, children: parseInline(text) }, next: i + 1 };
      } else if (isRule(line)) result = { block: { type: 'hr' }, next: i + 1 };
      else if (QUOTE.test(line)) result = parseQuote(lines, i, depth);
      else if (item) result = parseList(lines, i, item, depth);
      else if (maths) result = { block: { type: 'math', tex: maths.tex, ...(maths.open ? { open: true } : {}) }, next: maths.next };
      else if (note) result = parseFootnote(lines, i, note);
      else if (tableStart(lines, i)) result = parseTable(lines, i);
      else result = parseParagraph(lines, i, false);
    }
    blocks.push(result.block);
    marks?.push(i);
    i = result.next;
  }
  return blocks;
}

// ---- Inline -----------------------------------------------------------------------------

function plainNodes(text) {
  const nodes = [];
  text.split('\n').forEach((part, index) => {
    if (index) nodes.push({ type: 'br' });
    if (part) nodes.push({ type: 'text', text: part });
  });
  return nodes;
}

function escapedAt(text, i) {
  let backslashes = 0;
  while (i - backslashes - 1 >= 0 && text[i - backslashes - 1] === '\\') backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * Code spans: an opening backtick run and the next run of the same length (start -> end).
 * Backslashes are literal inside code (`C:\Users\` works); only an opening run can be escaped.
 */
function codeSpans(text) {
  const runs = [];
  for (let i = 0; i < text.length;) {
    if (text[i] !== '`') { i += 1; continue; }
    let length = 1;
    while (text[i + length] === '`') length += 1;
    runs.push([i, length, escapedAt(text, i)]);
    i += length;
  }
  const byLength = new Map();
  runs.forEach(([, length], index) => {
    if (!byLength.has(length)) byLength.set(length, []);
    byLength.get(length).push(index);
  });
  const cursor = new Map();
  const spans = new Map();
  let index = 0;
  while (index < runs.length) {
    const [start, length, escaped] = runs[index];
    if (escaped) { index += 1; continue; }
    const list = byLength.get(length);
    let position = cursor.get(length) ?? 0;
    while (position < list.length && list[position] <= index) position += 1;
    cursor.set(length, position);
    if (position < list.length) {
      const close = list[position];
      spans.set(start, runs[close][0] + length);
      cursor.set(length, position + 1);
      index = close + 1;
    } else {
      index += 1;
    }
  }
  return spans;
}

function codeText(text, start, end) {
  let length = 0;
  while (text[start + length] === '`') length += 1;
  let content = text.slice(start + length, end - length).replace(/\n/g, ' ');
  if (content.length > 1 && content.startsWith(' ') && content.endsWith(' ') && /\S/.test(content)) content = content.slice(1, -1);
  return content;
}

/** Matching "[" -> "]" positions, ignoring escaped brackets and brackets inside code spans. */
function matchBrackets(text, spans) {
  const pairs = new Map();
  const stack = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') { i += 1; continue; }
    if (char === '`' && spans.has(i)) { i = spans.get(i) - 1; continue; }
    if (char === '[') stack.push(i);
    else if (char === ']' && stack.length) pairs.set(stack.pop(), i);
  }
  return pairs;
}

function findWithin(text, char, from, limit) {
  const end = Math.min(text.length, from + limit);
  for (let i = from; i < end; i += 1) if (text[i] === char) return i;
  return -1;
}

const unescape = (value) => value.replace(/\\([!-/:-@[-`{-~])/g, '$1');

/** The "(url "title")" after a link label, starting after "(". */
function linkTarget(text, from) {
  let i = from;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  let href;
  if (text[i] === '<') {
    const end = findWithin(text, '>', i + 1, MAX_URL_CHARS);
    if (end < 0) return null;
    href = text.slice(i + 1, end);
    if (/[\n<]/.test(href)) return null;
    i = end + 1;
  } else {
    const start = i;
    let depth = 0;
    while (i < text.length && i - start <= MAX_URL_CHARS) {
      const char = text[i];
      if (char === '\\' && i + 1 < text.length && PUNCTUATION.has(text[i + 1])) { i += 2; continue; }
      if (char === '(') depth += 1;
      else if (char === ')') { if (depth === 0) break; depth -= 1; }
      else if (/\s/.test(char)) break;
      i += 1;
    }
    href = unescape(text.slice(start, i));
  }
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  if (text[i] === '"' || text[i] === "'" || text[i] === '(') {
    const end = findWithin(text, text[i] === '(' ? ')' : text[i], i + 1, MAX_TITLE_CHARS);
    if (end < 0) return null;
    i = end + 1;
    while (text[i] === ' ' || text[i] === '\t') i += 1;
  }
  if (text[i] !== ')') return null;
  return { href: href.trim(), end: i + 1 };
}

const safeHref = (href) => typeof href === 'string' && href.length <= MAX_URL_CHARS && SAFE_HREF.test(href);

/** Links cannot contain links: nested ones keep only their text (a picture, its description). */
function withoutLinks(nodes) {
  return nodes.flatMap((node) => {
    if (node.type === 'link' || node.type === 'file') return withoutLinks(node.children);
    if (node.type === 'image') return node.alt ? [{ type: 'text', text: node.alt }] : [];
    if (node.children) return [{ ...node, children: withoutLinks(node.children) }];
    return [node];
  });
}

function count(text, char) {
  let total = 0;
  for (const value of text) if (value === char) total += 1;
  return total;
}

/** A bare http(s) URL at the start of `text`, without trailing punctuation. */
function bareUrl(text) {
  const match = BARE_URL.exec(text.slice(0, MAX_URL_CHARS));
  if (!match) return '';
  let url = match[0];
  for (;;) {
    const before = url;
    url = url.replace(/[.,;:!?'"*_~]+$/, '');
    if (url.endsWith(')') && count(url, ')') > count(url, '(')) url = url.slice(0, -1);
    if (url.endsWith(']') && count(url, ']') > count(url, '[')) url = url.slice(0, -1);
    if (url === before) break;
  }
  return /^https?:\/\/[^/]/i.test(url) ? url : '';
}

// ---- Maths inside a line ---------------------------------------------------------------------

// Words between two prices, or a shell variable, are not a formula: "$5 and 10$", "$HOME/$USER".
const SHELL_NAME = /^[A-Z_](?:[A-Z0-9_]*[^A-Za-z0-9\s]?|[A-Z0-9_]+[^A-Za-z0-9_\s]\S*)$/;
function looksLikeMath(body, after) {
  if (SHELL_NAME.test(body) && after !== undefined && /[A-Za-z_{]/.test(after)) return false;
  return /[\\^_={}<>+]/.test(body) || !(/\s/.test(body) && /(?:^|\s)[A-Za-z]{3,}(?:\s|$)/.test(body));
}

/**
 * The formula at `i` of `text`, as { tex, display, end }, or null: \( … \) and $ … $ in one line,
 * \[ … \] and $$ … $$ over several (never past a blank line). A single $ follows Pandoc's rule, so
 * prices stay prices: text right after the opening one, text right before the closing one, and no
 * digit after that. Positions are looked up once per text, so unclosed openers cost nothing.
 */
function mathFinder(text, spans) {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return () => null;
  const found = new Map();
  const next = (needle, from) => {
    const known = found.get(needle);
    if (known && from >= known.from && (known.at < 0 || from <= known.at)) return known.at;
    const at = text.indexOf(needle, from);
    found.set(needle, { from, at });
    return at;
  };
  let blanks = null;
  const crossesBlank = (from, to) => {
    if (!blanks) blanks = [...text.matchAll(/\n[ \t]*\n/g)].map((match) => match.index);
    return blanks.some((at) => at >= from && at < to);
  };
  // Every $ that may close a single-$ formula.
  let closers = null;
  const closer = (from) => {
    if (!closers) {
      closers = [];
      for (let at = text.indexOf('$'); at >= 0; at = text.indexOf('$', at + 1)) {
        if (at === 0 || /[\s$]/.test(text[at - 1]) || text[at + 1] === '$' || /\d/.test(text[at + 1] || '') || escapedAt(text, at)) continue;
        closers.push(at);
      }
    }
    let low = 0;
    let high = closers.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (closers[middle] < from) low = middle + 1;
      else high = middle;
    }
    return closers[low] ?? -1;
  };
  const codeBetween = (from, to) => {
    for (const start of spans.keys()) if (start > from && start < to) return true;
    return false;
  };
  return (i) => {
    const two = text.slice(i, i + 2);
    if (two === '\\(' || two === '\\[' || two === '$$') {
      const close = two === '$$' ? '$$' : two === '\\(' ? '\\)' : '\\]';
      const end = next(close, i + 2);
      if (end < 0) return null;
      const line = two === '\\(' ? next('\n', i + 2) : -1;
      if ((line >= 0 && line < end) || (two !== '\\(' && crossesBlank(i, end))) return null;
      const tex = text.slice(i + 2, end).trim();
      return tex ? { tex, display: two !== '\\(', end: end + 2 } : null;
    }
    if (text[i] !== '$' || isSpace(text[i + 1])) return null;
    const end = closer(i + 2);
    const line = next('\n', i);
    if (end < 0 || (line >= 0 && line < end) || codeBetween(i, end)) return null;
    const tex = text.slice(i + 1, end);
    return looksLikeMath(tex, text[end + 1]) ? { tex, display: false, end: end + 1 } : null;
  };
}

/**
 * Inline content: code spans, escapes, links, emphasis and line breaks. Closing delimiters are
 * looked up once per kind and position range (noCloser), so text full of unmatched "*" or "["
 * still parses in linear time.
 */
function parseInline(text, depth = 0) {
  if (!text) return [];
  if (text.length > MAX_INLINE_CHARS || depth > MAX_INLINE_DEPTH) return plainNodes(text);
  const spans = codeSpans(text);
  const brackets = matchBrackets(text, spans);
  const mathAt = mathFinder(text, spans);
  const noCloser = new Map();
  const nodes = [];
  let buffer = '';
  const flush = () => {
    if (buffer) nodes.push({ type: 'text', text: buffer });
    buffer = '';
  };
  const push = (node) => {
    flush();
    nodes.push(node);
  };

  function canOpen(i, char, run) {
    if (isSpace(text[i + run])) return false;
    if (char !== '_') return true;
    const before = text[i - 1];
    return before === undefined || /\s/.test(before) || UNDERSCORE_OPEN_BEFORE.has(before);
  }

  function canClose(j, char, run) {
    if (j === 0 || /\s/.test(text[j - 1])) return false;
    if (char !== '_') return true;
    const after = text[j + run];
    if (after === undefined || /\s/.test(after) || UNDERSCORE_CLOSE_AFTER.has(after)) return true;
    return after === '.' && isSpace(text[j + run + 1]);
  }

  function findCloser(from, char, run) {
    const key = `${char}${run}`;
    if (noCloser.has(key) && from >= noCloser.get(key)) return -1;
    let j = from;
    while (j < text.length) {
      const value = text[j];
      if (value === '\\') { j += 2; continue; }
      if (value === '`' && spans.has(j)) { j = spans.get(j); continue; }
      if (value === char) {
        let length = 1;
        while (text[j + length] === char) length += 1;
        if (length === run && canClose(j, char, run)) return j;
        j += length;
        continue;
      }
      j += 1;
    }
    noCloser.set(key, Math.min(noCloser.get(key) ?? Infinity, from));
    return -1;
  }

  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '$' || char === '\\') {
      const maths = mathAt(i);
      if (maths) {
        push({ type: 'math', tex: maths.tex, display: maths.display, source: text.slice(i, maths.end) });
        i = maths.end;
        continue;
      }
    }
    if (char === '\\' && i + 1 < text.length && PUNCTUATION.has(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }
    if (char === '\n') {
      push({ type: 'br' });
      i += 1;
      continue;
    }
    if (char === '`') {
      const end = spans.get(i);
      if (end !== undefined) {
        const code = codeText(text, i, end);
        // `src/app.js:12` names a file: it opens, and still reads as code.
        const named = codePath(code);
        push(named ? { type: 'code', text: code, path: named.path, ...(named.line ? { line: named.line } : {}) } : { type: 'code', text: code });
        i = end;
        continue;
      }
      let run = 1;
      while (text[i + run] === '`') run += 1;
      buffer += text.slice(i, i + run);
      i += run;
      continue;
    }
    if (char === '<') {
      const gap = /^<br[ \t]*\/?>/i.exec(text.slice(i, i + 12));
      if (gap) {
        push({ type: 'br' });
        i += gap[0].length;
        // A line break right after it is the same break.
        if (text[i] === '\n') i += 1;
        continue;
      }
      const end = findWithin(text, '>', i + 1, MAX_URL_CHARS);
      const inner = end > i ? text.slice(i + 1, end) : '';
      if (inner && /^(?:https?:\/\/|mailto:)[^\s<>]+$/i.test(inner) && safeHref(inner)) {
        push({ type: 'link', href: inner, children: [{ type: 'text', text: inner.replace(/^mailto:/i, '') }] });
        i = end + 1;
        continue;
      }
    }
    if (char === '!' && text[i + 1] === '[') {
      const close = brackets.get(i + 1);
      const target = close !== undefined && text[close + 1] === '(' ? linkTarget(text, close + 2) : null;
      if (target) {
        const alt = plainText(parseInline(text.slice(i + 2, close), depth + 1));
        push({ type: 'image', alt, src: target.href });
        i = target.end;
        continue;
      }
    }
    if (char === '[' && text[i + 1] === '^') {
      const close = brackets.get(i);
      const id = close === undefined ? '' : text.slice(i + 2, close);
      if (id && footnotes.has(id)) {
        push({ type: 'footref', id });
        i = close + 1;
        continue;
      }
    }
    if (char === '[') {
      const close = brackets.get(i);
      if (close !== undefined && text[close + 1] === '(') {
        const target = linkTarget(text, close + 2);
        if (target) {
          const children = withoutLinks(parseInline(text.slice(i + 1, close), depth + 1));
          const named = safeHref(target.href) ? null : filePath(target.href);
          if (safeHref(target.href)) push({ type: 'link', href: target.href, children });
          else if (named) push({ type: 'file', path: named.path, ...(named.line ? { line: named.line } : {}), children });
          else {
            // Neither a web or mail link nor a file: its text only.
            flush();
            nodes.push(...children);
          }
          i = target.end;
          continue;
        }
      }
    }
    if ((char === 'h' || char === 'H') && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1]))) {
      const url = /^https?:\/\//i.test(text.slice(i, i + 8)) ? bareUrl(text.slice(i)) : '';
      if (url) {
        push({ type: 'link', href: url, children: [{ type: 'text', text: url }] });
        i += url.length;
        continue;
      }
    }
    if (char === '*' || char === '_') {
      let run = 1;
      while (text[i + run] === char) run += 1;
      if (run <= 3 && canOpen(i, char, run)) {
        const close = findCloser(i + run, char, run);
        if (close > i + run - 1) {
          const inner = parseInline(text.slice(i + run, close), depth + 1);
          const node = run === 1 ? { type: 'em', children: inner }
            : run === 2 ? { type: 'strong', children: inner }
              : { type: 'strong', children: [{ type: 'em', children: inner }] };
          push(node);
          i = close + run;
          continue;
        }
      }
      buffer += text.slice(i, i + run);
      i += run;
      continue;
    }
    if (char === '~' && text[i + 1] === '~' && text[i + 2] !== '~' && canOpen(i, char, 2)) {
      const close = findCloser(i + 2, '~', 2);
      if (close > i + 1) {
        push({ type: 'del', children: parseInline(text.slice(i + 2, close), depth + 1) });
        i = close + 2;
        continue;
      }
    }
    buffer += char;
    i += 1;
  }
  flush();
  return nodes;
}

/** The words of inline content, without its formatting. */
export function plainText(nodes) {
  return nodes.map((node) => {
    if (node.type === 'br') return ' ';
    if (node.type === 'image') return node.alt;
    if (node.type === 'math') return node.source;
    if (node.type === 'footref') return '';
    return node.children ? plainText(node.children) : node.text;
  }).join('');
}

// The footnotes a text defines ("[^1]: …").
function footnotesOf(text) {
  if (!text.includes('[^')) return new Set();
  return new Set([...text.matchAll(/^ {0,3}\[\^([^\]\s^]{1,40})\]:/gm)].map((match) => match[1]));
}

// Parses `lines` as part of a reply whose footnotes are `notes`, at the top level.
function parseTop(lines, { live = false, notes = new Set(), marks = null } = {}) {
  const before = [streaming, footnotes];
  streaming = live;
  footnotes = notes;
  try {
    return parseBlocks(lines, 0, marks);
  } finally {
    [streaming, footnotes] = before;
  }
}

/**
 * Blocks of a Markdown text (see the file header for what is supported). `streaming`: the text is
 * still being written.
 */
export function parseMarkdown(text, { streaming: live = false } = {}) {
  if (typeof text !== 'string' || !/\S/.test(text)) return [];
  if (text.length > MAX_CHARS) return [{ type: 'paragraph', children: plainNodes(text) }];
  const source = text.replace(/\r\n?/g, '\n');
  return parseTop(source.split('\n'), { live, notes: footnotesOf(source) });
}

// ---- DOM --------------------------------------------------------------------------------

function make(doc, tag, className) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

/**
 * Copies `text` (or what it returns) when the button is pressed; the label says "Copied" (or why
 * not) briefly.
 */
export function bindCopy(button, text, label = 'Copy') {
  let timer = null;
  button.addEventListener('click', () => {
    const show = (value) => {
      button.textContent = value;
      clearTimeout(timer);
      timer = setTimeout(() => { button.textContent = label; }, 1500);
    };
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard?.writeText) {
      show('Copy failed');
      return;
    }
    clipboard.writeText(typeof text === 'function' ? text() : text).then(() => show('Copied'), () => show('Copy failed'));
  });
}

function appendInline(doc, parent, nodes) {
  for (const node of nodes) {
    if (node.type === 'text') parent.append(doc.createTextNode(node.text));
    else if (node.type === 'br') parent.append(make(doc, 'br'));
    else if (node.type === 'code') {
      const code = make(doc, 'code');
      code.textContent = node.text;
      if (node.path) markFile(code, node);
      parent.append(code);
    } else if (node.type === 'file') {
      const link = make(doc, 'a', 'md-link');
      markFile(link, node);
      appendInline(doc, link, node.children);
      parent.append(link);
    } else if (node.type === 'math') parent.append(mathNode(doc, node.tex, { display: node.display, source: node.source, inline: true }));
    else if (node.type === 'image') parent.append(pictureNode(doc, node));
    else if (node.type === 'footref') {
      const mark = make(doc, 'sup', 'md-footref');
      mark.textContent = node.id;
      parent.append(mark);
    } else if (node.type === 'link') {
      const link = make(doc, 'a', 'md-link');
      link.setAttribute('href', node.href);
      // The main process opens new-window links in the browser; the app never navigates.
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      link.setAttribute('title', node.href);
      appendInline(doc, link, node.children);
      parent.append(link);
    } else if (node.type === 'strong' || node.type === 'em' || node.type === 'del') {
      const span = make(doc, node.type);
      appendInline(doc, span, node.children);
      parent.append(span);
    }
  }
}

/** A file a reply names: pressing it opens the file in the app (src/reply-tools.js). */
function markFile(element, node) {
  element.className = element.className ? `${element.className} md-file` : 'md-file';
  element.setAttribute('role', 'link');
  element.setAttribute('tabindex', '0');
  element.setAttribute('data-path', node.path);
  if (node.line) element.setAttribute('data-line', String(node.line));
  element.setAttribute('title', `Open ${node.path}${node.line ? `, line ${node.line}` : ''}`);
}

/**
 * A picture in a reply. Nothing is ever fetched from the web for it: a picture with a web address
 * is a small card that opens it in the browser. One the app made shows by its media id; one in the
 * task's folder is filled in by src/reply-tools.js once the main process has checked the path.
 */
function pictureNode(doc, node) {
  const source = pictureSource(node.src);
  if (source?.kind === 'media') {
    const image = make(doc, 'img', 'md-picture');
    image.setAttribute('src', `scalemax-media://${source.id}/`);
    image.setAttribute('alt', node.alt || 'Picture');
    return image;
  }
  const card = make(doc, source ? 'a' : 'span', 'md-picture-card');
  const label = make(doc, 'span', 'md-picture-name');
  label.textContent = source?.kind === 'web' ? `Picture from ${source.host}` : node.alt || 'Picture';
  card.append(label);
  if (!source) return card;
  const open = make(doc, 'span', 'md-picture-open');
  open.textContent = 'Open';
  card.append(open);
  if (source.kind === 'web') {
    card.setAttribute('href', source.href);
    card.setAttribute('target', '_blank');
    card.setAttribute('rel', 'noopener noreferrer');
    card.setAttribute('title', node.alt ? `${node.alt}: ${source.href}` : source.href);
  } else {
    markFile(card, source);
    card.setAttribute('data-picture', source.path);
    card.setAttribute('data-alt', node.alt || '');
  }
  return card;
}

/** A small icon button of a code block or table; src/reply-tools.js does what `action` says. */
function toolButton(doc, action, label) {
  const button = make(doc, 'button', 'md-tool');
  button.setAttribute('type', 'button');
  button.setAttribute('data-md-action', action);
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
  return button;
}

// A block longer than this folds to its first lines, with "Show all" under it (markdown.css). Not
// in a reply someone watched being written: folding it at the end would move what they read.
const FOLD_LINES = 30;
let folding = true;
function unfolded(draw) {
  folding = false;
  try { return draw(); } finally { folding = true; }
}

function renderCode(doc, block) {
  const lines = block.text ? block.text.split('\n').length : 0;
  const wrap = make(doc, 'div', 'md-code');
  if (block.lang) wrap.setAttribute('data-lang', block.lang);
  if (block.info) wrap.setAttribute('data-info', block.info);
  const head = make(doc, 'div', 'md-code-head');
  const lang = make(doc, 'span', 'md-code-lang');
  lang.textContent = block.lang || 'code';
  head.append(lang);
  if (lines > 1) {
    const count = make(doc, 'span', 'md-code-count');
    count.textContent = `${lines} lines`;
    head.append(count);
  }
  const pre = make(doc, 'pre');
  const code = make(doc, 'code');
  code.textContent = block.text;
  pre.append(code);
  const tools = make(doc, 'div', 'md-code-tools');
  const name = block.lang ? `${block.lang} code` : 'code';
  if (/^svg$/i.test(block.lang) || (/^(?:xml|html)$/i.test(block.lang) && /^\s*<svg[\s>]/i.test(block.text))) tools.append(toolButton(doc, 'preview', 'Show the picture'));
  else if (/^(?:html?|xhtml)$/i.test(block.lang) || /^\s*<!doctype html|^\s*<html[\s>]/i.test(block.text)) tools.append(toolButton(doc, 'page', 'See the page'));
  tools.append(toolButton(doc, 'wrap', 'Wrap long lines'), toolButton(doc, 'download', `Download ${name}`));
  const copy = make(doc, 'button', 'md-copy');
  copy.setAttribute('type', 'button');
  copy.setAttribute('aria-label', `Copy ${name}`);
  copy.textContent = 'Copy';
  // Read when pressed: a block still being written grows in place.
  bindCopy(copy, () => code.textContent);
  tools.append(copy);
  head.append(tools);
  wrap.append(head, pre);
  if (folding && !block.open && lines > FOLD_LINES) {
    wrap.className = 'md-code is-folded';
    const more = make(doc, 'button', 'md-code-more');
    more.setAttribute('type', 'button');
    more.setAttribute('data-md-action', 'unfold');
    more.textContent = `Show all ${lines} lines`;
    wrap.append(more);
  }
  return wrap;
}

function renderList(doc, block) {
  const list = make(doc, block.ordered ? 'ol' : 'ul', block.tight ? 'md-tight' : '');
  if (block.ordered && Number.isSafeInteger(block.start) && block.start !== 1) list.setAttribute('start', String(block.start));
  for (const item of block.items) {
    const li = make(doc, 'li', item.checked === null ? '' : 'md-task');
    let box = null;
    if (item.checked !== null) {
      box = make(doc, 'input', 'md-checkbox');
      box.setAttribute('type', 'checkbox');
      box.setAttribute('disabled', '');
      if (item.checked) box.setAttribute('checked', '');
    }
    let rest = item.blocks;
    const first = item.blocks[0];
    if (first && first.type === 'paragraph') {
      // Tight items hold their text directly, so nested lists sit right under it.
      const target = block.tight ? li : make(doc, 'p');
      if (target !== li) li.append(target);
      if (box) target.append(box);
      appendInline(doc, target, first.children);
      rest = item.blocks.slice(1);
    } else if (box) {
      li.append(box);
    }
    for (const child of rest) li.append(renderBlock(doc, child));
    list.append(li);
  }
  return list;
}

const alignClass = (align) => (align ? `md-${align}` : '');

function renderTable(doc, block) {
  const wrap = make(doc, 'div', 'md-table-wrap');
  const table = make(doc, 'table');
  const head = make(doc, 'thead');
  const headRow = make(doc, 'tr');
  block.head.forEach((cell, index) => {
    const th = make(doc, 'th', alignClass(block.align[index]));
    th.setAttribute('scope', 'col');
    appendInline(doc, th, cell);
    headRow.append(th);
  });
  head.append(headRow);
  table.append(head);
  if (block.rows.length) {
    const body = make(doc, 'tbody');
    for (const row of block.rows) {
      const tr = make(doc, 'tr');
      row.forEach((cell, index) => {
        const td = make(doc, 'td', alignClass(block.align[index]));
        appendInline(doc, td, cell);
        tr.append(td);
      });
      body.append(tr);
    }
    table.append(body);
  }
  const scroll = make(doc, 'div', 'md-table-scroll');
  scroll.append(table);
  wrap.append(scroll);
  if (block.rows.length) {
    const tools = make(doc, 'div', 'md-table-tools');
    const copy = make(doc, 'button', 'md-copy');
    copy.setAttribute('type', 'button');
    copy.setAttribute('data-md-action', 'copy-table');
    copy.textContent = 'Copy table';
    const save = make(doc, 'button', 'md-copy');
    save.setAttribute('type', 'button');
    save.setAttribute('data-md-action', 'save-table');
    save.textContent = 'Download CSV';
    tools.append(copy, save);
    wrap.append(tools);
  }
  return wrap;
}

function renderBlock(doc, block) {
  if (block.type === 'heading') {
    // Headings in a reply stay below the page's own headings (h3 and smaller).
    const node = make(doc, `h${Math.min(6, block.level + 2)}`, `md-h${block.level}`);
    appendInline(doc, node, block.children);
    return node;
  }
  if (block.type === 'code') return renderCode(doc, block);
  if (block.type === 'list') return renderList(doc, block);
  if (block.type === 'table') return renderTable(doc, block);
  if (block.type === 'hr') return make(doc, 'hr');
  if (block.type === 'math') {
    return mathNode(doc, block.tex, { display: true, source: block.tex, open: block.open === true });
  }
  if (block.type === 'footnote') {
    const note = make(doc, 'div', 'md-footnote');
    const mark = make(doc, 'sup', 'md-footref');
    mark.textContent = block.id;
    const words = make(doc, 'span', 'md-footnote-text');
    appendInline(doc, words, block.children);
    note.append(mark, words);
    return note;
  }
  if (block.type === 'blockquote') {
    const quote = make(doc, 'blockquote');
    for (const child of block.blocks) quote.append(renderBlock(doc, child));
    return quote;
  }
  const node = make(doc, 'p');
  appendInline(doc, node, block.children);
  return node;
}

/**
 * The reply as a DocumentFragment of formatted elements (put it in an element with class "md").
 * `fold: false` shows long code blocks in full.
 */
export function renderMarkdown(text, doc = globalThis.document, { fold = true } = {}) {
  if (!fold) return unfolded(() => renderMarkdown(text, doc));
  const fragment = doc.createDocumentFragment();
  if (typeof text !== 'string' || !/\S/.test(text)) return fragment;
  if (text.length > MAX_CHARS) {
    const plain = make(doc, 'p', 'md-plain');
    plain.textContent = text;
    fragment.append(plain);
    return fragment;
  }
  for (const block of parseMarkdown(text)) fragment.append(renderBlock(doc, block));
  return fragment;
}

/**
 * A reply being written, drawn into `node` (class "md"): update(text) brings it up to the text so
 * far. Only the end of it is parsed and drawn again, and what is already there is changed in place
 * (src/morph.js), so text the reader has selected stays selected and a long reply stays fast.
 */
export function createMarkdownStream(node, doc = globalThis.document) {
  // The text whose blocks can no longer change, and how many there are: every block but the last
  // two (the line being written may still join the block before it).
  let settled = '';
  let count = 0;
  return {
    update(value) {
      const text = String(value ?? '').replace(/\r\n?/g, '\n');
      if (text.length > MAX_CHARS) {
        node.replaceChildren(renderMarkdown(text, doc));
        settled = '';
        count = 0;
        return;
      }
      if (!text.startsWith(settled)) {
        settled = '';
        count = 0;
      }
      const lines = text.slice(settled.length).split('\n');
      const marks = [];
      const blocks = parseTop(lines, { live: true, notes: footnotesOf(text), marks });
      morphInto(node, count, unfolded(() => blocks.map((block) => renderBlock(doc, block))));
      if (blocks.length > 2) {
        const keep = blocks.length - 2;
        settled += `${lines.slice(0, marks[keep]).join('\n')}\n`;
        count += keep;
      }
    },
  };
}
