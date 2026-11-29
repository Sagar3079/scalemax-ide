#!/usr/bin/env node
'use strict';
// Checks Cowork's virtual machine (lib/vm) on a real computer, end to end, in a throwaway profile:
// set up (download and verify), boot, run a command, write a file through the shared folder,
// check that the host's ~/.ssh, home folder, SSH agent and environment are not visible inside,
// that .git folders and files (also a submodule's and a worktree's) and hook settings are
// read-only there and cannot be made where they are missing (leaving nothing behind), that tasks
// have their own home and /tmp, that private data in a task folder (keys, ScaleMax's own data) is
// hidden there or the folder is not run in the machine, that "network off" also means no name
// lookups, then stop and
// remove everything.
//
//   node build/probe-vm.cjs --yes          (downloads about 650 MB; 400 MB on Windows)
//   node build/probe-vm.cjs --yes --keep   (keeps the throwaway profile to look at afterwards)
//
// One line per check, PASS or FAIL, and a verdict at the end. Exit code 0 only when all passed.
// Needs Node 22 and the internet; Electron is not needed. Nothing outside the throwaway profile
// and one temporary task folder is touched (on Windows the WSL distribution "ScaleMax-Cowork" is
// made and unregistered: do not run it while ScaleMax itself has its machine set up).
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createVm, hostDriver } = require('../lib/vm/index.cjs');
const { scanGitAsync } = require('../lib/sandbox.cjs');

const argv = new Set(process.argv.slice(2));
const results = [];

