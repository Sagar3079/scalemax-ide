'use strict';
// build/probe-vm.cjs: its download cache and its report (the machine itself needs a real computer).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const probe = require('../build/probe-vm.cjs');
const { downloadVerified } = require('../lib/vm/download.cjs');

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-probe-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const body = 'the pinned file\n';
  const pin = { name: 'tool.tar.gz', sha256: sha(body), bytes: body.length };
  const url = 'https://github.com/x/releases/download/v1/tool.tar.gz';
  const pins = new Map([[url, pin]]);
  const calls = [];
  // github.com redirects to its asset host, as for real.
  const network = async (address) => {
    calls.push(address);
    if (address === url) return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/tool' } });
    return new Response(served.text, { status: 200, headers: { 'content-length': String(served.text.length) } });
  };
  const served = { text: body };
  return { dir, body, pin, url, pins, calls, network, served };
}

test('the probe cache keeps a download only when it matched the pin, and reuses it after hashing it again', async (t) => {
  const { dir, body, pin, url, pins, calls, network } = setup(t);
  const log = [];
  const fetchImpl = probe.cachingFetch(dir, { fetchImpl: network, pins, log: (text) => log.push(text) });
  const first = path.join(dir, 'out', 'one');
  await downloadVerified({ url, file: first, pin, maxBytes: 1024, fetchImpl });
  assert.equal(fs.readFileSync(first, 'utf8'), body);
  assert.equal(fs.readFileSync(path.join(dir, pin.name), 'utf8'), body, 'kept in the cache');
  assert.equal(calls.length, 2, 'the redirect was followed by download.cjs');
  // Again: from the cache, nothing fetched.
  const second = path.join(dir, 'out', 'two');
  await downloadVerified({ url, file: second, pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(dir, { fetchImpl: network, pins, log: (text) => log.push(text) }) });
  assert.equal(fs.readFileSync(second, 'utf8'), body);
  assert.equal(calls.length, 2, 'reused, not downloaded');
  assert.ok(log.some((line) => /^reused tool\.tar\.gz/.test(line)));
});

test('the probe cache: a cached file that no longer matches is deleted and downloaded again; a bad download is never kept', async (t) => {
  const { dir, body, pin, url, pins, calls, network, served } = setup(t);
  fs.writeFileSync(path.join(dir, pin.name), 'tampered\n');
  const log = [];
  await downloadVerified({ url, file: path.join(dir, 'out', 'a'), pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(dir, { fetchImpl: network, pins, log: (text) => log.push(text) }) });
  assert.ok(log.some((line) => /did not match its pin/.test(line)));
  assert.equal(calls.length, 2, 'downloaded again');
  assert.equal(fs.readFileSync(path.join(dir, pin.name), 'utf8'), body);
  // The server now sends something else: download.cjs refuses it, and the cache does not keep it.
  fs.rmSync(path.join(dir, pin.name));
  served.text = 'something else\n';
  await assert.rejects(downloadVerified({ url, file: path.join(dir, 'out', 'b'), pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(dir, { fetchImpl: network, pins }) }), { code: 'VM_CHECKSUM_MISMATCH' });
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name !== 'out'), [], 'nothing kept, no partial file left');
});

test('the probe cache lives outside the repository, in the system cache folder', () => {
  // The folder is built with the host's path.join, so the expected paths are too (the separator is
  // a backslash when this test runs on Windows).
  assert.equal(probe.defaultCache({ platform: 'darwin', home: '/Users/me' }), path.join('/Users/me', 'Library', 'Caches', 'scalemax-probe-vm'));
  assert.equal(probe.defaultCache({ platform: 'linux', home: '/home/me', env: {} }), path.join('/home/me', '.cache', 'scalemax-probe-vm'));
  assert.equal(probe.defaultCache({ platform: 'linux', home: '/home/me', env: { XDG_CACHE_HOME: '/c' } }), path.join('/c', 'scalemax-probe-vm'));
  assert.equal(probe.defaultCache({ platform: 'win32', home: 'C:\\Users\\me', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } }), path.join('C:\\Users\\me\\AppData\\Local', 'scalemax-probe-vm'));
  // Every pinned address is known to it, with real checksums only.
  const urls = probe.pinnedUrls();
  assert.ok(urls.size >= 3);
  for (const [url, pin] of urls) assert.ok(url.startsWith('https://') && url.endsWith(pin.name));
});

