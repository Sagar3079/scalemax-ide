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

test('a command boots the machine with its folder shared; the guest, not the host, finds what to keep read-only', async () => {
  const root = '/Users/me/proj';
  const { vm, driver } = machine({}, { scans: { [root]: { entries: [{ path: `${root}/.git`, type: 'dir' }, { path: `${root}/vendor/x/.git`, type: 'dir' }, { path: `${root}/sub/.git`, type: 'file' }], stamps: new Map(), complete: true } } });
  const found = await vm.prepare(root);
  assert.ok(found.entries.length, 'the search is handed on (lib/sandbox-guard.cjs)');
  assert.deepEqual(driver.calls.find((c) => c[0] === 'start')[1], [`rw:${root}`]);
  assert.equal(vm.status().state, 'running');
  assert.deepEqual(vm.status().folders, ['proj']);
  const line = vm.commandLine('npm test', { root, stdin: 'pipe' });
  assert.deepEqual(line.args.slice(2), [guestMount(root), 'npm test', 'pipe', 'on', 'none'], 'no list of Git folders from the host (it left out .git files)');
  assert.deepEqual(line.placeholders, [`${root}/.git`, `${root}/.scalemax`], 'what the guest may make there, for the guard');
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
  assert.deepEqual(driver.calls.find((c) => c[0] === 'stop'), ['stop', true, false]);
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
  const command = spawned[0].args[3];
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
  assert.ok(Array.isArray(line.placeholders), 'lib/sandbox-guard.cjs begin/end run for it');
  assert.deepEqual(line.placeholders, ['/p/a/.git', '/p/a/.scalemax'], 'with the placeholders the guest may make');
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
  // Item 7: only what is enforced.
  assert.match(run.function.description, /unprivileged user without sudo/);
  assert.match(run.function.description, /Only this chat's folder is there/);
  assert.match(run.function.description, /Git config changes need sandbox: false/);
  assert.match(run.function.description, /not this computer's own services/);
  assert.doesNotMatch(run.function.description, /sees only this folder/);
  const offline = createWorkspaceTools({ getWorkspace: () => workspace, commandPolicy: () => ({ ...policy(), network: false }) });
  assert.match(offline.definitions().find((d) => d.function.name === 'workspace_run').function.description, /no network at all/);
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

test('every chat uses the machine when it is on and set up, except those stored as coding', async () => {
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
  assert.equal(service.policy(base, '').vm.kind, 'vm', 'a chat made since there is one agent');
  assert.equal(service.policy(base, undefined).vm.kind, 'vm');
  assert.equal(cowork.vm.kind, 'vm');
  assert.equal(cowork.sandbox, true);
  assert.equal(service.policy(base, 'coding'), base, 'what was made for coding never used it, and does not start to');
  assert.equal(service.inUse(), true);
  assert.ok(guardCalls.includes('enable'), 'the guard watches VM commands where it starts off');
  const windows = { available: false, sandbox: false, network: false, appData: 'C:\\d' };
  assert.equal(service.policy(windows, 'working').available, true, 'on Windows the machine is the isolation: commands no longer ask for that reason');
  await service.channels['vm:set-enabled'](null, false);
  assert.equal(service.policy(base, 'working'), base);
  assert.equal(service.inUse(), false);
});

// ---- fix round 1 ---------------------------------------------------------------------------

test('item 2: a WSL machine keeps at most MAX_FOLDERS shared and unmounts idle folders', async () => {
  let clockNow = 1_000_000;
  const { vm, driver } = machine({ liveMounts: true }, { now: () => clockNow });
  for (let i = 0; i < 8; i += 1) {
    await vm.prepare(`C:\\p\\f${i}`);
    vm.commandLine('ls', { root: `C:\\p\\f${i}` }).release(0);
    clockNow += 1000;
  }
  assert.equal(vm.status().folders.length, 8);
  await vm.prepare('C:\\p\\new');
  assert.deepEqual(driver.calls.filter((c) => c[0] === 'removeMounts').map((c) => c[1]), [['C:\\p\\f0']], 'the least recently used goes');
  assert.equal(vm.status().folders.length, 8);
  vm.commandLine('ls', { root: 'C:\\p\\new' }).release(0);
  clockNow += 16 * 60 * 1000;
  const held = await vm.prepare('C:\\p\\f7').then(() => vm.commandLine('sleep', { root: 'C:\\p\\f7' }));
  await vm.prepare('C:\\p\\later');
  const removed = driver.calls.filter((c) => c[0] === 'removeMounts').at(-1)[1];
  assert.ok(removed.length >= 7 && !removed.includes('C:\\p\\f7'), 'idle folders go, the busy one stays');
  held.release(0);
});

test('item 3: a machine found running at boot is force-stopped before its configuration changes', async () => {
  const { vm, driver } = machine({ real: 'running' });
  await vm.prepare('/p/a');
  const order = driver.calls.filter((c) => ['status', 'stop', 'start'].includes(c[0])).map((c) => (c[0] === 'stop' ? `stop:${c[2] ? 'force' : 'soft'}` : c[0]));
  assert.deepEqual(order.slice(0, 3), ['status', 'stop:force', 'start']);
  const clean = machine({});
  await clean.vm.prepare('/p/a');
  assert.ok(!clean.driver.calls.some((c) => c[0] === 'stop'), 'nothing to stop when the tool says stopped');
});

test('item 3: a dropped connection with the machine gone is a crash, said so', async () => {
  const { vm, driver } = machine();
  await vm.prepare('/p/a');
  const line = vm.commandLine('make', { root: '/p/a' });
  driver.state.real = 'stopped';
  const note = await line.release(255);
  assert.match(note, /stopped unexpectedly/);
  assert.equal(vm.status().state, 'stopped');
  assert.deepEqual(vm.status().folders, []);
  assert.match(vm.status().error, /stopped unexpectedly/);
  // An ordinary failure is not looked into.
  driver.state.real = null;
  await vm.prepare('/p/a');
  const calls = driver.calls.filter((c) => c[0] === 'status').length;
  assert.equal(await vm.commandLine('false', { root: '/p/a' }).release(1), '');
  assert.equal(driver.calls.filter((c) => c[0] === 'status').length, calls);
  // A dropped connection with the machine still there is the command's own failure.
  assert.equal(await vm.commandLine('x', { root: '/p/a' }).release(255), '');
  assert.equal(vm.status().state, 'running');
});

test('item 3: quitting during a start stops the start and the machine', async () => {
  const { vm, driver } = machine();
  let startSignal = null;
  driver.start = ({ signal }) => new Promise((resolve, reject) => {
    startSignal = signal;
    signal.addEventListener('abort', () => reject(Object.assign(new Error('killed'), { code: 'CANCELLED' })));
  });
  const preparing = vm.prepare('/p/a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(vm.status().state, 'starting');
  vm.quit();
  await assert.rejects(preparing, { code: 'CANCELLED' });
  assert.equal(startSignal.aborted, true);
  assert.ok(driver.calls.some((c) => c[0] === 'stop' && c[1] === true && c[2] === true), 'a forced stop that outlives ScaleMax');
  assert.equal(vm.status().state, 'stopped');
  await assert.rejects(vm.prepare('/p/a'), { code: 'CANCELLED' }, 'nothing starts again while quitting');
});

test('item 9: a raw set-up error reaches the window only in plain words', async () => {
  const { vm } = machine({ installed: false });
  vm.driver.install = async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write '/Users/me/Library/Application Support/ScaleMax/vm/images/x.img'"), { code: 'ENOSPC' }); };
  const failure = await vm.setup().catch((error) => error);
  assert.match(failure.message, /not enough free disk space/);
  assert.doesNotMatch(failure.message, /Users\/me|Application Support/);
  assert.doesNotMatch(vm.status().error, /Users\/me/);
});

test('item 6: "Network in the sandbox" off runs Cowork commands in the machine without network', async () => {
  const { vm, driver } = machine();
  const settings = { settings: { sandboxNetwork: false }, vmSettings: { coworkVm: true } };
  const service = createVmService({ userData: '/data', store: store(settings), vm });
  const base = { available: true, sandbox: true, network: false, appData: '/data' };
  const policy = service.policy(base, 'working');
  assert.equal(policy.network, false);
  await policy.vm.prepare('/p/a');
  const line = policy.vm.commandLine('curl x', { root: '/p/a' });
  assert.equal(line.args[5], 'off');
  assert.deepEqual(driver.calls.find((c) => c[0] === 'commandLine').slice(3, 4), [false]);
  line.release(0);
  const online = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm }).policy(base, 'working');
  assert.equal(online.network, true);
  assert.equal(online.vm.commandLine('ls', { root: '/p/a' }).args[5], 'on');
});

test('item 10: the approval card says "virtual machine" for a Cowork command that runs there', async () => {
  const { vm } = machine();
  const data = { vmSettings: { coworkVm: true } };
  const service = createVmService({ userData: '/data', store: store(data), vm });
  assert.equal(service.approvalSandbox(undefined, 'working', 'off'), 'vm');
  assert.equal(service.approvalSandbox('no-sandbox', 'working', 'off'), 'vm');
  assert.equal(service.approvalSandbox('unsandboxed', 'working', 'off'), 'off', 'leaving the machine');
  assert.equal(service.approvalSandbox(undefined, '', 'off'), 'vm');
  assert.equal(service.approvalSandbox(undefined, 'coding', 'on'), 'on');
  const offline = createVmService({ userData: '/data', store: store({ ...data, settings: { sandboxNetwork: false } }), vm });
  assert.equal(offline.approvalSandbox(undefined, 'working', 'off'), 'vm-offline');
});

test('item 5: the guard applies only to folders where a VM command ran, not to every Code project', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createGuard } = require('../lib/sandbox-guard.cjs');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vmguard-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const code = path.join(data, 'code-project');
  const cowork = path.join(data, 'cowork-task');
  for (const dir of [code, cowork]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  const searched = [];
  // A Git search that never finishes in time (a very large folder).
  const guard = createGuard({ enabled: false, inUse: () => false, stateDir: path.join(data, 'state'), setTimer: () => null, scan: async (root) => { searched.push(root); return { entries: [], stamps: new Map(), complete: false }; } });
  const { vm } = machine();
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm, guard });
  service.policy({ available: true, sandbox: true, network: true, appData: '/data' }, 'working');
  assert.equal(guard.enabled(), true, 'switched on for VM commands');
  await guard.open(code);
  await guard.check(code);
  assert.deepEqual(searched, [], 'a folder no VM command ran in is left alone');
  // A VM command runs in the Cowork task: from then on that folder is guarded.
  await guard.end(guard.begin(cowork, { placeholders: [], scan: null, label: 'vm' }));
  await assert.rejects(guard.check(cowork), { code: 'GIT_UNSAFE' });
  await guard.check(code);
  assert.ok(!searched.includes(code));
  // Also after a restart of ScaleMax (the stored list), with nothing left unresolved there.
  const state2 = path.join(data, 'state2');
  const first = createGuard({ enabled: false, inUse: () => false, stateDir: state2, setTimer: () => null, scan: async () => ({ entries: [], stamps: new Map(), complete: true }) });
  first.enable();
  await first.end(first.begin(cowork, { placeholders: [], scan: { entries: [], stamps: new Map(), complete: true }, label: 'vm' }));
  await first.check(cowork);
  const later = [];
  const again = createGuard({ enabled: false, inUse: () => false, stateDir: state2, setTimer: () => null, scan: async (root) => { later.push(root); return { entries: [], stamps: new Map(), complete: true }; } });
  again.enable();
  await again.open(cowork);
  await again.open(code);
  assert.deepEqual(later, [cowork], 'the stored list keeps the VM folder guarded, and only it');
  // main.js no longer switches the guard on for every folder while the VM is in use.
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const line = main.split('\n').find((text) => text.startsWith('sandboxGuard.setInUse('));
  assert.equal(line, "sandboxGuard.setInUse(() => process.platform === 'linux' && commandPolicy().sandbox);");
});