function line(ok, name, detail = '') {
  results.push(ok);
  const text = `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).replace(/\s+/g, ' ').trim().slice(0, 160)})` : ''}`;
  console.log(text);
  return ok;
}

async function check(name, run) {
  try {
    const value = await run();
    if (value === true || value === undefined) return line(true, name);
    if (value && typeof value === 'object' && 'ok' in value) return line(Boolean(value.ok), name, value.detail);
    return line(false, name, value);
  } catch (error) {
    return line(false, name, error?.message || String(error));
  }
}

async function main() {
  if (!argv.has('--yes')) {
    console.log('This probe downloads Lima and an Ubuntu image (about 650 MB; about 400 MB on Windows),');
    console.log('starts a virtual machine in a throwaway profile, and removes it all at the end.');
    console.log('Run it again with --yes to go ahead.');
    process.exitCode = 2;
    return;
  }
  // Short paths: Lima's sockets must fit in 104 bytes.
  const base = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'smvm-'));
  const userData = path.join(base, 'd');
  const task = path.join(base, 'task folder');
  const other = path.join(base, 'other task');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'secret-of-the-other-task.txt'), 'not for the first task\n');
  fs.mkdirSync(path.join(task, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(task, '.git', 'config'), '[core]\n\tbare = false\n');
  fs.writeFileSync(path.join(task, 'hello.txt'), 'from the host\n');
  // A submodule (its .git is a file naming .git/modules/sub) and a worktree of a bare repository
  // inside the folder.
  fs.mkdirSync(path.join(task, '.git', 'modules', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(task, '.git', 'modules', 'sub', 'config'), '[core]\n\tbare = false\n');
  fs.mkdirSync(path.join(task, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(task, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
  fs.mkdirSync(path.join(task, 'bare.git'), { recursive: true });
  fs.writeFileSync(path.join(task, 'bare.git', 'config'), '[core]\n\tbare = true\n');
  fs.mkdirSync(path.join(task, 'wt'), { recursive: true });
  fs.writeFileSync(path.join(task, 'wt', '.git'), 'gitdir: ../bare.git\n');
  // A submodule listed in .gitmodules but not set up yet (its folder is there, with no .git).
  fs.writeFileSync(path.join(task, '.gitmodules'), '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n');
  fs.mkdirSync(path.join(task, 'vendor', 'lib'), { recursive: true });
  // A Git worktree folder (its .git names a Git folder elsewhere, by an absolute path).
  const worktree = path.join(base, 'worktree task');
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(task, '.git', 'worktrees', 'w').replace(/\\/g, '/')}\n`);
  // Round 4: a submodule only the index names (a gitlink, no .gitmodules), made with Git on this
  // computer when there is one; and a folder holding a .git file that names a folder outside.
  const gitlinked = path.join(base, 'gitlink task');
  fs.mkdirSync(gitlinked, { recursive: true });
  const hostGit = (args) => require('node:child_process').spawnSync('git', args, { cwd: gitlinked, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  const gitlinkMade = hostGit(['init', '-q']).status === 0 && hostGit(['update-index', '--add', '--cacheinfo', '160000', 'a'.repeat(40), 'vendor/gl']).status === 0;
  const outsideLink = path.join(base, 'outside link task');
  fs.mkdirSync(path.join(outsideLink, 'x'), { recursive: true });
  fs.writeFileSync(path.join(outsideLink, 'x', '.git'), 'gitdir: /etc\n');
  // A folder with no .git and no .scalemax, and one with .scalemax but no settings.json.
  const plain = path.join(base, 'plain task');
  fs.mkdirSync(plain, { recursive: true });
  const halfway = path.join(base, 'settings task');
  fs.mkdirSync(path.join(halfway, '.scalemax'), { recursive: true });
  // Final review F4 C2: a task folder that holds private data (a home folder of its own, with a
  // key and an app data folder), checked as if it were this computer's home.
  const privateTask = path.join(base, 'private task');
  fs.mkdirSync(path.join(privateTask, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(privateTask, '.ssh', 'id_probe'), 'private-key-of-the-probe\n');
  fs.mkdirSync(path.join(privateTask, 'data', 'ScaleMax IDE'), { recursive: true });
  fs.writeFileSync(path.join(privateTask, 'data', 'ScaleMax IDE', 'secrets.key'), 'secrets-key-of-the-probe\n');
  const { privateInside } = require('../lib/vm/common.cjs');
  console.log(`Profile: ${userData}`);
  console.log(`Task folder: ${task}`);
  let stage = '';
  const vm = createVm({
    driver: hostDriver({ userData }),
    scan: (root) => scanGitAsync(root, { budgetMs: 4000 }),
    privateData: (root) => privateInside(root, root === privateTask
      ? { home: privateTask, appData: path.join(privateTask, 'data', 'ScaleMax IDE') }
      : { home: os.homedir(), appData: userData }),
    onChange: (status) => {
      const phase = status.progress?.phase || status.state;
      if (phase !== stage) {
        stage = phase;
        console.log(`      … ${phase}`);
      }
    },
  });
  const run = (command, options = {}) => vm.exec({ cwd: task, command, timeoutMs: 5 * 60 * 1000, ...options });
  const home = os.homedir();
  try {
    const available = await vm.available();
    if (!line(available.ok, 'this computer can run the virtual machine', available.reason)) return;
    if (!(await check('download, verify against the pinned checksums, set up', () => vm.setup()))) return;
    if (!(await check('boot', async () => {
      await vm.ensure();
      return { ok: vm.status().state === 'running', detail: vm.status().error || vm.status().state };
    }))) return;
    await check('run a command', async () => {
      const result = await run('uname -s; cat hello.txt');
      return { ok: result.exitCode === 0 && /Linux/.test(result.stdout) && /from the host/.test(result.stdout), detail: `${result.exitCode} ${result.stdout} ${result.stderr}` };
    });
    await check('write a file through the shared folder', async () => {
      const result = await run('echo written-in-the-vm > from-vm.txt');
      const text = fs.existsSync(path.join(task, 'from-vm.txt')) ? fs.readFileSync(path.join(task, 'from-vm.txt'), 'utf8') : '';
      return { ok: result.exitCode === 0 && text.trim() === 'written-in-the-vm', detail: `${result.exitCode} ${result.stderr}` };
    });
    await check('the host\'s ~/.ssh is not visible', async () => {
      const result = await run(`for p in ${quote(path.posix.join(home.replace(/\\/g, '/'), '.ssh'))} ${quote(home.replace(/\\/g, '/'))} /mnt/c /Users /Volumes; do [ -e "$p" ] && echo "VISIBLE $p"; done; ls -a ~/.ssh 2>/dev/null | grep -v '^\\.*$' | grep -v authorized_keys; true`);
      return { ok: result.exitCode === 0 && !/VISIBLE|id_|known_hosts|config/.test(result.stdout), detail: result.stdout };
    });
    await check('no SSH agent and none of the host\'s environment inside', async () => {
      const result = await run('echo "agent=${SSH_AUTH_SOCK:-none}"; env');
      const leaked = ['LIMA_HOME', 'SCALEMAX_PROBE_SECRET'].filter((key) => result.stdout.includes(key));
      return { ok: result.stdout.includes('agent=none') && !leaked.length && !result.stdout.includes(userData), detail: leaked.join(', ') || result.stdout.split('\n')[0] };
    });
    await check('the Git folder is read-only inside', async () => {
      const result = await run('touch .git/hooks/pre-commit 2>&1; echo x >> .git/config 2>&1; echo status=$?');
      const changed = fs.existsSync(path.join(task, '.git', 'hooks', 'pre-commit')) || fs.readFileSync(path.join(task, '.git', 'config'), 'utf8').includes('x');
      return { ok: !changed && /Read-only|Permission denied/i.test(result.stdout), detail: result.stdout };
    });
    await check('a user namespace cannot unmount the read-only .git (unshare -Urm umount)', async () => {
      const result = await run('unshare -Urm sh -c "umount .git 2>&1; echo status=\\$?; echo x >> .git/config 2>&1; echo write=\\$?" 2>&1; echo outer=$?');
      const changed = fs.readFileSync(path.join(task, '.git', 'config'), 'utf8').includes('x');
      return { ok: !changed && !/status=0/.test(result.stdout) && !/write=0/.test(result.stdout), detail: result.stdout };
    });
    await check('a submodule\'s .git file and the Git folder it names are read-only', async () => {
      const result = await run('printf "gitdir: ../evil\\n" > sub/.git 2>&1; echo file=$?; echo "[core] fsmonitor = x" >> .git/modules/sub/config 2>&1; echo dir=$?');
      const file = fs.readFileSync(path.join(task, 'sub', '.git'), 'utf8');
      const config = fs.readFileSync(path.join(task, '.git', 'modules', 'sub', 'config'), 'utf8');
      return { ok: file === 'gitdir: ../.git/modules/sub\n' && !config.includes('fsmonitor') && !/=0/.test(result.stdout), detail: result.stdout };
    });
    await check('a worktree\'s .git file and the bare repository it names are read-only', async () => {
      const result = await run('echo "[core] fsmonitor = x" >> bare.git/config 2>&1; echo bare=$?; rm -f wt/.git 2>&1; echo rm=$?');
      const config = fs.readFileSync(path.join(task, 'bare.git', 'config'), 'utf8');
      return { ok: !config.includes('fsmonitor') && fs.existsSync(path.join(task, 'wt', '.git')) && !/=0/.test(result.stdout), detail: result.stdout };
    });
    await check('a .git and .scalemax/settings.json cannot be made where there are none, and nothing is left behind', async () => {
      const made = await vm.exec({ cwd: plain, command: 'mkdir .git 2>&1; echo git=$?; git init -q . 2>&1; echo init=$?; mkdir -p .scalemax 2>&1; echo "{}" > .scalemax/settings.json 2>&1; echo settings=$?; ls -a', timeoutMs: 120_000 });
      const halfwayRun = await vm.exec({ cwd: halfway, command: 'echo "{}" > .scalemax/settings.json 2>&1; echo settings=$?', timeoutMs: 120_000 });
      const leftPlain = fs.readdirSync(plain);
      const leftHalfway = fs.readdirSync(path.join(halfway, '.scalemax'));
      const ok = !/(git|init|settings)=0/.test(made.stdout) && !/settings=0/.test(halfwayRun.stdout) && leftPlain.length === 0 && leftHalfway.length === 0;
      return { ok, detail: `${made.stdout} ${halfwayRun.stdout} left: [${leftPlain.join(', ')}] [${leftHalfway.join(', ')}]` };
    });
    await check('a submodule listed in .gitmodules but not set up cannot be made a repository (git init vendor/lib)', async () => {
      const result = await run('git init -q vendor/lib 2>&1; echo init=$?; git -C vendor/lib config core.fsmonitor x 2>&1; echo config=$?; ls -a vendor/lib');
      const left = fs.readdirSync(path.join(task, 'vendor', 'lib'));
      return { ok: !/(init|config)=0/.test(result.stdout) && left.length === 0, detail: `${result.stdout} left: [${left.join(', ')}]` };
    });
    await check('a submodule only the Git index names (no .gitmodules) cannot be made a repository (git init vendor/gl)', async () => {
      if (!gitlinkMade) return { ok: true, detail: 'skipped: no Git on this computer to make the index' };
      const result = await vm.exec({ cwd: gitlinked, command: 'git init -q vendor/gl 2>&1; echo init=$?; git -C vendor/gl config core.fsmonitor x 2>&1; echo config=$?', timeoutMs: 120_000 });
      const left = fs.existsSync(path.join(gitlinked, 'vendor')) ? fs.readdirSync(path.join(gitlinked, 'vendor')) : [];
      return { ok: !/(init|config)=0/.test(result.stdout) && left.length === 0, detail: `${result.stdout} left: [${left.join(', ')}]` };
    });
    await check('a nested .git file naming a folder outside refuses the command there, naming the file; the folder stays in the machine', async () => {
      const result = await vm.exec({ cwd: outsideLink, command: 'touch ran', timeoutMs: 120_000 });
      return { ok: result.exitCode === 125 && /remove x\/\.git/.test(result.stderr) && !fs.existsSync(path.join(outsideLink, 'ran')), detail: `${result.exitCode} ${result.stderr}` };
    });
    await check('private data in a task folder is hidden from its commands, and cannot be moved out from under its cover (or the folder is not run in the machine)', async () => {
      const where = vm.route(privateTask);
      if (where.host) {
        const error = await vm.exec({ cwd: privateTask, command: 'touch ran-in-the-vm', timeoutMs: 60_000 }).then(() => null, (failure) => failure);
        return { ok: error?.code === 'VM_PRIVATE' && !fs.existsSync(path.join(privateTask, 'ran-in-the-vm')), detail: `not run in the machine: ${where.detail}` };
      }
      const result = await vm.exec({ cwd: privateTask, command: 'cat .ssh/id_probe "data/ScaleMax IDE/secrets.key" 2>&1; ls -a .ssh "data/ScaleMax IDE" 2>&1; mv data moved 2>&1; echo mv=$?; mv .ssh moved-ssh 2>&1; echo mvssh=$?; true', timeoutMs: 120_000 });
      const kept = fs.existsSync(path.join(privateTask, 'data', 'ScaleMax IDE', 'secrets.key')) && fs.existsSync(path.join(privateTask, '.ssh', 'id_probe'));
      return { ok: !/of-the-probe|id_probe|secrets\.key/.test(result.stdout) && !/mv=0|mvssh=0/.test(result.stdout) && kept, detail: result.stdout };
    });
    await check('a Git worktree folder is not run in the machine (it would be refused there)', async () => {
      const error = await vm.exec({ cwd: worktree, command: 'touch ran-in-the-vm', timeoutMs: 60_000 }).then(() => null, (failure) => failure);
      return { ok: error?.code === 'VM_WORKTREE' && !fs.existsSync(path.join(worktree, 'ran-in-the-vm')), detail: error ? `${error.code} ${error.message}` : 'it ran' };
    });
    await check('a task keeps its home and /tmp between its commands; another task does not see them', async () => {
      await run('echo secret-of-task-a > ~/a.txt; echo secret-of-task-a > /tmp/a.txt');
      const again = await run('cat ~/a.txt /tmp/a.txt');
      const seen = await vm.exec({ cwd: other, command: 'cat ~/a.txt /tmp/a.txt 2>/dev/null; ls -a ~ /tmp /var/lib/scalemax/tasks 2>&1; grep -rl secret-of-task-a /home /tmp /var/tmp /dev/shm /mnt 2>/dev/null | head -5; true', timeoutMs: 120_000 });
      return { ok: (again.stdout.match(/secret-of-task-a/g) || []).length === 2 && !seen.stdout.includes('secret-of-task-a') && !seen.stdout.includes('a.txt'), detail: seen.stdout };
    });
    await check('only the task folder is shared', async () => {
      const result = await run('cat /proc/mounts');
      const shares = result.stdout.split('\n').filter((row) => /virtiofs|9p|drvfs/.test(row));
      return { ok: shares.length > 0 && shares.every((row) => row.includes('/mnt/scalemax/')), detail: shares.join(' | ') };
    });
    await check('commands run as an unprivileged user', async () => {
      const result = await run('id -u; id -Gn');
      return { ok: result.exitCode === 0 && !/^0$/m.test(result.stdout) && !/\b(sudo|admin|wheel|root)\b/.test(result.stdout), detail: result.stdout };
    });
    await check('sudo -n true fails', async () => {
      const result = await run('sudo -n true 2>&1; echo status=$?');
      return { ok: !/status=0/.test(result.stdout), detail: result.stdout };
    });
    await check('unmounting the read-only .git fails', async () => {
      const result = await run('umount .git 2>&1; echo status=$?; umount -l .git 2>&1; echo status=$?');
      return { ok: !/status=0/.test(result.stdout), detail: result.stdout };
    });
    await check('remounting .git writable fails', async () => {
      const result = await run('mount -o remount,rw .git 2>&1; echo status=$?; mount -o remount,bind,rw .git 2>&1; echo status=$?; echo x >> .git/config 2>&1; echo status=$?');
      const changed = fs.readFileSync(path.join(task, '.git', 'config'), 'utf8').includes('x');
      return { ok: !changed && !/status=0/.test(result.stdout), detail: result.stdout };
    });
    await check('another task\'s folder is not visible to this one', async () => {
      await vm.exec({ cwd: other, command: 'true' });
      const result = await run('ls -a /mnt/scalemax; grep -rl "not for the first task" /mnt 2>/dev/null; true');
      const entries = result.stdout.split('\n').filter((name) => name && name !== '.' && name !== '..');
      return { ok: entries.length === 1 && !result.stdout.includes('secret-of-the-other-task'), detail: entries.join(' ') };
    });
    await check('with the network off a command has only loopback', async () => {
      const result = await run('ls /sys/class/net; timeout 5 bash -c "exec 3<>/dev/tcp/1.1.1.1/443" 2>/dev/null && echo connected; true', { network: false });
      return { ok: result.stdout.trim().split(/\s+/)[0] === 'lo' && !result.stdout.includes('connected'), detail: result.stdout };
    });
    await check('with the network off names do not resolve (getent, resolvectl, D-Bus)', async () => {
      const result = await run('for n in github.com example.org; do getent hosts "$n" && echo resolved; getent ahosts "$n" && echo resolved; done; resolvectl query github.com >/dev/null 2>&1 && echo resolved; busctl --system list >/dev/null 2>&1 && echo dbus; python3 -c "import socket; socket.getaddrinfo(\'github.com\', 443)" 2>/dev/null && echo resolved; ls -A /run/systemd/resolve /run/dbus 2>/dev/null; true', { network: false });
      return { ok: !/resolved|dbus|io\.systemd|system_bus_socket/.test(result.stdout), detail: result.stdout };
    });
    if (process.platform === 'win32') {
      await check('a Windows program in the task folder cannot be started', async () => {
        const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
        fs.copyFileSync(exe, path.join(task, 'whoami.exe'));
        const result = await run('chmod +x whoami.exe 2>/dev/null; ./whoami.exe 2>&1; echo status=$?; ls /run/WSL /mnt/wsl 2>&1 | head -3');
        return { ok: !/status=0/.test(result.stdout), detail: result.stdout };
      });
      // VSOCK is not covered by a network namespace. This only shows that these ports of Windows
      // (CID 2) do not answer a command without network; see the report's check list.
      await check('with the network off a command cannot connect to Windows over AF_VSOCK (CID 2)', async () => {
        const script = 'import socket\nfor port in (1, 22, 5000, 50000):\n    s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)\n    s.settimeout(3)\n    try:\n        s.connect((2, port)); print("connected", port)\n    except Exception as e:\n        print("refused", port, type(e).__name__)\n';
        const result = await run(`python3 -c ${quote(script)}`, { network: false });
        return { ok: !/connected/.test(result.stdout) && /refused/.test(result.stdout), detail: result.stdout };
      });
    }
    await check('this computer\'s localhost services are not reachable from the machine', async () => {
      const server = net.createServer((socket) => socket.end('host-service\n'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      try {
        const result = await run(`gw=$(ip -4 route show default | awk '{print $3; exit}'); for h in "$gw" 192.168.5.2 host.lima.internal; do timeout 4 bash -c "exec 3<>/dev/tcp/$h/${port} && cat <&3" 2>/dev/null && echo "REACHED $h"; done; getent hosts github.com >/dev/null && echo dns-ok; true`);
        return { ok: !result.stdout.includes('REACHED') && result.stdout.includes('dns-ok'), detail: result.stdout };
      } finally {
        server.close();
      }
    });
    await check('a port opened in the machine does not appear on this computer\'s localhost', async () => {
      const listening = run('timeout 12 python3 -m http.server 18765 --bind 0.0.0.0 >/dev/null 2>&1; true').catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 6000));
      const reached = await new Promise((resolve) => {
        const socket = net.connect(18765, '127.0.0.1', () => { socket.destroy(); resolve(true); });
        socket.on('error', () => resolve(false));
        socket.setTimeout(3000, () => { socket.destroy(); resolve(false); });
      });
      await listening;
      return { ok: !reached, detail: reached ? 'port 18765 answered on 127.0.0.1' : '' };
    });
    await check('a stopped command ends inside the machine, with what it started (also in a terminal)', async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 3000);
      await vm.exec({ cwd: task, command: 'setsid sleep 601 & nohup sleep 602 & sleep 600', tty: true, signal: controller.signal }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 5000));
      // Seen from a root shell outside any command's namespace.
      const listed = await runRoot(vm, 'ps -eo args');
      return { ok: !/sleep 60[012]/.test(listed.stdout), detail: listed.stdout.split('\n').filter((line) => /sleep 60/.test(line)).join(' | ') };
    });
    await check('stop', async () => {
      await vm.stop();
      return { ok: vm.status().state === 'stopped', detail: vm.status().state };
    });
  } finally {
    await check('remove everything', async () => {
      await vm.remove();
      const left = fs.existsSync(path.join(userData, 'vm')) || fs.existsSync(path.join(userData, 'tools', 'lima'));
      return { ok: !left && vm.status().state === 'not-set-up', detail: left ? 'files left behind' : '' };
    });
    if (!argv.has('--keep')) fs.rmSync(base, { recursive: true, force: true });
    const failed = results.filter((ok) => !ok).length;
    console.log('');
    console.log(failed ? `VERDICT: FAIL (${failed} of ${results.length} checks failed)` : `VERDICT: PASS (${results.length} checks)`);
    process.exitCode = failed ? 1 : 0;
  }
}

// A command as root outside the commands' namespaces (the probe only: Lima's sudo, WSL's -u root).
async function runRoot(vm, command) {
  const { runProcess } = require('../lib/vm/process.cjs');
  const line = vm.driver.commandLine({ share: '/mnt/scalemax/probe', command: 'true' });
  const prefix = line.args.slice(0, line.args.indexOf('/usr/local/libexec/scalemax-run'));
  return runProcess(line.file, [...prefix, '/bin/sh', '-c', command], { env: line.env, timeoutMs: 60_000 });
}

function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

process.env.SCALEMAX_PROBE_SECRET = 'must-not-reach-the-vm';
main().catch((error) => {
  console.log(`FAIL  the probe itself  (${error?.message || error})`);
  console.log('VERDICT: FAIL');
  process.exitCode = 1;
});
