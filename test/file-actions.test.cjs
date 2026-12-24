'use strict';
// Files in the window: opening, showing, downloading and previewing only what is really in the
// task's folder, and never running anything (lib/file-actions.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspace } = require('../lib/workspace.cjs');
const { guardAppData } = require('../lib/app-data-guard.cjs');
const { createFileActions, candidates, safeName, nameProblem, runsWhenOpened, previewType } = require('../lib/file-actions.cjs');

const POSIX = process.platform !== 'win32';

function setup(t, options = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-files-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const downloads = path.join(base, 'Downloads');
  const data = path.join(root, 'app-data');
  for (const folder of [root, downloads, data]) fs.mkdirSync(folder);
  const calls = { opened: [], shown: [], trashed: [], dialogs: [], notes: [], drags: [] };
  const answers = { dialog: () => ({ canceled: true }), openPath: '' };
  const window = createWorkspace({ approve: async () => true });
  const ready = window.select(root);
  ready.catch(() => {});
  t.after(() => window.dispose());
  const actions = createFileActions({
    folderOf: async () => root,
    withFolder: async (folder, run) => {
      const session = createWorkspace({ approve: async () => true });
      try {
        await session.select(folder);
        return await run(guardAppData(session, data));
      } finally {
        session.dispose();
      }
    },
    workspace: () => window,
    shell: {
      openPath: async (file) => { calls.opened.push(file); return answers.openPath; },
      showItemInFolder: (file) => { calls.shown.push(file); },
      trashItem: async (file) => { calls.trashed.push(file); fs.rmSync(file, { recursive: true }); },
    },
    saveDialog: async (options) => { calls.dialogs.push(options); return answers.dialog(options); },
    downloads: () => downloads,
    fileIcon: async () => ({ icon: true }),
    notify: (payload) => calls.notes.push(payload),
    ...options,
  });
  const put = (relative, content = relative, mode = 0o644) => {
    const file = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    return file;
  };
  return { base, root, downloads, data, calls, answers, actions, put, ready };
}
const refused = (code) => (error) => { assert.equal(error.code, code, error.message); return true; };

test('a path is understood however a reply writes it, and only inside the folder', () => {
  const mac = (value) => candidates(value, '/Users/me/proj', { platform: 'darwin', home: '/Users/me' });
  assert.deepEqual(mac('./docs/a.pdf'), { tries: ['docs/a.pdf'], outside: false });
  assert.deepEqual(mac('/Users/me/proj/My Report.docx').tries, ['My Report.docx']);
  assert.deepEqual(mac('~/proj/x.png').tries, ['x.png']);
  assert.deepEqual(mac('file:///Users/me/proj/x%20y.txt').tries, ['x y.txt']);
  assert.deepEqual(mac('docs/My%20Report.docx').tries, ['docs/My%20Report.docx', 'docs/My Report.docx']);
  assert.deepEqual(mac('proj/a.txt').tries, ['proj/a.txt', 'a.txt']);
  assert.deepEqual(mac('.').tries, ['']);
  assert.deepEqual(mac('../secret.txt'), { tries: [], outside: true });
  assert.deepEqual(mac('docs/../../secret.txt'), { tries: [], outside: true });
  assert.equal(mac('/etc/passwd').outside, true);
  assert.equal(mac('file://server/share/x').outside, true);
  assert.equal(mac('a\0b').outside, true);
  const win = (value) => candidates(value, 'C:\\Users\\me\\proj', { platform: 'win32', home: 'C:\\Users\\me' });
  assert.deepEqual(win('C:\\Users\\me\\proj\\docs\\a.pdf').tries, ['docs/a.pdf']);
  assert.deepEqual(win('docs\\a.pdf').tries, ['docs/a.pdf']);
  assert.deepEqual(win('/docs/a.pdf').tries, ['docs/a.pdf']);
  assert.deepEqual(win('file:///C:/Users/me/proj/a.pdf').tries, ['a.pdf']);
  assert.deepEqual(win('D:\\a.pdf'), { tries: [], outside: true });
  assert.deepEqual(win('\\\\server\\share\\a.pdf'), { tries: [], outside: true });
});

