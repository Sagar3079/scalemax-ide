'use strict';

// The text of a Word, Excel, PowerPoint or PDF file (document_read). Everything in the file is
// untrusted data: nothing is evaluated (a formula comes back as its text with the result the
// file saved, never recalculated), nothing is fetched (no linked images, fonts or pages), and
// the work is bounded: the zip's own directory is checked before anything is unpacked (a small
// file that unpacks to gigabytes is refused), and text, cells and pages stop at their limits.

const { DocumentError, LIMITS, cleanMessage } = require('./common.cjs');
const { vendor } = require('./vendor.cjs');
const { columnLetters } = require('./xlsx.cjs');
const { zipEntries, checkZip } = require('./zip.cjs');

const KINDS = { '.docx': 'Word document', '.xlsx': 'Excel workbook', '.pptx': 'PowerPoint presentation', '.pdf': 'PDF' };

// Collects text up to a limit, and says whether it stopped early.
function collector(start, limit) {
  let skipped = 0;
  let text = '';
  let full = false;
  return {
    add(piece) {
      if (full || !piece) return !full;
      if (skipped < start) {
        const skip = Math.min(start - skipped, piece.length);
        skipped += skip;
        piece = piece.slice(skip);
        if (!piece) return true;
      }
      const room = limit - text.length;
      if (piece.length > room) {
        text += piece.slice(0, room);
        full = true;
        return false;
      }
      text += piece;
      return true;
    },
    get full() { return full; },
    get text() { return text; },
  };
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decodeXml(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** The paragraphs of a DrawingML part (a slide, its notes): one line per paragraph. */
function drawingText(xml) {
  const lines = [];
  // Fields such as the slide number are not the slide's own text.
  const content = xml.replace(/<a:fld\b[^>]*\btype="slidenum"[^>]*>[\s\S]*?<\/a:fld>/g, '');
  for (const [, body] of content.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const line = [...body.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g)].map((match) => (match[1] === undefined ? '\n' : decodeXml(match[1]))).join('');
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n');
}

async function readDocx(bytes, out) {
  const { mammoth } = vendor();
  const result = await mammoth.extractRawText({ buffer: bytes });
  out.add(String(result.value || '').replace(/\n{3,}/g, '\n\n').trim());
  return {};
}

function cellText(cell) {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().replace(/T00:00:00\.000Z$/, '').replace(/\.000Z$/, 'Z');
  if (typeof value !== 'object') return String(value);
  // A formula: its text, and the result the file saved (never recalculated here).
  const formula = typeof cell.formula === 'string' && cell.formula ? cell.formula : value.formula || null;
  if (formula || value.sharedFormula) {
    const result = value.result;
    const saved = result === undefined || result === null ? '' : ` [saved result: ${typeof result === 'object' ? (result.error || (result instanceof Date ? result.toISOString() : JSON.stringify(result))) : result}]`;
    return `=${formula || `(shared from ${value.sharedFormula})`}${saved}`;
  }
  if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || '').join('');
  if (typeof value.text === 'string') return value.hyperlink ? `${value.text} <${value.hyperlink}>` : value.text;
  if (value.error) return String(value.error);
  return '';
}

async function readXlsx(bytes, out, { sheet = '' } = {}) {
  const { ExcelJS } = vendor();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const names = workbook.worksheets.map((item) => item.name);
  // The exact name first; another spelling only when no sheet has the exact one.
  const exact = workbook.worksheets.filter((item) => item.name === sheet);
  const sheets = !sheet ? workbook.worksheets : exact.length ? exact : workbook.worksheets.filter((item) => item.name.toLowerCase() === sheet.toLowerCase()).slice(0, 1);
  if (sheet && !sheets.length) throw new DocumentError(`The workbook has no sheet "${sheet}". Its sheets: ${names.map((name) => `"${name}"`).join(', ')}.`, 'NO_SHEET');
  let cells = 0;
  let stopped = false;
  out.add(`Sheets: ${names.map((name) => `"${name}"`).join(', ')}\n`);
  for (const worksheet of sheets) {
    const columns = Math.min(worksheet.actualColumnCount || worksheet.columnCount || 0, 16_384);
    if (!out.add(`\n## Sheet "${worksheet.name}" (${worksheet.rowCount} rows × ${columns} columns; tab-separated, the row number first)\n`)) break;
    if (columns) out.add(`row\t${Array.from({ length: columns }, (_, index) => columnLetters(index + 1)).join('\t')}\n`);
    worksheet.eachRow({ includeEmpty: false }, (row, number) => {
      if (stopped || out.full) return;
      const values = [];
      for (let index = 1; index <= columns; index += 1) {
        cells += 1;
        values.push(cellText(row.getCell(index)).replace(/[\t\r\n]+/g, ' '));
      }
      if (cells > LIMITS.cells) { stopped = true; return; }
      out.add(`${number}\t${values.join('\t').replace(/\t+$/, '')}\n`);
    });
    if (stopped || out.full) break;
  }
  return { sheets: names, ...(stopped ? { note: `stopped after ${LIMITS.cells} cells` } : {}) };
}

async function readPptx(bytes, out) {
  const { JSZip } = vendor();
  const zip = await JSZip.loadAsync(bytes);
  const number = (name) => Number(/(\d+)\.xml$/.exec(name)?.[1] || 0);
  const slides = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort((a, b) => number(a) - number(b));
  for (const [index, name] of slides.entries()) {
    const xml = await zip.file(name).async('string');
    let notes = '';
    const rels = zip.file(`ppt/slides/_rels/${name.split('/').pop()}.rels`);
    if (rels) {
      const target = /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/.exec(await rels.async('string'))?.[1];
      const part = target ? zip.file(`ppt/notesSlides/${target}`) : null;
      // The notes page repeats the slide number in a placeholder: lines of digits only are left out.
      if (part) notes = drawingText(await part.async('string')).split('\n').filter((line) => !/^\s*\d+\s*$/.test(line)).join('\n');
    }
    const body = drawingText(xml);
    if (!out.add(`## Slide ${index + 1}\n${body || '(no text)'}\n${notes ? `Notes: ${notes}\n` : ''}\n`)) break;
  }
  return { slides: slides.length };
}

async function readPdf(bytes, out, { now = () => Date.now() } = {}) {
  const { pdfjs, pdfjsWorker } = vendor();
  // Text extraction runs here, in this process (pdf.js's "fake worker"), never in a browser.
  if (!globalThis.pdfjsWorker) globalThis.pdfjsWorker = pdfjsWorker;
  const started = now();
  let document;
  let task;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      enableXfa: false,
      disableAutoFetch: true,
      disableStream: true,
      stopAtErrors: false,
      // Text only: no images decoded past a small size, no extra font data kept.
      maxImageSize: 1024 * 1024,
      fontExtraProperties: false,
      pdfBug: false,
      verbosity: 0,
    });
    document = await task.promise;
  } catch (error) {
    await task?.destroy().catch(() => {});
    if (error?.name === 'PasswordException') throw new DocumentError('The PDF is protected with a password, so its text cannot be read.', 'PASSWORD');
    throw new DocumentError(`The file is not a readable PDF (${cleanMessage(error?.message, 120)}).`, 'BAD_FILE');
  }
  let pages = 0;
  let note = '';
  try {
    const total = document.numPages;
    for (let number = 1; number <= Math.min(total, LIMITS.pdfPages); number += 1) {
      if (now() - started > LIMITS.readMs) { note = `stopped after ${pages} pages (time limit)`; break; }
      const page = await document.getPage(number);
      const content = await page.getTextContent({ includeMarkedContent: false });
      const text = content.items.map((item) => `${item.str || ''}${item.hasEOL ? '\n' : ''}`).join('').replace(/[ \t]+\n/g, '\n').trim();
      page.cleanup();
      pages += 1;
      if (!out.add(`## Page ${number}\n${text || '(no text on this page: it may be a scan)'}\n\n`)) break;
    }
    if (!note && total > LIMITS.pdfPages && !out.full) note = `stopped after ${LIMITS.pdfPages} pages`;
    return { pages: total, ...(note ? { note } : {}) };
  } finally {
    await task.destroy().catch(() => {});
  }
}

