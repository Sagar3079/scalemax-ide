// What Home lists, and how it writes a time (src/home.mjs). The drawn list is in test/nav-ui.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chatMatches, daysAgo, foundInside, homeSections, listTime, nearMatch, projectsOf, recentChats, recentTime, replyTime } from '../src/home.mjs';

const API = { name: 'api', path: '/you/api' };
const WEB = { name: 'web', path: '/you/web' };
const NOW = new Date(2026, 11, 24, 10, 30).getTime();
const at = (day, hour = 9, minute = 5, month = 11, year = 2026) => new Date(year, month, day, hour, minute).getTime();
const chat = (id, updatedAt, extra = {}) => ({ id, title: id, messages: [{ role: 'user', text: `about ${id}` }], createdAt: 1, updatedAt, folder: API, ...extra });
const ids = (groups) => groups.map((group) => [group.id, group.tasks.map((task) => task.id)]);

test('chats stand under the day they were last used, newest first, whatever order they are stored in', () => {
  const tasks = [
    chat('old', at(3)), chat('late last night', at(23, 23, 59)), chat('just after midnight', at(24, 0, 1)), chat('now', NOW),
    chat('pinned late', at(1), { pinned: 20 }), chat('pinned first', at(24), { pinned: 10 }),
    chat('put away', at(24), { archived: 5 }), chat('put away last', at(2), { archived: 8, pinned: 1 }),
    chat('empty', NOW, { messages: [] }), chat('no time', undefined),
  ];
  assert.deepEqual(ids(homeSections(tasks, { now: NOW })), [
    ['pinned', ['pinned first', 'pinned late']],
    ['today', ['now', 'just after midnight']],
    ['yesterday', ['late last night']],
    ['older', ['old', 'no time']],
    ['archived', ['put away last', 'put away']],
  ]);
  assert.deepEqual(tasks[0].id, 'old', 'the stored order is left alone');
  assert.deepEqual(homeSections(undefined), []);
  assert.deepEqual(homeSections([null, 3, { id: 4 }]), []);
});

test('a chat whose tab was closed on a message that was not sent is listed, any other empty one is not', () => {
  const chats = [{ id: 'draft', title: 'New chat', messages: [], updatedAt: NOW - 1000 }, { id: 'empty', title: 'New chat', messages: [], updatedAt: NOW - 1000 }];
  assert.deepEqual(homeSections(chats, { now: NOW }), []);
  assert.deepEqual(homeSections(chats, { now: NOW, drafted: (task) => task.id === 'draft' }).map((group) => [group.id, group.tasks.map((task) => task.id)]), [['today', ['draft']]]);
});

test('one folder, and what a search finds: in the name, the folder or the messages', () => {
  const tasks = [chat('a', NOW), chat('b', NOW, { folder: WEB }), chat('c', NOW, { folder: undefined })];
  assert.deepEqual(ids(homeSections(tasks, { now: NOW, folder: WEB.path })), [['today', ['b']]]);
  assert.deepEqual(ids(homeSections(tasks, { now: NOW, query: 'ABOUT C' })), [['today', ['c']]]);
  assert.equal(chatMatches(tasks[1], ' WEB '), true);
  assert.equal(chatMatches(tasks[1], ''), true);
  assert.equal(chatMatches(tasks[0], 'web'), false);
});

test('projects are the folders with chats that are not put away, the last used first', () => {
  const tasks = [chat('a', 1), chat('b', 5, { folder: WEB }), chat('c', 3), chat('d', 9, { archived: 1, folder: { name: 'gone', path: '/gone' } }), chat('e', 9, { folder: undefined })];
  assert.deepEqual(projectsOf(tasks), [{ path: WEB.path, name: 'web', count: 1 }, { path: API.path, name: 'api', count: 2 }]);
  assert.deepEqual(projectsOf(null), []);
});

test('the shelf of an empty chat lists the chats of all folders, the last used first, without empty and archived ones', () => {
  const tasks = [chat('a', 1), chat('b', 5, { folder: WEB }), chat('c', 3), chat('d', 9, { archived: 1 }), chat('e', 9, { folder: undefined }), chat('new', 12, { messages: [] })];
  assert.deepEqual(recentChats(tasks).map((task) => task.id), ['e', 'b', 'c', 'a']);
  assert.deepEqual(tasks.map((task) => task.id), ['a', 'b', 'c', 'd', 'e', 'new'], 'the list itself stays as it is');
  assert.deepEqual(recentChats(null), []);
});

test('times: a clock today and yesterday, then the day, with the year of an older one', () => {
  assert.equal(listTime(at(24, 9, 5), NOW), '09:05');
  assert.equal(listTime(at(23, 18, 42), NOW), '18:42');
  assert.equal(listTime(at(19), NOW), '19 Dec');
  assert.equal(listTime(at(7, 9, 5, 0, 2025), NOW), '7 Jan 2025');
  assert.equal(listTime(NaN, NOW), '');
  assert.equal(recentTime(NOW - 20_000, NOW), 'Now');
  assert.equal(recentTime(at(24, 9, 5), NOW), '09:05');
  assert.equal(recentTime(at(23, 18, 42), NOW), 'Yesterday');
  assert.equal(recentTime(at(19), NOW), '19 Dec');
  assert.equal(daysAgo(NOW + 86_400_000, NOW), 0, 'a clock set back does not hide a chat');
});

test('the moment of a reply among others has its day once it is not today', () => {
  const now = new Date(2026, 11, 24, 12, 0).getTime();
  assert.equal(replyTime(new Date(2026, 11, 24, 9, 5).getTime(), now), '09:05');
  assert.equal(replyTime(new Date(2026, 11, 23, 18, 42).getTime(), now), 'yesterday, 18:42');
  assert.equal(replyTime(new Date(2026, 11, 19, 8, 0).getTime(), now), '19 Dec, 08:00');
  assert.equal(replyTime(0, now), '');
});

test('a search takes what is typed as it is, in any case, across line breaks', () => {
  const task = chat('a', NOW, { title: 'Prices (new)', messages: [{ role: 'user', text: 'What about\nTAX? [see note] 5.50' }, { role: 'assistant' }] });
  for (const found of ['prices (', 'about tax?', '[SEE', '5.50', '  tax?  ', 'What  about']) assert.equal(chatMatches(task, found), true, found);
  for (const other of ['5x50', 'tax.', '.*', 'prices|x']) assert.equal(chatMatches(task, other), false, other);
  // Only what is not in the name needs a word about where it was found.
  assert.equal(foundInside(task, 'note'), true);
  assert.equal(foundInside(task, 'prices'), false);
  assert.equal(foundInside(task, 'API'), false, 'the folder stands in the row');
  assert.equal(foundInside(task, ' '), false);
});

test('the words shown beside a found chat start shortly before the place', () => {
  assert.equal(nearMatch('The delivery price is too low', 'DELIVERY'), 'The delivery price is too low');
  assert.equal(nearMatch('One two three four five six seven eight nine', 'eight'), '…five six seven eight nine');
  assert.equal(nearMatch('Averyveryveryverylongwordwithoutaspace end', 'aspace'), '…aspace end');
  assert.equal(nearMatch('Nothing here', 'zebra'), 'Nothing here');
});
