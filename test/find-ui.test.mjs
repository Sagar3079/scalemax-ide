import test from 'node:test';
import assert from 'node:assert/strict';
import { countLabel, matchesIn } from '../src/find-ui.js';

const cut = (pieces, query) => matchesIn(pieces, query).map(({ from, to }) => [from, to]);

test('words are found whatever their case, also when half of them are bold', () => {
  assert.deepEqual(cut(['Prices and price'], 'price'), [[[0, 0], [0, 5]], [[0, 11], [0, 16]]]);
  // "Hello world" as "Hel" + "lo wor" + "ld"
  assert.deepEqual(cut(['Hel', 'lo wor', 'ld'], 'hello world'), [[[0, 0], [2, 2]]]);
  // It starts in the piece it starts in, and ends in the piece it ends in.
  assert.deepEqual(cut(['ab', 'cd', 'ef'], 'cd'), [[[1, 0], [1, 2]]]);
  assert.deepEqual(cut(['a  \n b'], 'a b'), [[[0, 0], [0, 6]]]);
});

test('signs are only signs', () => {
  for (const sign of ['.', '*', '(', '[a-z]', 'a|b', '\\', '$1', '^', '{2}', '/', '-', '?']) {
    assert.deepEqual(cut([`x${sign}y`], sign), [[[0, 1], [0, 1 + sign.length]]], sign);
  }
  assert.deepEqual(cut(['price'], '  '), []);
  assert.deepEqual(cut([], 'a'), []);
  assert.equal(matchesIn(['a'.repeat(50)], 'a', 7).length, 7);
});

test('the count', () => {
  assert.equal(countLabel(0, 0, ''), '');
  assert.equal(countLabel(0, 0, 'zebra'), 'No matches');
  assert.equal(countLabel(1, 14, 'a'), '2 of 14');
  assert.equal(countLabel(0, 2000, 'a'), '1 of 2000+');
});
