'use strict';
// The Linux sandbox (bubblewrap, lib/sandbox.cjs linuxArgs). The argument builder and the probe
// are tested everywhere: a small model of bwrap's mounts says what a path inside the sandbox ends
// up as (writable, read-only, hidden), so the policy is checked without running bwrap. The live
// tests run only on Linux where bwrap works (sandbox.available()).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const sandbox = require('../lib/sandbox.cjs');
const { commandLine, shellArgv, ttySupported, LINUX_TTY_WRAPPER } = require('../lib/commands.cjs');

const linuxSandbox = { skip: !(process.platform === 'linux' && sandbox.available()) && 'needs Linux with a working bubblewrap' };
const TMP = fs.realpathSync.native(os.tmpdir());
// The fixtures live in the temporary folder, which commands may write (on macOS it is not /tmp).
const ENV = { TMPDIR: TMP };

function folder(t, prefix = 'sm-bwrap-', parent = TMP) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const write = (file, text = 'x\n') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/**
 * What bwrap's mounts make of `target` inside the sandbox: 'rw', 'ro', 'hidden' (an empty or
 * closed folder, or /dev/null) or 'none' (outside every mount). A later mount covers everything
 * mounted under it before; the deepest mount over a path decides.
 */
function model(args) {
  let mounts = [];
  const add = (dest, mode) => {
    mounts = mounts.filter((mount) => !(mount.dest === dest || mount.dest.startsWith(`${dest === '/' ? '' : dest}/`)));
    mounts.push({ dest, mode });
  };
  let i = 0;
  const options = new Set(['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-net']);
  for (; i < args.length; i += 1) {
    const arg = args[i];
    if (options.has(arg)) continue;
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
  write(path.join(project, '.git', 'modules', 'sub', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(project, '.git', 'modules', 'sub', 'config'));
  write(path.join(project, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  write(path.join(project, '.git', 'worktrees', 'wt', 'gitdir'));
  write(path.join(project, 'vendor', 'lib', '.git', 'config'));
  write(path.join(project, 'vendor', 'lib', '.git', 'hooks', 'pre-commit'));
  write(path.join(project, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
  write(path.join(project, '.scalemax', 'settings.json'), '{}');
  write(path.join(project, 'node_modules', 'dep', '.git', 'config'));
  return { base, home, appData, project };
}

test('the Linux sandbox: namespaces, the whole disk read-only, the command last', (t) => {
  const { home, appData, project } = fixture(t);
  const online = sandbox.linuxArgs(['/bin/bash', '-c', 'echo hi'], { project, home, appData, env: ENV, uid: 4242 });
  assert.deepEqual(online.slice(0, 3), ['--die-with-parent', '--unshare-pid', '--unshare-ipc']);
  assert.equal(online.includes('--unshare-net'), false, 'the network is shared when it is on');
  assert.deepEqual(online.slice(3, 10), ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']);
  assert.deepEqual(online.slice(-5), ['--chdir', project, '/bin/bash', '-c', 'echo hi']);
  assert.deepEqual(model(online).command, ['/bin/bash', '-c', 'echo hi'], 'every option comes before the command');
  const offline = sandbox.linuxArgs(['true'], { project, home, appData, network: false, env: ENV, uid: 4242 });
  assert.ok(offline.slice(0, 4).includes('--unshare-net'), 'network off is a network namespace of its own');
  // Paths are arguments of their own: a folder name cannot add an option.
  const odd = path.join(path.dirname(project), '--bind odd');
  fs.mkdirSync(odd);
  const oddArgs = sandbox.linuxArgs(['true'], { project: odd, home, appData, env: ENV, uid: 4242 });
  assert.equal(oddArgs[oddArgs.indexOf(odd) - 1], '--bind');
  assert.equal(model(oddArgs).mode(path.join(odd, 'file')), 'rw');
  assert.throws(() => sandbox.linuxArgs(['true'], { project: 'relative', home, appData }), /absolute project/);
  assert.throws(() => sandbox.wrap(['true'], { project, home, appData: 'x', platform: 'linux' }), /absolute appData/);
});

test('the Linux sandbox: writes in the project, temp folders and caches; secrets and app data closed', (t) => {
  const { home, appData, project } = fixture(t);
  const args = sandbox.linuxArgs(['true'], { project, home, appData, env: ENV, uid: 4242 });
  const box = model(args);
  // Writable: the project, temporary folders, package caches (made when missing).
  assert.equal(box.mode(path.join(project, 'src', 'app.js')), 'rw');
  assert.equal(box.mode(path.join(fs.realpathSync.native('/tmp'), 'x')), 'rw');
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
  // Hidden: credential stores, histories, keyrings, browsers, ScaleMax's data.
  for (const secret of ['.ssh/id_ed25519', '.git-credentials', '.config/gh/hosts.yml', '.local/share/keyrings/login.keyring', '.mozilla/firefox/cookies.sqlite', '.bash_history']) {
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

test('the Linux sandbox: Git hooks and config, .git entries and the hooks settings are read-only', (t) => {
  const { home, appData, project } = fixture(t);
  const box = model(sandbox.linuxArgs(['true'], { project, home, appData, env: ENV, uid: 4242 }));
  for (const target of ['.git/hooks/pre-commit', '.git/config', '.git/modules/sub/config', '.git/modules/sub/hooks/x', '.git/worktrees/wt/commondir',
    '.git/worktrees/wt/gitdir', 'vendor/lib/.git/config', 'vendor/lib/.git/hooks/pre-commit', 'sub/.git', '.scalemax/settings.json']) {
    assert.equal(box.mode(path.join(project, target)), 'ro', target);
  }
  // A missing hooks folder is made first, so it is covered too.
  assert.ok(fs.statSync(path.join(project, '.git', 'hooks')).isDirectory());
  assert.ok(fs.statSync(path.join(project, '.git', 'modules', 'sub', 'hooks')).isDirectory());
  // Commits still work: history, refs and the index stay writable.
  assert.equal(box.mode(path.join(project, '.git', 'objects', 'info', 'packs')), 'rw');
  assert.equal(box.mode(path.join(project, '.git', 'index')), 'rw');
  assert.equal(box.mode(path.join(project, '.scalemax', 'SCALEMAX.md')), 'rw', 'the rest of .scalemax stays writable');
  // node_modules is not searched (large, and Git dependencies there are not the user's repositories).
  assert.equal(box.mode(path.join(project, 'node_modules', 'dep', '.git', 'config')), 'rw');
  // A Git folder whose hooks are a link is read-only as a whole (the link could be swapped).
  const linked = folder(t, 'sm-bwrap-link-');
  write(path.join(linked, 'githooks', 'pre-commit'));
  write(path.join(linked, '.git', 'config'));
  fs.symlinkSync('../githooks', path.join(linked, '.git', 'hooks'));
  const linkedBox = model(sandbox.linuxArgs(['true'], { project: linked, home, appData, env: ENV, uid: 4242 }));
  assert.equal(linkedBox.mode(path.join(linked, '.git', 'HEAD')), 'ro');
  assert.equal(linkedBox.mode(path.join(linked, 'file.txt')), 'rw');
});

test('the Linux sandbox: a task worktree in the app data folder, and the main checkout\'s Git folder', (t) => {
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
  const at = args.indexOf(appData);
  assert.equal(args[at - 1], '--tmpfs');
  assert.notEqual(args[at + 1], '--chmod');
  // Elsewhere the main checkout in a writable place is read-only too (a worktree in /tmp).
  const main = folder(t, 'sm-bwrap-main-', '/tmp');
  const other = folder(t, 'sm-bwrap-wt-', '/tmp');
  write(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  write(path.join(other, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
  const tmpBox = model(sandbox.linuxArgs(['true'], { project: other, home, appData, env: ENV, uid: 4242 }));
  assert.equal(tmpBox.mode(path.join(main, '.git', 'hooks', 'post-checkout')), 'ro');
  assert.equal(tmpBox.mode(path.join(main, 'other.txt')), 'rw', 'the rest of /tmp stays writable');
});

test('the Linux sandbox: the project as the home folder keeps secrets, programs and app data closed', (t) => {
  const { home, appData } = fixture(t);
  const box = model(sandbox.linuxArgs(['true'], { project: home, home, appData, env: ENV, uid: 4242 }));
  assert.equal(box.mode(path.join(home, 'notes.txt')), 'rw');
  assert.equal(box.mode(path.join(home, '.ssh', 'id_ed25519')), 'hidden');
  assert.equal(box.mode(path.join(appData, 'state.json')), 'hidden');
  assert.equal(box.mode(path.join(home, '.cargo', 'bin', 'cargo')), 'ro');
  assert.equal(box.mode(path.join(home, '.gradle', 'init.d', 'x.gradle')), 'ro');
});

test('the Linux sandbox: caches that lead to the home folder are not opened; sockets are closed', (t) => {
  const { base, home, appData, project } = fixture(t);
  fs.symlinkSync(home, path.join(home, '.pnpm-store'));
  fs.symlinkSync('/', path.join(home, '.expo'));
  const agent = path.join(base, 'agent.sock');
  write(agent);
  const bus = path.join(base, 'dbus-abc');
  write(bus);
  const args = sandbox.linuxArgs(['true'], { project, home, appData, env: { SSH_AUTH_SOCK: agent, TMPDIR: home, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus},guid=1` }, uid: 4242 });
  const box = model(args);
  assert.equal(box.mode(bus), 'hidden', 'a session bus outside the runtime folder');
  assert.equal(box.mode(path.join(home, '.bashrc')), 'ro', 'a link to the home folder opens nothing');
  assert.equal(args.filter((arg, index) => arg === '--bind' && args[index + 1] === '/').length, 0);
  assert.equal(box.mode(agent), 'hidden', 'the SSH agent');
  // The runtime folder (session bus, Wayland, keyring sockets) is replaced only where it is a
  // runtime folder.
  assert.equal(args.includes('/run/user/4242'), false, 'not mounted when it does not exist');
  const odd = sandbox.linuxArgs(['true'], { project, home, appData, env: { XDG_RUNTIME_DIR: home }, uid: 4242 });
  assert.equal(model(odd).mode(path.join(home, '.bashrc')), 'ro');
});

test('the Linux sandbox policy matches the macOS one', () => {
  for (const secret of ['.ssh', '.aws', '.gnupg', '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh', '.config/gcloud',
    '.azure', '.kube', '.docker/config.json', '.codex', '.claude', '.gemini', '.bash_history', '.zsh_history',
    '.local/share/keyrings', '.mozilla', '.config/google-chrome', '.config/chromium', '.Xauthority']) {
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
  assert.match(sandbox.refusalHint('touch: x: Read-only file system', { platform: 'linux' }), /sandbox: false/);
  assert.equal(sandbox.refusalHint('cat: x: Permission denied', { platform: 'darwin' }), '');
});

test('the Linux probe: found once, and why not in plain words', () => {
  const missing = sandbox.probeLinux({ exists: () => false, spawnSync: () => assert.fail('nothing to run') });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /not installed/);
  assert.match(missing.reason, /apt install bubblewrap/);
  const calls = [];
  const run = (result) => sandbox.probeLinux({ exists: (file) => file === '/usr/bin/bwrap', spawnSync: (file, args, options) => { calls.push({ file, args, options }); return result; } });
  const ok = run({ status: 0, stdout: '', stderr: '' });
  assert.deepEqual(ok, { available: true, bwrap: '/usr/bin/bwrap', reason: '' });
  assert.equal(calls[0].file, '/usr/bin/bwrap');
  assert.deepEqual(calls[0].args, sandbox.PROBE_ARGS);
  assert.ok(calls[0].options.timeout > 0);
  for (const option of ['--unshare-pid', '--unshare-net', '--proc', '--chmod', '--remount-ro', '--die-with-parent']) assert.ok(sandbox.PROBE_ARGS.includes(option), option);
  const userns = run({ status: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied\n' });
  assert.equal(userns.available, false);
  assert.match(userns.reason, /user namespaces/);
  assert.match(userns.reason, /kernel\.apparmor_restrict_unprivileged_userns=0/);
  assert.match(run({ status: 1, stderr: 'bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces.' }).reason, /user namespaces/);
  assert.match(run({ status: 1, stderr: 'bwrap: Unknown option --chmod\n' }).reason, /too old/);
  assert.match(run({ status: 1, stderr: 'bwrap: Can\'t mount proc on /newroot/proc: Device busy\n' }).reason, /could not start a sandbox here \(bwrap: Can't mount proc/);
  assert.equal(run({ status: null, error: new Error('spawnSync /usr/bin/bwrap ETIMEDOUT') }).available, false);
  // The policy and the window get the answer through status().
  assert.deepEqual(sandbox.status({ platform: 'linux', probe: () => ({ available: false, reason: 'because' }) }), { available: false, reason: 'because' });
  assert.deepEqual(sandbox.status({ platform: 'linux', probe: () => ({ available: true, reason: '' }) }), { available: true, reason: '' });
  assert.match(sandbox.status({ platform: 'win32' }).reason, /bubblewrap/);
});

test('Linux command lines: bash, a terminal through script(1), the sandbox around it', (t) => {
  const yes = () => true;
  const tty = shellArgv('ls -l', { platform: 'linux', tty: true, exists: yes });
  assert.deepEqual(tty, ['/bin/bash', '-c', LINUX_TTY_WRAPPER, '/bin/bash', 'ls -l']);
  assert.match(LINUX_TTY_WRAPPER, /^SCALEMAX_TTY_COMMAND="\$1" SHELL="\$0" \/usr\/bin\/script -q -e -c '/);
  assert.match(LINUX_TTY_WRAPPER, /\{ echo \$\$ >&3; \} 2>\/dev\/null; exec 3>&-; .*eval "\$c"' \/dev\/null$/);
  assert.deepEqual(shellArgv('ls', { platform: 'linux', tty: true, exists: (file) => file !== '/bin/bash' }), ['/bin/sh', '-c', LINUX_TTY_WRAPPER, '/bin/sh', 'ls'], 'sh runs it where there is no bash');
  assert.equal(LINUX_TTY_WRAPPER.includes('ls -l'), false, 'the command is passed in a variable, never pasted into the wrapper');
  // Without script(1) there is no terminal mode.
  assert.equal(ttySupported({ platform: 'linux', exists: (file) => file !== '/usr/bin/script' }), false);
  assert.equal(ttySupported({ platform: 'linux', exists: yes }), true);
  assert.equal(ttySupported({ platform: 'win32', exists: yes }), false);
  assert.deepEqual(shellArgv('ls', { platform: 'linux', tty: true, exists: (file) => file === '/bin/bash' }), ['/bin/bash', '-c', 'ls']);
  // The terminal reports its process group, except inside bubblewrap's process namespace.
  const plain = commandLine('ls', { platform: 'linux', tty: true, exists: yes });
  assert.equal(plain.terminalGroup, true);
  assert.equal(commandLine('ls', { platform: 'linux', exists: yes }).terminalGroup, undefined);
  const { home, appData, project } = fixture(t);
  const boxed = commandLine('ls', { platform: 'linux', tty: true, exists: yes, box: { project, network: false, appData, home } });
  assert.equal(boxed.terminalGroup, undefined);
  assert.ok(sandbox.BWRAP_PATHS.includes(boxed.file));
  assert.ok(boxed.args.includes('--unshare-net'));
  assert.deepEqual(boxed.args.slice(-5), ['/bin/bash', '-c', LINUX_TTY_WRAPPER, '/bin/bash', 'ls']);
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
  child.stdout.on('data', (chunk) => {
    output += chunk;
    if (output.includes('ok?') && !child.stdin.writableEnded) child.stdin.write('yes\n');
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
    const { file, args } = commandLine(command, { box: { project: target, network, appData, home } });
    return spawnSync(file, args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' }, timeout: 20000 });
  };
  return { home, appData, project, run };
}

test('inside the Linux sandbox: the project changes; the rest, secrets, app data and Git config do not', linuxSandbox, (t) => {
  const { home, appData, project, run } = liveBox(t);
  const made = run('echo inside > made.txt && cat src/app.js');
  assert.equal(made.status, 0, made.stderr);
  assert.equal(fs.readFileSync(path.join(project, 'made.txt'), 'utf8'), 'inside\n');
  assert.equal(run(`echo t > ${JSON.stringify(path.join(TMP, `sm-bwrap-probe-${process.pid}`))}`).status, 0, 'temporary folders stay writable');
  fs.rmSync(path.join(TMP, `sm-bwrap-probe-${process.pid}`), { force: true });
  for (const [command, pattern] of [
    ['echo x > .git/hooks/pre-commit', /read-only file system/i],
    ['echo x > .git/config', /read-only file system/i],
    ['echo x > vendor/lib/.git/hooks/pre-commit', /read-only file system/i],
    ['echo x > sub/.git', /read-only file system|device or resource busy/i],
    ['echo x > .scalemax/settings.json', /read-only file system/i],
    ['mv .git .git-moved', /device or resource busy|read-only|permission denied/i],
    [`echo x > ${JSON.stringify(path.join(home, 'outside.txt'))}`, /read-only file system/i],
    [`cat ${JSON.stringify(path.join(home, '.ssh', 'id_ed25519'))}`, /permission denied/i],
    [`ls ${JSON.stringify(appData)}`, /permission denied/i],
  ]) {
    const refused = run(command);
    assert.notEqual(refused.status, 0, command);
    assert.match(refused.stderr, pattern, command);
    assert.match(sandbox.refusalHint(refused.stderr, { platform: 'linux' }), /sandbox: false/, command);
  }
  assert.equal(fs.existsSync(path.join(home, 'outside.txt')), false);
  assert.equal(fs.readFileSync(path.join(project, '.scalemax', 'settings.json'), 'utf8'), '{}');
  // Commits work in the project's own repository.
  const gitEnv = 'GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid';
  const repo = folder(t, 'sm-bwrap-repo-');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const commit = run(`echo a > a.txt && git add a.txt && ${gitEnv} git commit -q -m one && git log --oneline | wc -l`, { cwd: repo, target: repo });
  assert.equal(commit.status, 0, commit.stderr);
  assert.match(commit.stdout, /1/);
});

test('inside the Linux sandbox: no other process, no network when it is off', linuxSandbox, (t) => {
  const { run } = liveBox(t);
  const victim = spawn('/bin/sleep', ['10']);
  t.after(() => { try { victim.kill('SIGKILL'); } catch { /* ended */ } });
  const signal = run(`kill ${victim.pid}`);
  assert.notEqual(signal.status, 0);
  assert.doesNotThrow(() => process.kill(victim.pid, 0), 'the sandbox did not signal another process');
  const own = run('sleep 5 & kill $!; echo "kill=$?"; wait');
  assert.match(own.stdout, /kill=0/, own.stderr);
  const offline = run(`node -e "require('dns').lookup('example.com', (error, address) => console.log(error ? error.code : address))"`, { network: false });
  assert.match(offline.stdout, /ENOTFOUND|EAI_AGAIN/);
  // Its own localhost works (a server and its test in one command).
  const local = run(`node -e "const s = require('http').createServer((q, r) => r.end('pong')).listen(0, '127.0.0.1', () => require('http').get('http://127.0.0.1:' + s.address().port, (r) => { r.on('data', (d) => console.log(String(d))); r.on('end', () => s.close()); }))"`, { network: false });
  assert.match(local.stdout, /pong/, local.stderr);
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
