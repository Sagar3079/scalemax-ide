import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  dictationClock, dictationLanguage, dictationNotice, encodeWav, loudness, microphoneMessage, placeDictation,
} from '../src/dictation-ui.js';

const { wavBytes } = createRequire(import.meta.url)('../lib/dictation.cjs');

test('dictated words land at the caret with the spaces a person would type', () => {
  assert.deepEqual(placeDictation('', 0, 0, ' Hello   there '), { from: 0, to: 0, insert: 'Hello there', value: 'Hello there', caret: 11 });
  assert.equal(placeDictation('One', 3, 3, 'two').value, 'One two');
  assert.equal(placeDictation('One ', 4, 4, 'two').value, 'One two');
  assert.equal(placeDictation('One\n', 4, 4, 'two').value, 'One\ntwo');
  const middle = placeDictation('One three', 3, 3, 'two');
  assert.equal(middle.value, 'One two three');
  const before = placeDictation('three', 0, 0, 'two');
  assert.equal(before.value, 'two three');
  assert.equal(before.caret, 3, 'the caret is after the words, not after the space');
  assert.equal(placeDictation('One TWO three', 4, 7, 'two').value, 'One two three', 'over the selection');
  assert.equal(placeDictation('One', null, undefined, 'two').value, 'One two', 'no caret: the end');
  assert.equal(placeDictation('One', 99, -4, 'two').value, 'two', 'odd numbers are kept inside the text');
  assert.equal(placeDictation('One', 1, 1, '   ').value, 'One');
});

test('a recording becomes a WAV that main accepts', () => {
  const bytes = encodeWav(new Float32Array([0, 1, -1, 2, Number.NaN]), 16_000);
  assert.ok(wavBytes(bytes));
  const view = new DataView(bytes.buffer);
  assert.equal(bytes.length, 44 + 10);
  assert.equal(view.getUint32(4, true), bytes.length - 8);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint32(40, true), 10);
  assert.deepEqual([0, 1, 2, 3, 4].map((index) => view.getInt16(44 + index * 2, true)), [0, 32767, -32768, 32767, 0]);
});

test('the clock, the language and the level', () => {
  assert.equal(dictationClock(0), '0:00');
  assert.equal(dictationClock(75.9), '1:15');
  assert.equal(dictationClock(Number.NaN), '0:00');
  assert.equal(dictationLanguage('en-GB'), 'en');
  assert.equal(dictationLanguage('hi_IN'), 'hi');
  assert.equal(dictationLanguage('fil'), 'en');
  assert.equal(dictationLanguage(''), 'en');
  assert.equal(loudness([]), 0);
  assert.equal(loudness([0, 0]), 0);
  assert.equal(loudness([1, -1]), 1);
  assert.ok(loudness([0.1, -0.1]) > loudness([0.01, -0.01]));
});

test('what went wrong, and the one button that helps', () => {
  assert.equal(dictationNotice({ code: 'NO_CREDITS', message: 'Out.' }, { canRetry: true }).action, 'topup', 'the app\'s own Top up');
  assert.equal(dictationNotice({ code: 'NO_MINUTES', message: 'Out.' }, { canRetry: true }).action, 'topup');
  assert.equal(dictationNotice({ code: 'MIC_BLOCKED', message: 'Off.' }).action, 'settings');
  assert.equal(dictationNotice({ code: 'OFFLINE', message: 'No.' }, { canRetry: true }).action, 'retry');
  assert.equal(dictationNotice({ code: 'OFFLINE', message: 'No.' }).action, undefined, 'nothing recorded yet: nothing to send again');
  assert.equal(dictationNotice({ code: 'KEY_REFUSED', message: 'No.' }, { canRetry: true }).action, undefined);
  assert.match(dictationNotice(undefined).text, /Try again/);
  assert.equal(microphoneMessage('NotAllowedError').action, 'settings');
  assert.match(microphoneMessage('NotFoundError').text, /No microphone/);
  assert.match(microphoneMessage('NotReadableError').text, /busy/);
  assert.match(microphoneMessage('Whatever').text, /Try again/);
});
