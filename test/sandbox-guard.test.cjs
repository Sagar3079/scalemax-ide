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
const { createGuard, guard: shared } = require('../lib/sandbox-guard.cjs');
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
    onChange: (list) => changes.push(list),
    scan: async (folderPath) => { searches += 1; return (options.scan || scanNow)(folderPath); },
    setTimer: () => null,
    ...options.guard,
  });
  await guard.open(root);
  return { root, guard, changes, searches: () => searches };
}
const startSandboxed = (guard, root, extra = {}) => guard.begin(root, { placeholders: [], scan: null, label: 'echo hi', ...extra });

test('a Git folder a sandboxed command made is untrusted, never moved by itself, and refused to Git until the user chooses', async (t) => {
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

test('Set aside renames only after checking every folder on the way; a swapped link is refused (2)', async (t) => {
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
  complete = true;
  await shared.end(shared.begin(root, { placeholders: [] }));
  await shared.check(root);
});

test('an approved clone outside the sandbox is held while it runs, then joins the baseline untouched (3)', async (t) => {
  const { root, guard } = await opened(t);
  // A dev server keeps running in the sandbox meanwhile.
  const server = startSandboxed(guard, root, { label: 'npm run dev' });
  const clone = guard.outside(root);
  write(path.join(root, 'libs', 'x', '.git', 'index.lock'));
  write(path.join(root, 'libs', 'x', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  // ScaleMax's own Git waits while it runs; nothing is renamed.
  await assert.rejects(guard.check(root), (error) => /waiting for Git work in progress/.test(error.message));
  fs.rmSync(path.join(root, 'libs', 'x', '.git', 'index.lock'));
  await clone.done();
  await guard.check(root);
  assert.deepEqual(guard.view(), []);
  assert.equal(await guard.end(server), '', 'the clone is in the new baseline');
  assert.ok(fs.existsSync(path.join(root, 'libs', 'x', '.git', 'HEAD')));
  // A Git folder with an operation in progress made by a sandboxed command is looked at again,
  // and Git waits meanwhile; nothing is renamed.
  const job = startSandboxed(guard, root);
  write(path.join(root, 'libs', 'y', '.git', 'index.lock'));
  assert.match(await guard.end(job), /waiting for Git work in progress/);
  assert.ok(fs.existsSync(path.join(root, 'libs', 'y', '.git', 'index.lock')));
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
  const guard = createGuard({ enabled: true, storeFile, setTimer: () => null });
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
  const guard = createGuard({ enabled: true, setTimer: () => null });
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

test('submodules listed in .gitmodules without a .git get placeholders (5)', (t) => {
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
  assert.deepEqual(sandbox.submodulePaths(project), ['libs/a', 'libs/b/c', 'done'].map((item) => item.split('/').join(path.sep)));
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
