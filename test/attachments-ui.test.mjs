import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMessageFiles, historyMessages, taskHistoryMessages, automaticCompactionPlan, attachmentBudget, estimateTokens,
} from '../src/domain.mjs';
import { readTasks } from '../src/task-fields.mjs';
import { rewindPlan, forkedTask, transcriptMarkdown } from '../src/sessions.mjs';

globalThis.window = globalThis;
globalThis.document = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
const { addFiles, bindAttachments, fileKind, fileSize, fileLine, pasteKind, pastedName, LONG_PASTE } = await import('../src/attachments-ui.js');
const { draftOf, draftsJson, readDrafts, sentDraft } = await import('../src/drafts.js');

const FILE = { id: 'a-0123456789abcdef', name: 'report.pdf', bytes: 2048, read: 9000, facts: '3 pages' };

test('the files of a message are kept as ids, names and sizes only', () => {
  assert.deepEqual(normalizeMessageFiles([FILE, FILE, { id: 'm-0123456789abcdef' }, null, { ...FILE, id: 'a-ffffffffffffffff', name: ' ', bytes: -1, read: 'x', cut: true, text: 'no', path: '/etc' }]), [
    FILE, { id: 'a-ffffffffffffffff', name: 'File', bytes: 0, read: 0, cut: true, facts: '3 pages' },
  ]);
  assert.equal(normalizeMessageFiles(Array.from({ length: 20 }, (_, index) => ({ ...FILE, id: `a-${String(index).padStart(16, '0')}` }))).length, 10);
  assert.deepEqual(normalizeMessageFiles('x'), []);
  const [task] = readTasks([{ id: 't', title: 'T', messages: [{ role: 'user', text: 'x', time: 1, files: [FILE] }, { role: 'assistant', text: 'y', time: 2, files: [FILE] }] }]);
  assert.deepEqual(task.messages[0].files, [FILE]);
  assert.deepEqual(task.messages[1].files, [], 'a reply keeps only files its commands made');
});

test('a folder is one file of a message, and says it is a folder', () => {
  const folder = { id: 'a-00000000000000ff', name: 'notes.txt', bytes: 4096, read: 900, folder: true, facts: '24 files' };
  assert.deepEqual(normalizeMessageFiles([{ ...folder, folder: 'yes' }])[0].folder, undefined);
  assert.deepEqual(normalizeMessageFiles([folder]), [folder]);
  assert.equal(fileLine(folder), 'Folder · 24 files');
  assert.equal(fileLine({ ...folder, cut: true }), 'Folder · 24 files · first part only');
});

test('files go to the model on every turn, with pictures or without, and survive rewind and fork', () => {
  const messages = [
    { role: 'user', text: 'Read it', time: 1, files: [FILE] },
    { role: 'assistant', text: 'Done', time: 2 },
    { role: 'user', text: 'And this', time: 3, images: [{ id: 'm-0123456789abcdef' }], files: [FILE] },
  ];
  assert.deepEqual(historyMessages(messages, { images: true }), [
    { role: 'user', content: 'Read it', files: [FILE.id], fileBytes: 9000 },
    { role: 'assistant', content: 'Done' },
    { role: 'user', content: 'And this', images: ['m-0123456789abcdef'], files: [FILE.id], fileBytes: 9000 },
  ]);
  assert.deepEqual(historyMessages(messages, { pictureNote: true })[2].files, [FILE.id]);
  const task = { id: 't', title: 'T', messages };
  assert.deepEqual(rewindPlan(task, 2).attached, [FILE]);
  assert.deepEqual(forkedTask(task, 2, { id: 'f' }).messages[0].files, [FILE]);
  assert.match(transcriptMarkdown(task), /\*Attached: report\.pdf\*/);
  // Once its message is part of the summary, the model is told the file is no longer sent.
  const compacted = taskHistoryMessages({ messages, compaction: { summary: 'Old talk', through: 1 } });
  assert.match(compacted[0].content, /the user attached report\.pdf in the part summarized here/);
});

test('files count against the model\'s memory, up to the share they may take', () => {
  assert.equal(estimateTokens([{ role: 'user', content: '', fileBytes: 9000 }], '', { fileBytes: 6000 }), 4 + 2000);
  assert.equal(estimateTokens([{ role: 'user', content: '', fileBytes: 9000 }]), 4);
  const budget = attachmentBudget({ contextWindow: 100_000, maxOutputTokens: 8000 });
  assert.ok(budget > 0 && budget / 3 < 50_000);
  assert.ok(attachmentBudget({}) > 100_000);
  assert.ok(attachmentBudget({ contextWindow: 8000, maxOutputTokens: 8000 }) > 0);
  assert.ok(attachmentBudget({ contextWindow: 10_000_000 }) <= 800 * 1024);
  // A file longer than the model's whole memory never stops the message: only its share counts.
  const huge = { id: 't', messages: [{ role: 'user', text: 'x', files: [{ ...FILE, read: 500_000 }] }] };
  assert.equal(automaticCompactionPlan(huge, { contextWindow: 32_000, maxOutputTokens: 4000 }), null);
});

test('a chip says what a file is', () => {
  assert.deepEqual(fileKind('A.PDF'), { kind: 'pdf', label: 'PDF' });
  assert.deepEqual(fileKind('a.csv'), { kind: 'sheet', label: 'CSV' });
  assert.deepEqual(fileKind('a.ts'), { kind: 'code', label: 'TS' });
  assert.deepEqual(fileKind('Makefile'), { kind: 'text', label: 'Text' });
  assert.deepEqual([fileSize(0), fileSize(900), fileSize(2048), fileSize(1024 * 1024), fileSize(1.5 * 1024 * 1024)], ['', '900 B', '2 KB', '1 MB', '1.5 MB']);
  assert.equal(fileLine(FILE), 'PDF · 3 pages');
  assert.equal(fileLine({ name: 'a.txt', bytes: 5000, cut: true }), 'TXT · 5 KB · first part only');
});

