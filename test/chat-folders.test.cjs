'use strict';
// Whose folder a request of the window works in (lib/chat-folders.cjs): checked where the work is
// done, with real folders on disk and real commands.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createChatFolders } = require('../lib/chat-folders.cjs');
const { createFileFinder } = require('../lib/file-find.cjs');
const { createWorkspace } = require('../lib/workspace.cjs');

const said = { role: 'user', text: 'hi' };
const windows = process.platform === 'win32';

function setup(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-own-')));
  const make = (name, files = {}) => {
    const folder = path.join(home, name);
    fs.mkdirSync(folder);
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), content);
    return folder;
  };
  const a = make('shop-a', { 'products.js': 'all' });
  const b = make('shop-b', { 'bread.txt': 'rye' });
  const gone = path.join(home, 'old-project');
  const folder = (value) => ({ name: path.basename(value), path: value });
  const chats = [
    { id: 'in-a', messages: [said], folder: folder(a) },
    { id: 'in-b', messages: [said], folder: folder(b) },
    { id: 'in-gone', messages: [said], folder: folder(gone) },
    { id: 'without', messages: [said] },
    { id: 'new', messages: [], folder: folder(a) },
  ];
  const known = new Set([a, b, gone]);
  const folders = createChatFolders({
    chats: () => chats,
    requireOpened: (value) => { if (!known.has(value)) throw Object.assign(new Error('not opened'), { code: 'FOLDER_NOT_OPENED' }); },
    createSession: () => createWorkspace({ approve: async () => true }),
    createFinder: (session) => createFileFinder({ getWorkspace: () => session }),
  });
  t.after(() => { folders.dispose(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, a, b, gone, chats, folders };
}

const code = (value) => (error) => error?.code === value;

test('a chat works in its own folder and in no other one, whatever the request names', async (t) => {
  const { a, b, folders } = setup(t);
  const own = await folders.session({ folder: a, chat: 'in-a' });
  assert.equal((await own.read('products.js')).content, 'all');
  await assert.rejects(folders.session({ folder: b, chat: 'in-a' }), (error) => error.code === 'OTHER_FOLDER' && /works in "shop-a"\. Nothing was done in "shop-b"/.test(error.message));
  // Not even a command gets that far.
  await assert.rejects(folders.run({ folder: a, chat: 'in-b', command: windows ? 'echo x> made.txt' : 'touch made.txt' }), code('OTHER_FOLDER'));
  assert.deepEqual(fs.readdirSync(a), ['products.js']);
});

test('a folder that is gone runs and lists nothing, and nothing happens in the one used before', async (t) => {
  const { a, gone, folders } = setup(t);
  await folders.session({ folder: a, chat: 'in-a' });
  const missing = (error) => error.code === 'FOLDER_MISSING' && /This chat's folder "old-project" is no longer available\./.test(error.message);
  await assert.rejects(folders.session({ folder: gone, chat: 'in-gone' }), missing);
  await assert.rejects(folders.run({ folder: gone, chat: 'in-gone', command: windows ? 'del products.js' : 'rm products.js' }), missing);
  assert.deepEqual(fs.readdirSync(a), ['products.js']);
});

test('a request says which folder and which chat; a chat without a folder has none', async (t) => {
  const { a, home, folders } = setup(t);
  for (const where of [undefined, null, {}, { chat: 'in-a' }, { folder: '', chat: 'in-a' }]) await assert.rejects(folders.session(where), code('NO_FOLDER'));
  await assert.rejects(folders.session({ folder: a }), code('INVALID_CHAT'));
  await assert.rejects(folders.session({ folder: 'shop-a', chat: 'in-a' }), code('INVALID_FOLDER'));
  await assert.rejects(folders.session({ folder: home, chat: 'new' }), code('FOLDER_NOT_OPENED'));
  await assert.rejects(folders.session({ folder: a, chat: 'without' }), code('NO_FOLDER'), 'not even the one that is open');
});

test('a chat without a message yet may still choose', async (t) => {
  const { b, folders } = setup(t);
  assert.equal((await folders.session({ folder: b, chat: 'new' })).current().path, b);
  assert.equal((await folders.session({ folder: b, chat: 'not-saved-yet' })).current().path, b);
});

test('a folder that was replaced is opened anew; one that went away says so', async (t) => {
  const { a, folders } = setup(t);
  const where = { folder: a, chat: 'in-a' };
  await folders.session(where);
  fs.renameSync(a, `${a}-before`);
  await assert.rejects(folders.session(where), code('FOLDER_MISSING'));
  fs.mkdirSync(a);
  fs.writeFileSync(path.join(a, 'second.txt'), '2');
  assert.deepEqual((await (await folders.session(where)).list('')).entries.map((entry) => entry.name), ['second.txt']);
});

test('a command goes on while other folders are looked at, and keeps what it printed when it is stopped', { skip: windows }, async (t) => {
  const { a, b, folders } = setup(t);
  const slow = folders.run({ id: 'one', folder: a, chat: 'in-a', command: 'echo first; sleep 0.6; echo second' });
  await assert.rejects(folders.run({ id: 'two', folder: a, chat: 'in-a', command: 'echo no' }), code('COMMAND_BUSY'));
  // Another chat is opened, looked at, and runs one of its own.
  await (await folders.session({ folder: b, chat: 'in-b' })).list('');
  assert.equal((await folders.run({ id: 'three', folder: b, chat: 'in-b', command: 'pwd' })).stdout.trim(), b);
  assert.deepEqual(await slow, { stdout: 'first\nsecond\n', stderr: '', output: [['out', 'first\nsecond\n']], exitCode: 0 });

  const stopped = folders.run({ id: 'four', folder: a, chat: 'in-a', command: 'echo printed; sleep 20' }, 7);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(folders.cancel({ id: 'nobody' }), false);
  assert.equal(folders.cancel({ chat: 'in-b' }), false);
  assert.equal(folders.cancel({}), false, 'a stop that names nothing stops nothing');
  assert.equal(folders.cancel({ id: 'four' }), true);
  const { stdout, exitCode, ended } = await stopped;
  assert.deepEqual([stdout, exitCode, ended.code], ['printed\n', null, 'COMMAND_CANCELLED']);

  // Its chat is deleted, or its window went away.
  const chat = folders.run({ id: 'five', folder: a, chat: 'in-a', command: 'sleep 20' }, 7);
  const other = folders.run({ id: 'six', folder: b, chat: 'in-b', command: 'sleep 20' }, 8);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(folders.cancel({ chat: 'in-a' }), true);
  assert.equal((await chat).ended.code, 'COMMAND_CANCELLED');
  assert.equal(folders.stopAll(7), 0, 'the window of the first one has none left');
  assert.equal(folders.stopAll(8), 1);
  await other;
  assert.equal(folders.running(), 0);

  // The folder is removed (a chat's separate copy).
  const last = folders.run({ id: 'seven', folder: a, chat: 'in-a', command: 'sleep 20' }, 7);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual([folders.stopIn(b), folders.stopIn(a)], [0, 1]);
  await last;
});

test('a command of the user has no time limit and may print as much as it likes; what it prints is told as it comes', { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  // The limit of the model's commands, and none for the same command in Terminal.
  const session = createWorkspace({ approve: async () => true, getPermission: () => 'ask' });
  t.after(() => session.dispose());
  await session.select(a);
  await assert.rejects(session.run({ command: 'sleep 1.6; echo by itself', timeoutMs: 1000 }), code('COMMAND_TIMEOUT'));
  assert.equal((await session.run({ command: 'sleep 1.6; echo by itself', timeoutMs: 1000, endless: true })).stdout, 'by itself\n');
  await assert.rejects(session.run({ command: 'yes chair | head -c 3000000' }), code('OUTPUT_LIMIT'));

  const heard = [];
  const running = folders.run({ id: 'shop', folder: a, chat: 'in-a', command: 'echo ready; sleep 0.5; echo oops >&2; sleep 0.3; echo done' }, 7, (output) => heard.push(structuredClone(output)));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(heard, [[['out', 'ready\n']]], 'told while it still runs');
  const { output, exitCode, cut } = await running;
  assert.deepEqual([output, exitCode, cut], [[['out', 'ready\n'], ['err', 'oops\n'], ['out', 'done\n']], 0, undefined], 'in the order it came');

  const lots = await folders.run({ id: 'lots', folder: a, chat: 'in-a', command: 'yes chair | head -c 3000000; echo the end' });
  const words = lots.output.map(([, text]) => text).join('');
  assert.deepEqual([lots.exitCode, lots.cut, lots.ended], [0, true, undefined]);
  assert.ok(words.startsWith('chair\nchair\n') && words.endsWith('chair\nthe end\n') && words.length <= 250_000, 'the end of it is kept');
  assert.ok(lots.stdout.length <= 1024 * 1024 + 65_536 && lots.stdout.endsWith('the end\n'));
});

test('a command that prints without end does not keep the app from answering, and Stop ends it at once', { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  let told = 0;
  const flood = folders.run({ id: 'flood', folder: a, chat: 'in-a', command: 'yes chair' }, 7, (output) => { told = Math.max(told, output.reduce((sum, [, text]) => sum + text.length, 0)); });
  // How late a timer comes: what every other request of the window would wait.
  let late = 0;
  for (let step = 0; step < 40; step += 1) {
    const at = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 25));
    late = Math.max(late, Date.now() - at - 25);
  }
  assert.ok(late < 400, `${late} ms`);
  assert.ok(told > 0 && told <= 20_000, `${told} characters at once`);
  const at = Date.now();
  folders.cancel({ id: 'flood' });
  assert.equal((await flood).ended.code, 'COMMAND_CANCELLED');
  assert.ok(Date.now() - at < 3000);
});

