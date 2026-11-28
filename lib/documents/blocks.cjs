'use strict';

// The block model of a Word or PDF document (document_write_docx, document_write_pdf): what the
// model sends, checked and normalised once, so both writers get the same plain structure.
//
//   { title?, header?, footer?, page_numbers?, page_size?: 'A4'|'Letter', orientation?, language?,
//     blocks: [
//       { type: 'heading', text, level?: 1-4 },
//       { type: 'paragraph', text | runs, align?: 'left'|'center'|'right'|'justify' },
//       { type: 'list', ordered?, items: [text | { text | runs, items?: [...] }] },   (3 levels)
//       { type: 'table', header?: [cell], rows: [[cell]] },        (cell: text, number, boolean)
//       { type: 'image', path, alt?, caption?, width?: 10-100 (percent of the text width) },
//       { type: 'page_break' },
//     ] }
//
// Text takes a little inline markup: **bold**, *italic* or _italic_, `code`, [label](https://…)
// (http, https and mailto links only; anything else stays plain text). A backslash keeps a
// marker as it is (\*). `runs` spell the same out: [{ text, bold?, italic?, code?, link? }].

const { DocumentError, LIMITS, isRecord, text, oneOf, whole, list, budget } = require('./common.cjs');

const BLOCK_TYPES = ['heading', 'paragraph', 'list', 'table', 'image', 'page_break'];
const LINK = /^(?:https?:\/\/[^\s<>"]+|mailto:[^\s<>"]+)$/i;

/** A link target the documents may carry, or null. */
function safeLink(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length > 2048 || !LINK.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:' ? trimmed : null;
  } catch {
    return null;
  }
}

const WORD = /[\p{L}\p{N}]/u;

/** Inline markup → runs [{ text, bold, italic, code, link }] (adjacent equal runs merged). */
function parseInline(source) {
  const value = String(source ?? '');
  const tokens = [];
  const pushText = (chunk) => {
    if (!chunk) return;
    const last = tokens[tokens.length - 1];
    if (last?.kind === 'text') last.value += chunk;
    else tokens.push({ kind: 'text', value: chunk });
  };
  let at = 0;
  while (at < value.length) {
    const char = value[at];
    if (char === '\\' && at + 1 < value.length && '\\`*_[]()'.includes(value[at + 1])) {
      pushText(value[at + 1]);
      at += 2;
      continue;
    }
    if (char === '`') {
      const end = value.indexOf('`', at + 1);
      if (end > at + 1) {
        tokens.push({ kind: 'code', value: value.slice(at + 1, end) });
        at = end + 1;
        continue;
      }
    }
    if (char === '[') {
      const match = /^\[([^\]\n]{1,500})\]\(([^)\s]{1,2048})\)/.exec(value.slice(at, at + 2600));
      if (match) {
        const link = safeLink(match[2]);
        if (link) tokens.push({ kind: 'link', label: match[1], link });
        else pushText(`${match[1]} (${match[2]})`);
        at += match[0].length;
        continue;
      }
    }
    if (char === '*' && value[at + 1] === '*') {
      tokens.push({ kind: 'mark', type: 'bold', raw: '**' });
      at += 2;
      continue;
    }
    if (char === '*' || char === '_') {
      const before = at > 0 ? value[at - 1] : ' ';
      const after = at + 1 < value.length ? value[at + 1] : ' ';
      // snake_case stays as it is, and so does "2 * 3".
      const inWord = char === '_' && WORD.test(before) && WORD.test(after);
      const alone = /\s/.test(before) && /\s/.test(after);
      if (!inWord && !alone) {
        tokens.push({ kind: 'mark', type: 'italic', raw: char });
        at += 1;
        continue;
      }
    }
    pushText(char);
    at += 1;
  }
  // Pair the markers; one without a partner is plain text.
  const open = {};
  const paired = new Set();
  tokens.forEach((token, index) => {
    if (token.kind !== 'mark') return;
    const key = `${token.type}${token.raw}`;
    if (open[key] === undefined) open[key] = index;
    else {
      paired.add(open[key]);
      paired.add(index);
      delete open[key];
    }
  });
  const runs = [];
  const state = { bold: false, italic: false };
  const add = (run) => {
    if (!run.text) return;
    const last = runs[runs.length - 1];
    if (last && last.bold === run.bold && last.italic === run.italic && last.code === run.code && last.link === run.link) last.text += run.text;
    else runs.push(run);
  };
  tokens.forEach((token, index) => {
    if (token.kind === 'mark') {
      if (paired.has(index)) state[token.type] = !state[token.type];
      else add({ text: token.raw, bold: state.bold, italic: state.italic, code: false, link: null });
    } else if (token.kind === 'text') {
      add({ text: token.value, bold: state.bold, italic: state.italic, code: false, link: null });
    } else if (token.kind === 'code') {
      add({ text: token.value, bold: state.bold, italic: state.italic, code: true, link: null });
    } else {
      add({ text: token.label, bold: state.bold, italic: state.italic, code: false, link: token.link });
    }
  });
  return runs;
}

/** Runs from a block's `text` (with markup) or `runs` (spelt out). */
function runsOf(value, name, count) {
  if (Array.isArray(value.runs)) {
    const runs = list(value.runs, `${name}.runs`, { max: 500 }).map((run, index) => {
      if (typeof run === 'string') run = { text: run };
      if (!isRecord(run)) throw new DocumentError(`"${name}.runs[${index}]" must be { text, bold?, italic?, code?, link? }.`);
      const link = run.link === undefined || run.link === null ? null : safeLink(run.link);
      if (run.link && !link) throw new DocumentError(`"${name}.runs[${index}].link" must be an http, https or mailto address.`);
      return { text: count(text(run.text, `${name}.runs[${index}].text`, { required: true })), bold: run.bold === true, italic: run.italic === true, code: run.code === true, link };
    });
    return runs;
  }
  return parseInline(count(text(value.text, `${name}.text`, { required: true })));
}