test('the probe report: a failure shows its whole message; checks after a failed gate say NOT RUN, and the verdict counts them', async () => {
  const printed = [];
  const report = probe.createReport({ print: (text) => printed.push(text) });
  const long = `[ScaleMax: the task folder belongs to root] ${'x'.repeat(400)} the end`;
  assert.equal(await report.check('run a command', () => ({ ok: false, detail: long }), { opens: 'command', reason: 'no command could run' }), false);
  assert.ok(printed[0].includes('the end') && printed[0].includes('belongs to root'), 'nothing cut off');
  assert.equal(await report.check('sudo fails', () => true, { needs: ['command'] }), false);
  assert.equal(printed[1], 'NOT RUN sudo fails  (not run: no command could run)');
  assert.equal(await report.check('host side', () => true), true);
  assert.equal(report.verdict().text, 'VERDICT: FAIL (1 failed, 1 not run, of 3 checks)');
  assert.equal(report.verdict().ok, false);
  const clean = probe.createReport({ print: () => {} });
  await clean.check('a', () => true);
  assert.deepEqual(clean.verdict(), { ok: true, text: 'VERDICT: PASS (1 of 1 checks)' });
  // --only gives no verdict of PASS.
  const only = probe.createReport({ print: () => {}, only: 'a' });
  await only.check('a', () => true);
  await only.check('b', () => assert.fail('not selected'));
  assert.equal(only.verdict().ok, false);
  assert.match(only.verdict().text, /PARTIAL/);
});

test('the probe options', () => {
  const parsed = probe.parseArgs(['--yes', '--keep', '--cache', '/c', '--shell', 'ls -a', '--base', '/tmp/x']);
  assert.ok(parsed.flags.has('--yes') && parsed.flags.has('--keep'));
  assert.deepEqual(parsed.values, { cache: '/c', shell: 'ls -a', base: '/tmp/x' });
  assert.throws(() => probe.parseArgs(['--only']), /needs a value/);
});

// ---- review M10: the checks' conclusions, on outputs recorded on the real Mac ---------------------

const refused = { exitCode: 125, stdout: '', stderr: '[ScaleMax: the task folder belongs to root]' };
const out = (stdout, exitCode = 0) => ({ exitCode, stdout, stderr: '' });

// Re-review 2, R1: recorded on the real Mac (kept machine, e3bf3cc and after). The scripts run
// under the wrapper (the filter), and by hand as uid 499 after the wrapper's join and setperm
// but without the filter, once with the Lima key quota and once without it (as on WSL).
const rec = {
  filter: {
    add: 'seccomp 2\nadd -4 -1 38\nadd -3 -1 38\nadd -5 -1 38\n',
    search: "seccomp 2\nsearch -4 -1 38 b''\nsearch -3 -1 38 b''\nsearch -5 -1 38 b''\n",
    park: 'seccomp 2\npersistent -1 38\nthread -1 38\nsetperm -1 38\nlink -1 38\nprocess -1 38\nprocpersistent -1 38\nadd -1 38\nrequest -1 38\n',
    find: 'seccomp 2\npersistent -1 38\nread -1 38\n',
  },
  quota: {
    add: 'seccomp 0\nadd -4 -1 126\nadd -3 -1 13\nadd -5 -1 126\n',
    search: "seccomp 0\nsearch -4 -1 126 b''\nsearch -3 -1 126 b''\nsearch -5 -1 126 b''\n",
    park: 'seccomp 0\npersistent -1 13\nthread 618106094 0\nsetperm 0 0\nlink -1 122\nprocess 827379114 13\nprocpersistent -1 122\nadd -1 13\nrequest -1 13\n',
    find: 'seccomp 0\npersistent -1 13\nread -1 13\n',
  },
  open: {
    add: 'seccomp 0\nadd -4 925032901 0\nadd -3 -1 13\nadd -5 25461166 13\n',
    search: "seccomp 0\nsearch -4 925032901 0 b''\nsearch -3 -1 126 b''\nsearch -5 25461166 126 b''\n",
    park: 'seccomp 0\npersistent -1 13\nthread 1054407867 0\nsetperm 0 0\nlink -1 35\nprocess 470240371 13\nprocpersistent 52990085 13\nadd -1 13\nrequest -1 13\n',
    find: 'seccomp 0\npersistent -1 13\nread -1 13\n',
  },
};

