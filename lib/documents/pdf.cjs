'use strict';

// A PDF from the block model (lib/documents/blocks.cjs): the document as one HTML page with a
// print stylesheet, which Chromium lays out and prints (lib/documents/pdf-window.cjs runs it in
// a hidden window without scripts or network). Chromium's text shaping and the system's fonts
// render every script and language, right-to-left ones included (dir="auto" on every block).
//
// Everything here is pure: the page is a string in which every piece of the model's text is
// escaped, images are data: URLs of bytes read from the folder, and the page's own CSP allows
// nothing else (no scripts, no requests).

const { plain } = require('./blocks.cjs');
const { fitImage, DocumentError } = require('./common.cjs');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

// Page sizes in millimetres (portrait) and the margins printToPDF leaves (inches).
const PAGES_MM = { A4: [210, 297], Letter: [215.9, 279.4] };
const MARGINS = { top: 0.9, bottom: 0.9, left: 0.8, right: 0.8 };
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

const FONTS = 'system-ui, -apple-system, "Segoe UI", "Noto Sans", "Helvetica Neue", Arial, "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Thai", sans-serif';

/** The print stylesheet: quiet, readable, and tables and figures that do not break badly. */
const PRINT_CSS = `
@page { margin: 0; }
html { font-family: ${FONTS}; font-size: 11pt; line-height: 1.45; color: #1f2328; background: #fff; }
body { margin: 0; overflow-wrap: anywhere; }
h1, h2, h3, h4, .title { line-height: 1.2; color: #111827; break-after: avoid; page-break-after: avoid; margin: 1.1em 0 0.45em; }
.title { font-size: 24pt; font-weight: 700; margin-top: 0; }
h1 { font-size: 18pt; } h2 { font-size: 14.5pt; } h3 { font-size: 12.5pt; } h4 { font-size: 11pt; }
p { margin: 0 0 0.6em; orphans: 3; widows: 3; }
ul, ol { margin: 0 0 0.6em; padding-inline-start: 1.6em; }
li { margin: 0.15em 0; }
ol ol { list-style-type: lower-alpha; } ol ol ol { list-style-type: lower-roman; }
a { color: #0b57d0; text-decoration: underline; }
code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; font-size: 0.92em; background: #f3f4f6; padding: 0 0.2em; border-radius: 2pt; }
table { border-collapse: collapse; width: 100%; margin: 0.4em 0 0.9em; font-size: 10pt; }
thead { display: table-header-group; }
tr { break-inside: avoid; page-break-inside: avoid; }
th, td { border: 0.75pt solid #d0d7de; padding: 3pt 6pt; text-align: start; vertical-align: top; }
th { background: #f2f2f2; font-weight: 600; }
figure { margin: 0.6em 0 0.9em; text-align: center; break-inside: avoid; page-break-inside: avoid; }
figure img { display: inline-block; max-width: 100%; height: auto; }
figcaption { font-size: 9pt; color: #555; font-style: italic; margin-top: 0.3em; }
.page-break { break-after: page; page-break-after: always; height: 0; }
.align-left { text-align: start; } .align-center { text-align: center; } .align-right { text-align: end; } .align-justify { text-align: justify; }
`;

function inline(runs) {
  return runs.map((run) => {
    let html = escapeHtml(run.text).replace(/\n/g, '<br>');
    if (run.code) html = `<code>${html}</code>`;
    if (run.italic) html = `<em>${html}</em>`;
    if (run.bold) html = `<strong>${html}</strong>`;
    if (run.link) html = `<a href="${escapeHtml(run.link)}">${html}</a>`;
    return html;
  }).join('');
}

// Flat list items with levels → nested <ul>/<ol>.
function listHtml(item) {
  const tag = item.ordered ? 'ol' : 'ul';
  let html = `<${tag} dir="auto">`;
  let depth = 0;
  item.items.forEach((entry, index) => {
    while (depth < entry.level) { html += `<${tag}>`; depth += 1; }
    while (depth > entry.level) { html += `</li></${tag}>`; depth -= 1; }
    if (index > 0 && !html.endsWith(`<${tag}>`)) html += '</li>';
    html += `<li>${inline(entry.runs)}`;
  });
  while (depth > 0) { html += `</li></${tag}>`; depth -= 1; }
  return `${html}</li></${tag}>`;
}