test('names are made safe on every system', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('C:\\x\\report.docx'), 'report.docx');
  assert.equal(safeName('photo\u202egnp.exe'), 'photognp.exe');
  assert.equal(safeName('con.txt'), '_con.txt');
  assert.equal(safeName('...'), 'file');
  assert.equal(safeName('what? a: name.md'), 'what- a- name.md');
  assert.equal(safeName(`${'x'.repeat(300)}.docx`).length, 120);
  assert.match(safeName(`${'x'.repeat(300)}.docx`), /\.docx$/);
  assert.equal(nameProblem('Plan 2.md'), '');
  for (const bad of ['', ' a', 'a ', 'a.', 'a/b', 'a\\b', 'a:b', '..', 'NUL', 'nul.txt', 'a\nb', undefined]) assert.ok(nameProblem(bad), String(bad));
});

test('anything that would run is never opened', () => {
  for (const name of ['a.app', 'a.command', 'run.sh', 'setup.exe', 'x.lnk', 'book.xlsm', 'letter.docm', 'x.dmg', 'x.vsix', 'x.mobileconfig', 'X.SCR', 'a.jar', 'x.desktop']) {
    assert.equal(runsWhenOpened(name), true, name);
  }
  for (const name of ['a.docx', 'a.pdf', 'a.xlsx', 'a.png', 'a.html', 'a.csv', 'a.zip', 'a.mp4']) assert.equal(runsWhenOpened(name), false, name);
  const stat = (mode) => ({ mode, isFile: () => true });
  assert.equal(runsWhenOpened('tool', stat(0o755), 'linux'), true);
  assert.equal(runsWhenOpened('notes', stat(0o644), 'linux'), false);
  assert.equal(runsWhenOpened('report.docx', stat(0o777), 'darwin'), false, 'every file on a USB stick may run');
  assert.equal(runsWhenOpened('run.sh', stat(0o644), 'linux'), true);
  assert.equal(runsWhenOpened('odd.xyz', stat(0o755), 'linux'), true);
  assert.equal(runsWhenOpened('a.pdf.', null, 'win32'), true);
});

test('previewType knows the pictures, sounds and videos the window shows', () => {
  assert.equal(previewType('A.PNG').mime, 'image/png');
  assert.equal(previewType('a.mp3').kind, 'audio');
  assert.equal(previewType('a.mov').kind, 'video');
  assert.equal(previewType('a.pdf'), null);
  assert.equal(previewType('png'), null);
});

test('Open gives a document to its app, and only shows folders and programs', async (t) => {
  const { actions, calls, answers, put, root } = setup(t);
  const report = put('out/Q3 report.docx');
  put('run.sh');
  assert.equal((await actions.open({ path: 'out/Q3 report.docx' })).opened, true);
  assert.deepEqual(calls.opened, [report]);
  assert.equal((await actions.open({ path: report })).opened, true);
  assert.deepEqual(await actions.open({ path: 'run.sh' }), { opened: false, shown: true, reason: 'program', name: 'run.sh' });
  assert.equal((await actions.open({ path: 'out' })).reason, 'folder');
  if (POSIX) {
    const tool = put('tool');
    fs.chmodSync(tool, 0o755);
    assert.equal((await actions.open({ path: 'tool' })).reason, 'program');
  }
  assert.equal(calls.opened.length, 2);
  assert.ok(calls.shown.includes(path.join(root, 'run.sh')));
  answers.openPath = 'No application knows how to open it';
  await assert.rejects(actions.open({ path: 'out/Q3 report.docx' }), refused('OPEN_FAILED'));
});

