// Small page parts of the window: toasts (src/toast-ui.js) and what src/window-ui.js decides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toastTime } from '../src/toast-ui.js';
import { badgeCountFor, carriesFiles, textUnder, underPointer, zoomText } from '../src/window-ui.js';

test('a toast stays long enough to be read, and longer with a button', () => {
  assert.equal(toastTime('Saved'), 2600);
  assert.ok(toastTime('x'.repeat(80)) > 5000);
  assert.equal(toastTime('x'.repeat(2000)), 9000);
  assert.equal(toastTime('Archived', { action: true }), 7000);
  assert.ok(Number.isFinite(toastTime(undefined)));
  const stays = toastTime('Not saved', { action: true, stay: true });
  assert.ok(stays > 60 * 60 * 1000 && stays < 2 ** 31, 'until it is closed, within what a timer can count');
});

test('the zoom is said in per cent', () => {
  assert.equal(zoomText(1.1), '110%');
  assert.equal(zoomText(1.25), '125%');
  for (const odd of [0, NaN, undefined, -1]) assert.equal(zoomText(odd), '100%');
});

/** A node inside these: { selector: node }. */
const inside = (parents) => ({ closest: (selector) => parents[selector] || null });
const BLOCK = '.md-code, .chat-bubble pre';

test('a right-click knows a message and the code in it', () => {
  const bubble = { querySelector: (selector) => (selector === '.msg-text' ? { innerText: 'Hello ' } : null) };
  const code = { querySelector: () => ({ textContent: 'let a = 1;\n' }) };
  const inMessage = inside({ '.chat-bubble:not(.live-reply)': bubble, '.chat-bubble': bubble });
  const inCode = inside({ [BLOCK]: code, '.chat-bubble:not(.live-reply)': bubble, '.chat-bubble': bubble });
  assert.equal(underPointer(inMessage), 'message');
  assert.equal(underPointer(inCode), 'code message');
  assert.equal(underPointer(inside({})), '');
  assert.equal(underPointer(null), '');
  assert.equal(textUnder(inCode, 'code'), 'let a = 1;');
  assert.equal(textUnder(inCode, 'message'), 'Hello');
  assert.equal(textUnder(null, 'code'), '');
});

test('only a drag with files in it is stopped', () => {
  assert.equal(carriesFiles({ types: ['Files'] }), true);
  assert.equal(carriesFiles({ types: ['text/plain', 'text/html'] }), false);
  assert.equal(carriesFiles(null), false);
});

test('the badge counts replies not seen, the archived ones left out', () => {
  assert.equal(badgeCountFor({ unread: new Set(['a', 'b']), archived: (id) => id === 'b' }), 1);
  assert.equal(badgeCountFor({ unread: new Set(['a']), away: true }), 2);
  assert.equal(badgeCountFor(), 0);
});
