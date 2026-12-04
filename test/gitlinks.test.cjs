'use strict';
// Round 4 / A: which subfolders are Git submodules comes from the index's gitlinks (parsed here,
// never by running Git), plus .gitmodules, and never shrinks; the Linux sandbox uses the same.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gitlinks = require('../lib/gitlinks.cjs');
const sandbox = require('../lib/sandbox.cjs');
const { buildIndex, writeRepo, GITLINK } = require('./fixtures/git-index.cjs');

const temp = (t, name = 'sm-gl-') => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---- the parser -------------------------------------------------------------------------------

const ENTRIES = [
  { path: 'a.txt' },
  { path: 'vendor/a.txt' },
  { path: 'vendor/lib', mode: GITLINK },
  { path: 'vendor/lib2', mode: GITLINK },
  { path: 'vendor/zz/x', mode: GITLINK },
  { path: 'zzz.txt' },
];

test('the index parser reads gitlinks from versions 2, 3 and 4, SHA-1 and SHA-256, and skips optional extensions', () => {
  const want = ['vendor/lib', 'vendor/lib2', 'vendor/zz/x'];
  for (const version of [2, 3, 4]) {
    for (const hash of ['sha1', 'sha256']) {
      const entries = version === 3 ? ENTRIES.map((entry, i) => ({ ...entry, extended: i % 2 === 0 })) : ENTRIES;
      const result = gitlinks.parseIndex(buildIndex(entries, { version, hash, extensions: [{ signature: 'TREE', data: Buffer.from('anything') }] }));
      assert.deepEqual(result, { ok: true, version, gitlinks: want }, `v${version} ${hash}`);
    }
  }
  assert.deepEqual(gitlinks.parseIndex(buildIndex(ENTRIES, { version: 4, skipHash: true })).gitlinks, want, 'index.skipHash: no checksum');
  // A long shared prefix (v4 strips it) and a path past 0xFFF bytes long.
  const long = `${'d/'.repeat(2100)}sub`;
  assert.deepEqual(gitlinks.parseIndex(buildIndex([{ path: long.replace(/sub$/, 'a') }, { path: long, mode: GITLINK }], { version: 4 })).gitlinks, [long]);
  assert.deepEqual(gitlinks.parseIndex(buildIndex([{ path: long, mode: GITLINK }], { version: 2 })).gitlinks, [long]);
});

test('the index parser says it cannot tell for truncated, oversized, unknown, damaged, split and sparse indexes', () => {
  const good = buildIndex(ENTRIES, { version: 2 });
  const no = (buffer, pattern, limits) => {
    const result = gitlinks.parseIndex(buffer, limits ? { limits } : {});
    assert.equal(result.ok, false, String(pattern));
    assert.match(result.reason, pattern);
  };
  for (const cut of [0, 11, 40, 100, good.length - 21]) no(good.subarray(0, cut), /truncated|checksum/);
  // Cut and then given a fresh checksum: the structure itself is short.
  const body = good.subarray(0, 150);
  const resummed = Buffer.concat([body, require('node:crypto').createHash('sha1').update(body).digest()]);
  no(resummed, /truncated|damaged/);
  no(buildIndex(ENTRIES, { count: ENTRIES.length + 3 }), /truncated/);
  no(buildIndex(ENTRIES, { version: 5 }), /index version 5/);
  no(buildIndex(ENTRIES, { version: 1 }), /index version 1/);
  no(good, /larger than/, { bytes: 100, entries: 10 });
  no(buildIndex(ENTRIES, { count: 2000000 }), /more than 1000000 entries/);
  const flipped = Buffer.from(good);
  flipped[60] ^= 1;
  no(flipped, /checksum/);
  no(Buffer.concat([Buffer.from('XXXX'), good.subarray(4)]), /not a Git index/);
  no(buildIndex(ENTRIES, { extensions: [{ signature: 'link', data: Buffer.alloc(20) }] }), /split index/);
  no(buildIndex(ENTRIES, { extensions: [{ signature: 'sdir' }] }), /sparse index/);
  no(buildIndex([...ENTRIES, { path: 'zzzz/', mode: 0o040000 }]), /sparse index/);
  no(buildIndex(ENTRIES, { extensions: [{ signature: 'abcd' }] }), /needs the extension "abcd"/);
  no(buildIndex(ENTRIES.map((entry) => ({ ...entry, extended: true })), { version: 2 }), /extended flags/);
  assert.equal(gitlinks.parseIndex('not a buffer').ok, false);
});

