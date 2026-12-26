import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fitShelf, rowsThatFit } from '../src/front-fit.js';

// The shelf of an empty chat as the browser lays it out: from the lower edge up, `height` high, its
// heads, rows and gaps one under another (chat.css).
function shelfOf({ height, chats, connected = true, shown = true }) {
  const HEAD = 28; const WAY = 44; const GAP = 28;
  // (A low window has less over the head.)
  const TOP = height > 300 ? 29 : 19;
  const classes = new Set();
  const node = (extra) => ({ hidden: false, ...extra });
  const ways = node({ hidden: connected });
  const recent = node();
  const none = node({ hidden: true });
  const all = node({ hidden: true });
  const rows = Array.from({ length: Math.min(chats, 7) }, () => node());
  const waysEnd = () => (ways.hidden ? 0 : TOP + HEAD + 2 * WAY);
  const listTop = () => (ways.hidden ? TOP : waysEnd() + GAP) + HEAD;
  ways.getBoundingClientRect = () => ({ bottom: waysEnd() });
  const list = { children: rows, dataset: { count: String(chats) }, getBoundingClientRect: () => ({ top: listTop() }) };
  const parts = { '#connect-ways': ways, '#chat-recent': recent, '#chat-recent-list': list, '#chat-recent-none': none, '#chat-recent-all': all };
  const shelf = {
    classList: { remove: (name) => classes.delete(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    querySelector: (selector) => parts[selector],
    getClientRects: () => (shown ? [{}] : []),
    getBoundingClientRect: () => ({ bottom: height }),
  };
  fitShelf(shelf);
  return { rows: rows.filter((row) => !row.hidden).length, all: !all.hidden, none: !none.hidden, recent: !recent.hidden, off: classes.has('is-off') };
}
const list = (rows, all) => ({ rows, all, none: false, recent: true, off: false });

test('a row is only counted when it fits whole', () => {
  assert.deepEqual([rowsThatFit(35), rowsThatFit(36), rowsThatFit(71.6), rowsThatFit(72), rowsThatFit(-10)], [0, 1, 2, 2, 0]);
  const css = readFileSync(new URL('../src/chat.css', import.meta.url), 'utf8');
  assert.match(css.slice(css.indexOf('\n.shelf-row {')), /^\n\.shelf-row \{[^}]*\n {2}height: 36px;/, 'as high as the styles make it');
});

test('the shelf shows at most seven chats, as many as fit whole, and "All chats" while there are more', () => {
  assert.deepEqual(shelfOf({ height: 329, chats: 7 }), list(7, false), 'all of them: nothing more to show');
  assert.deepEqual(shelfOf({ height: 329, chats: 300 }), list(7, true));
  assert.deepEqual(shelfOf({ height: 205, chats: 7 }), list(4, true), 'a low window');
  assert.deepEqual(shelfOf({ height: 205, chats: 1 }), list(1, false));
  assert.deepEqual(shelfOf({ height: 329, chats: 0 }), { rows: 0, all: false, none: true, recent: true, off: false }, '"No chats yet"');
});

test('it gives way to the message box: no cut row, and no shelf without a whole one', () => {
  assert.deepEqual(shelfOf({ height: 140, chats: 7 }), list(2, true));
  const gone = shelfOf({ height: 80, chats: 7 });
  assert.deepEqual([gone.rows, gone.off], [0, true]);
  assert.equal(shelfOf({ height: 80, chats: 0 }).off, true);
});

test('without a model the ways to connect one come first, and the chats take what is left', () => {
  assert.deepEqual(shelfOf({ height: 329, chats: 9, connected: false }), list(3, true));
  assert.deepEqual(shelfOf({ height: 329, chats: 0, connected: false }), { rows: 0, all: false, none: true, recent: true, off: false });
  const low = shelfOf({ height: 205, chats: 9, connected: false });
  assert.deepEqual([low.recent, low.off], [false, false], 'the ways alone');
  assert.equal(shelfOf({ height: 140, chats: 9, connected: false }).off, true, 'the message box has "Connect a model" itself');
});

test('nothing is measured while a conversation is on screen', () => {
  assert.equal(shelfOf({ height: 0, chats: 7, shown: false }).rows, 7);
  assert.doesNotThrow(() => fitShelf(null));
});
