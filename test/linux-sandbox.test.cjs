'use strict';
// The Linux sandbox (bubblewrap, lib/sandbox.cjs linuxArgs). The argument builder and the probe
// are tested everywhere: a small model of bwrap's mounts says what a path inside the sandbox ends
// up as (writable, read-only, hidden), so the policy is checked without running bwrap. The live
// tests run only on Linux where bwrap works (sandbox.available()). The guard
// (lib/sandbox-guard.cjs) is tested here too.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const sandbox = require('../lib/sandbox.cjs');
const { guard } = require('../lib/sandbox-guard.cjs');
const { commandLine, shellArgv, ttySupported, LINUX_TTY_WRAPPER } = require('../lib/commands.cjs');

const linuxSandbox = { skip: !(process.platform === 'linux' && sandbox.available()) && 'needs Linux with a working bubblewrap' };
// The plan is made of POSIX paths (bwrap's mounts, the model's '/' prefixes): on Windows the
// fixture's paths are not what it is built for, and it never runs there.
const posixPlan = { skip: process.platform === 'win32' && 'the Linux sandbox plan is built from POSIX paths; it runs only on Linux' };
const TMP = fs.realpathSync.native(os.tmpdir());
// The fixtures live in the temporary folder, which commands may write (on macOS it is not /tmp).
const ENV = { TMPDIR: TMP };

function folder(t, prefix = 'sm-bwrap-', parent = TMP) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const within = (child, parent) => child === parent || child.startsWith(`${parent}/`);
const write = (file, text = 'x\n') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/**
 * What bwrap's mounts make of `target` inside the sandbox: 'rw', 'ro', 'hidden' (an empty or
 * closed folder, or /dev/null) or 'none' (outside every mount). A later mount covers everything
 * mounted under it before; the deepest mount over a path decides. `options` holds the options
 * without mounts, `env` what --setenv sets.
 */
function model(args) {
  let mounts = [];
  const add = (dest, mode) => {
    mounts = mounts.filter((mount) => !(mount.dest === dest || mount.dest.startsWith(`${dest === '/' ? '' : dest}/`)));
    mounts.push({ dest, mode });
  };
  const options = [];
  const env = {};
  let i = 0;
  const flags = new Set(['--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--unshare-user']);
  for (; i < args.length; i += 1) {
    const arg = args[i];
    if (flags.has(arg)) { options.push(arg); continue; }
    if (arg === '--uid' || arg === '--gid' || arg === '--cap-drop') { options.push(arg, args[i + 1]); i += 1; continue; }
    if (arg === '--setenv') { env[args[i + 1]] = args[i + 2]; i += 2; continue; }
    if (arg === '--ro-bind') { add(args[i + 2], args[i + 1] === '/dev/null' ? 'hidden' : 'ro'); i += 2; continue; }
    if (arg === '--bind') { add(args[i + 2], 'rw'); i += 2; continue; }
    if (arg === '--tmpfs') { add(args[i + 1], 'hidden'); i += 1; continue; }
    if (arg === '--dev' || arg === '--proc') { add(args[i + 1], 'rw'); i += 1; continue; }
    if (arg === '--chmod') { i += 2; continue; }
    if (arg === '--remount-ro') { i += 1; continue; }
    if (arg === '--chdir') { i += 1; continue; }
    break;
  }
  const command = args.slice(i);
  return {
    command,
    options,
    env,
    /** The source bound at `dest`, for --bind SRC DEST. */
    source(dest) {
      for (let j = args.length - 1; j >= 0; j -= 1) if (args[j] === '--bind' && args[j + 2] === dest) return args[j + 1];
      return null;
    },
    mode(target) {
      let best = null;
      for (const mount of mounts) {
        const covers = mount.dest === '/' || target === mount.dest || target.startsWith(`${mount.dest}/`);
        if (covers && (!best || mount.dest.length > best.dest.length)) best = mount;
      }
      return best ? best.mode : 'none';
    },
  };
}

/**
 * A home folder, app data and a project with the things the policy is about. Not in a temporary
 * folder, which commands may write (the repository's ignored .cache folder instead).
 */