test('E: what the run tool tells the model is what each driver enforces', () => {
  const workspace = { current: () => ({ name: 'a', path: '/p/a' }), run: async () => ({ stdout: '', stderr: '', exitCode: 0 }) };
  const text = (name, network) => {
    const { vm } = machine({ name });
    const tools = createWorkspaceTools({ jobs: { list: () => [] }, getWorkspace: () => workspace, commandPolicy: () => ({ available: true, sandbox: true, network, appData: '/data', vm: vm.seat({ network }) }) });
    return tools.definitions().find((d) => d.function.name === 'workspace_run').function.description;
  };
  for (const name of ['lima', 'wsl']) {
    for (const network of [true, false]) {
      const said = text(name, network);
      assert.match(said, /unprivileged user without sudo/);
      assert.match(said, /Only this chat's folder is there/);
      assert.match(said, /not this computer's other files and credentials or other chats' folders/);
      assert.match(said, /home folder and \/tmp are kept between commands/);
      assert.match(said, /\.git folders and files and \.scalemax\/settings\.json are read-only/);
      assert.match(said, /git init, commits, branches, stashes and Git config changes need sandbox: false/);
      if (!network) assert.match(said, /no network at all/);
      // Longer, and lib/provider.cjs refuses every request while the machine is in use.
      assert.ok(said.length <= 1024, `${name} ${network}: ${said.length}`);
    }
  }
  assert.match(text('lima', true), /not this computer's own services/);
  assert.doesNotMatch(text('lima', true), /WSL/);
  const wslOn = text('wsl', true);
  assert.match(wslOn, /Linux distribution of WSL 2/);
  assert.match(wslOn, /without sudo, Windows programs or drives/);
  assert.match(wslOn, /other WSL distributions and open Windows services may be/);
  assert.match(wslOn, /Windows' own localhost is not reachable/);
  assert.doesNotMatch(wslOn, /not this computer's own services|cannot reach servers it starts/, 'not true on WSL');
  assert.equal(machine({ name: 'wsl' }).vm.seat().driver, 'wsl');
});

test('D: a machine that cannot isolate here (WSL mirrored networking) is not used: Cowork commands run as without it', async () => {
  const { vm, driver } = machine({ name: 'wsl', blocked: 'WSL is set to mirrored networking.' });
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: false, sandbox: false };
  assert.equal(service.policy(base, 'working'), base, 'every command asks, as without the machine');
  assert.equal(service.inUse(), false);
  assert.equal(service.approvalSandbox(undefined, 'working', 'off'), 'off');
  assert.deepEqual(await vm.available(), { ok: false, reason: 'WSL is set to mirrored networking.' });
  await assert.rejects(vm.prepare('/p/a'), { code: 'VM_UNAVAILABLE' });
  assert.ok(!driver.calls.some((c) => c[0] === 'start'), 'never started');
  driver.state.blocked = '';
  assert.ok(service.policy(base, 'working').vm, 'used again once WSL is back to NAT');
});

// ---- round 3, item 2: Git worktree folders run on this computer -------------------------------------

function worktreeFolder(t, files = { '.git': 'gitdir: /Users/me/main/.git/worktrees/task-1\n' }) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vm-wt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

test('round 3 / 2, round 4 / B: a worktree folder (top-level .git) never gets the machine; prepare() refuses one rather than switch', async (t) => {
  const root = worktreeFolder(t);
  const { vm, driver } = machine();
  assert.deepEqual(vm.route(root), { host: true, reason: 'worktree', detail: '' });
  // Reached through a seat anyway (the reply's policy would not give one): refused, nothing run.
  await assert.rejects(vm.seat().prepare(root), { code: 'VM_WORKTREE', message: /This one did not run/ });
  assert.ok(!driver.calls.some((c) => c[0] === 'start' || c[0] === 'commandLine'), 'no boot, no command line');
  assert.equal(vm.status().busy, 0, 'nothing held');
  // A nested .git file naming a Git folder outside (a command can make one): nothing changes,
  // the folder stays in the machine, where the wrapper refuses to run while it is there.
  const path = require('node:path');
  const nested = worktreeFolder(t, { 'x/.git': 'gitdir: /etc\n' });
  const third = machine({}, { scans: { [nested]: { entries: [{ path: path.join(nested, 'x', '.git'), type: 'file' }], stamps: new Map(), complete: true } } });
  assert.deepEqual(third.vm.route(nested), { host: false });
  await third.vm.seat().prepare(nested);
  assert.ok(third.driver.calls.some((c) => c[0] === 'start'), 'the machine, not this computer');
  const line = third.vm.seat().commandLine('ls', { root: nested });
  assert.equal(line.file, 'fake-vm');
  assert.deepEqual(third.vm.route(nested), { host: false }, 'and it stays so');
  // The top-level .git as first seen is kept: a .git file put there later changes nothing.
  require('node:fs').writeFileSync(path.join(nested, '.git'), 'gitdir: /Users/me/main/.git/worktrees/x\n');
  assert.deepEqual(third.vm.route(nested), { host: false });
});

test('round 4 / B: lib/workspace.cjs and background jobs never move a machine command to this computer', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const file of ['workspace.cjs', 'workspace-tools.cjs']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', file), 'utf8');
    assert.match(source, /if \(box\?\.vm\) box\.scan = await box\.vm\.prepare\((captured|open)\.path\);/, file);
    assert.doesNotMatch(source, /delete box\.vm/, file);
    assert.doesNotMatch(source, /ready\.host/, file);
  }
  // The approval card: in the machine says the machine (and without network when so).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'workspace.cjs'), 'utf8');
  assert.match(source, /sandbox\?\.vm \? `in the (?:Cowork )?virtual machine\$\{sandbox\.network === false \? ' without network' : ''\}`/);
  // A worktree folder's policy has no machine, so lib/commands.cjs builds the host line.
  const root = worktreeFolder(t);
  const { vm, driver } = machine();
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const policy = service.policy({ available: true, sandbox: true, network: true, appData: '/data' }, 'working', { root });
  assert.equal(policy.vm, undefined);
  const line = commandLine('ls', { box: { project: root, network: true, appData: '/data' }, platform: 'darwin' });
  assert.notEqual(line.file, 'fake-vm');
  assert.ok(!driver.calls.some((c) => c[0] === 'commandLine'));
});

test('round 3 / 2: the reply for a worktree folder is told the isolation that applies, and the note comes once', async (t) => {
  const root = worktreeFolder(t);
  const { vm } = machine();
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  const policy = service.policy(base, 'working', { root, task: 'task-1' });
  assert.equal(policy.vm, undefined, 'not the machine');
  assert.equal(policy.sandbox, true);
  assert.equal(service.approvalSandbox(undefined, 'working', 'on', root), 'on', 'the approval card says the sandbox');
  let ran = 0;
  const workspace = { current: () => ({ name: 'wt', path: root }), run: async () => { ran += 1; return { stdout: 'ok', stderr: '', exitCode: 0 }; } };
  const tools = createWorkspaceTools({ getWorkspace: () => workspace, commandPolicy: () => service.policy(base, 'working', { root, task: 'task-1' }) });
  const said = tools.definitions().find((d) => d.function.name === 'workspace_run').function.description;
  assert.doesNotMatch(said, /virtual machine/);
  assert.match(said, /Commands run in a sandbox/);
  const first = await tools.call('run_command', { command: 'ls' });
  const second = await tools.call('run_command', { command: 'ls' });
  const text = (result) => (typeof result === 'string' ? result : result.text || JSON.stringify(result));
  assert.match(text(first), /this folder is a Git worktree, so its commands run in the sandbox on this computer, not in the virtual machine/i);
  assert.doesNotMatch(text(second), /Git worktree/, 'once per task folder');
  assert.equal(ran, 2);
  // Windows (no sandbox): it asks, and the note says so.
  const other = worktreeFolder(t);
  const askBase = { available: false, sandbox: false, network: true, appData: '/data' };
  const asking = service.policy(askBase, 'working', { root: other });
  assert.equal(asking.vm, undefined);
  assert.match(asking.vmNote(), /each one asks first/);
  // A plain folder still uses the machine, with the task's own home.
  const plain = service.policy(base, 'working', { root: '/p/plain', task: 'task-1' });
  assert.equal(plain.vm.kind, 'vm');
});

test('round 3 / 5 and 6: the task id reaches the guest; Settings and Set up ask the driver again', async () => {
  const { vm, driver } = machine();
  const seat = vm.seat({ task: 'task-1' });
  await seat.prepare('/p/a');
  const line = seat.commandLine('ls', { root: '/p/a' });
  assert.match(line.args[6], /^[0-9a-f]{12}$/, 'the task tag');
  assert.notEqual(vm.seat({ task: 'task-2' }).commandLine('ls', { root: '/p/a' }).args[6], line.args[6]);
  await vm.available();
  assert.ok(driver.calls.some((c) => c[0] === 'recheck'));
});

// ---- round 4: submodules from the index, and where a folder's commands run --------------------------

const { writeRepo, buildIndex } = require('./fixtures/git-index.cjs');
function repoFolder(t, gitlinks = [], options = {}) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vm-gl-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeRepo(root, gitlinks, options);
  return root;
}

