'use strict';

// Zip archives (.docx, .xlsx, .pptx) checked before any library opens them.

const zlib = require('node:zlib');
const { DocumentError, LIMITS } = require('./common.cjs');

/**
 * The entries of a zip file from its central directory: [{ name, size, compressed }].
 * Throws for a file that is not a zip, a zip64 one, or one past the limits.
 */
function zipEntries(bytes, limits = LIMITS) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const fail = (message = 'The file is not a valid Office document (it is not a zip archive).') => { throw new DocumentError(message, 'BAD_FILE'); };
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 22 - 0xffff); at -= 1) {
    if (data.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) fail();
  const count = data.readUInt16LE(end + 10);
  const size = data.readUInt32LE(end + 12);
  const offset = data.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) fail('The file is a zip64 archive, which documents never need; it was not opened.');
  if (count > limits.zipEntries) fail(`The file has more than ${limits.zipEntries} parts; it was not opened.`);
  if (offset + size > end) fail();
  const entries = [];
  let total = 0;
  let at = offset;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) fail();
    const compressed = data.readUInt32LE(at + 20);
    const unpacked = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extra = data.readUInt16LE(at + 30);
    const comment = data.readUInt16LE(at + 32);
    const name = data.toString('utf8', at + 46, at + 46 + nameLength);
    checkExtra(data, at + 46 + nameLength, extra, fail);
    if (unpacked === 0xffffffff || compressed === 0xffffffff) fail('The file is a zip64 archive, which documents never need; it was not opened.');
    if (unpacked > limits.zipEntryBytes) fail(`A part of the file unpacks to more than ${Math.round(limits.zipEntryBytes / 1048576)} MB; it was not opened.`);
    total += unpacked;
    if (total > limits.zipTotalBytes) fail(`The file unpacks to more than ${Math.round(limits.zipTotalBytes / 1048576)} MB; it was not opened.`);
    entries.push({ name, size: unpacked, compressed, method: data.readUInt16LE(at + 10), flags: data.readUInt16LE(at + 8), local: data.readUInt32LE(at + 42) });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

// Extra fields that rename a part (Info-ZIP Unicode Path, 0x7075): JSZip uses the name in it,
// which this walk would not check, so a part could hide from the checks under another name.
const RENAMING_FIELDS = new Set([0x7075]);
function checkExtra(data, from, length, fail) {
  let at = from;
  const end = from + length;
  if (end > data.length) fail('The file is not a valid Office document (a damaged zip archive).');
  while (at + 4 <= end) {
    const id = data.readUInt16LE(at);
    const size = data.readUInt16LE(at + 2);
    if (RENAMING_FIELDS.has(id)) fail('The file renames a part in a zip extra field; it was not opened.');
    at += 4 + size;
  }
}

/**
 * Checks a zip before any library opens it: every part is unpacked here, with a hard limit at the
 * size its directory entry declares, and must come out exactly that size (a part that lies about
 * its size, the core of a zip bomb, is refused before JSZip, ExcelJS or mammoth unpack it in
 * full). Names must be plain relative paths; parts and their total are capped
 * (LIMITS.zipEntries, zipEntryBytes, zipTotalBytes). Returns the entries.
 */
function checkZip(bytes, limits = LIMITS) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const entries = zipEntries(data, limits);
  const refuse = (message) => { throw new DocumentError(message, 'BAD_FILE'); };
  const names = new Set();
  for (const entry of entries) {
    const { name } = entry;
    if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name)
      || name.split('/').some((part) => part === '..' || part === '.')) {
      refuse('The file has a part with an unsafe name; it was not opened.');
    }
    if (names.has(name)) refuse('The file has two parts with the same name; it was not opened.');
    names.add(name);
    if (entry.flags & 0x1) refuse('The file is encrypted; it was not opened.');
    const at = entry.local;
    if (at + 30 > data.length || data.readUInt32LE(at) !== 0x04034b50) refuse('The file is not a valid Office document (a damaged zip archive).');
    const localName = data.readUInt16LE(at + 26);
    const localExtra = data.readUInt16LE(at + 28);
    if (at + 30 + localName + localExtra > data.length) refuse('The file is not a valid Office document (a damaged zip archive).');
    // The local header must name the same part (JSZip reads names from both).
    if (data.toString('utf8', at + 30, at + 30 + localName) !== name) refuse('The file names a part differently in two places; it was not opened.');
    checkExtra(data, at + 30 + localName, localExtra, refuse);
    const start = at + 30 + localName + localExtra;
    if (start + entry.compressed > data.length) refuse('The file is not a valid Office document (a damaged zip archive).');
    const packed = data.subarray(start, start + entry.compressed);
    let size;
    if (entry.method === 0) {
      size = packed.length;
    } else if (entry.method === 8) {
      try {
        // One byte more than declared shows a part that unpacks to more than it says.
        size = zlib.inflateRawSync(packed, { maxOutputLength: entry.size + 1 }).length;
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') size = entry.size + 1;
        else refuse('The file is not a valid Office document (a part cannot be unpacked).');
      }
    } else {
      refuse('The file uses a compression method Office documents do not use; it was not opened.');
    }
    if (size !== entry.size) refuse('A part of the file unpacks to another size than it declares (a zip bomb, or a damaged file); it was not opened.');
  }
  return entries;
}

module.exports = { zipEntries, checkZip };
