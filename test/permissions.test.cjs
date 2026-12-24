'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { savedPermission, requestPermission, stricterOf, createRunningPermission, settingsToSave } = require('../lib/permissions.cjs');
const { runPermission } = require('../lib/automations.cjs');

test('the saved settings mean the same in main and in the window', async () => {
  const { effectivePermission, normalizeSettings } = await import('../src/domain.mjs');
  for (const permission of [undefined, null, '', 'plan', 'manual', 'basic', 'bypass', 'ask', 'auto-write', 'full', 'readonly', 'nonsense', '__proto__', 4]) {
    for (const bypassConsent of [undefined, false, true, 'yes']) {
      for (const startInPlan of [undefined, false, true, 'yes']) {
        const settings = { permission, bypassConsent, startInPlan };
        const said = savedPermission(settings);
        assert.equal(said, effectivePermission(settings), JSON.stringify(settings));
        // The window writes the settings back in today's form: nobody's permission changes by it.
        assert.equal(savedPermission(normalizeSettings(settings)), said, `after the update: ${JSON.stringify(settings)}`);
      }
    }
  }
  for (const bad of [null, undefined, 'plan', [], 7]) assert.equal(savedPermission(bad), 'basic');
});

test('a request can only make its reply stricter', () => {
  const ask = (settings, request = {}) => requestPermission({ settings: () => settings, ...request });
  const bypass = { permission: 'bypass', bypassConsent: true };
  assert.equal(ask(bypass), 'bypass');
  assert.equal(ask(bypass, { plan: true }), 'plan');
  assert.equal(ask(bypass, { readOnly: true }), 'plan');
  for (const plan of ['true', 1, {}, null, undefined, false]) assert.equal(ask({ permission: 'manual' }, { plan }), 'manual', 'only true counts, and "no" never loosens anything');
  assert.equal(ask({ startInPlan: true, permission: 'basic' }, { plan: false }), 'plan');
  assert.equal(requestPermission({ settings: () => { throw new Error('unreadable'); } }), 'manual', 'nothing can be read: ask before everything');
});

test('a schedule without a permission of its own never gets looser by the update', async () => {
  const { normalizeSettings, normalizeAutomations } = await import('../src/domain.mjs');
  const old = { id: 'a1', name: 'Morning', prompt: 'Look', schedule: 'daily', time: '09:00', schemaVersion: 2, active: true };
  const before = { permission: 'plan', bypassConsent: false, prePlanPermission: 'basic' };
  const after = normalizeSettings(before);
  assert.equal(after.permission, 'basic');
  const [kept] = normalizeAutomations([old]);
  assert.equal('permission' in kept, false);
  for (const settings of [before, after]) {
    assert.equal(requestPermission({ own: runPermission(kept), settings: () => settings }), 'plan');
  }
  // One with its own keeps it, whatever the chats do; its Plan is not undone by the settings.
  assert.equal(requestPermission({ own: runPermission({ ...old, permission: 'plan' }), settings: () => ({ permission: 'basic' }) }), 'plan');
  assert.equal(requestPermission({ own: runPermission({ ...old, permission: 'manual' }), settings: () => after }), 'manual');
});

test('a reply that works follows a stricter choice at once, and never gets looser than it began', () => {
  assert.equal(stricterOf('bypass', 'manual'), 'manual');
  assert.equal(stricterOf('basic', 'nonsense'), 'manual');
  const never = { permission: 'bypass', bypassConsent: true };
  const reply = createRunningPermission('bypass');
  assert.equal(reply.current(), 'bypass');
  reply.chatPlan(true);
  assert.equal(reply.current(), 'plan');
  reply.chatPlan(undefined);
  assert.equal(reply.current(), 'bypass', 'back in Build: what it began with');
  reply.settings({ permission: 'basic' });
  assert.equal(reply.current(), 'basic');
  reply.settings(never);
  assert.equal(reply.current(), 'bypass');
  const careful = createRunningPermission('basic');
  careful.settings(never);
  assert.equal(careful.current(), 'basic');
  const planned = createRunningPermission('plan');
  planned.chatPlan(false);
  planned.settings(never);
  assert.equal(planned.current(), 'plan');
  // Said at once, before it is saved.
  const quick = createRunningPermission('bypass');
  assert.equal(quick.restrict('basic'), true);
  assert.equal(quick.restrict('manual'), true);
  assert.equal(quick.current(), 'manual');
  assert.equal(quick.restrict('plan'), true);
  assert.equal(quick.current(), 'plan');
  // A schedule has its own permission: the settings do not touch it, its chat's Plan does.
  const schedule = createRunningPermission('bypass', { own: 'bypass' });
  schedule.settings({ permission: 'manual' });
  assert.equal(schedule.current(), 'bypass');
  schedule.chatPlan(true);
  assert.equal(schedule.current(), 'plan');
});

test('while every chat is in Plan the state file says so to an older version too', async () => {
  const { normalizeSettings } = await import('../src/domain.mjs');
  const back = (settings) => normalizeSettings(JSON.parse(JSON.stringify(settingsToSave(settings))));
  for (const [permission, bypassConsent] of [['basic', false], ['manual', false], ['bypass', true]]) {
    const settings = normalizeSettings({ permission, bypassConsent, startInPlan: true });
    const saved = settingsToSave(settings);
    assert.equal(saved.permission, 'plan');
    assert.equal(savedPermission(saved), 'plan');
    assert.deepEqual([back(settings).permission, back(settings).bypassConsent, back(settings).startInPlan], [permission, bypassConsent, true]);
    assert.deepEqual(settingsToSave(back(settings)), { ...saved, prePlanPermission: saved.prePlanPermission }, 'the same after a second start');
  }
  const build = normalizeSettings({ permission: 'bypass', bypassConsent: true });
  assert.equal(settingsToSave(build), build, 'nothing changes without it');
  // The consent has to be there, whatever the file claims.
  assert.equal(normalizeSettings({ permission: 'plan', neverAskAfterPlan: true }).permission, 'basic');
  for (const odd of [null, undefined, 'x', []]) assert.equal(settingsToSave(odd), odd);
});