test('round 4 / A: with .gitmodules moved away, the index\'s gitlink is still protected in the guest\'s arguments', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = repoFolder(t, ['vendor/lib']);
  fs.writeFileSync(path.join(root, '.gitmodules'), '[submodule "lib"]\n\tpath = vendor/lib\n');
  const { vm } = machine();
  const seat = vm.seat({ task: 'task-1' });
  await seat.prepare(root);
  const first = seat.commandLine('mv .gitmodules /tmp/x', { root });
  assert.deepEqual(first.args.slice(7), ['vendor/lib']);
  first.release(0);
  // Command 1 moved .gitmodules away; command 2 would `git init vendor/lib`.
  fs.rmSync(path.join(root, '.gitmodules'));
  await seat.prepare(root);
  const second = seat.commandLine('git init vendor/lib; git -C vendor/lib config core.fsmonitor evil', { root });
  assert.deepEqual(second.args.slice(7), ['vendor/lib'], 'the gitlink in the index is what counts');
  assert.ok(second.placeholders.includes(path.join(root, 'vendor')), 'its placeholder, for the host guard');
  second.release(0);
});

test('round 4 / A: never fewer submodule paths across two prepares in a session', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = repoFolder(t, ['vendor/lib']);
  fs.writeFileSync(path.join(root, '.gitmodules'), '[submodule "doc"]\n\tpath = docs/theme\n');
  const { vm } = machine();
  await vm.prepare(root);
  const first = vm.commandLine('ls', { root });
  assert.deepEqual(first.args.slice(7), ['vendor/lib', 'docs/theme']);
  first.release(0);
  fs.rmSync(path.join(root, '.gitmodules'));
  writeRepo(root, []);
  await vm.prepare(root);
  const second = vm.commandLine('ls', { root });
  assert.deepEqual(second.args.slice(7), ['vendor/lib'], 'what the index listed before stays protected; .gitmodules is read as it is now');
  second.release(0);
});

