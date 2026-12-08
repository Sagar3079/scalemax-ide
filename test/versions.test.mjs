import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TAIL_CHARS, MAX_VERSIONS, canKeepVersion, showVersion, startVersion, undoVersion, unpackVersions, versionMessages, versionsAt, versionsBefore,
} from '../src/versions.mjs';

const user = (text) => ({ role: 'user', text, time: 1 });
const reply = (text) => ({ role: 'assistant', text, time: 2 });
const task = (...messages) => ({ id: 't', title: 'T', messages });
const words = (item) => item.messages.map((message) => message.text);

test('an answer asked for again: both stay, one is on show', () => {
  const item = task(user('q'), reply('first'));
  assert.deepEqual(startVersion(item, 1), []);
  assert.deepEqual(words(item), ['q']);
  item.messages.push(reply('second'));
  assert.deepEqual(versionsAt(item, 1), { at: 1, current: 1, count: 2 });
  assert.equal(versionsAt(item, 0), null);
  assert.equal(showVersion(item, 1, 0), true);
  assert.deepEqual(words(item), ['q', 'first']);
  assert.equal(showVersion(item, 1, 0), false, 'it is on show already');
  assert.equal(showVersion(item, 1, 5), false);
  assert.equal(showVersion(item, 1, 1), true);
  assert.deepEqual(words(item), ['q', 'second']);
});

test('what followed goes with its own version, and comes back with it', () => {
  const item = task(user('q'), reply('a'), user('more'), reply('b'));
  startVersion(item, 0);
  item.messages.push(user('q2'), reply('a2'));
  showVersion(item, 0, 0);
  assert.deepEqual(words(item), ['q', 'a', 'more', 'b']);
  // A message said in one version is not in the other.
  item.messages.push(user('only here'));
  showVersion(item, 0, 1);
  assert.deepEqual(words(item), ['q2', 'a2']);
  showVersion(item, 0, 0);
  assert.equal(words(item).at(-1), 'only here');
});

test('versions inside versions', () => {
  const item = task(user('q'), reply('a'), user('more'), reply('b'));
  startVersion(item, 3);
  item.messages.push(reply('b2'));
  startVersion(item, 0);
  item.messages.push(user('new'), reply('n'));
  assert.equal(versionsAt(item, 3), null, 'those arrows belong to the other version');
  assert.deepEqual(versionMessages(item).map((message) => message.text).sort(), ['a', 'b', 'b2', 'more', 'q']);
  showVersion(item, 0, 0);
  assert.deepEqual(words(item), ['q', 'a', 'more', 'b2']);
  assert.deepEqual(versionsAt(item, 3), { at: 3, current: 1, count: 2 });
  showVersion(item, 3, 0);
  assert.deepEqual(words(item), ['q', 'a', 'more', 'b']);
});

test('nothing came of it: the version before is back, as if it had not been asked', () => {
  const item = task(user('q'), reply('a'));
  const before = JSON.stringify(item);
  startVersion(item, 1);
  assert.equal(undoVersion(item, 1), true);
  assert.equal(JSON.stringify(item), before);
  // One that was answered stays.
  startVersion(item, 1);
  item.messages.push(reply('b'));
  assert.equal(undoVersion(item, 1), false);
  // A third that never came leaves the two.
  startVersion(item, 1);
  assert.equal(undoVersion(item, 1), true);
  assert.deepEqual(versionsAt(item, 1), { at: 1, current: 1, count: 2 });
  assert.deepEqual(words(item), ['q', 'b']);
});

test('there is an end to how much is kept', () => {
  const item = task(user('q'), reply('0'));
  let dropped = [];
  for (let index = 1; index <= MAX_VERSIONS + 2; index += 1) {
    dropped = dropped.concat(startVersion(item, 1));
    item.messages.push(reply(String(index)));
  }
  assert.equal(versionsAt(item, 1).count, MAX_VERSIONS);
  assert.deepEqual(dropped.map((message) => message.text), ['0', '1', '2']);
  assert.equal(canKeepVersion(item, 1), true);
  assert.equal(canKeepVersion(task(user('q'), reply('x'.repeat(MAX_TAIL_CHARS + 1))), 1), false);
  assert.equal(startVersion(item, 9), null);
  assert.equal(startVersion(item, -1), null);
});

