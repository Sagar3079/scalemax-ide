import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, markdownHtml, transcriptHtml } from '../src/transcript-html.mjs';

const NOW = Date.UTC(2026, 11, 8, 12, 0);

test('what people and models wrote stays text', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  const html = transcriptHtml({
    title: '<img src=x onerror=alert(1)>',
    messages: [
      { role: 'user', text: '<script>alert(1)</script>\nline two', time: NOW },
      { role: 'assistant', text: '<b onclick=x>hi</b> [bad](javascript:alert(1)) [good](https://example.com/?a="b")\n\n```html\n<script src="scalemax-media://m-0123456789abcdef/"></script>\n```', time: NOW },
    ],
  }, { now: NOW });
  assert.doesNotMatch(html, /<script|<img src=x|<b onclick|href="javascript/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;<br>line two/);
  assert.match(html, /<a href="https:\/\/example\.com\/\?a=&quot;b&quot;" rel="noopener noreferrer">good<\/a>/);
  // Only a picture the page itself wrote looks like one to main (main.js exportTranscript).
  assert.doesNotMatch(html, /src="scalemax-media:/);
  assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'/);
});

test('Markdown becomes a page: headings, lists, tables, code', () => {
  assert.equal(markdownHtml('# One\n\ntext **bold** *it* ~~no~~ `code`'), '<h3>One</h3>\n<p>text <strong>bold</strong> <em>it</em> <del>no</del> <code>code</code></p>');
  assert.equal(markdownHtml('3. a\n4. b'), '<ol start="3"><li>a</li><li>b</li></ol>');
  assert.match(markdownHtml('- [x] done\n- [ ] to do'), /<li class="task"><span class="box done">\u2713<\/span>done<\/li><li class="task"><span class="box"><\/span>to do<\/li>/);
  assert.equal(markdownHtml('| a | b |\n|:-:|--:|\n| 1 | 2 |'), '<table><thead><tr><th class="center">a</th><th class="right">b</th></tr></thead><tbody><tr><td class="center">1</td><td class="right">2</td></tr></tbody></table>');
  assert.equal(markdownHtml('> quote'), '<blockquote><p>quote</p></blockquote>');
  assert.equal(markdownHtml('---'), '<hr>');
  assert.equal(markdownHtml(''), '');
});

test('pictures of the conversation are named for main to put in, others are left out', () => {
  const html = transcriptHtml({
    title: 'Pictures',
    messages: [
      { role: 'user', text: 'Make it blue', images: [{ id: 'm-0123456789abcdef', name: 'a "b".png' }, { id: '../../etc' }] },
      { role: 'assistant', text: '', media: [{ id: 'm-fedcba9876543210', kind: 'image' }, { id: 'm-fedcba9876543211', kind: 'video' }, { id: 'nope', kind: 'image' }] },
      { role: 'assistant', text: '   ' },
    ],
  }, { now: NOW });
  assert.deepEqual(html.match(/<img [^>]+>/g), [
    '<img src="scalemax-media://m-0123456789abcdef/" alt="a &quot;b&quot;.png">',
    '<img src="scalemax-media://m-fedcba9876543210/" alt="Picture">',
  ]);
  assert.match(html, /A video was made here\./);
  assert.match(html, /8 December 2026 · 2 messages · ScaleMax/, 'a turn with nothing in it is left out');
});

test('a conversation with nothing in it has no page', () => {
  assert.equal(transcriptHtml({ title: 'x', messages: [] }), '');
  assert.equal(transcriptHtml(null), '');
});
