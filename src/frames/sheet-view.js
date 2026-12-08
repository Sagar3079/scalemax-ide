/**
 * An Excel workbook: its sheets as tables that look like the file (column widths, colours, borders,
 * number formats, merged cells, frozen rows), with its pictures and charts. Formulas show the values
 * saved with them; those saved without one are worked out (formulas.js). No macro is ever looked at.
 * Rows are drawn as they are scrolled to.
 */
import { el, ViewError } from './document.js';
import { attr, choices, colourOf, fromHsl, kid, kids, num, openPackage, parseHex, readTheme, relation, toHex, toHsl, under, yes } from './ooxml.js';
import { BUILT_IN, formatCell } from './number-format.js';
import { drawChart } from './charts.js';
import { area, createCalculator, Fault } from './formulas.js';

const CHUNK = 150;
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 256;
const HEAD = 24;
const NUMBERS = 46;

// The 56 colours old workbooks number (from 8 on).
const INDEXED = '000000ffffffff000000ff000000ffffff00ff00ff00ffff800000008000000080808000800080008080c0c0c08080809999ff993366ffffccccffff660066ff80800066ccccccff000080ff00ffffff0000ffff800080800000008080 0000ff00ccffccffffccffccffff9999ccffff99cccc99ffffcc993366ff33cccc99cc00ffcc00ff9900ff6600666699969696003366339966003300333300993300993366333399333333'.replace(/\s/g, '');
const indexed = (index) => (index === 64 ? '000000' : index === 65 ? 'ffffff' : INDEXED.slice(((index < 8 ? index : index - 8) % 56) * 6).slice(0, 6));
// The order theme colours are numbered in.
const THEME = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];

