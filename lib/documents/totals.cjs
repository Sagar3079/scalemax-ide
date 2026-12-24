'use strict';
// Adds up the rows above a "Total" row of a table the model wrote, and says where the total is
// wrong. Models add in their head and get it wrong (seen with a real one on 2026-12-24: 4,625 for
// 4,635 in a report, five times out of five, whatever the instructions said). Only a note in the
// tool's answer: the document is written as asked, and the model corrects it.

const TOTAL = /\b(?:sub)?totals?\b|^sum\b|\bsum$|^overall$|(?:कुल|योग)/iu;
const DISCOUNT = /discount|rebate|refund|less\b|छूट/iu;
const NUMBER = /^-?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.(\d+))?$/;
const MAX_NOTES = 5;

function plain(cell) {
  if (cell === null || cell === undefined) return '';
  if (typeof cell !== 'object') return String(cell).replace(/\*\*|`/g, '').trim();
  if (Array.isArray(cell)) return cell.map(plain).join('');
  if (Array.isArray(cell.runs)) return cell.runs.map(plain).join('').trim();
  return plain(cell.text);
}

/** "₹1,20,000.50" → { value, decimals }; null for what is not simply a number. */
function numberIn(text) {
  const bare = text.replace(/^(-?)\s*(?:₹|\$|€|£|Rs\.?|INR|USD|EUR|GBP)\s*/i, '$1').replace(/\s*(?:₹|\$|€|£|INR|USD|EUR|GBP)$/i, '').replace(/^\((.+)\)$/, '-$1');
  const match = NUMBER.exec(bare);
  return match ? { value: Number(bare.replace(/,/g, '')), decimals: match[1] ? match[1].length : 0 } : null;
}

function wrongTotals({ header, rows }) {
  const notes = [];
  const body = (Array.isArray(rows) ? rows : []).filter(Array.isArray).map((row) => row.map(plain));
  if (body.some((row) => DISCOUNT.test(row[0] || ''))) return notes;
  const columns = Math.max(0, ...body.map((row) => row.length));
  for (let column = 1; column < columns; column += 1) {
    let all = [];
    let since = [];
    for (const row of body) {
      const text = row[column] || '';
      const cell = numberIn(text);
      const isTotal = TOTAL.test(row[0] || '');
      // A word, a percentage or a date among the figures: not a column to add up.
      if (text && !cell) break;
      if (!isTotal) {
        if (cell) { all.push(cell); since.push(cell); }
        continue;
      }
      if (cell && all.length > 1) {
        const fits = (list) => {
          const decimals = Math.max(cell.decimals, ...list.map((entry) => entry.decimals));
          const slack = decimals ? list.length * 0.5 * 10 ** -Math.min(cell.decimals || decimals, decimals) : 0;
          return Math.abs(list.reduce((sum, entry) => sum + entry.value, 0) - cell.value) <= slack + 1e-9;
        };
        if (!fits(all) && !(since.length > 1 && fits(since))) {
          const sum = all.reduce((total, entry) => total + entry.value, 0);
          const name = plain(header?.[column]) || `column ${column + 1}`;
          notes.push(`"${name.slice(0, 60)}": the rows add up to ${Number(sum.toFixed(6)).toLocaleString('en')}, the row "${row[0].slice(0, 40)}" says ${text.slice(0, 40)}`);
        }
      }
      since = [];
    }
  }
  return notes;
}

/** A sentence for the tool's answer, or ''. `tables`: [{ header?, rows }] as the model sent them. */
function totalsNote(tables) {
  const notes = tables.flatMap(wrongTotals).slice(0, MAX_NOTES);
  return notes.length ? ` Check the totals. ${notes.join('; ')}. Correct the document unless that row means something else.` : '';
}

module.exports = { totalsNote, numberIn };
