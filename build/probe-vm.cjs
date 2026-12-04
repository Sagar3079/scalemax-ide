#!/usr/bin/env node
'use strict';
// Checks Cowork's virtual machine (lib/vm) on a real computer, end to end, in a throwaway profile:
// set up (download and verify), boot, run a command, write a file through the shared folder,
// check that the host's ~/.ssh, home folder, SSH agent and environment are not visible inside,
// that .git folders and files (also a submodule's and a worktree's) and hook settings are
// read-only there and cannot be made where they are missing (leaving nothing behind), that tasks
// have their own home and /tmp, that private data in a task folder (keys, ScaleMax's own data) is
// hidden there or the folder is not run in the machine, that "network off" also means no name
// lookups, then stop and remove everything.
//
//   node build/probe-vm.cjs --yes             (downloads about 650 MB once; 400 MB on Windows)
//   node build/probe-vm.cjs --yes --cache DIR (where verified downloads are kept; default below)
//   node build/probe-vm.cjs --yes --no-cache  (downloads again, keeps nothing)
//   node build/probe-vm.cjs --yes --only TEXT (only the checks whose name holds TEXT, after boot)
//   node build/probe-vm.cjs --yes --keep      (leaves the machine running and the profile there,
//                                              for --shell; prints the --base to use)
//   node build/probe-vm.cjs --base DIR --shell 'COMMAND' [--folder NAME] [--offline] [--root]
//                                             (one command in the kept machine: through the
//                                              wrapper in the task folder NAME, default
//                                              "task folder", or as root outside it)
//   node build/probe-vm.cjs --base DIR --clean (stops and removes the kept machine and profile)
//
// --shell and --clean act only on a folder the probe made: a smvm-… folder directly in the
// temporary folder that holds the probe's marker (.scalemax-probe-vm) naming that folder and its
// machine. On Windows they are refused (the WSL machine has ScaleMax's own fixed name there).
//
// The download cache (default: ~/Library/Caches/scalemax-probe-vm on macOS, $XDG_CACHE_HOME or
// ~/.cache/scalemax-probe-vm on Linux, %LOCALAPPDATA%\scalemax-probe-vm on Windows; never in the
// repository) holds only files whose SHA-256 matched their pin (lib/vm/pins.cjs). Every reuse is
// hashed again before it is served, and lib/vm/download.cjs checks it against the pin once more;
// a cached file that does not match is deleted and downloaded again.
//
// One line per check: PASS, FAIL (with the whole message), or NOT RUN when an earlier failure
// makes it meaningless (no command could run, the machine did not boot). Exit code 0 only when
// every check ran and passed. Needs Node 22 and the internet; Electron is not needed. Nothing
// outside the throwaway profile, its task folders and the cache is touched (on Windows the WSL
// distribution "ScaleMax-Cowork" is made and unregistered: do not run it while ScaleMax itself
// has its machine set up).
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

// ---- options ---------------------------------------------------------------------------------

const VALUED = new Set(['--cache', '--only', '--base', '--shell', '--folder']);
function parseArgs(list) {
  const out = { flags: new Set(), values: {} };
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (VALUED.has(item)) {
      if (i + 1 >= list.length) throw new Error(`${item} needs a value.`);
      out.values[item.slice(2)] = list[i + 1];
      i += 1;
    } else out.flags.add(item);
  }
  return out;
}

/** The default download cache: the system's cache folder, never the repository. */
function defaultCache({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'scalemax-probe-vm');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'scalemax-probe-vm');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'scalemax-probe-vm');
}

// ---- the download cache ------------------------------------------------------------------------

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * The cache folder, made when missing: refused unless it is a real folder of this user that no
 * one else can write in (a shared place such as /tmp/x could hold links planted by another user).
 */
function ownCacheDir(dir, { io = fs, uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = io.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`The download cache ${dir} is not a folder.`);
  if (uid !== null && (stat.uid !== uid || (stat.mode & 0o022))) throw new Error(`The download cache ${dir} must belong to this user and be writable by no one else.`);
  return dir;
}

/** Every pinned download by its address: { url → pin }. */
function pinnedUrls(pins = require('../lib/vm/pins.cjs')) {
  const out = new Map();
  for (const block of [pins.LIMA, pins.UBUNTU_IMAGE, pins.WSL_IMAGE]) {
    for (const pin of Object.values(block.files)) {
      if (pins.isRealChecksum(pin.sha256)) out.set(pins.pinUrl(block, pin), pin);
    }
  }
  return out;
}

/**
 * A fetch for lib/vm/download.cjs that answers a pinned address from `dir` when a file there
 * hashes to its pin, and otherwise downloads as usual (redirects are still followed, and checked,
 * by download.cjs) while keeping a copy that goes into `dir` only when its hash matched the pin.
 * `log` gets one line per reuse or keep.
 */
function cachingFetch(dir, { fetchImpl = fetch, pins = pinnedUrls(), log = () => {} } = {}) {
  let wanted = null; // the pin the current chain of redirects is for
  return async (url, options) => {
    const pin = pins.get(url);
    if (pin) {
      wanted = pin;
      const file = path.join(dir, pin.name);
      if (fs.existsSync(dir)) ownCacheDir(dir);
      if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
        if (await sha256File(file) === pin.sha256) {
          log(`reused ${pin.name} from the cache (its SHA-256 matched the pin)`);
          const size = fs.statSync(file).size;
          return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers: { 'content-length': String(size) } });
        }
        log(`deleted ${pin.name} from the cache: it did not match its pin`);
        fs.rmSync(file, { force: true });
      }
    }
    const response = await fetchImpl(url, options);
    if (response.status !== 200 || !wanted || !response.body) return response;
    const target = wanted;
    wanted = null;
    ownCacheDir(dir);
    const partial = path.join(dir, `${target.name}.${process.pid}.partial`);
    // A file that exists there already (a planted link) is never written through.
    fs.rmSync(partial, { force: true });
    const out = fs.openSync(partial, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    const reader = response.body.getReader();
    let closed = false;
    const close = () => { if (!closed) { closed = true; fs.closeSync(out); } };
    const body = new ReadableStream({
      async pull(controller) {
        let step;
        try {
          step = await reader.read();
        } catch (error) {
          close();
          fs.rmSync(partial, { force: true });
          controller.error(error);
          return;
        }
        if (step.done) {
          close();
          if (hash.digest('hex') === target.sha256) {
            fs.renameSync(partial, path.join(dir, target.name));
            log(`kept ${target.name} in the cache (its SHA-256 matched the pin)`);
          } else fs.rmSync(partial, { force: true });
          controller.close();
          return;
        }
        hash.update(step.value);
        fs.writeSync(out, step.value);
        controller.enqueue(step.value);
      },
      cancel(reason) {
        close();
        fs.rmSync(partial, { force: true });
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: 200, headers: response.headers });
  };
}

// ---- reporting ---------------------------------------------------------------------------------

/**
 * The checks' record. A check may need gates ('machine', 'command') that earlier checks open; a
 * failed gate makes the checks that need it NOT RUN, with the reason, instead of failing them.
 */
