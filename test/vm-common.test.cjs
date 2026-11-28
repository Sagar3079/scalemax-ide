'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const common = require('../lib/vm/common.cjs');

const { guestMount, toGuest, toHost, mountPlan, placeholderPaths, mountsDiffer, mountChange, evictions, beforeBoot, connectionLost, transition, explain } = common;

test('a host folder appears under /mnt/scalemax with a stable, collision-free name', () => {
  const a = guestMount('/Users/me/Projects/My App');
  assert.match(a, /^\/mnt\/scalemax\/my-app-[0-9a-f]{12}$/);
  assert.equal(guestMount('/Users/me/Projects/My App'), a);
  assert.notEqual(guestMount('/Users/other/Projects/My App'), a, 'same name, other folder');
  assert.match(guestMount('C:\\Users\\me\\Report 2026'), /^\/mnt\/scalemax\/report-2026-[0-9a-f]{12}$/);
  assert.match(guestMount('/'), /^\/mnt\/scalemax\/folder-/);
  assert.doesNotMatch(guestMount('/x/my..project'), /\.\./, 'never "..", which the guest wrapper refuses');
  assert.match(guestMount('/x/ünïcødé ✓'), /^\/mnt\/scalemax\/[a-z0-9._-]+-[0-9a-f]{12}$/);
  for (const bad of ['relative/path', '', '/x\ny', null, '/a\0b']) assert.throws(() => guestMount(bad), { code: 'VM_BAD_FOLDER' });
});

test('paths translate between the host folder and its guest mount, never outside it', () => {
  const root = '/Users/me/proj';
  const base = guestMount(root);
  assert.equal(toGuest(root, root), base);
  assert.equal(toGuest('/Users/me/proj/src/a.js', root), `${base}/src/a.js`);
  assert.equal(toGuest('/Users/me/other', root), null);
  assert.equal(toGuest('/Users/me/proj/../other', root), null);
  assert.equal(toHost(`${base}/src/a.js`, root), '/Users/me/proj/src/a.js');
  assert.equal(toHost(base, root), root);
  assert.equal(toHost(`${base}/../../etc/passwd`, root), null);
  assert.equal(toHost('/etc/passwd', root), null);
  const win = 'C:\\Users\\me\\proj';
  assert.equal(toGuest('C:\\Users\\me\\proj\\src\\a.js', win), `${guestMount(win)}/src/a.js`);
  assert.equal(toHost(`${guestMount(win)}/src/a.js`, win), 'C:\\Users\\me\\proj\\src\\a.js');
  assert.equal(toGuest('D:\\elsewhere', win), null);
});

test('the mount list: task folders writable at their own guest paths, nothing else', () => {
  const plan = mountPlan(['/p/one', '/p/two', '/p/one']);
  assert.deepEqual(plan.map((m) => [m.location, m.writable]), [['/p/one', true], ['/p/two', true]]);
  assert.ok(plan.every((m) => /^\/mnt\/scalemax\/[a-z0-9._-]+$/.test(m.mountPoint)));
  assert.deepEqual(mountPlan([]), []);
  const many = Array.from({ length: 12 }, (_, i) => `/p/f${i}`);
  assert.equal(mountPlan(many).length, common.MAX_FOLDERS, 'at most MAX_FOLDERS, the most recent ones');
  assert.equal(mountPlan(many).at(-1).location, '/p/f11');
});

