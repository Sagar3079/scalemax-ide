'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const common = require('../lib/vm/common.cjs');

const { guestMount, toGuest, toHost, mountPlan, gitDirsOf, mountsDiffer, mountChange, guestArgv, transition, explain, GUEST_WRAPPER } = common;

test('a host folder appears under /mnt/scalemax with a stable, collision-free name', () => {
  const a = guestMount('/Users/me/Projects/My App');
  assert.match(a, /^\/mnt\/scalemax\/my-app-[0-9a-f]{12}$/);
  assert.equal(guestMount('/Users/me/Projects/My App'), a);
  assert.notEqual(guestMount('/Users/other/Projects/My App'), a, 'same name, other folder');
  assert.match(guestMount('C:\\Users\\me\\Report 2026'), /^\/mnt\/scalemax\/report-2026-[0-9a-f]{12}$/);
  assert.match(guestMount('/'), /^\/mnt\/scalemax\/folder-/);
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

test('the mount list: task folders writable, their Git folders read-only over them, nothing else', () => {
  const git = new Map([['/p/one', ['/p/one/.git', '/p/one/vendor/lib/.git', '/elsewhere/.git']]]);
  const plan = mountPlan(['/p/one', '/p/two'], git);
  assert.deepEqual(plan.map((m) => [m.location, m.writable]), [
    ['/p/one', true], ['/p/one/.git', false], ['/p/one/vendor/lib/.git', false], ['/p/two', true],
  ], 'a Git folder outside the task folder is never mounted');
  assert.equal(plan[1].mountPoint, `${guestMount('/p/one')}/.git`);
  assert.ok(plan.every((m) => m.mountPoint.startsWith('/mnt/scalemax/')));
  assert.ok(!plan.some((m) => m.location === '/' || m.location.startsWith('/Users/me') && !m.location.startsWith('/p')), 'no home folder');
  assert.deepEqual(mountPlan([]), []);
  const many = Array.from({ length: 12 }, (_, i) => `/p/f${i}`);
  assert.equal(mountPlan(many).length, common.MAX_FOLDERS, 'at most MAX_FOLDERS, the most recent ones');
  assert.equal(mountPlan(many).at(-1).location, '/p/f11');
  const lots = new Map([['/p/x', Array.from({ length: 20 }, (_, i) => `/p/x/m${i}/.git`)]]);
  assert.throws(() => mountPlan(['/p/x'], lots), { code: 'VM_TOO_MANY_GIT' });
  assert.deepEqual(gitDirsOf({ entries: [{ path: '/p/.git', type: 'dir' }, { path: '/p/w/.git', type: 'file' }, { path: '/p/l/.git', type: 'link' }] }), ['/p/.git'], 'only real Git folders: a .git file points outside');
  assert.deepEqual(gitDirsOf(null), []);
});

test('a changed folder list needs a restart only when nothing runs (Lima), never on WSL', () => {
  assert.equal(mountChange({ mounted: ['/a'], root: '/a' }), 'none');
  assert.equal(mountChange({ mounted: ['/a'], root: '/b', busy: 0 }), 'restart');
  assert.equal(mountChange({ mounted: ['/a'], root: '/b', busy: 1 }), 'busy');
  assert.equal(mountChange({ mounted: ['/a'], root: '/b', busy: 3, live: true }), 'live');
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

test('the guest argv passes the command as one argument, never pasted into the wrapper', () => {
  const hostile = `echo "$(id)"; rm -rf / ' \` ; exit`;
  const argv = guestArgv(hostile, { mode: 'pipe', term: 'xterm-256color' });
  assert.deepEqual(argv.slice(0, 6), ['/usr/bin/env', 'TERM=xterm-256color', 'LANG=C.UTF-8', '/bin/bash', '-c', GUEST_WRAPPER]);
  assert.deepEqual(argv.slice(6), ['scalemax', hostile, 'pipe']);
  assert.equal(guestArgv('ls', { term: 'x; rm' })[1], 'TERM=dumb');
  assert.throws(() => guestArgv('ls', { mode: 'other' }), { code: 'INVALID_COMMAND' });
  assert.throws(() => guestArgv(' '), { code: 'INVALID_COMMAND' });
  assert.throws(() => guestArgv('a\0b'), { code: 'INVALID_COMMAND' });
});

// The wrapper is plain bash: it runs here too (the guest is Ubuntu, so bash 5 there).
const bash = fs.existsSync('/bin/bash') && process.platform !== 'win32';
function wrapped(command, mode, { input = '', closeAfter } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('/bin/bash', ['-c', GUEST_WRAPPER, 'scalemax', command, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    if (input) child.stdin.write(input);
    if (closeAfter !== undefined) setTimeout(() => child.stdin.end(), closeAfter);
    child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - started }));
  });
}

test('the guest wrapper: exit codes, stderr, input, and no messages of its own', { skip: !bash && 'needs bash' }, async () => {
  assert.deepEqual(await wrapped('echo out; echo err >&2; exit 3', 'closed').then(({ code, out, err }) => ({ code, out, err })), { code: 3, out: 'out\n', err: 'err\n' });
  assert.equal((await wrapped('read x; echo "got $x"', 'pipe', { input: 'abc\n' })).out, 'got abc\n');
  assert.equal((await wrapped('cat; echo done', 'closed')).out, 'done\n', 'a foreground command reads nothing');
  assert.equal((await wrapped('echo "$1-$0"', 'closed')).out, '-bash\n', 'the command gets no arguments of the wrapper');
});

test('the guest wrapper ends the command when the host side goes, and what it left behind', { skip: !bash && 'needs bash' }, async () => {
  const gone = await wrapped('sleep 31', 'pipe', { closeAfter: 200 });
  assert.equal(gone.code, 143);
  assert.ok(gone.ms < 3000);
  const stubborn = await wrapped('trap "" TERM; sleep 32', 'pipe', { closeAfter: 200 });
  assert.equal(stubborn.code, 137, 'SIGKILL after the grace');
  const quick = await wrapped('echo quick; (sleep 33 &); exit 0', 'pipe');
  assert.equal(quick.out, 'quick\n');
  assert.ok(quick.ms < 3000, 'a background leftover does not hold the output open');
});
