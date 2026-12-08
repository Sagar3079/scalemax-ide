/**
 * Works out formulas whose results were not saved with the workbook. Excel always saves them; files
 * made by a program (and by the assistant) often have none, and would show empty cells. This knows
 * the everyday functions; a formula it does not know is shown as it is written.
 */
import { formatCell } from './number-format.js';

export class Unknown extends Error {}
/** A result like #DIV/0!, which Excel shows in the cell. */
export class Fault extends Error {}

const MAX_CELLS = 300_000;
const TOKEN = /\s*(?:(\d+\.?\d*(?:E[+-]?\d+)?|\.\d+)|"((?:[^"]|"")*)"|((?:'(?:[^']|'')+'|[\p{L}_][\p{L}\p{N}_.]*)!)?(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3})(?![\p{L}\p{N}_(.])|([\p{L}_][\p{L}\p{N}_.]*)(\s*\()?|(<>|<=|>=|[-+*/^&=<>%(),;]))/uy;

function tokens(text) {
  const result = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    if (!text.slice(TOKEN.lastIndex).trim()) break;
    const match = TOKEN.exec(text);
    if (!match) throw new Unknown(text);
    const [, number, words, sheet, ref, name, call, sign] = match;
    if (number !== undefined) result.push({ type: 'value', value: Number(number) });
    else if (words !== undefined) result.push({ type: 'value', value: words.replaceAll('""', '"') });
    else if (ref !== undefined) result.push({ type: 'ref', sheet: sheet ? sheet.slice(0, -1).replace(/^'|'$/g, '').replaceAll("''", "'") : '', ref: ref.replaceAll('$', '') });
    else if (name !== undefined) result.push(call ? { type: 'call', name: name.toUpperCase().replace(/^_XLFN\.|^_XLWS\./, '') } : { type: 'name', name });
    else result.push({ type: 'sign', sign: sign === ';' ? ',' : sign });
  }
  return result;
}

// ---- Values ---------------------------------------------------------------------------------
// A value is a number, text, true or false, null (an empty cell), or rows of those (a range).
const isRange = Array.isArray;
const one = (value) => (isRange(value) ? value[0]?.[0] ?? null : value);
function number(value) {
  const plain = one(value);
  if (plain === null || plain === '') return plain === '' ? fault('#VALUE!') : 0;
  if (typeof plain === 'boolean') return plain ? 1 : 0;
  const result = typeof plain === 'number' ? plain : Number(String(plain).replace(/,/g, ''));
  return Number.isFinite(result) ? result : fault('#VALUE!');
}
const text = (value) => { const plain = one(value); return plain === null ? '' : typeof plain === 'boolean' ? String(plain).toUpperCase() : typeof plain === 'number' ? String(Number(plain.toPrecision(15))) : plain; };
const truth = (value) => { const plain = one(value); return typeof plain === 'string' ? (/^true$/i.test(plain) ? true : /^false$/i.test(plain) ? false : fault('#VALUE!')) : Boolean(plain); };
function fault(code) { throw new Fault(code); }
const flat = (values) => values.flatMap((value) => (isRange(value) ? value.flat() : [value]));
// The numbers among them (in a range, words and empty cells do not count).
const numbers = (values) => values.flatMap((value) => (isRange(value) ? value.flat().filter((item) => typeof item === 'number') : value === null ? [] : [number(value)]));
function compare(left, right) {
  const [a, b] = [one(left), one(right)].map((value, index, both) => (value === null ? (typeof both[1 - index] === 'string' ? '' : 0) : value));
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b, undefined, { sensitivity: 'base' });
  const rank = (value) => ({ number: 0, string: 1, boolean: 2 })[typeof value];
  return rank(a) === rank(b) ? Number(a) - Number(b) : rank(a) - rank(b);
}
// ">=10", "app*", 5 → a test.
function matcher(wanted) {
  const plain = one(wanted);
  if (typeof plain !== 'string') return (value) => value === plain;
  const [, sign, rest] = /^(<>|<=|>=|<|>|=)?(.*)$/s.exec(plain);
  const amount = rest.trim() === '' ? NaN : Number(rest);
  if (Number.isFinite(amount)) {
    const test = { '<>': (value) => value !== amount, '<=': (value) => value <= amount, '>=': (value) => value >= amount, '<': (value) => value < amount, '>': (value) => value > amount }[sign] || ((value) => value === amount);
    return (value) => (typeof value === 'number' ? test(value) : sign === '<>');
  }
  const pattern = new RegExp(`^${rest.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/~?\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]')}$`, 'i');
  return sign === '<>' ? (value) => !pattern.test(value ?? '') : (value) => pattern.test(value ?? '');
}
const rounded = (how) => (value, digits = 0) => { const size = 10 ** number(digits); const amount = number(value); return (Math.sign(amount) * how(Number((Math.abs(amount) * size).toPrecision(15)))) / size; };
const SERIAL = Date.UTC(1899, 11, 30);
const dateOf = (serial) => new Date(SERIAL + Math.floor(number(serial)) * 86400000);
const serialOf = (date) => (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - SERIAL) / 86400000;
const total = (list) => list.reduce((sum, value) => sum + value, 0);
const average = (list) => (list.length ? total(list) / list.length : fault('#DIV/0!'));
const variance = (list, less) => { if (list.length <= less) fault('#DIV/0!'); const mean = average(list); return total(list.map((value) => (value - mean) ** 2)) / (list.length - less); };
// Which places of some equally big ranges meet every test.
function chosen(pairs) {
  const tests = [];
  for (let at = 0; at + 1 < pairs.length; at += 2) tests.push([flat([pairs[at]]), matcher(pairs[at + 1])]);
  return tests[0][0].map((_, index) => tests.every(([list, test]) => test(list[index])));
}
const picked = (range, places) => flat([range]).filter((value, index) => places[index] && typeof value === 'number');
function find(list, wanted, near) {
  if (!near) { const test = typeof one(wanted) === 'string' ? matcher(`=${one(wanted)}`) : (value) => compare(value, wanted) === 0 && value !== null; return list.findIndex(test); }
  let best = -1;
  list.forEach((value, index) => { if (value !== null && compare(value, wanted) <= 0) best = index; });
  return best;
}
const found = (index) => (index < 0 ? fault('#N/A') : index);
const turned = (rows) => rows[0].map((_, index) => rows.map((row) => row[index]));