test('probe judges: the key checks pass only on the filter\'s own answer, under Seccomp 2 (re-review 2, R1)', () => {
  const { judge } = probe;
  const ok = judge.keyring(out(rec.filter.add), out(rec.filter.search));
  assert.equal(ok.ok, true, ok.detail);
  assert.match(ok.detail, /^seccomp: task A 2, task B 2; task A: -4→-1 \(errno 38\)/);
  const route = judge.keyRoute(out(rec.filter.park), out(rec.filter.find));
  assert.equal(route.ok, true, route.detail);
  assert.match(route.detail, /procpersistent -1 \(errno 38\)/);
  // No filter, the Lima quota on (the old behaviour): every call refused, but not by the filter.
  for (const [name, set] of [['quota', rec.quota], ['no quota (WSL)', rec.open]]) {
    const keys = judge.keyring(out(set.add), out(set.search));
    assert.equal(keys.ok, false, name);
    assert.match(keys.detail, /seccomp: task A 0, task B 0 \(the key filter is not in force\)/, name);
    const way = judge.keyRoute(out(set.park), out(set.find));
    assert.equal(way.ok, false, name);
    assert.match(way.detail, /the key filter is not in force/, name);
  }
  // The filter's mode shown but another errno, or ENOSYS without the mode: still a failure.
  assert.equal(judge.keyring(out(rec.filter.add.replace('add -3 -1 38', 'add -3 -1 122')), out(rec.filter.search)).ok, false);
  assert.equal(judge.keyring(out(rec.filter.add.replace('seccomp 2\n', '')), out(rec.filter.search)).ok, false);
  assert.equal(judge.keyRoute(out(rec.filter.park.replace('procpersistent -1 38', 'procpersistent 52990085 13')), out(rec.filter.find)).ok, false);
  assert.equal(judge.keyRoute(out(rec.filter.park), out(rec.filter.find.replace('seccomp 2', 'seccomp 0'))).ok, false);
  // Before fix round 2 (6b95232): task A parked a thread keyring, task B read it.
  assert.equal(judge.keyRoute(out('persistent 734604862 0\nthread 582082697 0\nsetperm 0 0\nlink 0 0\nadd -1 122\nrequest -1 126\n'),
    out("persistent 734604862 0\nread 4 0\nentry 582082697 b'keyring;499;499;3f2a1504;_tid'\n")).ok, false);
  // Nothing printed, or a command that did not run: fails.
  assert.equal(judge.keyRoute(out(''), out(rec.filter.find)).ok, false);
  assert.equal(judge.keyRoute(out('seccomp 2\npersistent -1 38\n'), out(rec.filter.find)).ok, false, 'every call must be seen');
  assert.equal(judge.keyRoute(out(rec.filter.park), out('')).ok, false, 'task B must have run');
  assert.equal(judge.keyRoute(refused, refused).ok, false);
  assert.equal(judge.keyRoute(out(rec.filter.park), out("seccomp 2\npersistent -1 38\nread 4 0\nentry 7 b'keyring;499;499;3f2a1504;_tid'\n")).ok, false);
  for (const script of [probe.KEY_SCRIPT, probe.KEY_ROUTE_SCRIPT]) assert.match(script, /print\("seccomp", \[x\.split\(\)\[1\] for x in open\("\/proc\/self\/status"\) if x\.startswith\("Seccomp:"\)\]\[0\]\)/);
  assert.match(probe.KEY_ROUTE_SCRIPT, /k\(22, -1, -3\)/, 'KEYCTL_GET_PERSISTENT into the session keyring');
  assert.match(probe.KEY_ROUTE_SCRIPT, /k\(8, T\[0\], P\[0\]\)/, 'the thread keyring linked into it');
  assert.match(probe.KEY_ROUTE_SCRIPT, /print\("procpersistent", \*k\(22, -1, -2\)\)/, 'and into a process keyring of its own');
});

