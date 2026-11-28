#!/usr/bin/env node
'use strict';
// Checks Cowork's virtual machine (lib/vm) on a real computer, end to end, in a throwaway profile:
// set up (download and verify), boot, run a command, write a file through the shared folder,
// check that the host's ~/.ssh, home folder, SSH agent and environment are not visible inside,
// that a Git folder is read-only there, then stop and remove everything.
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
  console.log(`Profile: ${userData}`);
  console.log(`Task folder: ${task}`);
  let stage = '';
  const vm = createVm({
    driver: hostDriver({ userData }),
    scan: (root) => scanGitAsync(root, { budgetMs: 4000 }),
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
      const result = await run('ls /sys/class/net; getent hosts github.com && echo resolved; true', { network: false });
      return { ok: result.stdout.trim().split(/\s+/)[0] === 'lo' && !result.stdout.includes('resolved'), detail: result.stdout };
    });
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