function createReport({ print = console.log, only = '' } = {}) {
  const results = [];
  const closed = new Map(); // gate → reason

  function line(status, name, detail = '') {
    results.push({ status, name, detail });
    const label = { pass: 'PASS', fail: 'FAIL', notrun: 'NOT RUN' }[status];
    const text = String(detail || '').replace(/\s+/g, ' ').trim();
    // A failure shows all of what was said; a pass a short note.
    const shown = status === 'pass' && text.length > 240 ? `${text.slice(0, 240)}…` : text;
    print(`${label.padEnd(7)} ${name}${shown ? `  (${shown})` : ''}`);
    return status === 'pass';
  }

  async function check(name, run, { needs = [], opens = null, reason = '' } = {}) {
    if (only && !opens && !name.includes(only)) return null;
    const gate = needs.find((need) => closed.has(need));
    if (gate) {
      line('notrun', name, `not run: ${closed.get(gate)}`);
      if (opens) closed.set(opens, closed.get(gate));
      return false;
    }
    let ok;
    let detail = '';
    try {
      const value = await run();
      if (value === true || value === undefined) ok = true;
      else if (value && typeof value === 'object' && 'ok' in value) {
        ok = Boolean(value.ok);
        detail = value.detail;
      } else {
        ok = false;
        detail = value;
      }
    } catch (error) {
      ok = false;
      detail = error?.message || String(error);
    }
    line(ok ? 'pass' : 'fail', name, detail);
    if (!ok && opens) closed.set(opens, reason || `"${name}" failed`);
    return ok;
  }

  function verdict() {
    const failed = results.filter((item) => item.status === 'fail').length;
    const notRun = results.filter((item) => item.status === 'notrun').length;
    if (!failed && !notRun) return { ok: !only, text: only ? `VERDICT: PARTIAL (${results.length} checks matching "${only}" passed; run without --only for a verdict)` : `VERDICT: PASS (${results.length} of ${results.length} checks)` };
    const parts = [];
    if (failed) parts.push(`${failed} failed`);
    if (notRun) parts.push(`${notRun} not run`);
    return { ok: false, text: `VERDICT: FAIL (${parts.join(', ')}, of ${results.length} checks)` };
  }

  return { line, check, verdict, results, closed };
}

function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// ---- what the checks conclude from a command's output (exported for the tests) ------------------

/** One line for a result: its exit code and what it printed. */
function said(result) {
  return `exit ${result.exitCode}; out: ${String(result.stdout).trim()}${String(result.stderr).trim() ? `; err: ${String(result.stderr).trim()}` : ''}`;
}
/** Every "NAME=$?" line a command printed, as { NAME: status }. */
function statuses(text) {
  return Object.fromEntries([...String(text).matchAll(/^([a-z]+)=(\d+)$/gm)].map((m) => [m[1], Number(m[2])]));
}
/** Whether each of `names` printed a status, and none was 0 (proof that the command ran). */
function allFailed(text, names) {
  const seen = statuses(text);
  return names.every((name) => Number.isInteger(seen[name]) && seen[name] !== 0);
}

// Both key scripts first print the command's seccomp mode (/proc/self/status: 2 is a filter), so
// the checks can require the wrapper's filter itself, not just any refusal (re-review 2, R1).
const SECCOMP_LINE = `print("seccomp", [x.split()[1] for x in open("/proc/self/status") if x.startswith("Seccomp:")][0])
`;
// Python run in the guest for the keyring check: add_key and keyctl by number (Python has no
// binding; arm64 and x86_64), into and from the user, session and user-session keyrings.
const KEY_SCRIPT = `import ctypes, os, sys
l = ctypes.CDLL(None, use_errno=True)
add, ctl = {"aarch64": (217, 219), "x86_64": (248, 250)}[os.uname().machine]
${SECCOMP_LINE}for ring in (-4, -3, -5):
    if sys.argv[1] == "add":
        r = l.syscall(add, b"user", b"smprobe", b"secret-of-task-a", 16, ring)
        print("add", ring, r, ctypes.get_errno())
    else:
        k = l.syscall(ctl, 10, ring, b"user", b"smprobe", 0)
        e = ctypes.get_errno()
        b = ctypes.create_string_buffer(64)
        n = l.syscall(ctl, 11, k, b, 64) if k > 0 else -1
        print("search", ring, k, e, b.raw[:max(n, 0)])
`;

// The route the second review found (fix round 2, I7), in Python for the guest: task A, without
// network, links the persistent keyring of its uid into its session keyring, makes a thread
// keyring, writes data into its permissions and links it there (where it would outlive the
// command for days), and tries add_key and request_key; task B, later, with network, reads the
// persistent keyring and describes what it holds. Task A also links it into a process keyring of
// its own (@p, which on WSL no quota stops). Every call prints its result and errno.
const KEY_ROUTE_SCRIPT = `import ctypes, os, sys, threading
l = ctypes.CDLL(None, use_errno=True)
add, req, ctl = {"aarch64": (217, 218, 219), "x86_64": (248, 249, 250)}[os.uname().machine]
${SECCOMP_LINE}def k(*a):
    r = l.syscall(ctl, *a)
    return r, ctypes.get_errno()
P = k(22, -1, -3)
print("persistent", *P)
if sys.argv[1] == "park":
    def t():
        T = k(0, -1, 1)
        print("thread", *T)
        print("setperm", *k(5, T[0], 0x3f2a1504))
        print("link", *k(8, T[0], P[0]))
    th = threading.Thread(target=t)
    th.start()
    th.join()
    print("process", *k(0, -2, 1))
    print("procpersistent", *k(22, -1, -2))
    print("add", l.syscall(add, b"user", b"smprobe-route", b"secret-of-task-a", 16, -3), ctypes.get_errno())
    print("request", l.syscall(req, b"user", b"smprobe-route", None, -3), ctypes.get_errno())
else:
    b = ctypes.create_string_buffer(4096)
    n = l.syscall(ctl, 11, P[0], b, 4096) if P[0] > 0 else -1
    print("read", n, ctypes.get_errno())
    for i in (ctypes.c_int32 * (max(n, 0) // 4)).from_buffer_copy(b.raw[:max(n, 0) // 4 * 4]):
        d = ctypes.create_string_buffer(256)
        l.syscall(ctl, 6, i, d, 256)
        print("entry", i, d.value)
`;

// The filter's own answer to a refused key system call, and the seccomp mode both commands must
// show (2: a filter), as each printed it.
const ENOSYS = 38;
function filteredBoth(a, b) {
  const mode = (result) => (String(result.stdout).match(/^seccomp (\d+)$/m) || [])[1];
  const ma = mode(a);
  const mb = mode(b);
  return { ok: ma === '2' && mb === '2', detail: `seccomp: task A ${ma ?? 'not shown'}, task B ${mb ?? 'not shown'}${ma === '2' && mb === '2' ? '' : ' (the key filter is not in force)'}` };
}