test('a file outside the folder, behind a link, private or gone is refused in plain words', async (t) => {
  const { actions, calls, put, base, root, data } = setup(t);
  fs.writeFileSync(path.join(base, 'outside.txt'), 'x');
  put('.env');
  fs.writeFileSync(path.join(data, 'state.json'), '{}');
  for (const run of [actions.open, actions.reveal, actions.saveCopy]) {
    await assert.rejects(run({ path: '../outside.txt' }), refused('OUTSIDE'));
    await assert.rejects(run({ path: path.join(base, 'outside.txt') }), refused('OUTSIDE'));
    await assert.rejects(run({ path: '.env' }), refused('PRIVATE'));
    await assert.rejects(run({ path: 'app-data/state.json' }), refused('PRIVATE'));
    await assert.rejects(run({ path: 'gone.docx' }), (error) => error.code === 'MISSING' && error.message === 'gone.docx was moved or deleted.');
    await assert.rejects(run({ path: '' }), refused('INVALID_PATH'));
    await assert.rejects(run(null), refused('INVALID_PATH'));
  }
  if (POSIX) {
    fs.symlinkSync(path.join(base, 'outside.txt'), path.join(root, 'link.txt'));
    fs.linkSync(path.join(base, 'outside.txt'), path.join(root, 'hard.txt'));
    fs.symlinkSync(base, path.join(root, 'up'));
    await assert.rejects(actions.open({ path: 'link.txt' }), refused('LINK'));
    await assert.rejects(actions.open({ path: 'hard.txt' }), refused('LINK'));
    await assert.rejects(actions.saveCopy({ path: 'up/outside.txt' }), refused('LINK'));
    // A link to a file that is in the folder itself is that file.
    const real = put('real.txt');
    fs.symlinkSync(real, path.join(root, 'same.txt'));
    await actions.open({ path: 'same.txt' });
    assert.deepEqual(calls.opened, [real]);
  } else {
    assert.deepEqual(calls.opened, []);
  }
});

test('Download puts a copy in Downloads in one click and never overwrites', async (t) => {
  const { actions, calls, put, downloads } = setup(t);
  const bytes = Buffer.from([0, 1, 2, 255, 254]);
  const file = put('a b.docx', bytes);
  if (POSIX) fs.chmodSync(file, 0o755);
  const first = await actions.saveCopy({ path: 'a b.docx' });
  const second = await actions.saveCopy({ path: 'a b.docx' });
  assert.equal(first.saved, true);
  assert.equal(first.path, path.join(downloads, 'a b.docx'));
  assert.equal(second.path, path.join(downloads, 'a b (2).docx'));
  assert.deepEqual(fs.readFileSync(second.path), bytes);
  assert.equal(calls.dialogs.length, 0);
  // A copy can never be run by a double click because the original could.
  if (POSIX) assert.equal(fs.statSync(first.path).mode & 0o111, 0);
  await actions.revealSaved({ id: first.id });
  assert.deepEqual(calls.shown, [first.path]);
  await assert.rejects(actions.saveCopy({ path: '.' }), refused('FOLDER'));
});

