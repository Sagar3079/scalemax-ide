'use strict';

// Pictures and videos as files: how large they are, what they are called when they leave the app.
// Plain Node, no Electron (lib/media.cjs and lib/media-share.cjs use it).

const fs = require('node:fs');
const path = require('node:path');

const MAX_NAME_CHARS = 60;
// Names Windows keeps for devices, with or without an extension.
const DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

function size(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width < 65536 && height < 65536
    ? { width, height } : null;
}

function jpegSize(buffer) {
  let turned = false;
  let at = 2;
  while (at + 9 < buffer.length) {
    if (buffer[at] !== 0xff) return null;
    const marker = buffer[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { at += 2; continue; }
    const length = buffer.readUInt16BE(at + 2);
    if (length < 2) return null;
    // SOF0-15 without the tables (C4, C8, CC): height and width.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const [height, width] = [buffer.readUInt16BE(at + 5), buffer.readUInt16BE(at + 7)];
      return turned ? size(height, width) : size(width, height);
    }
    if (marker === 0xe1) turned = jpegTurned(buffer.subarray(at + 4, Math.min(buffer.length, at + 2 + length))) || turned;
    at += 2 + length;
  }
  return null;
}

// A phone's photo that is shown on its side (EXIF orientation 5-8): width and height change places.
function jpegTurned(exif) {
  if (exif.length < 20 || exif.toString('latin1', 0, 4) !== 'Exif') return false;
  const tiff = exif.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at) => (at + 2 <= tiff.length ? (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)) : 0);
  const u32 = (at) => (at + 4 <= tiff.length ? (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)) : 0);
  const start = u32(4);
  const count = Math.min(u16(start), 64);
  for (let index = 0; index < count; index += 1) {
    const entry = start + 2 + index * 12;
    if (u16(entry) === 0x0112) return u16(entry + 8) >= 5 && u16(entry + 8) <= 8;
  }
  return false;
}

