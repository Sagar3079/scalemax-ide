import test from 'node:test';
import assert from 'node:assert/strict';
import {
  baseName, cardsCoverChanges, extensionOf, fileKind, folderOf, isEditable, normalizeReplyFiles, parseCsv, parseFileTarget,
  repliesToLookUp, replyFiles, showsInWindow, sizeText, wantedFile,
} from '../src/file-kinds.mjs';

test('a file has a kind and a plain name', () => {
  assert.deepEqual(fileKind('out/Report.DOCX'), { kind: 'document', label: 'Word document', ext: 'docx' });
  assert.deepEqual(fileKind('numbers.xlsx'), { kind: 'sheet', label: 'Spreadsheet', ext: 'xlsx' });
  assert.deepEqual(fileKind('src/app.js'), { kind: 'code', label: 'JS file', ext: 'js' });
  assert.deepEqual(fileKind('LICENSE'), { kind: 'code', label: 'File', ext: '' });
  assert.equal(fileKind('constructor').kind, 'code', 'no prototype names');
  assert.equal(fileKind('a.constructor').kind, 'code');
  assert.equal(extensionOf('.env'), '');
  assert.equal(baseName('C:\\Users\\me\\a.txt'), 'a.txt');
  assert.equal(baseName('a/b/'), 'b');
  assert.equal(folderOf('a/b/c.txt'), 'a/b');
  assert.equal(folderOf('c.txt'), '');
  assert.equal(showsInWindow('a.PNG'), true);
  assert.equal(showsInWindow('a.heic'), false);
  for (const path of ['a.js', 'notes.md', 'index.html', 'data.csv', 'logo.svg']) assert.equal(isEditable(path), true, path);
  for (const path of ['a.docx', 'a.png', 'a.zip', 'a.exe']) assert.equal(isEditable(path), false, path);
});

test('sizes in words', () => {
  assert.equal(sizeText(0), '0 bytes');
  assert.equal(sizeText(1), '1 byte');
  assert.equal(sizeText(999), '999 bytes');
  assert.equal(sizeText(1000), '1 KB');
  assert.equal(sizeText(24_300), '24 KB');
  assert.equal(sizeText(999_700), '1 MB');
  assert.equal(sizeText(1_240_000), '1.2 MB');
  assert.equal(sizeText(3_000_000_000), '3 GB');
  assert.equal(sizeText(undefined), '');
  assert.equal(sizeText(-1), '');
});

test('a file as a reply names it, taken apart', () => {
  assert.deepEqual(parseFileTarget('src/app.js'), { path: 'src/app.js' });
  assert.deepEqual(parseFileTarget('src/app.js:12'), { path: 'src/app.js', line: 12 });
  assert.deepEqual(parseFileTarget(' `src/app.js:12:4` '), { path: 'src/app.js', line: 12, column: 4 });
  assert.deepEqual(parseFileTarget('src/app.js:12-20'), { path: 'src/app.js', line: 12 });
  assert.deepEqual(parseFileTarget('src/app.js#L7-L9'), { path: 'src/app.js', line: 7 });
  assert.deepEqual(parseFileTarget('app.ts(3,9)'), { path: 'app.ts', line: 3, column: 9 });
  assert.deepEqual(parseFileTarget('README.md#setup'), { path: 'README.md' });
  assert.deepEqual(parseFileTarget('file:///Users/me/a.js:3'), { path: 'file:///Users/me/a.js', line: 3 });
  assert.deepEqual(parseFileTarget('C:\\work\\a.js:3'), { path: 'C:\\work\\a.js', line: 3 });
  assert.deepEqual(parseFileTarget('report (2).docx'), { path: 'report (2).docx' });
  assert.deepEqual(parseFileTarget('Notes (2)'), { path: 'Notes (2)' });
  for (const value of ['', '   ', null, 4, 'a\0b', 'x'.repeat(5000)]) assert.equal(parseFileTarget(value), null);
});