test('Download asks where when it is told to, or when there is no Downloads folder', async (t) => {
  const { actions, calls, answers, put, downloads, base } = setup(t);
  const file = put('notes.md', 'hello');
  assert.deepEqual(await actions.saveCopy({ path: 'notes.md', ask: true }), { saved: false });
  assert.equal(calls.dialogs[0].defaultPath, path.join(downloads, 'notes.md'));
  // The file itself, chosen again, is left as it is.
  answers.dialog = () => ({ canceled: false, filePath: file });
  assert.equal((await actions.saveCopy({ path: 'notes.md', ask: true })).saved, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
  fs.rmSync(downloads, { recursive: true });
  answers.dialog = () => ({ canceled: false, filePath: path.join(base, 'kept.md') });
  const kept = await actions.saveCopy({ path: 'notes.md' });
  assert.equal(kept.name, 'kept.md');
  assert.equal(fs.readFileSync(path.join(base, 'kept.md'), 'utf8'), 'hello');
});

test('text and bytes are saved where the user says, and opened again by id only', async (t) => {
  const { actions, calls, answers, base, downloads } = setup(t);
  const target = path.join(base, 'saved.md');
  answers.dialog = () => ({ canceled: false, filePath: target });
  const saved = await actions.saveText({ name: '../../My notes.md', text: '# Hi' });
  assert.equal(calls.dialogs[0].defaultPath, path.join(downloads, 'My notes.md'));
  assert.deepEqual(calls.dialogs[0].filters[0].extensions, ['md']);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Hi');
  assert.equal((await actions.openSaved({ id: saved.id })).opened, true);
  await assert.rejects(actions.openSaved({ id: target }), refused('MISSING'));
  await assert.rejects(actions.openSaved({}), refused('MISSING'));
  fs.rmSync(target);
  await assert.rejects(actions.revealSaved({ id: saved.id }), refused('MISSING'));
  // A saved script is only ever shown.
  answers.dialog = () => ({ canceled: false, filePath: path.join(base, 'go.command') });
  const script = await actions.saveBytes({ name: 'go.command', data: Buffer.from('echo').toString('base64') });
  assert.equal((await actions.openSaved({ id: script.id })).reason, 'program');
  assert.deepEqual(calls.opened, [target]);
  await assert.rejects(async () => actions.saveText({ name: 'a.txt', text: 5 }), refused('INVALID_CONTENT'));
  await assert.rejects(async () => actions.saveBytes({ name: 'a', data: 'not base64!' }), refused('INVALID_CONTENT'));
  // What has to be made first is made only once there is a place for it.
  answers.dialog = () => ({ canceled: true });
  let made = 0;
  assert.deepEqual(await actions.saveData('a.pdf', () => { made += 1; return 'x'; }), { saved: false });
  assert.equal(made, 0);
});

test('info says what each file is, and never fails for one of them', async (t) => {
  const { actions, put, root } = setup(t);
  put('a.png', 'png');
  put('b.docx', '12345');
  put('tool.sh');
  const plain = await actions.info({ paths: ['a.png', 'b.docx', 'gone.pdf', '../x', 'tool.sh', '.'] });
  assert.equal(plain.root, root);
  const [a, b, gone, out, tool, folder] = plain.files;
  assert.equal(a.exists, true);
  assert.equal(a.preview, undefined);
  assert.equal(b.size, 5);
  assert.equal(b.runs, false);
  assert.deepEqual([gone.exists, gone.reason], [false, 'MISSING']);
  assert.deepEqual([out.exists, out.reason], [false, 'OUTSIDE']);
  assert.equal(tool.runs, true);
  assert.equal(folder.type, 'directory');
  const [shown] = (await actions.info({ paths: ['a.png'], preview: true })).files;
  assert.match(shown.preview.url, /^scalemax-media:\/\/f-[0-9a-f]{32}\/\?v=/);
  await assert.rejects(actions.info({ paths: 'a.png' }), refused('INVALID_PATH'));
  await assert.rejects(actions.info({ paths: Array(101).fill('a') }), refused('INVALID_PATH'));
});

test('a preview address serves that one file, in parts too, and stops when it is replaced by a link', async (t) => {
  const { actions, put, base } = setup(t);
  const file = put('pic.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const [item] = (await actions.info({ paths: ['pic.svg'], preview: true })).files;
  const ask = (url, range) => actions.serve(new Request(url, range ? { headers: { range } } : undefined));
  const whole = await ask(item.preview.url);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), 'image/svg+xml');
  assert.match(whole.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(await whole.text(), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const part = await ask(item.preview.url, 'bytes=1-3');
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 1-3/${item.size}`);
  assert.equal(await part.text(), 'svg');
  assert.equal((await ask(item.preview.url, 'bytes=900-')).status, 416);
  assert.equal((await ask(`scalemax-media://f-${'0'.repeat(32)}/`)).status, 404);
  // Generated pictures (m-…) are someone else's.
  assert.equal(ask('scalemax-media://m-0000000000000000/'), null);
  if (POSIX) {
    fs.writeFileSync(path.join(base, 'secret.svg'), 'secret');
    fs.rmSync(file);
    fs.symlinkSync(path.join(base, 'secret.svg'), file);
    assert.equal((await ask(item.preview.url)).status, 404);
  }
});

test('only downloads the window itself started are kept, in Downloads', async (t) => {
  const { actions, calls, downloads } = setup(t);
  const contents = {};
  const start = (url, from = contents) => {
    let prevented = false;
    let done = null;
    let savePath = '';
    actions.download({ preventDefault: () => { prevented = true; } }, {
      getURL: () => url, getFilename: () => '../data.json', getSavePath: () => savePath,
      setSavePath: (value) => { savePath = value; }, once: (_name, run) => { done = run; },
    }, from, contents);
    return { prevented, done, savePath };
  };
  for (const url of ['https://example.com/x.exe', 'http://x/', 'file:///etc/passwd', 'ftp://x/y']) assert.equal(start(url).prevented, true, url);
  assert.equal(start('blob:file:///1', {}).prevented, true);
  fs.writeFileSync(path.join(downloads, 'data.json'), 'old');
  const good = start('blob:file:///1');
  assert.equal(good.prevented, false);
  assert.equal(good.savePath, path.join(downloads, 'data (2).json'));
  good.done({}, 'completed');
  assert.equal(calls.notes[0].saved, true);
  assert.equal(calls.notes[0].name, 'data (2).json');
  start('data:text/plain,x').done({}, 'interrupted');
  assert.deepEqual(calls.notes[1], { saved: false, name: 'data.json' });
});

test('made() finds what a command made for the user, at the time of the reply', async (t) => {
  const { actions, put } = setup(t);
  const at = (file, time) => fs.utimesSync(file, new Date(time), new Date(time));
  const now = Date.now();
  // A file's birth is now on every system; the replies looked at are in the past.
  const old = now - 3_600_000;
  at(put('old.docx'), old - 500_000);
  at(put('slides.pptx'), old);
  at(put('charts/sales.png'), old);
  at(put('dist/app.png'), old);
  at(put('dist/manual.pdf'), old);
  at(put('node_modules/x/logo.png'), old);
  at(put('.hidden/a.pdf'), old);
  at(put('code.js'), old);
  at(put('~$slides.pptx'), old);
  at(put('empty.csv', ''), old);
  const { files, complete } = await actions.made({ windows: [{ since: old - 1000, until: old + 1000 }, { since: 0, until: 1000 }] });
  assert.equal(complete, true);
  assert.deepEqual(files[0].map((item) => item.path).sort(), ['charts/sales.png', 'dist/manual.pdf', 'slides.pptx']);
  assert.deepEqual(files[1], []);
  await assert.rejects(actions.made({ windows: [{ since: 5, until: 1 }] }), refused('INVALID_TIME'));
  // A separate copy made for this message: every file of the project got a new time a moment ago.
  let copied = 0;
  const copy = setup(t, { madeAt: () => copied });
  copy.put('index.pdf');
  await new Promise((resolve) => setTimeout(resolve, 20));
  copied = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 20));
  copy.put('report.docx');
  const made = async () => (await copy.actions.made({ windows: [{ since: now - 60_000, until: Date.now() + 1000 }] })).files[0].map((item) => item.path).sort();
  assert.deepEqual(await made(), ['report.docx']);
  copied = 0;
  assert.deepEqual(await made(), ['index.pdf', 'report.docx'], 'in any other folder');
  await assert.rejects(actions.made({}), refused('INVALID_TIME'));
});