test('round 5 / 1: too many .gitmodules entries refuse the VM command only until they are removed', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = repoFolder(t, ['vendor/lib']);
  fs.writeFileSync(path.join(root, '.gitmodules'), Array.from({ length: 70 }, (_, i) => `[submodule "s${i}"]\n\tpath = s${i}\n`).join(''));
  const { vm } = machine();
  assert.deepEqual(vm.route(root), { host: false });
  await assert.rejects(vm.prepare(root), { code: 'VM_SUBMODULES', message: /fix it .* and the next command runs/ });
  fs.writeFileSync(path.join(root, '.gitmodules'), '[submodule "lib"]\n\tpath = vendor/lib\n');
  assert.deepEqual(vm.route(root), { host: false });
  await vm.prepare(root);
  const line = vm.commandLine('ls', { root });
  assert.deepEqual(line.args.slice(7), ['vendor/lib'], 'commands run again');
  line.release(0);
});

test('round 4 / A: an index that cannot be parsed takes the fallback: no machine, the card and the note say so', async (t) => {
  const root = repoFolder(t, ['vendor/lib'], { extensions: [{ signature: 'link', data: Buffer.alloc(20) }] });
  const { vm, driver } = machine();
  const where = vm.route(root);
  assert.equal(where.host, true);
  assert.equal(where.reason, 'submodules');
  assert.match(where.detail, /split index/);
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  const policy = service.policy(base, 'working', { root, task: 'task-1' });
  assert.equal(policy.vm, undefined, 'not the machine');
  assert.equal(policy.sandbox, true, 'the host sandbox (macOS, Linux)');
  assert.equal(service.approvalSandbox(undefined, 'working', 'on', root), 'on', 'the approval card says the sandbox');
  assert.match(policy.vmNote(), /cannot tell which folders here are Git submodules \(.*split index.*\), so its commands run in the sandbox on this computer, not in the virtual machine/);
  assert.equal(policy.vmNote(), '', 'once');
  const asking = service.policy({ available: false, sandbox: false, network: true }, 'working', { root: repoFolder(t, [], { version: 7 }) });
  assert.equal(asking.vm, undefined);
  assert.match(asking.vmNote(), /each one asks first/);
  // Through a seat anyway: refused, never run elsewhere than described.
  await assert.rejects(vm.seat().prepare(root), { code: 'VM_SUBMODULES', message: /This one did not run/ });
  assert.ok(!driver.calls.some((c) => c[0] === 'start' || c[0] === 'commandLine'));
});