/**
 * The text of a document, up to `maxChars` (the caller pages through it). Runs in the separate
 * process or thread of lib/documents/isolate.cjs, never in the app's main process.
 * @param {Buffer} bytes the file
 * @param {'.docx'|'.xlsx'|'.pptx'|'.pdf'} extension
 * @param {{ maxChars?: number, sheet?: string }} options
 * @returns {Promise<{ kind: string, text: string, complete: boolean, details: object }>}
 */
async function readDocument(bytes, extension, { maxChars = LIMITS.extractChars, sheet = '' } = {}) {
  if (!Object.hasOwn(KINDS, extension)) throw new DocumentError('Only .docx, .xlsx, .pptx and .pdf files can be read here.', 'WRONG_EXTENSION');
  const out = collector(0, maxChars);
  let details;
  if (extension === '.pdf') {
    if (bytes.subarray(0, 1024).indexOf('%PDF-') === -1) throw new DocumentError('The file is not a PDF.', 'BAD_FILE');
    details = await readPdf(bytes, out);
  } else {
    checkZip(bytes);
    try {
      if (extension === '.docx') details = await readDocx(bytes, out);
      else if (extension === '.xlsx') details = await readXlsx(bytes, out, { sheet });
      else details = await readPptx(bytes, out);
    } catch (error) {
      if (error instanceof DocumentError) throw error;
      throw new DocumentError(`The file could not be read as a ${KINDS[extension]} (${cleanMessage(error?.message)}).`, 'BAD_FILE');
    }
  }
  return { kind: KINDS[extension], text: out.text, complete: !out.full, details };
}

module.exports = { readDocument, zipEntries, checkZip, drawingText, decodeXml, cellText, KINDS };