test('probe judges: the first run\'s false passes (no command ran) all fail now', () => {
  const { judge, allFailed } = probe;
  assert.equal(allFailed(refused.stdout, ['status']), false, 'sudo, umount, remount: no status printed');
  assert.equal(judge.unshare(refused, false).ok, false);
  assert.equal(judge.offlineNames(refused).ok, false);
  assert.equal(judge.loopback(refused).ok, false);
  assert.equal(judge.crossTask(refused, refused).ok, false);
  assert.equal(judge.keyring(refused, refused).ok, false);
  assert.equal(judge.cgroup(refused, refused).ok, false);
  assert.equal(judge.owned(refused).ok, false);
});

test('probe judges: the DNS check is not fooled by ls\'s own headings (real Mac)', () => {
  // The first fixed run: "dbus" in "/run/dbus:" was taken for a reached D-Bus.
  assert.equal(probe.judge.offlineNames(out('left= \nprobe-ran\n')).ok, true);
  assert.equal(probe.judge.offlineNames(out('/run/dbus:\n/run/systemd/resolve:\nleft= \nprobe-ran\n')).ok, true);
  assert.equal(probe.judge.offlineNames(out('140.82.112.3 github.com\nNAME-RESOLVED\nleft= \nprobe-ran\n')).ok, false);
  assert.equal(probe.judge.offlineNames(out('left=io.systemd.Resolve \nprobe-ran\n')).ok, false, 'a resolver socket left');
  assert.equal(probe.judge.offlineNames(out('DBUS-REACHED\nleft=\nprobe-ran\n')).ok, false);
});

test('probe judges: the user namespace check passes on the kernel\'s own refusal only, and says it was not exercised (M8)', () => {
  const apparmor = out('unshare: write failed /proc/self/uid_map: Operation not permitted\nouter=1\n');
  const verdict = probe.judge.unshare(apparmor, false);
  assert.equal(verdict.ok, true);
  assert.match(verdict.detail, /^not exercised: /);
  assert.equal(probe.judge.unshare(out('bash: unshare: command not found\nouter=127\n'), false).ok, false, 'unshare missing');
  assert.equal(probe.judge.unshare(out('outer=1\n'), false).ok, false, 'another failure');
  assert.equal(probe.judge.unshare(out('umount: .git: not mounted\nstatus=32\nwrite=1\nouter=0\n'), false).ok, true, 'exercised and held');
  assert.equal(probe.judge.unshare(out('status=0\nwrite=1\nouter=0\n'), false).ok, false, 'the unmount worked');
  assert.equal(probe.judge.unshare(out('status=32\nwrite=1\nouter=0\n'), true).ok, false, 'the file changed');
});

