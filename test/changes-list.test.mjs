// What the side panel's Changes lists (src/changes-list.mjs). The drawn panel is in test/shell-ui.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addedText, canUndo, chatChanges, filesChanged, numberWidth, panelRows, parseGitDiff, undoSteps } from '../src/changes-list.mjs';

const file = (path, added, removed, extra = {}) => ({ path, kind: 'modified', added, removed, status: 'changed', ...extra });
const reply = (id, time, files) => ({ role: 'assistant', text: 'Done.', time, changes: { id, files } });
const CHAT = { id: 't', messages: [
  { role: 'user', text: 'Do it' },
  reply('r1', 10, [file('a.js', 3, 1), file('b.js', 2, 0, { kind: 'created' }), file('kept.js', 1, 0, { status: 'kept' })]),
  { role: 'assistant', text: 'No files here.' },
  reply('r2', 20, [file('a.js', 5, 0), file('gone.js', 1, 0, { status: 'undone' }), file('big.bin', 0, 0, { untracked: true })]),
] };

test('a chat\'s files: one row a file, its numbers together, without what was kept or undone', () => {
  const rows = chatChanges(CHAT);
  assert.deepEqual(rows.map(({ path, kind, added, removed, parts }) => [path, kind, added, removed, parts.map((part) => part.id)]), [
    ['a.js', 'modified', 8, 1, ['r1', 'r2']], ['b.js', 'created', 2, 0, ['r1']], ['big.bin', 'modified', 0, 0, ['r2']],
  ]);
  assert.deepEqual(rows.map(canUndo), [true, true, false], 'a file that was not recorded cannot go back');
  assert.deepEqual(chatChanges(null), []);
  assert.deepEqual(chatChanges({ messages: [null, 3, { changes: {} }] }), []);
});

test('undoing goes back one reply at a time, the newest first', () => {
  assert.deepEqual(undoSteps(chatChanges(CHAT)), [{ id: 'r2', paths: ['a.js'] }, { id: 'r1', paths: ['a.js', 'b.js'] }]);
  // Without times, the order of the chat.
  const still = { messages: [reply('r1', undefined, [file('a', 1, 0)]), reply('r2', undefined, [file('a', 1, 0)])] };
  assert.deepEqual(undoSteps(chatChanges(still)).map((step) => step.id), ['r2', 'r1']);
  assert.deepEqual(undoSteps([]), []);
});

test('in a Git folder: the chat\'s files that are not committed, then the others', () => {
  const chat = chatChanges(CHAT);
  assert.deepEqual(panelRows(chat, null), { chat, other: [] });
  assert.deepEqual(panelRows(chat, { isRepo: false, files: [] }).chat, chat);
  const git = {
    isRepo: true, diff: new Map([['mine.css', { added: 4, removed: 2 }]]),
    files: [{ path: 'a.js', status: ' M' }, { path: 'mine.css', status: ' M' }, { path: 'old.js', status: ' D' }, { path: 'new.js', status: '??' }, { path: 'staged.js', status: 'A ' }],
  };
  const rows = panelRows(chat, git);
  assert.deepEqual(rows.chat.map((entry) => entry.path), ['a.js'], 'b.js was committed meanwhile');
  assert.deepEqual(rows.other.map(({ path, kind, added, removed }) => [path, kind, added, removed]), [
    ['mine.css', 'modified', 4, 2], ['old.js', 'deleted', 0, 0], ['new.js', 'created', 0, 0], ['staged.js', 'created', 0, 0],
  ]);
  // Git names a new folder; the chat's file in it says more.
  const made = chatChanges({ messages: [reply('r', 1, [file('docs/a.md', 1, 0, { kind: 'created' })])] });
  assert.deepEqual(panelRows(made, { isRepo: true, files: [{ path: 'docs', status: '??' }] }), { chat: made, other: [] });
});

test('Git\'s diff: the hunks of every file, whatever its lines and its name look like', () => {
  const text = [
    'diff --git a/src/a.js b/src/a.js', 'index 1..2 100644', '--- a/src/a.js', '+++ b/src/a.js', '@@ -3,3 +3,4 @@ function x() {', ' one', '--- not a head', '+++ nor this', '+two', ' three',
    '@@ -20 +21 @@', '-old', '+new', '\\ No newline at end of file',
    'diff --git a/gone.txt b/gone.txt', 'deleted file mode 100644', '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
    'diff --git a/pic.png b/pic.png', 'index 1..2 100644', 'Binary files a/pic.png and b/pic.png differ',
    'diff --git "a/caf\\303\\251 \\"x\\".md" "b/caf\\303\\251 \\"x\\".md"', '--- "a/caf\\303\\251 \\"x\\".md"', '+++ "b/caf\\303\\251 \\"x\\".md"', '@@ -0,0 +1 @@', '+hi', '',
  ].join('\n');
  const files = parseGitDiff(text);
  assert.deepEqual([...files.keys()], ['src/a.js', 'gone.txt', 'pic.png', 'café "x".md']);
  const a = files.get('src/a.js');
  assert.deepEqual([a.added, a.removed, a.hunks.length], [3, 2, 2]);
  assert.deepEqual(a.hunks[0].lines, [
    { type: ' ', text: 'one', oldLine: 3, newLine: 3 }, { type: '-', text: '-- not a head', oldLine: 4 }, { type: '+', text: '++ nor this', newLine: 4 },
    { type: '+', text: 'two', newLine: 5 }, { type: ' ', text: 'three', oldLine: 5, newLine: 6 },
  ]);
  assert.equal(a.hunks[1].lines.at(-1).noNewline, true);
  assert.deepEqual([files.get('gone.txt').added, files.get('gone.txt').removed], [0, 1]);
  assert.equal(files.get('pic.png').binary, true);
  assert.equal(numberWidth(a.hunks), 2);
  for (const nothing of ['', null, undefined, 'words that are no diff']) assert.equal(parseGitDiff(nothing).size, 0);
});

test('a new file is all added lines; the words count the files', () => {
  const whole = addedText('one\r\ntwo\n');
  assert.deepEqual(whole.hunks[0].lines, [{ type: '+', text: 'one', newLine: 1 }, { type: '+', text: 'two', newLine: 2 }]);
  assert.deepEqual([whole.added, whole.truncated], [2, false]);
  assert.deepEqual(addedText('').hunks, []);
  const long = addedText('x\n'.repeat(5000));
  assert.deepEqual([long.added, long.truncated, long.hunks[0].lines.length], [5000, true, 2000]);
  assert.deepEqual([0, 1, 7].map(filesChanged), ['No changes', '1 file changed', '7 files changed']);
});