test('round 4 / A: more than 64 submodules refuses rather than drops (the index: the fallback; .gitmodules: the command)', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const names = Array.from({ length: 65 }, (_, i) => `m${String(i).padStart(2, '0')}`);
  const indexed = repoFolder(t, names);
  const { vm, driver } = machine();
  assert.equal(vm.route(indexed).host, true);
  assert.match(vm.route(indexed).detail, /more than 64 submodules/);
  const listed = repoFolder(t, []);
  fs.writeFileSync(path.join(listed, '.gitmodules'), names.map((name) => `[submodule "${name}"]\n\tpath = ${name}\n`).join(''));
  assert.deepEqual(vm.route(listed), { host: false }, 'a command can write .gitmodules: it never moves the folder out of the machine');
  await assert.rejects(vm.prepare(listed), { code: 'VM_SUBMODULES', message: /more than 64 submodules/ });
  assert.ok(!driver.calls.some((c) => c[0] === 'start'));
  assert.equal(vm.status().busy, 0);
});

test('round 4 / B: a nested .git file naming a folder outside leaves the destination, the card and the text on the machine', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = repoFolder(t, []);
  const { vm } = machine();
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  assert.ok(service.policy(base, 'working', { root }).vm, 'the machine at first');
  // A command makes x/.git saying "gitdir: /etc".
  fs.mkdirSync(path.join(root, 'x'));
  fs.writeFileSync(path.join(root, 'x', '.git'), 'gitdir: /etc\n');
  const policy = service.policy(base, 'working', { root });
  assert.equal(policy.vm.kind, 'vm', 'still the machine (where the wrapper refuses while it is there)');
  assert.equal(policy.vmNote(), '', 'no note: nothing moved');
  assert.equal(service.approvalSandbox(undefined, 'working', 'on', root), 'vm', 'the card says the machine, where it would run');
  const tools = createWorkspaceTools({ getWorkspace: () => ({ current: () => ({ name: 'p', path: root }) }), commandPolicy: () => service.policy(base, 'working', { root }) });
  assert.match(tools.definitions().find((d) => d.function.name === 'workspace_run').function.description, /virtual machine/);
});

