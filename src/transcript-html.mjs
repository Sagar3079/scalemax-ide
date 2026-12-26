/**
 * A conversation as one page to keep, print or send: "Save as PDF" and "Save as web page" in the
 * chat's Export menu. The whole page is one HTML text with its looks inside, no scripts and
 * nothing to load; a picture is written as scalemax-media://<id>/ and main puts the picture itself
 * there before it saves (main.js exportTranscript). What people and models wrote is text: every
 * character that means something in HTML is escaped, and only web and mail links become links.
 * Pure (no DOM, no bridge).
 */
import { parseMarkdown } from './markdown.js';
import { isRecord, normalizeMessageImages, shownWords, stepSummary } from './domain.mjs';
import { fullTaskTitle } from './sessions.mjs';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);

const SAFE_HREF = /^(?:https?:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+)$/i;
const MEDIA_ID = /^m-[a-f0-9]{16}$/;

// ---- Markdown ----------------------------------------------------------------------------------

function link(href, inner) {
  return SAFE_HREF.test(href || '') ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${inner}</a>` : inner;
}

function inline(nodes) {
  return (Array.isArray(nodes) ? nodes : []).map((node) => {
    const inner = () => (node.children ? inline(node.children) : escapeHtml(node.text ?? node.tex ?? node.alt ?? ''));
    switch (node.type) {
      case 'text': return escapeHtml(node.text);
      case 'br': return '<br>';
      case 'code':
      case 'math':
      case 'file': return `<code>${inner()}</code>`;
      case 'link': return link(node.href, inner());
      // A picture from the web is never fetched: its name, as a link.
      case 'image': return link(node.src, escapeHtml(node.alt || 'Picture'));
      case 'strong':
      case 'em':
      case 'del': return `<${node.type}>${inner()}</${node.type}>`;
      case 'footref': return `<sup>${escapeHtml(node.id)}</sup>`;
      default: return inner();
    }
  }).join('');
}

function list(block) {
  const tag = block.ordered ? 'ol' : 'ul';
  const start = block.ordered && Number.isSafeInteger(block.start) && block.start !== 1 ? ` start="${block.start}"` : '';
  const items = block.items.map((item) => {
    const box = item.checked === null || item.checked === undefined ? '' : `<span class="box${item.checked ? ' done' : ''}">${item.checked ? '✓' : ''}</span>`;
    const [first, ...rest] = item.blocks;
    const words = first?.type === 'paragraph' ? inline(first.children) : '';
    const body = words ? (block.tight ? box + words : `<p>${box}${words}</p>`) + blocks(rest) : box + blocks(item.blocks);
    return `<li${box ? ' class="task"' : ''}>${body}</li>`;
  });
  return `<${tag}${start}>${items.join('')}</${tag}>`;
}

function table(block) {
  const cell = (tag, children, index) => `<${tag}${['left', 'center', 'right'].includes(block.align?.[index]) ? ` class="${block.align[index]}"` : ''}>${inline(children)}</${tag}>`;
  const row = (tag, cells) => `<tr>${cells.map((children, index) => cell(tag, children, index)).join('')}</tr>`;
  return `<table><thead>${row('th', block.head)}</thead><tbody>${block.rows.map((cells) => row('td', cells)).join('')}</tbody></table>`;
}

function blocks(items) {
  return (Array.isArray(items) ? items : []).map((block) => {
    switch (block.type) {
      case 'heading': {
        // Under the page's own headings (its title, who is speaking).
        const level = Math.min(6, block.level + 2);
        return `<h${level}>${inline(block.children)}</h${level}>`;
      }
      case 'code': return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
      case 'math': return `<pre><code>${escapeHtml(block.tex)}</code></pre>`;
      case 'list': return list(block);
      case 'table': return table(block);
      case 'hr': return '<hr>';
      case 'blockquote': return `<blockquote>${blocks(block.blocks)}</blockquote>`;
      case 'footnote': return `<p class="note"><sup>${escapeHtml(block.id)}</sup> ${inline(block.children)}</p>`;
      default: return `<p>${block.children ? inline(block.children) : escapeHtml(block.text ?? '')}</p>`;
    }
  }).join('\n');
}

/** A reply's Markdown as HTML text. */
export function markdownHtml(text) {
  return blocks(parseMarkdown(String(text ?? '')));
}

// ---- The page ----------------------------------------------------------------------------------

const picture = (id, name) => `<img src="scalemax-media://${id}/" alt="${escapeHtml(name)}">`;

function pictures(message) {
  const items = message.role === 'user'
    ? normalizeMessageImages(message.images).map((item) => picture(item.id, item.name || 'Attached picture'))
    : (Array.isArray(message.media) ? message.media : []).filter((item) => isRecord(item) && MEDIA_ID.test(item.id || ''))
      .map((item) => (item.kind === 'image' ? picture(item.id, 'Picture') : '<p class="note">A video was made here.</p>'));
  return items.length ? `<div class="pictures">${items.join('')}</div>` : '';
}

function dateText(time, options) {
  return Number.isFinite(time) ? new Date(time).toLocaleString('en-GB', options) : '';
}
const DAY = { day: 'numeric', month: 'long', year: 'numeric' };
const MINUTE = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' };

function turn(message) {
  const user = message.role === 'user';
  const when = dateText(message.time, MINUTE);
  const steps = !user && Array.isArray(message.steps) && message.steps.length ? stepSummary(message.steps) : '';
  const words = user ? escapeHtml(shownWords(message).trim()).replace(/\r\n?|\n/g, '<br>') : markdownHtml(message.text);
  const stopped = !user && message.interrupted ? '<p class="note">This reply was not finished.</p>' : '';
  const body = [steps ? `<p class="note">${escapeHtml(steps)}</p>` : '', words ? `<div class="words">${words}</div>` : '', pictures(message), stopped].filter(Boolean).join('\n');
  if (!body) return '';
  return `<section class="${user ? 'you' : 'reply'}">\n<h2>${user ? 'You' : 'ScaleMax'}${when ? `<span>${escapeHtml(when)}</span>` : ''}</h2>\n${body}\n</section>`;
}

const STYLE = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 760px; padding: 48px 28px 72px; background: #fff; color: #1d1b26; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Roboto, "Helvetica Neue", Arial, sans-serif; overflow-wrap: anywhere; }
header { margin-bottom: 32px; padding-bottom: 20px; border-bottom: 3px solid #6d28d9; }
h1 { margin: 0 0 6px; font-size: 26px; line-height: 1.25; }
header p { margin: 0; color: #6b6779; font-size: 13px; }
section { margin: 0 0 28px; }
h2 { display: flex; align-items: baseline; gap: 10px; margin: 0 0 6px; font-size: 13px; font-weight: 650; color: #6d28d9; break-after: avoid; }
h2 span { font-weight: 400; color: #8a8698; font-size: 12px; }
.you .words { padding: 12px 16px; border-radius: 14px; background: #f3effc; }
.you h2 { color: #4b4759; }
.words > :first-child { margin-top: 0; }
.words > :last-child, blockquote > :last-child, li > :last-child { margin-bottom: 0; }
h3, h4, h5, h6 { margin: 22px 0 8px; line-height: 1.3; break-after: avoid; }
h3 { font-size: 19px; } h4 { font-size: 17px; } h5, h6 { font-size: 15px; }
p, ul, ol, blockquote, table, pre { margin: 0 0 12px; }
ul, ol { padding-left: 24px; }
li { margin: 3px 0; }
li.task { list-style: none; margin-left: -22px; }
li ul, li ol { margin-top: 3px; }
.box { display: inline-block; width: 15px; height: 15px; margin-right: 8px; border: 1.5px solid #b9b4c8; border-radius: 4px; font-size: 11px; line-height: 13px; text-align: center; vertical-align: -2px; }
.box.done { border-color: #6d28d9; background: #6d28d9; color: #fff; }
a { color: #5b21b6; }
code { padding: 1px 5px; border-radius: 5px; background: #f4f3f7; font: 0.88em ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
pre { padding: 14px 16px; border: 1px solid #e6e3ee; border-radius: 10px; background: #faf9fc; white-space: pre-wrap; }
pre code { padding: 0; background: none; font-size: 12.5px; line-height: 1.55; }
blockquote { padding: 2px 0 2px 14px; border-left: 3px solid #d9d2ee; color: #4b4759; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { padding: 7px 10px; border: 1px solid #e6e3ee; text-align: left; vertical-align: top; }
th { background: #f7f5fb; }
.right { text-align: right; } .center { text-align: center; }
hr { margin: 20px 0; border: 0; border-top: 1px solid #e6e3ee; }
.note { color: #8a8698; font-size: 13px; }
.pictures { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
.pictures img { max-width: 100%; max-height: 460px; border-radius: 10px; }
@media print {
  body { max-width: none; padding: 0; font-size: 11pt; }
  pre, table, img, blockquote { break-inside: avoid-page; }
  tr { break-inside: avoid; }
}
`;

/** The conversation as one page of HTML text ('' when there is nothing to write). */
export function transcriptHtml(task, { now = Date.now() } = {}) {
  const messages = (Array.isArray(task?.messages) ? task.messages : []).filter((message) => isRecord(message) && typeof message.text === 'string');
  const turns = messages.map(turn).filter(Boolean);
  if (!turns.length) return '';
  const title = escapeHtml(fullTaskTitle(task).replace(/\s+/g, ' '));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>${title}</h1>
<p>${escapeHtml(dateText(now, DAY))} · ${turns.length} ${turns.length === 1 ? 'message' : 'messages'} · ScaleMax</p>
</header>
<main>
${turns.join('\n')}
</main>
</body>
</html>
`;
}
