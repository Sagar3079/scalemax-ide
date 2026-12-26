// The words of the Schedule page (src/schedule-view.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { permissionHint, scheduleFolder, scheduleText, shortTime, whereText } from '../src/schedule-view.mjs';

test('when a schedule runs, in words, with the times written as on Home', () => {
  assert.equal(scheduleText({ schedule: 'weekly', dayOfWeek: 1, time: '09:00' }), 'Every Monday, 09:00');
  assert.equal(scheduleText({ schedule: 'daily', time: '17:30' }), 'Every day, 17:30');
  assert.equal(scheduleText({ schedule: 'monthly', dayOfMonth: 3, time: '07:05' }), 'Day 3 of every month, 07:05');
  assert.equal(scheduleText({ schedule: 'hourly', time: '00:15' }), 'Every hour at :15');
  assert.deepEqual([1, 30].map((minutes) => scheduleText({ schedule: 'interval', intervalMinutes: minutes })), ['Every minute', 'Every 30 minutes']);
  const now = new Date(2026, 11, 24, 12).getTime();
  assert.equal(scheduleText({ schedule: 'once', time: '09:00', runAt: new Date(2026, 11, 27, 9).getTime() }, { now }), 'Once, 27 Dec, 09:00');
});

test('a time names the year only when it is another one', () => {
  const now = new Date(2026, 11, 24).getTime();
  assert.equal(shortTime(new Date(2026, 5, 1, 8).getTime(), { now }), '1 Jun, 08:00');
  assert.equal(shortTime(new Date(2027, 0, 2, 18, 5).getTime(), { now }), '2 Jan 2027, 18:05');
});

test('where it runs and what it asks, also for one made before each had a folder of its own', () => {
  assert.equal(whereText({ folder: { name: 'my-shop' }, permission: 'basic' }), 'In my-shop, asks before changes');
  assert.equal(whereText({ folder: null, permission: 'plan' }), 'Without a folder, changes nothing');
  // Never in whichever folder is open: where its chat works, or in none.
  assert.equal(whereText({}, 'manual'), 'Without a folder, asks before every step');
  const chats = [{ id: 'x' }, { automationId: 'a1', folder: { name: 'my-shop', path: '/my-shop' } }];
  assert.equal(whereText({ id: 'a1' }, 'basic', { folder: scheduleFolder({ id: 'a1' }, chats) }), 'In my-shop, asks before changes');
  assert.equal(scheduleFolder({ id: 'a1', folder: null }, chats), null, 'one made without a folder keeps none');
  assert.equal(scheduleFolder({ id: 'a2' }, chats), null);
});

test('the line under the choice says what happens with no window open', () => {
  for (const permission of ['basic', 'manual']) assert.match(permissionHint(permission), /no window open it is refused/);
  assert.match(permissionHint('bypass'), /without asking, also with no window open\. What always asks, such as sending mail, is refused/);
  assert.match(permissionHint('plan'), /only reads/);
  assert.equal(permissionHint('nonsense'), permissionHint('basic'));
  // Without a sandbox (Windows) every command asks, whatever was chosen: nothing here promises more.
  assert.equal(permissionHint('bypass', { sandbox: false }), 'Changes files without asking. Commands always ask, so with no window open they are refused.');
  assert.equal(permissionHint('basic', { sandbox: false }), permissionHint('basic'));
  assert.equal(whereText({ folder: { name: 'my-shop' }, permission: 'bypass' }, 'basic', { sandbox: false }), 'In my-shop, asks before commands');
});