function fixture(t) {
  const parent = path.join(__dirname, '..', '.cache');
  fs.mkdirSync(parent, { recursive: true });
  const base = folder(t, 'linux-sandbox-', parent);
  const home = path.join(base, 'home');
  const appData = path.join(home, '.config', 'ScaleMax IDE');
  const project = path.join(home, 'code', 'app');
  write(path.join(home, '.ssh', 'id_ed25519'));
  write(path.join(home, '.git-credentials'));
  write(path.join(home, '.config', 'gh', 'hosts.yml'));
  write(path.join(home, '.local', 'share', 'keyrings', 'login.keyring'));
  write(path.join(home, '.mozilla', 'firefox', 'cookies.sqlite'));
  write(path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox', 'cookies.sqlite'));
  write(path.join(home, 'snap', 'chromium', 'common', 'chromium', 'Default', 'Cookies'));
  write(path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox', 'cookies.sqlite'));
  write(path.join(home, '.bash_history'));
  write(path.join(home, '.cargo', 'bin', 'cargo'));
  write(path.join(home, '.cargo', 'registry', 'index'));
  write(path.join(home, '.gradle', 'init.d', 'x.gradle'));
  write(path.join(home, '.bashrc'));
  write(path.join(appData, 'state.json'), 'secret');
  write(path.join(project, 'src', 'app.js'));
  write(path.join(project, '.git', 'config'));
  write(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, '.git', 'objects', 'info', 'packs'));
  write(path.join(project, '.git', 'hooks', 'pre-commit'));
  write(path.join(project, '.git', 'modules', 'sub', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, '.git', 'modules', 'sub', 'config'));
  write(path.join(project, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  write(path.join(project, '.git', 'worktrees', 'wt', 'gitdir'));
  write(path.join(project, 'vendor', 'lib', '.git', 'config'));
  write(path.join(project, 'vendor', 'lib', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, 'vendor', 'lib', '.git', 'hooks', 'pre-commit'));
  write(path.join(project, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
  write(path.join(project, '.scalemax', 'settings.json'), '{}');
  write(path.join(project, 'node_modules', 'dep', '.git', 'config'));
  return { base, home, appData, project };
}

const plan = (options) => sandbox.linuxPlan(['true'], { env: ENV, uid: 4242, gid: 4242, ...options });

test('the Linux sandbox: namespaces, a session of its own, the whole disk read-only, the command last', posixPlan, (t) => {
  const { home, appData, project } = fixture(t);
  const online = sandbox.linuxArgs(['/bin/bash', '-c', 'echo hi'], { project, home, appData, env: ENV, uid: 4242 });
  assert.deepEqual(online.slice(0, 4), ['--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc']);
  assert.equal(online.includes('--unshare-net'), false, 'the network is shared when it is on');
  assert.deepEqual(online.slice(4, 11), ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']);
  assert.deepEqual(online.slice(-5), ['--chdir', project, '/bin/bash', '-c', 'echo hi']);
  assert.deepEqual(model(online).command, ['/bin/bash', '-c', 'echo hi'], 'every option comes before the command');
  const offline = sandbox.linuxArgs(['true'], { project, home, appData, network: false, env: ENV, uid: 4242 });
  assert.ok(offline.slice(0, 5).includes('--unshare-net'), 'network off is a network namespace of its own');
  // Paths are arguments of their own: a folder name cannot add an option.
  const odd = path.join(path.dirname(project), '--bind odd');
  fs.mkdirSync(odd);
  const oddArgs = sandbox.linuxArgs(['true'], { project: odd, home, appData, env: ENV, uid: 4242 });
  assert.equal(oddArgs[oddArgs.indexOf(odd) - 1], '--bind');
  assert.equal(model(oddArgs).mode(path.join(odd, 'file')), 'rw');
  assert.throws(() => sandbox.linuxArgs(['true'], { project: 'relative', home, appData }), /absolute project/);
  assert.throws(() => sandbox.wrap(['true'], { project, home, appData: 'x', platform: 'linux' }), /absolute appData/);
});

test('the Linux sandbox: writes in the project, its private temp folders and caches; secrets and app data closed', posixPlan, (t) => {
  const { home, appData, project } = fixture(t);
  const args = sandbox.linuxArgs(['true'], { project, home, appData, env: ENV, uid: 4242 });
  const box = model(args);
  // Writable: the project, a private /tmp and /var/tmp, package caches (made when missing).
  assert.equal(box.mode(path.join(project, 'src', 'app.js')), 'rw');
  assert.equal(box.mode(path.join(home, '.cargo', 'registry', 'index')), 'rw');
  assert.ok(fs.existsSync(path.join(home, '.cache')) && fs.existsSync(path.join(home, '.npm')), 'the usual caches exist before the command');
  assert.equal(box.mode(path.join(home, '.npm', '_cacache')), 'rw');
  assert.equal(box.mode(path.join(home, '.cache', 'pip')), 'rw');
  // Read-only: the rest of the disk and home, and programs and build init next to the caches.
  assert.equal(box.mode('/etc/passwd'), 'ro');
  assert.equal(box.mode(path.join(home, '.bashrc')), 'ro');
  assert.equal(box.mode(path.join(home, '.cargo', 'bin', 'cargo')), 'ro');
  assert.equal(box.mode(path.join(home, '.cargo', 'config.toml')), 'ro', 'a file that does not exist yet cannot be made either');
  assert.equal(box.mode(path.join(home, '.gradle', 'init.d', 'x.gradle')), 'ro');
  // Hidden: credential stores, histories, keyrings, browsers (also snap and Flatpak ones), ScaleMax's data.
  for (const secret of ['.ssh/id_ed25519', '.git-credentials', '.config/gh/hosts.yml', '.local/share/keyrings/login.keyring',
    '.mozilla/firefox/cookies.sqlite', '.bash_history', 'snap/firefox/common/.mozilla/firefox/cookies.sqlite',
    'snap/chromium/common/chromium/Default/Cookies', '.var/app/org.mozilla.firefox/.mozilla/firefox/cookies.sqlite']) {
    assert.equal(box.mode(path.join(home, secret)), 'hidden', secret);
  }
  assert.equal(box.mode(path.join(appData, 'state.json')), 'hidden');
  // A closed folder cannot be listed (so the command hears "Permission denied"), nor opened again.
  const at = args.indexOf(path.join(home, '.ssh'));
  assert.deepEqual(args.slice(at - 1, at + 6), ['--tmpfs', path.join(home, '.ssh'), '--chmod', '0000', path.join(home, '.ssh'), '--remount-ro', path.join(home, '.ssh')]);
  assert.equal(args[args.indexOf(path.join(home, '.git-credentials')) - 1], '/dev/null');
  // Only what exists is mounted: no mount points are made in the home folder.
  assert.equal(args.includes(path.join(home, '.aws')), false);
});

test('the Linux sandbox: /tmp and /var/tmp are the project\'s own, so the user\'s sockets there are out of reach', posixPlan, (t) => {
  const { home, appData, project } = fixture(t);
  const args = sandbox.linuxArgs(['true'], { project, home, appData, env: ENV, uid: 4242 });
  const box = model(args);
  // tmux, emacs, SSH agents and ControlMaster, X: whatever the user has in /tmp is not there.
  const tmp = box.source('/tmp');
  const varTmp = box.source('/var/tmp');
  assert.ok(tmp && within(tmp, path.join(fs.realpathSync.native(appData), 'sandbox-tmp')), tmp);
  assert.ok(varTmp && varTmp !== tmp && within(varTmp, path.join(fs.realpathSync.native(appData), 'sandbox-tmp')));
  assert.ok(fs.statSync(tmp).isDirectory() && (fs.statSync(tmp).mode & 0o077) === 0, 'private to the user');
  assert.equal(args.filter((arg, index) => arg === '--bind' && args[index + 2] === '/tmp').length, 1);
  assert.deepEqual([box.mode('/tmp/tmux-1000/default'), box.mode('/tmp/emacs1000/server'), box.mode('/tmp/.X11-unix/X0')], ['rw', 'rw', 'rw'], 'the private folder, not the real one');
  assert.equal(box.env.TMPDIR, '/tmp');
  // The same folder for every command of this project, another for another project.
  assert.equal(model(sandbox.linuxArgs(['true'], { project, home, appData, env: ENV, uid: 4242 })).source('/tmp'), tmp);
  const other = path.join(home, 'code', 'other');
  fs.mkdirSync(other, { recursive: true });
  assert.notEqual(model(sandbox.linuxArgs(['true'], { project: other, home, appData, env: ENV, uid: 4242 })).source('/tmp'), tmp);
  // A project in /tmp is bound on top of the private folder, at its own path.
  const inTmp = folder(t, 'sm-bwrap-intmp-', '/tmp');
  assert.equal(model(sandbox.linuxArgs(['true'], { project: inTmp, home, appData, env: ENV, uid: 4242 })).mode(path.join(inTmp, 'x')), 'rw');
});

test('the Linux sandbox: Git folders are read-only as a whole; missing .git and .scalemax get placeholders', posixPlan, (t) => {
  const { home, appData, project } = fixture(t);
  const made = plan({ project, home, appData });
  const box = model(made.args);
  for (const target of ['.git/hooks/pre-commit', '.git/config', '.git/config.worktree', '.git/commondir', '.git/objects/info/packs',
    '.git/refs/heads/main', '.git/index', '.git/modules/sub/config', '.git/worktrees/wt/commondir',
    'vendor/lib/.git/config', 'vendor/lib/.git/commondir', 'vendor/lib/.git/hooks/pre-commit', 'sub/.git', '.scalemax/settings.json']) {
    assert.equal(box.mode(path.join(project, target)), 'ro', target);
  }
  const gitDir = path.join(project, '.git');
  assert.ok(made.args.some((arg, index) => arg === '--ro-bind' && made.args[index + 1] === gitDir && made.args[index + 2] === gitDir), 'bound read-only onto itself, whole');
  assert.equal(made.args.some((arg, index) => arg === '--bind' && made.args[index + 2] === gitDir), false, 'never writable');
  assert.deepEqual(made.placeholders, [], 'nothing to hold in place when .git and the settings exist');
  assert.equal(box.mode(path.join(project, '.scalemax', 'SCALEMAX.md')), 'rw', 'the rest of .scalemax stays writable');
  // node_modules is not searched (large, and Git dependencies there are not the user's repositories).
  assert.equal(box.mode(path.join(project, 'node_modules', 'dep', '.git', 'config')), 'rw');

  // No .git yet, no .scalemax yet: read-only placeholders, so `git init` and new hooks settings fail.
  const bare = path.join(home, 'code', 'bare');
  write(path.join(bare, 'index.html'));
  const empty = plan({ project: bare, home, appData });
  assert.deepEqual(empty.placeholders, [path.join(bare, '.git'), path.join(bare, '.scalemax')]);
  for (const placeholder of empty.placeholders) {
    const at = empty.args.indexOf(placeholder);
    assert.deepEqual(empty.args.slice(at - 1, at + 3), ['--tmpfs', placeholder, '--remount-ro', placeholder], placeholder);
  }
  assert.equal(fs.existsSync(path.join(bare, '.git')), false, 'nothing is made on disk before bwrap runs');
  // .scalemax without settings: an empty read-only file.
  fs.mkdirSync(path.join(bare, '.scalemax'));
  const noSettings = plan({ project: bare, home, appData });
  const settings = path.join(bare, '.scalemax', 'settings.json');
  assert.deepEqual(noSettings.placeholders, [path.join(bare, '.git'), settings]);
  assert.deepEqual(noSettings.args.slice(noSettings.args.indexOf(settings) - 2, noSettings.args.indexOf(settings) + 1), ['--ro-bind', '/dev/null', settings]);
  // A linked .git keeps its target read-only.
  const linked = path.join(home, 'code', 'linked');
  write(path.join(linked, 'realgit', 'HEAD'));
  fs.symlinkSync('realgit', path.join(linked, '.git'));
  assert.equal(model(plan({ project: linked, home, appData }).args).mode(path.join(linked, 'realgit', 'hooks', 'pre-commit')), 'ro');
});

test('the Linux sandbox: a folder too large to check for Git folders is refused, not half protected', (t) => {
  const { home, appData } = fixture(t);
  const deep = path.join(home, 'code', 'deep');
  const levels = Array.from({ length: sandbox.GIT_SEARCH.depth + 2 }, (_, index) => `d${index}`);
  write(path.join(deep, ...levels, '.git', 'config'));
  assert.throws(() => plan({ project: deep, home, appData }), (error) => {
    assert.equal(error.code, 'SANDBOX_TOO_LARGE');
    assert.match(error.message, /sandbox: false/);
    return true;
  });
  assert.equal(sandbox.scanGit(deep).complete, false);
  const { stamps, entries, complete } = sandbox.scanGit(path.join(deep, ...levels.slice(0, 3)));
  assert.equal(complete, true);
  assert.equal(entries.length, 1);
  assert.ok(stamps.has(path.join(deep, ...levels, '.git')));
});

test('the Linux sandbox: a task worktree in the app data folder, and the main checkout\'s Git folder', posixPlan, (t) => {
  const { home, appData, project } = fixture(t);
  const worktree = path.join(appData, 'worktrees', 'app-task-1');
  write(path.join(worktree, 'src', 'app.js'));
  write(path.join(project, '.git', 'worktrees', 'app-task-1', 'commondir'), '../..\n');
  write(path.join(worktree, '.git'), `gitdir: ${path.join(project, '.git', 'worktrees', 'app-task-1')}\n`);
  write(path.join(appData, 'worktrees', 'other-task', 'file.txt'));
  const args = sandbox.linuxArgs(['true'], { project: worktree, home, appData, env: ENV, uid: 4242 });
  const box = model(args);
  assert.equal(box.mode(path.join(worktree, 'src', 'app.js')), 'rw');
  assert.equal(box.mode(path.join(worktree, '.git')), 'ro', 'the .git file cannot be redirected');
  assert.equal(box.mode(path.join(appData, 'state.json')), 'hidden');
  assert.equal(box.mode(path.join(appData, 'worktrees', 'other-task', 'file.txt')), 'hidden');
  assert.equal(box.mode(path.join(project, '.git', 'refs', 'heads', 'sneaky')), 'ro', 'the main checkout\'s history is read-only');
  assert.equal(box.mode(path.join(project, '.git', 'worktrees', 'app-task-1', 'commondir')), 'ro');
  // The app data is an empty folder there, not a closed one: the worktree must be reachable.
  const at = args.lastIndexOf(fs.realpathSync.native(appData));
  assert.equal(args[at - 1], '--tmpfs');
  assert.notEqual(args[at + 1], '--chmod');
  // Elsewhere the main checkout in a writable place is read-only too (a worktree in /tmp).
  const main = folder(t, 'sm-bwrap-main-', '/tmp');
  const other = folder(t, 'sm-bwrap-wt-', '/tmp');
  write(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  write(path.join(other, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
  const tmpBox = model(sandbox.linuxArgs(['true'], { project: other, home, appData, env: ENV, uid: 4242 }));
  assert.equal(tmpBox.mode(path.join(main, '.git', 'hooks', 'post-checkout')), 'ro');
});

test('the Linux sandbox: the project as the home folder keeps secrets, programs and app data closed', posixPlan, (t) => {
  const { home, appData } = fixture(t);
  const box = model(sandbox.linuxArgs(['true'], { project: home, home, appData, env: ENV, uid: 4242 }));
  assert.equal(box.mode(path.join(home, 'notes.txt')), 'rw');
  assert.equal(box.mode(path.join(home, '.ssh', 'id_ed25519')), 'hidden');
  assert.equal(box.mode(path.join(appData, 'state.json')), 'hidden');
  assert.equal(box.mode(path.join(home, '.cargo', 'bin', 'cargo')), 'ro');
  assert.equal(box.mode(path.join(home, '.gradle', 'init.d', 'x.gradle')), 'ro');
});

// Final review F4 C1: a sandboxed command could make a .git link (or a .git file, or a linked
// settings file) that named a closed place, and the next command's read-only bind of it opened
// that place again. These check bwrap's argument list only; what bwrap really mounts is shown by
// the live tests below, on a Linux machine with a working bubblewrap.
test('F4 C1: no .git link, gitdir or linked settings file a command makes can open a closed place again', posixPlan, (t) => {
  const { home, appData, project } = fixture(t);
  const realHome = fs.realpathSync.native(home);
  const ssh = path.join(realHome, '.ssh');
  const data = fs.realpathSync.native(appData);
  const refused = (options) => assert.throws(() => plan(options), (error) => error.code === 'SANDBOX_GIT_LINK' && /sandbox: false/.test(error.message));
  const opens = (args, place) => args.some((arg, index) => (arg === '--ro-bind' || arg === '--bind') && args[index + 1] !== '/dev/null'
    && args[index + 2] && (within(args[index + 2], place) || within(place, args[index + 2])) && args[index + 2] !== project && args[index + 2] !== realHome && args[index + 2] !== '/');
  // A .git link in a subfolder to ~/.ssh, and the project's own .git link to the app data: refused.
  fs.mkdirSync(path.join(project, 'x'));
  fs.symlinkSync(ssh, path.join(project, 'x', '.git'));
  refused({ project, home, appData });
  fs.unlinkSync(path.join(project, 'x', '.git'));
  const other = path.join(home, 'code', 'other');
  write(path.join(other, 'README'));
  fs.symlinkSync(data, path.join(other, '.git'));
  refused({ project: other, home, appData });
  fs.unlinkSync(path.join(other, '.git'));
  // The project is the home folder: a link to ~/.ssh is inside it, and still refused.
  fs.symlinkSync('../.ssh', path.join(project, 'x', '.git'));
  refused({ project: home, home, appData });
  fs.unlinkSync(path.join(project, 'x', '.git'));
  // A .git file whose gitdir names ~/.ssh (outside) or, from the home folder, ../../.ssh and the app
  // data (inside it): nothing of them is bound, and they stay hidden.
  write(path.join(project, 'y', '.git'), `gitdir: ${ssh}\n`);
  write(path.join(project, 'z', '.git'), `gitdir: ${data}\n`);
  for (const root of [project, home]) {
    const { args } = plan({ project: root, home, appData });
    assert.equal(opens(args, ssh), false, `${root}: no bind reaches ~/.ssh`);
    assert.equal(opens(args, data), false, `${root}: no bind reaches the app data`);
    const box = model(args);
    assert.equal(box.mode(path.join(ssh, 'id_ed25519')), 'hidden', root);
    assert.equal(box.mode(path.join(data, 'state.json')), 'hidden', root);
  }
  // A real Git folder inside a closed place (the project is the home folder): hidden, not bound.
  write(path.join(ssh, '.git', 'config'));
  const inside = plan({ project: home, home, appData });
  assert.equal(opens(inside.args, ssh), false);
  assert.equal(model(inside.args).mode(path.join(ssh, '.git', 'config')), 'hidden');
  // A linked settings file, or a linked .scalemax, leading out of the project: refused.
  fs.rmSync(path.join(project, '.scalemax', 'settings.json'));
  fs.symlinkSync(path.join(realHome, '.git-credentials'), path.join(project, '.scalemax', 'settings.json'));
  refused({ project, home, appData });
  fs.rmSync(path.join(project, '.scalemax'), { recursive: true });
  fs.symlinkSync(ssh, path.join(project, '.scalemax'));
  refused({ project, home, appData });
  // Defence in depth: every hide of a closed place comes after every bind of the project's.
  fs.unlinkSync(path.join(project, '.scalemax'));
  const { args } = plan({ project: home, home, appData });
  const lastBind = args.reduce((last, arg, index) => ((arg === '--bind' || (arg === '--ro-bind' && args[index + 1] !== '/dev/null')) && index > 6 ? index : last), -1);
  for (const place of [ssh, data]) assert.ok(args.lastIndexOf(place) > lastBind && args[args.indexOf(place) - 1] === '--tmpfs', place);
  // A .git link inside the project to a real folder of it still keeps that folder read-only.
  write(path.join(project, 'realgit', 'HEAD'));
  fs.symlinkSync('../realgit', path.join(project, 'x', '.git'));
  assert.equal(model(plan({ project, home, appData }).args).mode(path.join(project, 'realgit', 'hooks', 'pre-commit')), 'ro');
});

test('the Linux sandbox: caches that lead to the home folder or to code-running config are not opened', (t) => {
  const { home, appData, project } = fixture(t);
  fs.symlinkSync(home, path.join(home, '.pnpm-store'));
  fs.symlinkSync('/', path.join(home, '.expo'));
  fs.mkdirSync(path.join(home, '.gradle'), { recursive: true });
  fs.symlinkSync(path.join(home, '.gradle'), path.join(home, '.gradle', 'caches'));
  const args = sandbox.linuxArgs(['true'], { project, home, appData, env: ENV, uid: 4242 });
  const box = model(args);
  assert.equal(box.mode(path.join(home, '.bashrc')), 'ro', 'a link to the home folder opens nothing');
  assert.equal(args.filter((arg, index) => arg === '--bind' && args[index + 1] === '/').length, 0);
  assert.equal(box.mode(path.join(home, '.gradle', 'init.gradle')), 'ro', 'a cache linked to its parent opens no init script');
  assert.equal(box.mode(path.join(home, '.gradle', 'init.d', 'x.gradle')), 'ro');
});

test('the Linux sandbox: the runtime folder, screen, the SSH agent, X and Wayland sockets and the session bus are closed', posixPlan, (t) => {
  const { base, home, appData, project } = fixture(t);
  const sockets = path.join(base, 'sockets');
  const agent = path.join(sockets, 'agent.sock');
  const bus = path.join(sockets, 'dbus-abc');
  const xauth = path.join(sockets, 'xauth_AbCd');
  const wayland = path.join(sockets, 'wayland-0');
  const runtime = path.join(base, 'runtime');
  for (const file of [agent, bus, xauth, wayland]) write(file);
  fs.mkdirSync(runtime);
  const env = { ...ENV, SSH_AUTH_SOCK: agent, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus},guid=1`, XAUTHORITY: xauth, WAYLAND_DISPLAY: wayland, XDG_RUNTIME_DIR: runtime };
  const box = model(sandbox.linuxArgs(['true'], { project, home, appData, env, uid: 4242 }));
  for (const file of [agent, bus, xauth, wayland, path.join(runtime, 'bus')]) assert.equal(box.mode(file), 'hidden', file);
  // A runtime folder outside /run is closed too, unless it is the home folder (or holds it).
  const homeRuntime = model(sandbox.linuxArgs(['true'], { project, home, appData, env: { ...ENV, XDG_RUNTIME_DIR: home }, uid: 4242 }));
  assert.equal(homeRuntime.mode(path.join(home, '.bashrc')), 'ro');
  assert.ok(sandbox.LINUX_SESSION_DIRS.includes('/run/screen'));
});

test('the Linux sandbox: with abstract desktop sockets the network is always unshared, and given back by pasta', (t) => {
  const { home, appData, project } = fixture(t);
  const x11 = 'Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 25424 @/tmp/.X11-unix/X0\n0000000000000000: 00000002 00000000 00010000 0001 01 25425 /tmp/.X11-unix/X0\n';
  assert.equal(sandbox.desktopSockets({ readFile: () => x11, env: {} }), true);
  assert.equal(sandbox.desktopSockets({ readFile: () => x11.replace(/@\/tmp\/\.X11-unix\/X0/, '@/org/freedesktop/systemd1/notify'), env: {} }), false);
  assert.equal(sandbox.desktopSockets({ readFile: () => '', env: { DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/tmp/dbus-XyZ,guid=1' } }), true);
  assert.equal(sandbox.desktopSockets({ readFile: () => { throw new Error('no /proc'); }, env: {} }), false);
  const options = { project, home, appData, env: ENV, uid: 4242, gid: 4343, bwrap: '/usr/bin/bwrap' };
  // No desktop sockets: the network is shared as asked.
  const shared = sandbox.linuxWrap(['true'], { ...options, network: true, desktop: false, pasta: null });
  assert.equal(shared.network, 'host');
  assert.equal(shared.file, '/usr/bin/bwrap');
  assert.equal(model(shared.args).options.includes('--unshare-net'), false);
  // Desktop sockets and no pasta: unshared although the network was asked for.
  const closed = sandbox.linuxWrap(['true'], { ...options, network: true, desktop: true, pasta: null });
  assert.equal(closed.network, 'closed');
  assert.ok(model(closed.args).options.includes('--unshare-net'));
  // Desktop sockets and pasta: bwrap runs in pasta's network namespace, with a user namespace of
  // its own (the real ids, no capabilities) because the user is root in pasta's.
  const pasta = sandbox.linuxWrap(['true'], { ...options, network: true, desktop: true, pasta: '/usr/bin/pasta' });
  assert.equal(pasta.network, 'pasta');
  assert.equal(pasta.file, '/usr/bin/pasta');
  assert.deepEqual(pasta.args.slice(0, sandbox.PASTA_ARGS.length + 1), [...sandbox.PASTA_ARGS, '/usr/bin/bwrap']);
  assert.ok(sandbox.PASTA_ARGS.includes('--config-net'));
  const inside = model(pasta.args.slice(sandbox.PASTA_ARGS.length + 1));
  assert.equal(inside.options.includes('--unshare-net'), false, 'pasta\'s namespace is the network');
  assert.deepEqual(inside.options.slice(inside.options.indexOf('--unshare-user')), ['--unshare-user', '--uid', '4242', '--gid', '4343', '--cap-drop', 'ALL']);
  // Network off stays off.
  assert.equal(sandbox.linuxWrap(['true'], { ...options, network: false, desktop: true, pasta: '/usr/bin/pasta' }).network, 'off');
  // The policy and Preferences hear why.
  const ok = () => ({ available: true, pasta: null });
  const without = sandbox.status({ platform: 'linux', probe: ok, desktop: true });
  assert.equal(without.available, true);
  assert.equal(without.network.available, false);
  assert.match(without.network.reason, /passt/);
  assert.equal(sandbox.status({ platform: 'linux', probe: () => ({ available: true, pasta: '/usr/bin/pasta' }), desktop: true }).network.available, true);
  assert.equal(sandbox.status({ platform: 'linux', probe: ok, desktop: false }).network.available, true);
});

test('the Linux sandbox policy matches the macOS one', () => {
  for (const secret of ['.ssh', '.aws', '.gnupg', '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh', '.config/gcloud',
    '.azure', '.kube', '.docker/config.json', '.codex', '.claude', '.gemini', '.bash_history', '.zsh_history',
    '.local/share/keyrings', '.mozilla', '.config/google-chrome', '.config/chromium', '.Xauthority', 'snap/firefox', 'snap/chromium', '.var/app']) {
    assert.ok(sandbox.LINUX_HOME_SECRETS.includes(secret), secret);
  }
  assert.equal(sandbox.LINUX_HOME_SECRETS.some((relative) => relative.startsWith('Library/')), false);
  // No cache folder holds anything that runs code later (see HOME_INSTALLS).
  for (const install of sandbox.HOME_INSTALLS) {
    for (const cache of sandbox.LINUX_HOME_CACHES) assert.equal(install === cache || install.startsWith(`${cache}/`), false, `${install} in ${cache}`);
  }
  for (const socket of ['/run/docker.sock', '/run/podman/podman.sock', '/run/containerd/containerd.sock']) assert.ok(sandbox.LINUX_DAEMON_SOCKETS.includes(socket));
  assert.ok(sandbox.LINUX_RESOLVER_SOCKETS.includes('/run/dbus/system_bus_socket'));
  assert.ok(sandbox.LINUX_DESKTOP_COMMANDS.includes('xdotool') && sandbox.LINUX_DESKTOP_COMMANDS.includes('xdg-open'));
  assert.match(sandbox.refusalHint('cat: x: Permission denied', { platform: 'linux' }), /sandbox: false/);
  assert.match(sandbox.refusalHint('touch: x: Read-only file system', { platform: 'linux' }), /no commits, branches, stashes or git init/);
  assert.equal(sandbox.refusalHint('cat: x: Permission denied', { platform: 'darwin' }), '');
  assert.doesNotMatch(sandbox.refusalHint('Operation not permitted', { platform: 'darwin' }), /git init/);
});

// CI run 1: what the real bubblewrap printed. Each refusal it gives names sandbox: false; a missing
// file is the sandbox's doing only where it hides the path (the user's own /tmp and /var/tmp).
test('the Linux hint: the messages bubblewrap really gives, and a missing file only where the sandbox hides it', () => {
  const hint = (text, exists = () => false) => sandbox.refusalHint(text, { platform: 'linux', exists });
  for (const text of [
    '/bin/bash: line 1: .git/hooks/pre-commit: Read-only file system',
    'cat: /home/u/.ssh/id_ed25519: Permission denied',
    "ls: cannot open directory '/home/u/.config/ScaleMax IDE': Permission denied",
    'kill: (4242) - Operation not permitted',
    "mv: cannot move '.git' to '.git-moved': Device or resource busy",
  ]) assert.match(hint(text), /sandbox: false/, text);
  // The smoke run's app data in the user's /tmp (CI run 1): there outside, so the sandbox hid it.
  const smoke = "ls: cannot access '/tmp/scalemax-smoke-6628': No such file or directory\n";
  const seenPaths = [];
  assert.match(hint(smoke, (file) => { seenPaths.push(file); return file === '/tmp/scalemax-smoke-6628'; }), /sandbox: false/);
  assert.deepEqual(seenPaths, ['/tmp/scalemax-smoke-6628']);
  for (const text of ['cat: /tmp/x: No such file or directory', 'bash: line 1: /var/tmp/a/b: No such file or directory', "FileNotFoundError: [Errno 2] No such file or directory: '/tmp/x'"]) {
    assert.match(hint(text, () => true), /sandbox: false/, text);
    // Missing outside too: just missing.
    assert.equal(hint(text, () => false), '', text);
  }
  assert.equal(sandbox.hiddenByLinuxSandbox('cat: /tmp/x: No such file or directory', { exists: (file) => file === '/tmp/x' }), true);
  // Any other missing file is not claimed, whatever exists: not in the hidden places.
  for (const text of ['cat: src/app.js: No such file or directory', 'cat: /home/u/p/missing: No such file or directory', 'cat: /tmpfoo/x: No such file or directory', 'cat: /tmp/../etc/x: No such file or directory']) {
    assert.equal(hint(text, () => true), '', text);
  }
  // A /tmp path on a line that is not about a missing file is not looked at.
  assert.equal(hint('wrote /tmp/x', () => assert.fail('not asked')), '');
  assert.equal(hint('all fine'), '');
  // Not on macOS, where Seatbelt says "Operation not permitted".
  assert.equal(sandbox.refusalHint(smoke, { platform: 'darwin', exists: () => true }), '');
});

test('the Linux probe: found once, and why not in plain words; pasta tried inside it', () => {
  const missing = sandbox.probeLinux({ exists: () => false, spawnSync: () => assert.fail('nothing to run') });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /not installed/);
  assert.match(missing.reason, /apt install bubblewrap/);
  const calls = [];
  const run = (result, { pasta = false, pastaResult = { status: 0 } } = {}) => {
    calls.length = 0;
    return sandbox.probeLinux({
      uid: 1000, gid: 1000,
      exists: (file) => file === '/usr/bin/bwrap' || (pasta && file === '/usr/bin/pasta'),
      spawnSync: (file, args, options) => { calls.push({ file, args, options }); return file === '/usr/bin/pasta' ? pastaResult : result; },
    });
  };
  const ok = run({ status: 0, stdout: '', stderr: '' });
  assert.deepEqual(ok, { available: true, bwrap: '/usr/bin/bwrap', reason: '', pasta: null });
  assert.equal(calls[0].file, '/usr/bin/bwrap');
  assert.deepEqual(calls[0].args, sandbox.PROBE_ARGS);
  assert.ok(calls[0].options.timeout > 0);
  for (const option of ['--unshare-pid', '--unshare-net', '--new-session', '--proc', '--chmod', '--remount-ro', '--die-with-parent', '--setenv']) assert.ok(sandbox.PROBE_ARGS.includes(option), option);
  const withPasta = run({ status: 0 }, { pasta: true });
  assert.equal(withPasta.pasta, '/usr/bin/pasta');
  const pastaCall = calls.find((call) => call.file === '/usr/bin/pasta');
  assert.deepEqual(pastaCall.args.slice(0, sandbox.PASTA_ARGS.length + 1), [...sandbox.PASTA_ARGS, '/usr/bin/bwrap']);
  const inner = pastaCall.args.slice(sandbox.PASTA_ARGS.length + 1);
  assert.equal(inner.includes('--unshare-net'), false);
  assert.ok(inner.indexOf('--unshare-user') < inner.indexOf('--ro-bind'), 'namespace options before the mounts');
  assert.equal(run({ status: 0 }, { pasta: true, pastaResult: { status: 1, stderr: 'no' } }).pasta, null, 'a pasta that fails is not used');
  const userns = run({ status: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied\n' });
  assert.equal(userns.available, false);
  assert.match(userns.reason, /user namespaces/);
  assert.match(userns.reason, /kernel\.apparmor_restrict_unprivileged_userns=0/);
  assert.match(run({ status: 1, stderr: 'bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces.' }).reason, /user namespaces/);
  assert.match(run({ status: 1, stderr: 'bwrap: Unknown option --chmod\n' }).reason, /too old/);
  assert.match(run({ status: 1, stderr: 'bwrap: Can\'t mount proc on /newroot/proc: Device busy\n' }).reason, /could not start a sandbox here \(bwrap: Can't mount proc/);
  assert.equal(run({ status: null, error: new Error('spawnSync /usr/bin/bwrap ETIMEDOUT') }).available, false);
  // The policy and the window get the answer through status().
  assert.deepEqual(sandbox.status({ platform: 'linux', probe: () => ({ available: false, reason: 'because' }) }).reason, 'because');
  assert.equal(sandbox.status({ platform: 'linux', probe: () => ({ available: true, reason: '' }), desktop: false }).available, true);
  assert.match(sandbox.status({ platform: 'win32' }).reason, /bubblewrap/);
});

test('Linux command lines: bash, a terminal through script(1), the sandbox around it', (t) => {
  const yes = () => true;
  const tty = shellArgv('ls -l', { platform: 'linux', tty: true, exists: yes });
  assert.deepEqual(tty, ['/bin/bash', '--noprofile', '--norc', '-c', LINUX_TTY_WRAPPER, '/bin/bash', 'ls -l']);
  assert.match(LINUX_TTY_WRAPPER, /^SCALEMAX_TTY_COMMAND="\$1" SHELL="\$0" \/usr\/bin\/script -q -e -c '/);
  assert.match(LINUX_TTY_WRAPPER, /\{ echo \$\$ >&3; \} 2>\/dev\/null; exec 3>&-; .*eval "\$c"' \/dev\/null$/);
  assert.deepEqual(shellArgv('ls', { platform: 'linux', tty: true, exists: (file) => file !== '/bin/bash' }), ['/bin/sh', '-c', LINUX_TTY_WRAPPER, '/bin/sh', 'ls'], 'sh runs it where there is no bash');
  assert.equal(LINUX_TTY_WRAPPER.includes('ls -l'), false, 'the command is passed in a variable, never pasted into the wrapper');
  // Without script(1) there is no terminal mode.
  assert.equal(ttySupported({ platform: 'linux', exists: (file) => file !== '/usr/bin/script' }), false);
  assert.equal(ttySupported({ platform: 'linux', exists: yes }), true);
  assert.equal(ttySupported({ platform: 'win32', exists: yes }), false);
  assert.deepEqual(shellArgv('ls', { platform: 'linux', tty: true, exists: (file) => file === '/bin/bash' }), ['/bin/bash', '--noprofile', '--norc', '-c', 'ls']);
  // The terminal reports its process group, except inside bubblewrap's process namespace.
  const plain = commandLine('ls', { platform: 'linux', tty: true, exists: yes });
  assert.equal(plain.terminalGroup, true);
  assert.equal(commandLine('ls', { platform: 'linux', exists: yes }).terminalGroup, undefined);
  const { home, appData, project } = fixture(t);
  const boxed = commandLine('ls', { platform: 'linux', tty: true, exists: yes, box: { project, network: false, appData, home } });
  assert.equal(boxed.terminalGroup, undefined);
  assert.ok(sandbox.BWRAP_PATHS.includes(boxed.file));
  assert.ok(boxed.args.includes('--unshare-net'));
  assert.deepEqual(boxed.args.slice(-7), ['/bin/bash', '--noprofile', '--norc', '-c', LINUX_TTY_WRAPPER, '/bin/bash', 'ls']);
  assert.equal(commandLine('ls', { platform: 'darwin', tty: true }).terminalGroup, true);
});

test('a Linux terminal command gets a tty and reports its process group', { skip: !(process.platform === 'linux' && ttySupported()) && 'needs Linux with script(1)' }, async (t) => {
  const root = folder(t, 'sm-bwrap-tty-');
  const { file, args, terminalGroup } = commandLine('test -t 1 && echo tty-yes; printf "ok? "; read answer; echo "got $answer"; exit 7', { tty: true });
  assert.equal(terminalGroup, true);
  const child = spawn(file, args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true, env: { PATH: process.env.PATH, HOME: os.homedir() } });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ended */ } });
  let output = '';
  let group = '';
  let answered = false;
  // Answered once: a later chunk must not write again into a terminal that may have ended
  // (an EPIPE here failed the suite on a loaded box once bash started faster).
  child.stdin.on('error', () => {});
  child.stdout.on('data', (chunk) => {
    output += chunk;
    if (!answered && output.includes('ok?') && !child.stdin.writableEnded) {
      answered = true;
      child.stdin.write('yes\n');
    }
  });
  child.stdio[3].on('data', (chunk) => { group += chunk; });
  child.stdio[3].on('error', () => {});
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 10000);
    child.on('exit', (value) => { clearTimeout(timer); child.stdin.end(); resolve(value); });
  });
  assert.equal(code, 7, output);
  assert.match(output, /tty-yes/);
  assert.match(output, /got yes/);
  assert.match(group, /^\d+\n$/, 'the terminal\'s shell said which process group it leads');
});

// ---- live, where bwrap works ------------------------------------------------------------------

function liveBox(t) {
  const { home, appData, project } = fixture(t);
  const run = (command, { network = true, cwd = project, target = project } = {}) => {
    const line = commandLine(command, { box: { project: target, network, appData, home } });
    const ticket = guard.begin(target, line);
    const result = spawnSync(line.file, line.args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' }, timeout: 20000 });
    result.guard = guard.end(ticket);
    result.command = command;
    result.line = line;
    return result;
  };
  const runAsync = async (command, options) => {
    const result = run(command, options);
    result.guard = await result.guard;
    return result;
  };
  return { home, appData, project, run, runAsync };
}

// What a live command did, for an assertion's message: bwrap cannot run where these tests are
// written, so a failure on CI says everything needed to understand it.
function seen(result, what = '') {
  return [
    what && `expected: ${what}`,
    `command: ${result.command}`,
    `exit status: ${result.status}${result.signal ? ` (signal ${result.signal})` : ''}${result.error ? ` (error ${result.error.message})` : ''}`,
    `stdout: ${JSON.stringify(result.stdout)}`,
    `stderr: ${JSON.stringify(result.stderr)}`,
    `program: ${result.line?.file}`,
    `arguments: ${JSON.stringify(result.line?.args)}`,
  ].filter(Boolean).join('\n');
}

test('inside the Linux sandbox: the project changes; the rest, secrets, app data and Git folders do not', linuxSandbox, async (t) => {
  const { home, appData, project, run, runAsync } = liveBox(t);
  const made = run('echo inside > made.txt && cat src/app.js');
  assert.equal(made.status, 0, seen(made));
  assert.equal(fs.readFileSync(path.join(project, 'made.txt'), 'utf8'), 'inside\n');
  const temp = run('echo t > /tmp/probe && cat /tmp/probe && test "$TMPDIR" = /tmp');
  assert.equal(temp.status, 0, seen(temp, 'its temporary folder is writable'));
  // No start-up file runs: the home folder's .bashrc (it says `x`) would print "x: command not found".
  const quiet = run('true');
  assert.equal(quiet.status, 0, seen(quiet));
  assert.equal(quiet.stderr, '', seen(quiet, 'bash read no start-up file'));
  // The real Git folder is there, read-only (not an empty placeholder in its place).
  const real = run('cat .git/HEAD .git/hooks/pre-commit');
  assert.equal(real.stdout, 'ref: refs/heads/main\nx\n', seen(real, 'the project\'s own .git, readable'));
  for (const [command, pattern] of [
    // A write into an existing file under a Git folder, and a new file in an existing folder there.
    ['echo x > .git/hooks/pre-commit', /read-only file system/i],
    ['echo x > .git/hooks/post-checkout', /read-only file system/i],
    ['echo x > .git/config', /read-only file system/i],
    ['echo /tmp/x > .git/commondir', /read-only file system/i],
    ['echo x > .git/config.worktree', /read-only file system/i],
    ['echo x > .git/objects/info/alternates', /read-only file system/i],
    ['echo x > vendor/lib/.git/hooks/pre-commit', /read-only file system/i],
    ['echo x > vendor/lib/.git/hooks/post-checkout', /read-only file system/i],
    ['echo x > sub/.git', /read-only file system|device or resource busy/i],
    ['echo x > .scalemax/settings.json', /read-only file system/i],
    ['mv .git .git-moved', /device or resource busy|read-only|permission denied/i],
    [`echo x > ${JSON.stringify(path.join(home, 'outside.txt'))}`, /read-only file system/i],
    [`cat ${JSON.stringify(path.join(home, '.ssh', 'id_ed25519'))}`, /permission denied/i],
    [`ls ${JSON.stringify(appData)}`, /permission denied/i],
  ]) {
    const refused = run(command);
    assert.notEqual(refused.status, 0, seen(refused, 'refused'));
    assert.match(refused.stderr, pattern, seen(refused, String(pattern)));
    assert.match(sandbox.refusalHint(refused.stderr, { platform: 'linux' }), /sandbox: false/, seen(refused, 'the hint about sandbox: false'));
  }
  assert.equal(fs.existsSync(path.join(home, 'outside.txt')), false);
  assert.equal(fs.readFileSync(path.join(project, '.scalemax', 'settings.json'), 'utf8'), '{}');
  assert.equal(fs.readFileSync(path.join(project, '.git', 'hooks', 'pre-commit'), 'utf8'), 'x\n');
  assert.equal(fs.readFileSync(path.join(project, '.git', 'config'), 'utf8'), 'x\n');
  for (const missing of ['.git/hooks/post-checkout', '.git/commondir', '.git/config.worktree', '.git/objects/info/alternates', 'vendor/lib/.git/hooks/post-checkout']) {
    assert.equal(fs.existsSync(path.join(project, ...missing.split('/'))), false, missing);
  }
  // No commits, and no new repository: git init meets the placeholder.
  const gitEnv = 'GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid';
  const repo = folder(t, 'sm-bwrap-repo-', path.dirname(project));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const commit = run(`echo a > a.txt && git add a.txt && ${gitEnv} git commit -q -m one`, { cwd: repo, target: repo });
  assert.notEqual(commit.status, 0, seen(commit, 'no commit'));
  const bare = folder(t, 'sm-bwrap-bare-', path.dirname(project));
  const init = await runAsync('git init -q', { cwd: bare, target: bare });
  assert.notEqual(init.status, 0, seen(init, 'no git init'));
  assert.equal(fs.existsSync(path.join(bare, '.git')), false, 'the placeholder is gone afterwards');
  assert.equal(fs.existsSync(path.join(bare, '.scalemax')), false);
  // A nested repository it could make is untrusted afterwards (Git and hooks wait), not moved.
  const nested = await runAsync('mkdir -p nested && git init -q nested && echo made', { cwd: bare, target: bare });
  assert.match(nested.stdout, /made/, seen(nested));
  assert.match(nested.guard, /nested\/\.git/, seen(nested, 'the guard names nested/.git'));
  assert.ok(fs.existsSync(path.join(bare, 'nested', '.git')), 'nothing is moved without the user');
  await assert.rejects(guard.check(bare), { code: 'GIT_UNSAFE' });
});

test('inside the Linux sandbox: no other process, its own /tmp, no network when it is off', linuxSandbox, (t) => {
  const { run } = liveBox(t);
  const victim = spawn('/bin/sleep', ['10']);
  t.after(() => { try { victim.kill('SIGKILL'); } catch { /* ended */ } });
  const signal = run(`kill ${victim.pid}`);
  assert.notEqual(signal.status, 0, seen(signal, 'no signal to another process'));
  assert.doesNotThrow(() => process.kill(victim.pid, 0), 'the sandbox did not signal another process');
  const own = run('sleep 5 & kill $!; echo "kill=$?"; wait');
  assert.match(own.stdout, /kill=0/, seen(own));
  // A socket the user has in /tmp is not there.
  const outside = path.join('/tmp', `sm-bwrap-outside-${process.pid}`);
  fs.writeFileSync(outside, 'x');
  t.after(() => fs.rmSync(outside, { force: true }));
  const hiddenTmp = run(`cat ${outside}`);
  assert.notEqual(hiddenTmp.status, 0, seen(hiddenTmp, 'the user\'s /tmp is not there'));
  assert.match(sandbox.refusalHint(hiddenTmp.stderr, { platform: 'linux' }), /sandbox: false/, seen(hiddenTmp, 'a file of the user\'s /tmp that is missing in the sandbox is named as the sandbox\'s doing'));
  const offline = run(`node -e "require('dns').lookup('example.com', (error, address) => console.log(error ? error.code : address))"`, { network: false });
  assert.match(offline.stdout, /ENOTFOUND|EAI_AGAIN/, seen(offline));
  // Its own localhost works (a server and its test in one command).
  const local = run(`node -e "const s = require('http').createServer((q, r) => r.end('pong')).listen(0, '127.0.0.1', () => require('http').get('http://127.0.0.1:' + s.address().port, (r) => { r.on('data', (d) => console.log(String(d))); r.on('end', () => s.close()); }))"`, { network: false });
  assert.match(local.stdout, /pong/, seen(local));
  // With abstract desktop sockets on this computer, a network-on command cannot reach them.
  if (sandbox.desktopSockets()) {
    const reach = run(`node -e "const c = require('net').connect({ path: '\\0/tmp/.X11-unix/X0' }); c.on('connect', () => console.log('reached')); c.on('error', (e) => console.log(e.code))"`);
    assert.doesNotMatch(reach.stdout, /reached/);
  }
});

test('inside the Linux sandbox: a terminal command runs, and stopping bwrap ends it', linuxSandbox, async (t) => {
  const { home, appData, project } = liveBox(t);
  const { file, args, terminalGroup } = commandLine('test -t 1 && echo tty-yes; echo ready; sleep 47.13', { tty: true, box: { project, network: true, appData, home } });
  assert.equal(terminalGroup, undefined);
  const child = spawn(file, args, { cwd: project, stdio: ['pipe', 'pipe', 'pipe'], detached: true, env: { PATH: process.env.PATH, HOME: home } });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const started = Date.now();
  while (!output.includes('ready') && Date.now() - started < 10000) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(output, /tty-yes/);
  process.kill(-child.pid, 'SIGTERM');
  await new Promise((resolve) => child.on('close', resolve));
  const left = () => spawnSync('/bin/ps', ['-A', '-o', 'command=']).stdout.toString().split('\n').filter((line) => line.startsWith('sleep 47.13')).length;
  const until = Date.now() + 3000;
  while (left() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(left(), 0, 'nothing in the sandbox outlived it');
});

// Final review F4 I1: a folder whose submodules cannot be told is decided before the call (it
// asks first, saying why), not refused command by command.
test('F4 I1: a repository the submodule reader cannot handle asks before each command, with the reason, on Linux only', (t) => {
  const { writeRepo } = require('./fixtures/git-index.cjs');
  const { createWorkspaceTools } = require('../lib/workspace-tools.cjs');
  const root = folder(t, 'sm-bwrap-split-');
  writeRepo(root, ['vendor/lib'], { extensions: [{ signature: 'link', data: Buffer.alloc(20) }] });
  const plain = folder(t, 'sm-bwrap-plain-');
  writeRepo(plain, ['vendor/lib']);
  const base = { available: true, sandbox: true, network: true, appData: '/data' };
  const split = sandbox.folderPolicy(base, root, { platform: 'linux', memory: null });
  assert.equal(split.sandbox, false);
  assert.match(split.sandboxProblem, /cannot tell which folders here are Git submodules \(.*split index.*\)/);
  assert.equal(sandbox.folderPolicy(base, plain, { platform: 'linux', memory: null }), base, 'a readable index: unchanged');
  assert.equal(sandbox.folderPolicy(base, root, { platform: 'darwin', memory: null }), base, 'Linux only (Seatbelt does not read submodules)');
  assert.equal(sandbox.folderPolicy({ ...base, sandbox: false }, root, { platform: 'linux' }).sandboxProblem, undefined, 'nothing to say when the sandbox is off anyway');
  // The run tool: it asks (in every mode), the card says why, the model is told, and it runs outside.
  let ran = null;
  const workspace = { current: () => ({ name: 'split', path: root }), run: async (request) => { ran = request; return { stdout: '', stderr: '', exitCode: 0 }; } };
  const tools = createWorkspaceTools({ getWorkspace: () => workspace, commandPolicy: () => split });
  const target = tools.resolve('workspace_run');
  assert.equal(target.alwaysAsk({ command: 'ls' }), 'unsandboxed');
  assert.match(target.approvalDetails({ command: 'ls' }), /The sandbox cannot be used in this folder: .*split index/);
  const said = tools.definitions().find((d) => d.function.name === 'workspace_run').function.description;
  assert.match(said, /The sandbox cannot be used in this folder \(.*split index.*\): commands here run outside it/);
  return tools.call('run_command', { command: 'ls' }).then(() => assert.equal(ran.sandbox, null, 'outside the sandbox, as asked'));
});