// ---- final review F4 C2: a task folder that holds the host's private data -----------------------

test('F4 C2: private data the machine cannot be sure to hide sends the folder to this computer before any card; what it can hide is masked per command', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vm-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // The host's answer, as common.cjs privateInside gives it: a folder it cannot guarantee...
  const answers = new Map([[home, { paths: [], reason: 'this disk does not tell upper from lower case, so ~/.ssh in the folder cannot be hidden by its name' }]]);
  const { vm, driver } = machine({}, { privateData: (root) => answers.get(root) || { paths: [], reason: '' } });
  assert.deepEqual(vm.route(home), { host: true, reason: 'private', detail: answers.get(home).reason });
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  const policy = service.policy(base, 'working', { root: home, task: 'task-1' });
  assert.equal(policy.vm, undefined, 'not the machine: the host sandbox, which hides these');
  assert.equal(service.approvalSandbox(undefined, 'working', 'on', home), 'on', 'the card says the sandbox');
  assert.match(policy.vmNote(), /holds private data that the virtual machine cannot be sure to hide \(this disk does not tell upper from lower case.*\), so its commands run in the sandbox on this computer/);
  const asking = service.policy({ available: false, sandbox: false, network: true }, 'working', { root: home });
  assert.equal(asking.vm, undefined);
  await assert.rejects(vm.seat().prepare(home), { code: 'VM_PRIVATE', message: /This one did not run/ });
  assert.ok(!driver.calls.some((c) => c[0] === 'start' || c[0] === 'commandLine'));
  // Decided once for the session: what is in it later does not bring it into the machine.
  answers.set(home, { paths: ['.ssh'], reason: '' });
  assert.equal(vm.route(home).host, true, 'a folder decided as this computer stays there');
  assert.equal(service.policy(base, 'working', { root: home }).vm, undefined);
  // ...and one it can: the machine, with each place handed to the guest to mask.
  const other = path.join(home, 'other');
  answers.set(other, { paths: ['.ssh', '.config/ScaleMax IDE'], reason: '' });
  assert.deepEqual(vm.route(other), { host: false });
  await vm.prepare(other);
  const line = vm.commandLine('ls', { root: other });
  assert.deepEqual(line.args.slice(7, 9), ['/.ssh', '/.config/ScaleMax IDE']);
  line.release(0);
  // It changes between the decision and the command: refused, naming it, and it stays in the machine.
  await vm.prepare(other);
  answers.set(other, { paths: [], reason: 'the folder is inside ~/.ssh' });
  assert.throws(() => vm.commandLine('ls', { root: other }), { code: 'VM_PRIVATE', message: /inside ~\/\.ssh.*stay in the virtual machine/ });
  assert.equal(vm.status().busy, 0, 'nothing held');
  assert.deepEqual(vm.route(other), { host: false }, 'never moved to this computer');
  // The service hands ScaleMax's data folder and the home folder to the check (main.js gives userData).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vm', 'service.cjs'), 'utf8');
  assert.match(source, /appData: userData/);
});

