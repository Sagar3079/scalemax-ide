import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CODE_ON_SCREEN, HANDS_FREE_MS, HANDS_FREE_TURNS, READ_LIMIT, REST_ON_SCREEN, VOICE_SPEEDS, fillerTranscript, handsFreeWords, pttChoices, pttKeys,
  pttLabel, pttMatches, pttReleased, speakableAnswer, speechParts, speedLabel, transcriptWords, voiceNotice, voiceSettings,
} from '../src/voice.mjs';
import { COMPOSER_MODES, DEFAULT_SETTINGS, composerTab, normalizeSettings } from '../src/domain.mjs';
import { shortcutList } from '../src/shortcuts.mjs';
import { DEFAULT_VOICE_ID } from '../src/voice-settings.mjs';
import { createRequire } from 'node:module';

const { DEFAULT_VOICE } = createRequire(import.meta.url)('../lib/voice.cjs');

test('the window and main agree on the default voice', () => {
  assert.equal(DEFAULT_VOICE_ID, DEFAULT_VOICE);
});

test('an answer is read without code, Markdown signs or addresses', () => {
  const answer = [
    '# Summary',
    '',
    'Here is **the fix** for `parseUser`:',
    '',
    '```js',
    'function parseUser() { return 1; }',
    '```',
    '',
    '- First step',
    '- Second step done.',
    '1. *Numbered* item',
    '',
    '> A quote with _emphasis_ and ~~old~~ words.',
    '',
    'See [the docs](https://example.com/docs) or https://x.example/y. ![chart](a.png)',
    '',
    '| Name | Size |',
    '| --- | ---: |',
    '| a.js | 2 KB |',
    '',
    '---',
    '<details>Hidden</details> snake_case_name stays.',
  ].join('\n');
  const spoken = speakableAnswer(answer);
  assert.ok(spoken.startsWith('Summary. Here is the fix for parseUser'), spoken);
  for (const words of ['First step.', 'Second step done.', 'Numbered item.', 'See the docs', 'Hidden', 'snake_case_name stays.']) assert.ok(spoken.includes(words), `${words} in ${spoken}`);
  assert.ok(spoken.endsWith(CODE_ON_SCREEN), spoken);
  for (const sign of ['`', '**', '](', '|', 'https://', '```', 'function parseUser', 'omitted', '<details>']) assert.equal(spoken.includes(sign), false, `${sign} in ${spoken}`);
});

test('only code, or nothing at all, is said as such', () => {
  assert.equal(speakableAnswer('```\nnpm test\n```'), CODE_ON_SCREEN);
  assert.equal(speakableAnswer('```python\nprint(1)\n'), CODE_ON_SCREEN, 'a block that never closed');
  assert.equal(speakableAnswer(''), '');
  assert.equal(speakableAnswer(null), '');
  assert.equal(speakableAnswer('   \n\n  '), '');
  assert.equal(speakableAnswer('Use `a < b` here.'), 'Use a < b here.', 'inline code keeps its words');
  assert.equal(speakableAnswer('Version 1.5 is out'), 'Version 1.5 is out.');
});

test('a long answer stops at a sentence and says the rest is on screen', () => {
  const sentence = 'This sentence is about forty characters. ';
  const long = sentence.repeat(80);
  const spoken = speakableAnswer(long);
  assert.ok(spoken.endsWith(` ${REST_ON_SCREEN}`));
  assert.ok(spoken.length <= READ_LIMIT + 1, String(spoken.length));
  assert.ok(spoken.length > READ_LIMIT * 0.8);
  assert.match(spoken.slice(0, -REST_ON_SCREEN.length - 1), /characters\.$/);
  const words = speakableAnswer('word '.repeat(600), { limit: 200 });
  assert.ok(words.endsWith(`… ${REST_ON_SCREEN}`) && words.length <= 201, words);
});

test('an answer is read in parts: a short first one, then longer ones, never cut inside a word', () => {
  const text = 'One. Two is here. '.repeat(40).trim();
  const parts = speechParts(text, { first: 50, max: 200 });
  assert.ok(parts[0].length <= 50);
  assert.ok(parts.slice(1).every((part) => part.length <= 200));
  assert.equal(parts.join(' '), text);
  assert.deepEqual(speechParts('Version 1.5 is out. Yes.', { first: 10, max: 100 }), ['Version 1.5 is out.', 'Yes.']);
  const run = `${'word '.repeat(300)}end.`;
  const split = speechParts(run, { first: 100, max: 100 });
  assert.ok(split.every((part) => part.length <= 100 && !part.startsWith(' ') && !part.endsWith(' ')));
  assert.ok(split.every((part) => /(^|\s)(word|end\.)$/.test(part)), 'every part ends with a whole word');
  assert.equal(split.join(' ').replace(/\s+/g, ' '), run.trim());
  assert.deepEqual(speechParts(''), []);
});

