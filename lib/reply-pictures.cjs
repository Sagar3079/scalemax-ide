'use strict';

/**
 * A picture a reply shows from the task's own folder ("![chart](out/chart.png)"), as a data:
 * address for the window. The reply only names it: the file must really be inside the folder (links
 * followed), be a picture by its first bytes as well as its name, and not be too big.
 */

const fs = require('fs');
const path = require('path');
const { secretPath } = require('./workspace.cjs');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PATH_CHARS = 1024;

const fail = (code, message) => Object.assign(new Error(message), { code });
const text = (bytes, from, to) => bytes.toString('latin1', from, to);

/** The kind of picture `bytes` are, by what they start with ('' when they are none). */
function pictureType(bytes) {
  if (text(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(text(bytes, 0, 6))) return 'image/gif';
  if (text(bytes, 0, 4) === 'RIFF' && text(bytes, 8, 12) === 'WEBP') return 'image/webp';
  if (/^ftypavi[fs]$/.test(text(bytes, 4, 12))) return 'image/avif';
  if (text(bytes, 0, 2) === 'BM') return 'image/bmp';
  // An <img> draws an SVG and nothing else: no script runs, nothing is loaded.
  if (/^﻿?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(bytes.toString('utf8', 0, 4096))) return 'image/svg+xml';
  return '';
}
const NAMES = {
  'image/png': /\.png$/i, 'image/jpeg': /\.jpe?g$/i, 'image/gif': /\.gif$/i, 'image/webp': /\.webp$/i,
  'image/avif': /\.avif$/i, 'image/bmp': /\.bmp$/i, 'image/svg+xml': /\.svg$/i,
};

/** Reads the picture `name` of `folder`: { url, type, bytes }. */
async function readPicture(folder, name) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw fail('INVALID_FOLDER', 'The picture has no folder.');
  if (typeof name !== 'string' || !name || name.length > MAX_PATH_CHARS || name.includes('\0') || /^(?:\\\\|\/\/)/.test(name)
    || !Object.values(NAMES).some((ending) => ending.test(name))) throw fail('INVALID_PICTURE', 'That is not a picture.');
  let root;
  let real;
  try {
    root = await fs.promises.realpath(folder);
    real = await fs.promises.realpath(path.resolve(root, name));
  } catch {
    throw fail('NOT_FOUND', 'The picture is not there.');
  }
  const inside = path.relative(root, real);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || secretPath(inside.split(path.sep).join('/'))) {
    throw fail('OUTSIDE_FOLDER', 'The picture is not in the task\'s folder.');
  }
  // The file itself, as it was found: not a link put in its place since.
  const handle = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) throw fail('INVALID_PICTURE', 'That is not a picture.');
    if (stat.size > MAX_BYTES) throw fail('TOO_LARGE', 'The picture is too big to show here.');
    const bytes = await handle.readFile();
    const type = bytes.length <= MAX_BYTES ? pictureType(bytes) : '';
    if (!type || !NAMES[type].test(real)) throw fail('INVALID_PICTURE', 'That is not a picture.');
    return { url: `data:${type};base64,${bytes.toString('base64')}`, type, bytes: bytes.length };
  } finally {
    await handle.close();
  }
}

module.exports = { readPicture, pictureType, MAX_BYTES };
