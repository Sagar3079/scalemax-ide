/**
 * What can be done with the parts of a reply (src/markdown.js draws them): the buttons of code
 * blocks and tables, the files a reply names, syntax colours, and pictures in the task's folder.
 * One listener on the page serves every reply, old and new.
 */

const MAX_COLOUR_CHARS = 60_000;
const COPIED_MS = 1500;

// Language of a code block (its id in src/workspace-ui.js, or what models write) -> file ending.
const ENDINGS = {
  javascript: 'js', typescript: 'ts', jsx: 'jsx', tsx: 'tsx', json: 'json', css: 'css', scss: 'scss', less: 'less', html: 'html',
  markdown: 'md', python: 'py', rust: 'rs', go: 'go', java: 'java', c: 'c', cpp: 'cpp', php: 'php', sql: 'sql', xml: 'xml', svg: 'svg',
  yaml: 'yml', shell: 'sh', toml: 'toml', ruby: 'rb', swift: 'swift', kotlin: 'kt', csharp: 'cs', 'c#': 'cs', 'c++': 'cpp', dart: 'dart',
  lua: 'lua', perl: 'pl', r: 'r', scala: 'scala', vue: 'vue', svelte: 'svelte', graphql: 'graphql', powershell: 'ps1', batch: 'bat',
  csv: 'csv', tsv: 'tsv', diff: 'diff', patch: 'patch', latex: 'tex', tex: 'tex', mermaid: 'mmd', ini: 'ini', text: 'txt', txt: 'txt',
  plaintext: 'txt', bash: 'sh', sh: 'sh', zsh: 'sh', console: 'sh', node: 'js', golang: 'go', py: 'py', js: 'js', ts: 'ts', rb: 'rb',
  kt: 'kt', rs: 'rs', yml: 'yml', md: 'md', htm: 'html', ps1: 'ps1', bat: 'bat', cs: 'cs', cc: 'cpp', h: 'h', hpp: 'hpp', pl: 'pl',
};

// A name that can be saved anywhere: no folders, nothing a system refuses.
function safeName(value) {
  const name = String(value || '').split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f<>:"|?*]/g, '').replace(/[. ]+$/, '').slice(0, 100);
  return /\w/.test(name) ? name : '';
}
const namedFile = (text) => (/^[\w@.()[\]/\\ -]*[\w)\]]\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(text) ? safeName(text) : '');

/**
 * The file name a code block is saved under: the one its first line or its ``` line gives
 * ("// src/app.js", "```js title="app.js""), else "code" with the ending of its language.
 */