test('probe judges: loopback, cross-task, keyring, cgroup and ownership', () => {
  const { judge } = probe;
  assert.equal(judge.loopback(out('ifaces=lo \n1: lo inet 127.0.0.1/8\nprobe-ran\n')).ok, true);
  assert.equal(judge.loopback(out('ifaces=eth0 lo \nprobe-ran\n')).ok, false, 'the real Mac before the fix: eth0 in /sys');
  assert.equal(judge.loopback(out('ifaces=lo \nconnected\nprobe-ran\n')).ok, false);
  // Cross-task: markers written, none seen, no writable file.
  const wrote = out('wrote /dev/shm\nwrote /var/tmp\nprobe-ran\n');
  assert.equal(judge.crossTask(wrote, out('probe-ran\n')).ok, true);
  assert.equal(judge.crossTask(wrote, out('/run/screen/probe-cross-task\nprobe-ran\n')).ok, false, 'the real Mac before the sweep');
  assert.equal(judge.crossTask(out('wrote /dev/shm\nwritable /etc/shared.txt\nprobe-ran\n'), out('probe-ran\n')).ok, false, 'a writable file');
  // Keyring: before fix round 1 task B read task A's key (and the filter's mode is not shown).
  assert.equal(judge.keyring(out('add -4 158469243 0\nadd -3 1 0\nadd -5 1 0\n'), out("search -4 158469243 0 b'secret-of-task-a'\nsearch -3 -1 126 b''\nsearch -5 -1 126 b''\n")).ok, false);
  assert.equal(judge.keyring(out(rec.filter.add), out(`${rec.filter.search}09720c7b I--Q--- 1 perm 3f010000 501 1000 user smprobe: 11\n`)).ok, false, 'seen in /proc/keys');
  // cgroup: both modes; /sys read-only by its mount options (N5: touch failed on a writable
  // sysfs too), every cgroup line the namespace root (N6: WSL's v1 hierarchies).
  const cg = out('entries=0\ncg=0::/ \nmkcg=1\nsysopts=ro,nosuid,nodev,noexec,relatime\n');
  assert.equal(judge.cgroup(cg, cg).ok, true);
  assert.equal(judge.cgroup(out('entries=0\ncg=12:cpu,cpuacct:/ 1:name=systemd:/ 0::/ \nmkcg=1\nsysopts=ro,relatime\n'), cg).ok, true, 'cgroup v1 hierarchies');
  assert.equal(judge.cgroup(out('entries=14\ncg=0::/user.slice/user-501.slice/session-3.scope \nmkcg=0\nsysopts=rw,nosuid\n'), cg).ok, false, 'the real Mac before the fix');
  assert.equal(judge.cgroup(out('entries=0\ncg=0::/ \nmkcg=1\nsysopts=rw,nosuid,nodev,noexec,relatime\nsys=1\n'), cg).ok, false, 'a writable /sys, though touch failed');
  assert.equal(judge.cgroup(out('entries=0\ncg=0::/ \nmkcg=1\n'), cg).ok, false, 'no options read');
  assert.equal(judge.cgroup(out('entries=0\ncg=12:cpu:/x 0::/ \nmkcg=1\nsysopts=ro\n'), cg).ok, false);
  // Ownership (as root), every mount searched on its own (N5).
  const mounts = 'mount /\nmount /run\nmount /dev/shm\nmount /run/lock\n';
  const owned = `ids=499 499 501\n${mounts}User cowork is not allowed to run sudo on lima-cowork.\nprobe-ran\n`;
  assert.equal(judge.owned(out(owned)).ok, true);
  assert.equal(judge.owned(out('ids=499 499 501\nUser cowork is not allowed to run sudo on lima-cowork.\nprobe-ran\n')).ok, false, 'no mount was searched');
  assert.equal(judge.owned(out(`ids=501 1000 501\n${mounts}User cowork is not allowed to run sudo on lima-cowork.\nprobe-ran\n`)).ok, false, 'the Lima user\'s uid');
  assert.equal(judge.owned(out(`ids=499 499 501\n${mounts}/dev/shm/left-by-a-task\nUser cowork is not allowed to run sudo on lima-cowork.\nprobe-ran\n`)).ok, false, 'something of its uid on another mount');
  assert.equal(judge.owned(out(`ids=499 499 501\n${mounts}(ALL) NOPASSWD: ALL\nprobe-ran\n`)).ok, false, 'a sudo rule');
  // N4: on QEMU/9p the shared uid is by design, and the line says what stops its sudo rule.
  const shared = judge.owned(out(`ids=1000 1000 1000\n${mounts}/home/me.guest\nUser cowork is not allowed to run sudo on lima-cowork.\nprobe-ran\n`), { sharedUid: true });
  assert.equal(shared.ok, true);
  assert.match(shared.detail, /NOPASSWD sudo rule is stopped only by no_new_privs/);
  assert.equal(judge.owned(out(`ids=0 0 1000\n${mounts}probe-ran\n`), { sharedUid: true }).ok, false, 'never root');
  assert.equal(judge.owned(out(owned), { sharedUid: true }).ok, false, 'on 9p the uid is the Lima user\'s, or something else is wrong');
});

