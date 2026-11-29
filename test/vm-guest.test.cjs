'use strict';
// What runs inside the Cowork virtual machine (lib/vm/guest.cjs), checked as text: it needs root,
// namespaces and a Linux guest to run, which tests do not have. bash -n checks that it parses.
// The .git and settings guard (GIT_GUARD) also runs here for real, on real folders, with
// stand-ins for its three root-only helpers (the binds, the mount check, the refusal).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guest = require('../lib/vm/guest.cjs');
const { guestMount, MAX_PRIVATE } = require('../lib/vm/common.cjs');

const { RUNNER, provisionScript, runArgs, runnerScript, RUN_PATH } = guest;
const lines = (text) => text.split('\n').map((line) => line.trim());
const WSL_RUNNER = runnerScript('wsl');
// The block that runs only when the network is off.
const offline = (text) => text.slice(text.indexOf('if [ "$net" = off ]; then'), text.indexOf('ro_onto() {'));

test('item 1: the command runs as the command user with no groups, no new privileges and no capabilities', () => {
  const setpriv = RUNNER.slice(RUNNER.indexOf('run=('), RUNNER.indexOf('PATH=/usr/local/sbin'));
  // Fix round 1, I2 (real Mac): the command gets an empty session keyring of its own first (it
  // inherited the Lima login's, which held the Lima user's keys), by perl, before the drop.
  assert.match(setpriv, /^run=\(perl -e "\$keyjoin" -- "\$knr" "\$snr" "\$kfilter" setpriv /);
  assert.match(RUNNER, /case "\$\(uname -m\)" in aarch64\) knr=219 snr=277 ;; x86_64\) knr=250 snr=317 ;; \*\) refuse/);
  for (const flag of ['--reuid="$uid"', '--regid="$gid"', '--clear-groups', '--no-new-privs', '--inh-caps=-all', '--ambient-caps=-all', '--bounding-set=-all']) {
    assert.ok(setpriv.includes(flag), flag);
  }
  // Real Mac, first run: Apple's virtiofs shows every file as owned by whoever asks (root sees
  // root), so the share's owner refused every command. The uid is the command user's.
  assert.match(RUNNER, /uid=\$\(id -u cowork 2>\/dev\/null\) gid=\$\(id -g cowork 2>\/dev\/null\)/);
  assert.match(RUNNER, /\[\[ "\$uid" =~ \^\[1-9\]\[0-9\]\*\$ \]\] && \[\[ "\$gid" =~ \^\[1-9\]\[0-9\]\*\$ \]\] \|\| \{ say 'the command user of the virtual machine is missing or is root/, 'never as root');
  assert.doesNotMatch(RUNNER, /stat -c %[ug] -- "\$share"/, 'not the owner the share reports');
  assert.match(RUNNER, /\[ "\$\(id -u\)" = 0 \] \|\| \{ say 'the command wrapper must start as root'/);
  // Every way the command is started goes through the dropped identity, without the lock.
  const starts = RUNNER.split('\n').filter((line) => /script -q|bash -c "\$c"/.test(line));
  assert.equal(starts.length, 3);
  for (const start of starts) {
    assert.match(start, /"\$\{run\[@\]\}"/, start);
    assert.match(start, / 9>&- &/, 'the task lock is not handed to the command');
  }
  assert.match(RUNNER, /env -i HOME=\/home\/cowork USER=cowork/, 'no environment of root or the host');
});

test('item 1: provisioning makes "cowork" without sudo, login or admin groups, and the wrapper root-owned', () => {
  for (const [driver, uidMode] of [['lima', 'own'], ['lima', 'host'], ['wsl', 'own']]) {
    const text = provisionScript({ driver, uidMode });
    assert.match(text, /useradd --non-unique --uid "\$uid" --gid "\$gid" --no-create-home --home-dir \/home\/cowork --shell \/usr\/sbin\/nologin cowork/);
    assert.match(text, /useradd --system --uid "\$uid" --gid "\$gid" --no-create-home --home-dir \/home\/cowork --shell \/usr\/sbin\/nologin cowork/);
    assert.match(text, /for g in sudo admin wheel adm lxd docker kvm libvirt systemd-journal; do gpasswd -d cowork "\$g"/);
    assert.match(text, /rm -f \/etc\/sudoers\.d\/cowork/);
    assert.doesNotMatch(text, /usermod -aG|NOPASSWD|sudoers.*cowork ALL/);
    assert.match(text, new RegExp(`chown root:root ${RUN_PATH}\\.new\\nchmod 0755 ${RUN_PATH}\\.new\\nmv -f ${RUN_PATH}\\.new ${RUN_PATH}`));
    assert.ok(text.includes(runnerScript(driver)), 'the wrapper for that driver is installed as it is');
    assert.match(text, /\[\[ "\$uid" =~ \^\[1-9\]\[0-9\]\*\$ \]\] && \[\[ "\$gid" =~ \^\[1-9\]\[0-9\]\*\$ \]\] \|\| \{ echo 'scalemax: no user for commands'/);
    // Fix round 1 (real Mac): a left-over account with other ids goes (usermod refused while the
    // Lima user's processes ran under its uid), and so do the tasks' files (M7 b).
    assert.match(text, /if getent passwd cowork >\/dev\/null && \{ \[ "\$\(id -u cowork\)" != "\$uid" \] \|\| \[ "\$\(id -g cowork\)" != "\$gid" \]; \}; then\n  userdel -f cowork >\/dev\/null 2>&1 \|\| true\n  rm -rf --one-file-system \/var\/lib\/scalemax\/tasks\nfi/);
    assert.match(text, /\[ "\$\(id -u cowork\)" = "\$uid" \] && \[ "\$\(id -g cowork\)" = "\$gid" \] \|\| \{ echo 'scalemax: the command user could not be set up' >&2; echo [^\n]* >\/run\/scalemax\/failed; exit 1; \}/);
    assert.ok(text.indexOf('userdel -f cowork') < text.indexOf('useradd'), 'removed before it is made again');
  }
  // Fix round 2, I8: WSL too has ids of its own, not 1000 (the user's account in their other
  // distributions, on the same kernel).
  assert.match(provisionScript({ driver: 'wsl' }), /uid=499; gid=499; unique=1\n/);
  assert.doesNotMatch(provisionScript({ driver: 'wsl' }), /\b1000\b/);
  assert.throws(() => provisionScript({ driver: 'wsl', uidMode: 'host' }), TypeError);
  // Fix round 1, I4: on vz an account of its own, refused when another account has the ids.
  const own = provisionScript({ driver: 'lima', uidMode: 'own' });
  assert.equal(guest.COWORK_ID, 499, 'in the system range: journald keeps its messages in the system journal');
  assert.match(own, /uid=499; gid=499; unique=1\n/);
  assert.match(own, /n=\$\(getent passwd "\$uid" \| cut -d: -f1\) \|\| true\n\[ -z "\$n" \] \|\| \[ "\$n" = cowork \] \|\| \{ echo 'scalemax: uid 499 belongs to another account/);
  assert.match(own, /n=\$\(getent group "\$gid" \| cut -d: -f1\) \|\| true\n\[ -z "\$n" \] \|\| \[ "\$n" = cowork \] \|\| \{ echo 'scalemax: gid 499 belongs to another group/);
  assert.doesNotMatch(own, /\{\{/, 'no template at all');
  assert.equal(provisionScript({ driver: 'lima' }), own, 'the default');
  // 9p (Linux hosts): the host uid, by Lima's numeric template variable, checked as a number
  // before use (M7 a); a host user named cowork is refused (M7 c).
  const host = provisionScript({ driver: 'lima', uidMode: 'host' });
  assert.doesNotMatch(host, /LIMA_CIDATA|\{\{\.User\}\}/);
  assert.match(host, /host='\{\{\.UID\}\}'\n\[\[ "\$host" =~ \^\[1-9\]\[0-9\]\*\$ \]\] \|\| \{ echo 'scalemax: no user for commands' >&2; echo [^\n]* >\/run\/scalemax\/failed; exit 1; \}\nuid=\$host; unique=\n/);
  assert.match(host, /\[ "\$\(getent passwd "\$uid" \| cut -d: -f1\)" != cowork \] \|\| \{ echo 'scalemax: the user of the virtual machine is named cowork/);
  // Lima reads the whole script as a Go template: nothing else in it may look like one.
  assert.equal((host.match(/\{\{/g) || []).length, 1);
  assert.doesNotMatch(provisionScript({ driver: 'wsl' }), /\{\{/);
  // I2: no kernel keys for anyone but root (Lima only: on WSL the kernel is the user's too).
  for (const text of [own, host]) {
    assert.match(text, /sysctl -q -w kernel\.keys\.maxkeys=1 kernel\.keys\.maxbytes=1\n\[ "\$\(cat \/proc\/sys\/kernel\/keys\/maxkeys\)" = 1 \] && \[ "\$\(cat \/proc\/sys\/kernel\/keys\/maxbytes\)" = 1 \] \|\| \{ echo/);
    assert.ok(text.indexOf('kernel.keys.maxkeys') < text.indexOf(`touch ${guest.STATE_DIR}/ready`));
  }
  assert.doesNotMatch(provisionScript({ driver: 'wsl' }), /kernel\.keys/);
  assert.match(RUNNER, /\[ "\$\(cat \/proc\/sys\/kernel\/keys\/maxkeys 2>\/dev\/null\)" = 1 \] && \[ "\$\(cat \/proc\/sys\/kernel\/keys\/maxbytes 2>\/dev\/null\)" = 1 \] \|\| \{ say 'kernel keys are not turned off/, 'the wrapper refuses without');
  assert.doesNotMatch(WSL_RUNNER, /kernel\/keys/);
  assert.throws(() => provisionScript({ driver: 'lima', uidMode: 'other' }));
  assert.throws(() => provisionScript({ driver: 'other' }));
  assert.throws(() => runnerScript('other'));
});

test('item 2: each command has its own mount, PID and IPC namespace where only its folder is under /mnt/scalemax', () => {
  // Fix round 1, I3: a cgroup namespace too, in both modes.
  assert.match(RUNNER, /exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --cgroup -- "\$0" --inner/);
  assert.match(RUNNER, /exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --cgroup --net -- "\$0" --inner/);
  // Real Mac: covered by the tmpfs only, the other folders were still listed in
  // /proc/self/mountinfo. They are unmounted in the command's namespace first, and checked gone.
  const order = ['mount --bind -- "$share" "$own"', `awk '$5 ~ "^/mnt/scalemax/" { print $5 }' /proc/self/mountinfo | sort -r -u >"$work/shares"`,
    'umount -l -- "$d" 2>/dev/null || refuse', `! awk '$5 ~ "^/mnt/scalemax/" { found = 1 } END { exit !found }' /proc/self/mountinfo || refuse`,
    'mount -t tmpfs -o mode=0755,size=1m scalemax-tasks /mnt/scalemax', 'mount --move -- "$own" "$share"'];
  let at = 0;
  for (const step of order) {
    const index = RUNNER.indexOf(step, at);
    assert.ok(index > at, step);
    at = index;
  }
  assert.match(RUNNER, /for d in \/home \/root \/run\/user \/run\/dbus; do/, 'other homes (the Lima user\'s start files) and buses are hidden');
  assert.match(RUNNER, /case "\$1" in \/mnt\/scalemax\/\*\/\*\|\*\.\.\*\) say/, 'only a top-level task folder');
  assert.ok(RUNNER.includes(`[ $# -ge 5 ] && [ $# -le ${5 + MAX_PRIVATE + 64} ]`), `the folder, command, mode, network, task tag, at most ${MAX_PRIVATE} private paths and at most 64 submodule paths`);
  assert.ok(MAX_PRIVATE >= require('../lib/private-paths.cjs').LINUX_HOME_SECRETS.length + 1);
  assert.match(RUNNER, /\[\[ "\$5" =~ \^\(\[0-9a-f\]\{12\}\|none\)\$ \]\]/);
});

// ---- B: .git entries and hook settings ---------------------------------------------------------

test('B: the wrapper itself finds every .git entry (folders, files, links, any depth), within bounds', () => {
  assert.ok(RUNNER.includes(guest.GIT_GUARD) && WSL_RUNNER.includes(guest.GIT_GUARD), 'both drivers');
  assert.ok(RUNNER.includes(`timeout -s KILL ${guest.GIT_SECONDS} find -P "$share" -ignore_readdir_race -name .git -prune -print0 >"$work/git"`), 'no type filter: folders, files and links; never followed; an entry removed meanwhile is no error (I5)');
  assert.match(RUNNER, /124\|137\) refuse "this folder is too large to check for \.git entries in time/, 'a search cut off by its time limit refuses the command');
  assert.match(RUNNER, /\*\) refuse "this folder could not be searched for \.git entries"/, 'so does any other failure of the search');
  assert.ok(RUNNER.includes(`[ "$n" -le ${guest.GIT_LIMIT} ] || refuse "this folder holds more than ${guest.GIT_LIMIT} .git entries`), 'a bound on their number');
  assert.match(RUNNER, /case "\$\(kind "\$g"\)" in\n  l\)\n    refuse "\$rel is a link" ;;/, 'a .git link is refused');
  // Fix round 1 (real Mac): what an entry is comes from one lstat, not from tests in a row that a
  // command of the same task, started together, could fall between.
  assert.match(RUNNER, /kind\(\) \{\n  case "\$\(stat -c %F -- "\$1" 2>\/dev\/null\)" in\n    directory\) echo d ;;\n    'regular file'\|'regular empty file'\) echo f ;;\n    'symbolic link'\) echo l ;;\n    ''\) echo none ;;\n    \*\) echo o ;;/);
  const guardText = guest.GIT_GUARD.slice(guest.GIT_GUARD.indexOf('git_entry() {'));
  assert.doesNotMatch(guardText.slice(0, guardText.indexOf('is_hit() {')), /\[ -[LdfE] "\$g" \]/, 'git_entry tests the entry only through kind');
  assert.doesNotMatch(guest.GIT_GUARD.slice(guest.GIT_GUARD.indexOf('settings_guard() {')), /elif \[ -e/, 'nor does settings_guard');
});

test('B: a .git file is bound read-only over itself, then the folder its gitdir names (inside, no links) and its commondir', () => {
  const entry = RUNNER.slice(RUNNER.indexOf('git_entry() {'), RUNNER.indexOf('place() {'));
  const file = entry.slice(entry.indexOf('  f)\n'));
  assert.ok(file.indexOf('ro_onto self "$g"') < file.indexOf('one_line "$g"'), 'read only after it cannot change');
  assert.match(file, /stat -c %h -- "\$g"/, 'no other names for the file');
  assert.match(file, /'gitdir: '\?\*\) t=\$\{LINE#gitdir: \}/);
  assert.match(file, /inside_dir "\$t" "\$rel"/);
  assert.match(RUNNER, /R=\$\(realpath -e -- "\$1" 2>\/dev\/null\) \|\| refuse "\$2 names a Git folder that is not in this task's folder \(remove \$2 to run commands here\)"/);
  assert.match(RUNNER, /\[ "\$R" = "\$\(realpath -m -s -- "\$1" 2>\/dev\/null\)" \] \|\| refuse "\$2 names its Git folder through a link \(remove \$2 to run commands here\)"/);
  assert.match(RUNNER, /case "\$R" in "\$share"\/\*\) ;; \*\) refuse "\$2 names a Git folder outside this task's folder \(remove \$2 to run commands here\)" ;; esac/);
  const targets = RUNNER.slice(RUNNER.indexOf('# The Git folders .git files name'), RUNNER.indexOf('settings_guard() {'));
  assert.match(targets, /ro_onto self "\$g" \|\| refuse/);
  assert.match(targets, /git_common "\$g"/);
  assert.match(RUNNER, /git_common\(\) \{[\s\S]*inside_dir "\$c" "\$2\/commondir"\n\s+ro_onto self "\$R"/);
});

test('B: binds go onto what was opened (a descriptor), read-only from the start, and are checked from inside', () => {
  const helpers = guest.MOUNT_HELPERS;
  assert.ok(RUNNER.includes(helpers));
  const bind = helpers.slice(helpers.indexOf('ro_onto() {'), helpers.indexOf('ro_mounted() {'));
  assert.match(bind, /exec 3<"\$2" \|\| exit 1/);
  assert.match(bind, /\[ "\$\(readlink \/proc\/self\/fd\/3\)" = "\$2" \] \|\| exit 1/, 'what was opened is still that path');
  assert.match(bind, /mount -c --rbind "\$src" "\$st" \|\| exit 1\n\s+mount -c -o remount,bind,ro "\$st" && mount -c --rbind "\$st" \/proc\/self\/fd\/3/, 'staged read-only, then onto the descriptor, never a path looked up again');
  assert.match(bind, /timeout -s KILL 20/, 'a FIFO cannot hang it');
  const check = helpers.slice(helpers.indexOf('ro_mounted() {'));
  assert.match(check, /\[ "\$\(realpath -e -- "\$1" 2>\/dev\/null\)" = "\$1" \] \|\| return 1/);
  assert.match(check, /findmnt -rn -o VFS-OPTIONS "-\$2" "\$1"/);
  assert.match(check, /case ",\$o," in \*,ro,\*\) return 0 ;; esac/);
  assert.match(RUNNER, /ro_mounted "\$p" M \|\| refuse "\$\{p#"\$share"\/\} is not read-only in the command's view"/, 'each .git and the settings path: a read-only mount point');
  assert.match(RUNNER, /ro_mounted "\$p" T \|\| refuse "the Git folder/, 'each Git folder a .git file names: on a read-only mount');
});

test('B: placeholders where the top .git or the settings do not exist: empty read-only ones from memory, removed when still empty', () => {
  assert.match(RUNNER, /if \[ "\$\(kind "\$share\/\.git"\)" = none \]; then place "\$share\/\.git" d; else git_entry "\$share\/\.git"; fi/);
  const place = RUNNER.slice(RUNNER.indexOf('make_in() {'), RUNNER.indexOf('git_guard() {'));
  assert.match(place, /mkdir -m 0755 -- "\$n"/);
  assert.match(place, /\( set -C; : >"\$n" \)/, 'never over an existing file');
  assert.match(place, /ro_onto "\$work\/empty\.d" "\$1"/);
  assert.match(place, /ro_onto "\$work\/empty\.f" "\$1"/);
  assert.match(RUNNER, /work=\$\(mktemp -d \/run\/scalemax\/cmd\.XXXXXXXX\)/, 'the empty ones live in memory (/run is a tmpfs)');
  const settings = RUNNER.slice(RUNNER.indexOf('settings_guard() {'), RUNNER.indexOf('verify_ro() {'));
  assert.match(settings, /place "\$f" f/);
  assert.match(settings, /place "\$s" d/);
  assert.match(settings, /refuse "\.scalemax is a link"/);
  // The task's last command takes them away again, only when still empty.
  const finish = RUNNER.slice(RUNNER.indexOf('finish() {'), RUNNER.indexOf('trap finish EXIT'));
  assert.match(finish, /kill -KILL -1/);
  assert.match(finish, /flock -u 9\n(\s+#[^\n]*\n)*\s+if flock -xn 9 && \[ -s "\$madefile" \]; then/);
  assert.match(finish, /if flock -xn 9 && \[ -s "\$madefile" \]; then\n\s+remove_made\n/);
  assert.ok(RUNNER.indexOf(guest.REMOVE_MADE) > 0 && RUNNER.indexOf(guest.REMOVE_MADE) < RUNNER.indexOf('trap finish EXIT'));
  assert.match(guest.REMOVE_MADE, /done < <\(LC_ALL=C sort -z -r -u -- "\$madefile"\)/, 'deepest first (real Mac: .scalemax stayed behind), whatever the locale (N1)');
  assert.match(RUNNER, /exec 9>"\/run\/scalemax\/tasks\/\$key\.users" \|\| exit 125\nlk=1\nflock -w 60 -s 9/, 'every command of the task holds the lock while it lives');
});

test('B: the search, the binds, the placeholders and the check all happen before the privilege drop', () => {
  for (const text of [RUNNER, WSL_RUNNER]) {
    const guard = text.indexOf('\nprivate_guard ${priv[@]+"${priv[@]}"}\ngit_guard ${subs[@]+"${subs[@]}"}\nsettings_guard\nverify_ro\nverify_private\n');
    assert.ok(guard > text.indexOf('mount --move -- "$own" "$share"'), 'after the task folder is in place');
    assert.ok(guard > text.indexOf('mount --bind -- "$tmp" /tmp'), 'after the task\'s own folders');
    assert.ok(guard < text.indexOf('run=(perl'), 'before the identity is dropped');
    assert.ok(guard < text.indexOf('"${run[@]}"'), 'before anything of the command runs');
  }
});

// Runs GIT_GUARD on a real folder. The three root-only helpers are stand-ins that print what
// they were asked; GNU-only tools get small stand-ins where the system has BSD ones (macOS).
const gnu = spawnSync('realpath', ['-m', '-s', '/x/../y'], { encoding: 'utf8' }).status === 0;
const python = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf8' }).status === 0;
const shims = gnu ? '' : `
realpath() { local s= m=; while [ $# -gt 0 ]; do case "$1" in -e) ;; -m) m=1 ;; -s) s=1 ;; --) shift; break ;; *) break ;; esac; shift; done
  if [ -n "$s" ]; then python3 -c 'import os, sys; print(os.path.normpath(os.path.abspath(sys.argv[1])))' "$1"; return; fi
  if [ -n "$m" ]; then python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"; return; fi
  /bin/realpath "$1"; }
stat() {
  if [ "$2" = %F ]; then
    case "$(/usr/bin/stat -f %HT -- "\${@: -1}" 2>/dev/null)" in Directory) echo directory ;; 'Regular File') echo 'regular file' ;; 'Symbolic Link') echo 'symbolic link' ;; '') return 1 ;; *) echo other ;; esac
  else /usr/bin/stat -f %l "\${@: -1}"; fi
}
timeout() { shift 3; "$@"; }
`;
function guard(t, setup, submodules = []) {
  const share = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-git-')));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-work-'));
  t.after(() => { fs.rmSync(share, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); });
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(share, file)), { recursive: true }); fs.writeFileSync(path.join(share, file), text); };
  setup({ share, write, dir: (name) => fs.mkdirSync(path.join(share, name), { recursive: true }) });
  const script = `set -u
share=${JSON.stringify(share)} work=${JSON.stringify(work)} madefile="$work/made"
refuse() { echo "REFUSE $1"; exit 125; }
ro_onto() { case "$1" in self) echo "BIND \${2#"$share"/}" ;; *) echo "EMPTY \${1##*/} \${2#"$share"/}" ;; esac; }
ro_mounted() { echo "CHECK $2 \${1#"$share"/}"; }
${shims}${guest.GIT_GUARD}
set -- ${submodules.map((x) => JSON.stringify(x)).join(' ')}
git_guard "$@"
settings_guard
verify_ro
echo DONE`;
  const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8' });
  const madeFile = path.join(work, 'made');
  const made = fs.existsSync(madeFile) ? fs.readFileSync(madeFile, 'utf8').split('\0').filter(Boolean).map((file) => file.slice(share.length + 1)) : [];
  return { out: `${result.stdout}${result.stderr}`.trim().split('\n'), code: result.status, made, share };
}
const runnable = fs.existsSync('/bin/bash') && (gnu || (python && fs.existsSync('/bin/realpath'))) ? false : 'needs bash and realpath';

test('B (run): a submodule, a worktree of a bare repository and a worktree of the main one: everything they name is read-only', { skip: runnable }, (t) => {
  const { out, code, made } = guard(t, ({ write, dir }) => {
    dir('.git/modules/sub');
    write('sub/.git', 'gitdir: ../.git/modules/sub\n');
    write('bare.git/config', '[core]\n\tbare = true\n');
    write('wt/.git', 'gitdir: ../bare.git\r\n');
    write('.git/worktrees/w2/commondir', '../..\n');
    write('w2/.git', 'gitdir: ../.git/worktrees/w2\n');
    write('deep/a/b/c/nested/.git/config', '');
    dir('.scalemax');
    write('.scalemax/settings.json', '{}');
  });
  assert.equal(code, 0, out.join('\n'));
  assert.equal(out.at(-1), 'DONE');
  for (const entry of ['.git', 'sub/.git', 'wt/.git', 'w2/.git', 'deep/a/b/c/nested/.git', '.scalemax/settings.json']) {
    assert.ok(out.includes(`BIND ${entry}`), `bound: ${entry}`);
    assert.ok(out.includes(`CHECK M ${entry}`), `checked as a read-only mount point: ${entry}`);
  }
  for (const folder of ['.git/modules/sub', 'bare.git', '.git/worktrees/w2']) {
    assert.ok(out.includes(`BIND ${folder}`), `the Git folder a .git file names: ${folder}`);
    assert.ok(out.includes(`CHECK T ${folder}`), folder);
  }
  assert.ok(out.indexOf('BIND sub/.git') < out.indexOf('BIND .git/modules/sub'), 'the file first, then what it names');
  assert.ok(out.lastIndexOf('BIND .git') > out.indexOf('BIND .git/worktrees/w2'), 'a worktree\'s commondir (the main Git folder)');
  assert.ok(out.findIndex((line) => line.startsWith('CHECK')) > out.findLastIndex((line) => line.startsWith('BIND')), 'checked after all binds');
  assert.deepEqual(made, [], 'nothing made: everything was there');
});

test('B (run): a folder without .git and .scalemax gets empty read-only placeholders, and they are listed for removal', { skip: runnable }, (t) => {
  const { out, code, made, share } = guard(t, () => {});
  assert.equal(code, 0, out.join('\n'));
  assert.deepEqual(out.slice(0, 2), ['EMPTY empty.d .git', 'EMPTY empty.d .scalemax']);
  assert.ok(out.includes('CHECK M .git') && out.includes('CHECK M .scalemax'));
  assert.deepEqual(made, ['.git', '.scalemax']);
  assert.ok(fs.statSync(path.join(share, '.git')).isDirectory() && fs.readdirSync(path.join(share, '.git')).length === 0, 'an empty folder while the command runs (the mount point)');
  const half = guard(t, ({ dir }) => dir('.scalemax'));
  assert.ok(half.out.includes('EMPTY empty.f .scalemax/settings.json'));
  assert.ok(half.out.includes('CHECK M .scalemax/settings.json'));
  assert.deepEqual(half.made, ['.git', '.scalemax/settings.json']);
  assert.equal(fs.statSync(path.join(half.share, '.scalemax', 'settings.json')).size, 0);
});

test('B (run): links, Git folders outside the task folder or reached through a link, and hard links are refused', { skip: runnable }, (t) => {
  const refused = (setup) => {
    const result = guard(t, setup);
    assert.equal(result.code, 125, result.out.join('\n'));
    assert.ok(!result.out.includes('DONE'));
    return result.out.find((line) => line.startsWith('REFUSE')) || '';
  };
  assert.equal(refused(({ share }) => fs.symlinkSync('/etc', path.join(share, '.git'))), 'REFUSE .git is a link');
  assert.equal(refused(({ share, dir }) => { dir('real'); dir('x'); fs.symlinkSync('../real', path.join(share, 'x', '.git')); }), 'REFUSE x/.git is a link');
  assert.match(refused(({ write }) => write('a/.git', 'gitdir: ../../outside-the-folder\n')), /a\/\.git names a Git folder that is not in this task's folder/);
  assert.match(refused(({ write }) => write('a/.git', `gitdir: ${os.tmpdir()}\n`)), /a\/\.git names (a Git folder outside this task's folder|its Git folder through a link)/);
  assert.match(refused(({ write, dir, share }) => { dir('real'); fs.symlinkSync('real', path.join(share, 'link')); write('a/.git', 'gitdir: ../link\n'); }), /names its Git folder through a link/);
  assert.match(refused(({ write }) => write('a/.git', 'not a git file\n')), /a\/\.git is not a Git link file/);
  assert.match(refused(({ write, share }) => { write('a/.git', 'gitdir: ../.git\n'); fs.linkSync(path.join(share, 'a', '.git'), path.join(share, 'other-name')); }), /a\/\.git has other names/);
  assert.match(refused(({ write, share }) => { write('a/.git', 'gitdir: ../g\n'); fs.mkdirSync(path.join(share, 'g')); fs.symlinkSync('/etc', path.join(share, 'g', 'commondir')); }), /g\/commondir is a link/);
  assert.match(refused(({ share }) => fs.symlinkSync('/tmp', path.join(share, '.scalemax'))), /\.scalemax is a link/);
  assert.match(refused(({ dir, share }) => { dir('.scalemax'); fs.symlinkSync('/etc/passwd', path.join(share, '.scalemax', 'settings.json')); }), /settings\.json is a link/);
});

// ---- round 3, item 1: submodules that have no .git yet ------------------------------------------

test('round 3 / 1: the submodule paths the host passes get placeholders, after the .git search and before what .git files name', () => {
  const body = RUNNER.slice(RUNNER.indexOf('git_guard() {'), RUNNER.indexOf('settings_guard() {'));
  const top = body.indexOf('place "$share/.git" d');
  const loop = body.indexOf('for rel in "$@"; do');
  const targets = body.indexOf('# The Git folders .git files name');
  assert.ok(top > 0 && loop > top && targets > loop, 'top .git, then the submodules, then the folders .git files name');
  assert.match(body, /\*\/\.\.\|\*\/\.\/\*\|\*\/\.\.\/\*\|\*\/\/\*\|\.git\|\.git\/\*\|\*\/\.git\|\*\/\.git\/\*\) refuse "\$rel is not a submodule path"/);
  const entry = RUNNER.slice(RUNNER.indexOf('submodule_entry() {'), RUNNER.indexOf('# An empty read-only placeholder'));
  assert.match(entry, /refuse "the submodule path \$1 goes through a link"/);
  assert.match(entry, /place "\$d\/\.git" d/);
  assert.match(entry, /is_hit "\$top" \|\| place "\$top" d/);
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'vm', 'guest.cjs'), 'utf8');
  assert.match(source, /The residual limit, as in\n\/\/\s+the Linux sandbox: renaming a parent folder of a submodule that is set up is not blocked/, 'the residual limit is stated');
  // The wrapper hands its extra arguments (the paths) to the inner part, and on to git_guard.
  assert.match(RUNNER, /--inner "\$1" "\$2" "\$3" on "\$\{@:5\}"/);
  assert.match(RUNNER, /share=\$1 c=\$2 m=\$3 net=\$4 tag=\$5\n# What is left: the private paths \(each after a \/\), for private_guard, and the submodule paths,\n# for git_guard\.\nshift 5\npriv=\(\) subs=\(\)\nfor a in "\$@"; do case "\$a" in \/\*\) priv\+=\("\$\{a#\/\}"\) ;; \*\) subs\+=\("\$a"\) ;; esac; done\n/);
});

test('round 3 / 1 (run): an uninitialised submodule gets a read-only .git, a missing one a read-only folder; set-up ones are bound', { skip: runnable }, (t) => {
  const { out, code, made } = guard(t, ({ dir, write }) => {
    dir('.git');
    dir('vendor/lib');
    write('set-up/.git', 'gitdir: ../.git/modules/set-up\n');
    dir('.git/modules/set-up');
  }, ['vendor/lib', 'missing/deep/sub', 'missing/other', 'set-up']);
  assert.equal(code, 0, out.join('\n'));
  assert.ok(out.includes('EMPTY empty.d vendor/lib/.git'), out.join('\n'));
  assert.ok(out.includes('CHECK M vendor/lib/.git'));
  assert.equal(out.filter((line) => line === 'EMPTY empty.d missing').length, 1, 'the highest missing folder, once');
  assert.ok(out.includes('CHECK M missing'));
  assert.equal(out.filter((line) => line === 'BIND set-up/.git').length, 1, 'a set-up one is bound once, by the search');
  assert.deepEqual(made.sort(), ['.scalemax', 'missing', 'vendor/lib/.git']);
  const bad = guard(t, () => {}, ['../outside']);
  assert.equal(bad.code, 125);
  assert.ok(bad.out.includes('REFUSE ../outside is not a submodule path'));
  const linked = guard(t, ({ dir, share }) => { dir('real'); fs.symlinkSync('real', path.join(share, 'link')); }, ['link/sub']);
  assert.equal(linked.code, 125);
  assert.ok(linked.out.includes('REFUSE the submodule path link/sub goes through a link'), linked.out.join('\n'));
});

// ---- round 4 --------------------------------------------------------------------------------------

test('round 4 / B (run): a nested .git file naming a folder outside refuses the command, naming the path to remove', { skip: runnable }, (t) => {
  const result = guard(t, ({ write }) => write('x/.git', 'gitdir: /etc\n'));
  assert.equal(result.code, 125, result.out.join('\n'));
  const line = result.out.find((item) => item.startsWith('REFUSE')) || '';
  assert.match(line, /^REFUSE x\/\.git names (a Git folder outside this task's folder|its Git folder through a link) \(remove x\/\.git to run commands here\)$/);
});

test('round 4 / C (run): a placeholder is made inside its parent entered without links; a link on the way refuses, nothing is made elsewhere', { skip: runnable }, (t) => {
  const share = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-place-')));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-place-work-'));
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-place-out-')));
  t.after(() => { for (const dir of [share, work, elsewhere]) fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(share, 'real'));
  fs.symlinkSync(elsewhere, path.join(share, 'swapped'));
  const run = (body) => spawnSync('/bin/bash', ['-c', `set -u
share=${JSON.stringify(share)} work=${JSON.stringify(work)} madefile="$work/made"
: >"$work/hits"
refuse() { echo "REFUSE $1"; exit 125; }
ro_onto() { echo "EMPTY \${1##*/} \${2#"$share"/}"; }
${shims}${guest.GIT_GUARD}
${body}
echo DONE`], { encoding: 'utf8' });
  const made = run('place "$share/real/x" d');
  assert.equal(made.status, 0, made.stdout + made.stderr);
  assert.ok(fs.statSync(path.join(share, 'real', 'x')).isDirectory());
  assert.match(made.stdout, /EMPTY empty\.d real\/x/);
  // The parent is a link when the placeholder is made (a background command swapped it).
  const refused = run('place "$share/swapped/x" d');
  assert.equal(refused.status, 125);
  assert.match(refused.stdout, /REFUSE a folder on the way to swapped\/x is a link/);
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing made where the link points');
  const file = run('place "$share/swapped/f" f');
  assert.equal(file.status, 125);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  // make_in alone: 0 made, 1 there already, 2 a link on the way.
  const codes = run('make_in "$share/real/y" d; a=$?; make_in "$share/real/y" d; b=$?; make_in "$share/swapped/z" d; c=$?; echo "CODES $a $b $c"');
  assert.match(codes.stdout, /CODES 0 1 2/);
  const source = guest.GIT_GUARD.slice(guest.GIT_GUARD.indexOf('make_in() {'), guest.GIT_GUARD.indexOf('# An empty read-only placeholder'));
  assert.match(source, /cd -P -- "\$\{1%\/\*\}" 2>\/dev\/null && \[ "\$\(\/bin\/pwd -P 2>\/dev\/null\)" = "\$\{1%\/\*\}" \] \|\| exit 2/, 'the kernel\'s view of the folder entered, not the shell\'s');
});

// ---- round 3, items 4 and 5: the tasks' folders --------------------------------------------------

test('round 3 / 5: two tasks on one folder have their own home and /tmp', () => {
  const share = guestMount('/Users/me/proj');
  const a = guest.taskDirs(share, '0123456789ab');
  const b = guest.taskDirs(share, 'ba9876543210');
  assert.notEqual(a.home, b.home);
  assert.notEqual(a.tmp, b.tmp);
  assert.equal(a.key, b.key, 'the folder\'s placeholders stay shared (one lock per folder)');
  assert.throws(() => guest.taskDirs(share, '../x'), { code: 'VM_BAD_FOLDER' });
});

test('round 3 / 4 (run): at boot, task folders unused for 14 days go, then the oldest until the total fits', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, (t) => {
  const text = provisionScript({ driver: 'lima' });
  const block = text.slice(text.indexOf('# Tasks\' homes and /tmp'), text.indexOf('gw=$(ip -4 route'));
  assert.match(block, /find \/var\/lib\/scalemax\/tasks -mindepth 1 -maxdepth 1 -type d -mtime \+14 -exec rm -rf -- \{\} \+/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-tasks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now() / 1000;
  const make = (name, ageDays, kb) => {
    fs.mkdirSync(path.join(dir, name, 'home'), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'home', 'f'), Buffer.alloc(kb * 1024, 1));
    fs.utimesSync(path.join(dir, name), now - ageDays * 86400, now - ageDays * 86400);
  };
  make('stale.none', 20, 4);
  make('old.none', 5, 600);
  make('mid.none', 3, 600);
  make('new.none', 0, 600);
  const script = block.replaceAll(guest.TASKS_DIR, dir).replaceAll(String(guest.TASKS_CAP_KB), '1400');
  const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['mid.none', 'new.none'], 'unused for 14 days, then the oldest, until under the cap');
});

// ---- A: network off ------------------------------------------------------------------------------

test('A: without network a command gets a network namespace with only loopback, and the services\' sockets are hidden', () => {
  assert.match(RUNNER, /exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --cgroup --net -- "\$0" --inner "\$1" "\$2" "\$3" off/);
  assert.match(RUNNER, /\[ "\$net" = on \] \|\| ip link set lo up/);
  for (const text of [RUNNER, WSL_RUNNER]) {
    const block = offline(text);
    for (const dir of ['/run/systemd/resolve', '/run/dbus', '/run/user', '/run/snapd']) assert.ok(block.includes(dir), dir);
    assert.ok(block.includes(`for d in ${guest.OFFLINE_DIRS.join(' ')}; do`));
    for (const socket of ['/run/systemd/private', '/run/snapd.socket']) assert.ok(block.includes(socket), socket);
    assert.match(block, /mount -t tmpfs -o mode=0755,size=1m scalemax-offline "\$d" \|\| refuse/);
    assert.match(block, /\[ -S "\$s" \] && \{ mount --bind -- "\$work\/empty\.f" "\$s" \|\| refuse/);
    // Every other socket under /run, and /var/run (an alias of it).
    assert.match(block, /for d in \/run \/var\/run; do/);
    assert.match(block, /find -H "\$\{dirs\[@\]\}" -ignore_readdir_race -type s -print0 >"\$work\/sockets" 2>\/dev\/null \|\| refuse/);
    assert.match(block, /mount --bind -- "\$work\/empty\.f" "\$s" \|\| refuse "\$s could not be hidden"/);
    // resolv.conf names no server.
    assert.match(block, /printf '# ScaleMax: no network\\n' >"\$work\/resolv\.conf"/);
    assert.match(block, /rc=\$\(readlink -f -- \/etc\/resolv\.conf\)\n\s+if \[ -n "\$rc" \] && \[ -e "\$rc" \]; then mount --bind -- "\$work\/resolv\.conf" "\$rc"/);
    assert.ok(text.indexOf('if [ "$net" = off ]; then') < text.indexOf('run=(perl'));
    // Real Mac: the boot-time /sys still listed eth0 in a command without network.
  }
});

test('fix round 1, I3: /sys read-only and without the cgroup tree in both modes, checked, before the drop', () => {
  for (const text of [RUNNER, WSL_RUNNER]) {
    const at = text.indexOf('# /sys read-only and without the cgroup tree');
    assert.ok(at > 0 && at < text.indexOf('run=(perl'));
    const block = text.slice(at, text.indexOf('# No network: also none through'));
    // Without network a fresh sysfs of the command's network namespace (eth0 was listed).
    assert.match(block, /if \[ "\$net" = off \]; then\n  mount -t sysfs -o ro,nosuid,nodev,noexec scalemax-sys \/sys \|\| refuse/);
    // With network a second sysfs is refused by the kernel (real Mac): the cgroup tree covered,
    // /sys read-only.
    assert.match(block, /else\n  mount -o remount,bind,ro,nosuid,nodev,noexec \/sys \|\| refuse/);
    // Everything mounted under /sys leaves first (the cgroup tree; securityfs had world-writable
    // AppArmor files on the real Mac), checked gone, before either mount.
    assert.match(block, /awk '\$5 ~ "\^\/sys\/" \{ print \$5 \}' \/proc\/self\/mountinfo \| sort -r -u >"\$work\/sysmounts" \|\| exit 125\nwhile IFS= read -r d; do umount -l -- "\$d" 2>\/dev\/null \|\| refuse '[^']+'; done <"\$work\/sysmounts"\n! awk '\$5 ~ "\^\/sys\/" \{ found = 1 \} END \{ exit !found \}' \/proc\/self\/mountinfo \|\| refuse/);
    assert.ok(block.indexOf('sysmounts') < block.indexOf('if [ "$net" = off ]'));
    assert.match(block, /\[ -z "\$\(ls -A \/sys\/fs\/cgroup 2>\/dev\/null\)" \] \|\| refuse 'the cgroup tree could not be hidden'/);
    assert.ok(block.includes(`${guest.CGROUP_ROOT}cgroup_root "$(cat /proc/self/cgroup 2>/dev/null)" || refuse`));
  }
});

// Real Mac, first run: every quick command was stopped (143) with no output; fix round 1, I1: a
// Stop that came before the wait began was lost. WAIT_COMMAND runs for real, with the runner's
// own feeder for input, and end_all swapped for one that ends only the command (the real one
// ends every process of the namespace, which here would be this user's).
const sq = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const waitRun = (command, input, { mode = 'closed', slow = false, limit = 0 } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-wait-'));
  let tail = guest.WAIT_COMMAND;
  // PID 1 still busy when the connection closes (the wrapper's set-up takes seconds).
  if (slow) tail = tail.replace('wait "$p"\n', 'sleep 1\nwait "$p"\n');
  const feeder = RUNNER.slice(RUNNER.indexOf('# The command\'s input (pipe, tty)'), RUNNER.indexOf('case "$m" in\n  tty)'));
  if (limit) tail = tail.replace(`ulimit -f ${guest.INPUT_LIMIT / 1024};`, `ulimit -f ${limit / 1024};`).replaceAll(String(guest.INPUT_LIMIT), String(limit));
  const script = `set -u
m=${mode} work=${JSON.stringify(dir)} f=${JSON.stringify(path.join(dir, 'in'))}
say() { printf '[ScaleMax: %s]\\n' "$1" >&2; }
mkfifo "$f"
end_all() { kill -"$1" "$p" 2>/dev/null; }
${feeder}if [ "$m" = closed ]; then bash -c ${sq(command)} </dev/null & else bash -c ${sq(command)} <"$f" & fi
p=$!
${tail}`;
  try {
    fs.writeFileSync(path.join(dir, 'wait.sh'), script);
    const started = Date.now();
    const result = spawnSync('/bin/bash', ['-c', `/bin/bash "$0" < <(${input} 2>/dev/null) 2>"$1"`, path.join(dir, 'wait.sh'), path.join(dir, 'err')], { stdio: 'ignore', timeout: 25_000 });
    const out = fs.existsSync(path.join(dir, 'out')) ? fs.readFileSync(path.join(dir, 'out'), 'utf8') : '';
    const stderr = fs.existsSync(path.join(dir, 'err')) ? fs.readFileSync(path.join(dir, 'err'), 'utf8') : '';
    const stored = fs.existsSync(path.join(dir, 'input')) ? fs.statSync(path.join(dir, 'input')).size : 0;
    return { code: result.status, ms: Date.now() - started, out, dir, stderr, stored };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
test('real Mac: a command that ends before the wait begins keeps its status; a closed connection stops a running one', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, () => {
  // The connection stays open (4 s): the quick command's own status, at once.
  const quick = waitRun('exit 7', 'sleep 4');
  assert.equal(quick.code, 7);
  assert.ok(quick.ms < 3000, `ended with the command (${quick.ms} ms)`);
  assert.equal(waitRun('true', 'sleep 4').code, 0);
  // A long command whose connection closes after a moment: stopped, 143.
  const cut = waitRun('sleep 30', 'sleep 0.5');
  assert.equal(cut.code, 143);
  assert.ok(cut.ms < 10_000, `stopped when the connection closed (${cut.ms} ms)`);
  // A long command that ends by itself while the connection is open.
  assert.equal(waitRun('sleep 0.5; exit 3', 'sleep 4').code, 3);
});

test('fix round 1, I1: a connection closed before PID 1 waits still stops the command', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, () => {
  // Closed at once, PID 1 a second late into its wait (with the old USR1 it waited 30 s).
  const early = waitRun('sleep 30', 'true', { slow: true });
  assert.equal(early.code, 143);
  assert.ok(early.ms < 10_000, `stopped (${early.ms} ms)`);
  // M6: closed at the same moment the command ends: 143, never 138 or the like.
  const same = waitRun('sleep 0.3', 'sleep 0.3');
  assert.ok([0, 143].includes(same.code), `the command's own status or 143 (${same.code})`);
  assert.doesNotMatch(guest.WAIT_COMMAND, /trap (?!'' XFSZ;)|USR1|wait -n/, 'no signal handling in PID 1 (only the watcher\'s cat ignores SIGXFSZ, N2)');
  assert.match(guest.WAIT_COMMAND, /\{ cat >\/dev\/null; : >"\$work\/gone"; end_all TERM; sleep 2; end_all KILL; \} <&0 2>\/dev\/null 9>&- &/);
  assert.match(guest.WAIT_COMMAND, /\[ ! -e "\$work\/gone" \] \|\| exit 143/);
});

test('fix round 1, I1: with input, the host\'s bytes reach the command, and one that stops reading is still stopped', { skip: !fs.existsSync('/bin/bash') && !fs.existsSync('/usr/bin/tail') && 'needs bash' }, () => {
  const fed = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-fed-'));
  try {
    const got = waitRun(`read x; echo "got $x" > ${fed}/out`, 'printf "hello\\n"; sleep 3', { mode: 'pipe' });
    assert.equal(got.code, 0);
    assert.equal(fs.readFileSync(path.join(fed, 'out'), 'utf8'), 'got hello\n');
  } finally {
    fs.rmSync(fed, { recursive: true, force: true });
  }
  // More than a pipe holds (64 KiB), never read: the old watcher blocked in write() for ever.
  const stuck = waitRun('sleep 30', 'head -c 300000 /dev/zero; sleep 0.5', { mode: 'pipe' });
  assert.equal(stuck.code, 143);
  assert.ok(stuck.ms < 10_000, `stopped (${stuck.ms} ms)`);
  assert.match(RUNNER, /tail -c \+1 -f -- "\$work\/input" >"\$f" 2>\/dev\/null <\/dev\/null 9>&- &\n  disown \$!/);
});

// ---- C: a home and /tmp per task -----------------------------------------------------------------

test('C: each task has its own home and /tmp, named from the share the host made; /dev/shm and IPC are fresh per command', () => {
  const a = guest.taskDirs(guestMount('/Users/me/task-a'));
  const b = guest.taskDirs(guestMount('/Users/me/task-b'));
  const sameName = guest.taskDirs(guestMount('/Users/other/task-a'));
  assert.match(a.home, /^\/var\/lib\/scalemax\/tasks\/task-a-[0-9a-f]{12}\.none\/home$/);
  assert.equal(a.tmp, a.home.replace(/home$/, 'tmp'));
  for (const other of [b, sameName]) {
    assert.notEqual(other.home, a.home);
    assert.notEqual(other.tmp, a.tmp);
  }
  assert.deepEqual(guest.taskDirs(guestMount('/Users/me/task-a')), a, 'the same task keeps them');
  for (const bad of ['/mnt/scalemax/../x', '/mnt/scalemax/a/b', '/mnt/scalemax/.hidden', 'x', '/mnt/scalemax/A B']) assert.throws(() => guest.taskDirs(bad), { code: 'VM_BAD_FOLDER' }, bad);
  for (const text of [RUNNER, WSL_RUNNER]) {
    assert.match(text, /key=\$\{share##\*\/\}\ncase "\$key" in ''\|\.\*\|\*\[!a-z0-9\._-\]\*\) say 'that is not a task folder'; exit 125 ;; esac/);
    assert.match(text, /tkey=\$key\.\$tag\nhome=\/var\/lib\/scalemax\/tasks\/\$tkey\/home tmp=\/var\/lib\/scalemax\/tasks\/\$tkey\/tmp/);
    assert.match(text, /install -d -m 0700 -o root -g root \/var\/lib\/scalemax\/tasks "\/var\/lib\/scalemax\/tasks\/\$tkey"/, 'other tasks\' folders: root only');
    assert.match(text, /touch -- "\/var\/lib\/scalemax\/tasks\/\$tkey"/, 'marked as used, for the clean-up at boot');
    assert.match(text, /install -d -m 0700 -o "\$uid" -g "\$gid" -- "\$d"/);
    assert.match(text, /mount --bind -- "\$home" \/home\/cowork \|\| exit 125/);
    assert.match(text, /mount --bind -- "\$tmp" \/tmp \|\| exit 125/);
    assert.match(text, /for d in \/dev\/shm \/var\/tmp \/run\/lock \/var\/crash; do\n\s+\[ -d "\$d" \] && \[ ! -L "\$d" \] && \{ mount -t tmpfs -o mode=1777,nosuid,nodev,size=512m scalemax-fresh "\$d"/);
    assert.match(text, /mount -t mqueue scalemax-mqueue \/dev\/mqueue/);
    assert.doesNotMatch(text, /\/var\/lib\/scalemax\/home/, 'no shared home');
  }
  const provision = provisionScript({ driver: 'lima' });
  assert.match(provision, /install -d -m 0700 -o root -g root \/var\/lib\/scalemax\/tasks/);
  assert.match(provision, /rm -rf \/var\/lib\/scalemax\/home/, 'round 1\'s shared home goes');
});

// ---- D and F: the firewall --------------------------------------------------------------------------

test('D: on WSL no firewall rule is installed (round 1\'s is removed), commands with network need none, WSL\'s shared places are hidden', () => {
  const text = provisionScript({ driver: 'wsl' });
  assert.doesNotMatch(text, /nft -f|iptables -A|iptables -I|iptables -N|touch \/run\/scalemax\/firewall/);
  assert.match(text, /nft delete table inet scalemax/);
  assert.match(text, /iptables -D OUTPUT -j SCALEMAX 2>\/dev\/null\n\s+iptables -F SCALEMAX 2>\/dev\/null\n\s+iptables -X SCALEMAX/);
  assert.doesNotMatch(WSL_RUNNER, /\/run\/scalemax\/firewall/);
  assert.match(WSL_RUNNER, /for d in \/home \/root \/run\/user \/run\/dbus \/run\/WSL \/mnt\/wsl \/mnt\/wslg; do/);
  assert.match(WSL_RUNNER, /case "\$rc" in \/mnt\/wsl\/\*\) mkdir -p/, 'its resolv.conf, in the hidden shared folder, is kept for commands with network');
  assert.doesNotMatch(RUNNER, /\/mnt\/wsl/);
});

test('F: on Lima a command with network and no firewall is refused, never run', () => {
  assert.match(RUNNER, /if \[ "\$4" = on \] && \[ ! -e \/run\/scalemax\/firewall \]; then\n\s+say 'the firewall that keeps commands away from this computer is not active, so the command did not run[^\n]*\n\s+exit 125/);
  assert.doesNotMatch(RUNNER, /net=off\n\s+say/);
});

test('item 6: with network the command user cannot open connections to the host gateway; DNS and replies stay (Lima)', () => {
  const text = provisionScript({ driver: 'lima' });
  assert.match(text, /gw=\$\(ip -4 route show default/);
  assert.match(text, /hosts="\$hosts 192\.168\.5\.2"/, 'Lima\'s host address');
  assert.match(text, /ct state established,related accept\n\s+meta skuid != \$uid accept\n\s+ip daddr \{ \$set \} udp dport 53 accept\n\s+ip daddr \{ \$set \} tcp dport 53 accept\n\s+ip daddr \{ \$set \} drop/);
  assert.match(text, /iptables -A SCALEMAX -m owner ! --uid-owner "\$uid" -j RETURN \|\| ok=/);
  assert.match(text, /iptables -A SCALEMAX -d "\$h" -j DROP \|\| ok=/);
  assert.match(text, /touch \/run\/scalemax\/firewall; else echo 'scalemax: no firewall/);
  assert.ok(text.indexOf('/run/scalemax/firewall; else') < text.lastIndexOf('touch /run/scalemax/ready'));
});

// The firewall part of the set-up, run for real with stand-ins for ip and iptables (no nft).
function firewall(t, { failOn = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-fw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const tool of ['awk', 'sort', 'tr', 'touch']) {
    const found = ['/usr/bin', '/bin'].map((d) => path.join(d, tool)).find((file) => fs.existsSync(file));
    fs.symlinkSync(found, path.join(bin, tool));
  }
  fs.writeFileSync(path.join(bin, 'ip'), '#!/bin/sh\necho "default via 10.1.2.3 dev eth0"\n', { mode: 0o755 });
  const log = path.join(dir, 'iptables.log');
  fs.writeFileSync(path.join(bin, 'iptables'), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in *-C*) exit 1 ;; esac\n${failOn ? `case "$*" in *'${failOn}'*) exit 1 ;; esac\n` : ''}exit 0\n`, { mode: 0o755 });
  const text = guest.FIREWALL.replaceAll(guest.STATE_DIR, dir);
  const result = spawnSync('/bin/bash', ['-c', `uid=501\nSCALEMAX_DRIVER=lima\n${text}`], { encoding: 'utf8', env: { PATH: bin } });
  return { marker: fs.existsSync(path.join(dir, 'firewall')), calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [], stderr: result.stderr };
}
const shellTools = fs.existsSync('/bin/bash') && ['awk', 'sort', 'tr', 'touch'].every((tool) => ['/usr/bin', '/bin'].some((d) => fs.existsSync(path.join(d, tool))));

test('F (run): the iptables firewall marker is written only when every rule went in', { skip: !shellTools && 'needs bash and awk' }, (t) => {
  const good = firewall(t);
  assert.equal(good.marker, true, good.stderr);
  assert.ok(good.calls.includes('-A SCALEMAX -d 10.1.2.3 -j DROP'));
  assert.ok(good.calls.includes('-A SCALEMAX -d 192.168.5.2 -j DROP'));
  for (const failOn of ['-j DROP', '--uid-owner', '-I OUTPUT 1 -j SCALEMAX', 'ESTABLISHED']) {
    const bad = firewall(t, { failOn });
    assert.equal(bad.marker, false, `no marker when "${failOn}" failed`);
    assert.match(bad.stderr, /no firewall; commands with network will be refused/);
    assert.ok(bad.calls.includes('-D OUTPUT -j SCALEMAX') && bad.calls.includes('-X SCALEMAX'), 'half a firewall is taken out again');
  }
});

test('item 11: what a command started ends with it, a terminal\'s session included', () => {
  assert.match(RUNNER, /--pid --fork --kill-child --mount-proc/);
  assert.ok(RUNNER.includes(guest.WAIT_COMMAND));
  assert.doesNotMatch(RUNNER, /wait -n/, 'bash 5.2 drops a command that ended before wait -n');
  assert.match(RUNNER, /end_all KILL; \} <&0 2>\/dev\/null 9>&- &/, 'the watcher reads the connection, not /dev/null');
  assert.match(RUNNER, /end_all\(\) \{ kill -"\$1" -1 2>\/dev\/null; \}/, 'every process of the namespace but PID 1 and the watcher');
  assert.match(RUNNER, /9>&- &\nfi\n# Out of the job table[^\n]*\ndisown \$!\n/, 'no "Killed" line from bash in the command\'s output (real Mac)');
  assert.match(guest.WAIT_COMMAND, /end_all TERM; sleep 2; end_all KILL;/);
  assert.match(RUNNER, /# PID 1 ends here: whatever the command left running in this namespace ends with it \(finish\)\.\nexit \$s/);
  assert.match(RUNNER, /trap finish EXIT/);
});

test('the guest argv: the command is one argument, the folder is checked, nothing else comes from the host', () => {
  const hostile = `echo "$(id)"; rm -rf / ' \` ; exit`;
  assert.deepEqual(runArgs({ share: '/mnt/scalemax/p-1', command: hostile, mode: 'pipe', network: false }), [RUN_PATH, '/mnt/scalemax/p-1', hostile, 'pipe', 'off', 'none']);
  assert.deepEqual(runArgs({ share: '/mnt/scalemax/p-1', command: 'ls', protect: ['../x'] }), [RUN_PATH, '/mnt/scalemax/p-1', 'ls', 'closed', 'on', 'none'], 'no Git paths from the host');
  assert.deepEqual(runArgs({ share: '/mnt/scalemax/p-1', command: 'ls', task: '0123456789ab', submodules: ['vendor/lib', 'b', 'b'] }), [RUN_PATH, '/mnt/scalemax/p-1', 'ls', 'closed', 'on', '0123456789ab', 'vendor/lib', 'b'], 'submodule paths, checked');
  // Round 4: a path that cannot be handed on refuses the command; it is never left out.
  for (const bad of ['../x', '/etc', 'a/./b', 'a/.git', 'c\\d']) assert.throws(() => runArgs({ share: '/mnt/scalemax/p-1', command: 'ls', submodules: ['vendor/lib', bad] }), { code: 'VM_SUBMODULES' }, bad);
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p-1', command: 'ls', task: 'my task' }), { code: 'VM_BAD_FOLDER' });
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p-1', command: 'ls', submodules: Array.from({ length: 65 }, (_, i) => `m${i}`) }), { code: 'VM_TOO_MANY_SUBMODULES' });
  for (const share of ['/home/me', '/mnt/scalemax/../etc', '/mnt/scalemax/a/b', '/mnt/scalemax/A B']) assert.throws(() => runArgs({ share, command: 'ls' }), { code: 'VM_BAD_FOLDER' }, share);
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p', command: 'ls', mode: 'x' }), { code: 'INVALID_COMMAND' });
  assert.throws(() => runArgs({ share: '/mnt/scalemax/p', command: ' ' }), { code: 'INVALID_COMMAND' });
});

test('the wrapper and the set-up parse as bash', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-guest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of [['runner-lima', RUNNER], ['runner-wsl', WSL_RUNNER], ['lima', provisionScript({ driver: 'lima' })], ['wsl', provisionScript({ driver: 'wsl' })]]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const result = spawnSync('/bin/bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
  assert.ok(lines(RUNNER).includes('git_guard ${subs[@]+"${subs[@]}"}'));
});

// ---- final review F4 C2: the host's private data inside a task folder ---------------------------

test('F4 C2: private places are masked before the .git search, verified, and before the identity is dropped', () => {
  for (const text of [RUNNER, WSL_RUNNER]) {
    assert.ok(text.includes(guest.PRIVATE_GUARD));
    const masks = text.indexOf('\nprivate_guard ');
    assert.ok(masks > text.indexOf('mount --move -- "$own" "$share"'), 'after the task folder is in place');
    assert.ok(masks < text.indexOf('\ngit_guard '), 'before the .git search, which then never looks inside them');
    assert.ok(text.indexOf('\nverify_private\n') > text.indexOf('\nverify_ro\n'), 'checked as seen from inside');
    assert.ok(text.indexOf('\nverify_private\n') < text.indexOf('run=(perl'), 'before the identity is dropped');
  }
  // Each one is a mount of an empty read-only folder or file; every folder on the way is held in place.
  assert.match(guest.PRIVATE_GUARD, /ro_onto "\$work\/empty\.d" "\$p"/);
  assert.match(guest.PRIVATE_GUARD, /ro_onto "\$work\/empty\.f" "\$p"/);
  assert.match(guest.PRIVATE_GUARD, /pin_onto "\$d" \|\| refuse/);
  assert.match(guest.MOUNT_HELPERS, /mount -c --rbind \/proc\/self\/fd\/3 \/proc\/self\/fd\/3/);
  // The host hands them on after a /, apart from the submodule paths; none is ever left out.
  const share = guestMount('/home/me');
  assert.deepEqual(runArgs({ share, command: 'ls', privatePaths: ['.ssh', '.config/ScaleMax IDE'], submodules: ['vendor/lib'] }).slice(6),
    ['/.ssh', '/.config/ScaleMax IDE', 'vendor/lib']);
  assert.throws(() => runArgs({ share, command: 'ls', privatePaths: ['../x'] }), { code: 'VM_PRIVATE' });
  assert.throws(() => runArgs({ share, command: 'ls', privatePaths: Array.from({ length: MAX_PRIVATE + 1 }, (_, i) => `p${i}`) }), { code: 'VM_PRIVATE' });
  assert.equal(runArgs({ share, command: 'ls', privatePaths: Array.from({ length: MAX_PRIVATE }, (_, i) => `p${i}`) }).length, 6 + MAX_PRIVATE, 'the whole cap is handed on');
});

function privateRun(t, setup, paths) {
  const share = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-priv-')));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-priv-work-'));
  t.after(() => { fs.rmSync(share, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); });
  setup(share);
  const script = `set -u
share=${JSON.stringify(share)} work=${JSON.stringify(work)}
refuse() { echo "REFUSE $1"; exit 125; }
ro_onto() { echo "EMPTY \${1##*/} \${2#"$share"/}"; }
pin_onto() { echo "PIN \${1#"$share"/}"; }
pinned() { echo "PINNED \${1#"$share"/}"; }
ro_mounted() { echo "CHECK $2 \${1#"$share"/}"; }
find() { :; }
${shims}${guest.PRIVATE_GUARD}
private_guard ${paths.map((x) => JSON.stringify(x)).join(' ')}
verify_private
echo DONE`;
  const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8' });
  return { out: `${result.stdout}${result.stderr}`.trim().split('\n'), code: result.status };
}

test('F4 C2 (run): each private place gets an empty read-only cover, every folder on the way is held, then all are checked', { skip: runnable }, (t) => {
  const made = (share, relative, file = false) => {
    fs.mkdirSync(path.join(share, file ? path.dirname(relative) : relative), { recursive: true });
    // Empty: the stand-in covers mount nothing, and the check looks for an empty cover.
    if (file) fs.writeFileSync(path.join(share, relative), '');
  };
  const { out, code } = privateRun(t, (share) => {
    made(share, '.ssh');
    made(share, 'Library/Application Support/ScaleMax IDE');
    made(share, 'Library/Keychains');
    made(share, '.netrc', true);
  }, ['.ssh', 'Library/Application Support/ScaleMax IDE', 'Library/Keychains', '.netrc']);
  assert.equal(code, 0, out.join('\n'));
  assert.equal(out.at(-1), 'DONE');
  assert.ok(out.includes('EMPTY empty.d .ssh') && out.includes('EMPTY empty.d Library/Keychains') && out.includes('EMPTY empty.f .netrc'));
  assert.ok(out.indexOf('PIN Library') < out.indexOf('PIN Library/Application Support'), 'from the top down');
  assert.ok(out.indexOf('PIN Library/Application Support') < out.indexOf('EMPTY empty.d Library/Application Support/ScaleMax IDE'), 'held before it is covered');
  assert.equal(out.filter((line) => line === 'PIN Library').length, 1, 'once');
  for (const item of ['.ssh', 'Library/Application Support/ScaleMax IDE', 'Library/Keychains', '.netrc']) assert.ok(out.includes(`CHECK M ${item}`), item);
  for (const item of ['Library', 'Library/Application Support']) assert.ok(out.includes(`PINNED ${item}`), item);
  assert.ok(out.findIndex((line) => line.startsWith('CHECK') || line.startsWith('PINNED')) > out.findLastIndex((line) => line.startsWith('EMPTY')), 'checked after every cover');
});

test('F4 C2 (run): a private place moved, linked, hard-linked or reached through a link refuses the command', { skip: runnable }, (t) => {
  const refused = (setup, paths) => {
    const result = privateRun(t, setup, paths);
    assert.equal(result.code, 125, result.out.join('\n'));
    assert.ok(!result.out.includes('DONE'));
    return result.out.find((line) => line.startsWith('REFUSE')) || '';
  };
  assert.match(refused(() => {}, ['.ssh']), /\.ssh is not where this computer found it/);
  assert.match(refused((share) => { fs.mkdirSync(path.join(share, 'keys')); fs.symlinkSync('keys', path.join(share, '.ssh')); }, ['.ssh']), /reached through a link/);
  assert.match(refused((share) => { fs.mkdirSync(path.join(share, 'real', 'Keychains'), { recursive: true }); fs.symlinkSync('real', path.join(share, 'Library')); }, ['Library/Keychains']), /reached through a link/);
  assert.match(refused((share) => { fs.writeFileSync(path.join(share, '.netrc'), 'x'); fs.linkSync(path.join(share, '.netrc'), path.join(share, 'copy')); }, ['.netrc']), /other names/);
  assert.match(refused(() => {}, ['../outside']), /is not a private path/);
});

// ---- real Mac: places shared between tasks -------------------------------------------------------

const sweepLines = (text) => text.split('\n').filter((row) => / find \/ \/run \/dev \/usr\/local -xdev -ignore_readdir_race /.test(row));
test('real Mac: every other place the command user could write in is made fresh for the command, before the drop', () => {
  for (const text of [RUNNER, WSL_RUNNER]) {
    const [byRoot, asUser] = sweepLines(text);
    assert.ok(byRoot && asUser, 'two passes');
    // M2: the fixed fresh places and the hidden ones are skipped (they were covered twice).
    for (const skip of ['/proc', '/sys', '/mnt/scalemax', '/tmp', '/home', '/root', '/var/lib/scalemax', '/run/scalemax', '/dev/pts', '/usr', '/boot', '/snap', ...guest.FRESH, '/dev/mqueue', ...guest.HIDDEN]) {
      assert.ok(byRoot.includes(`-path ${skip} `) || byRoot.includes(`-path ${skip} \\)`), skip);
      assert.ok(asUser.includes(`-path ${skip} `) || asUser.includes(`-path ${skip} \\)`), skip);
    }
    if (text === WSL_RUNNER) for (const skip of guest.WSL_HIDDEN) assert.ok(byRoot.includes(`-path ${skip}`), skip);
    // M1: files and FIFOs too, not only folders; I5: an entry gone meanwhile is no error.
    assert.match(byRoot, /^timeout -s KILL 20 find .* \\\( -type d -o -type f -o -type p \\\) \\\( -perm -0002 -o -user "\$uid" -o -group "\$gid" -perm -0020 \\\) -printf '%y %p\\0' -prune >"\$work\/writable" 2>"\$work\/sweep\.err" \|\| refuse "the places a command could write in could not be listed/);
    // As the command user (what an ACL grants it); its read errors are expected, a time-out refuses.
    assert.match(asUser, /^setpriv --reuid="\$uid" --regid="\$gid" --clear-groups -- timeout -s KILL 20 find .* -writable -printf '%y %p\\0' -prune >"\$work\/writable" 2>\/dev\/null$/);
    assert.match(text, /case \$\? in 0\|1\) ;; \*\) refuse 'the places a command could write in could not be listed in time' ;; esac/);
    assert.match(text, /\[ "\$n" -le 64 \] \|\| refuse 'the virtual machine has too many places a command could write in'/);
    // M3: a listed place that became a link refuses; folders get a tmpfs, files an empty one.
    assert.match(text, /if \[ -L "\$d" \]; then refuse "\$d became a link while it was being made fresh"; fi/);
    assert.match(text, /d\) \[ -d "\$d" \] \|\| refuse "\$d changed while it was being made fresh"\n\s+mount -t tmpfs -o mode=1777,nosuid,nodev,size=64m scalemax-fresh "\$d" \|\| refuse/);
    assert.match(text, /\*\) \[ -f "\$d" \] \|\| \[ -p "\$d" \] \|\| refuse "\$d changed while it was being made fresh"\n\s+mount --bind -- "\$work\/empty\.f" "\$d" \|\| refuse "\$d could not be covered"/);
    // After the fixed fresh places and the task's own home and /tmp, before the identity is dropped.
    assert.ok(text.indexOf(byRoot) > text.indexOf('mount --bind -- "$tmp" /tmp'));
    assert.ok(text.indexOf(asUser) > text.indexOf(byRoot));
    assert.ok(text.indexOf(asUser) < text.indexOf('run=(perl'));
  }
  // I5: the offline socket search as well.
  assert.match(RUNNER, /find -H "\$\{dirs\[@\]\}" -ignore_readdir_race -type s -print0/);
});

const gnuFind = spawnSync('find', ['.', '-maxdepth', '0', '-printf', ''], { encoding: 'utf8' }).status === 0;
test('real Mac (run): the sweep finds world-writable, own and group-writable folders, files and FIFOs, top-most only, and skips the command\'s own and the fresh places', { skip: !gnuFind && 'needs GNU find' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = (name, mode) => { fs.mkdirSync(path.join(root, name), { recursive: true }); fs.chmodSync(path.join(root, name), mode); };
  const file = (name, mode) => { fs.writeFileSync(path.join(root, name), ''); fs.chmodSync(path.join(root, name), mode); };
  dir('etc', 0o755);
  file('etc/shared.txt', 0o666);
  file('etc/private.txt', 0o644);
  spawnSync('mkfifo', ['-m', '0666', path.join(root, 'etc', 'pipe')]);
  dir('run', 0o755);
  dir('run/screen', 0o1777);
  dir('run/screen/inner', 0o1777);
  dir('run/mine', 0o700);
  dir('run/groupw', 0o770);
  dir('tmp', 0o1777);
  dir('var/tmp', 0o1777);
  dir('dev/shm', 0o1777);
  const [line] = sweepLines(RUNNER);
  // The same expression on a test tree: its skips moved under it. As this user everything is its
  // own (the top folder only: top-most); as a uid nothing has, what the modes give everyone.
  const expr = line.slice(line.indexOf(' -xdev') + 1, line.indexOf(' >"$work/writable"')).replace(/-path \//g, `-path ${root}/`);
  const list = (uid) => {
    const result = spawnSync('/bin/bash', ['-c', `uid=$1 gid=$2; eval "find ${root} $3" | tr '\\0' '\\n'`, 'x', String(uid), String(process.getgid()), expr], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n').filter(Boolean).map((row) => `${row[0]} ${row.slice(2 + root.length) || '/'}`).sort();
  };
  assert.deepEqual(list(process.getuid()), ['d /']);
  assert.deepEqual(list(4242424), ['d /run/groupw', 'd /run/screen', 'f /etc/shared.txt', 'p /etc/pipe'], 'top-most only; /tmp, /var/tmp and /dev/shm skipped; a private folder of another user not');
});

// ---- review M10: the other shares' unmount loop, run against a fake mount table ----------------

test('real Mac (run): every other share is unmounted in the command\'s namespace, deepest first, or the command is refused', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-shares-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = RUNNER.indexOf(`awk '$5 ~ "^/mnt/scalemax/" { print $5 }'`);
  const end = RUNNER.indexOf('\n', RUNNER.indexOf(`! awk '$5 ~ "^/mnt/scalemax/" { found = 1 }`));
  const loop = RUNNER.slice(start, end).split('/proc/self/mountinfo').join('"$table"');
  const table = [
    '36 1 0:1 / / rw - ext4 /dev/vda1 rw',
    '40 36 0:2 / /mnt/scalemax/a-111 rw - virtiofs tag-a rw',
    '41 40 0:2 /.git /mnt/scalemax/a-111/.git ro - virtiofs tag-a rw',
    '42 36 0:3 / /mnt/scalemax/b-222 rw - virtiofs tag-b rw',
    '43 36 0:4 / /mnt/scalemaxx rw - tmpfs x rw',
    '44 36 0:5 / /run/scalemax/own.X rw - virtiofs tag-a rw',
  ].join('\n');
  const run = (umount) => {
    fs.writeFileSync(path.join(dir, 'mountinfo'), `${table}\n`);
    const script = `set -u
table=${JSON.stringify(path.join(dir, 'mountinfo'))} work=${JSON.stringify(dir)}
refuse() { echo "REFUSE $1"; exit 125; }
${umount}
${loop}
echo DONE`;
    const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8' });
    return { code: result.status, out: result.stdout.trim().split('\n'), left: fs.readFileSync(path.join(dir, 'mountinfo'), 'utf8') };
  };
  // A stand-in that takes the line out of the table, as the kernel would.
  const works = `umount() { echo "UMOUNT $3"; grep -v " $3 " "$table" > "$table.n"; mv "$table.n" "$table"; }`;
  const ok = run(works);
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.out, ['UMOUNT /mnt/scalemax/b-222', 'UMOUNT /mnt/scalemax/a-111/.git', 'UMOUNT /mnt/scalemax/a-111', 'DONE'], 'deepest first, only under /mnt/scalemax/');
  assert.match(ok.left, /\/run\/scalemax\/own\.X/, 'the command\'s own copy stays');
  assert.match(ok.left, /\/mnt\/scalemaxx/);
  // An unmount that fails, or one that leaves the share listed: refused.
  assert.equal(run('umount() { return 1; }').code, 125);
  const stays = run('umount() { return 0; }');
  assert.equal(stays.code, 125);
  assert.match(stays.out.join('\n'), /REFUSE the other folders shared with the virtual machine could not be hidden/);
});

// ---- fix round 2 ---------------------------------------------------------------------------------

// The seccomp filter run by a small classic-BPF interpreter: what the kernel would answer for a
// system call `nr` of a process of architecture `arch`.
function bpf(program, { nr, arch }) {
  const data = Buffer.alloc(16);
  data.writeUInt32LE(nr >>> 0, 0);
  data.writeUInt32LE(arch >>> 0, 4);
  let a = 0;
  for (let pc = 0; pc < program.length; pc += 1) {
    const [code, jt, jf, k] = program[pc];
    if (code === 0x20) a = data.readUInt32LE(k);
    else if (code === 0x15) pc += a === k ? jt : jf;
    else if (code === 0x35) pc += a >= k ? jt : jf;
    else if (code === 0x06) return k >>> 0;
    else throw new Error(`unknown BPF op ${code}`);
  }
  throw new Error('fell off the end');
}

test('fix round 2, I7 (run): the filter refuses add_key, request_key and keyctl (ENOSYS) on every table, allows the rest, kills other architectures', () => {
  // Re-review 2, R2: the expected numbers are written here, not taken from the module.
  //   AUDIT_ARCH_*: include/uapi/linux/audit.h (EM_* | __AUDIT_ARCH_64BIT 0x80000000 |
  //     __AUDIT_ARCH_LE 0x40000000): X86_64 EM 62, I386 EM 3, AARCH64 EM 183, ARM EM 40 (LE).
  //   add_key, request_key, keyctl:
  //     x86_64  arch/x86/entry/syscalls/syscall_64.tbl   248 249 250 (x32: the same | 0x40000000)
  //     i386    arch/x86/entry/syscalls/syscall_32.tbl   286 287 288
  //     arm64   include/uapi/asm-generic/unistd.h        217 218 219
  //     arm     arch/arm/tools/syscall.tbl (EABI)        309 310 311
  const ARCH = { x86_64: 0xC000003E, i386: 0x40000003, aarch64: 0xC00000B7, arm: 0x40000028 };
  const KEYS = { x86_64: [248, 249, 250], i386: [286, 287, 288], aarch64: [217, 218, 219], arm: [309, 310, 311] };
  assert.deepEqual({ ...guest.AUDIT_ARCH }, ARCH);
  assert.deepEqual(Object.fromEntries(Object.entries(guest.KEY_SYSCALLS).map(([k, v]) => [k, [...v]])), KEYS);
  assert.equal(guest.ENOSYS, 38, 'include/uapi/asm-generic/errno.h');
  assert.equal(guest.X32_BIT, 0x40000000, '__X32_SYSCALL_BIT, arch/x86/include/uapi/asm/unistd.h');
  assert.deepEqual({ ...guest.SECCOMP_RET }, { KILL_PROCESS: 0x80000000, ERRNO: 0x00050000, ALLOW: 0x7FFF0000 }, 'include/uapi/linux/seccomp.h');
  const program = guest.keyFilterProgram();
  const deny = (0x00050000 | 38) >>> 0;
  const allow = 0x7FFF0000;
  for (const [name, arch] of Object.entries(ARCH)) {
    for (const nr of KEYS[name]) assert.equal(bpf(program, { nr, arch }), deny, `${name} ${nr}`);
    // Everything else runs: read, write, openat, execve, clone, the neighbours of the key calls.
    for (const nr of [0, 1, 3, 56, 59, 63, 64, 221, 222, 435, ...KEYS[name].map((n) => n - 1), KEYS[name][2] + 1]) {
      if (KEYS[name].includes(nr)) continue;
      assert.equal(bpf(program, { nr, arch }), allow, `${name} ${nr}`);
    }
  }
  // x32 (x86_64 numbers with bit 30): refused whatever the number.
  for (const nr of [0, 248, 250, 512]) assert.equal(bpf(program, { nr: 0x40000000 + nr, arch: ARCH.x86_64 }), deny);
  // On arm64 the x86_64 numbers are other calls (248 is not a key call there), and the reverse.
  assert.equal(bpf(program, { nr: 248, arch: ARCH.aarch64 }), allow);
  assert.equal(bpf(program, { nr: 219, arch: ARCH.x86_64 }), allow);
  // An architecture the filter does not know: the process is killed, never let through.
  for (const arch of [0, 0xC00000F3, 0x8000003E]) assert.equal(bpf(program, { nr: 250, arch }), 0x80000000);
  // The bytes the wrapper hands to the kernel are this program.
  assert.equal(guest.KEY_FILTER.length, program.length * 16);
  assert.match(RUNNER, new RegExp(`\\nkfilter=${guest.KEY_FILTER}\\n`));
});

test('fix round 2, I7: as root the wrapper joins an empty session keyring, closes it to the command, installs the filter, checks it, then drops', () => {
  for (const text of [RUNNER, WSL_RUNNER]) {
    const join = text.slice(text.indexOf("keyjoin='"), text.indexOf('kfilter='));
    const steps = ['syscall($k, 1, 0) >= 0 or refuse(', 'syscall($k, 5, -3, 0x0b000000) == 0 or refuse(', 'syscall($s, 1, 0, $prog) == 0 or refuse(',
      `syscall($k, 0, -3, 0) == -1 && $! + 0 == ${guest.ENOSYS} or refuse(`, 'exec { $ARGV[0] } @ARGV or refuse('];
    let at = 0;
    for (const step of steps) {
      const index = join.indexOf(step, at);
      assert.ok(index >= at, step);
      at = index;
    }
    assert.match(join, /sub refuse \{ print STDERR "\[ScaleMax: \$_\[0\], so the command did not run\]\\n"; exit 125; \}/, 'any failure refuses the command');
    assert.doesNotMatch(join, /'[^']*'[^']*'/, 'one shell word');
    // Both before setpriv, so everything the command starts has them; the sweep (as the command
    // user, root-side work) comes before.
    assert.ok(text.indexOf('run=(perl -e "$keyjoin"') > text.indexOf('setpriv --reuid="$uid" --regid="$gid" --clear-groups -- timeout'));
  }
});

test('fix round 2, I7 (run): the wrapper\'s perl parses and packs the filter as struct sock_fprog', { skip: spawnSync('perl', ['-e', '1']).status !== 0 && 'needs perl' }, () => {
  const join = RUNNER.slice(RUNNER.indexOf("keyjoin='") + 9, RUNNER.indexOf("'\nkfilter="));
  assert.equal(spawnSync('perl', ['-c', '-e', join], { encoding: 'utf8' }).status, 0);
  const pack = join.split('\n').filter((line) => /^my \$(code|prog) =/.test(line)).join('\n');
  const result = spawnSync('perl', ['-e', `my $f = shift; ${pack} print length($prog), " ", unpack("S", $prog), " ", length($code), "\\n";`, guest.KEY_FILTER], { encoding: 'utf8' });
  assert.equal(result.stdout.trim(), `16 ${guest.keyFilterProgram().length} ${guest.keyFilterProgram().length * 8}`);
});

test('fix round 2, N1 (run): placeholders are removed only at their own path in the task folder, never through a link on the way', { skip: runnable }, (t) => {
  const share = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-made-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-made-out-')));
  t.after(() => { fs.rmSync(share, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  // Made by the task's commands: .scalemax (and settings.json in it), a submodule's .git, a
  // folder whose parent a command renamed and replaced by a link to elsewhere.
  for (const dir of ['.scalemax', 'vendor/lib/.git', 'moved']) fs.mkdirSync(path.join(share, dir), { recursive: true });
  fs.writeFileSync(path.join(share, '.scalemax', 'settings.json'), '');
  fs.mkdirSync(path.join(outside, 'victim'));
  fs.writeFileSync(path.join(outside, 'settings.json'), '');
  fs.symlinkSync(outside, path.join(share, 'sub'));
  const made = ['.scalemax', '.scalemax/settings.json', 'vendor/lib/.git', 'sub/victim', 'sub/settings.json', 'moved', '../escape'].map((rel) => `${share}/${rel}`);
  const madefile = path.join(outside, '..', `sm-made-${process.pid}`);
  fs.writeFileSync(madefile, `${made.join('\0')}\0`);
  t.after(() => fs.rmSync(madefile, { force: true }));
  fs.mkdirSync(path.join(share, '..', path.basename(share) + '-escape'), { recursive: true });
  const script = `set -u
share=${JSON.stringify(share)} madefile=${JSON.stringify(madefile)}
umount() { echo "UMOUNT \${@: -1}"; }
${shims}${guest.REMOVE_MADE}
remove_made
echo DONE`;
  const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' } });
  assert.equal(result.status, 0, result.stderr);
  for (const rel of ['.scalemax', 'vendor/lib/.git', 'moved']) assert.ok(!fs.existsSync(path.join(share, rel)), `removed: ${rel}`);
  assert.ok(fs.existsSync(path.join(share, 'vendor', 'lib')), 'only what was made');
  assert.ok(fs.existsSync(path.join(outside, 'victim')) && fs.existsSync(path.join(outside, 'settings.json')), 'nothing through the link');
  assert.doesNotMatch(result.stdout, /UMOUNT .*\/sub\//, 'not even an unmount through it');
  assert.ok(result.stdout.indexOf('UMOUNT ' + share + '/.scalemax/settings.json') < result.stdout.indexOf('UMOUNT ' + share + '/.scalemax\n'), 'deepest first');
});

test('fix round 2, N2 (run): input beyond the limit stops the command with a message instead of filling the machine\'s memory', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, () => {
  const over = waitRun('sleep 30', 'head -c 5000 /dev/zero; sleep 5', { mode: 'pipe', limit: 1024 });
  assert.equal(over.code, 143);
  assert.ok(over.ms < 10_000, `stopped (${over.ms} ms)`);
  assert.match(over.stderr, /\[ScaleMax: the command was sent more than [\d.]+ MB of input, more than the virtual machine keeps for it, so it was stopped\]/);
  // Up to the limit it is the command's input as before.
  const fed = waitRun('head -c 1000 >/dev/null; exit 4', 'head -c 1000 /dev/zero; sleep 3', { mode: 'pipe', limit: 1024 });
  assert.equal(fed.code, 4);
  assert.equal(fed.stderr, '');
  assert.ok(over.stored <= 1024, `at most the limit kept (${over.stored} bytes)`);
  assert.ok(guest.WAIT_COMMAND.includes(`( trap '' XFSZ; ulimit -f ${guest.INPUT_LIMIT / 1024}; exec cat >>"$work/input" )`));
  assert.equal(guest.INPUT_LIMIT % 1024, 0, 'ulimit -f counts in KiB');
});

test('fix round 2, N3 (run): Git\'s ownership check is off only on virtiofs, where the files\' owner says nothing', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, () => {
  for (const text of [RUNNER, WSL_RUNNER]) {
    const line = text.split('\n').find((row) => row.startsWith('[ "$(findmnt -rn -o FSTYPE -M "$share"'));
    assert.ok(line);
    const env = (fstype) => spawnSync('/bin/bash', ['-c', `set -u\nshare=/mnt/scalemax/p-1\nfindmnt() { printf '%s\\n' ${fstype}; }\ngitsafe=()\n${line}\nprintf '%s\\n' \${gitsafe[@]+"\${gitsafe[@]}"}`], { encoding: 'utf8' }).stdout.trim();
    assert.equal(env('virtiofs'), 'GIT_CONFIG_COUNT=1\nGIT_CONFIG_KEY_0=safe.directory\nGIT_CONFIG_VALUE_0=*');
    for (const other of ['9p', 'drvfs', 'ext4']) assert.equal(env(other), '', other);
    assert.ok(text.includes('PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin ${gitsafe[@]+"${gitsafe[@]}"})'));
  }
});

test('fix round 2, N6 (run): the cgroup namespace\'s root is accepted on every line (cgroup v1 hierarchies too), anything else refused', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, () => {
  const ok = (cg) => spawnSync('/bin/bash', ['-c', `${guest.CGROUP_ROOT}cgroup_root "$1"`, 'x', cg]).status === 0;
  assert.equal(ok('0::/'), true);
  assert.equal(ok('12:cpu,cpuacct:/\n11:memory:/\n1:name=systemd:/\n0::/'), true, 'WSL\'s hybrid set-up');
  assert.equal(ok(''), false);
  assert.equal(ok('0::/user.slice/user-501.slice/session-3.scope'), false);
  assert.equal(ok('12:cpu:/\n0::/init.scope'), false);
  assert.equal(ok('12:cpu:/x\n0::/'), false);
});

test('fix round 2, N7 (run): when the set-up stops on purpose it says why, and every command\'s refusal shows the reason', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-failed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const driver of ['lima', 'wsl']) {
    const text = provisionScript({ driver }).replaceAll(guest.STATE_DIR, dir);
    const part = text.slice(text.indexOf('uid=499; gid=499; unique=1'), text.indexOf('\n', text.indexOf('[[ "$uid" =~')));
    // uid 499 belongs to another account.
    const result = spawnSync('/bin/bash', ['-c', `set -eu\ngetent() { [ "$1" = passwd ] && echo 'lxd:x:499:499::/:/bin/false'; return 0; }\n${part}\necho REACHED`], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /REACHED/);
    assert.equal(fs.readFileSync(path.join(dir, 'failed'), 'utf8'), 'uid 499 belongs to another account, so commands cannot run\n');
    assert.ok(text.indexOf(`rm -f ${dir}/ready ${dir}/firewall ${dir}/failed`) < text.indexOf('uid=499'), 'an old reason goes first');
  }
  // The wrapper: the reason, never "try again"; without one, the old words.
  const runner = RUNNER.replaceAll(guest.STATE_DIR, dir);
  const block = runner.slice(runner.indexOf(`  if [ ! -e ${dir}/ready ]; then`), runner.indexOf('  mountpoint -q'));
  const say = (cmd) => spawnSync('/bin/bash', ['-c', `say() { printf '[ScaleMax: %s]\\n' "$1" >&2; }\n${cmd}\n${block}echo RAN`], { encoding: 'utf8' });
  const told = say('');
  assert.equal(told.status, 125);
  assert.equal(told.stderr, '[ScaleMax: the virtual machine could not be prepared: uid 499 belongs to another account, so commands cannot run]\n');
  fs.rmSync(path.join(dir, 'failed'));
  assert.match(say('').stderr, /not prepared; stop it and try again/);
  fs.writeFileSync(path.join(dir, 'ready'), '');
  assert.match(say('').stdout, /RAN/);
});

test('fix round 2, I8: on WSL the command user has its own ids, drvfs gives them to the share, and a share with others refuses', { skip: !fs.existsSync('/bin/bash') && 'needs bash' }, () => {
  const wslProvision = provisionScript({ driver: 'wsl' });
  assert.match(wslProvision, /uid=499; gid=499; unique=1\n# Ids of their own: refused when another account has them\./);
  assert.equal(require('../lib/vm/wsl.cjs').UID, guest.COWORK_ID);
  // Re-review 2, R4: nosuid and nodev too.
  assert.deepEqual(require('../lib/vm/wsl.cjs').args.mount('C:\\p', '/mnt/scalemax/p-1').slice(-4), ['uid=499,gid=499,metadata,nosuid,nodev', '--', 'C:\\p', '/mnt/scalemax/p-1']);
  const line = WSL_RUNNER.slice(WSL_RUNNER.indexOf('o=$(findmnt -rn -o FS-OPTIONS -M "$share"'), WSL_RUNNER.indexOf('install -d -m 0700 /run/scalemax/tasks'));
  assert.ok(line.length > 0 && !RUNNER.includes('o=$(findmnt -rn -o FS-OPTIONS'), 'WSL only');
  assert.ok(WSL_RUNNER.indexOf(line) > WSL_RUNNER.indexOf('uid=$(id -u cowork'), 'after the ids are known');
  const run = (fsOpts, vfsOpts = 'rw,nosuid,nodev,noatime') => spawnSync('/bin/bash', ['-c', `set -u\nshare=/mnt/scalemax/p-1 uid=499 gid=499\nsay() { echo "SAY $1"; }\nfindmnt() { case "$*" in *VFS-OPTIONS*) printf '%s\\n' "$VFS" ;; *FS-OPTIONS*) printf '%s\\n' "$FSO" ;; esac; }\n${line}echo RAN`], { encoding: 'utf8', env: { FSO: fsOpts, VFS: vfsOpts, PATH: process.env.PATH } });
  // WSL 2 shows drvfs as 9p, its own options after aname=drvfs; older ones with commas.
  assert.match(run('rw,dirsync,aname=drvfs;path=C:\\p;uid=499;gid=499;metadata;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5').stdout, /RAN/);
  assert.match(run('rw,uid=499,gid=499,metadata').stdout, /RAN/);
  const refusedWith = (fsOpts, vfsOpts, why) => {
    const result = run(fsOpts, vfsOpts);
    assert.equal(result.status, 125, why);
    assert.match(result.stdout, /SAY the task folder is shared with the virtual machine under another owner or with other options/, why);
  };
  for (const bad of ['rw,aname=drvfs;path=C:\\p;uid=1000;gid=1000;metadata', 'rw,uid=4990,gid=4990', 'rw,uid=499', 'rw,gid=499', '']) refusedWith(bad, undefined, bad);
  // R3: a Windows folder name holding the right text does not stand in for the real options.
  refusedWith('rw,aname=drvfs;path=C:\\x;uid=499;gid=499;y;uid=1000;gid=1000;metadata', undefined, 'forged in the path');
  refusedWith('rw,aname=drvfs;path=C:\\uid=499,gid=499;uid=1000;gid=1000', undefined, 'forged with commas');
  // R4: without nosuid or nodev on the mount itself (a path holding the words does not count).
  refusedWith('rw,uid=499,gid=499,metadata', 'rw,noatime', 'no nosuid, no nodev');
  refusedWith('rw,uid=499,gid=499,metadata', 'rw,nosuid,noatime', 'no nodev');
  refusedWith('rw,aname=drvfs;path=C:\\nosuid,nodev;uid=499;gid=499', 'rw,noatime', 'the words only in the path');
});