test('the file tree makes, renames and bins files, and never overwrites or leaves the folder', async (t) => {
  const { actions, calls, put, root, ready } = setup(t);
  await ready;
  const { tree } = actions;
  assert.deepEqual(await tree.newFolder({ path: 'Docs' }), { path: 'Docs' });
  assert.deepEqual(await tree.newFile({ path: 'Docs/a.md' }), { path: 'Docs/a.md' });
  await assert.rejects(tree.newFile({ path: 'Docs/a.md' }), refused('EXISTS'));
  await assert.rejects(tree.newFolder({ path: 'Docs' }), refused('EXISTS'));
  put('b.md', 'b');
  await assert.rejects(tree.rename({ from: 'b.md', to: 'Docs/a.md' }), refused('EXISTS'));
  await assert.rejects(tree.rename({ from: 'Docs', to: 'Docs/inner' }), (error) => Boolean(error.code));
  await assert.rejects(tree.rename({ from: 'b.md', to: '../b.md' }), (error) => Boolean(error.code));
  await assert.rejects(tree.rename({ from: 'b.md', to: 'b?.md' }), refused('INVALID_NAME'));
  await assert.rejects(tree.rename({ from: 'b.md', to: '.env' }), refused('PRIVATE'));
  await assert.rejects(tree.rename({ from: 'gone.md', to: 'c.md' }), refused('MISSING'));
  assert.deepEqual(await tree.rename({ from: 'b.md', to: 'Docs/c.md' }), { from: 'b.md', path: 'Docs/c.md', type: 'file' });
  assert.equal(fs.readFileSync(path.join(root, 'Docs', 'c.md'), 'utf8'), 'b');
  // Only the letter case changes.
  await tree.rename({ from: 'Docs', to: 'docs' });
  assert.ok(fs.readdirSync(root).includes('docs'));
  await tree.trash({ path: 'docs/c.md' });
  assert.deepEqual(calls.trashed, [path.join(root, 'docs', 'c.md')]);
  await assert.rejects(tree.trash({ path: '' }), (error) => Boolean(error.code));
  await assert.rejects(tree.trash({ path: '.' }), (error) => Boolean(error.code));
  await assert.rejects(tree.trash({ path: '../Downloads' }), refused('OUTSIDE'));
  assert.equal(calls.trashed.length, 1);
});