const FUNCTIONS = {
  SUM: (...all) => total(numbers(all)), AVERAGE: (...all) => average(numbers(all)), PRODUCT: (...all) => numbers(all).reduce((value, by) => value * by, 1),
  MIN: (...all) => { const list = numbers(all); return list.length ? list.reduce((a, b) => Math.min(a, b)) : 0; }, MAX: (...all) => { const list = numbers(all); return list.length ? list.reduce((a, b) => Math.max(a, b)) : 0; },
  COUNT: (...all) => numbers(all.map((value) => (isRange(value) ? value : typeof value === 'number' ? value : null))).length, COUNTA: (...all) => flat(all).filter((value) => value !== null).length, COUNTBLANK: (...all) => flat(all).filter((value) => value === null || value === '').length,
  MEDIAN: (...all) => { const list = numbers(all).sort((a, b) => a - b); return list.length ? (list[(list.length - 1) >> 1] + list[list.length >> 1]) / 2 : fault('#NUM!'); },
  STDEV: (...all) => Math.sqrt(variance(numbers(all), 1)), 'STDEV.S': (...all) => Math.sqrt(variance(numbers(all), 1)), 'STDEV.P': (...all) => Math.sqrt(variance(numbers(all), 0)), VAR: (...all) => variance(numbers(all), 1),
  LARGE: (range, place) => numbers([range]).sort((a, b) => b - a)[number(place) - 1] ?? fault('#NUM!'), SMALL: (range, place) => numbers([range]).sort((a, b) => a - b)[number(place) - 1] ?? fault('#NUM!'),
  RANK: (value, range, up) => numbers([range]).filter((item) => (up && number(up) ? item < number(value) : item > number(value))).length + 1,
  ROUND: rounded(Math.round), ROUNDUP: rounded(Math.ceil), ROUNDDOWN: rounded(Math.floor), TRUNC: rounded(Math.floor), INT: (value) => Math.floor(number(value)), ABS: (value) => Math.abs(number(value)), SQRT: (value) => (number(value) < 0 ? fault('#NUM!') : Math.sqrt(number(value))),
  POWER: (value, by) => number(value) ** number(by), MOD: (value, by) => (number(by) ? number(value) - number(by) * Math.floor(number(value) / number(by)) : fault('#DIV/0!')), SIGN: (value) => Math.sign(number(value)), PI: () => Math.PI, EXP: (value) => Math.exp(number(value)), LN: (value) => Math.log(number(value)), LOG10: (value) => Math.log10(number(value)), CEILING: (value, by = 1) => Math.ceil(number(value) / number(by)) * number(by), FLOOR: (value, by = 1) => Math.floor(number(value) / number(by)) * number(by),
  SUMIF: (range, test, sum = range) => total(picked(sum, chosen([range, test]))), COUNTIF: (range, test) => flat([range]).filter(matcher(test)).length, AVERAGEIF: (range, test, sum = range) => average(picked(sum, chosen([range, test]))),
  SUMIFS: (sum, ...pairs) => total(picked(sum, chosen(pairs))), COUNTIFS: (...pairs) => chosen(pairs).filter(Boolean).length, AVERAGEIFS: (sum, ...pairs) => average(picked(sum, chosen(pairs))),
  SUMPRODUCT: (...all) => { const lists = all.map((value) => flat([value])); return total(lists[0].map((_, index) => lists.reduce((value, list) => value * (typeof list[index] === 'number' ? list[index] : 0), 1))); },
  AND: (...all) => flat(all).filter((value) => value !== null).every(truth), OR: (...all) => flat(all).filter((value) => value !== null).some(truth), NOT: (value) => !truth(value), TRUE: () => true, FALSE: () => false,
  ISBLANK: (value) => one(value) === null, ISNUMBER: (value) => typeof one(value) === 'number', ISTEXT: (value) => typeof one(value) === 'string', N: (value) => (typeof one(value) === 'number' ? one(value) : 0), VALUE: (value) => number(value),
  VLOOKUP: (wanted, rows, column, near = true) => rows[found(find(rows.map((row) => row[0]), wanted, truth(near)))][number(column) - 1] ?? fault('#REF!'),
  HLOOKUP: (wanted, rows, row, near = true) => rows[number(row) - 1]?.[found(find(rows[0], wanted, truth(near)))] ?? fault('#REF!'),
  XLOOKUP: (wanted, from, to, missing) => { const at = find(flat([from]), wanted, false); return at < 0 ? (missing === undefined ? fault('#N/A') : missing) : flat([to])[at]; },
  MATCH: (wanted, range, near = 1) => found(find(flat([range]), wanted, number(near) !== 0)) + 1,
  INDEX: (rows, row, column) => { const list = column === undefined && rows.length === 1 ? turned(rows) : rows; const line = list[Math.max(0, number(row) - 1)] || fault('#REF!'); return line[column === undefined ? 0 : Math.max(0, number(column) - 1)] ?? null; },
  ROWS: (rows) => rows.length, COLUMNS: (rows) => rows[0].length,
  CONCAT: (...all) => flat(all).map(text).join(''), CONCATENATE: (...all) => all.map(text).join(''), TEXTJOIN: (sign, skip, ...all) => flat(all).map(text).filter((value) => value || !truth(skip)).join(text(sign)),
  LEFT: (value, count = 1) => text(value).slice(0, number(count)), RIGHT: (value, count = 1) => (number(count) ? text(value).slice(-number(count)) : ''), MID: (value, from, count) => text(value).slice(number(from) - 1, number(from) - 1 + number(count)), LEN: (value) => text(value).length,
  UPPER: (value) => text(value).toUpperCase(), LOWER: (value) => text(value).toLowerCase(), PROPER: (value) => text(value).toLowerCase().replace(/(?<![\p{L}])\p{L}/gu, (letter) => letter.toUpperCase()), TRIM: (value) => text(value).trim().replace(/ +/g, ' '), REPT: (value, count) => text(value).repeat(Math.min(1000, number(count))),
  SUBSTITUTE: (value, from, to) => text(value).replaceAll(text(from), text(to)), TEXT: (value, format) => formatCell(typeof one(value) === 'string' ? one(value) : number(value), text(format)).text,
  TODAY: () => serialOf(new Date()), NOW: () => { const now = new Date(); return serialOf(now) + (now.getHours() * 60 + now.getMinutes()) / 1440; }, DATE: (year, month, day) => (Date.UTC(number(year), number(month) - 1, number(day)) - SERIAL) / 86400000,
  YEAR: (value) => dateOf(value).getUTCFullYear(), MONTH: (value) => dateOf(value).getUTCMonth() + 1, DAY: (value) => dateOf(value).getUTCDate(), WEEKDAY: (value, kind = 1) => (number(kind) === 2 ? ((dateOf(value).getUTCDay() + 6) % 7) + 1 : dateOf(value).getUTCDay() + 1), DAYS: (end, start) => number(end) - number(start),
  EDATE: (value, months) => { const date = dateOf(value); const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + number(months) + 1, 0)).getUTCDate(); return (Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + number(months), Math.min(last, date.getUTCDate())) - SERIAL) / 86400000; },
  EOMONTH: (value, months) => { const date = dateOf(value); return (Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + number(months) + 1, 0) - SERIAL) / 86400000; },
  PMT: (rate, count, now, then = 0, early = 0) => { const [r, n, pv, fv] = [rate, count, now, then].map(number); if (!r) return -(pv + fv) / n; const by = (1 + r) ** n; return -(r * (pv * by + fv)) / ((by - 1) * (number(early) ? 1 + r : 1)); },
};
// These look at their parts only when they need them.
const LAZY = {
  IF: ([test, yes, no], run) => (truth(run(test)) ? (yes ? run(yes) : true) : no ? run(no) : false),
  IFERROR: ([value, other], run) => { try { return run(value); } catch (error) { if (error instanceof Fault) return run(other); throw error; } },
  IFNA: ([value, other], run) => { try { return run(value); } catch (error) { if (error instanceof Fault && error.message === '#N/A') return run(other); throw error; } },
  ISERROR: ([value], run) => { try { run(value); return false; } catch (error) { if (error instanceof Fault) return true; throw error; } },
  IFS: (parts, run) => { for (let at = 0; at + 1 < parts.length; at += 2) if (truth(run(parts[at]))) return run(parts[at + 1]); return fault('#N/A'); },
  CHOOSE: ([which, ...parts], run) => { const part = parts[number(run(which)) - 1]; return part ? run(part) : fault('#VALUE!'); },
};

