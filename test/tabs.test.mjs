// The open chats of the strip as data (src/tabs.mjs). The drawn strip is in test/nav-ui.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeTab, closeTabs, dragStep, keepTabs, makeTabs, moveTab, nextAfterClose, openTab, orderTabs, readTabs, reopenTab, stepTab, tabAt, tabsJson } from '../src/tabs.mjs';

const tabs = (open, active = open[0] || '', closed = []) => makeTabs({ open, active, closed });

test('what was stored comes back; anything else is no tabs', () => {
  const kept = tabs(['a', 'b'], 'b', ['x']);
  assert.deepEqual(readTabs(tabsJson(kept)), { open: ['a', 'b'], active: 'b', closed: ['x'] });
  for (const bad of [null, undefined, '', '{', '[]', '7', '"a"', 'null']) assert.deepEqual(readTabs(bad), { open: [], active: '', closed: [] }, String(bad));
  assert.deepEqual(readTabs('{"open":["a","a",3,null,""],"active":"z","closed":["a","b","b"]}'), { open: ['a'], active: '', closed: ['b'] });
  assert.equal(makeTabs({ open: Array.from({ length: 200 }, (_, index) => `t${index}`) }).open.length, 60);
});

test('opening: a new tab at the right end, or the one it has; it is not "closed" any more', () => {
  assert.deepEqual(openTab(tabs(['a', 'b'], 'a', ['c']), 'c'), { open: ['a', 'b', 'c'], active: 'c', closed: [] });
  assert.deepEqual(openTab(tabs(['a', 'b'], 'a'), 'b'), { open: ['a', 'b'], active: 'b', closed: [] });
  const same = tabs(['a']);
  for (const bad of ['', null, undefined, 4]) assert.equal(openTab(same, bad), same);
});

test('a full strip: the tab not used for the longest time makes room, never one that works; it can be opened again', () => {
  const ids = Array.from({ length: 60 }, (_, index) => `t${index}`);
  const full = tabs(ids, 't59');
  const usedAt = (id) => (id === 't0' ? 5 : 100 + Number(id.slice(1)));
  const next = openTab(full, 'new', { usedAt, busy: (id) => id === 't0' });
  assert.equal(next.open.length, 60);
  assert.deepEqual([next.open[0], next.open.includes('t1'), next.open.at(-1), next.active, next.closed], ['t0', false, 'new', 'new', ['t1']]);
  assert.ok(reopenTab(next).open.includes('t1'));
  assert.deepEqual(openTab(full, 't3', { usedAt }).open, ids, 'one that is open takes nobody\'s place');
  assert.deepEqual(openTab(full, 'new', { usedAt, busy: () => true }).closed, ['t0'], 'all of them work: the oldest after all, and it is said where it went');
});

test('closing: the tab at the right takes over, else the left one; the others stay as they are', () => {
  const three = tabs(['a', 'b', 'c'], 'b');
  assert.equal(nextAfterClose(three, 'b'), 'c');
  assert.deepEqual(closeTab(three, 'b'), { open: ['a', 'c'], active: 'c', closed: ['b'] });
  assert.deepEqual(closeTab(tabs(['a', 'b', 'c'], 'c'), 'c'), { open: ['a', 'b'], active: 'b', closed: ['c'] });
  assert.deepEqual(closeTab(three, 'a'), { open: ['b', 'c'], active: 'b', closed: ['a'] });
  assert.deepEqual(closeTab(tabs(['a']), 'a'), { open: [], active: '', closed: ['a'] });
  assert.equal(closeTab(three, 'zz'), three);
});

test('reopening goes back through what was closed, past chats that are gone', () => {
  let state = tabs(['a', 'b', 'c']);
  for (const id of ['b', 'c']) state = closeTab(state, id);
  state = reopenTab(state);
  assert.deepEqual([state.open, state.active, state.closed], [['a', 'c'], 'c', ['b']]);
  assert.deepEqual(reopenTab(tabs(['a'], 'a', ['b', 'gone']), (id) => id !== 'gone'), { open: ['a', 'b'], active: 'b', closed: [] });
  assert.deepEqual(reopenTab(tabs(['a'])), { open: ['a'], active: 'a', closed: [] });
});