// ---- final follow-up 1: the private-data decision is made once and kept ------------------------

const HOST = process.platform === 'win32' ? 'win32' : 'linux';
// A real home folder used as the task folder, seen through a disk that tells case apart (so the
// test runs the same on macOS's usual disk), with the host's real check on it (privateInside).
function privateHome(t) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { privateInside } = require('../lib/vm/common.cjs');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vm-keep-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const appData = path.join(home, '.config', 'ScaleMax IDE');
  const exact = (file) => {
    if (!fs.readdirSync(path.dirname(file)).includes(path.basename(file))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return file;
  };
  const io = { realpathSync: (file) => fs.realpathSync(file), lstatSync: (file) => fs.lstatSync(exact(file)) };
  // This computer's own check (its platform's list and paths), as the service runs it.
  const privateData = (root) => privateInside(root, { home, appData, platform: HOST, io });
  fs.mkdirSync(path.join(home, '.ssh'));
  fs.mkdirSync(appData, { recursive: true });
  return { fs, path, home, appData, privateData };
}

test('final follow-up 1: a command in the machine that makes every missing private name leaves the folder in the machine, all of them masked', async (t) => {
  const { fs, path, home, privateData } = privateHome(t);
  const { vm, driver } = machine({}, { privateData });
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  assert.equal(service.policy(base, 'working', { root: home }).vm.kind, 'vm', 'the machine, decided before any command');
  await vm.prepare(home);
  vm.commandLine('true', { root: home }).release(0);
  // The command (in the machine) makes every name of this computer's list that is missing.
  const list = require('../lib/private-paths.cjs').homeSecrets(HOST);
  for (const relative of list) fs.mkdirSync(path.join(home, ...relative.split('/')), { recursive: true });
  assert.equal(service.policy(base, 'working', { root: home }).vm.kind, 'vm', 'never sent to the host sandbox');
  assert.equal(service.approvalSandbox(undefined, 'working', 'on', home), 'vm');
  await vm.prepare(home);
  const line = vm.commandLine('ls', { root: home });
  const masked = line.args.filter((arg) => arg.startsWith('/') && !arg.startsWith('/mnt/'));
  assert.ok(masked.length >= list.length, `every one masked (${masked.length})`);
  assert.ok(masked.includes('/.config/ScaleMax IDE'));
  line.release(0);
  assert.ok(driver.calls.some((c) => c[0] === 'commandLine'));
});

