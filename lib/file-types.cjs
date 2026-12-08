'use strict';

// What an attached file is, from its name and its first bytes, and its text when it is a text
// file. Pure (no file access, no libraries): used in the main process (lib/attachments.cjs) and in
// the helper that reads documents (lib/documents/archive.cjs).

const set = (text) => new Set(text.split(/\s+/).filter(Boolean));

// Anything that would run. Refused, whatever is in it.
const PROGRAM_TYPES = set(`exe msi msix msp mst apk aab bat cmd com scr pif ps1 vbs vbe wsf wsh hta jar war dll so dylib sys
  app dmg pkg mpkg deb rpm snap flatpak appimage ipa lnk reg cpl msc command workflow scpt bin run iso img`);
const PICTURE_TYPES = set('png jpg jpeg gif webp');
// Pictures the app cannot show to a model as they are.
const OTHER_PICTURE_TYPES = set('heic heif tif tiff bmp avif ico icns psd ai eps raw cr2 nef dng xcf sketch fig');
const MEDIA_TYPES = set('mp3 wav m4a aac flac ogg oga opus wma aiff mp4 mov m4v avi mkv webm wmv flv mpg mpeg 3gp');
const ARCHIVE_TYPES = set('zip rar 7z tar gz tgz bz2 xz zst');
const CODE_TYPES = set(`js mjs cjs jsx ts mts cts tsx vue svelte astro py pyi ipynb java go rs c h cpp cc cxx hpp hh cs fs vb php rb
  sh bash zsh fish sql css scss sass less swift kt kts scala groovy dart lua r jl m mm pl pm ex exs erl hs clj elm zig nim
  toml ini cfg conf properties gradle graphql gql proto tf hcl json jsonl yaml yml xml html htm`);
// The Office formats the app's reader opens (a macro or template file holds the same parts).
const READERS = {
  docx: '.docx', docm: '.docx', dotx: '.docx', xlsx: '.xlsx', xlsm: '.xlsx', xltx: '.xlsx', pptx: '.pptx', pptm: '.pptx', potx: '.pptx', pdf: '.pdf',
};
const READER_KINDS = { '.docx': ['word', 'Word'], '.xlsx': ['sheet', 'Excel'], '.pptx': ['slides', 'PowerPoint'], '.pdf': ['pdf', 'PDF'] };

/**
 * What a file name says: { ext, kind, label, reader? }. `kind` is 'word', 'sheet', 'slides', 'pdf',
 * 'archive', 'picture', 'media', 'program', 'code' or 'text' (anything else, read as text if it is).
 */
function fileType(name) {
  const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 && dot < base.length - 1 ? base.slice(dot + 1) : '';
  const reader = Object.hasOwn(READERS, ext) ? READERS[ext] : '';
  if (reader) return { ext, kind: READER_KINDS[reader][0], label: READER_KINDS[reader][1], reader };
  if (PROGRAM_TYPES.has(ext)) return { ext, kind: 'program', label: 'Program' };
  if (PICTURE_TYPES.has(ext) || OTHER_PICTURE_TYPES.has(ext)) return { ext, kind: 'picture', label: 'Picture' };
  if (MEDIA_TYPES.has(ext)) return { ext, kind: 'media', label: 'Sound or video' };
  if (ARCHIVE_TYPES.has(ext)) return { ext, kind: 'archive', label: ext === 'zip' ? 'ZIP' : 'Archive' };
  if (ext === 'csv' || ext === 'tsv') return { ext, kind: 'sheet', label: ext.toUpperCase() };
  if (CODE_TYPES.has(ext)) return { ext, kind: 'code', label: ext.toUpperCase() };
  return { ext, kind: 'text', label: ext && ext.length <= 5 ? ext.toUpperCase() : 'Text' };
}

/** Whether the first bytes are a program's (Windows, Linux, Mac), whatever the file is called. */
function isProgram(bytes) {
  if (!bytes || bytes.length < 4) return false;
  if (bytes[0] === 0x4d && bytes[1] === 0x5a && bytes.includes(0)) return true;
  const magic = bytes.readUInt32BE(0);
  return magic === 0x7f454c46 || [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic);
}