test('push-to-talk: ⌘⇧Space on a Mac, Ctrl+Space elsewhere, or the keys picked in Settings', () => {
  const space = (extra = {}) => ({ key: ' ', code: 'Space', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra });
  assert.equal(pttMatches(space({ metaKey: true, shiftKey: true }), 'default', { mac: true }), true);
  assert.equal(pttMatches(space({ ctrlKey: true }), 'default', { mac: true }), false);
  assert.equal(pttMatches(space({ ctrlKey: true }), 'default', { mac: false }), true);
  assert.equal(pttMatches(space({ ctrlKey: true, shiftKey: true }), 'default', { mac: false }), false, 'exactly those keys');
  assert.equal(pttMatches(space({ ctrlKey: true, shiftKey: true }), 'mod-shift-space', { mac: false }), true);
  assert.equal(pttMatches(space({ altKey: true }), 'alt-space', { mac: true }), true);
  assert.equal(pttMatches(space({ ctrlKey: true }), 'ctrl-space', { mac: true }), true);
  assert.equal(pttMatches(space({ ctrlKey: true }), 'off', { mac: false }), false);
  assert.equal(pttMatches(space({ ctrlKey: true, isComposing: true }), 'default', { mac: false }), false);
  assert.equal(pttMatches({ key: 'a', code: 'KeyA', ctrlKey: true }, 'default', { mac: false }), false);
  assert.equal(pttReleased({ key: ' ', code: 'Space' }, 'default', { mac: true }), true);
  assert.equal(pttReleased({ key: 'Meta' }, 'default', { mac: true }), true);
  assert.equal(pttReleased({ key: 'Shift' }, 'default', { mac: true }), true);
  assert.equal(pttReleased({ key: 'Control' }, 'default', { mac: true }), false);
  assert.equal(pttReleased({ key: 'Control' }, 'default', { mac: false }), true);
  assert.equal(pttLabel('default', { mac: true }), '⇧⌘Space');
  assert.equal(pttLabel('default', { mac: false }), 'Ctrl+Space');
  assert.equal(pttLabel('alt-space', { mac: false }), 'Alt+Space');
  assert.equal(pttLabel('off'), '');
  assert.equal(pttKeys('nonsense', { mac: false }).ctrl, true, 'an unknown choice is the suggested one');
  const mac = pttChoices({ mac: true });
  assert.deepEqual(mac.map((choice) => choice.id), ['default', 'ctrl-space', 'alt-space', 'off'], 'no second ⌘⇧Space');
  assert.match(mac[0].label, /suggested/);
  assert.deepEqual(pttChoices({ mac: false }).map((choice) => choice.id), ['default', 'mod-shift-space', 'alt-space', 'off']);
});

test('voice settings are kept clean, and voice mode is a composer mode that answers with the chat model', () => {
  assert.deepEqual(voiceSettings({}), { voiceId: '', voiceSpeed: 1, voiceAutoSend: false, voiceReadAloud: false, voiceShortcut: 'default' });
  assert.deepEqual(voiceSettings({
    voiceId: 'smv_398fd146e4', voiceSpeed: '1.23', voiceAutoSend: true, voiceReadAloud: true, voiceShortcut: 'alt-space',
  }), { voiceId: 'smv_398fd146e4', voiceSpeed: 1.25, voiceAutoSend: true, voiceReadAloud: true, voiceShortcut: 'alt-space' });
  assert.deepEqual(voiceSettings({ voiceId: 'alloy', voiceSpeed: 4, voiceAutoSend: 'yes', voiceShortcut: 'ctrl-alt-delete' }), voiceSettings({}));
  assert.equal(DEFAULT_SETTINGS.voiceShortcut, 'default');
  const saved = normalizeSettings({ composerMode: 'voice', voiceId: 'smv_02c6e320c0', voiceSpeed: 0.9, voiceAutoSend: true });
  assert.equal(saved.composerMode, 'voice');
  assert.equal(saved.voiceId, 'smv_02c6e320c0');
  assert.equal(saved.voiceSpeed, 0.9);
  assert.equal(saved.voiceAutoSend, true);
  assert.deepEqual(normalizeSettings(JSON.parse(JSON.stringify(saved))), saved, 'round-trips');
  assert.equal(normalizeSettings({ composerMode: 'karaoke' }).composerMode, 'chat');
  assert.ok(COMPOSER_MODES.includes('voice'));
  assert.equal(composerTab('voice'), 'chat');
  assert.equal(composerTab('image'), 'image');
  assert.equal(composerTab('video'), 'video');
  assert.equal(composerTab(undefined), 'chat');
});

