'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fileNameFor, imageSize, niceName, uniquePath, videoInfo, withExtension } = require('../lib/media-files.cjs');

function png(width, height) {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'latin1');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

// A JPEG's first segments: an Exif one that says how it is turned, a table, then its size.
function jpeg(width, height, orientation = 0) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation) {
    const exif = Buffer.alloc(4 + 6 + 8 + 2 + 12);
    exif.writeUInt16BE(0xffe1, 0);
    exif.writeUInt16BE(exif.length - 2, 2);
    exif.write('Exif\0\0II*\0', 4, 'latin1');
    exif.writeUInt32LE(8, 14);
    exif.writeUInt16LE(1, 18);
    exif.writeUInt16LE(0x0112, 20);
    exif.writeUInt16LE(3, 22);
    exif.writeUInt32LE(1, 24);
    exif.writeUInt16LE(orientation, 28);
    parts.push(exif);
  }
  parts.push(Buffer.from([0xff, 0xdb, 0x00, 0x04, 0x00, 0x00]));
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc2, 0);
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  parts.push(frame);
  return Buffer.concat(parts);
}

function webp(kind, fill) {
  const buffer = Buffer.alloc(40);
  buffer.write('RIFF', 0, 'latin1');
  buffer.write('WEBP', 8, 'latin1');
  buffer.write(kind, 12, 'latin1');
  fill(buffer);
  return buffer;
}

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

function mp4({ width, height, seconds, turned = false }) {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(600, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 600), 16);
  const tkhd = Buffer.alloc(84);
  // The matrix: upright, or turned by 90 degrees.
  tkhd.writeInt32BE(turned ? 0 : 0x10000, 40);
  tkhd.writeInt32BE(turned ? 0x10000 : 0, 44);
  tkhd.writeUInt32BE(width * 65536, 76);
  tkhd.writeUInt32BE(height * 65536, 80);
  // The sound's track comes first and has no size.
  return Buffer.concat([
    box('ftyp', Buffer.from('mp42')), box('mdat', Buffer.alloc(50)),
    box('moov', box('mvhd', mvhd), box('trak', box('tkhd', Buffer.alloc(84))), box('trak', box('tkhd', tkhd))),
  ]);
}

test('the size of a picture, as it is shown', () => {
  assert.deepEqual(imageSize(png(1024, 1536)), { width: 1024, height: 1536 });
  assert.deepEqual(imageSize(jpeg(4032, 3024)), { width: 4032, height: 3024 });
  // A phone held upright stores the picture on its side.
  assert.deepEqual(imageSize(jpeg(4032, 3024, 6)), { width: 3024, height: 4032 });
  assert.deepEqual(imageSize(jpeg(4032, 3024, 3)), { width: 4032, height: 3024 });
  const gif = Buffer.alloc(13);
  gif.write('GIF89a', 0, 'latin1');
  gif.writeUInt16LE(320, 6);
  gif.writeUInt16LE(200, 8);
  assert.deepEqual(imageSize(gif), { width: 320, height: 200 });
  assert.deepEqual(imageSize(webp('VP8X', (b) => { b.writeUIntLE(1919, 24, 3); b.writeUIntLE(1079, 27, 3); })), { width: 1920, height: 1080 });
  assert.deepEqual(imageSize(webp('VP8L', (b) => { b[20] = 0x2f; b.writeUInt32LE((1023) | (767 << 14), 21); })), { width: 1024, height: 768 });
  assert.deepEqual(imageSize(webp('VP8 ', (b) => { b.writeUInt16LE(640, 26); b.writeUInt16LE(480, 28); })), { width: 640, height: 480 });
});

test('a file that ends too soon, or is no picture, has no size', () => {
  for (const buffer of [Buffer.alloc(0), Buffer.from('hello there, this is text'), png(10, 10).subarray(0, 20), jpeg(10, 10).subarray(0, 8), png(0, 10)]) {
    assert.equal(imageSize(buffer), null);
    assert.equal(videoInfo(buffer), null);
  }
});

