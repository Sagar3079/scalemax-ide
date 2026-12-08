// The sidebar's task list: what a task remembers, what goes where, and the name a task gets
// (src/task-list.mjs). The drawn list is in test/nav-ui.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UnreadTasks, autoTitle, cleanTaskName, isArchived, isGreeting, isPinned, matchPieces, neighbourTask, rowsShown,
  startTask, taskAfter, taskMarks, taskSections, titleFromMessage, windowTitle,
} from '../src/task-list.mjs';
import { fullTaskTitle } from '../src/sessions.mjs';
import { taskMenu } from '../src/task-menu-ui.js';

const API = { name: 'api', path: '/you/api' };
const WEB = { name: 'web', path: '/you/web' };
const task = (id, extra = {}) => ({ id, title: id, messages: [{ role: 'user', text: id }], createdAt: 1, updatedAt: 1, folder: API, ...extra });

test('a task keeps its marks, and anything else saved in their place is dropped', () => {
  assert.deepEqual(taskMarks({ pinned: 5, archived: 6, named: true, unread: true, other: 1 }), { pinned: 5, archived: 6, named: true, unread: true });
  assert.deepEqual(taskMarks({ pinned: true, archived: 'yes', named: 1, unread: 'x' }), {});
  assert.deepEqual(taskMarks({ pinned: NaN, archived: -1, named: false, unread: false }), {});
  for (const old of [{}, null, undefined, 'task']) assert.deepEqual(taskMarks(old), {}, 'a task saved by an older version');
  assert.equal(isPinned(task('a')), false);
  assert.equal(isArchived(task('a', { archived: 3 })), true);
});

test('pinned tasks stand on top, archived ones at the end, and neither in its folder', () => {
  const tasks = [
    task('new', { updatedAt: 9 }), task('late pin', { pinned: 20 }), task('first pin', { pinned: 10, folder: WEB }),
    task('put away', { archived: 5 }), task('put away last', { archived: 8, pinned: 1 }), task('web', { folder: WEB }),
    task('empty', { messages: [], pinned: 3 }),
  ];
  const sections = taskSections(tasks, 'new');
  assert.deepEqual(sections.pinned.map(({ id }) => id), ['first pin', 'late pin'], 'in the order they were pinned');
  assert.deepEqual(sections.archived.map(({ id }) => id), ['put away last', 'put away'], 'the last one put away first; archived wins over pinned');
  const listed = sections.groups.flatMap((group) => group.tasks.map(({ id }) => id));
  assert.ok(listed.includes('new') && listed.includes('web'));
  for (const id of ['late pin', 'first pin', 'put away', 'put away last']) assert.ok(!listed.includes(id), id);
  assert.deepEqual(taskSections(undefined, 'x').pinned, []);
});

test('the app starts in the last task that is not put away', () => {
  assert.equal(startTask([task('a', { archived: 1 }), task('b')]).id, 'b');
  assert.equal(startTask([task('a', { archived: 1 })]), null);
  assert.equal(startTask(undefined), null);
});

test('a long group shows its newest rows, and the one on screen', () => {
  const tasks = Array.from({ length: 50 }, (_, index) => task(`t${index}`));
  assert.equal(rowsShown(tasks, 't0').length, 30);
  const shown = rowsShown(tasks, 't44');
  assert.equal(shown.length, 31);
  assert.equal(shown.at(-1).id, 't44');
  assert.equal(rowsShown(tasks, 't0', { all: true }).length, 50);
  assert.equal(rowsShown(tasks.slice(0, 33), 't0').length, 33, 'no button for two or three rows');
});

test('a name the user types is one clean line', () => {
  assert.equal(cleanTaskName('  My \n plan\t '), 'My plan');
  assert.equal(cleanTaskName('a‮b\u0000c'), 'a b c', 'nothing that turns the text round');
  assert.equal(cleanTaskName('क्‍ष 👩‍💻'), 'क्‍ष 👩‍💻', 'joined letters and emoji stay joined');
  assert.equal([...cleanTaskName('😀'.repeat(300))].length, 120);
  for (const nothing of ['', '   ', '\n', null, undefined]) assert.equal(cleanTaskName(nothing), '');
});