test('readIndex: no file is "none", a large or odd one cannot be told, a FIFO does not block', (t) => {
  const dir = temp(t);
  assert.deepEqual(gitlinks.readIndex(path.join(dir, 'index')), { exists: false });
  fs.writeFileSync(path.join(dir, 'index'), buildIndex(ENTRIES));
  assert.deepEqual(gitlinks.readIndex(path.join(dir, 'index')).gitlinks, ['vendor/lib', 'vendor/lib2', 'vendor/zz/x']);
  const big = gitlinks.readIndex(path.join(dir, 'index'), { limits: { bytes: 64, entries: 10 } });
  assert.equal(big.ok, false);
  assert.match(big.reason, /larger than/);
  fs.mkdirSync(path.join(dir, 'folder'));
  assert.equal(gitlinks.readIndex(path.join(dir, 'folder')).ok, false);
  if (process.platform !== 'win32' && spawnSync('mkfifo', [path.join(dir, 'fifo')]).status === 0) {
    const fifo = gitlinks.readIndex(path.join(dir, 'fifo'));
    assert.equal(fifo.ok, false);
    assert.match(fifo.reason, /not a regular file/);
  }
});

// Real index files, made by Git.
const git = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
function runGit(cwd, ...args) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: cwd, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  return result;
}

test('the index parser on real index files made by Git: version 2, 3, 4 with gitlinks; a split index is refused', { skip: !git && 'needs git' }, (t) => {
  const repo = temp(t, 'sm-gl-git-');
  assert.equal(runGit(repo, 'init', '-q').status, 0);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.mkdirSync(path.join(repo, 'vendor'));
  fs.writeFileSync(path.join(repo, 'vendor', 'a.txt'), 'b\n');
  assert.equal(runGit(repo, 'add', 'a.txt', 'vendor/a.txt').status, 0);
  const sha = 'a'.repeat(40);
  for (const link of ['vendor/lib', 'vendor/lib2', 'vendor/zz/x']) assert.equal(runGit(repo, 'update-index', '--add', '--cacheinfo', '160000', sha, link).status, 0, link);
  const index = path.join(repo, '.git', 'index');
  const want = ['vendor/lib', 'vendor/lib2', 'vendor/zz/x'];
  const v2 = gitlinks.parseIndex(fs.readFileSync(index));
  assert.equal(v2.ok, true, v2.reason);
  assert.equal(v2.version, 2);
  assert.deepEqual(v2.gitlinks, want);
  assert.equal(runGit(repo, 'update-index', '--index-version', '4').status, 0);
  const v4 = gitlinks.parseIndex(fs.readFileSync(index));
  assert.deepEqual([v4.ok, v4.version, v4.gitlinks], [true, 4, want]);
  assert.equal(runGit(repo, 'update-index', '--index-version', '2').status, 0);
  if (runGit(repo, 'update-index', '--skip-worktree', 'a.txt').status === 0) {
    const v3 = gitlinks.parseIndex(fs.readFileSync(index));
    assert.deepEqual([v3.ok, v3.version, v3.gitlinks], [true, 3, want], 'skip-worktree needs extended flags: version 3');
  }
  if (runGit(repo, 'update-index', '--split-index').status === 0) {
    const split = gitlinks.parseIndex(fs.readFileSync(index));
    assert.equal(split.ok, false);
    assert.match(split.reason, /split index/);
  }
});

// ---- the set: the index, .gitmodules, nested, the cap, never fewer ------------------------------

