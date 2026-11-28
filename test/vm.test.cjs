'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createVm, guestMount } = require('../lib/vm/index.cjs');
const { createFakeDriver } = require('../lib/vm/fake.cjs');
const { createVmService } = require('../lib/vm/service.cjs');
const { commandLine } = require('../lib/commands.cjs');
const { createJobManager } = require('../lib/jobs.cjs');
const { createWorkspaceTools } = require('../lib/workspace-tools.cjs');

// Timers the test fires by hand.
function clock() {
  const timers = new Set();
  return {
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimer: (timer) => timers.delete(timer),
    fire(ms) { for (const timer of [...timers]) if (timer.ms === ms) { timers.delete(timer); timer.fn(); } },
    pending: (ms) => [...timers].filter((timer) => timer.ms === ms).length,
  };
}
function machine({ installed = true, ...driverOptions } = {}, { scans = {}, ...options } = {}) {
  const driver = createFakeDriver({ installed, ...driverOptions });
  const time = clock();
  const changes = [];
  const vm = createVm({
    driver, setTimer: time.setTimer, clearTimer: time.clearTimer, onChange: (s) => changes.push(s.state),
    scan: async (root) => scans[root] ?? { entries: [], stamps: new Map(), complete: true }, ...options,
  });
  return { vm, driver, time, changes };
}
const IDLE = 15 * 60 * 1000;

test('set up: downloading with progress, then stopped and ready; a failure is shown', async () => {
  const { vm, changes } = machine({ installed: false });
  assert.equal(vm.status().state, 'not-set-up');
  assert.ok(vm.status().downloadBytes > 0);
  const seen = [];
  await vm.setup({ onProgress: (p) => seen.push(p.phase) });
  assert.deepEqual(changes.slice(0, 1), ['downloading']);
  assert.equal(vm.status().state, 'stopped');
  assert.equal(vm.ready(), true);
  assert.deepEqual(seen, ['downloading-image', 'ready']);
  const broken = machine({ installed: false });
  broken.driver.install = async () => { throw Object.assign(new Error('Lima did not match its pinned checksum.'), { code: 'VM_CHECKSUM_MISMATCH' }); };
  await assert.rejects(broken.vm.setup(), { code: 'VM_CHECKSUM_MISMATCH' });
  assert.equal(broken.vm.status().state, 'failed');
  assert.match(broken.vm.status().error, /checksum/);
});

test('a command boots the machine with its folder mounted and its Git folders read-only', async () => {
  const root = '/Users/me/proj';
  const { vm, driver } = machine({}, { scans: { [root]: { entries: [{ path: `${root}/.git`, type: 'dir' }, { path: `${root}/sub/.git`, type: 'file' }], stamps: new Map(), complete: true } } });
  const found = await vm.prepare(root);
  assert.ok(found.entries.length, 'the search is handed on (lib/sandbox-guard.cjs)');
  assert.deepEqual(driver.calls.find((c) => c[0] === 'start')[1], [`rw:${root}`, `ro:${root}/.git`]);
  assert.equal(vm.status().state, 'running');
  assert.deepEqual(vm.status().folders, ['proj']);
  const line = vm.commandLine('npm test', { root, stdin: 'pipe' });
  assert.equal(line.args[1], guestMount(root));
  assert.ok(line.args.includes('pipe'));
  assert.equal(vm.status().busy, 1);
  line.release();
  line.release();
  assert.equal(vm.status().busy, 0, 'release is once only');
});

test('a second folder restarts the machine when nothing runs, and is refused while something does', async () => {
  const { vm, driver } = machine();
  await vm.prepare('/p/a');
  const running = vm.commandLine('sleep 100', { root: '/p/a' });
  await assert.rejects(vm.prepare('/p/b'), { code: 'VM_BUSY' });
  assert.equal(vm.status().busy, 1, 'the refused one holds nothing');
  running.release();
  await vm.prepare('/p/b');
  const starts = driver.calls.filter((c) => c[0] === 'start').map((c) => c[1]);
  assert.deepEqual(starts, [['rw:/p/a'], ['rw:/p/a', 'rw:/p/b']]);
  assert.ok(driver.calls.some((c) => c[0] === 'stop'));
  vm.commandLine('ls', { root: '/p/b' }).release();
  // Already mounted: no restart.
  await vm.prepare('/p/a');
  assert.equal(driver.calls.filter((c) => c[0] === 'start').length, 2);
});

