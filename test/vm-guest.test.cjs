'use strict';
// What runs inside the Cowork virtual machine (lib/vm/guest.cjs), checked as text: it needs root,
// namespaces and a Linux guest to run, which tests do not have. bash -n checks that it parses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guest = require('../lib/vm/guest.cjs');

const { RUNNER, provisionScript, runArgs, RUN_PATH } = guest;
const lines = (text) => text.split('\n').map((line) => line.trim());

test('item 1: the command runs as the folder owner with no groups, no new privileges and no capabilities', () => {
  const setpriv = RUNNER.slice(RUNNER.indexOf('run=(setpriv'), RUNNER.indexOf('PATH=/usr/local/sbin'));
  for (const flag of ['--reuid="$uid"', '--regid="$gid"', '--clear-groups', '--no-new-privs', '--inh-caps=-all', '--ambient-caps=-all', '--bounding-set=-all']) {
    assert.ok(setpriv.includes(flag), flag);
  }
  assert.match(RUNNER, /\[ "\$uid" != 0 \] \|\| \{ say 'the task folder belongs to root'; exit 125; \}/, 'never as root');
  assert.match(RUNNER, /\[ "\$\(id -u\)" = 0 \] \|\| \{ say 'the command wrapper must start as root'/);
  // Every way the command is started goes through the dropped identity.
  for (const start of RUNNER.split('\n').filter((line) => /script -q|bash -c "\$c"/.test(line))) assert.match(start, /"\$\{run\[@\]\}"/, start);
  assert.match(RUNNER, /env -i HOME=\/home\/cowork USER=cowork/, 'no environment of root or the host');
});

test('item 1: provisioning makes "cowork" without sudo or admin groups, and the wrapper root-owned', () => {
  for (const driver of ['lima', 'wsl']) {
    const text = provisionScript({ driver });
    assert.match(text, /useradd --non-unique --uid "\$uid" --gid "\$gid" --no-create-home --home-dir \/home\/cowork --shell \/bin\/bash cowork/);
    assert.match(text, /for g in sudo admin wheel adm lxd docker kvm libvirt; do gpasswd -d cowork "\$g"/);
    assert.match(text, /rm -f \/etc\/sudoers\.d\/cowork/);
    assert.doesNotMatch(text, /usermod -aG|NOPASSWD|sudoers.*cowork ALL/);
    assert.match(text, new RegExp(`chown root:root ${RUN_PATH}\\.new\\nchmod 0755 ${RUN_PATH}\\.new\\nmv -f ${RUN_PATH}\\.new ${RUN_PATH}`));
    assert.ok(text.includes(RUNNER), 'the wrapper is installed as it is');
    assert.match(text, /\[ -n "\$uid" \] && \[ "\$uid" != 0 \]/);
  }
  assert.match(provisionScript({ driver: 'wsl' }), /uid=1000; gid=1000/);
  assert.match(provisionScript({ driver: 'lima' }), /LIMA_CIDATA_USER/);
  assert.throws(() => provisionScript({ driver: 'other' }));
});

test('item 2: each command has its own mount and PID namespace where only its folder is under /mnt/scalemax', () => {
  assert.match(RUNNER, /exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc -- "\$0" --inner/);
  const order = ['mount --bind -- "$share" "$own"', 'mount -t tmpfs -o mode=0755,size=1m scalemax-tasks /mnt/scalemax', 'mount --move -- "$own" "$share"'];
  let at = 0;
  for (const step of order) {
    const index = RUNNER.indexOf(step, at);
    assert.ok(index > at, step);
    at = index;
  }
  assert.match(RUNNER, /for d in \/home \/root \/run\/user \/run\/dbus; do/, 'other homes (the Lima user\'s start files) and buses are hidden');
  assert.match(RUNNER, /case "\$1" in \/mnt\/scalemax\/\*\/\*\|\*\.\.\*\) say/, 'only a top-level task folder');
});