test('A: the submodule set comes from the index too: with .gitmodules gone, the gitlink is still there', (t) => {
  const root = temp(t);
  writeRepo(root, ['vendor/lib']);
  fs.writeFileSync(path.join(root, '.gitmodules'), '[submodule "lib"]\n\tpath = vendor/lib\n[submodule "doc"]\n\tpath = docs/theme\n');
  const memory = gitlinks.createMemory();
  const first = gitlinks.submoduleSet(root, { memory });
  assert.deepEqual(first, { paths: ['vendor/lib', 'docs/theme'], trusted: ['vendor/lib'], error: null });
  // A command moves .gitmodules away (mv .gitmodules /tmp/x): the index still says so, and
  // without memory too (a fresh session).
  fs.rmSync(path.join(root, '.gitmodules'));
  assert.deepEqual(gitlinks.submoduleSet(root, { memory: null }).paths, ['vendor/lib']);
  // Round 5: .gitmodules is taken as it is now; what the index listed is never fewer.
  assert.deepEqual(gitlinks.submoduleSet(root, { memory }).paths, ['vendor/lib']);
  // Even when the index changes on this computer (the user removed the submodule).
  writeRepo(root, []);
  assert.deepEqual(gitlinks.submoduleSet(root, { memory }).paths, ['vendor/lib']);
  assert.deepEqual(gitlinks.submoduleSet(root, { memory }).trusted, ['vendor/lib']);
});

test('A: nested submodules are followed through their own indexes (in .git/modules), bounded in depth', (t) => {
  const root = temp(t);
  writeRepo(root, ['a']);
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'a', '.git'), 'gitdir: ../.git/modules/a\n');
  const repo = (dir, links) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config'), '[core]\n\tbare = false\n');
    fs.writeFileSync(path.join(dir, 'index'), buildIndex(links.map((link) => ({ path: link, mode: GITLINK }))));
  };
  repo(path.join(root, '.git', 'modules', 'a'), ['b']);
  repo(path.join(root, 'a', 'b', '.git'), ['c']);
  repo(path.join(root, 'a', 'b', 'c', '.git'), []);
  const set = gitlinks.submoduleSet(root, { memory: null, depth: 3 });
  assert.deepEqual(set.paths, ['a', 'a/b', 'a/b/c']);
  assert.deepEqual(set.trusted, ['a', 'a/b', 'a/b/c'], 'reached only through indexes');
  assert.equal(set.error, null);
  // Round 5 / 2: one level deeper is refused (the fallback), never left out.
  repo(path.join(root, 'a', 'b', 'c', '.git'), ['too-deep']);
  const deep = gitlinks.submoduleSet(root, { memory: null, depth: 3 });
  assert.equal(deep.error.trusted, true);
  assert.match(deep.error.reason, /nested more than 3 levels deep \(under a\/b\/c\)/);
  // A nested index that cannot be read, in the trusted part: the whole set cannot be told.
  fs.writeFileSync(path.join(root, '.git', 'modules', 'a', 'index'), buildIndex([], { version: 9 }));
  const broken = gitlinks.submoduleSet(root, { memory: null });
  assert.equal(broken.error.trusted, true);
  assert.match(broken.error.reason, /the submodule a cannot be read: it uses index version 9/);
});

test('A: an index that cannot be parsed, and more than the cap, are errors, never fewer paths', (t) => {
  const root = temp(t);
  writeRepo(root, ['x'], { version: 5 });
  const bad = gitlinks.submoduleSet(root, { memory: null });
  assert.deepEqual(bad.error, { reason: 'the Git index of this folder cannot be read: it uses index version 5, which ScaleMax does not read', trusted: true });
  // 65 gitlinks with a cap of 64: an error the index itself causes.
  writeRepo(root, Array.from({ length: 65 }, (_, i) => `m${String(i).padStart(2, '0')}`));
  const many = gitlinks.submoduleSet(root, { memory: null, max: 64 });
  assert.equal(many.error.trusted, true);
  assert.match(many.error.reason, /more than 64 submodules/);
  // Only .gitmodules over the cap: an error that .gitmodules causes (trusted: false).
  writeRepo(root, ['one']);
  fs.writeFileSync(path.join(root, '.gitmodules'), Array.from({ length: 70 }, (_, i) => `[submodule "s${i}"]\n\tpath = s${i}\n`).join(''));
  const listed = gitlinks.submoduleSet(root, { memory: null, max: 64 });
  assert.equal(listed.error.trusted, false);
  assert.equal(listed.paths.length, 71, 'nothing dropped');
  // A gitlink path that cannot be handed on (a control character): an error, not left out.
  writeRepo(root, ['ok', 'bad\nname']);
  fs.rmSync(path.join(root, '.gitmodules'));
  const odd = gitlinks.submoduleSet(root, { memory: null });
  assert.equal(odd.error.trusted, true);
  assert.deepEqual(odd.paths, ['ok']);
});

