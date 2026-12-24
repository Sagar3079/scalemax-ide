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
const gitlinks = require('../lib/gitlinks.cjs');

// The Linux sandbox's plan and its guard: POSIX paths, never run on Windows.
const linuxOnly = { skip: process.platform === 'win32' && 'the Linux sandbox plan and its guard are built from POSIX paths; they run only on Linux' };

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

test('every .git at a .gitmodules path is bound read-only, under skipped folders too', linuxOnly, (t) => {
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
  assert.match(sandbox.stampOf(path.join(git, 'HEAD')), /^file:\d+:\d+:\d+:[\d.]+:[\d.]+$/);
  assert.equal(sandbox.stampOf(path.join(root, 'missing')), null);
  assert.equal(await sandbox.stampOfAsync(path.join(root, 'missing')), null);
});

test('a sandboxed command that edits an existing submodule\'s .git/config under node_modules is caught', linuxOnly, async (t) => {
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

test('a same-size edit with its time set back, and a change behind a linked config, still change the stamp', async (t) => {
  const root = folder(t);
  const git = path.join(root, '.git');
  write(path.join(git, 'config'), '[core]\n\tbare = false\n');
  const before = sandbox.stampOf(git);
  const { atime, mtime } = fs.statSync(path.join(git, 'config'));
  // Same size, then the modification time put back as it was: only the change time tells.
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.writeFileSync(path.join(git, 'config'), '[core]\n\tbare = fals3\n');
  fs.utimesSync(path.join(git, 'config'), atime, mtime);
  assert.ok(Math.abs(fs.statSync(path.join(git, 'config')).mtimeMs - mtime.getTime()) < 1, 'the modification time is as it was');
  const edited = sandbox.stampOf(git);
  assert.notEqual(edited, before);
  assert.equal(await sandbox.stampOfAsync(git), edited);
  // A file's own stamp carries its change time too.
  const file = path.join(root, 'commondir');
  write(file, 'aaaa\n');
  const fileBefore = sandbox.stampOf(file);
  const times = fs.statSync(file);
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.writeFileSync(file, 'bbbb\n');
  fs.utimesSync(file, times.atime, times.mtime);
  assert.notEqual(sandbox.stampOf(file), fileBefore);
  // A config that is a link: what it leads to is stamped.
  const real = path.join(root, 'elsewhere', 'config');
  write(real, '[core]\n');
  fs.rmSync(path.join(git, 'config'));
  fs.symlinkSync(real, path.join(git, 'config'));
  const linked = sandbox.stampOf(git);
  write(real, '[core]\n\tfsmonitor = evil\n');
  const changed = sandbox.stampOf(git);
  assert.notEqual(changed, linked, 'a change of the linked config shows');
  assert.equal(await sandbox.stampOfAsync(git), changed);
  // So does a hooks folder that is a link.
  const hooks = path.join(root, 'elsewhere', 'hooks');
  fs.mkdirSync(hooks);
  fs.symlinkSync(hooks, path.join(git, 'hooks'));
  const hooked = sandbox.stampOf(git);
  write(path.join(hooks, 'pre-commit'), '#!/bin/sh\n');
  assert.notEqual(sandbox.stampOf(git), hooked);
  assert.equal(await sandbox.stampOfAsync(git), sandbox.stampOf(git));
});

test('a huge hooks folder is read only up to the cap, through a directory iterator', async (t) => {
  const root = folder(t);
  const git = path.join(root, '.git');
  fs.mkdirSync(path.join(git, 'hooks'), { recursive: true });
  for (let index = 0; index < 600; index += 1) fs.writeFileSync(path.join(git, 'hooks', `h${index}`), '');
  // Never the whole listing at once.
  const io = { ...fs, readdirSync: () => { throw new Error('the whole listing was read'); } };
  let read = 0;
  io.opendirSync = (dir) => {
    const handle = fs.opendirSync(dir);
    return { readSync: () => { const entry = handle.readSync(); if (entry) read += 1; return entry; }, closeSync: () => handle.closeSync() };
  };
  const stamp = sandbox.stampOf(git, io);
  assert.match(stamp, /^dir:/);
  assert.ok(read >= 500 && read <= 501, `read ${read} names, through the iterator`);
  const fsp = { ...fs.promises, readdir: async () => { throw new Error('the whole listing was read'); } };
  assert.equal(await sandbox.stampOfAsync(git, fsp), stamp);
});

test('nested .gitmodules are followed (bounded), and a .git file\'s folder is bound read-only', linuxOnly, (t) => {
  const home = folder(t, 'sm-submod-home-');
  const project = path.join(home, 'code', 'app');
  write(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, '.gitmodules'), '[submodule "a"]\n\tpath = libs/a\n');
  // libs/a is a submodule with a submodule of its own under its node_modules.
  write(path.join(project, 'libs', 'a', '.git'), 'gitdir: ../../vendor-git/a\n');
  write(path.join(project, 'vendor-git', 'a', 'config'), '[core]\n');
  write(path.join(project, 'libs', 'a', '.gitmodules'), '[submodule "b"]\n\tpath = node_modules/b\n');
  write(path.join(project, 'libs', 'a', 'node_modules', 'b', '.git', 'config'), '[core]\n');
  // A nested .gitmodules behind a link out of the project is not followed.
  const outside = path.join(home, 'outside');
  write(path.join(outside, '.gitmodules'), '[submodule "x"]\n\tpath = evil\n');
  write(path.join(project, '.gitmodules'), '[submodule "a"]\n\tpath = libs/a\n[submodule "o"]\n\tpath = linked\n');
  fs.symlinkSync(outside, path.join(project, 'linked'));
  // The paths come from lib/gitlinks.cjs (the one source, shared with the virtual machine), which
  // reads a .gitmodules behind the link too; the sandbox binds and makes nothing out there.
  write(path.join(outside, 'evil', 'keep'), 'x\n');
  assert.deepEqual(gitlinks.submoduleSet(project, { memory: null }).paths, ['libs/a', 'linked', 'libs/a/node_modules/b', 'linked/evil']);
  const plan = sandbox.linuxPlan(['true'], { project, home, appData: path.join(home, '.config', 'app'), env: {}, uid: 1, gid: 1, submoduleMemory: gitlinks.createMemory() });
  assert.ok(!plan.args.some((value) => typeof value === 'string' && (value.startsWith(outside) || value.startsWith(path.join(project, 'linked')))), 'nothing behind the link');
  const boundReadOnly = (target) => plan.args.some((value, index) => value === '--ro-bind' && plan.args[index + 1] === target && plan.args[index + 2] === target);
  assert.ok(boundReadOnly(path.join(project, 'libs', 'a', 'node_modules', 'b', '.git')), 'the nested submodule\'s Git folder');
  assert.ok(boundReadOnly(path.join(project, 'vendor-git', 'a')), 'the folder a .git file points to');
  // Bounded: a chain deeper than the limit stops.
  let chain = path.join(home, 'deep');
  write(path.join(chain, '.gitmodules'), '[submodule "n"]\n\tpath = n\n');
  for (let level = 0; level < 10; level += 1) {
    chain = path.join(chain, 'n');
    write(path.join(chain, '.gitmodules'), '[submodule "n"]\n\tpath = n\n');
  }
  // Bounded (lib/gitlinks.cjs): deeper than 3 levels is refused rather than some left out.
  const deep = gitlinks.submoduleSet(path.join(home, 'deep'), { memory: null });
  assert.equal(deep.paths.length, 3);
  assert.match(deep.error.reason, /nested more than 3 levels/);
  assert.throws(() => sandbox.linuxPlan(['true'], { project: path.join(home, 'deep'), home, appData: path.join(home, '.config', 'app'), env: {}, uid: 1, gid: 1, submoduleMemory: gitlinks.createMemory() }), { code: 'SANDBOX_SUBMODULES' });
});

test('the guard compares nested submodules too', async (t) => {
  const root = folder(t);
  write(path.join(root, '.gitmodules'), '[submodule "a"]\n\tpath = libs/a\n');
  write(path.join(root, 'libs', 'a', '.gitmodules'), '[submodule "b"]\n\tpath = node_modules/b\n');
  write(path.join(root, 'libs', 'a', 'node_modules', 'b', '.git', 'config'), '[core]\n');
  const found = await sandbox.scanGitAsync(root);
  assert.ok(found.stamps.has(path.join(root, 'libs', 'a', 'node_modules', 'b', '.git')));
  assert.deepEqual(gitlinks.submoduleSet(root, { memory: null }).paths, ['libs/a', 'libs/a/node_modules/b']);
});