test('a small CSV reader: quotes, separators, line breaks, limits', () => {
  assert.deepEqual(parseCsv('a,b\n1,2\n'), { rows: [['a', 'b'], ['1', '2']], columns: 2, more: false });
  assert.deepEqual(parseCsv('\uFEFFa;b\r\n"x;1";"say ""hi"""\r\n').rows, [['a', 'b'], ['x;1', 'say "hi"']]);
  assert.deepEqual(parseCsv('a\tb\n1\t2', { ext: 'tsv' }).rows, [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv('a,b\n"two\nlines",2').rows, [['a', 'b'], ['two\nlines', '2']]);
  assert.deepEqual(parseCsv('a,b\n\n1,2\n').rows, [['a', 'b'], ['1', '2']], 'blank lines are left out');
  assert.deepEqual(parseCsv('h\n1\n2\n3\n', { limit: 2 }), { rows: [['h'], ['1']], columns: 1, more: true });
  assert.equal(parseCsv('h\n1\n', { limit: 2 }).more, false);
  assert.equal(parseCsv('a,b,c\n', { columns: 2 }).columns, 2);
  assert.deepEqual(parseCsv(''), { rows: [], columns: 0, more: false });
});

test('which files a person would want', () => {
  for (const path of ['Report.docx', 'out/chart.png', 'a.zip', 'song.mp3', 'deck.pptx', 'a.pdf']) {
    assert.equal(wantedFile(path), true, path);
    assert.equal(wantedFile(path, { coding: true }), true, path);
  }
  assert.equal(wantedFile('notes.md'), true);
  assert.equal(wantedFile('notes.md', { coding: true }), false, 'the changes card has source files');
  assert.equal(wantedFile('index.html', { coding: true, created: false }), false);
  assert.equal(wantedFile('data.csv', { coding: true, created: true }), true);
  for (const path of ['src/app.js', 'run.log', '.cache/a.png', 'node_modules/x/a.png', '', null]) assert.equal(wantedFile(path), false, String(path));
});

const change = (path, extra = {}) => ({ path, kind: 'created', status: 'changed', binary: true, ...extra });

test('a reply\'s cards: what it made and what its commands made, the ones it names first', () => {
  const message = {
    role: 'assistant', text: 'I made deck.pptx and then Report.docx.',
    changes: { id: 'c-1', files: [change('Report.docx'), change('src/app.js', { binary: false }), change('old.pdf', { status: 'undone' }), change('deck.pptx', { status: 'kept' })] },
    files: [{ path: 'chart.png', size: 9 }, { path: 'Report.docx', size: 4 }, { path: 'old.pdf' }],
  };
  assert.deepEqual(replyFiles(message), [
    { path: 'deck.pptx', kind: 'slides', label: 'Slides', ext: 'pptx' },
    { path: 'Report.docx', kind: 'document', label: 'Word document', ext: 'docx', undo: 'c-1' },
    { path: 'chart.png', kind: 'image', label: 'Picture', ext: 'png', size: 9 },
  ]);
  assert.deepEqual(replyFiles({ ...message, role: 'user' }), []);
  assert.deepEqual(replyFiles(null), []);
  const many = { role: 'assistant', text: 'See 3.png', files: Array.from({ length: 12 }, (_, index) => ({ path: `${index}.png` })) };
  assert.deepEqual(replyFiles(many).map((file) => file.path), ['3.png'], 'a pile of pictures nobody names is a job\'s by-product');
});

test('the changes card steps aside only when every change has a card', () => {
  const reply = (files, extra = {}) => ({ role: 'assistant', text: '', changes: { id: 'c', files, ...extra } });
  assert.equal(cardsCoverChanges(reply([change('a.docx')])), true);
  assert.equal(cardsCoverChanges(reply([change('a.docx'), change('a.js', { binary: false })])), false);
  assert.equal(cardsCoverChanges(reply([change('a.docx')], { omitted: 3 })), false);
  assert.equal(cardsCoverChanges(reply([change('a.docx', { untracked: true })])), false, 'it cannot be undone from its card');
  assert.equal(cardsCoverChanges(reply([])), false);
});

test('saved card files are read back with care', () => {
  assert.equal(normalizeReplyFiles(undefined), null, 'never looked for');
  assert.deepEqual(normalizeReplyFiles([]), []);
  assert.deepEqual(normalizeReplyFiles([{ path: 'a.png', size: 3, evil: 1 }, { path: 'a.png' }, { path: '' }, null, 'x', { path: 'b\0' }, { path: 'c', size: -1 }]), [{ path: 'a.png', size: 3 }, { path: 'c' }]);
  assert.equal(normalizeReplyFiles(Array.from({ length: 80 }, (_, index) => ({ path: `${index}` }))).length, 24);
});

test('the replies whose commands may have left files behind', () => {
  const run = { type: 'tool', server: 'Workspace', tool: 'run_command' };
  const messages = [
    { role: 'user', text: 'go', time: 10_000 },
    { role: 'assistant', text: '', time: 20_000, steps: [run] },
    { role: 'assistant', text: '', time: 30_000, steps: [{ type: 'tool', tool: 'read_file' }] },
    { role: 'assistant', text: '', time: 40_000, elapsedMs: 4000, steps: [{ type: 'tool', tool: 'agent', agent: { steps: [run] } }] },
    { role: 'assistant', text: '', time: 50_000, elapsedMs: 4000, steps: [run], files: [] },
  ];
  assert.deepEqual(repliesToLookUp(messages), [
    { message: messages[3], since: 34_000, until: 43_000 },
    { message: messages[1], since: 8000, until: 23_000 },
  ]);
  assert.deepEqual(repliesToLookUp(null), []);
});