// ---- the Linux sandbox: the same source of truth ----------------------------------------------

function linuxFixture(t) {
  const base = path.join(__dirname, '..', '.cache');
  fs.mkdirSync(base, { recursive: true });
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'gitlinks-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'code', 'app');
  fs.mkdirSync(path.join(project, '.scalemax'), { recursive: true });
  fs.writeFileSync(path.join(project, '.scalemax', 'settings.json'), '{}');
  return { home, project, appData: path.join(home, '.config', 'app') };
}
// The Linux sandbox plan is built from POSIX paths and never runs on Windows.
const posixPlan = { skip: process.platform === 'win32' && 'the Linux sandbox plan is built from POSIX paths; it runs only on Linux' };
const linuxPlan = (options) => sandbox.linuxPlan(['true'], { env: {}, uid: 4242, gid: 4242, ...options });

test('A (Linux sandbox): with .gitmodules removed, the index\'s gitlink still gets its placeholder; never fewer; an unreadable index refuses', posixPlan, (t) => {
  const { home, project, appData } = linuxFixture(t);
  writeRepo(project, ['vendor/lib']);
  fs.writeFileSync(path.join(project, '.gitmodules'), '[submodule "lib"]\n\tpath = vendor/lib\n[submodule "doc"]\n\tpath = docs/theme\n');
  fs.mkdirSync(path.join(project, 'docs'));
  const submoduleMemory = gitlinks.createMemory();
  const first = linuxPlan({ project, home, appData, submoduleMemory });
  assert.deepEqual(first.placeholders, [path.join(project, 'vendor'), path.join(project, 'docs', 'theme')]);
  // The scenario: .gitmodules moved away by a command.
  fs.rmSync(path.join(project, '.gitmodules'));
  const fresh = linuxPlan({ project, home, appData, submoduleMemory: gitlinks.createMemory() });
  assert.deepEqual(fresh.placeholders, [path.join(project, 'vendor')], 'the index alone keeps vendor/lib protected');
  // Round 5: the index's gitlinks are never fewer in a session (the index changed on this
  // computer); .gitmodules is taken as it is now.
  writeRepo(project, []);
  const again = linuxPlan({ project, home, appData, submoduleMemory });
  assert.deepEqual(again.placeholders, [path.join(project, 'vendor')], 'never fewer gitlinks in a session');
  for (const placeholder of again.placeholders) {
    const at = again.args.indexOf(placeholder);
    assert.deepEqual(again.args.slice(at - 1, at + 3), ['--tmpfs', placeholder, '--remount-ro', placeholder]);
  }
  // An index the sandbox cannot read: not run, as when its Git search cannot finish.
  writeRepo(project, ['vendor/lib'], { extensions: [{ signature: 'link', data: Buffer.alloc(20) }] });
  assert.throws(() => linuxPlan({ project, home, appData, submoduleMemory: gitlinks.createMemory() }), (error) => {
    assert.equal(error.code, 'SANDBOX_SUBMODULES');
    assert.match(error.message, /split index/);
    assert.match(error.message, /sandbox: false/);
    return true;
  });
  // More than its cap: refused, not cut.
  writeRepo(project, Array.from({ length: sandbox.LINUX_SUBMODULES + 1 }, (_, i) => `m${String(i).padStart(3, '0')}`));
  assert.throws(() => linuxPlan({ project, home, appData, submoduleMemory: gitlinks.createMemory() }), { code: 'SANDBOX_SUBMODULES' });
});

// ---- round 5 ------------------------------------------------------------------------------------

test('round 5 / 1: a refusal from too many .gitmodules entries clears as soon as they are removed (set and Linux sandbox)', (t) => {
  const { home, project, appData } = linuxFixture(t);
  writeRepo(project, ['vendor/lib']);
  const memory = gitlinks.createMemory();
  const many = Array.from({ length: 300 }, (_, i) => `[submodule "s${i}"]\n\tpath = s${i}\n`).join('');
  fs.writeFileSync(path.join(project, '.gitmodules'), many);
  assert.equal(gitlinks.submoduleSet(project, { memory, max: 64 }).error.trusted, false);
  assert.throws(() => linuxPlan({ project, home, appData, submoduleMemory: memory }), { code: 'SANDBOX_SUBMODULES' });
  fs.writeFileSync(path.join(project, '.gitmodules'), '[submodule "lib"]\n\tpath = vendor/lib\n');
  assert.deepEqual(gitlinks.submoduleSet(project, { memory, max: 64 }), { paths: ['vendor/lib'], trusted: ['vendor/lib'], error: null });
  assert.deepEqual(linuxPlan({ project, home, appData, submoduleMemory: memory }).placeholders, [path.join(project, 'vendor')], 'sandboxed commands run again');
});