const points = (value) => Math.round((value * 96) / 72);
/** "BC12" → { column: 54, row: 11 } */
export function place(reference) {
  const match = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(reference || '');
  if (!match) return null;
  let column = 0;
  for (const letter of match[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return { column: column - 1, row: Number(match[2]) - 1 };
}
export function columnName(index) {
  let name = '';
  for (let at = index + 1; at > 0; at = Math.floor((at - 1) / 26)) name = String.fromCharCode(65 + ((at - 1) % 26)) + name;
  return name;
}

function colourReader(theme) {
  return (node) => {
    if (!node) return '';
    let rgb;
    if (attr(node, 'rgb')) rgb = parseHex(attr(node, 'rgb').slice(-6));
    else if (attr(node, 'theme') !== null) rgb = parseHex(theme.colours[THEME[num(node, 'theme')]] || '000000');
    else if (attr(node, 'indexed') !== null) rgb = parseHex(indexed(num(node, 'indexed')));
    else return '';
    const tint = num(node, 'tint');
    if (tint) {
      const [h, s, l] = toHsl(rgb);
      rgb = fromHsl([h, s, tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint]);
    }
    return toHex(rgb);
  };
}

const LINES = { thin: '1px solid', hair: '1px dotted', dotted: '1px dotted', dashed: '1px dashed', dashDot: '1px dashed', dashDotDot: '1px dashed', medium: '2px solid', mediumDashed: '2px dashed', thick: '3px solid', double: '3px double' };

// The looks a cell can have, as CSS by number (a cell's `s`).
function readStyles(root, colour) {
  const formats = new Map(kids(kid(root, 'numFmts'), 'numFmt').map((item) => [num(item, 'numFmtId'), attr(item, 'formatCode') || 'General']));
  const flag = (node) => Boolean(node) && attr(node, 'val') !== '0' && attr(node, 'val') !== 'false';
  const fonts = kids(kid(root, 'fonts'), 'font').map((font) => ({
    bold: flag(kid(font, 'b')), italic: flag(kid(font, 'i')), strike: flag(kid(font, 'strike')), underline: Boolean(kid(font, 'u')) && attr(kid(font, 'u'), 'val') !== 'none',
    size: num(kid(font, 'sz'), 'val', 11), name: attr(kid(font, 'name'), 'val') || '', colour: colour(kid(font, 'color')),
  }));
  const fills = kids(kid(root, 'fills'), 'fill').map((fill) => {
    const pattern = kid(fill, 'patternFill');
    if (pattern) return attr(pattern, 'patternType') === 'solid' ? colour(kid(pattern, 'fgColor')) : '';
    return colour(under(kid(kid(fill, 'gradientFill'), 'stop'), 'color'));
  });
  const borders = kids(kid(root, 'borders'), 'border').map((border) => ['top', 'right', 'bottom', 'left'].map((side) => {
    const line = kid(border, side) || (side === 'left' ? kid(border, 'start') : side === 'right' ? kid(border, 'end') : null);
    const style = LINES[attr(line, 'style')];
    return style ? [side, `${style} ${colour(kid(line, 'color')) || '#000000'}`] : null;
  }).filter(Boolean));
  return kids(kid(root, 'cellXfs'), 'xf').map((xf) => {
    const id = num(xf, 'numFmtId');
    const align = kid(xf, 'alignment');
    return {
      format: formats.get(id) || BUILT_IN[id] || 'General', font: fonts[num(xf, 'fontId')] || fonts[0], fill: fills[num(xf, 'fillId')] || '', borders: borders[num(xf, 'borderId')] || [],
      across: attr(align, 'horizontal') || '', down: attr(align, 'vertical') || '', wrap: yes(attr(align, 'wrapText')), indent: num(align, 'indent'), turn: num(align, 'textRotation'),
    };
  });
}

function paint(node, style, usual) {
  const { font, fill, borders, across, down, wrap, indent, turn } = style;
  const css = node.style;
  if (font) {
    if (font.bold) css.fontWeight = '700';
    if (font.italic) css.fontStyle = 'italic';
    if (font.underline || font.strike) css.textDecoration = [font.underline ? 'underline' : '', font.strike ? 'line-through' : ''].join(' ').trim();
    if (font.size !== usual.size) css.fontSize = `${points(font.size)}px`;
    if (font.name && font.name !== usual.name) css.fontFamily = `"${font.name.replace(/["\\]/g, '')}", sans-serif`;
    if (font.colour && font.colour !== '#000000') css.color = font.colour;
  }
  if (fill) css.backgroundColor = fill;
  for (const [side, line] of borders) css.setProperty(`border-${side}`, line);
  const where = { left: 'left', center: 'center', right: 'right', centerContinuous: 'center', justify: 'justify', distributed: 'center', fill: 'left' }[across];
  if (where) css.textAlign = where;
  css.verticalAlign = { top: 'top', center: 'middle' }[down] || 'bottom';
  if (wrap) node.classList.add('is-wrap');
  if (indent) css[where === 'right' ? 'paddingRight' : 'paddingLeft'] = `${indent * 9 + 4}px`;
  if (turn) node.classList.add(turn > 90 ? 'is-down' : 'is-up');
}

function runText(node) {
  const own = kid(node, 't');
  if (own) return own.textContent;
  return kids(node, 'r').map((run) => kid(run, 't')?.textContent || '').join('');
}

export async function open({ bytes, stage, show }) {
  const book = await openPackage(bytes, 'This spreadsheet');
  const workbook = await book.xml(book.root);
  if (workbook?.localName !== 'workbook') throw new ViewError('This spreadsheet could not be shown. Try opening it in its own app.');
  const links = await book.relations(book.root);
  const theme = readTheme(await book.xml(links.of('theme')));
  const colour = colourReader(theme);
  const styles = readStyles(await book.xml(links.of('styles')), colour);
  const strings = kids(await book.xml(links.of('sharedStrings')), 'si').map(runText);
  const date1904 = yes(attr(kid(workbook, 'workbookPr'), 'date1904'));
  const usual = styles[0]?.font || { size: 11, name: '' };
  const every = kids(kid(workbook, 'sheets'), 'sheet').filter((sheet) => links.get(relation(sheet))?.type !== 'chartsheet')
    .map((sheet) => ({ name: attr(sheet, 'name') || 'Sheet', path: links.get(relation(sheet))?.target || '', hidden: /hidden/i.test(attr(sheet, 'state') || '') })).filter((sheet) => sheet.path);
  const sheets = every.filter((sheet) => !sheet.hidden);
  if (!sheets.length) throw new ViewError('There is nothing in this spreadsheet.');
  const scheme = (name) => theme.colours[{ tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2' }[name] || name];

  // ---- Values that were not saved -------------------------------------------------------------
  const unsaved = (cell) => kid(cell, 'f') && !kid(cell, 'v')?.textContent;
  const indexes = new Map();
  async function indexAll() {
    for (const sheet of every) {
      if (indexes.has(sheet.name)) continue;
      const rows = [];
      let next = 0;
      for (const row of kids(kid(await book.xml(sheet.path), 'sheetData'), 'row')) {
        const at = attr(row, 'r') ? num(row, 'r') - 1 : next;
        next = at + 1;
        let column = 0;
        const cells = new Map();
        for (const cell of kids(row, 'c')) {
          column = place(attr(cell, 'r'))?.column ?? column;
          cells.set(column, cell);
          column += 1;
        }
        if (at < MAX_ROWS * 10) rows[at] = cells;
      }
      indexes.set(sheet.name, rows);
    }
  }
  const named = new Map(kids(kid(workbook, 'definedNames'), 'definedName').map((item) => [(attr(item, 'name') || '').toLowerCase(), item.textContent]));
  const sheetNamed = (name) => every.find((sheet) => sheet.name.toLowerCase() === name.toLowerCase())?.name ?? name;
  const calculator = createCalculator({
    rows: (name) => indexes.get(sheetNamed(name))?.length ?? 0,
    name: (name) => named.get(name.toLowerCase()) || '',
    cell(name, row, column) {
      const cell = indexes.get(sheetNamed(name))?.[row]?.get(column);
      if (!cell) return null;
      if (unsaved(cell)) return { formula: kid(cell, 'f').textContent || '?' };
      const raw = kid(cell, 'v')?.textContent;
      switch (attr(cell, 't')) {
        case 'inlineStr': return { value: runText(kid(cell, 'is')) };
        case 's': return { value: strings[Number(raw)] ?? '' };
        case 'str': return { value: raw ?? '' };
        case 'b': return { value: raw === '1' };
        case 'e': return { fault: raw || '#N/A' };
        default: return { value: raw === undefined || raw === '' ? null : Number(raw) };
      }
    },
  });
  // The cells a chart is drawn from.
  function lookup(formula) {
    const match = /^\(?(?:'((?:[^']|'')+)'|([^'!]+))!(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)\)?$/.exec(formula.trim());
    if (!match) return { values: [], format: 'General' };
    const name = sheetNamed((match[1] || match[2]).replaceAll("''", "'"));
    try {
      const { top, left } = area(match[3], 0);
      const style = styles[num(indexes.get(name)?.[top]?.get(left), 's')];
      return { values: calculator.range(name, match[3].replaceAll('$', '')).flat(), format: style?.format || 'General' };
    } catch {
      return { values: [], format: 'General' };
    }
  }

  const board = el('div', 'sheets');
  stage.replaceChildren(board);
  if (usual.name) board.style.fontFamily = `"${usual.name.replace(/["\\]/g, '')}", "Segoe UI", system-ui, sans-serif`;
  board.style.fontSize = `${points(usual.size)}px`;

  let token = 0;
  async function draw(index) {
    const mine = (token += 1);
    board.replaceChildren(el('p', 'sheet-note', 'Opening…'));
    const path = sheets[index].path;
    const root = await book.xml(path);
    if (mine !== token) return;
    if (!root) { board.replaceChildren(el('p', 'sheet-note', 'This sheet could not be shown.')); return; }
    if (kid(root, 'drawing') || [...root.getElementsByTagNameNS('*', 'c')].some(unsaved)) await indexAll();
    if (mine !== token) return;
    const sheet = { ...readSheet(root), name: sheets[index].name };
    if (!sheet.columns) { board.replaceChildren(el('p', 'sheet-note', 'This sheet is empty.')); }
    else grid(sheet);
    await pictures(root, path, sheet, mine);
  }

  function readSheet(root) {
    const view = under(root, 'sheetViews', 'sheetView');
    const pane = kid(view, 'pane');
    const frozen = /^frozen/.test(attr(pane, 'state') || '') ? Math.min(30, num(pane, 'ySplit')) : 0;
    const format = kid(root, 'sheetFormatPr');
    const widthOf = (characters) => Math.max(0, Math.round(characters * 7 + 5));
    const usualWidth = widthOf(num(format, 'defaultColWidth', num(format, 'baseColWidth', 8) + 0.71));
    const usualHeight = points(num(format, 'defaultRowHeight', 15));
    const rows = [];
    const merges = new Map();
    const covered = new Set();
    let columns = 0;
    for (const merge of kids(kid(root, 'mergeCells'), 'mergeCell')) {
      const [from, to] = (attr(merge, 'ref') || '').split(':').map(place);
      if (!from || !to || to.row - from.row > 2000) continue;
      const wide = Math.min(to.column, MAX_COLUMNS - 1) - from.column + 1;
      merges.set(`${from.row},${from.column}`, { wide, tall: to.row - from.row + 1 });
      for (let row = from.row; row <= to.row; row += 1) for (let column = from.column; column < from.column + wide; column += 1) if (row !== from.row || column !== from.column) covered.add(`${row},${column}`);
      columns = Math.max(columns, from.column + wide);
    }
    let next = 0;
    let more = false;
    for (const row of kids(kid(root, 'sheetData'), 'row')) {
      const at = attr(row, 'r') ? num(row, 'r') - 1 : next;
      next = at + 1;
      if (at >= MAX_ROWS) { more = true; break; }
      const cells = new Map();
      let column = 0;
      for (const cell of kids(row, 'c')) {
        const spot = place(attr(cell, 'r'));
        if (spot) column = spot.column;
        if (column < MAX_COLUMNS) {
          cells.set(column, cell);
          // A cell that only has a look stretches the sheet when the look can be seen.
          const style = styles[num(cell, 's')];
          if (kid(cell, 'v') || kid(cell, 'is') || kid(cell, 'f') || style?.fill || style?.borders.length) columns = Math.max(columns, column + 1);
        }
        column += 1;
      }
      rows[at] = { cells, height: attr(row, 'ht') ? points(num(row, 'ht')) : 0, hidden: yes(attr(row, 'hidden')) };
    }
    // A little empty sheet around it, as in Excel.
    if (columns) {
      columns = Math.min(MAX_COLUMNS, Math.max(columns + 6, 16));
      if (rows.length < 40) rows.length = 40;
    }
    const widths = new Array(columns).fill(usualWidth);
    for (const col of kids(kid(root, 'cols'), 'col')) {
      for (let at = num(col, 'min') - 1; at < Math.min(columns, num(col, 'max')); at += 1) widths[at] = yes(attr(col, 'hidden')) ? 0 : widthOf(num(col, 'width', 9.14));
    }
    // Merged cells may reach below the last row that has something.
    for (const [key, { tall }] of merges) { const end = Number(key.split(',')[0]) + tall; if (end <= MAX_ROWS && rows.length < end) rows.length = end; }
    return { rows, columns, widths, merges, covered, frozen, usualHeight, usualWidth, more, lines: attr(view, 'showGridLines') !== '0' };
  }

  const heightOf = (sheet, at) => (sheet.rows[at]?.hidden ? 0 : sheet.rows[at]?.height || sheet.usualHeight);

  function value(cell, name, row, column) {
    const type = attr(cell, 't') || 'n';
    const raw = kid(cell, 'v')?.textContent;
    const style = styles[num(cell, 's')] || styles[0] || { format: 'General', borders: [] };
    if (unsaved(cell)) {
      let result;
      try {
        result = calculator.valueAt(name, row, column);
      } catch (error) {
        return error instanceof Fault ? { text: error.message, kind: 'centre', style } : { text: `=${kid(cell, 'f').textContent}`, kind: 'formula', style };
      }
      if (typeof result === 'number') return { ...formatCell(result, style.format, { date1904 }), kind: 'number', style };
      return typeof result === 'boolean' ? { text: String(result).toUpperCase(), kind: 'centre', style } : { text: formatCell(result, style.format).text, kind: 'text', style };
    }
    if (type === 'inlineStr') return { text: runText(kid(cell, 'is')), kind: 'text', style };
    if (raw === undefined || raw === '') return { text: '', kind: '', style };
    if (type === 's') return { text: formatCell(strings[Number(raw)] ?? '', style.format).text, kind: 'text', style };
    if (type === 'str') return { text: formatCell(raw, style.format).text, kind: 'text', style };
    if (type === 'b') return { text: raw === '1' ? 'TRUE' : 'FALSE', kind: 'centre', style };
    if (type === 'e') return { text: raw, kind: 'centre', style };
    if (type === 'd') return { text: raw.replace('T', ' ').replace(/\.\d+Z?$/, ''), kind: 'number', style };
    const number = Number(raw);
    if (!Number.isFinite(number)) return { text: raw, kind: 'text', style };
    return { ...formatCell(number, style.format, { date1904 }), kind: 'number', style };
  }

  function grid(sheet) {
    const table = el('table', `sheet${sheet.lines ? '' : ' no-lines'}`);
    const total = sheet.widths.reduce((sum, width) => sum + width, NUMBERS);
    table.style.width = `${total}px`;
    const group = el('colgroup');
    for (const width of [NUMBERS, ...sheet.widths]) {
      const col = el('col');
      col.style.width = `${width}px`;
      group.append(col);
    }
    const head = el('thead');
    const names = el('tr');
    names.append(el('th', 'corner'));
    for (let column = 0; column < sheet.columns; column += 1) names.append(el('th', sheet.widths[column] ? '' : 'is-hidden', columnName(column)));
    head.append(names);
    table.append(group, head);

    let top = HEAD;
    function line(at) {
      const data = sheet.rows[at];
      const row = el('tr');
      const height = heightOf(sheet, at);
      row.style.height = `${height}px`;
      if (data?.hidden) row.hidden = true;
      const number = el('th', '', String(at + 1));
      number.scope = 'row';
      row.append(number);
      if (at < sheet.frozen && !data?.hidden) {
        row.classList.add('is-frozen');
        row.style.setProperty('--top', `${top}px`);
        top += height;
      }
      for (let column = 0; column < sheet.columns; column += 1) {
        if (sheet.covered.has(`${at},${column}`)) continue;
        const cell = el('td');
        const source = data?.cells.get(column);
        const merge = sheet.merges.get(`${at},${column}`);
        if (merge) {
          if (merge.wide > 1) cell.colSpan = merge.wide;
          if (merge.tall > 1) cell.rowSpan = Math.min(merge.tall, sheet.rows.length - at);
        }
        if (source) {
          const { text, kind, style, colour: ink } = value(source, sheet.name, at, column);
          if (kind === 'number') cell.classList.add('is-number');
          else if (kind) cell.classList.add(`is-${kind}`);
          paint(cell, style, usual);
          if (ink) cell.style.color = ink;
          if (text) {
            // Long words run on over empty cells beside them, as in Excel; a number never does.
            const beside = data.cells.get(column + 1);
            const spills = kind === 'text' && !style.wrap && !merge && !text.includes('\n') && (!beside || (!kid(beside, 'v') && !kid(beside, 'is') && !kid(beside, 'f')));
            if (spills) cell.classList.add('is-spill');
            if (text.includes('\n')) cell.classList.add('is-wrap');
            const room = sheet.widths.slice(column, column + (merge?.wide || 1)).reduce((sum, width) => sum + width, 0);
            cell.append(el('div', 'cell', kind === 'number' && !style.wrap && text.length * points(style.font?.size || 11) * 0.5 > room && room < 60 ? '#'.repeat(Math.max(1, Math.floor(room / 8))) : text));
          }
        }
        row.append(cell);
      }
      return row;
    }

    board.replaceChildren(table);
    let drawn = 0;
    const end = el('div', 'sheet-end');
    function moreRows() {
      const body = el('tbody');
      const to = Math.min(sheet.rows.length, drawn + CHUNK);
      for (let at = drawn; at < to; at += 1) body.append(line(at));
      drawn = to;
      table.append(body);
      if (drawn >= sheet.rows.length) {
        watcher.disconnect();
        end.remove();
        if (sheet.more) board.append(el('p', 'sheet-note', `These are the first ${MAX_ROWS.toLocaleString('en')} rows. Open it in its own app to see the rest.`));
      } else {
        // Asked again: the end may still be on screen.
        watcher.unobserve(end);
        watcher.observe(end);
      }
    }
    const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) moreRows(); }, { root: stage, rootMargin: '800px' });
    board.append(end);
    moreRows();
  }

  // Pictures and charts lie over the cells, where the file puts them.
  async function pictures(root, path, sheet, mine) {
    const id = relation(kid(root, 'drawing'));
    if (!id) return;
    const part = (await book.relations(path)).get(id)?.target;
    const drawing = part ? await book.xml(part) : null;
    if (!drawing || mine !== token) return;
    const inside = await book.relations(part);
    const layer = el('div', 'sheet-layer');
    const emu = (value) => value / 9525;
    const along = (count, size) => { let sum = 0; for (let at = 0; at < count; at += 1) sum += size(at); return sum; };
    const spot = (node) => ({
      x: NUMBERS + along(Number(kid(node, 'col')?.textContent || 0), (at) => sheet.widths[at] ?? sheet.usualWidth) + emu(Number(kid(node, 'colOff')?.textContent || 0)),
      y: HEAD + along(Number(kid(node, 'row')?.textContent || 0), (at) => heightOf(sheet, at)) + emu(Number(kid(node, 'rowOff')?.textContent || 0)),
    });
    for (const anchor of choices(drawing)) {
      const from = kid(anchor, 'from') ? spot(kid(anchor, 'from')) : kid(anchor, 'pos') ? { x: NUMBERS + emu(num(kid(anchor, 'pos'), 'x')), y: HEAD + emu(num(kid(anchor, 'pos'), 'y')) } : null;
      if (!from) continue;
      const to = kid(anchor, 'to') ? spot(kid(anchor, 'to')) : null;
      const width = to ? to.x - from.x : emu(num(kid(anchor, 'ext'), 'cx'));
      const height = to ? to.y - from.y : emu(num(kid(anchor, 'ext'), 'cy'));
      if (!(width > 2 && height > 2)) continue;
      const box = el('div', 'sheet-thing');
      Object.assign(box.style, { left: `${from.x}px`, top: `${from.y}px`, width: `${width}px`, height: `${height}px` });
      for (const thing of choices(anchor)) {
        if (thing.localName === 'pic') {
          const blip = under(thing, 'blipFill', 'blip');
          const url = await book.picture(inside.get(relation(blip, 'embed'))?.target);
          if (!url) continue;
          const image = el('img');
          image.alt = attr(under(thing, 'nvPicPr', 'cNvPr'), 'descr') || '';
          image.src = url;
          box.append(image);
        } else if (thing.localName === 'graphicFrame') {
          const chart = under(thing, 'graphic', 'graphicData', 'chart');
          const chartRoot = chart ? await book.xml(inside.get(relation(chart))?.target) : null;
          if (chartRoot) {
            box.classList.add('is-chart');
            box.append(drawChart(chartRoot, scheme, Math.round(width), Math.round(height), lookup));
          }
        } else if (thing.localName === 'sp') {
          const fill = colourOf(under(thing, 'spPr', 'solidFill'), scheme);
          if (fill) box.style.background = fill;
          box.append(el('div', 'sheet-words', [...thing.getElementsByTagNameNS('*', 't')].map((item) => item.textContent).join(' ')));
        }
      }
      if (box.childElementCount) layer.append(box);
    }
    if (mine === token && layer.childElementCount) board.append(layer);
  }

  show({
    pages: [], padding: 0,
    tabs: { names: sheets.map((sheet) => sheet.name), show: (index) => void draw(index) },
    layout(scale) { board.style.zoom = String(scale); },
  });
}