test('moving a tab changes the order and nothing else', () => {
  const three = tabs(['a', 'b', 'c'], 'b');
  assert.deepEqual(moveTab(three, 'c', 0), { open: ['c', 'a', 'b'], active: 'b', closed: [] });
  assert.deepEqual(moveTab(three, 'a', 99).open, ['b', 'c', 'a']);
  assert.deepEqual(moveTab(three, 'a', -5).open, ['a', 'b', 'c']);
  assert.equal(moveTab(three, 'zz', 1), three);
});

test('tabs of chats that are gone go; one in front hands over, and is not offered again', () => {
  const state = tabs(['a', 'b', 'c'], 'b', ['x', 'y']);
  assert.equal(keepTabs(state, () => true), state, 'the same object while nothing changed');
  assert.deepEqual(keepTabs(state, (id) => !['b', 'x'].includes(id)), { open: ['a', 'c'], active: 'c', closed: ['y'] });
  assert.deepEqual(keepTabs(state, () => false), { open: [], active: '', closed: [] });
});

test('the keys: a step goes round, numbers go by place and 9 is the last', () => {
  const three = tabs(['a', 'b', 'c'], 'c');
  assert.equal(stepTab(three, 1), 'a');
  assert.equal(stepTab(three, -1), 'b');
  assert.equal(stepTab(tabs(['a']), 1), '', 'nowhere to go');
  assert.equal(stepTab(makeTabs({ open: ['a', 'b'] }), -1), 'b');
  assert.equal(stepTab(makeTabs(), 1), '');
  assert.deepEqual([1, 3, 4, 9].map((number) => tabAt(three, number)), ['a', 'c', '', 'c']);
});

test('the order after a drag, and closing many at once', () => {
  const four = tabs(['a', 'b', 'c', 'd'], 'c', ['x']);
  assert.deepEqual(orderTabs(four, ['c', 'a', 'd', 'b']), { open: ['c', 'a', 'd', 'b'], active: 'c', closed: ['x'] });
  assert.deepEqual(orderTabs(four, ['d', 'gone']).open, ['d', 'a', 'b', 'c'], 'a tab nobody named is not lost');
  assert.deepEqual(closeTabs(four, 'a', 'others'), { open: ['a'], active: 'a', closed: ['x', 'b', 'c', 'd'] });
  assert.deepEqual(closeTabs(four, 'c', 'right'), { open: ['a', 'b', 'c'], active: 'c', closed: ['x', 'd'] });
  assert.deepEqual(closeTabs(four, 'b', 'right').active, 'b', 'the one in front went with them');
  assert.equal(closeTabs(four, 'd', 'right'), four);
  assert.equal(closeTabs(four, 'zz', 'others'), four);
  assert.deepEqual(reopenTab(closeTabs(four, 'a', 'others')).open, ['a', 'd'], 'the last one closed comes back first');
});

test('a dragged tab passes its neighbour at that one\'s middle, and does not go to and fro there', () => {
  // The held tab is 200 wide and starts at 100; its neighbours are 100 and 60 wide.
  const before = { left: 0, width: 100 };
  const after = { left: 302, width: 60 };
  assert.equal(dragStep({ left: 100, width: 200 }, before, after), 0);
  assert.equal(dragStep({ left: 131, width: 200 }, before, after), 0);
  assert.equal(dragStep({ left: 133, width: 200 }, before, after), 1);
  // It has passed: the neighbour stands at 100 now, and the tab is not sent back.
  assert.equal(dragStep({ left: 133, width: 200 }, { left: 100, width: 60 }, null), 0);
  assert.equal(dragStep({ left: 49, width: 200 }, before, after), -1);
  assert.equal(dragStep({ left: -400, width: 200 }, null, after), 0);
});