test('round 5 / 3: a gitlink name that is not valid UTF-8 cannot be parsed (it would not be the real path)', () => {
  const index = buildIndex([{ path: 'ok', mode: GITLINK }]);
  // Replace the name "ok" by the bytes 0x6f 0xff (same length), and fix the checksum.
  const at = index.indexOf(Buffer.from('ok\0'));
  const body = Buffer.from(index.subarray(0, index.length - 20));
  body[at + 1] = 0xff;
  const bad = Buffer.concat([body, require('node:crypto').createHash('sha1').update(body).digest()]);
  const result = gitlinks.parseIndex(bad);
  assert.equal(result.ok, false);
  assert.match(result.reason, /not valid UTF-8/);
  assert.deepEqual(gitlinks.parseIndex(buildIndex([{ path: 'vendor/libé', mode: GITLINK }])).gitlinks, ['vendor/libé'], 'valid UTF-8 is kept as it is');
});

test('round 5 / 4: the id size comes from the repository\'s extensions.objectformat; unknown fails closed', (t) => {
  const root = temp(t);
  writeRepo(root, ['vendor/lib'], { hash: 'sha256', skipHash: true });
  assert.deepEqual(gitlinks.objectFormat(path.join(root, '.git')), { size: 32 });
  assert.deepEqual(gitlinks.submoduleSet(root, { memory: null }).paths, ['vendor/lib']);
  // An index whose checksum is all zeros parses either way; with the config saying SHA-1 the
  // 32-byte entries do not fit, and nothing is guessed.
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
  assert.equal(gitlinks.submoduleSet(root, { memory: null }).error.trusted, true);
  fs.writeFileSync(path.join(root, '.git', 'config'), '[extensions] objectFormat = "SHA256" ; comment\n');
  assert.deepEqual(gitlinks.objectFormat(path.join(root, '.git')), { size: 32 });
  fs.writeFileSync(path.join(root, '.git', 'config'), '[extensions]\n\tobjectformat = blake3\n');
  const unknown = gitlinks.submoduleSet(root, { memory: null });
  assert.equal(unknown.error.trusted, true);
  assert.match(unknown.error.reason, /object format "blake3"/);
  fs.rmSync(path.join(root, '.git', 'config'));
  assert.match(gitlinks.submoduleSet(root, { memory: null }).error.reason, /config cannot be read/);
  // A worktree's object format is its commondir's.
  const admin = path.join(root, 'main-git', 'worktrees', 'w');
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(admin, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(root, 'main-git', 'config'), '[extensions]\n\tobjectformat = sha256\n');
  assert.deepEqual(gitlinks.objectFormat(admin), { size: 32 });
});

test('round 5 / 5: a path only .gitmodules names is never read as a repository (its .git file is the command\'s)', (t) => {
  const root = temp(t);
  const elsewhere = temp(t, 'sm-gl-else-');
  writeRepo(root, []);
  // An index elsewhere on this computer that would add paths, and one that cannot be parsed.
  fs.mkdirSync(path.join(elsewhere, 'g'));
  fs.writeFileSync(path.join(elsewhere, 'g', 'config'), '');
  fs.writeFileSync(path.join(elsewhere, 'g', 'index'), buildIndex([{ path: 'planted', mode: GITLINK }], { version: 9 }));
  fs.writeFileSync(path.join(root, '.gitmodules'), '[submodule "x"]\n\tpath = x\n');
  fs.mkdirSync(path.join(root, 'x'));
  fs.writeFileSync(path.join(root, 'x', '.git'), `gitdir: ${path.join(elsewhere, 'g')}\n`);
  assert.deepEqual(gitlinks.submoduleSet(root, { memory: null }), { paths: ['x'], trusted: [], error: null });
});
