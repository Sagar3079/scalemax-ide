import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sizeText, vmStatus, stateText, controls } from '../src/vm-ui.js';

test('download sizes read as MB or GB', () => {
  assert.equal(sizeText(641 * 1024 * 1024), '641 MB');
  assert.equal(sizeText(1.5 * 1024 * 1024 * 1024), '1.5 GB');
  assert.equal(sizeText(0), '');
  assert.equal(sizeText('x'), '');
});

test('the state from main is checked before it is shown', () => {
  assert.equal(vmStatus(null), null);
  assert.equal(vmStatus([]), null);
  const status = vmStatus({ enabled: true, state: 'bogus', folders: ['a', 3, 'b'], busy: -1, error: 5, progress: { phase: 'downloading-image', received: '10', total: 20 } });
  assert.equal(status.state, 'not-set-up');
  assert.deepEqual(status.folders, ['a', 'b']);
  assert.equal(status.busy, 0);
  assert.equal(status.error, '');
  assert.deepEqual(status.progress, { phase: 'downloading-image', received: 10, total: 20 });
});

test('the line under the switch says what the machine does, with the download size first', () => {
  const base = { enabled: true, ready: false, error: '', progress: null, folders: [], busy: 0, downloadBytes: 641 * 1024 * 1024, available: { ok: true, reason: '' } };
  assert.equal(stateText({ ...base, state: 'not-set-up' }), 'Not set up. Setting it up downloads about 641 MB.');
  assert.equal(stateText({ ...base, state: 'downloading', progress: { phase: 'downloading-image', received: 50, total: 200 } }), 'Downloading Ubuntu… 25%');
  assert.match(stateText({ ...base, state: 'running', folders: ['proj'] }), /Sharing: proj\. It stops after 15 idle minutes/);
  assert.match(stateText({ ...base, state: 'running', busy: 2 }), /2 commands running/);
  assert.equal(stateText({ ...base, state: 'failed', error: 'macOS refused.' }), 'macOS refused.');
  assert.equal(stateText({ ...base, state: 'stopped', available: { ok: false, reason: 'WSL 2 is not installed.' } }), 'WSL 2 is not installed.');
  assert.equal(stateText(null), 'Checking this computer…');
});

test('controls follow the state', () => {
  const base = { enabled: true, ready: false, available: { ok: true } };
  assert.deepEqual(controls({ ...base, state: 'not-set-up' }), { toggle: true, setup: true, cancel: false, stop: false, remove: false });
  assert.deepEqual(controls({ ...base, state: 'downloading' }), { toggle: true, setup: false, cancel: true, stop: false, remove: false });
  assert.deepEqual(controls({ ...base, ready: true, state: 'running' }), { toggle: true, setup: false, cancel: false, stop: true, remove: true });
  assert.deepEqual(controls({ ...base, ready: true, state: 'stopped' }), { toggle: true, setup: false, cancel: false, stop: false, remove: true });
  assert.equal(controls({ ...base, state: 'not-set-up', available: { ok: false } }).toggle, false, 'unavailable: nothing to switch on');
  assert.equal(controls({ ...base, ready: true, state: 'running' }, true).stop, false, 'busy');
});

test('Preferences > Cowork has the switch, the status line and the buttons, labelled', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of ['vm-card', 'vm-enabled-toggle', 'vm-state', 'vm-progress', 'vm-setup-btn', 'vm-cancel-btn', 'vm-stop-btn', 'vm-remove-btn']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /Run commands in a virtual machine/);
  assert.match(html, /<script type="module" src="vm-ui.js"><\/script>/);
  const source = readFileSync(new URL('../src/vm-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|\.style\./);
});