test('WSL adds folders while it runs, without a restart', async () => {
  const { vm, driver } = machine({ liveMounts: true });
  await vm.prepare('C:\\p\\a');
  const held = vm.commandLine('ping', { root: 'C:\\p\\a' });
  await vm.prepare('C:\\p\\b');
  assert.deepEqual(driver.calls.filter((c) => c[0] === 'addMounts').map((c) => c[1]), [['rw:C:\\p\\b']]);
  assert.equal(driver.calls.filter((c) => c[0] === 'start').length, 1);
  held.release();
});

test('commands need a prepared folder; an unused preparation lets go by itself', async () => {
  const { vm, time } = machine();
  assert.throws(() => vm.commandLine('ls', { root: '/p/a' }), { code: 'VM_NOT_READY' });
  await vm.prepare('/p/a');
  assert.throws(() => vm.commandLine('ls', { root: '/p/other' }), { code: 'VM_NOT_READY' });
  assert.equal(vm.status().busy, 1, 'held between prepare and the command');
  time.fire(60 * 1000);
  assert.equal(vm.status().busy, 0);
});

test('the machine stops after 15 idle minutes, never while a command runs', async () => {
  const { vm, time, driver } = machine();
  await vm.prepare('/p/a');
  const line = vm.commandLine('server', { root: '/p/a' });
  assert.equal(time.pending(IDLE), 0, 'no idle timer while busy');
  line.release();
  assert.equal(time.pending(IDLE), 1);
  time.fire(IDLE);
  await new Promise((resolve) => setImmediate(resolve));
  await vm.stop();
  assert.equal(vm.status().state, 'stopped');
  assert.ok(driver.calls.some((c) => c[0] === 'stop'));
  assert.deepEqual(vm.status().folders, []);
});

test('a folder too large to search is refused (a missed Git folder would be writable)', async () => {
  const { vm } = machine({}, { scans: { '/big': { entries: [], stamps: new Map(), complete: false } } });
  await assert.rejects(vm.prepare('/big'), { code: 'VM_FOLDER_TOO_LARGE' });
  assert.equal(vm.status().busy, 0);
  const notSetUp = machine({ installed: false });
  await assert.rejects(notSetUp.vm.prepare('/p'), { code: 'VM_NOT_SET_UP' });
});

test('a failed start is shown, and the next command tries again', async () => {
  const { vm, driver } = machine({ failStart: 'macOS refused to start the virtual machine.' });
  await assert.rejects(vm.prepare('/p/a'), /macOS refused/);
  assert.equal(vm.status().state, 'failed');
  assert.equal(vm.status().busy, 0);
  driver.start = async () => {};
  await vm.prepare('/p/a');
  assert.equal(vm.status().state, 'running');
});

test('quit tells the machine to stop without waiting; remove deletes it', async () => {
  const { vm, driver } = machine();
  await vm.prepare('/p/a');
  vm.quit();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(driver.calls.find((c) => c[0] === 'stop'), ['stop', true]);
  await vm.remove();
  assert.equal(vm.status().state, 'not-set-up');
  assert.equal(vm.ready(), false);
});

test('exec runs one command in a folder and collects its output', async () => {
  const spawned = [];
  const spawnImpl = (file, args, options) => {
    spawned.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    setImmediate(() => { child.stdout.end('hello\n'); child.emit('close', 0); });
    return child;
  };
  const { vm } = machine({}, { spawnImpl });
  const result = await vm.exec({ cwd: '/p/a', command: 'echo hello', env: { NAME: "it's", 'BAD-KEY': 'x' } });
  assert.deepEqual(result, { stdout: 'hello\n', stderr: '', exitCode: 0 });
  const command = spawned[0].args.at(-2);
  assert.equal(command, "export NAME='it'\\''s'; echo hello");
  assert.equal(spawned[0].options.shell, false);
  assert.equal(vm.status().busy, 0);
});

// ---- the seam: lib/commands.cjs, lib/jobs.cjs, lib/workspace-tools.cjs ----------------------

test('commandLine hands a box with the machine to it, as a sandboxed command for the guard', async () => {
  const { vm } = machine();
  const scan = await vm.prepare('/p/a');
  const line = commandLine('make', { box: { project: '/p/a', network: true, appData: '/data', vm: vm.seat(), scan }, stdin: 'pipe', platform: 'darwin' });
  assert.equal(line.file, 'fake-vm');
  assert.equal(line.vm, true);
  assert.deepEqual(line.placeholders, [], 'lib/sandbox-guard.cjs begin/end run for it');
  assert.equal(line.scan, scan);
  assert.equal(line.stdinPipe, true);
  assert.equal(line.windowsVerbatimArguments, false);
  assert.equal(line.terminalGroup, undefined);
  line.release();
});