// ---- review I6 and M9: the probe only touches what it made ---------------------------------------

// A kept machine is Lima's (macOS and Linux): the test needs the real /tmp, and on Windows keptBase
// refuses before it reads anything (the test after this one, which runs everywhere).
test('--shell and --clean act only on a smvm-… folder of the temporary folder that holds the probe\'s marker', { skip: process.platform === 'win32' && 'a kept machine is Lima only; Windows refuses (next test)' }, (t) => {
  const tmp = fs.realpathSync('/tmp');
  const base = fs.mkdtempSync(path.join(tmp, 'smvm-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.throws(() => probe.keptBase(base), /no marker of the probe/);
  probe.writeMarker(base, { instance: 'cowork' });
  assert.deepEqual(probe.keptBase(base), { base, instance: 'cowork' });
  assert.throws(() => probe.writeMarker(base, { instance: 'cowork' }), /EEXIST/, 'never over an existing file');
  // A marker copied into another folder names the folder it was made for.
  const copy = fs.mkdtempSync(path.join(tmp, 'smvm-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.copyFileSync(path.join(base, probe.MARKER), path.join(copy, probe.MARKER));
  assert.throws(() => probe.keptBase(copy), /no marker of the probe/);
  // Not a probe folder at all: refused before anything is read.
  for (const other of [os.homedir(), tmp, path.join(base, 'd'), '/']) assert.throws(() => probe.keptBase(other), /not a folder the probe made|does not exist/, other);
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'd'));
  assert.throws(() => probe.keptBase(project), /not a folder the probe made/, 'the review\'s example: a project with a d folder');
  // Windows: the WSL machine's name is ScaleMax's own, so never.
  assert.throws(() => probe.keptBase(base, { platform: 'win32' }), /not available on Windows/);
});

test('on Windows --shell and --clean are refused before anything is read, whatever the folder', (t) => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'smvm-'));
  t.after(() => fs.rmSync(real, { recursive: true, force: true }));
  for (const base of [real, path.join(real, 'missing'), os.homedir()]) {
    assert.throws(() => probe.keptBase(base, { platform: 'win32' }), /not available on Windows/, base);
  }
  assert.deepEqual(fs.readdirSync(real), [], 'nothing was written');
});

test('the cache folder must be this user\'s and writable by no one else; a planted link is never written through', { skip: typeof process.getuid !== 'function' && 'POSIX only' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cache-own-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(probe.ownCacheDir(path.join(dir, 'c')), path.join(dir, 'c'));
  assert.equal(fs.statSync(path.join(dir, 'c')).mode & 0o777, 0o700);
  fs.chmodSync(path.join(dir, 'c'), 0o777);
  assert.throws(() => probe.ownCacheDir(path.join(dir, 'c')), /writable by no one else/);
  assert.throws(() => probe.ownCacheDir(path.join(dir, 'c'), { uid: process.getuid() + 1 }), /belong to this user/);
  fs.chmodSync(path.join(dir, 'c'), 0o700);
  fs.symlinkSync(path.join(dir, 'c'), path.join(dir, 'link'));
  assert.throws(() => probe.ownCacheDir(path.join(dir, 'link')), /not a folder/);
  // A link planted at the partial file's name: the target is not touched.
  const { pin, url, pins, network, body } = setup(t);
  const cache = path.join(dir, 'c');
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'keep me\n');
  fs.symlinkSync(victim, path.join(cache, `${pin.name}.${process.pid}.partial`));
  await downloadVerified({ url, file: path.join(dir, 'out'), pin, maxBytes: 1024, fetchImpl: probe.cachingFetch(cache, { fetchImpl: network, pins }) });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me\n');
  assert.equal(fs.readFileSync(path.join(cache, pin.name), 'utf8'), body);
});