/** A file's bytes as text (UTF-8, UTF-16, or an older Windows file), or null when it is not text. */
function decodeText(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let text;
  if (data[0] === 0xff && data[1] === 0xfe) text = data.subarray(2).toString('utf16le');
  else if (data[0] === 0xfe && data[1] === 0xff) text = Buffer.from(data.subarray(2, data.length - (data.length % 2))).swap16().toString('utf16le');
  else {
    if (data.includes(0)) return null;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      text = new TextDecoder('windows-1252').decode(data);
    }
  }
  let odd = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 12 && code !== 13 && code !== 27) || code === 0xfffd) odd += 1;
  }
  if (odd > 8 && odd > text.length / 100) return null;
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/g, '');
}

// Groups of an RTF file that are not its text.
const RTF_SKIP = /^(?:fonttbl|colortbl|stylesheet|info|pict|object|themedata|datastore|header[lrf]?|footer[lrf]?|listtable|listoverridetable|rsidtbl|generator|xmlnstbl|latentstyles|colorschememapping)$/;
/** The words of a Rich Text file, without its formatting. */
function rtfText(source) {
  const out = [];
  const stack = [];
  let skip = false;
  let unicodeSkip = 1;
  let pending = 0;
  const token = /\\([a-z]{1,32})(-?\d{1,10})? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|[\r\n]+|([^\\{}\r\n]+)/gi;
  const put = (text) => { if (!skip) out.push(text); };
  for (let match = token.exec(source); match; match = token.exec(source)) {
    const [, word, number, hex, symbol, brace, plain] = match;
    if (brace === '{') stack.push([skip, unicodeSkip]);
    else if (brace === '}') [skip, unicodeSkip] = stack.pop() || [false, 1];
    else if (symbol) {
      if (symbol === '*') skip = true;
      else if (symbol === '~') put(' ');
      else if (symbol === '\n' || symbol === '\r') put('\n');
      else if ('\\{}'.includes(symbol)) put(symbol);
    } else if (hex) {
      if (pending > 0) pending -= 1;
      else put(new TextDecoder('windows-1252').decode(Buffer.from(hex, 'hex')));
    } else if (word) {
      const name = word.toLowerCase();
      if (RTF_SKIP.test(name)) skip = true;
      else if (name === 'par' || name === 'line' || name === 'row' || name === 'sect' || name === 'page') put('\n');
      else if (name === 'tab' || name === 'cell') put('\t');
      else if (name === 'emdash') put('—');
      else if (name === 'endash') put('–');
      else if (name === 'bullet') put('•');
      else if (name === 'lquote' || name === 'rquote') put("'");
      else if (name === 'ldblquote' || name === 'rdblquote') put('"');
      else if (name === 'uc') unicodeSkip = Number(number) || 0;
      else if (name === 'u' && number) {
        put(String.fromCharCode((Number(number) + 65536) % 65536));
        pending = unicodeSkip;
      }
    } else if (plain) {
      const text = pending > 0 ? plain.slice(pending) : plain;
      pending = Math.max(0, pending - plain.length);
      put(text);
    }
  }
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A Jupyter notebook as its cells (code, notes and text results; no pictures), or null. */
function notebookText(source) {
  let book;
  try { book = JSON.parse(source); } catch { return null; }
  if (!book || !Array.isArray(book.cells)) return null;
  const join = (value) => (Array.isArray(value) ? value.join('') : typeof value === 'string' ? value : '');
  const parts = [];
  for (const cell of book.cells.slice(0, 2000)) {
    const body = join(cell?.source).trimEnd();
    if (cell?.cell_type === 'markdown') parts.push(body);
    else if (cell?.cell_type === 'code') {
      const results = (Array.isArray(cell.outputs) ? cell.outputs : []).map((output) => join(output?.text) || join(output?.data?.['text/plain']) || (output?.ename ? `${output.ename}: ${output.evalue || ''}` : ''))
        .filter(Boolean).join('\n').slice(0, 8000);
      parts.push(`[code]\n${body}${results ? `\n[result]\n${results.trimEnd()}` : ''}`);
    } else if (body) parts.push(body);
  }
  return parts.join('\n\n');
}

module.exports = { fileType, isProgram, decodeText, rtfText, notebookText, PROGRAM_TYPES, PICTURE_TYPES, OTHER_PICTURE_TYPES };
