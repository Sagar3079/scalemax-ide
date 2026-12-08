/**
 * A cell's number the way Excel shows it: formatNumber(1234.5, '#,##0.00') → "1,234.50". Handles
 * the formats people meet: general, decimals, thousands, percent, currency, scientific, dates and
 * times, text, and the positive;negative;zero;text sections with colours. Pure; tested in
 * test/number-format.test.mjs.
 */

/** The formats a workbook names by number only. */
export const BUILT_IN = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yyyy h:mm',
  37: '#,##0;(#,##0)', 38: '#,##0;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)',
  44: '_($* #,##0.00_)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@',
};
const COLOURS = { black: '#000000', blue: '#0000ff', cyan: '#00a3a3', green: '#008000', magenta: '#c000c0', red: '#d00000', white: '#ffffff', yellow: '#a08000' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (value, size) => String(value).padStart(size, '0');

// A format taken apart at its own characters: quoted words and [brackets] are one piece each.
function pieces(code) {
  return code.match(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*.|AM\/PM|A\/P|General|E[+-]0+|y+|m+|d+|h+|s+(?:\.0+)?|[0#?.,]+|./gi) || [];
}
function sections(code) {
  const result = [[]];
  for (const piece of pieces(code)) {
    if (piece === ';') result.push([]);
    else result.at(-1).push(piece);
  }
  return result;
}
const isDatePiece = (piece) => /^(?:y+|m+|d+|h+|s+(?:\.0+)?|AM\/PM|A\/P|\[(?:h+|m+|s+)\])$/i.test(piece);

/** Whether a format shows a number as a date or a time. */
export function isDateFormat(code) {
  return sections(code || 'General')[0].some(isDatePiece);
}

/** A number as Excel's "General" shows it. */
export function general(value) {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return '0';
  const size = Math.abs(value);
  if (size >= 1e11 || size < 1e-9) return value.toExponential(5).replace(/\.?0+e/, 'E').replace(/e/, 'E').replace(/E([+-])(\d)$/, 'E$10$2');
  return String(Number(value.toPrecision(11)));
}

/** A date's parts from Excel's day number (days since 1900, or since 1904 in some workbooks). */
export function dateParts(serial, date1904 = false) {
  // Excel counts a 29 February 1900 that never was.
  const days = serial + (date1904 ? 1462 : 0) + (!date1904 && serial < 60 ? 1 : 0);
  return new Date(Math.round((days - 25569) * 86400_000));
}

function dateText(parts, value, date1904) {
  const twelve = parts.some((piece) => /^(?:AM\/PM|A\/P)$/i.test(piece));
  const fraction = parts.map((piece) => /^s+\.(0+)$/i.exec(piece)?.[1].length || 0).reduce((most, size) => Math.max(most, size), 0);
  // Rounded to what is shown, so 59.9996 seconds is the next minute.
  const unit = 86400 * 10 ** fraction;
  const serial = Math.round(value * unit) / unit;
  const date = dateParts(serial, date1904);
  const hour = date.getUTCHours();
  const seconds = Math.round(serial * 86400 * 10 ** fraction) / 10 ** fraction;
  let text = '';
  parts.forEach((piece, index) => {
    const lower = piece.toLowerCase();
    const size = piece.length;
    const near = (from, by) => {
      for (let at = from + by; at >= 0 && at < parts.length; at += by) if (isDatePiece(parts[at])) return parts[at].toLowerCase();
      return '';
    };
    if (lower === '[h]' || lower === '[hh]') text += pad(Math.floor(seconds / 3600), lower.length - 2);
    else if (lower === '[m]' || lower === '[mm]') text += pad(Math.floor(seconds / 60), lower.length - 2);
    else if (lower === '[s]' || lower === '[ss]') text += pad(Math.floor(seconds), lower.length - 2);
    else if (/^y/.test(lower)) text += size <= 2 ? pad(date.getUTCFullYear() % 100, 2) : date.getUTCFullYear();
    else if (/^m/.test(lower)) {
      // Minutes after an hour or before seconds; months everywhere else.
      if (/^\[?h/.test(near(index, -1)) || /^\[?s/.test(near(index, 1))) text += pad(date.getUTCMinutes(), Math.min(size, 2));
      else text += size === 1 ? date.getUTCMonth() + 1 : size === 2 ? pad(date.getUTCMonth() + 1, 2) : size === 5 ? MONTHS[date.getUTCMonth()][0] : size === 3 ? MONTHS[date.getUTCMonth()].slice(0, 3) : MONTHS[date.getUTCMonth()];
    } else if (/^d/.test(lower)) text += size === 1 ? date.getUTCDate() : size === 2 ? pad(date.getUTCDate(), 2) : size === 3 ? DAYS[date.getUTCDay()].slice(0, 3) : DAYS[date.getUTCDay()];
    else if (/^h/.test(lower)) text += pad(twelve ? hour % 12 || 12 : hour, Math.min(size, 2));
    else if (/^s/.test(lower)) text += pad(date.getUTCSeconds(), Math.min(/^s+/.exec(lower)[0].length, 2)) + (fraction ? `.${pad(Math.round((seconds % 1) * 10 ** fraction), fraction)}` : '');
    else if (lower === 'am/pm') text += hour < 12 ? 'AM' : 'PM';
    else if (lower === 'a/p') text += hour < 12 ? 'A' : 'P';
    else text += literal(piece);
  });
  return text;
}

// What a piece that is not a number's or a date's says by itself.
function literal(piece) {
  if (piece.startsWith('"')) return piece.slice(1, -1);
  if (piece.startsWith('\\')) return piece.slice(1);
  if (piece.startsWith('_')) return ' ';
  if (piece.startsWith('*')) return '';
  if (piece.startsWith('[')) {
    // [$€-407]: a currency with its language.
    const currency = /^\[\$([^-\]]*)/.exec(piece);
    return currency ? currency[1] : '';
  }
  return piece;
}

// The digits a pattern like "#,##0.00" makes of a positive number.
function digits(value, pattern) {
  const [whole = '', decimals = ''] = pattern.split('.');
  const places = (decimals.match(/[0#?]/g) || []).length;
  const least = (decimals.match(/[0?]/g) || []).length;
  let [integer, fraction = ''] = value.toFixed(Math.min(places, 20)).split('.');
  while (fraction.length > least && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  const minimum = (whole.match(/0/g) || []).length;
  if (integer === '0' && !minimum) integer = '';
  integer = integer.padStart(minimum, '0');
  if (/,/.test(whole)) integer = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return integer + (fraction || (pattern.includes('.') && places) ? (fraction ? `.${fraction}` : least ? '.' : '') : '');
}

function numberText(parts, value) {
  let amount = value;
  for (const piece of parts) if (piece === '%') amount *= 100;
  const patterns = parts.map((piece, index) => ({ piece, index })).filter(({ piece }) => /^[0#?.,]*[0#?][0#?.,]*$/.test(piece));
  if (!patterns.length) return parts.map(literal).join('');
  // A fraction ("# ?/?"), which is rare: a plain number.
  if (parts.includes('/')) return general(value);
  const first = patterns[0].index;
  let pattern = patterns[0].piece;
  // Commas at the end divide by a thousand each ("0.0,," is millions).
  const thousands = /,+$/.exec(pattern)?.[0].length || 0;
  if (thousands) {
    amount /= 1000 ** thousands;
    pattern = pattern.slice(0, -thousands);
  }
  const power = parts.find((piece) => /^E[+-]0+$/i.test(piece));
  let shown;
  if (power) {
    const exponent = amount ? Math.floor(Math.log10(Math.abs(amount))) : 0;
    const sign = exponent < 0 ? '-' : power[1] === '+' ? '+' : '';
    shown = `${digits(amount / 10 ** exponent, pattern)}E${sign}${pad(Math.abs(exponent), power.length - 2)}`;
  } else if (patterns.length > 1) {
    // Digits with words between them ("000-00-0000"): filled from the right.
    const total = patterns.map((item) => item.piece).join('');
    let rest = Math.round(amount).toString().padStart((total.match(/0/g) || []).length, '0');
    const filled = new Map();
    for (const { piece, index } of [...patterns].reverse()) {
      const size = index === first ? rest.length : piece.length;
      filled.set(index, rest.slice(Math.max(0, rest.length - size)));
      rest = rest.slice(0, Math.max(0, rest.length - size));
    }
    return parts.map((piece, index) => (filled.has(index) ? filled.get(index) : literal(piece))).join('');
  } else shown = digits(amount, pattern);
  return parts.map((piece, index) => (index === first ? shown : piece === power ? '' : literal(piece))).join('');
}

function condition(parts) {
  for (const piece of parts) {
    const match = /^\[(<=|>=|<>|<|>|=)\s*(-?[\d.]+)\]$/.exec(piece);
    if (!match) continue;
    const limit = Number(match[2]);
    return { '<': (value) => value < limit, '>': (value) => value > limit, '<=': (value) => value <= limit, '>=': (value) => value >= limit, '=': (value) => value === limit, '<>': (value) => value !== limit }[match[1]];
  }
  return null;
}

/**
 * A cell's value as text: { text, colour } ('' when the format sets none).
 * @param {number|string} value @param {string} code the cell's number format
 */
export function formatCell(value, code = 'General', { date1904 = false } = {}) {
  const list = sections(code || 'General');
  let parts;
  let amount = value;
  if (typeof value === 'string') {
    parts = list.length > 3 ? list[3] : list.at(-1).includes('@') ? list.at(-1) : null;
    if (!parts) return { text: value, colour: '' };
  } else if (condition(list[0])) {
    parts = list.find((item) => !condition(item) || condition(item)(value)) || list[0];
  } else if (list.length === 1 || value > 0 || (list.length === 2 && value === 0)) parts = list[0];
  else if (value < 0) {
    parts = list[1];
    // The section says how a negative number looks.
    amount = Math.abs(value);
  } else parts = list[2] || list[0];
  const colour = parts.map((piece) => COLOURS[/^\[([a-z]+)\]$/i.exec(piece)?.[1].toLowerCase()]).find(Boolean) || '';
  if (typeof value === 'string') return { text: parts.map((piece) => (piece === '@' ? value : literal(piece))).join(''), colour };
  if (parts.some(isDatePiece)) return { text: value < 0 && !date1904 ? general(value) : dateText(parts, amount, date1904), colour };
  if (parts.some((piece) => /^general$/i.test(piece))) {
    const sign = amount < 0 ? '-' : '';
    return { text: sign + parts.map((piece) => (/^general$/i.test(piece) ? general(Math.abs(amount)) : literal(piece))).join(''), colour };
  }
  if (parts.includes('@')) return { text: parts.map((piece) => (piece === '@' ? general(amount) : literal(piece))).join(''), colour };
  let text = numberText(parts, Math.abs(amount));
  if (amount < 0 && /[1-9]/.test(text)) text = `-${text}`;
  return { text: text.trim(), colour };
}
export const formatNumber = (value, code, options) => formatCell(value, code, options).text;
