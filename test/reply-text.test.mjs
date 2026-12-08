import test from 'node:test';
import assert from 'node:assert/strict';
import { dayLabel, friendlyFailure, richHtml, sameDay, scriptLanguage, sourcesOf, speakableText, speechPieces, whatsappText } from '../src/reply-text.mjs';

test('Copy for WhatsApp: its own marks, bullets, and tables as lines', () => {
  assert.equal(whatsappText('# Hello **you**\n\nSome **bold**, *soft*, ~~gone~~ and `code`.\n\n- one\n- two\n  - deep\n- [x] done\n\n1. first\n2. second'),
    '*Hello you*\n\nSome *bold*, _soft_, ~gone~ and `code`.\n\n• one\n• two\n  • deep\n☑ done\n\n1. first\n2. second');
  assert.equal(whatsappText('| A | B |\n|--|--|\n| 1 | **2** |'), '*A* · *B*\n1 · *2*');
  assert.equal(whatsappText('[ScaleMax](https://scalemax.pro/x) and https://a.example/x'), 'ScaleMax (https://scalemax.pro/x) and https://a.example/x');
  assert.equal(whatsappText('```js\nlet a = 1;\n```'), '```let a = 1;```');
});

test('Read aloud: no marks, no code, links as their words', () => {
  assert.equal(speakableText('## Plan\n\nUse **this** [guide](https://x.example/y).\n\n```js\nboom()\n```\n\n- one\n- two'),
    'Plan.\n\nUse this guide.\n\nCode block omitted.\n\none.\ntwo.');
  assert.equal(speakableText('See https://www.example.com/long/path'), 'See example.com');
  const pieces = speechPieces(`${'A sentence that goes on. '.repeat(40)}\n\n***`);
  assert.ok(pieces.every((piece) => piece.length <= 220));
  assert.equal(pieces.join(' ').replace(/\s+/g, ' ').trim(), 'A sentence that goes on. '.repeat(40).trim());
  assert.equal(scriptLanguage('नमस्ते, आप कैसे हैं?'), 'hi');
  assert.equal(scriptLanguage('こんにちは世界'), 'ja');
  assert.equal(scriptLanguage('Hello नमस्ते there my friend'), '');
});

test('the rich copy keeps tables and bold, and nothing in it is live', () => {
  const html = richHtml('**Bold** <img src=x onerror=alert(1)>\n\n| A |\n|--|\n| <b>x</b> |\n\n[bad](javascript:alert(1)) ![p](https://track.example/p.png)');
  assert.match(html, /<b>Bold<\/b>/);
  assert.match(html, /<table[^>]*>.*<th>A<\/th>.*<td>&lt;b&gt;x&lt;\/b&gt;<\/td>/s);
  assert.doesNotMatch(html, /<img|onerror=alert\(1\)>|href="javascript/i);
  assert.doesNotMatch(html, /track\.example/);
});

test('days', () => {
  const now = new Date(2026, 11, 8, 10).getTime();
  const at = (...parts) => new Date(...parts).getTime();
  assert.equal(dayLabel(at(2026, 11, 8, 0, 1), now, 'en-GB'), 'Today');
  assert.equal(dayLabel(at(2026, 11, 7, 23, 59), now, 'en-GB'), 'Yesterday');
  assert.equal(dayLabel(at(2026, 11, 4, 9), now, 'en-GB'), 'Friday');
  assert.match(dayLabel(at(2026, 10, 1, 9), now, 'en-GB'), /Sunday.*1 November$/);
  assert.match(dayLabel(at(2025, 10, 1, 9), now, 'en-GB'), /2025/);
  assert.equal(sameDay(at(2026, 11, 8, 0), at(2026, 11, 8, 23)), true);
});

test('the pages a reply read', () => {
  const page = (title, preview = '', extra = {}) => ({ type: 'tool', server: 'Web', tool: 'open_page', ok: true, title, preview, ...extra });
  assert.deepEqual(sourcesOf([
    page('Read https://www.example.com/a', 'A page https://www.example.com/a words'),
    page('Read https://example.com/b', '', { ok: false }),
    page('Read https://www.example.com/a/'),
    { type: 'tool', server: 'Workspace', tool: 'read_file', ok: true, title: 'Read https://no.example' },
    { type: 'tool', server: 'Agents', tool: 'agent_task', ok: true, title: 'Looked it up', agent: { steps: [page('Read http://two.example/')] } },
    page('Read javascript:alert(1)'),
  ]).map(({ href, host, title }) => [href, host, title]), [
    ['https://www.example.com/a', 'example.com', 'A page'],
    ['http://two.example/', 'two.example', ''],
  ]);
  assert.deepEqual(sourcesOf(null), []);
});

test('what went wrong, in plain words and with what helps', () => {
  const low = friendlyFailure('The reply ended early: HTTP 402: insufficient credits');
  assert.equal(low.action, 'topup');
  assert.match(low.text, /Top up/);
  assert.equal(low.detail, 'HTTP 402: insufficient credits');
  assert.equal(friendlyFailure('The reply ended early: Unauthorized. Check your API key.').action, 'assistant');
  assert.match(friendlyFailure('The reply ended early: fetch failed').text, /internet/);
  assert.match(friendlyFailure('The reply ended early: HTTP 503').text, /busy/);
  assert.match(friendlyFailure('The reply ended early: TypeError: x is undefined at foo (bar.js)').text, /^Something went wrong/);
  // Plain words stay as they are.
  const plain = 'The reply ended early: The folder was moved. Open it again.';
  assert.deepEqual(friendlyFailure(plain), { text: plain, action: '', detail: '' });
});
