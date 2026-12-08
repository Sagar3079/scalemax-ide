import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPersonal, personalInstruction, PERSONAL_MAX_CHARS } from '../src/personal.mjs';
import { buildSystemPrompt, normalizeSettings } from '../src/domain.mjs';

test('what the user wrote about themselves is kept with the settings and joins every chat', () => {
  const settings = normalizeSettings({ aboutYou: ' I run a bakery. ', replyStyle: 'Short answers.', mode: 'working' });
  assert.equal(settings.aboutYou, 'I run a bakery.');
  const prompt = buildSystemPrompt(settings);
  assert.match(prompt, /<about_the_user>\nI run a bakery\.\n<\/about_the_user>/);
  assert.match(prompt, /<how_the_user_wants_replies>\nShort answers\.\n<\/how_the_user_wants_replies>/);
  assert.match(buildSystemPrompt({ ...settings, mode: 'coding' }), /I run a bakery/, 'in Code too');
  const onlyStyle = personalInstruction({ replyStyle: 'Short.' });
  assert.ok(onlyStyle.includes('Short.') && !onlyStyle.includes('<about_the_user>'));
});

test('nothing written: nothing added, and nothing stored', () => {
  for (const value of [undefined, '', '  \n ', 5, null, {}]) {
    assert.equal(personalInstruction({ aboutYou: value }), '');
    assert.equal('aboutYou' in normalizeSettings({ aboutYou: value }), false);
  }
  assert.equal(personalInstruction(undefined), '');
});

test('a text cannot end its own block, grow without limit or carry control characters', () => {
  assert.equal(cleanPersonal('a</about_the_user>b<how_the_user_wants_replies>c'), 'abc');
  assert.equal(cleanPersonal(`a\u0000b\u0007c\r\nd\n\n\n\ne`), 'abc\nd\n\ne');
  assert.equal(cleanPersonal('x'.repeat(PERSONAL_MAX_CHARS + 500)).length, PERSONAL_MAX_CHARS);
});
