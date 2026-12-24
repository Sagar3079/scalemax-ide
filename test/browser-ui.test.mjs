// The Browser button and Add-ons > Tools (src/browser-ui.js): what they show from main's state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { browserButtonLabel, browserState } from '../src/browser-ui.js';

test('the Browser button names how many pages are open', () => {
  assert.equal(browserButtonLabel(0), 'Show the ScaleMax Browser');
  assert.equal(browserButtonLabel(1), 'Show the ScaleMax Browser, 1 page open');
  assert.equal(browserButtonLabel(3), 'Show the ScaleMax Browser, 3 pages open');
  assert.equal(browserButtonLabel(-2), 'Show the ScaleMax Browser');
});

test('main\'s state is read defensively: on unless it says off', () => {
  assert.deepEqual(browserState({ enabled: false, tabs: 2, open: true }), { enabled: false, tabs: 2, open: true });
  assert.deepEqual(browserState({}), { enabled: true, tabs: 0, open: false });
  assert.deepEqual(browserState({ tabs: '9' }), { enabled: true, tabs: 0, open: false });
  assert.equal(browserState(null), null);
  assert.equal(browserState([]), null);
});

test('the page has the button, the switch and the clear button, and loads the module', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of ['browser-btn', 'browser-btn-count', 'browser-enabled-toggle', 'browser-clear-btn', 'browser-status']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /<script type="module" src="browser-ui\.js"><\/script>/);
  assert.match(html, /<button id="browser-enabled-toggle" class="switch"[^>]* aria-label="Chats may use Browser"/);
  const source = fs.readFileSync(new URL('../src/browser-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|\.style\./);
});