// ---- Reading a formula ----------------------------------------------------------------------
const LEVELS = [['=', '<>', '<', '>', '<=', '>='], ['&'], ['+', '-'], ['*', '/'], ['^']];
function parse(source) {
  const list = tokens(source);
  let at = 0;
  const sign = (value) => list[at]?.type === 'sign' && (value === undefined || list[at].sign === value);
  const wants = (value) => { if (!sign(value)) throw new Unknown(source); at += 1; };
  function level(index) {
    if (index === LEVELS.length) return unary();
    let left = level(index + 1);
    while (sign() && LEVELS[index].includes(list[at].sign)) {
      const op = list[at].sign;
      at += 1;
      left = { op, left, right: level(index + 1) };
    }
    return left;
  }
  function unary() {
    if (sign('-') || sign('+')) {
      const minus = list[at].sign === '-';
      at += 1;
      const value = unary();
      return minus ? { op: 'minus', left: value } : value;
    }
    let value = atom();
    while (sign('%')) { at += 1; value = { op: 'percent', left: value }; }
    return value;
  }
  function atom() {
    const token = list[at];
    if (!token) throw new Unknown(source);
    at += 1;
    if (token.type === 'value') return { value: token.value };
    if (token.type === 'ref') return token;
    if (token.type === 'name') return /^true$/i.test(token.name) ? { value: true } : /^false$/i.test(token.name) ? { value: false } : token;
    if (token.type === 'call') {
      const parts = [];
      while (!sign(')')) {
        parts.push(sign(',') ? { value: null } : level(0));
        if (sign(',')) at += 1;
        else if (!sign(')')) throw new Unknown(source);
      }
      wants(')');
      return { call: token.name, parts };
    }
    if (token.sign !== '(') throw new Unknown(source);
    const inner = level(0);
    wants(')');
    return inner;
  }
  const result = level(0);
  if (at < list.length) throw new Unknown(source);
  return result;
}

