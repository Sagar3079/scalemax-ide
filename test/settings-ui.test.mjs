import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SETTINGS_GROUPS, groupOnScreen } from '../src/settings-ui.js';

test('every group of the Settings list starts at a heading of the page, in the page\'s order', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const page = html.slice(html.indexOf('id="view-more"'));
  const places = SETTINGS_GROUPS.map((group) => page.indexOf(`<h2 id="${group.heading}"`));
  for (const [index, place] of places.entries()) assert.ok(place > 0, SETTINGS_GROUPS[index].heading);
  assert.deepEqual(places, [...places].sort((a, b) => a - b));
  assert.match(page, /<nav id="settings-nav" class="settings-nav" aria-label="Settings sections">/);
});

test('a group starts in a section that always shows', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const { heading } of SETTINGS_GROUPS) {
    const section = html.match(new RegExp(`<section [^>]*aria-labelledby="${heading}"[^>]*>`));
    assert.ok(section, heading);
    assert.doesNotMatch(section[0], /\bhidden\b/);
  }
});

test('the group on screen is the last one above the reading line, and the last of all at the end', () => {
  assert.equal(groupOnScreen([30, 400, 900]), 0);
  assert.equal(groupOnScreen([-400, 119, 900]), 1);
  assert.equal(groupOnScreen([-900, -200, 120]), 2);
  assert.equal(groupOnScreen([-400, 119, 900], { atEnd: true }), 2);
  assert.equal(groupOnScreen([200, 400]), 0);
  assert.equal(groupOnScreen([]), -1);
});
