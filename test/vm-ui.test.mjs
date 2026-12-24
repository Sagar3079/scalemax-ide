import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sizeText, vmStatus, stateText, controls, needed, descriptionPoints } from '../src/vm-ui.js';

// The points as one text, as the page reads.
const descriptionText = (driver) => descriptionPoints(driver).join(' ');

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

test('Settings > Commands has the switch, the status line and the buttons, labelled', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of ['vm-card', 'vm-enabled-toggle', 'vm-state', 'vm-progress', 'vm-setup-btn', 'vm-cancel-btn', 'vm-stop-btn', 'vm-remove-btn']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /Run commands in a virtual machine/);
  assert.match(html, /<script type="module" src="vm-ui.js"><\/script>/);
  const source = readFileSync(new URL('../src/vm-ui.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|\.style\./);
});

test('item 8: the first command asks once, and the set-up does not ask again', async () => {
  let setups = 0;
  globalThis.window = { scalemaxAPI: { vm: { setup: async () => { setups += 1; return { ok: true, data: { state: 'running', ready: true } }; }, status: async () => ({ ok: false }) } } };
  try {
    let asked = 0;
    await needed({ state: 'not-set-up', ready: false, available: { ok: true } }, { ask: async () => { asked += 1; return true; } });
    assert.equal(asked, 1);
    assert.equal(setups, 1);
    let declined = 0;
    await needed({ state: 'not-set-up', ready: false, available: { ok: true } }, { ask: async () => { declined += 1; return false; } });
    assert.equal(declined, 1);
    assert.equal(setups, 1, 'Not now sets nothing up');
  } finally {
    delete globalThis.window;
  }
});

test('round 3 / 3: the Settings description is per platform, and true there', () => {
  const lima = descriptionText('lima');
  const wsl = descriptionText('wsl');
  const unknown = descriptionText('');
  assert.notEqual(lima, wsl);
  assert.match(lima, /cannot reach this computer's own services/);
  assert.doesNotMatch(wsl, /cannot reach this computer's own services|not reachable from this computer/);
  assert.match(wsl, /Not isolated on Windows/);
  assert.match(wsl, /localhost forwarding/);
  assert.match(wsl, /other WSL distributions/);
  assert.match(wsl, /Windows' own localhost is not/);
  // Round 4 / C: the network setting does not cover VM sockets to Windows, and it says so.
  assert.match(wsl, /applies there too, except for VM sockets/);
  assert.match(wsl, /VM sockets \(AF_VSOCK\) from the machine to Windows are not blocked, also with network off/);
  assert.match(unknown, /applies there too \(on Windows, except for the machine's VM sockets to Windows\)/);
  assert.doesNotMatch(lima, /VSOCK|VM sockets/);
  assert.doesNotMatch(unknown, /cannot reach this computer's own services/, 'before main says which, only what holds everywhere');
  assert.equal(vmStatus({ driver: 'wsl' }).driver, 'wsl');
  assert.equal(vmStatus({ driver: 'evil' }).driver, '');
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  // The row has one line; the whole of it, filled in for this computer, stands behind it.
  assert.match(html, /<summary>What the machine can and cannot do<\/summary>\s*<ul id="vm-more-text"/);
  for (const text of [lima, wsl, unknown]) assert.doesNotMatch(text, /Cowork|\btask/);
  for (const driver of ['', 'lima', 'wsl']) for (const point of descriptionPoints(driver)) assert.ok(point.length <= 340, `${driver}: one thing a point`);
});

test('F4 C2: Settings says what happens to private data in a task folder, on every platform', () => {
  for (const driver of ['', 'lima', 'wsl']) {
    const text = descriptionText(driver);
    assert.doesNotMatch(text, /not your home folder, your keys/, `${driver}: no longer claimed outright`);
    assert.match(text, /private data/, driver);
    assert.match(text, /ScaleMax's own data/, driver);
  }
  assert.match(descriptionText('lima'), /those places are hidden from the command\. Where the machine cannot be sure to hide them [^.]*, the chat runs its commands on this computer instead\./);
  assert.match(descriptionText('wsl'), /asks before each command instead/);
});