test('a background job runs through the machine and lets go of it when it ends', async () => {
  const { vm } = machine();
  const children = [];
  const spawnImpl = (file, args, options) => {
    const child = new EventEmitter();
    child.pid = undefined;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => { setImmediate(() => child.emit('close', null, 'SIGTERM')); };
    children.push({ file, args, options, child });
    return child;
  };
  const guard = { begin: () => ({ ended: false }), end: async () => '', outside: () => ({ done: async () => {} }) };
  const jobs = createJobManager({ spawnImpl, environment: () => ({ PATH: '/usr/bin', HOME: '/Users/me' }), platform: 'linux', sandboxGuard: guard });
  await vm.prepare('/p/a');
  const job = jobs.start({ root: '/p/a', command: 'npm run dev', box: { project: '/p/a', network: true, appData: '/data', vm: vm.seat() } });
  assert.equal(job.vm, true);
  assert.equal(job.sandboxed, true);
  assert.equal(children[0].file, 'fake-vm');
  assert.equal(children[0].options.env.FAKE_VM, '1', 'the driver\'s environment for its program');
  assert.deepEqual(children[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(vm.status().busy, 1);
  children[0].child.emit('close', 0, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(vm.status().busy, 0);
});

test('workspace tools: a machine policy says so to the model, and leaving it asks every time', async () => {
  const { vm } = machine();
  const workspace = { current: () => ({ name: 'a', path: '/p/a' }), run: async () => ({ stdout: '', stderr: '', exitCode: 0 }) };
  let requests = [];
  workspace.run = async (request) => { requests.push(request); return { stdout: 'ok', stderr: '', exitCode: 0 }; };
  const policy = () => ({ available: true, sandbox: true, network: true, appData: '/data', vm: vm.seat() });
  const tools = createWorkspaceTools({ getWorkspace: () => workspace, commandPolicy: policy });
  const run = tools.definitions().find((d) => d.function.name === 'workspace_run');
  assert.match(run.function.description, /Linux virtual machine/);
  assert.ok(run.function.parameters.properties.sandbox, 'sandbox: false stays possible');
  const target = tools.resolve('workspace_run');
  assert.equal(target.alwaysAsk({ command: 'ls' }), '');
  assert.equal(target.alwaysAsk({ command: 'ls', sandbox: false }), 'unsandboxed', 'leaving the machine asks every time');
  await tools.call('run_command', { command: 'ls' });
  assert.equal(requests[0].sandbox.vm.kind, 'vm');
  requests = [];
  await tools.call('run_command', { command: 'ls', sandbox: false });
  assert.equal(requests[0].sandbox, null);
});

// ---- the service: which replies use it --------------------------------------------------

function store(initial = {}) {
  let data = { ...initial };
  return { readAll: () => data, update: (fn) => { const draft = structuredClone(data); fn(draft); data = draft; } };
}

test('only Cowork replies use the machine, and only when it is on and set up', async () => {
  const sent = [];
  const guardCalls = [];
  const guard = { enabled: () => false, enable: () => guardCalls.push('enable'), prepare: async () => null };
  const base = { available: true, sandbox: true, network: false, appData: '/data' };
  const { vm } = machine({ installed: false });
  const service = createVmService({ userData: '/data', store: store(), guard, vm, send: (channel, value) => sent.push([channel, value]) });
  assert.equal(service.policy(base, 'working'), base, 'off: unchanged');
  await service.channels['vm:set-enabled'](null, true);
  assert.equal(service.policy(base, 'working'), base, 'on but not set up: unchanged');
  service.policy(base, 'working');
  assert.deepEqual(sent.filter(([channel]) => channel === 'vm:needed').length, 1, 'asks once');
  assert.throws(() => service.channels['vm:set-enabled'](null, 'yes'), { code: 'INVALID_VM_SETTING' });
  await vm.setup();
  const cowork = service.policy(base, 'working');
  assert.equal(cowork.vm.kind, 'vm');
  assert.equal(cowork.sandbox, true);
  assert.equal(service.policy(base, 'coding'), base, 'Code always uses the host sandbox');
  assert.equal(service.inUse(), true);
  assert.ok(guardCalls.includes('enable'), 'the guard watches VM commands where it starts off');
  const windows = { available: false, sandbox: false, network: false, appData: 'C:\\d' };
  assert.equal(service.policy(windows, 'working').available, true, 'on Windows the machine is the isolation: commands no longer ask for that reason');
  await service.channels['vm:set-enabled'](null, false);
  assert.equal(service.policy(base, 'working'), base);
  assert.equal(service.inUse(), false);
});
