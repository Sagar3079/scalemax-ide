'use strict';

// Shared pieces of the document tools (lib/document-tools.cjs): the error type, the limits, small
// argument checks and what an image file is (type and size, from its own bytes). Pure: no file
// access and no libraries here.

const { BINARY_LIMIT } = require('../workspace.cjs');

class DocumentError extends Error {
  constructor(message, code = 'DOCUMENT') {
    super(message);
    this.name = 'DocumentError';
    this.code = code;
  }
}

const LIMITS = Object.freeze({
  // A written document, and a document read (lib/workspace.cjs readBinary).
  fileBytes: BINARY_LIMIT,
  // The block model (Word and PDF).
  blocks: 2000,
  textChars: 20_000,
  totalChars: 1_000_000,
  listItems: 1000,
  listDepth: 3,
  tableRows: 2000,
  tableColumns: 50,
  images: 50,
  imageBytes: 10 * 1024 * 1024,
  // Spreadsheets.
  sheets: 50,
  sheetRows: 100_000,
  cells: 200_000,
  updates: 10_000,
  formulaChars: 8192,
  // Presentations.
  slides: 200,
  slideBullets: 40,
  slideTableRows: 30,
  slideTableColumns: 12,
  // Reading.
  readChars: 40_000,
  maxReadChars: 200_000,
  zipEntries: 5000,
  // Unpacked, each part and all parts together (checked by unpacking them, lib/documents/read.cjs).
  zipEntryBytes: 100 * 1024 * 1024,
  zipTotalBytes: 100 * 1024 * 1024,
  pdfPages: 500,
  readMs: 20_000,
  // The text kept of one file for paging through it (lib/document-tools.cjs caches it).
  extractChars: 2_000_000,
  // The separate process or thread that parses a file (lib/documents/isolate.cjs).
  parseMs: 45_000,
  parseHeapMb: 512,
});

/**
 * A library's error message without what it may carry about this computer: absolute paths
 * (a require stack, a file name) are replaced, and the text is cut short.
 */
function cleanMessage(value, max = 160) {
  const message = String(value ?? '').split(/\n\s*Require stack:/)[0].replace(/\s+/g, ' ').trim();
  const cleaned = message
    .replace(/(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\\/][^\s'"`()<>,;:]+)+[\\/]?/g, (match) => (/^[\\/]?[^\\/]*$/.test(match) ? match : '<path>'))
    .slice(0, max);
  return cleaned || 'unknown error';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A string argument: trimmed of nothing, checked for type, length and control characters. */
function text(value, name, { max = LIMITS.textChars, required = false, fallback = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new DocumentError(`"${name}" is required.`);
    return fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value === 'boolean') value = String(value);
  if (typeof value !== 'string') throw new DocumentError(`"${name}" must be text.`);
  if (value.length > max) throw new DocumentError(`"${name}" must be at most ${max} characters.`);
  // Tabs and line breaks are fine; other control characters make invalid XML.
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f￾￿]/g, '');
  if (required && !clean.trim()) throw new DocumentError(`"${name}" must not be empty.`);
  return clean;
}

function oneOf(value, name, choices, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!choices.includes(value)) throw new DocumentError(`"${name}" must be one of ${choices.map((choice) => `"${choice}"`).join(', ')}.`);
  return value;
}

function whole(value, name, { min, max, fallback }) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new DocumentError(`"${name}" must be a whole number from ${min} to ${max}.`);
  return value;
}

function list(value, name, { max, required = true } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new DocumentError(`"${name}" is required.`);
    return [];
  }
  if (!Array.isArray(value)) throw new DocumentError(`"${name}" must be a list.`);
  if (value.length > max) throw new DocumentError(`"${name}" may have at most ${max} entries.`);
  return value;
}

/**
 * A project-relative path for a document tool, with the extension the tool writes or reads.
 * The workspace service checks the rest (no "..", links, secrets).
 */
function documentPath(value, name, extensions) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw new DocumentError(`"${name}" must be a file path inside the folder.`);
  const trimmed = value.trim().replace(/^\.\/+/, '');
  const lower = trimmed.toLowerCase();
  if (!extensions.some((extension) => lower.endsWith(extension))) {
    const names = extensions.join(', ');
    throw new DocumentError(`"${name}" must end in ${names}; this tool ${extensions.length > 1 ? 'reads' : 'writes'} only ${names} files.`, 'WRONG_EXTENSION');
  }
  return trimmed;
}

/** Counts the characters of a document so a huge one is refused before it is built. */
function budget(max = LIMITS.totalChars) {
  let used = 0;
  return (value) => {
    used += value.length;
    if (used > max) throw new DocumentError(`The document has more than ${max} characters of text; split it into several files.`, 'TOO_LARGE');
    return value;
  };
}

/**
 * What an image file is, from its bytes: PNG, JPEG or GIF with its size in pixels. Anything else
 * (SVG, which can hold scripts, WebP, which Word does not take) is refused.
 */
function imageInfo(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const fail = () => { throw new DocumentError('Images must be PNG, JPEG or GIF files.', 'BAD_IMAGE'); };
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a && data.toString('latin1', 12, 16) === 'IHDR') {
    return checked({ type: 'png', mime: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) });
  }
  if (data.length >= 10 && /^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) {
    return checked({ type: 'gif', mime: 'image/gif', width: data.readUInt16LE(6), height: data.readUInt16LE(8) });
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let at = 2;
    while (at + 9 < data.length) {
      if (data[at] !== 0xff) { at += 1; continue; }
      const marker = data[at + 1];
      // Fill bytes, and markers without a length.
      if (marker === 0xff) { at += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      const length = data.readUInt16BE(at + 2);
      // Start of frame (not DHT 0xC4, JPG 0xC8 or DAC 0xCC): height, then width.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return checked({ type: 'jpg', mime: 'image/jpeg', width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) });
      }
      if (length < 2) break;
      at += 2 + length;
    }
  }
  return fail();
}

function checked(info) {
  if (!info.width || !info.height || info.width > 30_000 || info.height > 30_000) throw new DocumentError('The image has no usable size.', 'BAD_IMAGE');
  return info;
}

/** An image scaled to fit `maxWidth` × `maxHeight`, keeping its shape (never larger than `percent`% of the width). */
function fitImage(info, { maxWidth, maxHeight, percent = 100 }) {
  let width = Math.min(info.width, maxWidth * (percent / 100));
  let height = width * (info.height / info.width);
  if (height > maxHeight) {
    height = maxHeight;
    width = height * (info.width / info.height);
  }
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

module.exports = { DocumentError, LIMITS, cleanMessage, isRecord, text, oneOf, whole, list, documentPath, budget, imageInfo, fitImage };
