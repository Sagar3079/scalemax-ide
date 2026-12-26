'use strict';
// The guard after the Linux sandbox (lib/sandbox-guard.cjs): it never moves anything by itself.
// What a sandboxed command may have made is untrusted until the user trusts it or sets it aside,
// and meanwhile ScaleMax runs no Git and no hooks in that folder. Pure: real temporary folders, no
// bwrap, on every system (the guard is switched on for these tests).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGuard, guard: shared, PENDING_MAX_MS } = require('../lib/sandbox-guard.cjs');
const sandbox = require('../lib/sandbox.cjs');
const { createHookSet } = require('../lib/hooks.cjs');
const { createWorkspace } = require('../lib/workspace.cjs');

function folder(t, prefix = 'sm-guard-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (file, text = 'x\n') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const scanNow = (root) => sandbox.scanGitAsync(root);
// A folder with one repository, and a guard that already knows it (as when it was opened).
async function opened(t, options = {}) {
  const root = folder(t);
  write(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(root, 'src', 'app.js'));
  const changes = [];
  let searches = 0;
  const guard = createGuard({
    enabled: true,
    inUse: () => true,
    onChange: (list) => changes.push(list),
    scan: async (folderPath) => { searches += 1; return (options.scan || scanNow)(folderPath); },
    setTimer: () => null,
    ...options.guard,
  });
  await guard.open(root);
  return { root, guard, changes, searches: () => searches };
}
// The guard is switched on only on Linux, after its sandbox (lib/sandbox-guard.cjs `enabled`):
// what it says names folders with '/', and its store's 0600 is a POSIX mode.
const linuxGuard = { skip: process.platform === 'win32' && 'the guard runs only after the Linux sandbox; its paths and file modes are POSIX' };
const startSandboxed = (guard, root, extra = {}) => guard.begin(root, { placeholders: [], scan: null, label: 'echo hi', ...extra });

test('a Git folder a sandboxed command made is untrusted, never moved by itself, and refused to Git until the user chooses', linuxGuard, async (t) => {
  const { root, guard, changes } = await opened(t);
  const ticket = startSandboxed(guard, root);
  write(path.join(root, 'vendor', 'lib', '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  const note = await guard.end(ticket);
  assert.match(note, /vendor\/lib\/\.git/);
  assert.match(note, /Trust it or Set aside/);
  assert.ok(fs.existsSync(path.join(root, 'vendor', 'lib', '.git', 'config')), 'nothing was renamed');
  await assert.rejects(guard.check(root), { name: 'GuardError', code: 'GIT_UNSAFE' });
  await assert.rejects(guard.check(path.join(root, 'vendor')), { code: 'GIT_UNSAFE' }, 'also below it');
  const listed = changes.at(-1);
  assert.deepEqual(listed.map((item) => [item.relative, item.kind, item.canSetAside]), [[path.join('vendor', 'lib', '.git'), 'untrusted', true]]);
  assert.match(listed[0].source, /echo hi/, 'it names the command that could have made it');
  // Trust it: joins the baseline, Git runs again.
  guard.trust(root, path.join(root, 'vendor', 'lib', '.git'));
  await guard.check(root);
  assert.deepEqual(guard.view(), []);
});

test('Set aside renames only after checking every folder on the way; a swapped link is refused (2)', linuxGuard, async (t) => {
  const { root, guard } = await opened(t);
  const other = folder(t, 'sm-guard-other-');
  write(path.join(other, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const ticket = startSandboxed(guard, root);
  write(path.join(root, 'sub', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await guard.end(ticket);
  const planted = path.join(root, 'sub', '.git');
  // While a sandboxed command runs there, nothing is renamed at all.
  const busy = startSandboxed(guard, root);
  assert.throws(() => guard.setAside(root, planted), { code: 'GUARD_BUSY' });
  await guard.end(busy);
  // `sub` is swapped for a link to another repository: refused, and that repository is untouched.
  fs.rmSync(path.join(root, 'sub'), { recursive: true });
  fs.symlinkSync(other, path.join(root, 'sub'));
  assert.throws(() => guard.setAside(root, planted), { code: 'GUARD_LINK' });
  assert.ok(fs.existsSync(path.join(other, '.git', 'HEAD')), 'the other repository was not renamed');
  assert.deepEqual(fs.readdirSync(other), ['.git']);
  // A real one is renamed beside itself, when the user says so.
  fs.rmSync(path.join(root, 'sub'));
  const again = startSandboxed(guard, root);
  write(path.join(root, 'deep', '.git', 'HEAD'), 'x\n');
  await guard.end(again);
  const renamed = guard.setAside(root, path.join(root, 'deep', '.git'));
  assert.match(renamed, /^deep\/\.git\.scalemax-set-aside-\d+$/);
  assert.equal(fs.existsSync(path.join(root, 'deep', '.git')), false);
  await guard.check(root);
});

test('an incomplete search refuses ScaleMax\'s Git calls and hooks in that folder (1)', async (t) => {
  let complete = true;
  const scan = async (root) => ({ ...(await scanNow(root)), complete });
  const { root, guard } = await opened(t, { scan });
  const ticket = startSandboxed(guard, root);
  complete = false; // 20,000 empty folders, or out of time
  const note = await guard.end(ticket);
  assert.match(note, /could not finish checking/);
  await assert.rejects(guard.check(root), (error) => error.code === 'GIT_UNSAFE' && /could not finish checking/.test(error.message));
  assert.equal(guard.view()[0].kind, 'incomplete');
  // Through the app's own Git calls and hooks (the shared guard, switched on here).
  shared.testing({ on: true, searchWith: scan });
  t.after(() => shared.testing({ on: process.platform === 'linux', searchWith: null }));
  await shared.open(root);
  complete = false;
  await shared.end(shared.begin(root, { placeholders: [], label: 'make folders' }));
  const workspace = createWorkspace({ approve: async () => true });
  t.after(() => workspace.dispose());
  await workspace.select(root);
  await assert.rejects(workspace.gitStatus(), { code: 'GIT_UNSAFE' });
  const hooks = createHookSet({ hooks: [{ event: 'PreToolUse', matcher: '.*', command: 'touch ran-a-hook', timeout: 5 }], cwd: root });
  const result = await hooks.run('PreToolUse', { name: 'workspace_write', arguments: {} });
  assert.equal(result.block, true, 'a hook that could not run blocks, as one that refused would');
  assert.match(result.reason, /ScaleMax did not run this hook: .*could not finish checking/);
  assert.equal(fs.existsSync(path.join(root, 'ran-a-hook')), false);
  // A Stop hook that blocks would send the reply on (lib/tool-loop.cjs): one that could not run
  // fails instead, and the reply ends.
  const stop = await createHookSet({ hooks: [{ event: 'Stop', command: 'touch ran-a-stop-hook', timeout: 5 }], cwd: root }).run('Stop', {});
  assert.equal(stop.block, false);
  assert.match(stop.steps[0].title, /\(failed, /);
  assert.match(stop.steps[0].preview, /ScaleMax did not run this hook/);
  assert.equal(fs.existsSync(path.join(root, 'ran-a-stop-hook')), false);
  complete = true;
  await shared.end(shared.begin(root, { placeholders: [] }));
  await shared.check(root);
});

test('an approved outside command starts a search: a plant a job made is untrusted, never trusted when it ends (A)', linuxGuard, async (t) => {
  const { root, guard } = await opened(t);
  // A background job plants sub/.git with core.fsmonitor, and keeps running.
  const job = startSandboxed(guard, root, { label: 'job j1: npm run dev' });
  write(path.join(root, 'sub', '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  // The user approves `npm install` outside the sandbox: judged when it starts, not taken as its.
  await guard.settled?.(root);
  const install = guard.outside(root);
  await install.ready;
  assert.deepEqual(guard.view().map((item) => [item.relative, item.kind]), [[path.join('sub', '.git'), 'untrusted']]);
  await install.done();
  await assert.rejects(guard.check(root), { code: 'GIT_UNSAFE' });
  await guard.end(job);
  await assert.rejects(guard.check(root), { code: 'GIT_UNSAFE' }, 'still untrusted after both ended');
  assert.ok(fs.existsSync(path.join(root, 'sub', '.git', 'config')), 'nothing was moved');
  // The same with the job already ended and nothing checked since: judged at the start.
  const second = await opened(t);
  await second.guard.end(startSandboxed(second.guard, second.root));
  const quiet = startSandboxed(second.guard, second.root);
  write(path.join(second.root, 'late', '.git', 'HEAD'), 'x\n');
  const ended = second.guard.end(quiet);
  const npm = second.guard.outside(second.root);
  await npm.done();
  await ended;
  await assert.rejects(second.guard.check(second.root), (error) => /late\/\.git/.test(error.message));
});

test('an approved clone: trusted with no sandboxed job in between, untrusted and asked about with one (A)', async (t) => {
  const { root, guard } = await opened(t);
  // No job: `git clone libs/x` outside the sandbox is the user's.
  await guard.settled?.(root);
  const clone = guard.outside(root);
  await clone.ready;
  write(path.join(root, 'libs', 'x', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await clone.done();
  await guard.check(root);
  assert.deepEqual(guard.view(), []);
  // The next sandboxed command (with the search it needs first) does not question it.
  const next = guard.begin(root, { placeholders: [], scan: await scanNow(root), label: 'npm test' });
  assert.equal(await guard.end(next), '');
  await guard.check(root);
  // With a job running in that folder meanwhile: the clone is untrusted, and the user is asked.
  const job = startSandboxed(guard, root, { label: 'job j2: npm run dev' });
  const again = guard.outside(root);
  await again.ready;
  write(path.join(root, 'libs', 'y', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await again.done();
  assert.deepEqual(guard.view().map((item) => [item.relative, item.kind]), [[path.join('libs', 'y', '.git'), 'untrusted']]);
  await assert.rejects(guard.check(root), { code: 'GIT_UNSAFE' });
  await guard.end(job);
  // A job that starts while the clone runs counts too.
  guard.trust(root, path.join(root, 'libs', 'y', '.git'));
  const third = guard.outside(root);
  await third.ready;
  const late = startSandboxed(guard, root);
  write(path.join(root, 'libs', 'z', '.git', 'HEAD'), 'x\n');
  await third.done();
  assert.ok(guard.view().some((item) => item.relative === path.join('libs', 'z', '.git') && item.kind === 'untrusted'));
  await guard.end(late);
});

test('while a server of the user runs for days, their own Git work is still taken over before the next sandboxed command', async (t) => {
  const { root, guard } = await opened(t);
  await guard.end(startSandboxed(guard, root));
  // The server in Terminal, then Push: the first one writes the upstream into .git/config.
  const server = guard.outside(root, { checked: true, endless: true });
  const push = guard.outside(root);
  await push.ready;
  write(path.join(root, '.git', 'config'), '[branch "main"]\n\tremote = origin\n');
  await push.done();
  const next = guard.begin(root, { placeholders: [], scan: await scanNow(root), label: 'npm test' });
  assert.equal(await guard.end(next), '');
  await guard.check(root);
  assert.deepEqual(guard.view(), []);
  // What a sandboxed command changes meanwhile is asked about as ever.
  const plant = guard.begin(root, { placeholders: [], scan: await scanNow(root), label: 'npm test' });
  write(path.join(root, '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  assert.match(await guard.end(plant), /\.git/);
  await server.done();
  await assert.rejects(guard.check(root), { code: 'GIT_UNSAFE' });
});

test('a plant holding its own index.lock is pending, then untrusted after the bounded wait, never trusted (A)', async (t) => {
  let clock = 1_000_000;
  const { root, guard } = await opened(t, { guard: { now: () => clock } });
  const job = startSandboxed(guard, root);
  write(path.join(root, 'libs', 'y', '.git', 'index.lock'));
  write(path.join(root, 'libs', 'y', '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  assert.match(await guard.end(job), /waiting for Git work in progress/);
  assert.equal(guard.view()[0].kind, 'pending');
  // An approved outside command meanwhile does not make it trusted.
  const npm = guard.outside(root);
  await npm.done();
  clock += 30 * 1000;
  await assert.rejects(guard.check(root), /waiting for Git work in progress/);
  clock += PENDING_MAX_MS;
  await assert.rejects(guard.check(root), (error) => error.code === 'GIT_UNSAFE' && /Trust it or Set aside/.test(error.message));
  assert.deepEqual(guard.view().map((item) => item.kind), ['untrusted']);
  assert.ok(fs.existsSync(path.join(root, 'libs', 'y', '.git', 'index.lock')), 'nothing was moved');
  // When the lock goes before that, it is untrusted too.
  const other = startSandboxed(guard, root);
  write(path.join(root, 'libs', 'w', '.git', 'index.lock'));
  await guard.end(other);
  fs.rmSync(path.join(root, 'libs', 'w', '.git', 'index.lock'));
  await assert.rejects(guard.check(root));
  assert.ok(guard.view().some((item) => item.relative === path.join('libs', 'w', '.git') && item.kind === 'untrusted'));
});

test('without the bubblewrap sandbox in use the guard is inert, also on Linux (B)', async (t) => {
  const root = folder(t);
  write(path.join(root, '.git', 'HEAD'), 'x\n');
  let searched = 0;
  let using = false;
  const guard = createGuard({ enabled: true, inUse: () => using, setTimer: () => null, scan: async (dir) => { searched += 1; return { ...(await scanNow(dir)), complete: false }; } });
  await guard.open(root);
  await guard.check(root);
  await guard.settled?.(root);
  await guard.outside(root).done();
  assert.equal(searched, 0);
  assert.deepEqual(guard.view(), []);
  // Switched on: the folder is searched when opened.
  using = true;
  await guard.open(root);
  assert.equal(searched, 1);
});

test('a huge folder is usable when opened; after a sandboxed command an incomplete search asks: Search again or Trust this folder as it is (B)', async (t) => {
  let complete = false; // more folders than the search reaches, or too slow
  const scan = async (root) => ({ ...(await scanNow(root)), complete });
  const { root, guard } = await opened(t, { scan });
  await guard.check(root);
  assert.deepEqual(guard.view(), [], 'no notice and no refusal: nothing sandboxed ran yet');
  // Hooks run too (the shared guard, switched on here).
  shared.testing({ on: true, searchWith: scan });
  t.after(() => shared.testing({ on: process.platform === 'linux', searchWith: null }));
  await shared.open(root);
  const hooks = createHookSet({ hooks: [{ event: 'PreToolUse', matcher: '.*', command: 'touch ran-a-hook', timeout: 5 }], cwd: root });
  assert.equal((await hooks.run('PreToolUse', { name: 'workspace_write', arguments: {} })).block, false);
  assert.ok(fs.existsSync(path.join(root, 'ran-a-hook')));
  // After a sandboxed command: refused, with the two choices.
  await guard.end(startSandboxed(guard, root));
  await assert.rejects(guard.check(root), (error) => /Search again or Trust this folder as it is/.test(error.message));
  assert.deepEqual(guard.view().map((item) => [item.kind, item.canTrustFolder]), [['incomplete', true]]);
  complete = true;
  await guard.searchAgain(root);
  assert.deepEqual(guard.view(), []);
  await guard.check(root);
  // Again, and this time the user trusts the folder as it is.
  complete = false;
  await guard.end(startSandboxed(guard, root));
  await assert.rejects(guard.check(root));
  await guard.trustFolder(root);
  await guard.check(root);
  assert.deepEqual(guard.view(), []);
});

test('choosing the same folder again keeps what is untrusted or pending (C)', async (t) => {
  const { root, guard } = await opened(t);
  const job = startSandboxed(guard, root);
  write(path.join(root, 'a', '.git', 'HEAD'), 'x\n');
  write(path.join(root, 'b', '.git', 'index.lock'));
  await guard.end(job);
  await guard.open(root);
  assert.deepEqual(guard.view().map((item) => [item.relative, item.kind]).sort(), [[path.join('a', '.git'), 'untrusted'], [path.join('b', '.git'), 'pending']]);
  await assert.rejects(guard.check(root), { code: 'GIT_UNSAFE' });
  // Only pending (no untrusted): opening again still keeps it.
  const second = await opened(t);
  const other = startSandboxed(second.guard, second.root);
  write(path.join(second.root, 'c', '.git', 'index.lock'));
  await second.guard.end(other);
  await second.guard.open(second.root);
  assert.deepEqual(second.guard.view().map((item) => item.kind), ['pending']);
  await assert.rejects(second.guard.check(second.root), { code: 'GIT_UNSAFE' });
});

test('a restart keeps what is untrusted, pending and the baseline (main-only, 0600); a lost store after sandboxed commands needs a decision (D)', linuxGuard, async (t) => {
  const data = folder(t, 'sm-guard-state-');
  const { root, guard } = await opened(t, { guard: { stateDir: data } });
  const job = startSandboxed(guard, root);
  write(path.join(root, 'a', '.git', 'HEAD'), 'x\n');
  write(path.join(root, 'b', '.git', 'index.lock'));
  await guard.end(job);
  const file = path.join(data, 'sandbox-guard.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readdirSync(root).some((name) => /guard/.test(name)), 'nothing in the project');
  // A new guard (the app restarted) reads the store.
  const restart = () => createGuard({ enabled: true, inUse: () => true, stateDir: data, setTimer: () => null });
  const after = restart();
  await after.open(root);
  assert.deepEqual(after.view().map((item) => [item.relative, item.kind]).sort(), [[path.join('a', '.git'), 'untrusted'], [path.join('b', '.git'), 'pending']]);
  await assert.rejects(after.check(root), { code: 'GIT_UNSAFE' });
  // Also before the folder is opened (a hook in it).
  await assert.rejects(restart().check(root), { code: 'GIT_UNSAFE' });
  // A plant a command left just before a crash (no check after it) is untrusted after the restart.
  const crash = restart();
  await crash.open(root);
  crash.trust(root, path.join(root, 'a', '.git'));
  crash.begin(root, { placeholders: [] });
  write(path.join(root, 'crash', '.git', 'HEAD'), 'x\n');
  const reopened = restart();
  await reopened.open(root);
  assert.ok(reopened.view().some((item) => item.relative === path.join('crash', '.git') && item.kind === 'untrusted'));
  // The store is lost: the folder needs the user's decision, not trust.
  fs.rmSync(file);
  const lost = restart();
  await lost.open(root);
  assert.deepEqual(lost.view().map((item) => item.kind), ['decide']);
  await assert.rejects(lost.check(root), (error) => /Trust this folder as it is/.test(error.message));
  // Unreadable: the same.
  fs.writeFileSync(file, '{not json');
  const broken = restart();
  await assert.rejects(broken.check(root), { code: 'GIT_UNSAFE' });
  await broken.open(root);
  await broken.trustFolder(root);
  await broken.check(root);
  // A folder where no sandboxed command ever ran needs nothing.
  const fresh = folder(t);
  const clean = restart();
  await clean.open(fresh);
  await clean.check(fresh);
});

test('a hook or Git action when nothing sandboxed ran searches nothing and waits for nothing (E)', async (t) => {
  const root = folder(t);
  write(path.join(root, '.git', 'HEAD'), 'x\n');
  let searches = 0;
  shared.testing({ on: true, searchWith: async (dir) => { searches += 1; return scanNow(dir); } });
  t.after(() => shared.testing({ on: process.platform === 'linux', searchWith: null }));
  await shared.open(root);
  assert.equal(searches, 1);
  const hooks = createHookSet({ hooks: [{ event: 'PreToolUse', matcher: '.*', command: 'true', timeout: 5 }], cwd: root });
  for (let index = 0; index < 3; index += 1) assert.equal((await hooks.run('PreToolUse', { name: 'workspace_write', arguments: {} })).block, false);
  const action = shared.outside(root, { checked: true });
  await action.done();
  assert.equal(searches, 1, 'no search for hooks or Git actions');
  // After a sandboxed command ended: one search, then none again.
  await shared.end(shared.begin(root, { placeholders: [] }));
  const after = searches;
  await hooks.run('PreToolUse', { name: 'workspace_write', arguments: {} });
  await hooks.run('PreToolUse', { name: 'workspace_write', arguments: {} });
  assert.equal(searches, after);
});

test('submodule paths under a skipped folder (node_modules, target) are searched too (F)', async (t) => {
  const { root, guard } = await opened(t);
  write(path.join(root, '.gitmodules'), '[submodule "dep"]\n\tpath = node_modules/dep\n[submodule "t"]\n\tpath = target/gen\n');
  await guard.end(startSandboxed(guard, root));
  const job = startSandboxed(guard, root);
  write(path.join(root, 'node_modules', 'dep', '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  write(path.join(root, 'target', 'gen', '.git'), 'gitdir: /tmp/elsewhere\n');
  write(path.join(root, 'node_modules', 'other', '.git', 'HEAD'), 'x\n');
  await guard.end(job);
  assert.deepEqual(guard.view().map((item) => item.relative).sort(), [path.join('node_modules', 'dep', '.git'), path.join('target', 'gen', '.git')]);
  // Only in what the guard compares: the sandbox's own list of Git folders is as before.
  const found = await scanNow(root);
  assert.ok(!found.entries.some((entry) => entry.path.includes('node_modules')));
});

test('a Git call when nothing ran searches nothing, and the search never blocks (4)', async (t) => {
  const { root, guard, searches } = await opened(t);
  assert.equal(searches(), 1, 'the baseline when the folder was opened');
  const first = guard.check(root);
  assert.ok(first instanceof Promise);
  await first;
  await guard.check(root);
  await guard.check(path.join(root, 'src'));
  assert.equal(searches(), 1, 'reused: nothing ran since');
  await guard.end(startSandboxed(guard, root));
  assert.equal(searches(), 2, 'the end of a sandboxed command searches once');
  await guard.check(root);
  assert.equal(searches(), 2);
  // While one runs, every check searches again (asynchronously).
  const running = startSandboxed(guard, root);
  await guard.check(root);
  assert.equal(searches(), 3);
  await guard.end(running);
  // The real search reads folders asynchronously and stops at its time budget.
  let clock = 0;
  const slow = await sandbox.scanGitAsync(root, { budgetMs: 5, now: () => (clock += 10) });
  assert.equal(slow.complete, false);
});

test('placeholders a crash left go when the folder is opened and when the app starts; two commands leave none (6)', async (t) => {
  const data = folder(t, 'sm-guard-data-');
  const storeFile = path.join(data, 'sandbox-placeholders.json');
  const root = folder(t);
  write(path.join(root, 'index.html'));
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.scalemax'));
  write(path.join(root, '.scalemax', 'settings.json'), '');
  write(path.join(root, 'kept', 'settings.json'), '{"hooks":{}}');
  fs.writeFileSync(storeFile, JSON.stringify([path.join(root, '.git'), path.join(root, '.scalemax'), path.join(root, '.scalemax', 'settings.json'), path.join(root, 'kept', 'settings.json')]));
  const guard = createGuard({ enabled: true, inUse: () => true, storeFile, setTimer: () => null });
  await guard.open(root);
  assert.equal(fs.existsSync(path.join(root, '.git')), false);
  assert.equal(fs.existsSync(path.join(root, '.scalemax')), false, 'the settings file first, then its empty folder');
  assert.ok(fs.existsSync(path.join(root, 'kept', 'settings.json')), 'a placeholder someone filled is left');
  // At start, the others too.
  const elsewhere = folder(t);
  fs.mkdirSync(path.join(elsewhere, '.git'));
  fs.writeFileSync(storeFile, JSON.stringify([path.join(elsewhere, '.git')]));
  guard.cleanPlaceholders();
  assert.equal(fs.existsSync(path.join(elsewhere, '.git')), false);
  // Two commands start together: the first's .scalemax, the second's settings file inside it.
  const a = guard.begin(root, { placeholders: [path.join(root, '.git'), path.join(root, '.scalemax')] });
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.scalemax'));
  const b = guard.begin(root, { placeholders: [path.join(root, '.scalemax', 'settings.json')] });
  write(path.join(root, '.scalemax', 'settings.json'), '');
  assert.deepEqual(JSON.parse(fs.readFileSync(storeFile, 'utf8')).sort(), [path.join(root, '.git'), path.join(root, '.scalemax'), path.join(root, '.scalemax', 'settings.json')].sort());
  await guard.end(a);
  assert.ok(fs.existsSync(path.join(root, '.scalemax', 'settings.json')), 'kept while the other runs');
  await guard.end(b);
  assert.equal(fs.existsSync(path.join(root, '.scalemax')), false, 'no empty .scalemax is left behind');
  assert.equal(fs.existsSync(path.join(root, '.git')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(storeFile, 'utf8')), []);
});

test('private temporary folders: a week without a command removes them at start; over the cap they are emptied (6)', async (t) => {
  const data = folder(t, 'sm-guard-tmp-');
  const guard = createGuard({ enabled: true, inUse: () => true, setTimer: () => null });
  guard.setAppData(data);
  const old = sandbox.tempFolder(data, '/projects/old');
  const fresh = sandbox.tempFolder(data, '/projects/fresh');
  for (const dir of [old, fresh]) write(path.join(dir, 'tmp', 'file'));
  const weekAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(old, weekAgo, weekAgo);
  await guard.cleanTemps();
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(path.join(fresh, 'tmp', 'file')));
  write(path.join(fresh, 'tmp', 'big'), 'x'.repeat(2048));
  await guard.capTemp('/projects/fresh', { maxBytes: 1024 });
  assert.deepEqual(fs.readdirSync(path.join(fresh, 'tmp')), [], 'emptied');
  assert.ok(fs.existsSync(path.join(fresh, 'tmp')));
});

test('submodules listed in .gitmodules without a .git get placeholders (5)', linuxGuard, (t) => {
  const base = path.join(__dirname, '..', '.cache');
  fs.mkdirSync(base, { recursive: true });
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'guard-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'code', 'app');
  write(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, '.scalemax', 'settings.json'), '{}');
  write(path.join(project, '.gitmodules'), '[submodule "a"]\n\tpath = libs/a\n\turl = x\n[submodule "b"]\n\tpath = libs/b/c\n[submodule "c"]\n\tpath = done\n[submodule "evil"]\n\tpath = ../outside\n[submodule "abs"]\n\tpath = /etc\n');
  fs.mkdirSync(path.join(project, 'libs', 'a'), { recursive: true });
  write(path.join(project, 'done', '.git'), 'gitdir: ../.git/modules/done\n');
  assert.deepEqual(require('../lib/gitlinks.cjs').submoduleSet(project, { memory: null }).paths, ['libs/a', 'libs/b/c', 'done']);
  const made = sandbox.linuxPlan(['true'], { project, home, appData: path.join(home, '.config', 'app'), env: {}, uid: 1, gid: 1 });
  assert.deepEqual(made.placeholders, [path.join(project, 'libs', 'a', '.git'), path.join(project, 'libs', 'b')]);
  for (const placeholder of made.placeholders) {
    const at = made.args.indexOf(placeholder);
    assert.deepEqual(made.args.slice(at - 1, at + 3), ['--tmpfs', placeholder, '--remount-ro', placeholder]);
  }
});

test('the guard is off where there is no Linux sandbox: nothing is searched or refused', async (t) => {
  const root = folder(t);
  let searched = 0;
  const guard = createGuard({ enabled: false, scan: async () => { searched += 1; return { stamps: new Map(), complete: false }; } });
  await guard.open(root);
  const ticket = guard.begin(root, { placeholders: [] });
  assert.equal(await guard.end(ticket), '');
  await guard.check(root);
  await guard.outside(root).done();
  assert.equal(searched, 0);
});

// ---- final review F4 I2 and I3 --------------------------------------------------------------------

test('F4 I2: a sandboxed command of another ScaleMax process (headless) makes the folder dirty here, and its records survive this one\'s writes', async (t) => {
  const data = folder(t, 'sm-guard-two-');
  const root = folder(t);
  write(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const other = folder(t);
  write(path.join(other, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const make = (processId) => createGuard({ enabled: true, inUse: () => true, stateDir: data, setTimer: () => null, processId });
  const windowGuard = make('window');
  await windowGuard.open(root);
  await windowGuard.check(root);
  // `scalemax --headless` in the same folder: a sandboxed command makes a nested repository.
  const headless = make('headless');
  await headless.open(root);
  const ticket = headless.begin(root, { placeholders: [] });
  write(path.join(root, 'sub', '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  await headless.end(ticket);
  // And one in a folder the window never opened.
  const second = headless.begin(other, { placeholders: [] });
  await headless.end(second);
  // The window: its own Git and hooks there wait for the user.
  await assert.rejects(windowGuard.check(root), { code: 'GIT_UNSAFE' });
  assert.ok(windowGuard.view().some((item) => item.relative === path.join('sub', '.git') && item.kind === 'untrusted'));
  // The window wrote its records since, and headless's record of the other folder is still there.
  const stored = JSON.parse(fs.readFileSync(path.join(data, 'sandbox-guard.json'), 'utf8'));
  assert.ok(stored.folders[other], 'merged, not overwritten');
  assert.ok(JSON.parse(fs.readFileSync(path.join(data, 'sandbox-guard-ran.json'), 'utf8')).includes(other));
});

test('F4 I3: switched on at start-up (macOS, Windows), the guard keeps a VM command\'s untrusted entry after a restart with the machine off', async (t) => {
  const data = folder(t, 'sm-guard-vm-');
  const root = folder(t);
  write(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  // A Cowork VM command ran there (the guard was on for the machine) and made docs/x/.git.
  const before = createGuard({ enabled: false, inUse: () => false, stateDir: data, setTimer: () => null });
  before.enable();
  await before.open(root);
  const ticket = before.begin(root, { placeholders: [] });
  write(path.join(root, 'docs', 'x', '.git', 'HEAD'), 'x\n');
  await before.end(ticket);
  await assert.rejects(before.check(root), { code: 'GIT_UNSAFE' });
  // Restart with the machine switched off: before the fix nothing switched the guard on.
  const inert = createGuard({ enabled: false, inUse: () => false, stateDir: data, setTimer: () => null });
  await inert.check(root);
  const after = createGuard({ enabled: false, inUse: () => false, stateDir: data, setTimer: () => null });
  const { createVmService } = require('../lib/vm/service.cjs');
  const service = createVmService({ userData: data, store: { readAll: () => ({ vmSettings: { coworkVm: false } }), update: () => {} }, guard: after, vm: { ready: () => false, status: () => ({}), quit: () => {} } });
  service.startGuard();
  await assert.rejects(after.check(root), { code: 'GIT_UNSAFE' }, 'still refused');
  // A folder no command ran in stays as it was.
  const plain = folder(t);
  await after.check(plain);
  // main.js switches it on once the records are in place.
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /sandboxGuard\.setAppData\(app\.getPath\('userData'\)\);\n(\/\/[^\n]*\n)*commandVm\.startGuard\(\);/);
});
