import test from 'node:test';
import assert from 'node:assert/strict';
import { cellText, codeFileName, colouredPieces, copyRich, csvOf, tableHtml, tsvOf } from '../src/reply-tools.js';

test('a code block is saved under the name it gives, else by its language', () => {
  assert.equal(codeFileName({ lang: 'js', info: 'js title="src/app.js"', text: 'x' }), 'app.js');
  assert.equal(codeFileName({ lang: '', info: 'src/index.html', text: 'x' }), 'index.html');
  assert.equal(codeFileName({ lang: 'js', info: 'js:lib/a.mjs', text: '' }), 'a.mjs');
  assert.equal(codeFileName({ lang: 'js', text: '// src/tools.js\nexport {}' }), 'tools.js');
  assert.equal(codeFileName({ lang: 'python', text: '# file: main.py\nprint()' }), 'main.py');
  assert.equal(codeFileName({ lang: 'html', text: '<!-- pages/a.html -->\n<p>' }), 'a.html');
  assert.equal(codeFileName({ lang: 'css', text: '/* site.css */' }), 'site.css');
  assert.equal(codeFileName({ lang: 'python', text: '# Read the data from data.csv and plot it\n' }), 'code.py');
  assert.equal(codeFileName({ lang: 'TypeScript', text: 'x' }), 'code.ts');
  assert.equal(codeFileName({ lang: 'html', text: '<p>' }), 'page.html');
  assert.equal(codeFileName({ lang: '', text: '<svg xmlns="x"/>' }), 'picture.svg');
  assert.equal(codeFileName({ lang: 'dockerfile', text: 'FROM x' }), 'Dockerfile');
  assert.equal(codeFileName({ lang: 'whatever', text: 'x' }), 'code.txt');
  assert.equal(codeFileName({ lang: 'js', info: 'js title="../../../etc/x<y>.js"' }), 'code.js');
  assert.equal(codeFileName({ lang: 'js', info: 'js title="../../../etc/x.js"' }), 'x.js');
});

test('a table as CSV: quoted, and never a formula', () => {
  assert.equal(csvOf([['Name', 'Price'], ['A "big", one', '-5.5%'], ['two\nlines', '+3']]), '\ufeffName,Price\r\n"A ""big"", one",-5.5%\r\n"two\nlines",+3\r\n');
  assert.equal(csvOf([['=1+1', '@cmd', '-cmd|x', '-12']]), "\ufeff'=1+1,'@cmd,'-cmd|x,-12\r\n");
});

test('a table for the clipboard: cells for a spreadsheet, a table for a document', () => {
  assert.equal(tsvOf([['a', 'b\nc'], ['d\te', 'f']]), 'a\tb c\nd e\tf');
  assert.equal(tableHtml([['<b>'], ['x\ny']]), '<table border="1" cellspacing="0" cellpadding="6"><thead><tr><th>&lt;b&gt;</th></tr></thead><tbody><tr><td>x<br>y</td></tr></tbody></table>');
});

test('the words of a table cell', () => {
  const text = (data) => ({ nodeType: 3, data });
  const element = (nodeName, childNodes = [], tex = null) => ({ nodeType: 1, nodeName, childNodes, getAttribute: (name) => (name === 'data-tex' ? tex : null) });
  assert.equal(cellText({ childNodes: [text('a '), element('STRONG', [text('b')]), element('BR'), element('SPAN', [text('drawn')], 'x^2')] }), 'a b\nx^2');
});

test('a line of code in coloured pieces', () => {
  assert.deepEqual(colouredPieces('let a = 1', [[0, 3, 'tok-keyword'], [8, 9, 'tok-number']]), [['let', 'tok-keyword'], [' a = ', ''], ['1', 'tok-number']]);
  assert.deepEqual(colouredPieces('plain', []), [['plain', '']]);
  assert.deepEqual(colouredPieces('', []), []);
});

test('copying falls back to plain text', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const written = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { write: async () => { throw new Error('no'); }, writeText: async (text) => { written.push(text); } } } });
  globalThis.ClipboardItem = class { constructor(items) { this.items = items; } };
  try {
    await copyRich('words', '<p>words</p>');
    assert.deepEqual(written, ['words']);
  } finally {
    delete globalThis.ClipboardItem;
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  }
});