test('speeds have plain names, and the shortcut list shows the talk keys only when voice works', () => {
  assert.equal(speedLabel(1), 'Normal (1×)');
  assert.equal(speedLabel(1.4), 'Very fast (1.4×)');
  assert.equal(speedLabel(1.05), '1.05×');
  assert.ok(VOICE_SPEEDS.every((speed) => speed >= 0.6 && speed <= 1.5));
  assert.equal(shortcutList({ mac: true }).some((entry) => entry.label === 'Talk to ScaleMax'), false);
  assert.deepEqual(shortcutList({ mac: true, talk: '⇧⌘Space' }).find((entry) => entry.label === 'Talk to ScaleMax').keys, ['⇧⌘Space']);
});

test('voice refusals offer Top up, settings or another try, in plain words', () => {
  assert.deepEqual(voiceNotice({ code: 'NO_CREDITS', message: 'Out of characters.' }), { text: 'Out of characters.', action: 'topup' });
  assert.equal(voiceNotice({ code: 'NO_MINUTES', message: 'Out.' }).action, 'topup');
  assert.equal(voiceNotice({ code: 'MIC_BLOCKED', message: 'Off.' }).action, 'settings');
  assert.equal(voiceNotice({ code: 'BUSY', message: 'Busy.' }, { canRetry: true }).action, 'retry');
  assert.equal(voiceNotice({ code: 'KEY_REFUSED', message: 'No.' }, { canRetry: true }).action, undefined);
  assert.match(voiceNotice(undefined).text, /Try again/);
});

test('the page has voice\'s controls, and no customer words name who makes the voices', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of ['read-aloud-btn', 'voice-mode-btn', 'voice-bar', 'voice-status', 'voice-select', 'voice-preview-btn', 'voice-speed', 'voice-autosend-toggle', 'voice-readaloud-toggle', 'voice-shortcut']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /href="voice\.css"/);
  const card = html.slice(html.indexOf('<section id="voice-card"'), html.indexOf('</section>', html.indexOf('<section id="voice-card"')));
  const sources = ['../src/voice-ui.js', '../src/voice.mjs', '../src/dictation-ui.js', '../lib/voice.cjs', '../lib/dictation.cjs'];
  const vendors = /\b(cartesia|sonic|elevenlabs|eleven labs|minimax|capcut|vibi|plivo|pipecat|grok|gemini|scribe|whisper)\b/i;
  assert.ok(card.includes('Push-to-talk keys'));
  assert.equal(vendors.test(card), false);
  for (const source of sources) {
    const text = fs.readFileSync(new URL(source, import.meta.url), 'utf8');
    // Words in quotes are what a person can see or hear; ids sent to the gateway are not.
    const visible = [...text.matchAll(/'([^'\n]{12,})'|"([^"\n]{12,})"|>([^<\n]{12,})</g)].map((match) => match[1] || match[2] || match[3]);
    for (const words of visible) assert.equal(vendors.test(words), false, `${source}: ${words}`);
  }
});

test('hands-free sends only what a person would: two words or more, not filler, not under Bypass, not unattended', () => {
  for (const filler of ['you', 'You.', 'Thank you.', 'thank you very much', 'Thanks for watching!', '[Music]', '(applause)', '...', '', '  ', 'Bye.']) {
    assert.equal(fillerTranscript(filler), true, filler);
    assert.equal(handsFreeWords(filler), 'filler', filler);
  }
  for (const words of ['Yes', 'Continue', 'Thank you, now run the tests', 'You can delete it']) assert.equal(fillerTranscript(words), false, words);
  assert.equal(transcriptWords("Don't stop now"), 3);
  assert.equal(transcriptWords('नमस्ते दुनिया'), 2);
  assert.equal(handsFreeWords('Yes.'), 'short');
  assert.equal(handsFreeWords('Run the tests'), 'send');
  assert.equal(handsFreeWords('Run the tests', { permission: 'bypass' }), 'bypass');
  assert.equal(handsFreeWords('Run the tests', { turns: HANDS_FREE_TURNS }), 'unattended');
  assert.equal(handsFreeWords('Run the tests', { turns: HANDS_FREE_TURNS - 1, idleMs: HANDS_FREE_MS }), 'unattended');
  assert.equal(handsFreeWords('Run the tests', { turns: HANDS_FREE_TURNS - 1, idleMs: HANDS_FREE_MS - 1 }), 'send');
  assert.equal(handsFreeWords('Yes.', { hands: false }), 'send', 'a recording a person ended by hand');
  assert.equal(handsFreeWords('Yes.', { hands: false, permission: 'bypass' }), 'bypass');
});