test('item 2: the Git folders and .scalemax/settings.json are read-only binds, inside the folder only', () => {
  assert.match(RUNNER, /mount --bind -- "\$r" "\$r" && mount -o remount,bind,ro -- "\$r"/);
  assert.ok(lines(RUNNER).includes('protect .git'));
  assert.ok(lines(RUNNER).includes('protect .scalemax/settings.json'));
  assert.match(RUNNER, /case "\$r" in "\$share"\|"\$share"\/\*\) ;; \*\) return 0 ;; esac/, 'a link out of the folder is not followed');
  assert.match(RUNNER, /case "\$rel" in ''\|\/\*\|\.\.\|\.\.\/\*\|\*\/\.\.\|\*\/\.\.\/\*\) continue ;; esac/);
  assert.match(RUNNER, /could not be made read-only, so the command did not run"; exit 125/, 'fails closed');
  // Protection happens before the identity is dropped.
  assert.ok(RUNNER.indexOf('protect .git\n') < RUNNER.indexOf('run=(setpriv'));
});

test('item 6: without network a command gets a network namespace with only loopback', () => {
  assert.match(RUNNER, /exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --net -- "\$0" --inner "\$1" "\$2" "\$3" off/);
  assert.match(RUNNER, /\[ "\$net" = on \] \|\| ip link set lo up/);
  assert.match(RUNNER, /if \[ "\$net" = on \] && \[ ! -e \/run\/scalemax\/firewall \]; then\n\s+net=off/, 'no firewall: no network, never the host');
});

test('item 6: with network the command user cannot open connections to the host gateway; DNS and replies stay', () => {
  const text = provisionScript({ driver: 'lima' });
  assert.match(text, /gw=\$\(ip -4 route show default/);
  assert.match(text, /hosts="\$hosts 192\.168\.5\.2"/, 'Lima\'s host address');
  assert.match(text, /ct state established,related accept\n\s+meta skuid != \$uid accept\n\s+ip daddr \{ \$set \} udp dport 53 accept\n\s+ip daddr \{ \$set \} tcp dport 53 accept\n\s+ip daddr \{ \$set \} drop/);
  assert.match(text, /iptables -A SCALEMAX -m owner ! --uid-owner "\$uid" -j RETURN/);
  assert.match(text, /iptables -A SCALEMAX -d "\$h" -j DROP/);
  assert.match(text, /touch \/run\/scalemax\/firewall; else echo 'scalemax: no firewall/);
  assert.ok(text.indexOf('/run/scalemax/firewall; else') < text.lastIndexOf('touch /run/scalemax/ready'));
});

test('item 11: what a command started ends with it, a terminal\'s session included', () => {
  assert.match(RUNNER, /--pid --fork --kill-child --mount-proc/);
  assert.match(RUNNER, /wait -n -p done "\$p" "\$w"/);
  assert.match(RUNNER, /kill -TERM -1 2>\/dev\/null\n\s+sleep 2\n\s+exit 143/);
  assert.match(RUNNER, /# PID 1 ends here: whatever the command left running in this namespace ends with it\.\nexit \$s/);
});

test('the guest argv: the command is one argument, the folder and paths are checked', () => {
  const hostile = `echo "$(id)"; rm -rf / ' \` ; exit`;
  assert.deepEqual(runArgs({ share: '/mnt/scalemax/p-1', command: hostile, mode: 'pipe', network: false, protect: ['.git', 'a/.git', '../x', '/etc', 'a/../b', 'ok/.git'] }),
    [RUN_PATH, '/mnt/scalemax/p-1', hostile, 'pipe', 'off', '.git', 'a/.git', 'ok/.git']);
  for (const share of ['/home/me', '/mnt/scalemax/../etc', '/mnt/scalemax/a/b', '/mnt/scalemax/A B']) assert.throws(() => runArgs({ share, command: 'ls' }), { code: 'VM_BAD_FOLDER' }, share);
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p', command: 'ls', mode: 'x' }), { code: 'INVALID_COMMAND' });
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p', command: ' ' }), { code: 'INVALID_COMMAND' });
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p', command: 'ls', protect: Array.from({ length: 17 }, (_, i) => `m${i}/.git`) }), { code: 'VM_TOO_MANY_GIT' });
});

test('the wrapper and the set-up parse as bash', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-guest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of [['runner', RUNNER], ['lima', provisionScript({ driver: 'lima' })], ['wsl', provisionScript({ driver: 'wsl' })]]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const result = spawnSync('/bin/bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});
