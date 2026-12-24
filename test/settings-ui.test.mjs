import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SETTINGS_SECTIONS } from '../src/settings-ui.js';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const page = html.slice(html.indexOf('id="view-more"'), html.indexOf('id="side-splitter"'));
const parts = page.split(/(?=<div class="settings-section" )/).slice(1);

test('every section of the Settings list is in the page, in the same order, and only the first one shows', () => {
  assert.deepEqual(parts.map((part) => part.match(/data-settings="([^"]+)"/)[1]), SETTINGS_SECTIONS.map((section) => section.id));
  assert.deepEqual(parts.map((part) => /^<div [^>]*\shidden>/.test(part)), SETTINGS_SECTIONS.map((_, index) => index > 0));
  assert.match(page, /<nav id="settings-nav" class="places settings-nav" aria-label="Settings sections">/);
  assert.match(page, new RegExp(`<h1 id="more-title" class="page-title">${SETTINGS_SECTIONS[0].label}</h1>`));
});

test('a section starts with a card that always shows, and a heading that repeats the title is for screen readers only', () => {
  for (const [index, part] of parts.entries()) {
    const card = part.match(/<(?:section|form) [^>]*class="settings-card[^>]*>/);
    assert.ok(card, SETTINGS_SECTIONS[index].id);
    assert.doesNotMatch(card[0], /\bhidden\b/);
    for (const [, attributes, words] of part.matchAll(/<h2 ([^>]*)>([^<]*)<\/h2>/g)) {
      if (words === SETTINGS_SECTIONS[index].label) assert.match(attributes, /class="sr-only"/, words);
      else assert.doesNotMatch(attributes, /sr-only/, words);
    }
  }
});

test('the names other parts of the app open a section by are there, each once', () => {
  const ids = SETTINGS_SECTIONS.map((section) => section.id);
  assert.equal(new Set(ids).size, ids.length);
  // src/app.js (openAssistant, the shortcuts list), src/updates-ui.js.
  for (const id of ['models', 'shortcuts', 'updates', 'permissions', 'long-chats']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('schedule'), 'Schedule is a place on Home, its switch is on that page');
  assert.match(html.slice(html.indexOf('id="view-automation"'), html.indexOf('id="view-more"')), /id="automations-background-toggle"/);
});