test('a greeting does not name a task; the message after it does', () => {
  for (const hello of ['hi', 'Hii', 'hello!', 'Hey there', 'ok', 'test', 'Good morning', 'hlo', 'hi   bro..']) assert.equal(isGreeting(hello), true, hello);
  for (const asked of ['hire a designer', 'test the login page', 'high score table', 'hello world in C', '']) assert.equal(isGreeting(asked), false, asked);
  const fresh = { title: 'New Task', messages: [] };
  assert.equal(autoTitle(fresh, 'hi'), 'Hi');
  const greeted = { title: 'Hi', messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'Hello!' }] };
  assert.equal(autoTitle(greeted, 'make a todo app'), 'Make a todo app');
  assert.equal(autoTitle({ ...greeted, named: true }, 'make a todo app'), '', 'a name the user gave stays');
  assert.equal(autoTitle({ ...greeted, title: 'My chat' }, 'make a todo app'), '');
  const going = { title: 'Make a todo app', messages: [{ role: 'user', text: 'make a todo app' }] };
  assert.equal(autoTitle(going, 'now add dark mode'), '');
  assert.equal(autoTitle({ title: 'New Task', messages: [] }, '', { pictures: 2 }), 'Pictures');
  assert.equal(autoTitle({ title: 'New Task', messages: [] }, ''), '');
});

test('a task is named in words, cut between them', () => {
  assert.equal(titleFromMessage('fix   the **login** page'), 'Fix the login page');
  assert.equal(titleFromMessage('fix the login page\nit shows a blank screen'), 'Fix the login page', 'its first line');
  assert.equal(titleFromMessage('Hi\n\nPlease write a poem about the sea'), 'Please write a poem about the sea');
  assert.equal(titleFromMessage('why does this fail?\n```js\nthrow new Error()\n```'), 'Why does this fail?');
  const long = titleFromMessage('summarise the quarterly report and compare it with the one from last year');
  assert.ok(long.length <= 47 && long.endsWith('…'), long);
  assert.ok(!/\s…$/.test(long));
  assert.ok('Summarise the quarterly report and compare it with the one from last year'.startsWith(long.slice(0, -1)));
  assert.ok(titleFromMessage('x'.repeat(200)).length <= 47);
  assert.equal(titleFromMessage(''), '');
  // A saved file is named by the whole first message, not by its cut.
  const text = 'summarise the quarterly report and compare it with the one from last year';
  assert.equal(fullTaskTitle({ title: long, messages: [{ role: 'user', text }] }), text);
});

test('the next and previous task go round; a task that leaves gives its place to the one under it', () => {
  const ids = ['a', 'b', 'c'];
  assert.equal(neighbourTask(ids, 'c', 1), 'a');
  assert.equal(neighbourTask(ids, 'a', -1), 'c');
  assert.equal(neighbourTask(ids, 'x', 1), 'a');
  assert.equal(neighbourTask(['a'], 'a', 1), '');
  assert.equal(neighbourTask([], 'a', 1), '');
  assert.equal(taskAfter(ids, 'b'), 'c');
  assert.equal(taskAfter(ids, 'c'), 'b');
  assert.equal(taskAfter(['a'], 'a'), '');
});

test('a search marks every place it found, in any case', () => {
  assert.deepEqual(matchPieces('Login and login', 'LOGIN'), [
    { text: 'Login', hit: true }, { text: ' and ', hit: false }, { text: 'login', hit: true },
  ]);
  assert.deepEqual(matchPieces('a.b', '.'), [{ text: 'a', hit: false }, { text: '.', hit: true }, { text: 'b', hit: false }]);
  assert.deepEqual(matchPieces('plain', ''), [{ text: 'plain', hit: false }]);
  assert.deepEqual(matchPieces('', 'x'), []);
  for (const [text, find] of [['İstanbul login', 'login'], ['<b>x</b>', 'b']]) assert.equal(matchPieces(text, find).map((piece) => piece.text).join(''), text);
});

test('the window is named after the task', () => {
  assert.equal(windowTitle('Fix\nlogin'), 'Fix login — ScaleMax');
  assert.equal(windowTitle(''), 'ScaleMax');
  assert.equal(windowTitle(undefined), 'ScaleMax');
});

test('a reply not seen yet is kept with its task', () => {
  let tasks = [task('a', { unread: true }), task('b')];
  const unread = new UnreadTasks(() => tasks);
  assert.deepEqual([...unread], ['a']);
  unread.add('b');
  assert.equal(tasks[1].unread, true);
  unread.delete('a');
  assert.equal('unread' in tasks[0], false);
  // A task replaced by another object (a reply saved by main) is still the same task.
  tasks = [task('a'), task('b')];
  unread.delete('b');
  assert.equal(unread.size, 0);
  unread.add('gone');
  assert.equal(unread.has('gone'), true);
});

test('the menu of a task says what can be done with it now', () => {
  const names = (of) => taskMenu(of).flat().map((item) => item.label);
  assert.deepEqual(names(task('a')), ['Pin to top', 'Rename', 'Copy chat', 'Save as file…', 'Make a copy', 'Archive', 'Delete…']);
  assert.equal(names(task('a', { pinned: 1 }))[0], 'Unpin');
  assert.deepEqual(names(task('a', { archived: 1 })), ['Rename', 'Copy chat', 'Save as file…', 'Make a copy', 'Unarchive', 'Delete…']);
});