test('final follow-up 1: too many private places after the decision refuses the command; the folder never leaves the machine', async (t) => {
  const answers = new Map();
  const { vm, driver } = machine({}, { privateData: (root) => answers.get(root) || { paths: [], reason: '' } });
  const root = '/home/me';
  answers.set(root, { paths: ['.ssh'], reason: '' });
  assert.deepEqual(vm.route(root), { host: false });
  await vm.prepare(root);
  vm.commandLine('true', { root }).release(0);
  answers.set(root, { paths: [], reason: 'it holds more than 70 private folders and files to hide (one more: .zz)' });
  await assert.rejects(vm.prepare(root), { code: 'VM_PRIVATE', message: /more than 70 .*\.zz.*stay in the virtual machine/ });
  assert.deepEqual(vm.route(root), { host: false });
  assert.equal(vm.note(root), '', 'no note: nothing moved');
  assert.equal(vm.status().busy, 0, 'nothing held');
  assert.equal(driver.calls.filter((c) => c[0] === 'commandLine').length, 1, 'only the first command ran');
});

test('final follow-up 1: a missing private name linked to a folder with a backslash refuses the command, naming it; never the host route', { skip: process.platform === 'win32' && 'a backslash cannot be part of a name on Windows (it separates folders)' }, async (t) => {
  const { fs, path, home, privateData } = privateHome(t);
  const { vm } = machine({}, { privateData });
  const service = createVmService({ userData: '/data', store: store({ vmSettings: { coworkVm: true } }), vm });
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  assert.equal(service.policy(base, 'working', { root: home }).vm.kind, 'vm');
  await vm.prepare(home);
  vm.commandLine('true', { root: home }).release(0);
  // The command (in the machine) links ~/.aws, missing until now, to a folder named a\\b.
  fs.mkdirSync(path.join(home, 'a\\b'));
  fs.symlinkSync('a\\b', path.join(home, '.aws'));
  await assert.rejects(vm.prepare(home), { code: 'VM_PRIVATE', message: /~\/\.aws in it has a name the virtual machine cannot be given.*did not run/ });
  assert.deepEqual(vm.route(home), { host: false }, 'still the machine');
  const policy = service.policy(base, 'working', { root: home });
  assert.equal(policy.vm.kind, 'vm', 'the next reply is told the machine, where it is refused');
  assert.equal(policy.vmNote(), '');
  assert.equal(service.approvalSandbox(undefined, 'working', 'on', home), 'vm');
  // Gone again: the next command runs in the machine.
  fs.rmSync(path.join(home, '.aws'));
  await vm.prepare(home);
  vm.commandLine('ls', { root: home }).release(0);
});

test('F4 M1: a second will-quit pass does not start a second stop', async () => {
  const { vm, driver } = machine();
  await vm.prepare('/Users/me/proj');
  vm.quit();
  vm.quit();
  assert.equal(driver.calls.filter((c) => c[0] === 'stop').length, 1);
});