function cellRuns(value, name, count) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return parseInline(count(text(value, name)));
  }
  if (isRecord(value)) return runsOf(value, name, count);
  throw new DocumentError(`"${name}" must be text or a number.`);
}

function listItems(items, name, count, level, out) {
  for (const [index, item] of list(items, name, { max: LIMITS.listItems }).entries()) {
    if (out.length >= LIMITS.listItems) throw new DocumentError(`A list may have at most ${LIMITS.listItems} items.`);
    const where = `${name}[${index}]`;
    if (typeof item === 'string' || typeof item === 'number') {
      out.push({ level, runs: parseInline(count(text(item, where, { required: true }))) });
      continue;
    }
    if (!isRecord(item)) throw new DocumentError(`"${where}" must be text or { text, items }.`);
    out.push({ level, runs: runsOf(item, where, count) });
    if (item.items !== undefined) {
      if (level + 1 >= LIMITS.listDepth) throw new DocumentError(`Lists may be nested at most ${LIMITS.listDepth} levels deep.`);
      listItems(item.items, `${where}.items`, count, level + 1, out);
    }
  }
  return out;
}

function block(value, index, count) {
  const name = `blocks[${index}]`;
  if (!isRecord(value)) throw new DocumentError(`"${name}" must be an object with a "type".`);
  const { type } = value;
  if (!BLOCK_TYPES.includes(type)) throw new DocumentError(`"${name}.type" must be one of ${BLOCK_TYPES.map((choice) => `"${choice}"`).join(', ')}.`);
  switch (type) {
    case 'heading':
      return { type, level: whole(value.level, `${name}.level`, { min: 1, max: 4, fallback: 1 }), runs: runsOf(value, name, count) };
    case 'paragraph':
      return { type, align: oneOf(value.align, `${name}.align`, ['left', 'center', 'right', 'justify'], null), runs: runsOf(value, name, count) };
    case 'list': {
      const items = listItems(value.items, `${name}.items`, count, 0, []);
      if (!items.length) throw new DocumentError(`"${name}.items" must not be empty.`);
      return { type, ordered: value.ordered === true, items };
    }
    case 'table': {
      const rows = list(value.rows, `${name}.rows`, { max: LIMITS.tableRows }).map((row, r) => list(row, `${name}.rows[${r}]`, { max: LIMITS.tableColumns }).map((cell, c) => cellRuns(cell, `${name}.rows[${r}][${c}]`, count)));
      const header = value.header === undefined || value.header === null ? null
        : list(value.header, `${name}.header`, { max: LIMITS.tableColumns }).map((cell, c) => cellRuns(cell, `${name}.header[${c}]`, count));
      const columns = Math.max(header ? header.length : 0, ...rows.map((row) => row.length));
      if (!columns || (!rows.length && !header)) throw new DocumentError(`"${name}" needs rows.`);
      const pad = (row) => [...row, ...Array.from({ length: columns - row.length }, () => [])];
      return { type, header: header ? pad(header) : null, rows: rows.map(pad), columns };
    }
    case 'image':
      return {
        type,
        path: text(value.path, `${name}.path`, { max: 1024, required: true }).trim(),
        alt: count(text(value.alt, `${name}.alt`, { max: 1000 })),
        caption: value.caption === undefined || value.caption === null ? [] : parseInline(count(text(value.caption, `${name}.caption`, { max: 2000 }))),
        width: whole(value.width, `${name}.width`, { min: 10, max: 100, fallback: 100 }),
      };
    default:
      return { type: 'page_break' };
  }
}

const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

/** The checked document: { title, header, footer, pageNumbers, pageSize, orientation, language, blocks }. */
function normalizeDocument(input) {
  if (!isRecord(input)) throw new DocumentError('The document must be an object with "blocks".');
  const count = budget();
  const blocks = list(input.blocks, 'blocks', { max: LIMITS.blocks }).map((value, index) => block(value, index, count));
  const title = count(text(input.title, 'title', { max: 500 })).trim();
  if (!blocks.length && !title) throw new DocumentError('"blocks" must not be empty.');
  const images = blocks.filter((item) => item.type === 'image').length;
  if (images > LIMITS.images) throw new DocumentError(`A document may have at most ${LIMITS.images} images.`);
  const language = text(input.language, 'language', { max: 35 }).trim();
  if (language && !LANGUAGE.test(language)) throw new DocumentError('"language" must be a language tag such as "en", "de-CH" or "ja".');
  return {
    title,
    header: count(text(input.header, 'header', { max: 500 })).replace(/\n+/g, ' ').trim(),
    footer: count(text(input.footer, 'footer', { max: 500 })).replace(/\n+/g, ' ').trim(),
    pageNumbers: input.page_numbers === true,
    pageSize: oneOf(input.page_size, 'page_size', ['A4', 'Letter'], 'A4'),
    orientation: oneOf(input.orientation, 'orientation', ['portrait', 'landscape'], 'portrait'),
    language: language || 'en',
    blocks,
  };
}

/** The text of runs, without markup (alt texts, outlines). */
function plain(runs) {
  return runs.map((run) => run.text).join('');
}

module.exports = { normalizeDocument, parseInline, safeLink, plain, BLOCK_TYPES };
