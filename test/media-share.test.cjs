'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMediaShare } = require('../lib/media-share.cjs');

const ID = 'm-00000000000000a1';
const OTHER = 'm-00000000000000b2';
const VIDEO = 'm-00000000000000c3';

// A fake Electron, a fake media folder and real files under a temporary one.
function share(t, { decodes = true, saveTo = null, folderTo = null, clipboardItem = true, downloads = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalemax-share-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['media', 'downloads', 'out']) fs.mkdirSync(path.join(dir, name));
  const metas = {
    [ID]: { id: ID, kind: 'image', ext: 'png', mime: 'image/png', prompt: 'A red fox', model: 'm', source: 'generated', width: 8, height: 4 },
    [OTHER]: { id: OTHER, kind: 'image', ext: 'webp', mime: 'image/webp', name: 'cat.webp', source: 'upload' },
    [VIDEO]: { id: VIDEO, kind: 'video', ext: 'mp4', mime: 'video/mp4', prompt: 'Waves', model: 'v', source: 'generated' },
  };
  const at = (id) => path.join(dir, 'media', `${id}.${metas[id].ext}`);
  for (const id of Object.keys(metas)) fs.writeFileSync(at(id), `bytes of ${id}`);
  const log = { save: [], pick: [], shown: [], clipboard: [], written: [] };
  const image = (empty) => ({
    isEmpty: () => empty, toPNG: () => Buffer.from('png'), getSize: () => ({ width: 800, height: 400 }),
    resize: (options) => ({ ...image(false), options }),
  });
  const electron = {
    app: { getPath: () => downloads || path.join(dir, 'downloads') },
    dialog: { showSaveDialog: async (...args) => { log.save.push(args.at(-1)); return saveTo ? { canceled: false, filePath: saveTo(dir, args.at(-1)) } : { canceled: true }; } },
    shell: { showItemInFolder: (file) => log.shown.push(file) },
    clipboard: { write: async (items) => { log.clipboard.push(items); }, writeImage: (picture) => { log.written.push(picture); } },
    nativeImage: {
      createFromBuffer: (buffer) => image(!decodes || String(buffer).includes(OTHER)),
      createFromPath: () => image(false), createEmpty: () => image(true),
    },
    ...(clipboardItem ? { ClipboardItem: class { constructor(data) { this.data = data; } } } : {}),
  };
  let token = 0;
  const made = createMediaShare({
    studio: { item: (id) => metas[id] || null, filePath: (id) => (metas[id] && fs.existsSync(at(id)) ? at(id) : null) },
    electron, iconPath: '/icon.png', dragDir: path.join(dir, 'drag'),
    pickFolder: async (options) => { log.pick.push(options); return folderTo ? { canceled: false, filePaths: [folderTo(dir)] } : { canceled: true, filePaths: [] }; },
    randomId: () => `token-${(token += 1)}`,
  });
  return { share: made, dir, log, at };
}

const refused = (code) => (error) => error.code === code;

test('Download: named after what was asked for, in Downloads, with the right ending', async (t) => {
  const { share: media, dir, log } = share(t, { saveTo: (base, options) => options.defaultPath });
  const first = await media.save({ id: ID });
  assert.deepEqual([first.saved, first.name], [true, 'A red fox.png']);
  assert.equal(fs.readFileSync(path.join(dir, 'downloads', 'A red fox.png'), 'utf8'), `bytes of ${ID}`);
  assert.deepEqual(log.save[0].filters, [{ name: 'PNG picture', extensions: ['png'] }]);
  // Again: the second one offers a name of its own instead of asking to replace the first.
  assert.equal((await media.save({ id: ID })).name, 'A red fox (2).png');
  // Show in folder takes the token of a save, and nothing else.
  assert.deepEqual(media.reveal({ id: first.savedId }), { shown: true });
  assert.deepEqual(log.shown, [path.join(dir, 'downloads', 'A red fox.png')]);
  for (const id of ['token-99', path.join(dir, 'downloads', 'A red fox.png'), ID, undefined, 3]) assert.throws(() => media.reveal({ id }), refused('NOT_FOUND'));
  fs.rmSync(path.join(dir, 'downloads', 'A red fox.png'));
  assert.throws(() => media.reveal({ id: first.savedId }), refused('NOT_FOUND'));
  assert.equal(log.shown.length, 1);
});

test('Download: a name typed without an ending gets one and replaces nothing; the folder is remembered', async (t) => {
  const { share: media, dir, log } = share(t, { saveTo: (base) => path.join(base, 'out', 'mine') });
  fs.writeFileSync(path.join(dir, 'out', 'mine.png'), 'kept');
  assert.equal((await media.save({ id: ID })).name, 'mine (2).png');
  assert.equal(fs.readFileSync(path.join(dir, 'out', 'mine.png'), 'utf8'), 'kept');
  await media.save({ id: ID });
  assert.equal(path.dirname(log.save[1].defaultPath), path.join(dir, 'out'));
});