function webpSize(buffer) {
  const kind = buffer.toString('latin1', 12, 16);
  if (kind === 'VP8X' && buffer.length >= 30) return size(buffer.readUIntLE(24, 3) + 1, buffer.readUIntLE(27, 3) + 1);
  if (kind === 'VP8L' && buffer.length >= 25) {
    const bits = buffer.readUInt32LE(21);
    return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (kind === 'VP8 ' && buffer.length >= 30) return size(buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff);
  return null;
}

/** { width, height } of a PNG, JPEG, WebP or GIF as it is shown, or null. */
function imageSize(buffer) {
  try {
    if (buffer.length >= 24 && buffer[0] === 0x89 && buffer.toString('latin1', 12, 16) === 'IHDR') return size(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
    if (buffer.length > 12 && buffer[0] === 0xff && buffer[1] === 0xd8) return jpegSize(buffer);
    if (buffer.length >= 25 && buffer.toString('latin1', 8, 12) === 'WEBP') return webpSize(buffer);
    if (buffer.length >= 10 && buffer.toString('latin1', 0, 3) === 'GIF') return size(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
  } catch {
    // A file that ends too soon.
  }
  return null;
}

// The boxes of an MP4 between two places: [{ type, start, end }] (start: after the header).
function boxes(buffer, from, to) {
  const found = [];
  let at = from;
  while (at + 8 <= to && found.length < 200) {
    let length = buffer.readUInt32BE(at);
    let head = 8;
    if (length === 1 && at + 16 <= to) {
      length = Number(buffer.readBigUInt64BE(at + 8));
      head = 16;
    } else if (length === 0) length = to - at;
    if (length < head) break;
    found.push({ type: buffer.toString('latin1', at + 4, at + 8), start: at + head, end: Math.min(to, at + length) });
    at += length;
  }
  return found;
}

/** { width, height, seconds } of an MP4 as it is shown (what it does not say is left out), or null. */
function videoInfo(buffer) {
  try {
    const moov = boxes(buffer, 0, buffer.length).find((box) => box.type === 'moov');
    if (!moov) return null;
    const inside = boxes(buffer, moov.start, moov.end);
    const info = {};
    const mvhd = inside.find((box) => box.type === 'mvhd');
    if (mvhd) {
      const long = buffer[mvhd.start] === 1;
      const scale = buffer.readUInt32BE(mvhd.start + (long ? 20 : 12));
      const ticks = long ? Number(buffer.readBigUInt64BE(mvhd.start + 24)) : buffer.readUInt32BE(mvhd.start + 16);
      const seconds = scale ? ticks / scale : 0;
      if (seconds > 0 && seconds < 24 * 3600) info.seconds = Math.round(seconds * 10) / 10;
    }
    for (const trak of inside.filter((box) => box.type === 'trak')) {
      const tkhd = boxes(buffer, trak.start, trak.end).find((box) => box.type === 'tkhd');
      if (!tkhd) continue;
      const at = tkhd.start + (buffer[tkhd.start] === 1 ? 88 : 76);
      const found = size(Math.round(buffer.readUInt32BE(at) / 65536), Math.round(buffer.readUInt32BE(at + 4) / 65536));
      if (!found) continue;
      // Filmed on its side: the matrix before them turns it by 90 degrees.
      const turned = buffer.readInt32BE(at - 36) === 0 && buffer.readInt32BE(at - 32) !== 0;
      Object.assign(info, turned ? { width: found.height, height: found.width } : found);
      break;
    }
    return Object.keys(info).length ? info : null;
  } catch {
    return null;
  }
}

/** Words as a file's name, without its extension: safe on every system, cut at a word. '' for none. */
function niceName(words, max = MAX_NAME_CHARS) {
  const clean = String(words ?? '').normalize('NFC')
    // What a file's name cannot hold, and letters nobody sees (they can make a name look like another).
    .replace(/[\p{C}/\\:*?"<>|]+/gu, ' ').replace(/\s+/g, ' ').trim();
  let letters = [...clean];
  if (letters.length > max) {
    const cut = letters.slice(0, max).join('');
    const space = cut.lastIndexOf(' ');
    letters = [...(space > max * 0.5 ? cut.slice(0, space) : cut)];
  }
  const name = letters.join('').replace(/^[.\s~-]+/, '').replace(/[.,;:\s-]+$/, '');
  return DEVICE_NAMES.test(name) ? `${name} file` : name;
}

/** The name a kept picture or video gets outside the app: what was asked for, or its own name. */
function fileNameFor(meta, now = Date.now()) {
  const ext = /^[a-z0-9]{2,5}$/.test(meta?.ext) ? meta.ext : 'png';
  const own = meta?.name ? String(meta.name).replace(/\.[a-z0-9]{2,5}$/i, '') : '';
  const name = niceName(own || meta?.prompt || '');
  if (name) return `${name}.${ext}`;
  const day = new Date(Number.isSafeInteger(meta?.createdAt) ? meta.createdAt : now).toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-');
  return `ScaleMax ${meta?.kind === 'video' ? 'video' : 'picture'} ${day}.${ext}`;
}

/** `file` ending in `.ext` (a .jpeg is as good as a .jpg); any other ending is kept in the name. */
function withExtension(file, ext) {
  const has = path.extname(file).slice(1).toLowerCase();
  return has === ext || (ext === 'jpg' && has === 'jpeg') ? file : `${file.replace(/\.$/, '')}.${ext}`;
}

/** `file`, or the same with " (2)", " (3)"… when something is there already. */
function uniquePath(file, exists = fs.existsSync) {
  const { dir, name, ext } = path.parse(file);
  for (let number = 1; number < 1000; number += 1) {
    const candidate = number === 1 ? file : path.join(dir, `${name} (${number})${ext}`);
    if (!exists(candidate)) return candidate;
  }
  return path.join(dir, `${name} ${Date.now()}${ext}`);
}

module.exports = { imageSize, videoInfo, niceName, fileNameFor, withExtension, uniquePath };