/** The width of the text area in CSS pixels (images are sized against it). */
function textWidthPx(model) {
  const [width, height] = PAGES_MM[model.pageSize];
  const paper = (model.orientation === 'landscape' ? height : width) / 25.4;
  const tall = (model.orientation === 'landscape' ? width : height) / 25.4;
  return { width: Math.floor((paper - MARGINS.left - MARGINS.right) * 96), height: Math.floor((tall - MARGINS.top - MARGINS.bottom) * 96 * 0.85) };
}

/**
 * The document as one HTML page.
 * @param {object} model normalizeDocument()
 * @param {Map<string, {bytes: Buffer, info: {mime: string, width: number, height: number}}>} images
 */
function pdfHtml(model, images = new Map()) {
  const area = textWidthPx(model);
  const parts = [];
  if (model.title) parts.push(`<h1 class="title" dir="auto">${escapeHtml(model.title)}</h1>`);
  for (const item of model.blocks) {
    if (item.type === 'heading') {
      // The document title is the only h1 when there is one: headings start below it.
      parts.push(`<h${item.level} dir="auto">${inline(item.runs)}</h${item.level}>`);
    } else if (item.type === 'paragraph') {
      const align = item.align ? ` class="align-${item.align}"` : '';
      parts.push(`<p dir="auto"${align}>${inline(item.runs)}</p>`);
    } else if (item.type === 'list') {
      parts.push(listHtml(item));
    } else if (item.type === 'table') {
      const row = (cells, tag) => `<tr>${cells.map((runs) => `<${tag} dir="auto">${inline(runs)}</${tag}>`).join('')}</tr>`;
      const head = item.header ? `<thead>${row(item.header, 'th')}</thead>` : '';
      parts.push(`<table>${head}<tbody>${item.rows.map((cells) => row(cells, 'td')).join('')}</tbody></table>`);
    } else if (item.type === 'image') {
      const image = images.get(item.path);
      if (!image) throw new DocumentError(`The image ${item.path} was not loaded.`);
      const size = fitImage(image.info, { maxWidth: area.width, maxHeight: area.height, percent: item.width });
      const alt = item.alt || plain(item.caption);
      const caption = item.caption.length ? `<figcaption dir="auto">${inline(item.caption)}</figcaption>` : '';
      parts.push(`<figure><img src="data:${image.info.mime};base64,${image.bytes.toString('base64')}" width="${size.width}" height="${size.height}" alt="${escapeHtml(alt)}">${caption}</figure>`);
    } else if (item.type === 'page_break') {
      parts.push('<div class="page-break"></div>');
    }
  }
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(model.language)}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    `<title>${escapeHtml(model.title || 'Document')}</title>`,
    `<style>${PRINT_CSS}</style>`,
    '</head>',
    `<body>${parts.join('\n')}</body>`,
    '</html>',
  ].join('\n');
}

// The header and footer templates Chromium prints on every page (their own small documents:
// they need their font size set, and every piece of text in them is escaped).
const MARGIN_STYLE = `font-family:${FONTS.replace(/"/g, "'")};font-size:8pt;color:#666;width:100%;padding:0 0.8in;box-sizing:border-box;`;

/** The options for webContents.printToPDF. */
function printOptions(model) {
  const pageNumbers = model.pageNumbers ? '<span class="pageNumber"></span> / <span class="totalPages"></span>' : '';
  const footerText = [model.footer ? escapeHtml(model.footer) : '', pageNumbers].filter(Boolean).join('&nbsp;&nbsp;·&nbsp;&nbsp;');
  const decorated = Boolean(model.header || footerText);
  return {
    pageSize: model.pageSize,
    landscape: model.orientation === 'landscape',
    printBackground: true,
    margins: { ...MARGINS },
    preferCSSPageSize: false,
    displayHeaderFooter: decorated,
    headerTemplate: decorated ? `<div style="${MARGIN_STYLE}text-align:end;" dir="auto">${escapeHtml(model.header)}</div>` : '<span></span>',
    footerTemplate: decorated ? `<div style="${MARGIN_STYLE}text-align:center;" dir="auto">${footerText}</div>` : '<span></span>',
    generateTaggedPDF: true,
    generateDocumentOutline: true,
  };
}

module.exports = { pdfHtml, printOptions, escapeHtml, PRINT_CSS, CSP };