const COLUMN = (letters) => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;
/** "B2:C9" or "B:C" → { top, left, bottom, right } (`rows`: how many the sheet has). */
export function area(ref, rows) {
  const [from, to = from] = ref.replaceAll('$', '').split(':').map((part) => /^([A-Z]+)(\d+)?$/.exec(part));
  if (!from || !to) throw new Unknown(ref);
  const [left, right] = [COLUMN(from[1]), COLUMN(to[1])].sort((a, b) => a - b);
  const [top, bottom] = [from[2] ? from[2] - 1 : 0, to[2] ? to[2] - 1 : Math.max(0, rows - 1)].sort((a, b) => a - b);
  return { top, left, bottom, right };
}

/**
 * @param {{ cell(sheet: string, row: number, column: number): { value?: any, formula?: string, fault?: string } | null,
 *   rows(sheet: string): number, name(name: string): string }} book `cell` throws Unknown for a sheet that is not there.
 */
export function createCalculator(book) {
  const done = new Map();
  let depth = 0;

  function valueAt(sheet, row, column) {
    const key = `${sheet}!${row},${column}`;
    if (done.has(key)) {
      const kept = done.get(key);
      if (kept.error) throw kept.error;
      return kept.value;
    }
    const cell = book.cell(sheet, row, column);
    if (!cell) return null;
    if (cell.fault) throw new Fault(cell.fault);
    if (cell.formula === undefined) return cell.value ?? null;
    // (What asks for itself gets this.)
    done.set(key, { error: new Unknown('circular') });
    depth += 1;
    try {
      if (depth > 400) throw new Unknown('too deep');
      const value = one(evaluate(cell.formula, sheet)) ?? 0;
      done.set(key, { value });
      return value;
    } catch (error) {
      const known = error instanceof Fault || error instanceof Unknown ? error : new Unknown(String(error));
      // Too deep from here may be fine from nearer.
      if (known.message === 'too deep') done.delete(key);
      else done.set(key, { error: known });
      throw known;
    } finally {
      depth -= 1;
    }
  }
  function range(sheet, ref) {
    const { top, left, bottom, right } = area(ref, book.rows(sheet));
    const last = ref.includes(':') ? Math.min(bottom, Math.max(top, book.rows(sheet) - 1)) : bottom;
    if ((last - top + 1) * (right - left + 1) > MAX_CELLS) throw new Unknown(ref);
    const result = [];
    for (let row = top; row <= last; row += 1) result.push(Array.from({ length: right - left + 1 }, (_, index) => valueAt(sheet, row, left + index)));
    return result;
  }
  function evaluate(source, sheet) {
    const run = (node) => {
      if ('value' in node) return node.value;
      if (node.ref) { const rows = range(node.sheet || sheet, node.ref); return node.ref.includes(':') ? rows : rows[0][0]; }
      if (node.name) { const meant = book.name(node.name); if (!meant) throw new Unknown(node.name); return evaluate(meant, sheet); }
      if (node.call) {
        if (Object.hasOwn(LAZY, node.call)) return LAZY[node.call](node.parts, run);
        if (!Object.hasOwn(FUNCTIONS, node.call)) throw new Unknown(node.call);
        return FUNCTIONS[node.call](...node.parts.map((part) => run(part) ?? null));
      }
      const left = run(node.left);
      if (node.op === 'minus') return -number(left);
      if (node.op === 'percent') return number(left) / 100;
      const right = run(node.right);
      switch (node.op) {
        case '+': return number(left) + number(right);
        case '-': return number(left) - number(right);
        case '*': return number(left) * number(right);
        case '/': return number(right) ? number(left) / number(right) : fault('#DIV/0!');
        case '^': return number(left) ** number(right);
        case '&': return text(left) + text(right);
        case '=': return compare(left, right) === 0;
        case '<>': return compare(left, right) !== 0;
        case '<': return compare(left, right) < 0;
        case '>': return compare(left, right) > 0;
        case '<=': return compare(left, right) <= 0;
        default: return compare(left, right) >= 0;
      }
    };
    return run(parse(source));
  }
  return { valueAt, range };
}
