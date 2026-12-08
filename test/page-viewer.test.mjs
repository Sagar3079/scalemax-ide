// The viewer of documents and web pages: numbers and formulas of a sheet (src/frames/), what the
// window opens in it (src/page-viewer.js), and the files a page of a reply needs (src/reply-tools.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCell, isDateFormat } from '../src/frames/number-format.js';
import { createCalculator, area, Fault, Unknown } from '../src/frames/formulas.js';

globalThis.window = globalThis;
globalThis.document = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, documentElement: { dataset: {} } };
const { canView } = await import('../src/page-viewer.js');
const { previewMode } = await import('../src/workspace-preview.js');
const { dropWords } = await import('../src/workspace-files.js');
const { pageFiles } = await import('../src/reply-tools.js');

test('a cell shows its number the way the sheet says', () => {
  const shown = (value, code) => formatCell(value, code).text;
  assert.equal(shown(1234.5, '#,##0.00'), '1,234.50');
  assert.deepEqual(formatCell(-1234.5, '#,##0.00;[Red]-#,##0.00'), { text: '-1,234.50', colour: '#d00000' });
  assert.equal(shown(0.256, '0.0%'), '25.6%');
  assert.equal(shown(46000, 'yyyy-mm-dd'), '2025-12-09');
  assert.equal(shown(46000.75, 'dd mmm yyyy h:mm AM/PM'), '09 Dec 2025 6:00 PM');
  assert.equal(shown(1.5, '[h]:mm'), '36:00');
  assert.equal(shown(1234567, '0.0,,"M"'), '1.2M');
  assert.equal(shown(5, '0000'), '0005');
  assert.equal(shown(0, '0;-0;"none"'), 'none');
  assert.equal(shown(-5, '0_);(0)'), '(5)');
  assert.equal(shown('word', '@'), 'word');
  assert.equal(shown(0.1 + 0.2, 'General'), '0.3');
  assert.equal(shown(1234.5, '[$€-407] #,##0.00'), '€ 1,234.50');
  assert.deepEqual(['yyyy', 'h:mm', '0.00', '[Red]0', '"day" 0'].map(isDateFormat), [true, true, false, false, false]);
});

test('formulas saved without their result are worked out', () => {
  const cells = {
    A1: { value: 10 }, A2: { value: 20 }, A3: { value: 'apple' }, A4: { value: true }, B1: { formula: 'SUM(A1:A2)' }, B2: { formula: 'B1*2' }, B3: { formula: 'IF(B2>50,"big","small")' },
    B4: { formula: 'B5' }, B5: { formula: 'B4' }, B6: { formula: 'A1/0' }, B7: { formula: 'IFERROR(A1/0,"none")' }, B8: { formula: 'NOSUCHTHING(1)' }, B9: { formula: 'A3&"s "&A1' },
    C1: { formula: 'AVERAGE(A1:A4)' }, C2: { formula: 'COUNTIF(A1:A2,">15")' }, C3: { formula: "Other!A1+'My sheet'!A1" }, C4: { formula: '-A1^2+50%' }, C5: { formula: 'ROUND(A1/3,2)' },
  };
  const book = createCalculator({
    cell: (sheet, row, column) => {
      if (sheet === 'Other') return { value: 1 };
      if (sheet === 'My sheet') return { value: 2 };
      if (sheet !== 'S') throw new Unknown(sheet);
      return cells[`${'ABC'[column]}${row + 1}`] || null;
    },
    rows: () => 10,
    name: () => '',
  });
  const value = (ref) => { const { top, left } = area(ref, 10); return book.valueAt('S', top, left); };
  assert.equal(value('B1'), 30);
  assert.equal(value('B2'), 60);
  assert.equal(value('B3'), 'big');
  assert.equal(value('B7'), 'none');
  assert.equal(value('B9'), 'apples 10');
  assert.equal(value('C1'), 15, 'only numbers count');
  assert.equal(value('C2'), 1);
  assert.equal(value('C3'), 3);
  assert.equal(value('C5'), 3.33);
  assert.equal(value('A9'), null);
  assert.throws(() => value('B4'), Unknown, 'a circle');
  assert.throws(() => value('B6'), (error) => error instanceof Fault && error.message === '#DIV/0!');
  assert.throws(() => value('B8'), Unknown);
  assert.deepEqual(area('B2:$C$9', 10), { top: 1, left: 1, bottom: 8, right: 2 });
  assert.deepEqual(area('A:AA', 10), { top: 0, left: 0, bottom: 9, right: 26 });
});

test('documents and pages open here only in the app', () => {
  assert.equal(canView('a.pdf'), '');
  assert.equal(previewMode('a.html'), '');
  globalThis.scalemaxAPI = { pages: {} };
  assert.deepEqual(['a.pdf', 'b/c.DOCX', 'd.xlsm', 'e.pptx', 'f.html', 'g.txt', 'h.doc'].map(canView), ['pdf', 'word', 'sheet', 'slides', 'page', '', '']);
  assert.deepEqual(['a.html', 'a.htm', 'a.md', 'a.pdf'].map(previewMode), ['page', 'page', 'markdown', '']);
  delete globalThis.scalemaxAPI;
});

test('a page of a reply gets the blocks around it', () => {
  const html = '<link rel="stylesheet" href="./css/style.css?v=2"><link href="https://x.test/a.css"><script src="app.js"></script>';
  const css = { lang: 'css', info: '', text: 'h1 {}' };
  const js = { lang: 'js', info: '', text: 'run()' };
  assert.deepEqual(pageFiles(html, [css, js]), { 'css/style.css': 'h1 {}', 'app.js': 'run()' });
  // By their own names.
  assert.deepEqual(pageFiles(html, [{ ...css, info: 'css title="style.css"' }, { ...js, text: '// other.js\nx' }, js]), {
    'style.css': 'h1 {}', 'css/style.css': 'h1 {}', 'other.js': '// other.js\nx', 'app.js': 'run()',
  });
  // Two that could be meant: neither is guessed.
  assert.deepEqual(pageFiles(html, [js, { ...js, text: 'other()' }]), {});
  assert.deepEqual(pageFiles('<h1>x</h1>', [css, { lang: 'python', info: '', text: 'print()' }]), {});
});

test('what dropping files and folders onto the tree comes to', () => {
  const words = (result) => dropWords({ added: [], skipped: [], files: 0, left: 0, ...result });
  assert.equal(words({ added: ['docs/a.txt'], files: 1 }), 'a.txt is in the folder');
  assert.equal(words({ added: ['a.txt', 'b.txt'], files: 2 }), '2 files are in the folder');
  assert.equal(words({ added: ['photos'], files: 1200 }), 'photos is in the folder');
  assert.equal(words({ added: ['photos'], files: 3, left: 1 }), 'photos is in the folder. One private file or link was left out.');
  assert.equal(words({ added: ['photos'], files: 3, left: 4 }), 'photos is in the folder. 4 private files or links were left out.');
  assert.match(words({ skipped: [{ name: 'home', reason: 'HOLDS_PROJECT' }] }), /holds this one/);
  assert.match(words({ skipped: [{ name: 'x', reason: 'ODD' }] }), /^x could not be copied/);
  assert.match(words({ added: ['a'], files: 1, skipped: [{ name: 'b', reason: 'TOO_BIG' }] }), /^Copied 1 file\. b was left out: That folder is too big/);
  assert.equal(words({ skipped: [{ name: 'a', reason: 'inside' }] }), '');
});
