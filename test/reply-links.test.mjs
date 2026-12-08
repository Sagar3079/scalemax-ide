import test from 'node:test';
import assert from 'node:assert/strict';
import { codePath, filePath, pictureSource } from '../src/reply-links.mjs';
import { mathLetters } from '../src/math.js';
import { renderToString } from '../src/vendor/katex.js';

test('a Markdown link to a file: its path and line', () => {
  assert.deepEqual(filePath('src/app.js'), { path: 'src/app.js' });
  assert.deepEqual(filePath('./docs/My%20notes.md#L12'), { path: './docs/My notes.md', line: 12 });
  assert.deepEqual(filePath('src/app.js:40:2'), { path: 'src/app.js', line: 40 });
  assert.deepEqual(filePath('src/app.js#L3-L9'), { path: 'src/app.js', line: 3 });
  assert.deepEqual(filePath('file:///Users/me/a.txt'), { path: '/Users/me/a.txt' });
  assert.deepEqual(filePath('file:///C:/Users/me/a.txt'), { path: 'C:/Users/me/a.txt' });
  assert.deepEqual(filePath('C:\\work\\a.txt:7'), { path: 'C:\\work\\a.txt', line: 7 });
  assert.deepEqual(filePath('Dockerfile'), { path: 'Dockerfile' });
  assert.deepEqual(filePath('guide.md#setup'), { path: 'guide.md' });
});

test('web addresses, anchors, other machines and other schemes are not files', () => {
  for (const href of ['', '#top', '?q=1', '//host/x.js', '\\\\host\\share\\x.js', 'file://host/share/x.txt', 'javascript:alert(1)', 'data:text/html,x',
    'vscode://file/x', 'mailto:a@b.co', 'example.com', 'www.example.com/a.html', 'docs.example.com/a.html', 'here', '~/x/y.txt', 'a\u0000b.txt', 'x'.repeat(2000), null]) {
    assert.equal(filePath(href), null, String(href).slice(0, 40));
  }
});

test('code that is clearly a project file', () => {
  assert.deepEqual(codePath('src/app.js:12'), { path: 'src/app.js', line: 12 });
  for (const path of ['src/app.js', 'package.json', './a/b.ts', '.gitignore', 'app/[id]/page.tsx', 'index.html', 'report.pdf', 'C:\\x\\y.txt']) {
    assert.deepEqual(codePath(path), { path });
  }
});

test('code that only looks like a file', () => {
  for (const code of ['Node.js', 'next.js', 'res.json', 'console.log', 'and/or', 'a/b/c', '.js', 'v1.2.3', '1/2.5', 'image/svg+xml', 'example.com/a.html',
    'src/**/*.js', 'foo(bar).js', 'npm test', 'https://x.dev/a.js', 'git@host:x/y.js', 'README', 'obj.value', 'self.name', '--out=a.js']) {
    assert.equal(codePath(code), null, code);
  }
});

test('where a picture is', () => {
  assert.deepEqual(pictureSource('https://www.example.com/a.png'), { kind: 'web', host: 'example.com', href: 'https://www.example.com/a.png' });
  assert.deepEqual(pictureSource('scalemax-media://m-0123456789abcdef/'), { kind: 'media', id: 'm-0123456789abcdef' });
  assert.deepEqual(pictureSource('out/chart.png'), { kind: 'file', path: 'out/chart.png' });
  for (const src of ['javascript:alert(1)', 'data:image/png;base64,AAAA', '//host/a.png', '', undefined]) assert.equal(pictureSource(src), null);
});

test('the alphabets of maths as characters Chromium can draw', () => {
  assert.equal(mathLetters('RNx1', 'double-struck'), 'ℝℕ𝕩𝟙');
  assert.equal(mathLetters('LA', 'script'), 'ℒ𝒜');
  assert.equal(mathLetters('xα1+', 'bold'), '𝐱𝛂𝟏+');
  assert.equal(mathLetters('x', 'normal'), 'x');
});

test('the maths reader is the pinned one: MathML only, errors are thrown', () => {
  const html = renderToString('\\frac{a}{b}', { output: 'mathml', throwOnError: true });
  assert.match(html, /<mfrac>/);
  assert.doesNotMatch(html, /katex-html|style=/);
  assert.throws(() => renderToString('\\frac{a', { output: 'mathml', throwOnError: true }));
});
