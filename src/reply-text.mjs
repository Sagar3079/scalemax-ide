/**
 * A reply in other words: for WhatsApp, for a voice, for Word and mail, and the small labels around
 * it (days, where it looked things up, what went wrong). Pure functions, no page.
 */
import { parseMarkdown, plainText } from './markdown.js';

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

// ---- WhatsApp ------------------------------------------------------------------------------

// A marker hugs its words, or WhatsApp shows the marker itself: "* bold *" is not bold.
function hug(text, mark) {
  const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return words ? `${before}${mark}${words}${mark}${after}` : text;
}
function whatsappInline(nodes) {
  return nodes.map((node) => {
    if (node.type === 'br') return '\n';
    if (node.type === 'code') return `\`${node.text}\``;
    if (node.type === 'strong') return hug(whatsappInline(node.children), '*');
    if (node.type === 'em') return hug(whatsappInline(node.children), '_');
    if (node.type === 'del') return hug(whatsappInline(node.children), '~');
    if (node.type === 'link') {
      const words = whatsappInline(node.children);
      return words === node.href || !words.trim() ? node.href : `${words} (${node.href})`;
    }
    if (node.type === 'image') return /^https?:/i.test(node.src) ? (node.alt ? `${node.alt} (${node.src})` : node.src) : node.alt;
    if (node.type === 'math') return node.source;
    if (node.type === 'footref') return `[${node.id}]`;
    return node.children ? whatsappInline(node.children) : node.text;
  }).join('');
}
// A heading or a table's head is bold as a whole: no bold inside bold.
const bold = (nodes) => hug(whatsappInline(nodes).replace(/\*/g, ''), '*');
function whatsappList(block, depth) {
  return block.items.map((item, index) => {
    const mark = item.checked === null ? (block.ordered ? `${(block.start ?? 1) + index}.` : '•') : item.checked ? '☑' : '☐';
    const pad = '  '.repeat(depth);
    const [first, ...rest] = item.blocks;
    const inline = first?.type === 'paragraph' ? whatsappInline(first.children) : '';
    const others = (first?.type === 'paragraph' ? rest : item.blocks).map((child) => (child.type === 'list'
      ? whatsappList(child, depth + 1)
      : whatsappBlock(child, depth + 1).split('\n').map((line) => `${pad}  ${line}`).join('\n')));
    return [`${pad}${mark} ${inline.replace(/\n/g, `\n${pad}  `)}`.trimEnd(), ...others].join('\n');
  }).join('\n');
}
function whatsappBlock(block, depth = 0) {
  switch (block.type) {
    case 'heading': return bold(block.children);
    case 'code': return `\`\`\`${block.text}\`\`\``;
    case 'list': return whatsappList(block, depth);
    case 'blockquote': return block.blocks.map((child) => whatsappBlock(child)).join('\n').split('\n').map((line) => `> ${line}`).join('\n');
    case 'hr': return '———';
    case 'table': return [block.head.map(bold).join(' · '), ...block.rows.map((row) => row.map((cell) => whatsappInline(cell).replace(/\n/g, ' ')).join(' · '))].join('\n');
    case 'math': return `$$${block.tex}$$`;
    case 'footnote': return `[${block.id}] ${whatsappInline(block.children)}`;
    default: return whatsappInline(block.children || []);
  }
}
/** A reply as WhatsApp shows it: *bold*, _italic_, bullets, and tables as lines. */
export function whatsappText(markdown) {
  return parseMarkdown(markdown).map((block) => whatsappBlock(block)).join('\n\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

// ---- Read aloud ----------------------------------------------------------------------------

const hostOf = (url) => {
  try { return new URL(url).hostname.replace(/^www\./i, '') || 'link'; } catch { return 'link'; }
};
const withStop = (text) => (!text || /[.!?:;…。！？।]$/.test(text) ? text : `${text}.`);
function spokenInline(nodes) {
  return nodes.map((node) => {
    if (node.type === 'br') return '\n';
    if (node.type === 'link') {
      const words = spokenInline(node.children);
      return words === node.href ? hostOf(node.href) : words;
    }
    if (node.type === 'image') return node.alt;
    if (node.type === 'math') return node.tex;
    if (node.type === 'footref') return '';
    // HTML and entities are text in a reply; nobody wants to hear them.
    const text = node.children ? spokenInline(node.children) : node.text;
    return text.replace(/<\/?[a-z][^<>\n]*>/gi, ' ').replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&');
  }).join('');
}
const spoken = (nodes) => spokenInline(nodes).replace(/[ \t]+/g, ' ').trim();
function spokenBlock(block) {
  switch (block.type) {
    case 'heading': return withStop(spoken(block.children));
    case 'code': return 'Code block omitted.';
    case 'list': return block.items.map((item) => item.blocks.map((child, index) => (index === 0 && child.type === 'paragraph' ? withStop(spoken(child.children)) : spokenBlock(child))).join('\n')).join('\n');
    case 'blockquote': return block.blocks.map(spokenBlock).join('\n');
    case 'hr': return '';
    case 'table': return [block.head, ...block.rows].map((row) => withStop(row.map(spoken).filter(Boolean).join(', '))).filter(Boolean).join('\n');
    case 'math': return 'Formula omitted.';
    case 'footnote': return '';
    default: return spoken(block.children || []);
  }
}
/** A reply as something a voice can say: code is mentioned, links are their words, tables their cells. */
export function speakableText(markdown) {
  return parseMarkdown(markdown).map(spokenBlock).filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

// The language of the letters a text is mostly written in; '' for Latin ones (they say little).
const SCRIPTS = [
  ['hi', /[ऀ-ॿ]/g], ['bn', /[ঀ-৿]/g], ['pa', /[਀-੿]/g], ['gu', /[઀-૿]/g], ['ta', /[஀-௿]/g],
  ['te', /[ఀ-౿]/g], ['kn', /[ಀ-೿]/g], ['ml', /[ഀ-ൿ]/g], ['ar', /[؀-ۿ]/g], ['he', /[֐-׿]/g],
  ['ru', /[Ѐ-ӿ]/g], ['el', /[Ͱ-Ͽ]/g], ['th', /[฀-๿]/g], ['ko', /[가-힯]/g], ['ja', /[぀-ヿ]/g], ['zh', /[一-鿿]/g],
];
export function scriptLanguage(text) {
  const sample = String(text || '').slice(0, 4000);
  const counts = SCRIPTS.map(([code, letters]) => [code, (sample.match(letters) || []).length]);
  const ja = counts.find(([code]) => code === 'ja');
  const zh = counts.find(([code]) => code === 'zh');
  // Japanese is written with Chinese letters too.
  if (ja[1] > 0) { ja[1] += zh[1]; zh[1] = 0; }
  const [best, count] = counts.reduce((top, entry) => (entry[1] > top[1] ? entry : top), ['', 0]);
  return count > (sample.match(/[a-z]/gi) || []).length ? best : '';
}

/** Text in pieces short enough for a computer's voice (some stop in the middle of long ones). */
export function speechPieces(text, size = 220) {
  const pieces = [];
  for (const line of String(text || '').split(/\n+/)) {
    let current = '';
    for (const sentence of line.match(/[^.!?…。！？।]+[.!?…。！？।]*["'”’)\]]*\s*/g) || [line]) {
      if (current && current.length + sentence.length > size) { pieces.push(current.trim()); current = ''; }
      current += sentence;
      while (current.length > size) {
        const cut = current.lastIndexOf(' ', size);
        const at = cut > size / 2 ? cut : size;
        pieces.push(current.slice(0, at).trim());
        current = current.slice(at);
      }
    }
    if (current.trim()) pieces.push(current.trim());
  }
  return pieces.filter((piece) => /[\p{L}\p{N}]/u.test(piece));
}

// ---- Word, Docs, mail ---------------------------------------------------------------------------

const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function htmlInline(nodes) {
  return nodes.map((node) => {
    if (node.type === 'br') return '<br>';
    if (node.type === 'code') return `<code>${escapeHtml(node.text)}</code>`;
    if (node.type === 'strong' || node.type === 'em' || node.type === 'del') {
      const tag = { strong: 'b', em: 'i', del: 's' }[node.type];
      return `<${tag}>${htmlInline(node.children)}</${tag}>`;
    }
    if (node.type === 'link') return `<a href="${escapeHtml(node.href)}">${htmlInline(node.children)}</a>`;
    // A picture would be fetched by whatever it is pasted into: its description goes instead.
    if (node.type === 'image') return escapeHtml(node.alt);
    if (node.type === 'math') return escapeHtml(node.source);
    if (node.type === 'footref') return `<sup>${escapeHtml(node.id)}</sup>`;
    return node.children ? htmlInline(node.children) : escapeHtml(node.text);
  }).join('');
}
function htmlBlock(block) {
  switch (block.type) {
    case 'heading': return `<h${block.level}>${htmlInline(block.children)}</h${block.level}>`;
    case 'code': return `<pre style="font-family:Consolas,Menlo,monospace">${escapeHtml(block.text)}</pre>`;
    case 'list': {
      const items = block.items.map((item) => {
        const box = item.checked === null ? '' : item.checked ? '☑ ' : '☐ ';
        return `<li>${box}${item.blocks.map((child, index) => (index === 0 && child.type === 'paragraph' ? htmlInline(child.children) : htmlBlock(child))).join('')}</li>`;
      }).join('');
      return block.ordered ? `<ol${block.start && block.start !== 1 ? ` start="${block.start}"` : ''}>${items}</ol>` : `<ul>${items}</ul>`;
    }
    case 'blockquote': return `<blockquote>${block.blocks.map(htmlBlock).join('')}</blockquote>`;
    case 'hr': return '<hr>';
    case 'table': {
      const align = (index) => (block.align[index] ? ` style="text-align:${block.align[index]}"` : '');
      const row = (cells, tag) => `<tr>${cells.map((cell, index) => `<${tag}${align(index)}>${htmlInline(cell)}</${tag}>`).join('')}</tr>`;
      return `<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse"><thead>${row(block.head, 'th')}</thead><tbody>${block.rows.map((cells) => row(cells, 'td')).join('')}</tbody></table>`;
    }
    case 'math': return `<p>${escapeHtml(`$$${block.tex}$$`)}</p>`;
    case 'footnote': return `<p><sup>${escapeHtml(block.id)}</sup> ${htmlInline(block.children)}</p>`;
    default: return `<p>${htmlInline(block.children || [])}</p>`;
  }
}
/** A reply as HTML for the clipboard only (never put on the page): everything in it is escaped. */
export function richHtml(markdown) {
  return parseMarkdown(markdown).map(htmlBlock).join('\n');
}

// ---- Around a reply ------------------------------------------------------------------------------

const midnight = (time) => new Date(time).setHours(0, 0, 0, 0);
export const sameDay = (one, two) => midnight(one) === midnight(two);

/** "Today", "Yesterday", "Monday", "Monday, 1 December" (with its year when it is not this one). */
export function dayLabel(time, now = Date.now(), locale = 'en-GB') {
  const days = Math.round((midnight(now) - midnight(time)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(time);
  const year = new Date(time).getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' };
  return new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', ...year }).format(time);
}

// Making one takes a while, and a long chat asks hundreds of times.
let fullTimes = null;
/** When a message was written, in full. */
export function fullTime(time) {
  fullTimes ||= new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short' });
  return fullTimes.format(time);
}

const MAX_SOURCES = 8;
/** The web pages a reply read: [{ href, host, title }], from its steps (a subagent's too). */
export function sourcesOf(steps) {
  const sources = new Map();
  const add = (href, title = '') => {
    let url;
    try { url = new URL(href); } catch { return; }
    if (!/^https?:$/.test(url.protocol)) return;
    const key = `${url.host}${url.pathname.replace(/\/$/, '')}${url.search}`;
    if (!sources.has(key)) sources.set(key, { href: url.href, host: url.hostname.replace(/^www\./, ''), title });
  };
  const read = (list) => {
    for (const step of Array.isArray(list) ? list : []) {
      if (step?.agent?.steps) read(step.agent.steps);
      if (step?.type !== 'tool' || step.server !== 'Web' || step.ok !== true || step.tool !== 'open_page') continue;
      const asked = /^Read (https?:\/\/\S+)$/.exec(step.title || '')?.[1] || '';
      // What came back starts with the page's title and the address it really had.
      const found = /^(.*?)\s*(https?:\/\/\S+)/.exec(step.preview || '');
      // An address cut short by the step's own limits is not one.
      const whole = asked && asked.length < 118 ? asked : found && found[2].length < 150 ? found[2] : '';
      if (whole) add(whole, found ? oneLine(found[1]).slice(0, 80) : '');
    }
  };
  read(steps);
  return [...sources.values()].slice(0, MAX_SOURCES);
}

// What went wrong, as someone would say it: [what the app was told, what it says, what helps].
const ERRORS = [
  [/insufficient(?! permission)|not enough balance|balance is too low|low balance|out of credit|credits? (?:have |has )?run out|not enough credit|payment required|\b402\b|quota (?:exceeded|exhausted)|exhausted/i, 'Your balance is too low for this message.', 'topup'],
  [/unauthori[sz]ed|key was not accepted|check your api key|invalid (?:api )?key|\b401\b|no api key|key (?:was )?(?:revoked|suspended|expired)/i, 'Your key was not accepted. Check it in Settings.', 'assistant'],
  [/rate.?limit|too many requests|\b429\b/i, 'Too many messages at once. Wait a moment, then press Retry.', ''],
  [/safety|content[ _]?(?:policy|filter)|flagged|because of what it (?:says|would show)/i, 'The model refused this message. Say it in another way.', ''],
  [/model.{0,60}(?:not found|does not exist|not available)|no such model|\b404\b/i, 'This model is not available. Pick another one.', 'model'],
  [/did not contain (?:assistant text|any)|empty (?:answer|response|reply)/i, 'The model sent an empty answer. Press Retry, or pick another model.', ''],
  [/context (?:length|window)|too many tokens|prompt is too long|too large to send/i, 'This chat has grown too long for the model. Start a new chat, or type /compact.', ''],
  [/couldn't reach|could not (?:reach|be reached)|enotfound|econnrefused|econnreset|network|fetch failed|socket|getaddrinfo|offline|eai_again/i, 'No connection just now. Check your internet, then press Retry.', ''],
  [/timed? ?out|timeout|took too long|stopped sending/i, 'The answer took too long. Press Retry.', ''],
  [/overloaded|temporarily|unavailable|bad gateway|internal server error|\bHTTP 5\d\d|\b50[0234]\b/i, 'The model is busy right now. Press Retry, or pick another model.', ''],
  // What is left of a server's own words: numbers, names of fields, "provider".
  [/refused the request|\bHTTP (?:status )?\(?4\d\d|unsuccessful HTTP status|input should be/i, 'The model did not accept this message. Press Retry, or pick another model.', ''],
  [/^provider (?:response|sent|request|redirects|stream|rate)|unreadable stream/i, 'Something went wrong with this answer. Press Retry, or pick another model.', ''],
];
const EARLY = /^The reply ended early:\s*/;
// What lib/failure-words.cjs says about a key or its plan: plain already, with the button that helps.
const KEY_WORDS = [
  [/^Your ScaleMax key expired/, 'renew'],
  [/^Your unlimited plan for this model ended/, 'renew'],
  [/^Your unlimited plan is for chat only/, 'assistant'],
  [/^Your plan does not include this model/, 'model'],
  [/^Your bonus for this model is used up/, 'model'],
  [/^This ScaleMax key is /, 'assistant'],
  [/^This key has reached its spending limit/, 'assistant'],
];
/**
 * Why a reply failed, in plain words: { text, action: 'topup' | 'renew' | 'assistant' | 'model' | '', detail } where
 * `detail` is what the app was told, when that says something else. Words that are plain already
 * stay as they are; `began: false` leaves out "The reply ended early:" where nothing was written.
 */
export function friendlyFailure(notice, { began = true } = {}) {
  const said = oneLine(String(notice || ''));
  const reason = said.replace(EARLY, '');
  const raw = began ? said : reason;
  // The app's own notes on pictures and hooks say what to do already.
  if (/pictures are left out|hook/i.test(reason)) return { text: raw, action: '', detail: '' };
  for (const [pattern, action] of KEY_WORDS) if (pattern.test(reason)) return { text: raw, action, detail: '' };
  for (const [pattern, text, action] of ERRORS) if (pattern.test(reason)) return { text, action, detail: reason };
  const odd = !reason || reason.length > 180 || /[{}<>]|\bat \w+ \(|Error:|\bstack\b|undefined|null\b/.test(reason);
  return odd ? { text: 'Something went wrong with this answer. Press Retry.', action: '', detail: reason } : { text: raw, action: '', detail: '' };
}
