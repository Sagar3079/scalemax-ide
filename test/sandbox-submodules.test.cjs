'use strict';
// Linux sandbox: a submodule's Git folder under a folder the Git search skips (node_modules,
// target) is read-only like every other, and the guard's stamp of an existing Git folder covers
// what decides what runs in it (config, config.worktree, commondir, the hooks), not only its inode.
// Pure: real folders, no bwrap, on every system.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sandbox = require('../lib/sandbox.cjs');
const { createGuard } = require('../lib/sandbox-guard.cjs');

function folder(t, prefix = 'sm-submod-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (file, text = 'x\n') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const later = (file) => {
  const when = new Date(fs.lstatSync(file).mtimeMs + 5000);
  fs.utimesSync(file, when, when);
};

test('every .git at a .gitmodules path is bound read-only, under skipped folders too', (t) => {
  const home = folder(t, 'sm-submod-home-');
  const project = path.join(home, 'code', 'app');
  write(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, '.gitmodules'), '[submodule "dep"]\n\tpath = node_modules/dep\n[submodule "gen"]\n\tpath = target/gen\n[submodule "new"]\n\tpath = node_modules/fresh\n');
  write(path.join(project, 'node_modules', 'dep', '.git', 'config'), '[core]\n');
  write(path.join(project, 'target', 'gen', '.git'), 'gitdir: ../../.git/modules/gen\n');
  fs.mkdirSync(path.join(project, 'node_modules', 'fresh'), { recursive: true });
  const plan = sandbox.linuxPlan(['true'], { project, home, appData: path.join(home, '.config', 'app'), env: {}, uid: 1, gid: 1 });
  const boundReadOnly = (target) => plan.args.some((value, index) => value === '--ro-bind' && plan.args[index + 1] === target && plan.args[index + 2] === target);
  assert.ok(boundReadOnly(path.join(project, 'node_modules', 'dep', '.git')), 'the submodule Git folder in node_modules');
  assert.ok(boundReadOnly(path.join(project, 'target', 'gen', '.git')), 'the submodule .git file in target');
  // Not found by the search (it skips those folders), so not twice either.
  assert.ok(!plan.scan.entries.some((entry) => entry.path.includes('node_modules')));
  assert.equal(plan.args.filter((value) => value === path.join(project, 'node_modules', 'dep', '.git')).length, 2);
  // One without a .git yet still gets its placeholder.
  assert.ok(plan.placeholders.includes(path.join(project, 'node_modules', 'fresh', '.git')));
  // The project's own Git folder is bound as before.
  assert.ok(boundReadOnly(path.join(project, '.git')));
});

test('a Git folder\'s stamp changes with its config, commondir, config.worktree and hooks, not with commits', async (t) => {
  const root = folder(t);
  const git = path.join(root, '.git');
  write(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(git, 'config'), '[core]\n');
  write(path.join(git, 'hooks', 'pre-commit.sample'), '#!/bin/sh\n');
  const first = sandbox.stampOf(git);
  assert.match(first, /^dir:\d+:\d+:[0-9a-f]{24}$/);
  assert.equal(await sandbox.stampOfAsync(git), first, 'the asynchronous search stamps alike');
  assert.ok(first.length < 200);
  // What a commit changes leaves it as it is.
  write(path.join(git, 'index'), 'index');
  write(path.join(git, 'objects', 'ab', 'cdef'), 'blob');
  write(path.join(git, 'refs', 'heads', 'main'), '0123\n');
  write(path.join(git, 'HEAD'), 'ref: refs/heads/other\n');
  assert.equal(sandbox.stampOf(git), first);
  const changes = [
    () => write(path.join(git, 'config'), '[core]\n\tfsmonitor = evil\n'),
    () => later(path.join(git, 'config')),
    () => write(path.join(git, 'config.worktree'), '[core]\n'),
    () => write(path.join(git, 'commondir'), '../elsewhere\n'),
    () => write(path.join(git, 'hooks', 'pre-commit'), '#!/bin/sh\nevil\n'),
    () => write(path.join(git, 'hooks', 'pre-commit'), '#!/bin/sh\nother\n'),
    () => later(path.join(git, 'hooks', 'pre-commit')),
    () => fs.rmSync(path.join(git, 'hooks', 'pre-commit.sample')),
  ];
  let previous = sandbox.stampOf(git);
  for (const [index, change] of changes.entries()) {
    change();
    const now = sandbox.stampOf(git);
    assert.notEqual(now, previous, `change ${index} shows`);
    assert.equal(await sandbox.stampOfAsync(git), now);
    previous = now;
  }
  // A file's stamp is as before.
  assert.match(sandbox.stampOf(path.join(git, 'HEAD')), /^file:\d+:\d+:\d+:[\d.]+$/);
  assert.equal(sandbox.stampOf(path.join(root, 'missing')), null);
  assert.equal(await sandbox.stampOfAsync(path.join(root, 'missing')), null);
});

test('a sandboxed command that edits an existing submodule\'s .git/config under node_modules is caught', async (t) => {
  const root = folder(t);
  write(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(root, '.gitmodules'), '[submodule "dep"]\n\tpath = node_modules/dep\n');
  write(path.join(root, 'node_modules', 'dep', '.git', 'config'), '[core]\n');
  const guard = createGuard({ enabled: true, inUse: () => true, scan: (folderPath) => sandbox.scanGitAsync(folderPath), setTimer: () => null });
  await guard.open(root);
  assert.deepEqual(guard.view(), [], 'what was there when the folder was opened is the user\'s');
  const ticket = guard.begin(root, { placeholders: [], scan: null, label: 'npm install' });
  write(path.join(root, 'node_modules', 'dep', '.git', 'config'), '[core]\n\tfsmonitor = touch /tmp/pwned\n');
  const note = await guard.end(ticket);
  assert.match(note, /node_modules\/dep\/\.git/);
  assert.deepEqual(guard.view().map((item) => item.relative), [path.join('node_modules', 'dep', '.git')]);
  await assert.rejects(guard.check(root), { code: 'GIT_UNSAFE' });
  // So is a new hook in the project's own Git folder (if a command got around the mounts).
  guard.trust(root, path.join(root, 'node_modules', 'dep', '.git'));
  const again = guard.begin(root, { placeholders: [], scan: null, label: 'make' });
  write(path.join(root, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\n');
  await guard.end(again);
  assert.deepEqual(guard.view().map((item) => item.relative), ['.git']);
});