test('a folder of 1,300 entries: folders first, then names in order, the count, and a search in all of them', async (t) => {
  const { a, folders } = setup(t);
  for (let index = 0; index < 1300; index += 1) fs.writeFileSync(path.join(a, `file-${String(index).padStart(4, '0')}.js`), '');
  fs.mkdirSync(path.join(a, 'zoo'));
  fs.writeFileSync(path.join(a, 'zoo', 'file-1299-copy.js'), '');
  const where = { folder: a, chat: 'in-a' };
  const listing = await (await folders.session(where)).list('');
  assert.equal(listing.entries.length, 1000);
  assert.equal(listing.total, 1302);
  assert.deepEqual(listing.entries.slice(0, 3).map((entry) => entry.name), ['zoo', 'file-0000.js', 'file-0001.js']);
  assert.equal(listing.entries.at(-1).name, 'file-0998.js');
  const finder = await folders.finder(where);
  assert.deepEqual((await finder.search('FILE-1299')).entries, [
    { path: 'file-1299.js', name: 'file-1299.js', type: 'file' }, { path: 'zoo/file-1299-copy.js', name: 'file-1299-copy.js', type: 'file' },
  ]);
  assert.deepEqual((await finder.find('file-1299')).files, ['file-1299.js', 'zoo/file-1299-copy.js']);
  const many = await finder.search('file');
  assert.deepEqual([many.entries.length, many.total, many.complete], [500, 1301, true]);
  assert.deepEqual((await finder.search('zo')).entries, [{ path: 'zoo', name: 'zoo', type: 'directory' }]);
});
