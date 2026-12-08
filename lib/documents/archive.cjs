'use strict';

// A ZIP or a folder the user attached, as text: what is in it, then the text of the files that can
// be read (text and code, Word, Excel, PowerPoint and PDF files, and ZIPs one level down). It runs only
// in the helper that parses files the app did not write (lib/documents/parse-child.cjs), which has
// a memory and a time limit; nothing is ever written to disk or run.

const zlib = require('node:zlib');
const { DocumentError } = require('./common.cjs');
const { zipEntries } = require('./zip.cjs');
const { secretPath } = require('../workspace.cjs');
const { decodeText, fileType, PROGRAM_TYPES } = require('../file-types.cjs');

const LIMITS = Object.freeze({
  zipEntries: 1000,
  zipEntryBytes: 50 * 1024 * 1024,
  zipTotalBytes: 200 * 1024 * 1024,
  // One file inside: how much of it is unpacked to read, and how much of its text is kept.
  readBytes: 8 * 1024 * 1024,
  fileChars: 128 * 1024,
  // Office and PDF files inside, which are slow to read.
  documents: 20,
  listed: 400,
});
// Folders that are made by tools, never by the person who packed the ZIP.
const NOISE = /(?:^|\/)(?:__MACOSX|node_modules|\.git|\.venv|venv|__pycache__|\.next|dist|\.cache)\//i;
const JUNK = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$/i;

function bad(message, code = 'BAD_FILE') {
  return new DocumentError(message, code);
}

function entriesOf(data) {
  try {
    return zipEntries(data, LIMITS);
  } catch (error) {
    const text = String(error?.message || '');
    if (/more than \d+ parts/.test(text)) throw bad(`The ZIP has more than ${LIMITS.zipEntries} files in it. Attach a smaller one.`, 'TOO_LARGE');
    if (/unpacks to more than/.test(text)) throw bad('The ZIP is too big once it is unpacked. Attach a smaller one.', 'TOO_LARGE');
    if (/zip64/.test(text)) throw bad('The ZIP is too big to open here. Attach a smaller one.', 'TOO_LARGE');
    throw bad('The ZIP is damaged or is not really a ZIP, so it could not be opened.');
  }
}

// One entry's bytes, or null when it cannot be unpacked within the limit (encrypted, an unusual
// compression, more than it says: the core of a ZIP bomb).
function unpack(data, entry, limit) {
  if (entry.flags & 0x1 || entry.size > limit) return null;
  const at = entry.local;
  if (at + 30 > data.length || data.readUInt32LE(at) !== 0x04034b50) return null;
  const start = at + 30 + data.readUInt16LE(at + 26) + data.readUInt16LE(at + 28);
  if (start + entry.compressed > data.length) return null;
  const packed = data.subarray(start, start + entry.compressed);
  if (entry.method === 0) return packed;
  if (entry.method !== 8) return null;
  try {
    return zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.size) });
  } catch {
    return null;
  }
}

/**
 * @param {Buffer} bytes the ZIP
 * @param {{ maxChars?: number, readDocument?: Function }} options
 * @returns {Promise<{ kind: string, text: string, complete: boolean, details: { files: number, read: number } }>}
 */
async function readArchive(bytes, { maxChars = 512 * 1024, readDocument = null, depth = 0 } = {}) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const entries = entriesOf(data).filter((entry) => entry.name && !entry.name.endsWith('/') && !JUNK.test(entry.name) && !NOISE.test(entry.name));
  if (!entries.length) throw bad('The ZIP has no files in it.', 'EMPTY');
  if (entries.every((entry) => entry.flags & 0x1)) throw bad('The ZIP is locked with a password, so it could not be opened.', 'PASSWORD');
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return readEntries(entries, { bytesOf: (entry) => unpack(data, entry, LIMITS.readBytes), kind: 'ZIP archive', place: 'ZIP', maxChars, readDocument, depth });
}

