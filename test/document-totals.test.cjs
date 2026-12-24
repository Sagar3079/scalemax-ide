'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { totalsNote, numberIn } = require('../lib/documents/totals.cjs');

const sales = (total) => ({ header: ['Region', 'Q1', 'Q2'], rows: [['North', 1200, '1,350'], ['South', 980, 1105], ['East', 1430, 1290], ['West', 760, 890], ['**Total**', '4,370', total]] });

test('a wrong total is named with the right sum; a right one says nothing', () => {
  assert.equal(totalsNote([sales('4,635')]), '');
  assert.equal(totalsNote([sales('4,625')]), ' Check the totals. "Q2": the rows add up to 4,635, the row "Total" says 4,625. Correct the document unless that row means something else.');
  for (const label of ['Quarterly total', 'Totals', 'Q2 sum', 'Subtotal']) assert.match(totalsNote([{ rows: [['a', 1], ['b', 2], [label, 4]] }]), /add up to 3/, label);
  assert.match(totalsNote([sales({ runs: [{ text: '4,625', bold: true }] })]), /4,635/);
});

test('invoices: subtotals, tax, money signs, Indian grouping and rounding are understood', () => {
  const invoice = (total) => ({ header: ['Item', 'Amount'], rows: [['Chair', '₹1,20,000.50'], ['Desk', '₹80,000'], ['Subtotal', '₹2,00,000.50'], ['GST 18%', '₹36,000.09'], ['Grand total', total]] });
  assert.equal(totalsNote([invoice('₹2,36,000.59')]), '');
  assert.match(totalsNote([invoice('₹2,63,000.59')]), /add up to 236,000\.59, the row "Grand total" says ₹2,63,000\.59/);
  // Rounded shares: off by a last digit is not an error.
  assert.equal(totalsNote([{ rows: [['a', '33.3'], ['b', '33.3'], ['c', '33.3'], ['Total', '100.0']] }]), '');
});

test('what is no column to add up is left alone', () => {
  for (const table of [
    { rows: [['a', '50%'], ['b', '70%'], ['Total', '60%']] },
    { rows: [['a', 'yes'], ['b', '3'], ['Total', '9']] },
    { rows: [['Price', '100'], ['Fee', '20'], ['Discount', '10'], ['Total', '110']] },
    { rows: [['only one', '5'], ['Total', '7']] },
    { rows: [['Totally new', '5'], ['b', '6'], ['c', '9']] },
    { rows: 'x' }, {},
  ]) assert.equal(totalsNote([table]), '', JSON.stringify(table));
  assert.deepEqual([numberIn('1,234.5'), numberIn('(12)'), numberIn('Rs. 40'), numberIn('12 May'), numberIn('')], [{ value: 1234.5, decimals: 1 }, { value: -12, decimals: 0 }, { value: 40, decimals: 0 }, null, null]);
});
