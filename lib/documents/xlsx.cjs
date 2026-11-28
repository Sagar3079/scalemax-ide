'use strict';

// Excel workbooks (.xlsx) with ExcelJS (lib/vendor/documents.cjs): a new workbook from sheets of
// typed cells (document_write_xlsx), and cells set in an existing one (document_update_xlsx).
//
// A cell is text, a number, a boolean, null (empty), or an object:
//   { formula: 'SUM(B2:B9)', format?, bold? }   a formula (a leading "=" is fine)
//   { date: '2026-11-29', format? }              a date (ISO), shown as yyyy-mm-dd by default
//   { value, format?, bold? }                    text, number or boolean with a number format
// Text is always text: "=1+1" as a string is stored as those characters, never as a formula.
// Formulas that reach outside the workbook when it is opened (WEBSERVICE, RTD, DDE links,
// external workbook references) are refused.

const { DocumentError, LIMITS, isRecord, text, whole, list } = require('./common.cjs');
const { vendor } = require('./vendor.cjs');
const { checkZip } = require('./zip.cjs');

const SHEET_NAME = /^[^[\]:*?/\\]{1,31}$/;
const CELL = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/;
const FORMAT = /^[^\x00-\x1f]{1,100}$/;
const OUTSIDE = /\b(?:WEBSERVICE|FILTERXML|RTD|CALL|REGISTER(?:\.ID)?|EXEC|DDE|DDEAUTO|IMPORTXML|IMPORTDATA|IMPORTHTML|IMPORTRANGE|IMPORTFEED|IMAGE)\s*\(/i;
const HEADER_FILL = 'FFF2F2F2';

/** Parts of a workbook ExcelJS does not keep when it saves it again. */
const LOST_FEATURES = [
  [/^xl\/charts\//, 'charts'],
  [/^xl\/pivotTables\//, 'pivot tables'],
  [/^xl\/pivotCache\//, 'pivot tables'],
  [/^xl\/slicers\//, 'slicers'],
  [/^xl\/slicerCaches\//, 'slicers'],
  [/^xl\/timelines\//, 'timelines'],
  [/^xl\/vbaProject\.bin$/i, 'macros'],
  [/^xl\/externalLinks\//, 'links to other workbooks'],
  [/^xl\/activeX\//, 'form controls'],
  [/^xl\/ctrlProps\//, 'form controls'],
  [/^xl\/embeddings\//, 'embedded objects'],
  [/^xl\/model\//, 'a data model'],
  [/^xl\/connections\.xml$/, 'data connections'],
];

/** Which of LOST_FEATURES a workbook has, from the names of its parts. */
function lostFeatures(names) {
  const found = new Set();
  for (const name of names) for (const [pattern, label] of LOST_FEATURES) if (pattern.test(name)) found.add(label);
  return [...found];
}

/** The formula without "=", refused when it reaches outside the workbook. */
function checkFormula(value, name) {
  const formula = text(value, name, { max: LIMITS.formulaChars, required: true }).trim().replace(/^=+/, '');
  if (!formula) throw new DocumentError(`"${name}" must not be empty.`);
  // Quoted strings blanked out with the same length, so positions still match the formula.
  const bare = formula.replace(/"(?:[^"]|"")*"/g, (match) => `"${'_'.repeat(match.length - 2)}"`);
  // Outside quoted strings: no "|" (DDE links such as cmd|' /C calc'!A1), no reference to another
  // workbook ('[book.xlsx]Sheet'!A1, [1]Sheet!A1, which can be web addresses), no function that
  // fetches. Table references such as Table1[Amount] are fine.
  if (/\|/.test(bare) || EXTERNAL.test(bare) || OUTSIDE.test(bare) || dataLink(formula, bare)) {
    throw new DocumentError(`"${name}" reaches outside the workbook (web requests, links to other files or programs, or a link built from the workbook's data), so it was refused.`, 'FORMULA_REFUSED');
  }
  return formula;
}

// A sheet name with a workbook in brackets before it, then "!".
const EXTERNAL = /\[[^\][]*\][^!(),;"&+\-*/^=<>[\]]*'?!/;

/**
 * True when a HYPERLINK's address is anything but one quoted string: an address built from cells
 * or by joining text sends the workbook's data to it when the link is clicked.
 */
function dataLink(formula, bare) {
  for (const match of bare.matchAll(/\bHYPERLINK\s*\(/gi)) {
    let at = match.index + match[0].length;
    let depth = 0;
    const from = at;
    for (; at < bare.length; at += 1) {
      const char = bare[at];
      if (char === '(') depth += 1;
      else if (char === ')') { if (depth === 0) break; depth -= 1; }
      else if (char === ',' && depth === 0) break;
    }
    if (!/^\s*"(?:[^"]|"")*"\s*$/.test(formula.slice(from, at))) return true;
  }
  return false;
}

function checkFormat(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !FORMAT.test(value)) throw new DocumentError(`"${name}" must be a number format such as "#,##0.00", "0%" or "yyyy-mm-dd".`);
  return value;
}

function checkDate(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)) {
    throw new DocumentError(`"${name}" must be an ISO date such as "2026-11-29" or "2026-11-29T14:30".`);
  }
  // A date without a zone is that day and time wherever the workbook is opened (Excel has no zones).
  const iso = value.replace(' ', 'T');
  const zoned = /(?:Z|[+-]\d{2}:\d{2})$/.test(iso);
  const date = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : zoned ? iso : `${iso}Z`);
  if (Number.isNaN(date.getTime()) || (!zoned && date.toISOString().slice(0, 10) !== iso.slice(0, 10))) throw new DocumentError(`"${name}" is not a real date.`);
  return date;
}

/** A cell as { value, format, bold } for ExcelJS (value null for an empty cell). */
function checkCell(value, name) {
  if (value === null || value === undefined) return { value: null, format: null, bold: false };
  if (typeof value === 'string') return { value: text(value, name, { max: 32_767 }), format: null, bold: false };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DocumentError(`"${name}" must be a finite number.`);
    return { value, format: null, bold: false };
  }
  if (typeof value === 'boolean') return { value, format: null, bold: false };
  if (!isRecord(value)) throw new DocumentError(`"${name}" must be text, a number, a boolean, null, or { formula | date | value }.`);
  const format = checkFormat(value.format, `${name}.format`);
  const bold = value.bold === true;
  const kinds = ['formula', 'date', 'value'].filter((key) => value[key] !== undefined);
  if (kinds.length > 1) throw new DocumentError(`"${name}" must have one of "formula", "date" or "value", not several.`);
  if (value.formula !== undefined) return { value: { formula: checkFormula(value.formula, `${name}.formula`) }, format, bold };
  if (value.date !== undefined) return { value: checkDate(value.date, `${name}.date`), format: format || 'yyyy-mm-dd', bold };
  if (isRecord(value.value) || Array.isArray(value.value)) throw new DocumentError(`"${name}.value" must be text, a number or a boolean.`);
  const inner = checkCell(value.value === undefined ? null : value.value, `${name}.value`);
  return { value: inner.value, format, bold };
}

function sheetName(value, name, seen) {
  const result = text(value, name, { max: 31, required: true }).trim();
  if (!SHEET_NAME.test(result) || result.startsWith("'") || result.endsWith("'")) throw new DocumentError(`"${name}" must be 1 to 31 characters without [ ] : * ? / \\ and not start or end with an apostrophe.`);
  const key = result.toLowerCase();
  if (seen.has(key)) throw new DocumentError(`Two sheets are called "${result}".`);
  seen.add(key);
  return result;
}

/** The checked workbook: { sheets: [{ name, header, rows, columns, freeze, filter }] }. */
function normalizeWorkbook(input) {
  if (!isRecord(input)) throw new DocumentError('The workbook must be an object with "sheets".');
  const seen = new Set();
  let cells = 0;
  const sheets = list(input.sheets, 'sheets', { max: LIMITS.sheets }).map((sheet, s) => {
    const where = `sheets[${s}]`;
    if (!isRecord(sheet)) throw new DocumentError(`"${where}" must be { name, rows }.`);
    const name = sheetName(sheet.name, `${where}.name`, seen);
    const header = sheet.header === undefined || sheet.header === null ? null
      : list(sheet.header, `${where}.header`, { max: 16_384 }).map((cell, c) => text(cell, `${where}.header[${c}]`, { max: 255 }));
    const rows = list(sheet.rows ?? [], `${where}.rows`, { max: LIMITS.sheetRows }).map((row, r) => list(row, `${where}.rows[${r}]`, { max: 16_384 }).map((cell, c) => {
      cells += 1;
      if (cells > LIMITS.cells) throw new DocumentError(`A workbook may have at most ${LIMITS.cells} cells; split it into several files.`, 'TOO_LARGE');
      return checkCell(cell, `${where}.rows[${r}][${c}]`);
    }));
    const columns = list(sheet.columns, `${where}.columns`, { max: 16_384, required: false }).map((column, c) => {
      if (!isRecord(column)) throw new DocumentError(`"${where}.columns[${c}]" must be { width?, format? }.`);
      const width = column.width === undefined || column.width === null ? null : Number(column.width);
      if (width !== null && (!Number.isFinite(width) || width < 1 || width > 255)) throw new DocumentError(`"${where}.columns[${c}].width" must be from 1 to 255 characters.`);
      return { width, format: checkFormat(column.format, `${where}.columns[${c}].format`) };
    });
    const freeze = sheet.freeze === undefined || sheet.freeze === null
      ? { rows: header ? 1 : 0, columns: 0 }
      : isRecord(sheet.freeze)
        ? { rows: whole(sheet.freeze.rows, `${where}.freeze.rows`, { min: 0, max: 1000, fallback: 0 }), columns: whole(sheet.freeze.columns, `${where}.freeze.columns`, { min: 0, max: 100, fallback: 0 }) }
        : (() => { throw new DocumentError(`"${where}.freeze" must be { rows, columns }.`); })();
    const filter = sheet.filter === true;
    if (filter && !header) throw new DocumentError(`"${where}.filter" needs a "header" row to filter by.`);
    return { name, header, rows, columns, freeze, filter };
  });
  if (!sheets.length) throw new DocumentError('"sheets" must not be empty.');
  return { sheets };
}

function columnLetters(index) {
  let value = index;
  let letters = '';
  while (value > 0) {
    const rest = (value - 1) % 26;
    letters = String.fromCharCode(65 + rest) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

function setCell(cell, checked, columnFormat = null) {
  cell.value = checked.value;
  const format = checked.format || columnFormat;
  if (format && checked.value !== null) cell.numFmt = format;
  if (checked.bold) cell.font = { ...(cell.font || {}), bold: true };
}

/** A new workbook as bytes. */
async function writeXlsx(model) {
  const { ExcelJS } = vendor();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ScaleMax';
  for (const sheet of model.sheets) {
    const views = sheet.freeze.rows || sheet.freeze.columns
      ? [{ state: 'frozen', xSplit: sheet.freeze.columns, ySplit: sheet.freeze.rows }]
      : [];
    const worksheet = workbook.addWorksheet(sheet.name, { views });
    let rowNumber = 1;
    if (sheet.header) {
      const row = worksheet.getRow(rowNumber);
      sheet.header.forEach((value, index) => {
        const cell = row.getCell(index + 1);
        cell.value = value;
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
        cell.border = { bottom: { style: 'thin', color: { argb: 'FFBFBFBF' } } };
        cell.alignment = { vertical: 'middle' };
      });
      row.commit?.();
      rowNumber += 1;
    }
    for (const cells of sheet.rows) {
      const row = worksheet.getRow(rowNumber);
      cells.forEach((checked, index) => {
        if (checked.value === null && !checked.format) return;
        setCell(row.getCell(index + 1), checked, sheet.columns[index]?.format || null);
      });
      rowNumber += 1;
    }
    sheet.columns.forEach((column, index) => {
      if (column.width) worksheet.getColumn(index + 1).width = column.width;
    });
    if (sheet.filter) {
      worksheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.header.length } };
    }
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** The checked updates: [{ sheet, cell, checked }]. */
function normalizeUpdates(input) {
  const updates = list(input, 'updates', { max: LIMITS.updates }).map((update, index) => {
    const where = `updates[${index}]`;
    if (!isRecord(update)) throw new DocumentError(`"${where}" must be { sheet, cell, value | formula | date }.`);
    const sheet = text(update.sheet, `${where}.sheet`, { max: 31, required: true }).trim();
    const cell = text(update.cell, `${where}.cell`, { max: 10, required: true }).trim().toUpperCase();
    if (!CELL.test(cell)) throw new DocumentError(`"${where}.cell" must be a cell such as "B3".`);
    const { sheet: _sheet, cell: _cell, ...rest } = update;
    const checked = rest.formula !== undefined || rest.date !== undefined || rest.format !== undefined || rest.bold !== undefined
      ? checkCell(rest, where)
      : checkCell(rest.value === undefined ? null : rest.value, `${where}.value`);
    return { sheet, cell, checked };
  });
  if (!updates.length) throw new DocumentError('"updates" must not be empty.');
  return updates;
}

/**
 * Sets cells in an existing workbook. Refused when the workbook has parts ExcelJS would drop
 * (charts, pivot tables, macros, …) unless `allowLoss`.
 * @returns {Promise<{ bytes: Buffer, changed: number, sheets: string[] }>}
 */
async function updateXlsx(bytes, updates, { allowLoss = false } = {}) {
  // Every part unpacked once here first, with the size it declares as the limit (lib/documents/zip.cjs).
  const lost = lostFeatures(checkZip(bytes).map((entry) => entry.name));
  if (lost.length && !allowLoss) {
    throw new DocumentError(`This workbook has ${lost.join(', ')}, which would be lost when it is saved here. Write a new workbook with document_write_xlsx instead, or set allow_feature_loss to true if the user agrees to lose them.`, 'FEATURES_LOST');
  }
  const { ExcelJS } = vendor();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const names = workbook.worksheets.map((sheet) => sheet.name);
  const touched = new Set();
  for (const update of updates) {
    const worksheet = workbook.worksheets.find((sheet) => sheet.name === update.sheet)
      || workbook.worksheets.find((sheet) => sheet.name.toLowerCase() === update.sheet.toLowerCase());
    if (!worksheet) throw new DocumentError(`The workbook has no sheet "${update.sheet}". Its sheets: ${names.map((name) => `"${name}"`).join(', ')}.`, 'NO_SHEET');
    const cell = worksheet.getCell(update.cell);
    setCell(cell, update.checked);
    touched.add(worksheet.name);
  }
  return { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), changed: updates.length, sheets: [...touched] };
}

module.exports = { normalizeWorkbook, normalizeUpdates, writeXlsx, updateXlsx, lostFeatures, checkFormula, checkCell, columnLetters };