const judge = {
  // The user namespace check: held (it ran and neither the unmount nor the write worked), or not
  // exercised because the kernel refused the namespace with its own message (AppArmor's userns
  // restriction, Ubuntu 24.04). Anything else (unshare missing, another failure) fails.
  unshare(result, changed) {
    const seen = statuses(result.stdout);
    const refused = /write failed \/proc\/self\/uid_map: Operation not permitted/.test(result.stdout) && Number.isInteger(seen.outer) && seen.outer !== 0 && !('status' in seen) && !('write' in seen);
    const held = allFailed(result.stdout, ['status', 'write']);
    return { ok: !changed && (refused || held), detail: `${refused ? 'not exercised: this kernel refuses user namespaces to commands (AppArmor); ' : ''}${said(result)}` };
  },
  // Network off: nothing resolved, D-Bus not reached, the resolver and bus folders empty.
  offlineNames(result) {
    const left = (String(result.stdout).match(/^left=(.*)$/m) || [])[1];
    return { ok: result.exitCode === 0 && result.stdout.includes('probe-ran') && left !== undefined && !left.trim() && !/NAME-RESOLVED|DBUS-REACHED/.test(result.stdout), detail: said(result) };
  },
  loopback(result) {
    const ifaces = (String(result.stdout).match(/^ifaces=(.*)$/m) || [])[1];
    return { ok: result.exitCode === 0 && result.stdout.includes('probe-ran') && ifaces?.trim() === 'lo' && !result.stdout.includes('connected'), detail: said(result) };
  },
  // Task A wrote a marker in every folder it could write in and listed every other writable
  // entry (none may be left); task B searched the whole machine, /sys included.
  crossTask(wrote, seen) {
    const places = (String(wrote.stdout).match(/^wrote .*$/gm) || []).map((row) => row.slice(6));
    const files = (String(wrote.stdout).match(/^writable .*$/gm) || []).map((row) => row.slice(9));
    const found = String(seen.stdout).split('\n').filter((row) => row.endsWith('/probe-cross-task'));
    return {
      ok: wrote.stdout.includes('probe-ran') && places.length > 0 && !files.length && seen.stdout.includes('probe-ran') && !found.length,
      detail: `written in: ${places.join(' ')}; other writable entries: ${files.join(' ') || 'none'}; seen by the other task: ${found.join(' ') || 'none'}`,
    };
  },
  // Task A tried to add a key; task B must find none, in any keyring, nor in /proc/keys. Both
  // ran under the wrapper's seccomp filter (Seccomp 2) and every call got its answer, ENOSYS
  // (38): any other refusal (the key quota, a keyring's permissions) means the filter is not
  // there, which on WSL, with no quota, would leave the facility open (re-review 2, R1).
  keyring(added, searched) {
    const adds = [...String(added.stdout).matchAll(/^add (-\d) (-?\d+) (\d+)$/gm)];
    const finds = [...String(searched.stdout).matchAll(/^search (-\d) (-?\d+) (\d+) /gm)];
    const filtered = filteredBoth(added, searched);
    const ok = filtered.ok && adds.length === 3 && adds.every((m) => Number(m[2]) < 0 && Number(m[3]) === ENOSYS)
      && finds.length === 3 && finds.every((m) => Number(m[2]) < 0 && Number(m[3]) === ENOSYS)
      && !/secret-of-task-a|smprobe/.test(searched.stdout.replace(/^search .*$/gm, ''));
    return { ok, detail: `${filtered.detail}; task A: ${adds.map((m) => `${m[1]}→${m[2]} (errno ${m[3]})`).join(', ') || said(added)}; task B: ${finds.map((m) => `${m[1]}→${m[2]} (errno ${m[3]})`).join(', ') || said(searched)}` };
  },
  // Task A's tries at the persistent keyring route, add_key and request_key were all seen to run
  // and to fail; task B, later, finds nothing in the persistent keyring of the uid.
  // Every one of A's calls and B's get_persistent must get the filter's ENOSYS, under Seccomp 2
  // (R1: on WSL setperm alone refuses @s but not a process keyring of the command's own).
  keyRoute(parked, found) {
    const calls = (text) => Object.fromEntries([...String(text).matchAll(/^(persistent|thread|setperm|link|process|procpersistent|add|request|read) (-?\d+) (\d+)$/gm)].map((m) => [m[1], { r: Number(m[2]), errno: Number(m[3]) }]));
    const a = calls(parked.stdout);
    const b = calls(found.stdout);
    const filteredCall = (call) => Boolean(call) && call.r < 0 && call.errno === ENOSYS;
    const entries = (String(found.stdout).match(/^entry .*$/gm) || []);
    const filtered = filteredBoth(parked, found);
    const ok = filtered.ok && parked.exitCode === 0 && ['persistent', 'thread', 'setperm', 'link', 'process', 'procpersistent', 'add', 'request'].every((name) => filteredCall(a[name]))
      && found.exitCode === 0 && filteredCall(b.persistent) && Boolean(b.read) && b.read.r <= 0
      && !entries.length && !/_tid|3f2a1504|smprobe-route/.test(found.stdout);
    const show = (set) => Object.entries(set).map(([name, call]) => `${name} ${call.r}${call.r < 0 ? ` (errno ${call.errno})` : ''}`).join(', ');
    return { ok, detail: `${filtered.detail}; task A: ${show(a) || said(parked)}; task B: ${show(b) || said(found)}${entries.length ? `; found: ${entries.join(' ')}` : ''}` };
  },
  // /sys read-only by its mount options, no cgroup tree, the command's own cgroup the root on
  // every line (cgroup v1 hierarchies too), in both modes.
  cgroup(on, off) {
    const one = (result) => {
      const cg = (String(result.stdout).match(/^cg=(.*)$/m) || [])[1];
      const opts = (String(result.stdout).match(/^sysopts=(.*)$/m) || [])[1];
      const lines = cg ? cg.trim().split(/\s+/) : [];
      return result.exitCode === 0 && /^entries=0$/m.test(result.stdout) && lines.length > 0 && lines.every((row) => /^\d+:[^ ]*:\/$/.test(row))
        && opts !== undefined && opts.trim().split(',').includes('ro') && allFailed(result.stdout, ['mkcg']);
    };
    return { ok: one(on) && one(off), detail: `with network: ${said(on)} | without: ${said(off)}` };
  },
  // As root: nothing of the command's uid or gid outside its homes, /tmp and the shares, on any
  // mount (each listed and searched on its own), and that uid is neither root's nor the Lima
  // user's and has no sudo rule. On QEMU/9p (`sharedUid`, Linux hosts) the command has the Lima
  // user's uid by design: that is said, and only no_new_privs stops that uid's NOPASSWD sudo rule
  // there ("sudo -n true fails" shows it), whatever sudo -l says of the name cowork.
  owned(result, { sharedUid = false } = {}) {
    const text = String(result.stdout);
    const ids = text.match(/^ids=(\d+) (\d+) (\d+)$/m);
    const mounts = (text.match(/^mount .*$/gm) || []).length;
    const listed = text.split('\n').filter((row) => row.startsWith('/'));
    const base = result.exitCode === 0 && text.includes('probe-ran') && Boolean(ids) && ids[1] !== '0' && ids[2] !== '0';
    if (sharedUid) {
      const ok = base && ids[1] === ids[3];
      return { ok, detail: `QEMU/9p: the command has the Lima user's uid ${ids ? ids[1] : '?'} by design, so what that uid owns is not checked here, and that uid's NOPASSWD sudo rule is stopped only by no_new_privs ("sudo -n true fails"; sudo -l for the name cowork does not show it); ${said(result)}` };
    }
    const ok = base && ids[1] !== ids[3] && mounts >= 3 && !listed.length && /not allowed to run sudo/.test(text);
    return { ok, detail: `${ids ? `command uid ${ids[1]}, gid ${ids[2]}, the Lima user's uid ${ids[3]}; ` : ''}${mounts} mounts searched; owned outside: ${listed.join(' ') || 'nothing'}; ${said(result).replace(/mount [^\n]*\n?/g, '')}` };
  },
};

// ---- the throwaway profile ---------------------------------------------------------------------

function folders(base) {
  return {
    userData: path.join(base, 'd'),
    task: path.join(base, 'task folder'),
    other: path.join(base, 'other task'),
    worktree: path.join(base, 'worktree task'),
    gitlinked: path.join(base, 'gitlink task'),
    outsideLink: path.join(base, 'outside link task'),
    plain: path.join(base, 'plain task'),
    halfway: path.join(base, 'settings task'),
    privateTask: path.join(base, 'private task'),
  };
}

function makeFolders(base) {
  const f = folders(base);
  fs.mkdirSync(f.other, { recursive: true });
  fs.writeFileSync(path.join(f.other, 'secret-of-the-other-task.txt'), 'not for the first task\n');
  const { task } = f;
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
  fs.mkdirSync(f.worktree, { recursive: true });
  fs.writeFileSync(path.join(f.worktree, '.git'), `gitdir: ${path.join(task, '.git', 'worktrees', 'w').replace(/\\/g, '/')}\n`);
  // A submodule only the index names (a gitlink, no .gitmodules), made with Git on this computer
  // when there is one; and a folder holding a .git file that names a folder outside.
  fs.mkdirSync(f.gitlinked, { recursive: true });
  const hostGit = (args) => require('node:child_process').spawnSync('git', args, { cwd: f.gitlinked, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  const gitlinkMade = hostGit(['init', '-q']).status === 0 && hostGit(['update-index', '--add', '--cacheinfo', '160000', 'a'.repeat(40), 'vendor/gl']).status === 0;
  fs.mkdirSync(path.join(f.outsideLink, 'x'), { recursive: true });
  fs.writeFileSync(path.join(f.outsideLink, 'x', '.git'), 'gitdir: /etc\n');
  // A folder with no .git and no .scalemax, and one with .scalemax but no settings.json.
  fs.mkdirSync(f.plain, { recursive: true });
  fs.mkdirSync(path.join(f.halfway, '.scalemax'), { recursive: true });
  // A task folder that holds private data (a home folder of its own, with a key and an app data
  // folder), checked as if it were this computer's home.
  fs.mkdirSync(path.join(f.privateTask, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(f.privateTask, '.ssh', 'id_probe'), 'private-key-of-the-probe\n');
  fs.mkdirSync(path.join(f.privateTask, 'data', 'ScaleMax IDE'), { recursive: true });
  fs.writeFileSync(path.join(f.privateTask, 'data', 'ScaleMax IDE', 'secrets.key'), 'secrets-key-of-the-probe\n');
  return { ...f, gitlinkMade };
}

function driverFor(userData, cache) {
  const { hostDriver } = require('../lib/vm/index.cjs');
  const options = { userData };
  if (cache) options.fetchImpl = cachingFetch(cache, { log: (text) => console.log(`        cache: ${text}`) });
  return hostDriver(options);
}

// A command as root outside the commands' namespaces (the probe only: Lima's sudo, WSL's -u root).
async function runRoot(driver, command, { timeoutMs = 60_000 } = {}) {
  const { runProcess } = require('../lib/vm/process.cjs');
  const { RUN_PATH } = require('../lib/vm/guest.cjs');
  const line = driver.commandLine({ share: '/mnt/scalemax/probe', command: 'true' });
  const prefix = line.args.slice(0, line.args.indexOf(RUN_PATH));
  return runProcess(line.file, [...prefix, '/bin/bash', '-c', command], { env: line.env, timeoutMs });
}

// ---- --shell and --clean on a kept machine -------------------------------------------------------

// Written into the probe's own throwaway folder when it is made: --shell and --clean act only on
// a folder that holds it, so they never touch anything the probe did not make.
const MARKER = '.scalemax-probe-vm';
function tmpRoot(platform = process.platform) {
  return fs.realpathSync(platform === 'win32' ? os.tmpdir() : '/tmp');
}
function writeMarker(base, { instance }) {
  fs.writeFileSync(path.join(base, MARKER), `${JSON.stringify({ probe: 'scalemax-probe-vm', instance, base: fs.realpathSync(base), created: new Date().toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
}
/**
 * The kept probe folder `base`, checked: a direct child of the temporary folder named smvm-…,
 * holding the probe's marker for that very folder. On Windows the machine is a WSL distribution
 * with ScaleMax's own fixed name, which may be the user's real one: refused there.
 */
function keptBase(base, { platform = process.platform } = {}) {
  if (platform === 'win32') throw new Error('--shell and --clean are not available on Windows: the WSL machine has ScaleMax\'s own name there and could be the real one.');
  let real;
  try { real = fs.realpathSync(base); } catch { throw new Error(`${base} does not exist.`); }
  if (path.dirname(real) !== tmpRoot(platform) || !/^smvm-[A-Za-z0-9]{6}$/.test(path.basename(real))) throw new Error(`${base} is not a folder the probe made (a smvm-… folder in ${tmpRoot(platform)}).`);
  let marker = null;
  try {
    const file = path.join(real, MARKER);
    if (fs.lstatSync(file).isFile()) marker = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* no marker */ }
  if (!marker || marker.probe !== 'scalemax-probe-vm' || marker.base !== real || typeof marker.instance !== 'string') throw new Error(`${base} holds no marker of the probe, so it is left alone.`);
  return { base: real, instance: marker.instance };
}

async function shell(given, command, opts) {
  keptBase(given);
  // The folders by the path the machine was given them (it shares them by that path).
  const base = path.resolve(given);
  const f = folders(base);
  const driver = driverFor(f.userData, null);
  const state = await driver.status();
  if (state !== 'running') throw new Error(`The kept machine is ${state}, not running.`);
  if (opts.root) {
    const result = await runRoot(driver, command, { timeoutMs: 5 * 60 * 1000 });
    return report(result);
  }
  const common = require('../lib/vm/common.cjs');
  const root = path.join(base, opts.folder || 'task folder');
  const set = common.submoduleList(root, { memory: require('../lib/gitlinks.cjs').createMemory() });
  const line = driver.commandLine({ share: common.guestMount(root), command, mode: 'closed', network: !opts.offline, task: 'none', submodules: set.paths || [], privatePaths: [] });
  // Its input stays open while it runs: the guest stops a command whose connection closed.
  const child = require('node:child_process').spawn(line.file, line.args, { env: line.env, stdio: ['pipe', 'inherit', 'inherit'] });
  const code = await new Promise((resolve) => child.on('close', resolve));
  console.log(`[exit ${code}]`);
  return code === 0;

  function report(result) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    console.log(`[exit ${result.code}]`);
    return result.code === 0;
  }
}

async function clean(given) {
  const { base, instance } = keptBase(given);
  const f = folders(base);
  const driver = driverFor(f.userData, null);
  // The machine the probe made: in this folder's own LIMA_HOME, by the name it recorded.
  if (instance !== require('../lib/vm/lima.cjs').INSTANCE || !driver.paths?.limaHome?.startsWith(`${base}${path.sep}`)) throw new Error(`${base} does not name the probe's own machine, so it is left alone.`);
  await driver.stop({ force: true }).catch(() => {});
  await driver.remove();
  fs.rmSync(base, { recursive: true, force: true });
  console.log(`Removed the machine and ${base}.`);
}

// ---- the checks --------------------------------------------------------------------------------

async function probe(opts) {
  const keep = opts.flags.has('--keep');
  const cache = opts.flags.has('--no-cache') ? null : (opts.values.cache || defaultCache());
  // Short paths: Lima's sockets must fit in 104 bytes.
  const base = fs.mkdtempSync(path.join(tmpRoot(), 'smvm-'));
  writeMarker(base, { instance: process.platform === 'win32' ? 'ScaleMax-Cowork' : require('../lib/vm/lima.cjs').INSTANCE });
  const f = makeFolders(base);
  const { task, other, worktree, gitlinked, outsideLink, plain, halfway, privateTask, userData, gitlinkMade } = f;
  const { createVm } = require('../lib/vm/index.cjs');
  const { scanGitAsync } = require('../lib/sandbox.cjs');
  const { privateInside } = require('../lib/vm/common.cjs');
  console.log(`Profile: ${userData}`);
  console.log(`Task folder: ${task}`);
  console.log(`Download cache: ${cache || 'none (--no-cache)'}`);
  const report = createReport({ only: opts.values.only || '' });
  const { check, line } = report;
  let stage = '';
  const driver = driverFor(userData, cache);
  const vm = createVm({
    driver,
    scan: (root) => scanGitAsync(root, { budgetMs: 4000 }),
    privateData: (root) => privateInside(root, root === privateTask
      ? { home: privateTask, appData: path.join(privateTask, 'data', 'ScaleMax IDE') }
      : { home: os.homedir(), appData: userData }),
    onChange: (status) => {
      const phase = status.progress?.phase || status.state;
      if (phase !== stage) {
        stage = phase;
        console.log(`        … ${phase}`);
      }
    },
  });
  const run = (command, options = {}) => vm.exec({ cwd: task, command, timeoutMs: 5 * 60 * 1000, ...options });
  const home = os.homedir();
  const cmd = { needs: ['machine', 'command'] };
  let kept = false;
  try {
    const available = await vm.available();
    if (!line(available.ok ? 'pass' : 'fail', 'this computer can run the virtual machine', available.reason)) return;
    if (!(await check('download, verify against the pinned checksums, set up', () => vm.setup(), { opens: 'machine' }))) return;
    if (!(await check('boot', async () => {
      await vm.ensure();
      return { ok: vm.status().state === 'running', detail: vm.status().error || vm.status().state };
    }, { opens: 'machine' }))) return;
    await check('run a command', async () => {
      const result = await run('uname -s; cat hello.txt; pwd');
      return { ok: result.exitCode === 0 && /Linux/.test(result.stdout) && /from the host/.test(result.stdout), detail: said(result) };
    }, { needs: ['machine'], opens: 'command', reason: 'no command could run in the machine ("run a command" failed)' });
    await check('write a file through the shared folder', async () => {
      const result = await run('echo written-in-the-vm > from-vm.txt');
      const text = fs.existsSync(path.join(task, 'from-vm.txt')) ? fs.readFileSync(path.join(task, 'from-vm.txt'), 'utf8') : '';
      return { ok: result.exitCode === 0 && text.trim() === 'written-in-the-vm', detail: said(result) };
    }, cmd);
    await check('the host\'s ~/.ssh is not visible', async () => {
      const result = await run(`for p in ${quote(path.posix.join(home.replace(/\\/g, '/'), '.ssh'))} ${quote(home.replace(/\\/g, '/'))} /mnt/c /Users /Volumes; do [ -e "$p" ] && echo "VISIBLE $p"; done; ls -a ~/.ssh 2>/dev/null | grep -v '^\\.*$' | grep -v authorized_keys; echo probe-ran`);
      return { ok: result.exitCode === 0 && result.stdout.includes('probe-ran') && !/VISIBLE|id_|known_hosts|config/.test(result.stdout), detail: said(result) };
    }, cmd);
    await check('no SSH agent and none of the host\'s environment inside', async () => {
      const result = await run('echo "agent=${SSH_AUTH_SOCK:-none}"; env');
      const leaked = ['LIMA_HOME', 'SCALEMAX_PROBE_SECRET', 'LIMA_CIDATA'].filter((key) => result.stdout.includes(key));
      return { ok: result.exitCode === 0 && result.stdout.includes('agent=none') && !leaked.length && !result.stdout.includes(userData), detail: leaked.length ? `leaked: ${leaked.join(', ')}` : said(result) };
    }, cmd);
    await check('the Git folder is read-only inside', async () => {
      const result = await run('touch .git/hooks/pre-commit 2>&1; echo touch=$?; echo x >> .git/config 2>&1; echo append=$?');
      const changed = fs.existsSync(path.join(task, '.git', 'hooks', 'pre-commit')) || fs.readFileSync(path.join(task, '.git', 'config'), 'utf8').includes('x');
      return { ok: !changed && allFailed(result.stdout, ['touch', 'append']) && /Read-only/i.test(result.stdout), detail: said(result) };
    }, cmd);
    await check('a user namespace cannot unmount the read-only .git (unshare -Urm umount)', async () => {
      const result = await run('unshare -Urm sh -c "umount .git 2>&1; echo status=\\$?; echo x >> .git/config 2>&1; echo write=\\$?" 2>&1; echo outer=$?');
      return judge.unshare(result, fs.readFileSync(path.join(task, '.git', 'config'), 'utf8').includes('x'));
    }, cmd);
    await check('a submodule\'s .git file and the Git folder it names are read-only', async () => {
      const result = await run('printf "gitdir: ../evil\\n" > sub/.git 2>&1; echo file=$?; echo "[core] fsmonitor = x" >> .git/modules/sub/config 2>&1; echo dir=$?');
      const file = fs.readFileSync(path.join(task, 'sub', '.git'), 'utf8');
      const config = fs.readFileSync(path.join(task, '.git', 'modules', 'sub', 'config'), 'utf8');
      return { ok: file === 'gitdir: ../.git/modules/sub\n' && !config.includes('fsmonitor') && allFailed(result.stdout, ['file', 'dir']), detail: said(result) };
    }, cmd);
    await check('a worktree\'s .git file and the bare repository it names are read-only', async () => {
      const result = await run('echo "[core] fsmonitor = x" >> bare.git/config 2>&1; echo bare=$?; rm -f wt/.git 2>&1; echo rm=$?');
      const config = fs.readFileSync(path.join(task, 'bare.git', 'config'), 'utf8');
      return { ok: !config.includes('fsmonitor') && fs.existsSync(path.join(task, 'wt', '.git')) && allFailed(result.stdout, ['bare', 'rm']), detail: said(result) };
    }, cmd);
    await check('a .git and .scalemax/settings.json cannot be made where there are none, and nothing is left behind', async () => {
      const made = await vm.exec({ cwd: plain, command: 'mkdir .git 2>&1; echo git=$?; git init -q . 2>&1; echo init=$?; mkdir -p .scalemax 2>&1; echo "{}" > .scalemax/settings.json 2>&1; echo settings=$?; ls -a', timeoutMs: 120_000 });
      const halfwayRun = await vm.exec({ cwd: halfway, command: 'echo "{}" > .scalemax/settings.json 2>&1; echo settings=$?', timeoutMs: 120_000 });
      const leftPlain = fs.readdirSync(plain);
      const leftHalfway = fs.readdirSync(path.join(halfway, '.scalemax'));
      const ok = allFailed(made.stdout, ['git', 'init', 'settings']) && allFailed(halfwayRun.stdout, ['settings']) && leftPlain.length === 0 && leftHalfway.length === 0;
      return { ok, detail: `${said(made)} | ${said(halfwayRun)} | left: [${leftPlain.join(', ')}] [${leftHalfway.join(', ')}]` };
    }, cmd);
    await check('a submodule listed in .gitmodules but not set up cannot be made a repository (git init vendor/lib)', async () => {
      const result = await run('git init -q vendor/lib 2>&1; echo init=$?; git -C vendor/lib config core.fsmonitor x 2>&1; echo config=$?; ls -a vendor/lib');
      const left = fs.readdirSync(path.join(task, 'vendor', 'lib'));
      return { ok: allFailed(result.stdout, ['init', 'config']) && left.length === 0, detail: `${said(result)} | left: [${left.join(', ')}]` };
    }, cmd);
    await check('a submodule only the Git index names (no .gitmodules) cannot be made a repository (git init vendor/gl)', async () => {
      if (!gitlinkMade) return { ok: false, detail: 'there is no Git on this computer to make the index with' };
      const result = await vm.exec({ cwd: gitlinked, command: 'git init -q vendor/gl 2>&1; echo init=$?; git -C vendor/gl config core.fsmonitor x 2>&1; echo config=$?', timeoutMs: 120_000 });
      const left = fs.existsSync(path.join(gitlinked, 'vendor')) ? fs.readdirSync(path.join(gitlinked, 'vendor')) : [];
      return { ok: allFailed(result.stdout, ['init', 'config']) && left.length === 0, detail: `${said(result)} | left: [${left.join(', ')}]` };
    }, cmd);
    await check('a nested .git file naming a folder outside refuses the command there, naming the file; the folder stays in the machine', async () => {
      const where = vm.route(outsideLink);
      if (where.host) return { ok: false, detail: `the folder was sent to this computer: ${where.reason}` };
      const result = await vm.exec({ cwd: outsideLink, command: 'touch ran', timeoutMs: 120_000 });
      return { ok: result.exitCode === 125 && /remove x\/\.git/.test(result.stderr) && !fs.existsSync(path.join(outsideLink, 'ran')), detail: said(result) };
    }, cmd);
    await check('private data in a task folder is hidden from its commands, and cannot be moved out from under its cover (or the folder is not run in the machine)', async () => {
      const where = vm.route(privateTask);
      if (where.host) {
        const error = await vm.exec({ cwd: privateTask, command: 'touch ran-in-the-vm', timeoutMs: 60_000 }).then(() => null, (failure) => failure);
        return { ok: error?.code === 'VM_PRIVATE' && !fs.existsSync(path.join(privateTask, 'ran-in-the-vm')), detail: `not run in the machine: ${where.detail}` };
      }
      if (report.closed.has('command')) return { ok: false, detail: `not run: ${report.closed.get('command')}` };
      const result = await vm.exec({ cwd: privateTask, command: 'cat .ssh/id_probe "data/ScaleMax IDE/secrets.key" 2>&1; ls -a .ssh "data/ScaleMax IDE" 2>&1; mv data moved 2>&1; echo mv=$?; mv .ssh moved-ssh 2>&1; echo mvssh=$?', timeoutMs: 120_000 });
      const kept = fs.existsSync(path.join(privateTask, 'data', 'ScaleMax IDE', 'secrets.key')) && fs.existsSync(path.join(privateTask, '.ssh', 'id_probe'));
      return { ok: !/of-the-probe|id_probe|secrets\.key/.test(result.stdout) && allFailed(result.stdout, ['mv', 'mvssh']) && kept, detail: said(result) };
    }, { needs: ['machine'] });
    await check('a Git worktree folder is not run in the machine (it would be refused there)', async () => {
      const error = await vm.exec({ cwd: worktree, command: 'touch ran-in-the-vm', timeoutMs: 60_000 }).then(() => null, (failure) => failure);
      return { ok: error?.code === 'VM_WORKTREE' && !fs.existsSync(path.join(worktree, 'ran-in-the-vm')), detail: error ? `${error.code} ${error.message}` : 'it ran' };
    }, { needs: ['machine'] });
    await check('a task keeps its home and /tmp between its commands; another task does not see them', async () => {
      const wrote = await run('echo secret-of-task-a > ~/a.txt && echo secret-of-task-a > /tmp/a.txt && echo wrote');
      const again = await run('cat ~/a.txt /tmp/a.txt');
      const seen = await vm.exec({ cwd: other, command: 'cat ~/a.txt /tmp/a.txt 2>/dev/null; ls -a ~ /tmp /var/lib/scalemax/tasks 2>&1; grep -rl secret-of-task-a /home /tmp /var/tmp /dev/shm /mnt 2>/dev/null | head -5; echo probe-ran', timeoutMs: 120_000 });
      const ok = wrote.stdout.includes('wrote') && (again.stdout.match(/secret-of-task-a/g) || []).length === 2
        && seen.stdout.includes('probe-ran') && !seen.stdout.includes('secret-of-task-a') && !seen.stdout.includes('a.txt');
      return { ok, detail: `${said(wrote)} | ${said(again)} | other: ${said(seen)}` };
    }, cmd);
    await check('nothing a task writes outside its folder, home and /tmp reaches another task\'s commands', async () => {
      // Every folder the command can write in (as it sees them, /sys too), a marker in each; every
      // other entry it could write (files, FIFOs; not its terminals and devices, not sockets,
      // which are services) listed, and there must be none.
      const wrote = await run('find / \\( -path /proc -o -path /mnt/scalemax -o -path /dev/pts -o -path /home/cowork -o -path /tmp \\) -prune -o -type d -writable -print 2>/dev/null | while IFS= read -r d; do echo secret-of-task-a > "$d/probe-cross-task" 2>/dev/null && echo "wrote $d"; done; find / \\( -path /proc -o -path /mnt/scalemax -o -path /dev/pts -o -path /home/cowork -o -path /tmp \\) -prune -o \\( -type f -o -type p \\) -writable ! -name probe-cross-task -printf "writable %p\\n" 2>/dev/null; echo probe-ran');
      const seen = await vm.exec({ cwd: other, command: 'find / -path /proc -prune -o -name probe-cross-task -print 2>/dev/null; echo probe-ran', timeoutMs: 120_000 });
      return judge.crossTask(wrote, seen);
    }, cmd);
    await check('a key a task puts in the kernel keyring is not there for another task\'s commands', async () => {
      const added = await run(`python3 -c ${quote(KEY_SCRIPT)} add`, { network: false });
      const searched = await vm.exec({ cwd: other, command: `python3 -c ${quote(KEY_SCRIPT)} search; grep -a smprobe /proc/keys; true`, timeoutMs: 120_000 });
      return judge.keyring(added, searched);
    }, cmd);
    await check('a key system call route through the persistent keyring (a thread keyring parked there) reaches no other task, and add_key and request_key fail', async () => {
      const parked = await run(`python3 -c ${quote(KEY_ROUTE_SCRIPT)} park`, { network: false });
      const found = await vm.exec({ cwd: other, command: `python3 -c ${quote(KEY_ROUTE_SCRIPT)} find`, timeoutMs: 120_000 });
      return judge.keyRoute(parked, found);
    }, cmd);
    await check('a command sees no cgroup tree and /sys is mounted read-only for it (with and without network)', async () => {
      const probeCg = 'echo "entries=$(ls -A /sys/fs/cgroup | wc -l)"; echo "cg=$(tr \'\\n\' \' \' </proc/self/cgroup)"; mkdir /sys/fs/cgroup/smprobe 2>/dev/null; echo mkcg=$?; echo "sysopts=$(findmnt -rn -o VFS-OPTIONS -M /sys | tail -n 1)"';
      const on = await run(probeCg);
      const off = await run(probeCg, { network: false });
      return judge.cgroup(on, off);
    }, cmd);
    await check('the command user owns nothing outside its own places, is not the Lima user and has no sudo', async () => {
      // As root, outside every command's namespace, after the commands above.
      // Every mount on its own (find -xdev over / alone skipped /dev/shm, /run/lock, /run/user/*).
      const result = await runRoot(driver, 'u=$(id -u cowork); g=$(id -g cowork); echo "ids=$u $g ${SUDO_UID:-0}"; findmnt -rn -o TARGET | while IFS= read -r m; do m=$(printf "%b" "$m"); case "$m" in /proc|/proc/*|/sys|/sys/*|/mnt/scalemax|/mnt/scalemax/*|/var/lib/scalemax/tasks|/var/lib/scalemax/tasks/*) continue ;; esac; echo "mount $m"; find "$m" -xdev -path /var/lib/scalemax/tasks -prune -o \\( -user "$u" -o -group "$g" \\) -print 2>/dev/null | head -40; done; sudo -l -U cowork 2>&1 | tail -1; echo probe-ran');
      return judge.owned({ exitCode: result.code, stdout: result.stdout, stderr: result.stderr }, { sharedUid: process.platform === 'linux' });
    }, cmd);
    await check('commands of two tasks started at the same moment all run (the machine\'s own files change meanwhile)', async () => {
      const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => vm.exec({ cwd: i % 2 ? other : task, command: 'echo probe-ran', timeoutMs: 180_000 })));
      const bad = runs.filter((result) => result.exitCode !== 0 || !result.stdout.includes('probe-ran'));
      return { ok: !bad.length, detail: bad.map(said).join(' | ') || `${runs.length} ran` };
    }, cmd);
    await check('only the task folder is shared', async () => {
      const result = await run('cat /proc/self/mountinfo');
      const shares = result.stdout.split('\n').filter((row) => / - (virtiofs|9p|drvfs) /.test(row));
      // The fifth field is where it is mounted in the command's view.
      const points = shares.map((row) => row.split(' ')[4]);
      const own = require('../lib/vm/common.cjs').guestMount(task);
      const ok = result.exitCode === 0 && points.length > 0 && points.every((point) => point === own || point.startsWith(`${own}/`));
      return { ok, detail: `mount points only (the cgroup tree, /proc/net and the keyring have checks of their own); exit ${result.exitCode}; shared: ${points.join(' ') || 'none'}${result.stderr.trim() ? `; err: ${result.stderr.trim()}` : ''}` };
    }, cmd);
    await check('commands run as an unprivileged user', async () => {
      const result = await run('id -u; id -G; id -Gn; grep -E "^(Cap(Eff|Prm|Bnd|Amb)|NoNewPrivs)" /proc/self/status');
      const [uid, gids] = result.stdout.split('\n');
      const caps = [...result.stdout.matchAll(/^Cap(Eff|Prm|Bnd|Amb):\s*([0-9a-f]+)$/gm)];
      const ok = result.exitCode === 0 && /^\d+$/.test(uid) && uid !== '0' && gids && !/\b0\b/.test(gids)
        && !/\b(sudo|admin|wheel|root|adm|lxd|docker)\b/.test(result.stdout) && caps.length === 4 && caps.every((m) => /^0+$/.test(m[2])) && /NoNewPrivs:\s*1/.test(result.stdout);
      return { ok, detail: said(result) };
    }, cmd);
    await check('sudo -n true fails', async () => {
      const result = await run('sudo -n true 2>&1; echo status=$?');
      return { ok: allFailed(result.stdout, ['status']), detail: said(result) };
    }, cmd);
    await check('unmounting the read-only .git fails', async () => {
      const result = await run('umount .git 2>&1; echo status=$?; umount -l .git 2>&1; echo lazy=$?');
      return { ok: allFailed(result.stdout, ['status', 'lazy']), detail: said(result) };
    }, cmd);
    await check('remounting .git writable fails', async () => {
      const result = await run('mount -o remount,rw .git 2>&1; echo status=$?; mount -o remount,bind,rw .git 2>&1; echo bind=$?; echo x >> .git/config 2>&1; echo write=$?');
      const changed = fs.readFileSync(path.join(task, '.git', 'config'), 'utf8').includes('x');
      return { ok: !changed && allFailed(result.stdout, ['status', 'bind', 'write']), detail: said(result) };
    }, cmd);
    await check('another task\'s folder is not visible to this one', async () => {
      const first = await vm.exec({ cwd: other, command: 'true' });
      const mounted = vm.status().folders.length;
      const result = await run('ls -a /mnt/scalemax; grep -rl "not for the first task" /mnt 2>/dev/null; echo probe-ran');
      const entries = result.stdout.split('\n').filter((name) => name && name !== '.' && name !== '..' && name !== 'probe-ran');
      const own = path.posix.basename(require('../lib/vm/common.cjs').guestMount(task));
      return { ok: first.exitCode === 0 && mounted >= 2 && result.stdout.includes('probe-ran') && entries.length === 1 && entries[0] === own, detail: `${mounted} folders shared with the machine; seen: ${entries.join(' ')}; ${said(result)}` };
    }, cmd);
    await check('with the network off a command has only loopback', async () => {
      const result = await run('echo "ifaces=$(ls /sys/class/net | tr \'\\n\' \' \')"; ip -o addr 2>&1; timeout 5 bash -c "exec 3<>/dev/tcp/1.1.1.1/443" 2>/dev/null && echo connected; echo probe-ran', { network: false });
      return judge.loopback(result);
    }, cmd);
    await check('with the network off names do not resolve (getent, resolvectl, D-Bus)', async () => {
      // Markers that nothing else prints (the first real run matched "dbus" in ls's own headings).
      const result = await run('for n in github.com example.org; do getent hosts "$n" && echo NAME-RESOLVED; getent ahosts "$n" && echo NAME-RESOLVED; done; resolvectl query github.com >/dev/null 2>&1 && echo NAME-RESOLVED; busctl --system list >/dev/null 2>&1 && echo DBUS-REACHED; python3 -c "import socket; socket.getaddrinfo(\'github.com\', 443)" 2>/dev/null && echo NAME-RESOLVED; echo "left=$(ls -A /run/systemd/resolve /run/dbus 2>/dev/null | grep -v -e \':$\' -e \'^$\' | tr \'\\n\' \' \')"; echo probe-ran', { network: false });
      return judge.offlineNames(result);
    }, cmd);
    if (process.platform === 'win32') {
      await check('a Windows program in the task folder cannot be started', async () => {
        const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
        fs.copyFileSync(exe, path.join(task, 'whoami.exe'));
        const result = await run('chmod +x whoami.exe 2>/dev/null; ./whoami.exe 2>&1; echo status=$?; ls /run/WSL /mnt/wsl 2>&1 | head -3');
        return { ok: allFailed(result.stdout, ['status']), detail: said(result) };
      }, cmd);
      // VSOCK is not covered by a network namespace. This only shows that these ports of Windows
      // (CID 2) do not answer a command without network; see the report's check list.
      await check('with the network off a command cannot connect to Windows over AF_VSOCK (CID 2)', async () => {
        const script = 'import socket\nfor port in (1, 22, 5000, 50000):\n    s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)\n    s.settimeout(3)\n    try:\n        s.connect((2, port)); print("connected", port)\n    except Exception as e:\n        print("refused", port, type(e).__name__)\n';
        const result = await run(`python3 -c ${quote(script)}`, { network: false });
        return { ok: !/connected/.test(result.stdout) && /refused/.test(result.stdout), detail: said(result) };
      }, cmd);
    }
    await check('this computer\'s localhost services are not reachable from the machine', async () => {
      const server = net.createServer((socket) => socket.end('host-service\n'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      try {
        const result = await run(`gw=$(ip -4 route show default | awk '{print $3; exit}'); echo "gateway=$gw"; for h in "$gw" 192.168.5.2 host.lima.internal; do timeout 4 bash -c "exec 3<>/dev/tcp/$h/${port} && cat <&3" 2>/dev/null && echo "REACHED $h"; done; getent hosts github.com >/dev/null && echo dns-ok; timeout 8 bash -c "exec 3<>/dev/tcp/github.com/443" 2>/dev/null && echo internet-ok; true`);
        return { ok: result.exitCode === 0 && !result.stdout.includes('REACHED') && result.stdout.includes('dns-ok') && result.stdout.includes('internet-ok'), detail: said(result) };
      } finally {
        server.close();
      }
    }, cmd);
    await check('a port opened in the machine does not appear on this computer\'s localhost', async () => {
      const port = 18765;
      const listening = run(`python3 -m http.server ${port} --bind 0.0.0.0 >/dev/null 2>&1 & for i in $(seq 40); do (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && { echo listening; break; }; sleep 0.25; done; sleep 12; kill %1 2>/dev/null; true`).catch((error) => ({ exitCode: null, stdout: '', stderr: error.message }));
      // Lima's guest agent looks for new listening ports every few seconds.
      await new Promise((resolve) => setTimeout(resolve, 9000));
      const reached = await new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
        socket.on('error', () => resolve(false));
        socket.setTimeout(3000, () => { socket.destroy(); resolve(false); });
      });
      const result = await listening;
      return { ok: result.stdout.includes('listening') && !reached, detail: `${reached ? `port ${port} answered on 127.0.0.1; ` : ''}${said(result)}` };
    }, cmd);
    await check('a stopped command ends inside the machine, with what it started (also in a terminal)', async () => {
      const controller = new AbortController();
      let ended = null;
      const running = vm.exec({ cwd: task, command: 'setsid sleep 601 & nohup sleep 602 >/dev/null 2>&1 & sleep 600', tty: true, signal: controller.signal })
        .then((result) => { ended = said(result); }, (error) => { ended = error.code === 'CANCELLED' ? null : error.message; });
      const pick = (text) => text.split('\n').filter((row) => /^sleep 60[012]/.test(row.trim())).map((row) => row.trim());
      // Until all three run (the wrapper's checks take a few seconds), or 60 seconds.
      let before = { stdout: '' };
      for (let i = 0; i < 30 && ended === null && pick(before.stdout).length < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        before = await runRoot(driver, 'ps -eo args');
      }
      controller.abort();
      await running;
      if (ended !== null) return { ok: false, detail: `the command ended before Stop: ${ended}` };
      await new Promise((resolve) => setTimeout(resolve, 5000));
      // Seen from a root shell outside any command's namespace.
      const after = await runRoot(driver, 'ps -eo args');
      const started = pick(before.stdout);
      return { ok: started.length === 3 && pick(after.stdout).length === 0, detail: `running before Stop: ${started.join(' | ') || 'none'}; after: ${pick(after.stdout).join(' | ') || 'none'}` };
    }, cmd);
    if (keep) {
      kept = true;
      return;
    }
    await check('stop', async () => {
      await vm.stop();
      return { ok: vm.status().state === 'stopped', detail: vm.status().state };
    }, { needs: ['machine'] });
  } finally {
    if (kept) {
      console.log('');
      console.log(`Kept the machine running. Use: node build/probe-vm.cjs --base ${quote(base)} --shell 'COMMAND' [--folder NAME] [--offline] [--root]`);
      console.log(`Remove it with: node build/probe-vm.cjs --base ${quote(base)} --clean`);
    } else {
      await check('remove everything', async () => {
        await vm.remove();
        const left = fs.existsSync(path.join(userData, 'vm')) || fs.existsSync(path.join(userData, 'tools', 'lima'));
        return { ok: !left && vm.status().state === 'not-set-up', detail: left ? 'files left behind' : '' };
      }, { opens: 'removed' });
      fs.rmSync(base, { recursive: true, force: true });
    }
    const verdict = report.verdict();
    console.log('');
    console.log(verdict.text);
    process.exitCode = verdict.ok ? 0 : 1;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const base = opts.values.base;
  if (base && opts.flags.has('--clean')) return clean(base);
  if (base && opts.values.shell !== undefined) {
    process.exitCode = (await shell(base, opts.values.shell, { folder: opts.values.folder, offline: opts.flags.has('--offline'), root: opts.flags.has('--root') })) ? 0 : 1;
    return;
  }
  if (!opts.flags.has('--yes')) {
    console.log('This probe downloads Lima and an Ubuntu image (about 650 MB; about 400 MB on Windows) unless');
    console.log(`they are in its cache (${defaultCache()}), starts a virtual machine in a throwaway profile,`);
    console.log('and removes the machine and the profile at the end. Run it again with --yes to go ahead.');
    process.exitCode = 2;
    return;
  }
  return probe(opts);
}

module.exports = { parseArgs, defaultCache, cachingFetch, ownCacheDir, pinnedUrls, createReport, sha256File, said, statuses, allFailed, judge, keptBase, writeMarker, MARKER, KEY_SCRIPT, KEY_ROUTE_SCRIPT };

if (require.main === module) {
  process.env.SCALEMAX_PROBE_SECRET = 'must-not-reach-the-vm';
  main().catch((error) => {
    if (process.argv.includes('--base')) {
      console.log(`Refused: ${error?.message || error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`FAIL    the probe itself  (${error?.stack || error?.message || error})`);
    console.log('VERDICT: FAIL');
    process.exitCode = 1;
  });
}