test('a summary of older turns is used only with the conversation it is of', () => {
  const summary = (through) => ({ summary: 'Earlier.', through, model: 'm', time: 1 });
  const item = { ...task(user('1'), reply('2'), user('3'), reply('4'), user('5'), reply('6')), compaction: summary(4) };
  // It covers messages that are set aside: it goes with them.
  startVersion(item, 1);
  assert.equal(item.compaction, undefined);
  item.messages.push(reply('other'));
  showVersion(item, 1, 0);
  assert.equal(item.compaction.through, 4);
  // One that ends before the versions part is right for both.
  const early = { ...task(user('1'), reply('2'), user('3'), reply('4')), compaction: summary(2) };
  startVersion(early, 3);
  early.messages.push(reply('b'));
  assert.equal(early.compaction.through, 2);
  showVersion(early, 3, 0);
  assert.equal(early.compaction.through, 2);
});

test('cutting the conversation keeps the versions before the cut', () => {
  const item = task(user('q'), reply('a'), user('r'), reply('b'));
  startVersion(item, 1);
  item.messages.push(reply('a2'), user('r2'), reply('b2'));
  startVersion(item, 3);
  item.messages.push(reply('b3'));
  assert.deepEqual(versionsBefore(item, 2).map((group) => group.at), [1]);
  assert.deepEqual(versionsBefore(item, 1), []);
  assert.deepEqual(versionMessages(item, 2).map((message) => message.text), ['b2']);
});

test('loading: every version is read the way tasks are, then put back in its place', () => {
  const item = task(user('q'), reply('a'), user('more'), reply('b'));
  startVersion(item, 3);
  item.messages.push(reply('b2'));
  startVersion(item, 0);
  item.messages.push(user('new'));
  const saved = JSON.parse(JSON.stringify([{ id: 'other', title: 'O', messages: [] }, item]));
  const { tasks, pack } = unpackVersions(saved);
  assert.equal(tasks.length, 4);
  // The reader drops what it does not know (here: anything but the role and the text).
  const read = tasks.map((entry) => ({ id: entry.id, title: entry.title, messages: entry.messages.map(({ role, text }) => ({ role, text })) }));
  const loaded = pack(read);
  assert.deepEqual(loaded.map((entry) => entry.id), ['other', 't']);
  const back = loaded[1];
  assert.deepEqual(words(back), ['new']);
  showVersion(back, 0, 0);
  assert.deepEqual(words(back), ['q', 'a', 'more', 'b2']);
  showVersion(back, 3, 0);
  assert.deepEqual(words(back), ['q', 'a', 'more', 'b']);
  assert.equal('time' in back.messages[0], false, 'it went through the reader');
});

test('loading: versions that make no sense are left out, and the conversation stays', () => {
  const messages = [user('q'), reply('a')];
  const bad = [
    'x', [null], [{ at: 1 }], [{ at: 9, current: 0, tails: [null, { messages }] }], [{ at: 1, current: 0, tails: [null] }],
    [{ at: 1, current: 1, tails: [null, { messages }] }], [{ at: 1, current: 0, tails: [null, { messages: [] }] }], [{ at: 1, current: 0, tails: [null, 'x'] }],
  ];
  for (const versions of bad) {
    const { tasks, pack } = unpackVersions([{ id: 't', title: 'T', messages, versions }]);
    const loaded = pack(tasks.map(({ id, title, messages: list }) => ({ id, title, messages: list })));
    assert.deepEqual(loaded, [{ id: 't', title: 'T', messages }], JSON.stringify(versions));
  }
  assert.deepEqual(unpackVersions(undefined).tasks, undefined);
});
