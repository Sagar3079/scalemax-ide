'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readPicture, pictureType, MAX_BYTES } = require('../lib/reply-pictures.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('a picture is what its first bytes say', () => {
  assert.equal(pictureType(PNG), 'image/png');
  assert.equal(pictureType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(pictureType(Buffer.from('GIF89a..')), 'image/gif');
  assert.equal(pictureType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(pictureType(Buffer.from('<?xml version="1.0"?>\n<svg viewBox="0 0 1 1"></svg>')), 'image/svg+xml');
  for (const other of ['', 'hello', '<html><svg></svg>', '%PDF-1.7', 'MZ']) assert.equal(pictureType(Buffer.from(other)), '', other);
});

test('only a picture that is really inside the task\'s folder is read', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-pictures-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = path.join(base, 'project');
  fs.mkdirSync(path.join(folder, 'out'), { recursive: true });
  fs.mkdirSync(path.join(folder, '.ssh'));
  fs.writeFileSync(path.join(folder, 'out', 'chart.png'), PNG);
  fs.writeFileSync(path.join(folder, '.ssh', 'key.png'), PNG);
  fs.writeFileSync(path.join(folder, 'notes.png'), 'secret words');
  fs.writeFileSync(path.join(folder, 'notes.txt'), PNG);
  fs.writeFileSync(path.join(folder, 'wrong.jpg'), PNG);
  fs.mkdirSync(path.join(folder, 'folder.png'));
  fs.writeFileSync(path.join(base, 'private.png'), PNG);
  fs.writeFileSync(path.join(folder, 'big.png'), Buffer.concat([PNG, Buffer.alloc(MAX_BYTES)]));

  const picture = await readPicture(folder, 'out/chart.png');
  assert.deepEqual(picture, { url: `data:image/png;base64,${PNG.toString('base64')}`, type: 'image/png', bytes: PNG.length });
  assert.equal((await readPicture(folder, './out/../out/chart.png')).bytes, PNG.length);
  assert.equal((await readPicture(folder, path.join(folder, 'out', 'chart.png'))).bytes, PNG.length);

  const refused = async (name, code, where = folder) => assert.rejects(readPicture(where, name), { code }, String(name));
  await refused('../private.png', 'OUTSIDE_FOLDER');
  await refused(path.join(base, 'private.png'), 'OUTSIDE_FOLDER');
  await refused('.ssh/key.png', 'OUTSIDE_FOLDER');
  await refused('notes.png', 'INVALID_PICTURE');
  await refused('notes.txt', 'INVALID_PICTURE');
  await refused('wrong.jpg', 'INVALID_PICTURE');
  await refused('missing.png', 'NOT_FOUND');
  await refused('big.png', 'TOO_LARGE');
  for (const bad of ['', null, 7, 'a\0.png', '//server/share/a.png', '\\\\server\\a.png', 'x'.repeat(2000) + '.png']) await refused(bad, 'INVALID_PICTURE');
  await refused('out/chart.png', 'INVALID_FOLDER', '');
  await refused('out/chart.png', 'INVALID_FOLDER', 'project');
  await assert.rejects(readPicture(folder, 'folder.png'));

  // A link inside the folder that leads out of it is followed, and refused.
  try {
    fs.symlinkSync(path.join(base, 'private.png'), path.join(folder, 'link.png'));
    fs.symlinkSync(path.join(folder, 'out', 'chart.png'), path.join(folder, 'inside.png'));
  } catch {
    return; // Windows without the right to make links
  }
  await refused('link.png', 'OUTSIDE_FOLDER');
  assert.equal((await readPicture(folder, 'inside.png')).bytes, PNG.length);
});