test('B: the placeholders the guest may make for a command: the top .git, .scalemax or its settings, where missing', () => {
  const lstatOf = (present) => (file) => {
    if (!(file in present)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { isDirectory: () => present[file] === 'dir' };
  };
  assert.deepEqual(placeholderPaths('/p/one', { lstat: lstatOf({}) }), ['/p/one/.git', '/p/one/.scalemax']);
  assert.deepEqual(placeholderPaths('/p/one', { lstat: lstatOf({ '/p/one/.git': 'file', '/p/one/.scalemax': 'dir' }) }), ['/p/one/.scalemax/settings.json'], 'a .git file is a .git');
  assert.deepEqual(placeholderPaths('/p/one', { lstat: lstatOf({ '/p/one/.git': 'dir', '/p/one/.scalemax': 'dir', '/p/one/.scalemax/settings.json': 'file' }) }), []);
  assert.deepEqual(placeholderPaths('/p/one', { lstat: lstatOf({ '/p/one/.git': 'dir', '/p/one/.scalemax': 'file' }) }), [], 'a .scalemax file is kept read-only, not replaced');
  assert.deepEqual(placeholderPaths('C:\\p\\one', { lstat: lstatOf({ 'C:\\p\\one\\.git': 'dir' }) }), ['C:\\p\\one\\.scalemax']);
  const unreadable = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  assert.deepEqual(placeholderPaths('/p/one', { lstat: unreadable }), [], 'only what is surely missing');
  assert.deepEqual(placeholderPaths('relative', { lstat: lstatOf({}) }), []);
});

test('WSL keeps at most MAX_FOLDERS shared and unmounts idle folders (item 2)', () => {
  const now = 10_000_000;
  const use = new Map([
    ['/a', { busy: 0, last: now - 16 * 60 * 1000 }], // idle for 16 minutes
    ['/b', { busy: 1, last: now - 60 * 60 * 1000 }], // old but running a command
    ['/c', { busy: 0, last: now - 1000 }],
  ]);
  assert.deepEqual(evictions({ mounted: ['/a', '/b', '/c'], use, now }), ['/a'], 'idle ones go, busy ones stay');
  const full = Array.from({ length: 8 }, (_, i) => `/f${i}`);
  const recent = new Map(full.map((root, i) => [root, { busy: 0, last: now - (8 - i) * 1000 }]));
  assert.deepEqual(evictions({ mounted: full, use: recent, now }), ['/f0'], 'the least recently used makes room');
  const allBusy = new Map(full.map((root) => [root, { busy: 1, last: now }]));
  assert.equal(evictions({ mounted: full, use: allBusy, now }), null, 'no room while all run commands');
  assert.deepEqual(evictions({ mounted: ['/x'], use: new Map([['/x', { busy: 0, last: now }]]), now }), []);
});

test('a machine found running that this session did not start is force-stopped first (item 3)', () => {
  assert.equal(beforeBoot({ real: 'running' }), 'force-stop');
  assert.equal(beforeBoot({ real: 'unknown' }), 'force-stop', 'Broken or unreadable: stopped too');
  assert.equal(beforeBoot({ real: 'stopped' }), 'boot');
  assert.equal(beforeBoot({ real: 'missing' }), 'boot');
  assert.equal(connectionLost(255), true, 'ssh could not reach the machine');
  assert.equal(connectionLost(-1), true);
  assert.equal(connectionLost(4294967295), true, 'wsl.exe');
  for (const code of [0, 1, 2, 125, 127, 130, 137, 143, null]) assert.equal(connectionLost(code), false, String(code));
});

test('a changed folder list needs a restart only when nothing runs (Lima), never on WSL', () => {
  assert.equal(mountChange({ mounted: ['/a'], root: '/a' }), 'none');
  assert.equal(mountChange({ mounted: ['/a'], root: '/b', busy: 0 }), 'restart');
  assert.equal(mountChange({ mounted: ['/a'], root: '/b', busy: 1 }), 'busy');
  assert.equal(mountChange({ mounted: ['/a'], root: '/b', busy: 3, live: true }), 'live');
  assert.equal(transition('running', 'crashed'), 'stopped');
  const a = mountPlan(['/a']);
  assert.equal(mountsDiffer(a, mountPlan(['/a'])), false);
  assert.equal(mountsDiffer(a, mountPlan(['/a', '/b'])), true);
  assert.equal(mountsDiffer(mountPlan(['/a', '/b']), mountPlan(['/b', '/a'])), true, 'order matters');
});

test('the machine moves only through its states', () => {
  assert.equal(transition('not-set-up', 'setup'), 'downloading');
  assert.equal(transition('downloading', 'downloaded'), 'stopped');
  assert.equal(transition('downloading', 'error'), 'failed');
  assert.equal(transition('downloading', 'cancelled'), 'not-set-up');
  assert.equal(transition('stopped', 'start'), 'starting');
  assert.equal(transition('starting', 'started'), 'running');
  assert.equal(transition('starting', 'error'), 'failed');
  assert.equal(transition('running', 'stop'), 'stopping');
  assert.equal(transition('stopping', 'stopped'), 'stopped');
  assert.equal(transition('failed', 'start'), 'starting');
  assert.equal(transition('running', 'removed'), 'not-set-up');
  assert.throws(() => transition('not-set-up', 'start'), { code: 'VM_STATE' });
  assert.throws(() => transition('running', 'start'), { code: 'VM_STATE' });
  assert.throws(() => transition('downloading', 'stop'), { code: 'VM_STATE' });
  for (const state of common.STATES) assert.ok(common.TRANSITIONS[state], state);
});

test('errors are explained in plain words, never as raw output', () => {
  assert.match(explain('error: VZErrorDomain Code=2'), /macOS 13/);
  assert.match(explain('Could not access KVM kernel module: Permission denied /dev/kvm'), /kvm/i);
  assert.match(explain('exec: "qemu-system-x86_64": executable file not found in $PATH'), /Install it/);
  assert.match(explain('Wsl/Service/CreateInstance/HCS_E_HYPERV_NOT_INSTALLED'), /Virtual Machine Platform/);
  assert.match(explain('WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED'), /wsl --install/);
  assert.match(explain('write /x: no space left on device'), /disk space/);
  assert.match(explain('something odd with token=abc123'), /could not start/);
  assert.doesNotMatch(explain('something odd with token=abc123'), /abc123/);
});