/**
 * A folder the user attached: its files one after another in `bytes`.
 * @param {Buffer} bytes
 * @param {{ files: { name: string, size: number, unread?: string }[], maxChars?: number, readDocument?: Function }} options
 *   `size`: how many of the bytes are the file's; `unread`: why it was not read (then it has none).
 */
async function readFolder(bytes, { files, maxChars = 512 * 1024, readDocument = null }) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let at = 0;
  const entries = (Array.isArray(files) ? files : []).map(({ name, size, unread }) => {
    const start = at;
    at += size;
    return { name: String(name), size, flags: 0, unread: unread || '', bytes: data.subarray(start, at) };
  });
  if (!entries.length || at > data.length) throw bad('The folder did not arrive whole.', 'BAD_JOB');
  return readEntries(entries, { bytesOf: (entry) => entry.bytes, kind: 'Folder', place: 'folder', maxChars, readDocument });
}

async function readEntries(entries, { bytesOf, kind, place, maxChars, readDocument, depth = 0 }) {
  const read = [];
  const listed = [];
  let room = maxChars;
  let complete = true;
  let documents = 0;
  for (const entry of entries) {
    const name = entry.name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300);
    const type = fileType(name);
    let text = null;
    let why = '';
    if (secretPath(name.replace(/\\/g, '/'))) why = 'left out: it may hold a password or key';
    else if (PROGRAM_TYPES.has(type.ext)) why = 'a program';
    else if (type.kind === 'picture' || type.kind === 'media') why = type.kind === 'picture' ? 'a picture' : 'sound or video';
    else if (entry.flags & 0x1) why = 'locked with a password';
    else if (entry.unread) why = entry.unread;
    else if (room <= 0) why = 'not read: there was no more room';
    else {
      const buffer = bytesOf(entry);
      if (!buffer) why = entry.size > LIMITS.readBytes ? 'too big to read' : 'could not be unpacked';
      else if (type.kind === 'archive') {
        if (depth > 0 || type.ext !== 'zip') why = 'an archive inside the archive';
        else {
          try {
            const inner = await readArchive(buffer, { maxChars: Math.min(room, LIMITS.fileChars), readDocument, depth: depth + 1 });
            text = inner.text;
            if (!inner.complete) complete = false;
          } catch { why = 'an archive that could not be opened'; }
        }
      } else if (type.reader) {
        documents += 1;
        if (!readDocument || documents > LIMITS.documents) why = 'a document, not read';
        else {
          try {
            const inner = await readDocument(buffer, type.reader, { maxChars: Math.min(room, LIMITS.fileChars) });
            text = inner.text;
            if (!inner.complete) complete = false;
          } catch { why = 'a document that could not be read'; }
        }
      } else {
        text = decodeText(buffer);
        if (text === null) why = 'not text';
      }
    }
    if (typeof text === 'string') {
      const limit = Math.min(LIMITS.fileChars, room);
      const cut = text.length > limit;
      if (cut) complete = false;
      const body = cut ? `${text.slice(0, limit)}\n[… the rest of this file was left out]` : text;
      room -= Math.min(text.length, limit);
      read.push(`=== ${name} ===\n${body.trimEnd()}\n`);
      listed.push(name);
    } else {
      if (why.startsWith('not read')) complete = false;
      listed.push(`${name} (${why})`);
    }
  }
  const shown = listed.slice(0, LIMITS.listed);
  if (listed.length > shown.length) shown.push(`… and ${listed.length - shown.length} more`);
  const count = `${entries.length} ${entries.length === 1 ? 'file' : 'files'} in the ${place}, ${read.length} read`;
  const text = `${count}:\n${shown.map((name) => `- ${name}`).join('\n')}\n${read.length ? `\n${read.join('\n')}` : ''}`;
  return { kind, text, complete, details: { files: entries.length, read: read.length } };
}

module.exports = { readArchive, readFolder, LIMITS };
