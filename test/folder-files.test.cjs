'use strict';
// A whole folder: attached to a message (lib/attachments.cjs, lib/documents/archive.cjs), and what
// is never taken out of one (lib/folder-files.cjs). Copied into the project: test/file-actions.test.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { walkFolder } = require('../lib/folder-files.cjs');
const { createAttachments, attachmentChannels, folderRefusal, LIMITS } = require('../lib/attachments.cjs');
const { handle } = require('../lib/documents/parse-child.cjs');
const { readFolder } = require('../lib/documents/archive.cjs');

function setup(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-folder-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = path.join(base, 'Trip plans');
  fs.mkdirSync(folder);
  const put = (relative, content = relative) => {
    const file = path.join(folder, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const jobs = [];
  const runParse = async (job) => {
    jobs.push(job);
    const answer = await handle(job);
    if (!answer.ok) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
    return answer.result;
  };
  const secret = path.join(base, 'data');
  const attachments = createAttachments({ dir: path.join(base, 'kept'), runParse, blocked: (absolute) => absolute === secret });
  return { base, folder, put, jobs, attachments, secret };
}
const refused = (code) => (error) => { assert.equal(error.code, code, error.message); return true; };
const names = (found) => found.files.map((file) => file.name);

test('the files of a folder, nearest the top first, without what tools made', async (t) => {
  const { folder, put } = setup(t);
  for (const name of ['b.txt', 'a.txt', 'deep/er/x.txt', 'deep/c.txt', 'node_modules/pkg/index.js', '.git/config', '.hidden/x.txt', '.DS_Store', 'Thumbs.db', '__pycache__/a.pyc', 'id_rsa', 'server.pem', '.env']) put(name);
  const found = await walkFolder(folder, { maxFiles: 100 });
  assert.deepEqual(names(found), ['a.txt', 'b.txt', 'deep/c.txt', 'deep/er/x.txt']);
  assert.deepEqual(found.folders, ['deep', 'deep/er']);
  assert.equal(found.left, 2, 'the private files');
  assert.equal(found.more, false);
  assert.equal((await walkFolder(folder, { maxFiles: 3 })).more, true);
  assert.deepEqual(names(await walkFolder(folder, { maxFiles: 100, maxDepth: 1 })), ['a.txt', 'b.txt', 'deep/c.txt']);
  assert.deepEqual(names(await walkFolder(folder, { maxFiles: 100, blocked: (absolute) => absolute.endsWith('deep') })), ['a.txt', 'b.txt']);
  if (process.platform !== 'win32') {
    fs.symlinkSync('/etc', path.join(folder, 'etc'));
    fs.symlinkSync('/etc/hosts', path.join(folder, 'hosts'));
    fs.symlinkSync(folder, path.join(folder, 'round'));
    assert.deepEqual(names(await walkFolder(folder, { maxFiles: 100 })), ['a.txt', 'b.txt', 'deep/c.txt', 'deep/er/x.txt'], 'no links');
  }
  await assert.rejects(walkFolder(path.join(folder, 'gone'), { maxFiles: 10 }));
});

test('a folder is one attachment: the names of its files, and their words', async (t) => {
  const { folder, put, attachments } = setup(t);
  put('notes.txt', 'Pack the sun hat.');
  put('days/monday.md', '# Monday\nBeach.');
  put('beach.jpg', 'not really');
  put('run.sh', 'echo hi');
  put('odd.bin.dat', Buffer.from([0, 1, 2, 3, 0, 0]));
  put('tool', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0]));
  put('.env', 'KEY=very-secret');
  put('credentials.json', 'very-secret');
  const { file } = await attachments.addFolder(folder);
  assert.deepEqual({ ...file, id: '', read: 0, bytes: 0 }, { id: '', name: 'Trip plans', bytes: 0, read: 0, folder: true, facts: '6 files' });
  const { text } = attachments.view(file.id);
  assert.match(text, /^6 files in the folder, 3 read:\n/);
  assert.match(text, /=== notes\.txt ===\nPack the sun hat\./);
  assert.match(text, /=== days\/monday\.md ===\n# Monday/);
  assert.match(text, /- beach\.jpg \(a picture\)/);
  assert.match(text, /- odd\.bin\.dat \(not text\)/);
  assert.match(text, /- tool \(a program\)/);
  assert.doesNotMatch(text, /very-secret|\.env|credentials/);
  assert.equal(attachments.original(file.id), null, 'there is no one file to show');
  const [message] = attachments.withFiles([{ role: 'user', content: 'Plan', files: [file.id] }]);
  assert.match(message.content, /<<<FILE 1: Trip plans \(a folder, .*6 files\)/);
});

test('a folder of pictures goes as pictures', async (t) => {
  const { folder, put, attachments } = setup(t);
  for (let count = 1; count <= 10; count += 1) put(`IMG ${count}.PNG`, 'p');
  const result = await attachments.addFolder(folder);
  assert.deepEqual(result.pictures.map((file) => path.basename(file)), Array.from({ length: 8 }, (_, index) => `IMG ${index + 1}.PNG`));
  assert.equal(result.left, 2);
  const imported = [];
  const channels = attachmentChannels({ attachments, showOpenDialog: async () => ({ canceled: true }), importPicture: (bytes, name) => { imported.push(name); return { id: 'm-0123456789abcdef', name }; } });
  const answer = await channels['attachments:add-folder'](null, { path: folder });
  assert.equal(answer.pictures.length, 8);
  assert.equal(imported[0], 'IMG 1.PNG');
  // With a word beside them it is a folder like any other.
  put('readme.txt');
  assert.equal((await attachments.addFolder(folder)).file.folder, true);
});

test('folders that cannot be attached say why', async (t) => {
  const { base, folder, put, attachments, secret } = setup(t);
  await assert.rejects(attachments.addFolder(folder), refused('EMPTY'));
  await assert.rejects(attachments.addFolder(path.join(base, 'gone')), refused('NOT_FOUND'));
  await assert.rejects(attachments.addFolder(put('a.txt')), refused('NOT_FOUND'));
  fs.mkdirSync(secret);
  await assert.rejects(attachments.addFolder(secret), refused('SECRET_FILE'));
  for (const name of ['.ssh', 'Tool.app']) {
    fs.mkdirSync(path.join(base, name));
    await assert.rejects(attachments.addFolder(path.join(base, name)), (error) => ['SECRET_FILE', 'PROGRAM'].includes(error.code));
  }
  for (let count = 0; count <= LIMITS.folderFiles; count += 1) put(`${count}.txt`, 'x');
  await assert.rejects(attachments.addFolder(folder), refused('TOO_LARGE'));
  assert.equal(folderRefusal('holiday.mp4'), null, 'only a name');
  assert.equal(folderRefusal('Letter.pages').code, 'OLD_DOCUMENT');
});

test('a big folder is read as far as there is room', async (t) => {
  const { put, folder, attachments, jobs } = setup(t);
  for (let count = 0; count < 5; count += 1) put(`${count}.log`, 'line of words\n'.repeat(500_000));
  put('huge.log', Buffer.alloc(LIMITS.folderFileBytes + 1, 65));
  const { file } = await attachments.addFolder(folder);
  assert.equal(file.cut, true);
  assert.ok(file.read <= LIMITS.textBytes);
  assert.ok(jobs[0].bytes.length <= LIMITS.folderBytes);
  const { text } = attachments.view(file.id);
  assert.match(text, /- huge\.log \(too big to read\)/);
  assert.match(text, /- 4\.log \(not read: there was no more room\)/);
});

test('the folder picker, and a folder dropped on the window', async (t) => {
  const { folder, put, attachments } = setup(t);
  put('a.txt');
  const asked = [];
  const channels = attachmentChannels({ attachments, showOpenDialog: async (options) => { asked.push(options); return { canceled: asked.length > 1, filePaths: asked.length > 1 ? [] : [folder] }; }, importPicture: () => null });
  const pick = channels['attachments:pick-folder'];
  const add = channels['attachments:add-folder'];
  const picked = await pick();
  assert.deepEqual(asked[0].properties, ['openDirectory']);
  assert.deepEqual([picked.name, picked.path], ['Trip plans', folder]);
  assert.equal((await add(null, { ticket: picked.ticket })).file.name, 'Trip plans');
  await assert.rejects(add(null, { ticket: picked.ticket }), refused('NOT_FOUND'), 'one use');
  assert.equal(await pick(), null);
  assert.equal((await add(null, { path: folder })).file.name, 'Trip plans');
  for (const bad of [null, {}, { path: 'relative' }, { path: '' }, { path: 3 }]) await assert.rejects(add(null, bad), refused('NOT_FOUND'));
});

test('a folder that arrives cut short is refused', async () => {
  await assert.rejects(readFolder(Buffer.from('abc'), { files: [{ name: 'a.txt', size: 10 }] }), refused('BAD_JOB'));
  await assert.rejects(readFolder(Buffer.alloc(0), { files: [] }), refused('BAD_JOB'));
});