test('a paste is files, long text or just text', () => {
  const picture = { name: 'image.png', type: 'image/png' };
  const pdf = { name: 'report.pdf', type: 'application/pdf' };
  const long = 'x'.repeat(LONG_PASTE + 1);
  assert.equal(pasteKind({ text: 'hello' }), '');
  assert.equal(pasteKind({ text: long }), 'long');
  assert.equal(pasteKind({ text: long, plain: true }), '', 'paste as it is');
  assert.equal(pasteKind({ text: long, canAttach: false }), '');
  assert.equal(pasteKind({ files: [picture] }), 'files', 'a screenshot or a picture from a page');
  assert.equal(pasteKind({ files: [pdf], text: 'report.pdf' }), 'files', 'a file copied in the Finder');
  assert.equal(pasteKind({ files: [picture], text: 'image.png' }), 'files');
  assert.equal(pasteKind({ files: [picture], text: 'https://example.com/a.png' }), 'files');
  assert.equal(pasteKind({ files: [picture], text: 'A\tB\n1\t2' }), '', 'cells copied in Excel come with a picture of themselves');
  assert.equal(pastedName([]), 'Pasted text.txt');
  assert.equal(pastedName(['Pasted text.txt', 'Pasted text 2.txt']), 'Pasted text 3.txt');
});

test('each task keeps its own draft, across restarts', () => {
  const map = new Map([
    ['t1', { text: 'half a thought', images: [{ id: 'm-0123456789abcdef' }], files: [{ status: 'ready', file: FILE }, { status: 'error', name: 'x' }], at: 2 }],
    ['t2', { text: '  ', images: [], files: [], at: 3 }],
    ['gone', { text: 'x', images: [], files: [], at: 1 }],
  ]);
  const back = readDrafts(draftsJson(map), new Set(['t1', 't2']));
  assert.deepEqual([...back.keys()], ['t1']);
  assert.equal(back.get('t1').text, 'half a thought');
  assert.deepEqual(back.get('t1').files.map((entry) => [entry.status, entry.file.id]), [['ready', FILE.id]]);
  assert.equal(readDrafts('not json', new Set(['t1'])).size, 0);
  draftOf('b').text = 'Build it';
  // Sent from a task that is no longer on screen: gone from its draft all the same.
  sentDraft({ currentTaskId: 'a' }, 'b', 'Build it');
  assert.equal(draftOf('b').text, '');
});

test('Send waits for a pasted picture from the moment it is pasted', async () => {
  const said = [];
  bindAttachments({ currentTaskId: 'one', showToast() {} }, {
    addPictures: async (files, taskId) => { said.push(`${files.length} in ${taskId}`); }, busy: (taskId, by) => { said.push(`${taskId} ${by}`); },
  });
  const png = { name: 'a.png', type: 'image/png', size: 9 };
  const done = addFiles([png, { ...png, name: 'b.png' }]);
  assert.deepEqual(said, ['2 in one'], 'at once');
  await done;
  // One that has to be converted first holds it meanwhile.
  said.length = 0;
  const converted = addFiles([{ ...png, name: 'c.bmp', type: 'image/bmp' }, png]);
  assert.deepEqual(said, ['one 1']);
  await converted;
  assert.deepEqual(said, ['one 1', '1 in one', 'one -1']);
});

test('a file that is gone from this computer says so in the message, and the message does not go without it', async () => {
  const { filesProblem, holdDraftFiles, isLost, putFiles, readyFiles } = await import('../src/attachments-ui.js');
  const gone = { ...FILE, id: 'a-00000000000000aa', name: 'price-list.txt' };
  const waits = { ...FILE, id: 'a-00000000000000bb', name: 'waits.txt' };
  const asked = [];
  window.scalemaxAPI = { attachments: { hold: async (input) => { asked.push(input.ids); return { ok: true, data: { missing: [gone.id, waits.id] } }; } } };
  putFiles('d', [FILE, gone]);
  assert.equal(filesProblem('d'), '');
  await holdDraftFiles({ tasks: [{ id: 'd', messages: [], queue: [{ id: 'q', text: 'x', files: [waits] }] }] });
  assert.deepEqual(asked[0].filter((id) => [gone.id, waits.id].includes(id)), [gone.id, waits.id], 'the ones in message boxes and the ones that wait');
  assert.equal(filesProblem('d'), '“price-list.txt” is no longer on this computer. Attach it again, or remove it from the message.');
  assert.deepEqual(readyFiles('d').map((file) => file.name), ['report.pdf']);
  assert.equal(draftOf('d').files[1].message, 'It is no longer on this computer. Attach it again to use it.');
  assert.equal(isLost(waits), true);
  // Kept with the draft, so that it still says so after the next start; put back in a box, it does too.
  assert.deepEqual(JSON.parse(draftsJson(new Map([['d', draftOf('d')]])))[0].files.map((file) => file.name), ['report.pdf', 'price-list.txt']);
  putFiles('e', [waits]);
  assert.match(filesProblem('e'), /^“waits\.txt” is no longer/);
  draftOf('e').files = [{ status: 'error', name: 'x.zip', message: 'Broken.' }];
  assert.equal(filesProblem('e'), '“x.zip” could not be read. Remove it from the message, then send.');
  draftOf('e').files = [];
  draftOf('d').files = [];
  delete window.scalemaxAPI;
});