export function codeFileName({ lang = '', info = '', text = '' } = {}) {
  const titled = /(?:title|file|filename|name)=["']?([^"'\s]+)/i.exec(info)?.[1];
  for (const word of [titled, ...info.split(/\s+/)]) {
    const name = word ? namedFile(word.replace(/^\w+:(?=\S)/, '')) : '';
    if (name) return name;
  }
  const first = text.slice(0, 300).split('\n')[0].trim();
  const comment = /^(?:\/\/|#|--|;|%)\s*(\S.*)$/.exec(first) || /^(?:<!--|\/\*)\s*(\S.*?)\s*(?:-->|\*\/)$/.exec(first);
  const said = comment ? namedFile(comment[1].replace(/^(?:file(?:name)?|path)\s*:\s*/i, '').trim()) : '';
  if (said && !/\s/.test(said)) return said;
  const key = lang.toLowerCase();
  if (key === 'dockerfile') return 'Dockerfile';
  if (key === 'makefile') return 'Makefile';
  const ending = ENDINGS[key] || (/^<svg[\s>]/i.test(text.trimStart()) ? 'svg' : 'txt');
  return `${ending === 'html' ? 'page' : ending === 'svg' ? 'picture' : 'code'}.${ending}`;
}

// ---- Tables -----------------------------------------------------------------------------

/** The words of one cell: a formula as it was written, a line break as one. */
export function cellText(cell) {
  let text = '';
  for (const node of cell.childNodes) {
    if (node.nodeType === 3) text += node.data;
    else if (node.nodeType !== 1) continue;
    else if (/^br$/i.test(node.nodeName)) text += '\n';
    else if (node.getAttribute?.('data-tex')) text += node.getAttribute('data-tex');
    else text += cellText(node);
  }
  return text;
}

/** A table on the page as rows of cell texts, its head first. */
export function tableRows(table) {
  return [...table.rows].map((row) => [...row.cells].map((cell) => cellText(cell).trim()));
}

// A spreadsheet runs a cell that starts like this; text a model wrote only ever is text.
const FORMULA = /^[=@\t\r]|^[+-](?![\d.,\s]*%?$)/;
const csvCell = (value) => {
  const text = FORMULA.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
/** Rows as CSV that Excel opens with its letters right (a byte order mark, CRLF). */
export function csvOf(rows) {
  return `﻿${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
/** Rows as the tab-separated text a spreadsheet pastes into cells. */
export function tsvOf(rows) {
  return rows.map((row) => row.map((cell) => cell.replace(/\s*\n\s*/g, ' ').replace(/\t/g, ' ')).join('\t')).join('\n');
}
const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Rows as an HTML table for the clipboard (Word, Docs, mail): never put on the page. */
export function tableHtml(rows) {
  const line = (cells, tag) => `<tr>${cells.map((cell) => `<${tag}>${escapeHtml(cell).replace(/\n/g, '<br>')}</${tag}>`).join('')}</tr>`;
  const [head = [], ...body] = rows;
  return `<table border="1" cellspacing="0" cellpadding="6"><thead>${line(head, 'th')}</thead><tbody>${body.map((row) => line(row, 'td')).join('')}</tbody></table>`;
}

// ---- Clipboard and files -----------------------------------------------------------------

/** Copies plain text and, where the computer takes it, the same formatted. */
export async function copyRich(text, html) {
  const clipboard = globalThis.navigator?.clipboard;
  if (html && clipboard?.write && typeof ClipboardItem === 'function') {
    try {
      await clipboard.write([new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })]);
      return;
    } catch { /* plain text then */ }
  }
  if (!clipboard?.writeText) throw new Error('No clipboard');
  await clipboard.writeText(text);
}

/** Saves text as a file: the app's own way of saving, or the window's. */
export async function saveText(app, name, text) {
  let files = null;
  try { files = await import('./files-ui.js'); } catch { /* not in this version */ }
  if (typeof files?.saveTextFile === 'function') {
    await files.saveTextFile(app, name, text);
    return;
  }
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Says "Copied" on the button for a moment.
function say(button, words) {
  button.dataset.label ||= button.textContent;
  button.textContent = words;
  clearTimeout(button.sayTimer);
  button.sayTimer = setTimeout(() => { button.textContent = button.dataset.label; }, COPIED_MS);
}

// ---- Buttons -----------------------------------------------------------------------------

function codeOf(block) {
  return block?.querySelector('pre code')?.textContent || '';
}

/**
 * The files a page of a reply needs, from the code blocks around it: { 'style.css': text }. A block
 * goes by its own name ("// app.js"), or by the name the page asks for when it is the only one of
 * its language.
 * @param blocks [{ lang, info, text }] the reply's other blocks
 */
export function pageFiles(html, blocks) {
  const files = {};
  const left = { css: [], js: [] };
  for (const block of blocks) {
    const name = codeFileName(block);
    const ending = name.split('.').pop();
    if (!/^code\./.test(name)) files[name] = block.text;
    else if (ending === 'css' || ending === 'js') left[ending].push(block.text);
  }
  const wanted = [...String(html).matchAll(/<(?:link\b[^>]*?\bhref|script\b[^>]*?\bsrc)\s*=\s*["']?([^"'\s>]+)/gi)]
    .map((match) => match[1].replace(/[?#].*$/, '').replace(/^(?:\.?\/)+/, '')).filter((name) => !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(name));
  for (const name of wanted) {
    // "css/style.css" may be the block that says only "style.css".
    const short = name.split('/').pop();
    if (files[name] === undefined && files[short] !== undefined) files[name] = files[short];
    const ending = /\.(css|m?js)$/i.exec(name)?.[1].toLowerCase().replace('mjs', 'js');
    if (files[name] === undefined && ending && left[ending].length === 1) [files[name]] = left[ending];
  }
  return files;
}

// A page in a frame of its own (src/page-viewer.js), with the blocks around it.
async function showPage(app, block, button) {
  const { pagesBridge, viewCode } = await import('./page-viewer.js');
  if (!pagesBridge()) { app.showToast('Seeing pages needs the desktop app.'); return; }
  const reply = block.closest('.md') || block.parentElement;
  const others = [...reply.querySelectorAll('.md-code')].filter((item) => item !== block).map((item) => ({ lang: item.dataset.lang || '', info: item.dataset.info || '', text: codeOf(item) }));
  const html = codeOf(block);
  await viewCode(app, html, pageFiles(html, others), button);
}

// An SVG drawing as a picture: an <img> cannot run or load anything.
function togglePicture(block, button) {
  const shown = block.querySelector('.md-code-picture');
  const label = shown ? 'Show the picture' : 'Show the code';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', String(!shown));
  block.classList.toggle('has-picture', !shown);
  if (shown) {
    shown.remove();
    return;
  }
  const frame = document.createElement('div');
  frame.className = 'md-code-picture';
  const image = document.createElement('img');
  image.alt = 'The drawing in this code';
  let source = codeOf(block).trim();
  // A drawing without its namespace is only markup to an <img>.
  if (!/\sxmlns=/.test(source.slice(0, 400))) source = source.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  image.addEventListener('error', () => { frame.textContent = 'This drawing cannot be shown yet. Its code may be unfinished.'; });
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
  frame.append(image);
  block.querySelector('.md-code-head').after(frame);
}

async function act(app, button) {
  const action = button.dataset.mdAction;
  const block = button.closest('.md-code');
  const table = button.closest('.md-table-wrap')?.querySelector('table');
  if (action === 'wrap' && block) {
    const on = block.toggleAttribute('data-wrap');
    button.setAttribute('aria-pressed', String(on));
  } else if (action === 'unfold' && block) {
    const folded = block.classList.toggle('is-folded');
    button.dataset.label ||= button.textContent;
    button.textContent = folded ? button.dataset.label : 'Show less';
    button.setAttribute('aria-expanded', String(!folded));
    if (folded) block.scrollIntoView({ block: 'nearest' });
  } else if (action === 'preview' && block) togglePicture(block, button);
  else if (action === 'page' && block) await showPage(app, block, button);
  else if (action === 'download' && block) {
    const text = codeOf(block);
    await saveText(app, codeFileName({ lang: block.dataset.lang, info: block.dataset.info, text }), text);
  } else if (action === 'copy-table' && table) {
    const rows = tableRows(table);
    await copyRich(tsvOf(rows), tableHtml(rows)).then(() => say(button, 'Copied'), () => say(button, 'Copy failed'));
  } else if (action === 'save-table' && table) await saveText(app, 'table.csv', csvOf(tableRows(table)));
}

/** Asks the app to open a file a reply names (the main process checks where it really is). */
export function openFile(element) {
  const { path, line } = element.dataset;
  if (!path) return;
  document.dispatchEvent(new CustomEvent('scalemax:open-file', { detail: { path, ...(line ? { line: Number(line) } : {}) } }));
}

// ---- Syntax colours ------------------------------------------------------------------------

// A selection inside a block would be lost with its text.
function selectedIn(node) {
  const selection = document.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(node));
}

/** The pieces of one line of code: [text, class or ''], from highlightLines' ranges. */
export function colouredPieces(line, ranges) {
  const pieces = [];
  let at = 0;
  for (const [from, to, name] of ranges) {
    if (from > at) pieces.push([line.slice(at, from), '']);
    if (to > from) pieces.push([line.slice(from, to), name]);
    at = Math.max(at, to);
  }
  if (at < line.length) pieces.push([line.slice(at), '']);
  return pieces;
}

async function colour(block) {
  block.dataset.coloured = '1';
  const code = block.querySelector('pre code');
  const text = code?.textContent || '';
  if (!text.trim() || text.length > MAX_COLOUR_CHARS) return;
  const { fenceLanguage } = await import('./workspace-ui.js');
  const language = fenceLanguage(block.dataset.lang);
  if (!language) return;
  const { highlightLines } = await import('./editor.js');
  if (code.textContent !== text) return;
  if (selectedIn(code)) {
    delete block.dataset.coloured;
    return;
  }
  const ranges = highlightLines(text, `code.${ENDINGS[language] || language}`);
  if (!ranges.some((line) => line.length)) return;
  const fragment = document.createDocumentFragment();
  text.split('\n').forEach((line, index) => {
    if (index) fragment.append('\n');
    for (const [words, name] of colouredPieces(line, ranges[index] || [])) {
      if (!name) { fragment.append(words); continue; }
      const span = document.createElement('span');
      span.className = name;
      span.textContent = words;
      fragment.append(span);
    }
  });
  code.replaceChildren(fragment);
}

// ---- Pictures in the task's folder ------------------------------------------------------------

async function fillPicture(app, card) {
  card.dataset.tried = '1';
  const folder = app.currentTask?.()?.folder?.path || app.workspace?.root || '';
  const read = window.scalemaxAPI?.replies?.picture;
  if (!folder || !read) return;
  const result = await read({ folder, path: card.dataset.picture }).catch(() => null);
  const url = result?.ok ? result.data?.url : '';
  if (!/^data:image\/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml);base64,/.test(url || '') || !card.isConnected) return;
  const image = document.createElement('img');
  image.className = 'md-picture';
  image.alt = card.dataset.alt || 'Picture';
  image.src = url;
  card.classList.add('has-picture');
  card.replaceChildren(image);
}

// ---- The page ------------------------------------------------------------------------------

let planned = false;
// Colours and pictures of what came onto the page, a piece at a time when nothing else is going on.
function dress(app, root) {
  if (planned) return;
  planned = true;
  const idle = window.requestIdleCallback || ((run) => window.setTimeout(run, 60));
  idle(async () => {
    planned = false;
    if (!root.isConnected) return;
    for (const card of root.querySelectorAll('.md-picture-card[data-picture]:not([data-tried])')) if (!card.closest('.live-text')) void fillPicture(app, card);
    // The newest first. A reply being written gets its colours when it is done.
    const blocks = [...root.querySelectorAll('.md-code:not([data-coloured])')].filter((block) => !block.closest('.live-text'));
    const block = blocks[blocks.length - 1];
    if (!block) return;
    await colour(block).catch(() => {});
    if (blocks.length > 1 && block.dataset.coloured) dress(app, root);
  });
}

/** Wires the page up, once. */
export function bindReplyTools(app) {
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-md-action]');
    if (button) {
      void act(app, button).catch(() => app.showToast?.('That did not work. Copy the text instead.'));
      return;
    }
    const file = event.target.closest?.('.md-file');
    // Text that was just selected is not a press.
    if (file && !selectedIn(file)) {
      event.preventDefault();
      openFile(file);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!event.target.classList?.contains('md-file')) return;
    event.preventDefault();
    openFile(event.target);
  });
  const thread = document.querySelector('#chat-messages');
  if (!thread || typeof MutationObserver !== 'function') return;
  new MutationObserver(() => dress(app, thread)).observe(thread, { childList: true, subtree: true });
  dress(app, thread);
}