test('Download: cancelled, unknown, deleted, or somewhere that cannot be written', async (t) => {
  const cancelled = share(t);
  assert.deepEqual(await cancelled.share.save({ id: ID }), { saved: false });
  for (const id of ['m-ffffffffffffffff', '../../etc/passwd', '', null]) await assert.rejects(cancelled.share.save({ id }), refused('NOT_FOUND'));
  fs.rmSync(cancelled.at(ID));
  await assert.rejects(cancelled.share.save({ id: ID }), refused('NOT_FOUND'));
  const bad = share(t, { saveTo: (base) => path.join(base, 'no such folder', 'a.png') });
  await assert.rejects(bad.share.save({ id: ID }), (error) => error.code === 'SAVE_FAILED' && /another folder/.test(error.message));
});

test('Download all: into one folder, each under its own name', async (t) => {
  const { share: media, dir, log } = share(t, { folderTo: (base) => path.join(base, 'out') });
  fs.writeFileSync(path.join(dir, 'out', 'A red fox.png'), 'kept');
  const result = await media.saveAll({ ids: [ID, OTHER, ID, 'm-ffffffffffffffff', '../x'] });
  assert.deepEqual([result.saved, result.count, result.folder], [true, 2, 'out']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'out')).sort(), ['A red fox (2).png', 'A red fox.png', 'cat.webp']);
  assert.equal(fs.readFileSync(path.join(dir, 'out', 'A red fox.png'), 'utf8'), 'kept');
  media.reveal({ id: result.savedId });
  assert.deepEqual(log.shown, [path.join(dir, 'out', 'A red fox (2).png')]);
  await assert.rejects(media.saveAll({ ids: ['m-ffffffffffffffff'] }), refused('NOT_FOUND'));
  await assert.rejects(media.saveAll({ ids: 'everything' }), refused('NOT_FOUND'));
  const cancelled = share(t);
  assert.deepEqual(await cancelled.share.saveAll({ ids: [ID] }), { saved: false });
});

test('Copy: as a PNG, on the new clipboard and on the old one', async (t) => {
  const modern = share(t);
  assert.deepEqual(await modern.share.copy({}, { id: ID }), { copied: true });
  const [item] = modern.log.clipboard[0];
  assert.deepEqual(Object.keys(item.data), ['image/png']);
  assert.equal(await item.data['image/png'].text(), 'png');
  const older = share(t, { clipboardItem: false });
  await older.share.copy({}, { id: ID });
  assert.equal(older.log.written.length, 1);
  await assert.rejects(modern.share.copy({}, { id: VIDEO }), refused('UNSUPPORTED'));
  await assert.rejects(modern.share.copy({}, { id: 'm-ffffffffffffffff' }), refused('NOT_FOUND'));
});

test('Copy: a kind only the page can read is copied from where the page shows it', async (t) => {
  const { share: media, log } = share(t);
  const points = [];
  const event = { sender: { getZoomFactor: () => 1.5, copyImageAt: (x, y) => points.push([x, y]) } };
  await media.copy(event, { id: OTHER, at: { x: 100, y: 40.4 } });
  assert.deepEqual(points, [[150, 61]]);
  for (const at of [undefined, null, {}, { x: -1, y: 2 }, { x: '1', y: 2 }, { x: NaN, y: 1 }, { x: 1, y: 1e9 }]) {
    await assert.rejects(media.copy(event, { id: OTHER, at }), refused('UNSUPPORTED'));
  }
  assert.equal(points.length, 1);
  assert.equal(log.clipboard.length, 0);
});

test('Dragging out: a copy with a good name, so whoever gets it cannot touch the app\'s own', (t) => {
  const { share: media, dir, at } = share(t);
  fs.mkdirSync(path.join(dir, 'drag', 'old'), { recursive: true });
  const drags = [];
  const event = { sender: { startDrag: (options) => drags.push(options) } };
  assert.deepEqual(media.drag(event, { id: ID }), { dragging: true });
  assert.equal(drags[0].file, path.join(dir, 'drag', ID, 'A red fox.png'));
  assert.notEqual(drags[0].file, at(ID));
  assert.equal(fs.readFileSync(drags[0].file, 'utf8'), `bytes of ${ID}`);
  assert.deepEqual(drags[0].icon.options, { width: 160 });
  // What the last run left is gone.
  assert.equal(fs.existsSync(path.join(dir, 'drag', 'old')), false);
  // Moved away by the app it was dropped on: there again for the next drag.
  fs.rmSync(drags[0].file);
  media.drag(event, { id: ID });
  assert.ok(fs.existsSync(drags[1].file));
  media.drag(event, { id: VIDEO });
  assert.deepEqual([path.basename(drags[2].file), drags[2].icon.options], ['Waves.mp4', { width: 64 }]);
  for (const id of ['m-ffffffffffffffff', '../media', undefined]) assert.throws(() => media.drag(event, { id }), refused('NOT_FOUND'));
  assert.equal(drags.length, 3);
});

test('What is known about a file, also when it is gone', (t) => {
  const { share: media, at } = share(t);
  assert.deepEqual(media.info({ id: ID }), { id: ID, kind: 'image', mime: 'image/png', model: 'm', source: 'generated', name: null, width: 8, height: 4, exists: true });
  fs.rmSync(at(ID));
  assert.equal(media.info({ id: ID }).exists, false);
  assert.equal(media.info({ id: OTHER }).name, 'cat.webp');
  assert.equal(media.info({ id: 'm-ffffffffffffffff' }), null);
  assert.equal(media.info(null), null);
});