test('the size and the length of a video', () => {
  assert.deepEqual(videoInfo(mp4({ width: 1280, height: 720, seconds: 6.04 })), { seconds: 6, width: 1280, height: 720 });
  assert.deepEqual(videoInfo(mp4({ width: 1280, height: 720, seconds: 2, turned: true })), { seconds: 2, width: 720, height: 1280 });
  assert.equal(videoInfo(mp4({ width: 1280, height: 720, seconds: 2 }).subarray(0, 90)), null);
});

test('a name made of words is good on every system', () => {
  assert.equal(niceName('A red fox, in the snow.'), 'A red fox, in the snow');
  assert.equal(niceName('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
  assert.equal(niceName('  ../../etc/passwd'), 'etc passwd');
  assert.equal(niceName('.hidden'), 'hidden');
  assert.equal(niceName('two\nlines\tand\u0000more'), 'two lines and more');
  // Letters nobody sees can make "gnp.exe" look like "exe.png".
  assert.equal(niceName('photo‮gnp.exe'), 'photo gnp.exe');
  assert.equal(niceName('नमस्ते दुनिया 日本'), 'नमस्ते दुनिया 日本');
  for (const name of ['CON', 'nul', 'Com1', 'LPT9']) assert.equal(niceName(name), `${name} file`);
  const long = niceName('A very long description of a castle on a hill with a river and a dragon flying over it at dusk');
  assert.ok(long.length <= 60 && long.startsWith('A very long description of a castle') && !long.endsWith(' '), long);
  // Cut between letters, never inside one.
  assert.equal([...niceName('😀'.repeat(100))].length, 60);
  assert.equal(niceName(''), '');
  assert.equal(niceName(null), '');
  assert.equal(niceName('???'), '');
});

test('the name of a file that leaves the app', () => {
  assert.equal(fileNameFor({ kind: 'image', ext: 'png', prompt: 'A quiet lake' }), 'A quiet lake.png');
  assert.equal(fileNameFor({ kind: 'image', ext: 'jpg', name: 'Holiday.JPEG' }), 'Holiday.jpg');
  // What it says it is may not be what it is.
  assert.equal(fileNameFor({ kind: 'image', ext: 'webp', name: 'photo.png' }), 'photo.webp');
  assert.equal(fileNameFor({ kind: 'video', ext: 'mp4', createdAt: Date.UTC(2026, 0, 2, 3, 4, 5) }), 'ScaleMax video 2026-01-02 03-04-05.mp4');
  assert.equal(fileNameFor({ kind: 'image', ext: 'png', prompt: '???', createdAt: 'yesterday' }, Date.UTC(2026, 0, 2)), 'ScaleMax picture 2026-01-02 00-00-00.png');
  assert.equal(fileNameFor({ kind: 'image', ext: '../x', prompt: 'a' }), 'a.png');
});

test('the right ending, and never over another file', () => {
  assert.equal(withExtension('/d/fox', 'png'), '/d/fox.png');
  assert.equal(withExtension('/d/fox.', 'png'), '/d/fox.png');
  assert.equal(withExtension('/d/fox.PNG', 'png'), '/d/fox.PNG');
  assert.equal(withExtension('/d/fox.jpeg', 'jpg'), '/d/fox.jpeg');
  assert.equal(withExtension('/d/fox.v2', 'png'), '/d/fox.v2.png');
  const there = new Set([path.join('/d', 'fox.png'), path.join('/d', 'fox (2).png')]);
  const exists = (file) => there.has(file);
  assert.equal(uniquePath(path.join('/d', 'fox.png'), exists), path.join('/d', 'fox (3).png'));
  assert.equal(uniquePath(path.join('/d', 'cat.png'), exists), path.join('/d', 'cat.png'));
});