test('files dropped onto the tree are copied in, with a new name when there is one already', async (t) => {
  const { actions, put, base, root, ready } = setup(t);
  await ready;
  put('docs/a.txt', 'mine');
  const outside = path.join(base, 'a.txt');
  fs.writeFileSync(outside, 'dropped');
  fs.writeFileSync(path.join(base, '.env'), 'x');
  const result = await actions.tree.drop({ folder: 'docs', sources: [outside, path.join(base, '.env'), path.join(root, 'docs', 'a.txt')] });
  assert.deepEqual(result.added, ['docs/a (2).txt']);
  assert.equal(result.files, 1);
  assert.deepEqual(result.skipped, [{ name: '.env', reason: 'PRIVATE' }, { name: 'a.txt', reason: 'inside' }]);
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'a (2).txt'), 'utf8'), 'dropped');
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'a.txt'), 'utf8'), 'mine');
  await assert.rejects(actions.tree.drop({ folder: '', sources: ['relative.txt'] }), refused('INVALID_DROP'));
  await assert.rejects(actions.tree.drop({ folder: '', sources: [] }), refused('INVALID_DROP'));
});

test('a whole folder dropped onto the tree is copied in, without what is private in it', async (t) => {
  const { actions, put, base, root, ready } = setup(t);
  await ready;
  const from = path.join(base, 'Photos v1.2');
  const write = (relative, content = relative) => {
    const file = path.join(from, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  for (const name of ['a.txt', 'sub/deep/b.bin', '.gitignore', '.env', 'keys/id_rsa', '.git/config', 'node_modules/x/index.js', '.DS_Store']) write(name);
  fs.mkdirSync(path.join(from, 'empty'));
  put('docs/keep.txt');
  const first = await actions.tree.drop({ folder: 'docs', sources: [from] });
  assert.deepEqual(first.added, ['docs/Photos v1.2']);
  assert.deepEqual([first.files, first.left, first.skipped], [3, 2, []]);
  const at = path.join(root, 'docs', 'Photos v1.2');
  assert.equal(fs.readFileSync(path.join(at, 'sub', 'deep', 'b.bin'), 'utf8'), 'sub/deep/b.bin');
  assert.deepEqual(fs.readdirSync(at).sort(), ['.gitignore', 'a.txt', 'empty', 'keys', 'sub']);
  assert.deepEqual(fs.readdirSync(path.join(at, 'keys')), []);
  // Again: beside the first, never over it.
  assert.deepEqual((await actions.tree.drop({ folder: 'docs', sources: [from] })).added, ['docs/Photos v1.2 (2)']);
  // The folder the project is in, the project itself, and a folder of keys.
  fs.mkdirSync(path.join(base, '.ssh'));
  const refusedOnes = await actions.tree.drop({ folder: '', sources: [base, root, path.join(base, '.ssh')] });
  assert.deepEqual(refusedOnes.added, []);
  assert.deepEqual(refusedOnes.skipped.map((item) => item.reason), ['HOLDS_PROJECT', 'inside', 'PRIVATE']);
  if (POSIX) {
    fs.symlinkSync('/etc/hosts', path.join(from, 'hosts'));
    const linked = await actions.tree.drop({ folder: '', sources: [from] });
    assert.equal(linked.left, 3);
    assert.equal(fs.existsSync(path.join(root, 'Photos v1.2', 'hosts')), false, 'no links');
  }
});

test('a file is dragged out only after the same checks', async (t) => {
  const { actions, put } = setup(t);
  const file = put('a.pdf');
  const drags = [];
  const sender = { isDestroyed: () => false, startDrag: (item) => drags.push(item.file) };
  await actions.drag(sender, { path: 'a.pdf' });
  await actions.drag(sender, { path: '../x' });
  assert.deepEqual(drags, [file]);
});
