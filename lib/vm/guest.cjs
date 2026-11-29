'use strict';
// What runs inside the Cowork virtual machine, as generated text (both drivers use it):
//
//   PROVISION (root, at every boot of the machine): makes the command user "cowork" (no sudo, in
//     no admin group), the per-command wrapper RUNNER at RUN_PATH and, on Lima only, the firewall
//     that keeps commands away from this computer's own services (the host gateway; DNS stays).
//     WSL gets no firewall: every WSL distribution shares one network, so a rule there would
//     reach the user's own distributions too (round 1 installed one; PROVISION removes it).
//   RUNNER (started as root for every command: sudo -n from Lima's user, wsl.exe -u root): puts
//     the command in mount, PID and IPC namespaces of its own (and a network namespace with only
//     loopback when the network is off, where the sockets of the machine's own services are
//     hidden too), where only that task's folder is visible under the mount root, the task has a
//     home folder and /tmp of its own, every .git entry in the folder and .scalemax/settings.json
//     are read-only (or empty read-only placeholders where they do not exist yet), the host's
//     private data that lies inside the task folder (its keys, sign-ins, browser profiles, shell
//     histories and ScaleMax's own data: PRIVATE_GUARD) is masked by empty read-only mounts, other users'
//     homes and session buses are hidden, and then drops to the command user's uid with no
//     groups, no_new_privs and no capabilities, so sudo, su, pkexec and mount cannot give it root,
//     and with the kernel's key system calls refused (a seccomp filter, KEY_FILTER).
//     The command is PID 1's child: when it ends, or the host side goes (Stop, a time limit,
//     quit), everything it started in the namespace ends too (a terminal's session included).
//
// The command itself only ever travels as one argument; nothing here pastes it into a script.
const { VmError, MAX_SUBMODULES, MAX_PRIVATE, privatePath } = require('./common.cjs');

const RUN_PATH = '/usr/local/libexec/scalemax-run';
const STATE_DIR = '/run/scalemax';
// Per task (per task folder): its own home and /tmp, kept between that task's commands. Root
// only (0700), so a command reaches its own through the bind mounts and never another task's.
const TASKS_DIR = '/var/lib/scalemax/tasks';
// At every boot: a task's folders unused for this many days go, then the oldest until all fit.
const TASK_DAYS = 14;
const TASKS_CAP_KB = 4 * 1024 * 1024;
// Round 1's home, shared by every task: removed at boot.
const OLD_HOME = '/var/lib/scalemax/home';
// Directories hidden in every command's namespace (empty file systems over them).
const HIDDEN = Object.freeze(['/home', '/root', '/run/user', '/run/dbus']);
// WSL also: its interop sockets (the way to start Windows programs), the folder every WSL
// distribution shares, and WSLg's display and sound sockets (the Windows desktop).
const WSL_HIDDEN = Object.freeze(['/run/WSL', '/mnt/wsl', '/mnt/wslg']);
// Fresh and empty for every command: shared memory and the other places every user may write.
const FRESH = Object.freeze(['/dev/shm', '/var/tmp', '/run/lock', '/var/crash']);
// After those (SWEEP): every folder under these that the command user could still write in gets
// a fresh one too, and every such file or FIFO an empty read-only one over it, except where the
// command's own places are, the shares, what the kernel provides and the places already made
// fresh or hidden above (a mount point is still listed by find -xdev: they were counted twice).
// At most SWEEP_LIMIT, or it is refused. /usr (but /usr/local), /boot and /snap hold only what
// packages put there, root's alone: left out, the search takes a fraction of a second even right
// after a boot (the whole disk took more than 10 seconds there on the real Mac, which refused
// the command).
const SWEEP_ROOTS = Object.freeze(['/', '/run', '/dev', '/usr/local']);
const SWEEP_SKIP = Object.freeze(['/proc', '/sys', '/mnt/scalemax', '/tmp', '/home', '/root', '/var/lib/scalemax', STATE_DIR, '/dev/pts', '/usr', '/boot', '/snap',
  ...FRESH, '/dev/mqueue', ...HIDDEN]);
const SWEEP_SECONDS = 20;
const SWEEP_LIMIT = 64;
// Network off: the services of the machine that could reach the network for the command, by
// their Unix sockets (a network namespace does not cover those). Folders become empty ones,
// sockets get an empty file over them, and then every other socket under /run is covered too.
const OFFLINE_DIRS = Object.freeze(['/run/systemd/resolve', '/run/dbus', '/run/user', '/run/snapd', '/run/nscd', '/run/avahi-daemon']);
const OFFLINE_SOCKETS = Object.freeze(['/run/systemd/private', '/run/snapd.socket', '/run/snapd-snap.socket', '/run/systemd/io.systemd.Resolve']);
// /var/run is a link to /run on Ubuntu; both are searched, so an alias is covered either way.
const RUN_DIRS = Object.freeze(['/run', '/var/run']);
const SOCKET_LIMIT = 512;
// The search for .git entries, in the guest, before every command.
const GIT_SECONDS = 20;
const GIT_LIMIT = 64;
const MODES = Object.freeze(['pipe', 'closed', 'tty']);
const DRIVERS = Object.freeze(['lima', 'wsl']);

const TAG = /^(?:[0-9a-f]{12}|none)$/;
// What the host may send a command with input (pipe, tty) is kept in the machine's memory (/run)
// until the command ends: at most this much, or the command is stopped (fix round 2, N2).
const INPUT_LIMIT = 8 * 1024 * 1024;

// ---- the kernel's key system calls: refused to commands (fix round 2, I7) ------------------------
//
// A seccomp filter (classic BPF, struct sock_filter), installed by the wrapper as root after its
// own key work (the empty session keyring) and before the drop, and inherited by everything the
// command starts. add_key, request_key and keyctl answer ENOSYS ("Function not implemented"), as on
// a kernel without keys, for every system call table a process of these processors can use:
// x86_64 (and its x32 numbers), i386, arm64 and 32-bit ARM. A process of any other architecture is
// killed. Without it a command could reach the persistent keyring of its uid (one for every task),
// park thread keyrings there for days, and so pass data to another task's later commands (and
// fill kernel memory nothing charges for); on WSL the keyrings of the user's own distributions'
// uid were reachable too.
const AUDIT_ARCH = Object.freeze({ x86_64: 0xC000003E, i386: 0x40000003, aarch64: 0xC00000B7, arm: 0x40000028 });
// add_key, request_key, keyctl in each table.
const KEY_SYSCALLS = Object.freeze({ x86_64: [248, 249, 250], i386: [286, 287, 288], aarch64: [217, 218, 219], arm: [309, 310, 311] });
const X32_BIT = 0x40000000;
const ENOSYS = 38;
const SECCOMP_RET = Object.freeze({ KILL_PROCESS: 0x80000000, ERRNO: 0x00050000, ALLOW: 0x7FFF0000 });
const BPF = Object.freeze({ LD_W_ABS: 0x20, JEQ_K: 0x15, JGE_K: 0x35, RET_K: 0x06 });

/** The filter as [code, jt, jf, k] rows (seccomp_data: nr at offset 0, arch at 4). */
function keyFilterProgram() {
  const rows = [];
  const fix = []; // [row, field, label]
  const at = {};
  const op = (code, k, jt = null, jf = null) => {
    rows.push([code, 0, 0, k >>> 0]);
    if (jt) fix.push([rows.length - 1, 1, jt]);
    if (jf) fix.push([rows.length - 1, 2, jf]);
  };
  op(BPF.LD_W_ABS, 4);
  for (const arch of Object.keys(AUDIT_ARCH)) op(BPF.JEQ_K, AUDIT_ARCH[arch], arch);
  op(BPF.RET_K, SECCOMP_RET.KILL_PROCESS);
  for (const arch of Object.keys(AUDIT_ARCH)) {
    at[arch] = rows.length;
    op(BPF.LD_W_ABS, 0);
    if (arch === 'x86_64') op(BPF.JGE_K, X32_BIT, 'deny');
    for (const nr of KEY_SYSCALLS[arch]) op(BPF.JEQ_K, nr, 'deny');
    op(BPF.RET_K, SECCOMP_RET.ALLOW);
  }
  at.deny = rows.length;
  op(BPF.RET_K, SECCOMP_RET.ERRNO | ENOSYS);
  for (const [row, field, label] of fix) {
    const jump = at[label] - row - 1;
    if (!(jump >= 0 && jump <= 255)) throw new Error('The key filter does not fit.');
    rows[row][field] = jump;
  }
  return rows;
}

/** The filter as the bytes the kernel takes (little-endian: both processors are), in hex. */
function keyFilterHex() {
  return keyFilterProgram().map(([code, jt, jf, k]) => {
    const row = Buffer.alloc(8);
    row.writeUInt16LE(code, 0);
    row.writeUInt8(jt, 2);
    row.writeUInt8(jf, 3);
    row.writeUInt32LE(k, 4);
    return row.toString('hex');
  }).join('');
}
const KEY_FILTER = keyFilterHex();

/**
 * The task's own folders in the guest, from its share (/mnt/scalemax/<name>-<hash>, host-made)
 * and its task tag (common.cjs taskTag: a hash of the task's id, 'none' without one), so two
 * tasks on one folder have their own too. `key` (the folder's) names its placeholders' lock.
 */
function taskDirs(share, tag = 'none') {
  if (typeof share !== 'string' || !/^\/mnt\/scalemax\/[a-z0-9._-]+$/.test(share) || share.includes('..')) throw new VmError('The command has no shared folder.', 'VM_BAD_FOLDER');
  const key = share.slice('/mnt/scalemax/'.length);
  if (key.startsWith('.')) throw new VmError('The command has no shared folder.', 'VM_BAD_FOLDER');
  if (typeof tag !== 'string' || !TAG.test(tag)) throw new VmError('The command has no task.', 'VM_BAD_FOLDER');
  const own = `${key}.${tag}`;
  return { key, own, home: `${TASKS_DIR}/${own}/home`, tmp: `${TASKS_DIR}/${own}/tmp` };
}

/** A submodule path to hand to the guest ('vendor/lib'), or null when it is not one. */
function submodulePath(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 512 || /[\x00-\x1f\x7f\\]/.test(relative)) return null;
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part === '.git')) return null;
  return relative;
}

// ---- the .git and settings guard ---------------------------------------------------------------
//
// Bash functions the RUNNER runs as root in the command's namespace, after the task folder is in
// place and before privileges are dropped. They use $share and $work, and ro_onto, ro_mounted and
// refuse from the RUNNER (tests give stand-ins for those three and run these on a real folder).
//
//   git_guard: every entry named .git under the task folder, at any depth (folders, files and
//     links; at most GIT_LIMIT, within GIT_SECONDS, or the command is refused), becomes
//     read-only: a folder by a read-only bind over itself, a .git file the same way and then the
//     folder its "gitdir:" line names (and that folder's commondir), which must be inside the
//     task folder, reached without links. A .git that is a link, or that names a folder outside
//     the task folder, is refused. A .git at the folder's top that does not exist yet gets a
//     placeholder.
//   submodules: each submodule path the host read (the gitlinks of the repository's Git index,
//     which a command cannot change, and .gitmodules, nested ones too, and every path seen before
//     in the session; lib/gitlinks.cjs, never from the model) gets a placeholder .git when its folder has
//     none, or, when the folder is missing, a placeholder at its highest missing folder, so
//     `git init <path>` cannot make a repository there that the user's own `git status` in the
//     main repository would then run (core.fsmonitor and the like). The residual limit, as in
//     the Linux sandbox: renaming a parent folder of a submodule that is set up is not blocked
//     (the folder and its read-only .git move along, and a new .git can then be made at the old
//     path); lib/sandbox-guard.cjs catches new entries for ScaleMax's own Git calls and hooks
//     only, not for the user's own Git outside ScaleMax.
//   settings_guard: .scalemax/settings.json read-only, or a placeholder (for it, or for .scalemax
//     when that is missing too).
//   placeholders: the path is made (an empty folder or file in the task folder, which the host
//     sees while the command runs) and an empty read-only one from this namespace's memory
//     (tmpfs) goes over it. The task's last command to end removes it if it is still empty, and
//     the host's guard (lib/sandbox-guard.cjs) removes it too, also after a crash.
//   verify_ro: every .git entry and the settings path must then be a read-only mount point as
//     seen from inside the namespace, and each Git folder a .git file names must be on a
//     read-only mount, or the command is refused.
//
// A .git made later in a subfolder by the command itself is not covered here: the host's guard
// (lib/sandbox-guard.cjs) treats VM commands like sandboxed ones and refuses ScaleMax's own Git
// calls and hooks there until the user decides.
const GIT_GUARD = `# ---- .git entries and hook settings: read-only for the command (lib/vm/guest.cjs) ----
# The folder a .git file or a commondir names, as R: inside the task folder, reached without
# links (a link there could be re-pointed by the command later).
# A .git file that names a Git folder outside never moves the folder's commands elsewhere: they
# stay refused, with the path to remove, while it is there.
inside_dir() {
  R=$(realpath -e -- "$1" 2>/dev/null) || refuse "$2 names a Git folder that is not in this task's folder (remove $2 to run commands here)"
  [ "$R" = "$(realpath -m -s -- "$1" 2>/dev/null)" ] || refuse "$2 names its Git folder through a link (remove $2 to run commands here)"
  case "$R" in "$share"/*) ;; *) refuse "$2 names a Git folder outside this task's folder (remove $2 to run commands here)" ;; esac
  [ -d "$R" ] && [ ! -L "$R" ] || refuse "$2 does not name a folder"
}
# What $1 is, from one look at it (lstat): d, f, l, none or o. Tests one after another could each
# see another moment while a command of the same task started together makes the entry (the real
# Mac refused such commands: ".scalemax is neither a folder nor a file").
kind() {
  case "$(stat -c %F -- "$1" 2>/dev/null)" in
    directory) echo d ;;
    'regular file'|'regular empty file') echo f ;;
    'symbolic link') echo l ;;
    '') echo none ;;
    *) echo o ;;
  esac
}
one_line() {
  LINE=
  IFS= read -r LINE <"$1" 2>/dev/null
  LINE=\${LINE%$'\\r'}
}
# A Git folder's commondir (a worktree's main Git folder): read-only too.
git_common() {
  local c
  if [ -L "$1/commondir" ]; then refuse "$2/commondir is a link"; fi
  [ -f "$1/commondir" ] || return 0
  one_line "$1/commondir"
  [ -n "$LINE" ] || refuse "$2/commondir is empty"
  case "$LINE" in /*) c=$LINE ;; *) c=$1/$LINE ;; esac
  inside_dir "$c" "$2/commondir"
  ro_onto self "$R" || refuse "the Git folder \${R#"$share"/} could not be made read-only"
  printf '%s\\0' "$R" >>"$work/inside"
}
git_entry() {
  local g=$1 rel=\${1#"$share"/} t
  [ "$g" = "$share/.git" ] && TOP=1
  case "$(kind "$g")" in
  l)
    refuse "$rel is a link" ;;
  d)
    ro_onto self "$g" || refuse "$rel could not be made read-only"
    printf '%s\\0' "$g" >>"$work/hits"
    git_common "$g" "$rel" ;;
  f)
    ro_onto self "$g" || refuse "$rel could not be made read-only"
    printf '%s\\0' "$g" >>"$work/hits"
    # Read only now that it cannot change. Another name for the same file could still change it.
    [ "$(stat -c %h -- "$g" 2>/dev/null)" = 1 ] || refuse "$rel has other names (hard links)"
    one_line "$g"
    case "$LINE" in 'gitdir: '?*) t=\${LINE#gitdir: } ;; *) refuse "$rel is not a Git link file" ;; esac
    case "$t" in /*) ;; *) t=\${g%/*}/$t ;; esac
    inside_dir "$t" "$rel"
    printf '%s\\0' "$R" >>"$work/targets" ;;
  *)
    refuse "$rel is neither a folder nor a file" ;;
  esac
}
is_hit() {
  local x
  while IFS= read -r -d '' x; do [ "$x" = "$1" ] && return 0; done <"$work/hits"
  return 1
}
# A submodule path from the host (its index and .gitmodules): a placeholder .git where its folder has none, or
# a placeholder at the highest folder on the way that is missing.
submodule_entry() {
  local d="$share/$1" top up
  # Under a placeholder or a read-only .git already (a second submodule in one missing folder).
  up=\${d%/*}
  while [ "$up" != "$share" ]; do
    is_hit "$up" && return 0
    up=\${up%/*}
  done
  [ "$(realpath -m -s -- "$d" 2>/dev/null)" = "$(realpath -m -- "$d" 2>/dev/null)" ] || refuse "the submodule path $1 goes through a link"
  case "$(kind "$d")" in
  l)
    refuse "the submodule folder $1 is a link" ;;
  d)
    if [ "$(kind "$d/.git")" = none ]; then place "$d/.git" d; else is_hit "$d/.git" || git_entry "$d/.git"; fi ;;
  none)
    top=$d
    while [ "\${top%/*}" != "$share" ] && [ ! -e "\${top%/*}" ] && [ ! -L "\${top%/*}" ]; do top=\${top%/*}; done
    [ -d "\${top%/*}" ] && [ ! -L "\${top%/*}" ] || return 0
    is_hit "$top" || place "$top" d ;;
  esac
}
# Makes $1 ($2: d, an empty folder; f, an empty file) from inside its parent folder: the parent is
# entered once (cd -P) and must then be, as the kernel sees it (/bin/pwd -P), the folder its path
# names, so no part of the way is a link. Only the last name is made there, relative to that
# folder, so a parent swapped for a link at that moment (by another command of this task still
# running) cannot send it elsewhere. 0: made; 1: there already; 2: a link on the way.
make_in() {
  ( cd -P -- "\${1%/*}" 2>/dev/null && [ "$(/bin/pwd -P 2>/dev/null)" = "\${1%/*}" ] || exit 2
    n=\${1##*/}
    if [ "$2" = d ]; then mkdir -m 0755 -- "$n" 2>/dev/null || exit 1; else ( set -C; : >"$n" ) 2>/dev/null || exit 1; fi
    exit 0 )
}
# An empty read-only placeholder over a path that did not exist ($2: d or f).
place() {
  local rel=\${1#"$share"/} made= st
  make_in "$1" "$2"
  st=$?
  case $st in
    0) made=1 ;;
    2) refuse "a folder on the way to $rel is a link" ;;
  esac
  [ -n "$made" ] && printf '%s\\0' "$1" >>"$madefile"
  # Made now or a moment ago by another command of this task: an empty one from memory goes over
  # it, whatever is there.
  if [ "$2" = d ]; then
    [ -d "$1" ] && [ ! -L "$1" ] || refuse "$rel changed while it was being protected"
    ro_onto "$work/empty.d" "$1" || refuse "$rel could not be kept from being made"
  else
    [ -f "$1" ] && [ ! -L "$1" ] || refuse "$rel changed while it was being protected"
    ro_onto "$work/empty.f" "$1" || refuse "$rel could not be kept from being made"
  fi
  printf '%s\\0' "$1" >>"$work/hits"
}
git_guard() {
  local n=0 g st rel
  : >"$work/hits"; : >"$work/targets"; : >"$work/inside"
  TOP=
  timeout -s KILL ${GIT_SECONDS} find -P "$share" -ignore_readdir_race -name .git -prune -print0 >"$work/git" 2>/dev/null
  st=$?
  case $st in
    0) ;;
    124|137) refuse "this folder is too large to check for .git entries in time (${GIT_SECONDS} seconds)" ;;
    *) refuse "this folder could not be searched for .git entries" ;;
  esac
  while IFS= read -r -d '' g; do
    n=$((n + 1))
    [ "$n" -le ${GIT_LIMIT} ] || refuse "this folder holds more than ${GIT_LIMIT} .git entries, too many to keep read-only"
    git_entry "$g"
  done <"$work/git"
  if [ -z "$TOP" ]; then
    if [ "$(kind "$share/.git")" = none ]; then place "$share/.git" d; else git_entry "$share/.git"; fi
  fi
  # The submodule paths the host passed (arguments).
  for rel in "$@"; do
    case "$rel" in ''|/*|.|..|./*|../*|*/.|*/..|*/./*|*/../*|*//*|.git|.git/*|*/.git|*/.git/*) refuse "$rel is not a submodule path" ;; esac
    submodule_entry "$rel"
  done
  # The Git folders .git files name, once they cannot change any more.
  while IFS= read -r -d '' g; do
    ro_onto self "$g" || refuse "the Git folder \${g#"$share"/} could not be made read-only"
    printf '%s\\0' "$g" >>"$work/inside"
    git_common "$g" "\${g#"$share"/}"
  done <"$work/targets"
}
settings_guard() {
  local s="$share/.scalemax" f="$share/.scalemax/settings.json" k
  case "$(kind "$s")" in
  l)
    refuse ".scalemax is a link" ;;
  d)
    k=$(kind "$f")
    case "$k" in
    l)
      refuse ".scalemax/settings.json is a link" ;;
    f|d)
      ro_onto self "$f" || refuse ".scalemax/settings.json could not be made read-only"
      [ "$k" = d ] || [ "$(stat -c %h -- "$f" 2>/dev/null)" = 1 ] || refuse ".scalemax/settings.json has other names (hard links)"
      printf '%s\\0' "$f" >>"$work/hits" ;;
    none)
      place "$f" f ;;
    *)
      refuse ".scalemax/settings.json is neither a file nor a folder" ;;
    esac ;;
  f)
    ro_onto self "$s" || refuse ".scalemax could not be made read-only"
    printf '%s\\0' "$s" >>"$work/hits" ;;
  none)
    place "$s" d ;;
  *)
    refuse ".scalemax is neither a folder nor a file" ;;
  esac
}
# Seen from inside the namespace: every .git entry and the settings path a read-only mount point,
# every Git folder a .git file names on a read-only mount. Otherwise the command does not run.
verify_ro() {
  local p
  while IFS= read -r -d '' p; do
    ro_mounted "$p" M || refuse "\${p#"$share"/} is not read-only in the command's view"
  done <"$work/hits"
  while IFS= read -r -d '' p; do
    ro_mounted "$p" T || refuse "the Git folder \${p#"$share"/} is not read-only in the command's view"
  done <"$work/inside"
}
`;

// ---- private data in the task folder ---------------------------------------------------------
//
// Bash functions the RUNNER runs as root in the command's namespace, after the task folder is in
// place and before git_guard (so its search never looks inside them) and before privileges are
// dropped. The host passes, relative to the task folder, every place it found there that the host
// sandbox hides (lib/private-paths.cjs, the same list: credential stores, other tools' sign-ins,
// browser profiles, shell histories, keyrings, and ScaleMax's own data folder; lib/vm/common.cjs
// privateInside), as their real places on disk. A folder for which this cannot be guaranteed
// never reaches the machine (lib/vm/index.cjs route()).
//
//   private_entry: the path must be there, reached without links. Every folder on the way to it
//     becomes a mount point of its own in this namespace (pin_onto), so it cannot be renamed or
//     removed while the command runs: the data cannot be moved from under its cover to a path a
//     later command would see. Then an empty read-only folder (or file) goes over it (ro_onto,
//     as for the .git entries). A file with other names (hard links) is refused.
//   verify_private: each folder on the way is a mount point, and each private path a read-only
//     mount point with nothing in it, as seen from inside the namespace. Otherwise the command
//     does not run.
//
// Not covered: a hard link made earlier, by someone else, to a file inside a private folder,
// under another name in the task folder.
const PRIVATE_GUARD = `# ---- private data in the task folder: masked for the command (lib/vm/guest.cjs) ----
is_pinned() {
  local x
  while IFS= read -r -d '' x; do [ "$x" = "$1" ] && return 0; done <"$work/pins"
  return 1
}
private_entry() {
  local rel=$1 p="$share/$1" rest d part
  case "$rel" in ''|/*|.|..|./*|../*|*/.|*/..|*/./*|*/../*|*//*|*/) refuse "$rel is not a private path" ;; esac
  [ -e "$p" ] || [ -L "$p" ] || refuse "the private data at $rel is not where this computer found it"
  [ ! -L "$p" ] && [ "$(realpath -e -- "$p" 2>/dev/null)" = "$(realpath -m -s -- "$p" 2>/dev/null)" ] || refuse "the private data at $rel is reached through a link"
  # Every folder on the way: held in place (a mount point cannot be renamed or removed).
  rest=$rel d=$share
  while [ "\${rest#*/}" != "$rest" ]; do
    part=\${rest%%/*}
    rest=\${rest#*/}
    d=$d/$part
    is_pinned "$d" && continue
    [ -d "$d" ] && [ ! -L "$d" ] || refuse "the folder \${d#"$share"/} on the way to private data is not a folder"
    pin_onto "$d" || refuse "the folder \${d#"$share"/} could not be held in place"
    printf '%s\\0' "$d" >>"$work/pins"
  done
  if [ -d "$p" ]; then
    ro_onto "$work/empty.d" "$p" || refuse "the private folder $rel could not be hidden"
  elif [ -f "$p" ]; then
    [ "$(stat -c %h -- "$p" 2>/dev/null)" = 1 ] || refuse "the private file $rel has other names (hard links)"
    ro_onto "$work/empty.f" "$p" || refuse "the private file $rel could not be hidden"
  else
    refuse "the private data at $rel is neither a folder nor a file"
  fi
  printf '%s\\0' "$p" >>"$work/private"
}
private_guard() {
  local rel n=0
  : >"$work/pins"; : >"$work/private"
  for rel in "$@"; do
    n=$((n + 1))
    [ "$n" -le ${MAX_PRIVATE} ] || refuse "this folder holds more than ${MAX_PRIVATE} private places to hide"
    private_entry "$rel"
  done
}
# Seen from inside the namespace: each folder on the way a mount point, each private path a
# read-only mount point with nothing in it. Otherwise the command does not run.
verify_private() {
  local p
  while IFS= read -r -d '' p; do
    pinned "$p" || refuse "the folder \${p#"$share"/} is not held in place in the command's view"
  done <"$work/pins"
  while IFS= read -r -d '' p; do
    ro_mounted "$p" M || refuse "the private data at \${p#"$share"/} is not hidden in the command's view"
    if [ -d "$p" ]; then
      [ -z "$(find "$p" -mindepth 1 -maxdepth 1 -print -quit 2>&1)" ] || refuse "the private folder \${p#"$share"/} is not empty in the command's view"
    else
      [ ! -s "$p" ] || refuse "the private file \${p#"$share"/} is not empty in the command's view"
    fi
  done <"$work/private"
}
`;

// The RUNNER's own versions of ro_onto and ro_mounted (root, util-linux).
//   ro_onto <source|self> <path>: a read-only bind of the source (or of the path itself) over the
//     path. The path is opened first and the bind goes onto what was opened (/proc/self/fd/3,
//     with mount -c, so nothing looks the path up again): a folder swapped for a link between
//     the search and the mount cannot send the bind elsewhere. The read-only copy is made on a
//     private staging point first, so the mount that appears over the path is read-only from the
//     start. A FIFO or anything else that hangs is cut off by the time limit.
//   ro_mounted <path> <M|T>: the path, reached without links, is (M) or is on (T) a read-only
//     mount in this namespace (findmnt reads /proc/self/mountinfo).
const MOUNT_HELPERS = `ro_onto() {
  timeout -s KILL 20 /bin/bash -c '
    exec 3<"$2" || exit 1
    [ "$(readlink /proc/self/fd/3)" = "$2" ] || exit 1
    if [ -d /proc/self/fd/3 ]; then st=$3/stage.d; else st=$3/stage.f; fi
    src=$1
    [ "$src" = self ] && src=/proc/self/fd/3
    mount -c --rbind "$src" "$st" || exit 1
    mount -c -o remount,bind,ro "$st" && mount -c --rbind "$st" /proc/self/fd/3
    r=$?
    umount -l "$st" 2>/dev/null
    exit $r
  ' scalemax-bind "$1" "$2" "$work"
}
# pin_onto <folder>: the folder, opened first, bound onto itself (recursively, so what is mounted
#   inside stays), which makes it a mount point here: it cannot be renamed or removed.
# pinned <folder>: the folder, reached without links, is a mount point in this namespace.
pin_onto() {
  timeout -s KILL 20 /bin/bash -c '
    exec 3<"$1" || exit 1
    [ "$(readlink /proc/self/fd/3)" = "$1" ] && [ -d /proc/self/fd/3 ] || exit 1
    mount -c --rbind /proc/self/fd/3 /proc/self/fd/3
  ' scalemax-pin "$1"
}
pinned() {
  [ "$(realpath -e -- "$1" 2>/dev/null)" = "$1" ] && findmnt -rn -M "$1" >/dev/null 2>&1
}
ro_mounted() {
  local o
  [ "$(realpath -e -- "$1" 2>/dev/null)" = "$1" ] || return 1
  o=$(findmnt -rn -o VFS-OPTIONS "-$2" "$1" 2>/dev/null | tail -n 1)
  case ",$o," in *,ro,*) return 0 ;; esac
  return 1
}
`;

// The end of the RUNNER, once the command runs in the background as $p ($m: closed, pipe or tty;
// $f the command's input). The connection to the host is this script's input, named as such
// (<&0: bash gives a background job /dev/null otherwise, which looked like a closed connection
// at once on the real Mac). When it closes (Stop, a time limit, quit), the watcher, which is
// root, marks it ($work/gone) and ends every process of the namespace but PID 1 itself (end_all:
// TERM, then KILL two seconds later). Nothing depends on PID 1 noticing a signal in time: a Stop
// that came while the wrapper was still setting up used to be lost, and the command then ran to
// its end (fix round 1, I1). With input (pipe, tty) the host's bytes go to a file first and a
// second process feeds the command from it, so the watcher never blocks on a command that stops
// reading its input. That file is in memory (/run) for the whole machine: past INPUT_LIMIT (a
// file size limit on the watcher's cat, which then gets "File too large") the command is stopped,
// with a message, rather than fill it (fix round 2, N2). cat, not head -c: GNU head holds what it
// read in its stdio buffer until it ends, so the command never got its input (the Linux tests). PID 1 waits for the command alone (`wait "$p"`; not `wait -n`, which in
// bash 5.2 loses a command that ended before the wait began) and answers 143 whenever the
// connection closed, whatever the command's own end (fix round 1, M6).
const WAIT_COMMAND = `if [ "$m" = closed ]; then
  { cat >/dev/null; : >"$work/gone"; end_all TERM; sleep 2; end_all KILL; } <&0 2>/dev/null 9>&- &
else
  { ( trap '' XFSZ; ulimit -f ${INPUT_LIMIT / 1024}; exec cat >>"$work/input" ); [ $? = 0 ] || [ "$(wc -c <"$work/input")" -lt ${INPUT_LIMIT} ] || : >"$work/toomuch"; : >"$work/gone"; end_all TERM; sleep 2; end_all KILL; } <&0 2>/dev/null 9>&- &
fi
# Out of the job table: bash would print "Killed" into the command's output when finish ends it.
disown $!
wait "$p"
s=$?
rm -f -- "$f"
[ ! -e "$work/toomuch" ] || { say "the command was sent more than ${INPUT_LIMIT / 1024 / 1024} MB of input, more than the virtual machine keeps for it, so it was stopped"; exit 143; }
[ ! -e "$work/gone" ] || exit 143
# PID 1 ends here: whatever the command left running in this namespace ends with it (finish).
exit $s
`;

// The placeholders this folder's commands made ($madefile), removed by its last command to end
// (finish): only where they still are, empty, at their own path in the task folder. The folder
// each is in is entered once (cd -P) and must then be, as the kernel sees it, the folder its path
// names: a parent renamed and replaced by a link meanwhile (a command may rename a placeholder's
// parent folder) never sends the removal elsewhere (fix round 2, N1). The deepest first, each
// once, in the C locale (any other could sort a folder's own contents after it).
const REMOVE_MADE = `remove_made() {
  local p
  while IFS= read -r -d '' p; do
    case "$p" in "$share"/?*) ;; *) continue ;; esac
    ( cd -P -- "\${p%/*}" 2>/dev/null && [ "$(/bin/pwd -P 2>/dev/null)" = "\${p%/*}" ] || exit 0
      n=\${p##*/}
      umount -l -- "$p" 2>/dev/null
      if [ -d "$n" ] && [ ! -L "$n" ]; then rmdir -- "$n" 2>/dev/null
      elif [ -f "$n" ] && [ ! -L "$n" ] && [ ! -s "$n" ]; then rm -f -- "$n"
      fi
      exit 0 )
  done < <(LC_ALL=C sort -z -r -u -- "$madefile")
}
`;

// The command's cgroup must be the root of its cgroup namespace on every line of
// /proc/self/cgroup: one line (0::/) with cgroup v2 alone, one per hierarchy where cgroup v1 ones
// are mounted too (WSL), each ending in :/ (fix round 2, N6).
const CGROUP_ROOT = `cgroup_root() {
  [ -n "$1" ] || return 1
  ! printf '%s\\n' "$1" | grep -qv ':/$'
}
`;

/** The per-command wrapper for `driver` ('lima' or 'wsl'). */
function runnerScript(driver = 'lima') {
  if (!DRIVERS.includes(driver)) throw new TypeError('Unknown driver.');
  const wsl = driver === 'wsl';
  const hidden = wsl ? [...HIDDEN, ...WSL_HIDDEN] : [...HIDDEN];
  // Apple's virtiofs (Lima, vz) shows each file as owned by whoever looked at it first (the
  // wrapper, root, looks at every .git), so Git refused every repository there as "dubious
  // ownership" (the real Mac). Ownership says nothing on that share and the .git entries are
  // read-only anyway: there only, Git's ownership check is turned off for commands, by the command
  // line's own config. Elsewhere (9p, drvfs) the files' owner is the command's uid, and the check
  // stays (fix round 2, N3).
  const gitSafe = `[ "$(findmnt -rn -o FSTYPE -M "$share" 2>/dev/null | tail -n 1)" = virtiofs ] && gitsafe=(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory 'GIT_CONFIG_VALUE_0=*')
`;
  // WSL: drvfs gives the share the command user's ids (lib/vm/wsl.cjs mount: uid=, gid=), with
  // nosuid and nodev. A folder shared otherwise (by an older ScaleMax, before the command user had
  // its own ids) refuses the command (fix round 2, I8). The options are taken one by one (WSL 2
  // shows drvfs as 9p, "aname=drvfs;path=C:\...;uid=...;gid=...", commas and semicolons): the last
  // uid= and gid= count, as for the kernel, so text in the Windows path, which comes before them,
  // cannot stand in for them (re-review 2, R3). nosuid and nodev come from the mount's own flags
  // (VFS-OPTIONS, which hold no path; R4).
  const shareOwner = wsl ? `o=$(findmnt -rn -o FS-OPTIONS -M "$share" 2>/dev/null | tail -n 1)
v=$(findmnt -rn -o VFS-OPTIONS -M "$share" 2>/dev/null | tail -n 1)
ou= og= ns= nd=
IFS=';,' read -r -a opts <<<"$o"
for x in \${opts[@]+"\${opts[@]}"}; do case "$x" in uid=*) ou=\${x#uid=} ;; gid=*) og=\${x#gid=} ;; esac; done
IFS=',' read -r -a opts <<<"$v"
for x in \${opts[@]+"\${opts[@]}"}; do case "$x" in nosuid) ns=1 ;; nodev) nd=1 ;; esac; done
[ "$ou" = "$uid" ] && [ "$og" = "$gid" ] && [ -n "$ns" ] && [ -n "$nd" ] || { say 'the task folder is shared with the virtual machine under another owner or with other options; stop the virtual machine and try again'; exit 125; }
` : '';
  const sweepSkip = [...SWEEP_SKIP, ...(wsl ? WSL_HIDDEN : [])].map((dir) => `-path ${dir}`).join(' -o ');
  // Lima: a command with network needs the firewall (no firewall: refused). WSL: no firewall.
  const firewallCheck = wsl ? '' : `  [ "$(cat /proc/sys/kernel/keys/maxkeys 2>/dev/null)" = 1 ] && [ "$(cat /proc/sys/kernel/keys/maxbytes 2>/dev/null)" = 1 ] || { say 'kernel keys are not turned off for commands (stop the virtual machine and try again)'; exit 125; }
  if [ "$4" = on ] && [ ! -e ${STATE_DIR}/firewall ]; then
    say 'the firewall that keeps commands away from this computer is not active, so the command did not run (turn off "Network in the sandbox", or stop the virtual machine and try again)'
    exit 125
  fi
`;
  // WSL keeps /etc/resolv.conf in the folder every distribution shares (/mnt/wsl), hidden here:
  // a command with network gets a copy of it in its own namespace.
  const keepResolv = wsl ? `[ "$net" = on ] && cat /etc/resolv.conf >"$work/resolv.on" 2>/dev/null
` : '';
  const restoreResolv = wsl ? `if [ "$net" = on ] && [ -s "$work/resolv.on" ] && [ ! -e /etc/resolv.conf ]; then
  rc=$(readlink -m -- /etc/resolv.conf)
  case "$rc" in /mnt/wsl/*) mkdir -p -- "\${rc%/*}" && install -m 0644 -- "$work/resolv.on" "$rc" ;; esac
fi
` : '';
  return `#!/bin/bash
# Installed by ScaleMax IDE (lib/vm/guest.cjs) at every boot. Runs one Cowork command.
# Usage (as root): scalemax-run <task folder> <command> <pipe|closed|tty> <on|off> <task tag> [submodule path...]
set -u
umask 022
PATH=/usr/sbin:/usr/bin:/sbin:/bin
say() { printf '[ScaleMax: %s]\\n' "$1" >&2; }
refuse() { say "$1, so the command did not run"; exit 125; }
if [ "\${1:-}" != --inner ]; then
  [ "$(id -u)" = 0 ] || { say 'the command wrapper must start as root'; exit 125; }
  [ $# -ge 5 ] && [ $# -le ${5 + MAX_SUBMODULES + MAX_PRIVATE} ] || { say 'the command wrapper was called wrongly'; exit 125; }
  [[ "$5" =~ ^([0-9a-f]{12}|none)$ ]] || { say 'the command wrapper was called wrongly'; exit 125; }
  case "$1" in /mnt/scalemax/*/*|*..*) say 'that is not a task folder'; exit 125 ;; /mnt/scalemax/?*) ;; *) say 'that is not a task folder'; exit 125 ;; esac
  case "$4" in on|off) ;; *) say 'the command wrapper was called wrongly'; exit 125 ;; esac
  if [ ! -e ${STATE_DIR}/ready ]; then
    # Why the set-up stopped, when it said (fix round 2, N7): trying again does not help then.
    if [ -s ${STATE_DIR}/failed ]; then say "the virtual machine could not be prepared: $(head -c 300 ${STATE_DIR}/failed | tr -d '\\000-\\037')"
    else say 'the virtual machine is not prepared; stop it and try again'; fi
    exit 125
  fi
  mountpoint -q -- "$1" || { say 'the task folder is not shared with the virtual machine'; exit 125; }
${firewallCheck}  if [ "$4" = on ]; then
    exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --cgroup -- "$0" --inner "$1" "$2" "$3" on "\${@:5}"
  fi
  exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --cgroup --net -- "$0" --inner "$1" "$2" "$3" off "\${@:5}"
fi
shift
share=$1 c=$2 m=$3 net=$4 tag=$5
# What is left: the private paths (each after a /), for private_guard, and the submodule paths,
# for git_guard.
shift 5
priv=() subs=()
for a in "$@"; do case "$a" in /*) priv+=("\${a#/}") ;; *) subs+=("$a") ;; esac; done
# Root, PID 1 of this command's own namespaces. The command runs as the command user (below).
key=\${share##*/}
case "$key" in ''|.*|*[!a-z0-9._-]*) say 'that is not a task folder'; exit 125 ;; esac
# The command user, as PROVISION made it: on Lima with vz and on WSL an account of its own
# (COWORK_ID), on Lima with QEMU/9p the host uid (9p shows real ownership). Never the share's
# owner as the guest reports it: Apple's virtiofs (Lima, vz) shows every file as owned by whoever
# asks (root sees root), so that says nothing.
uid=$(id -u cowork 2>/dev/null) gid=$(id -g cowork 2>/dev/null)
[[ "$uid" =~ ^[1-9][0-9]*$ ]] && [[ "$gid" =~ ^[1-9][0-9]*$ ]] || { say 'the command user of the virtual machine is missing or is root; stop the virtual machine and try again'; exit 125; }
${shareOwner}install -d -m 0700 ${STATE_DIR}/tasks || exit 125
work=$(mktemp -d ${STATE_DIR}/cmd.XXXXXXXX) || exit 125
madefile=${STATE_DIR}/tasks/$key.made
lk=
# At the end (also when refused): whatever is left in the namespace ends, then the task's last
# command removes the placeholders still empty (lib/sandbox-guard.cjs does too, on the host).
finish() {
  local r=$? p
  trap - EXIT
  kill -KILL -1 2>/dev/null
  wait 2>/dev/null
  if [ -n "$lk" ]; then
    flock -u 9
    if flock -xn 9 && [ -s "$madefile" ]; then
      remove_made
      rm -f -- "$madefile"
    fi
  fi
  rm -rf --one-file-system -- "$work"
  exit "$r"
}
${REMOVE_MADE}trap finish EXIT
# Every command of this task holds this lock (shared, on descriptor 9, which the command itself
# does not get) while it lives; only with none left is a placeholder removed, so one is never
# taken from under a command that still runs.
exec 9>"${STATE_DIR}/tasks/$key.users" || exit 125
lk=1
flock -w 60 -s 9 || refuse 'another command of this task did not finish cleaning up'
mkdir -m 0700 -- "$work/stage.d" "$work/empty.d" && : >"$work/stage.f" && : >"$work/empty.f" || exit 125
chmod 0555 -- "$work/empty.d" && chmod 0444 -- "$work/empty.f" || exit 125
# Only this task's folder under /mnt/scalemax: the other tasks' folders are hidden.
own=$(mktemp -d ${STATE_DIR}/own.XXXXXXXX) || exit 125
mount --bind -- "$share" "$own" || exit 125
# The other folders leave this namespace altogether: covered by the tmpfs only, they would still
# be listed (their names, and where they come from) in /proc/self/mountinfo (the real Mac showed
# all of them). Deepest first; this namespace's mounts are private, so the machine keeps them.
awk '$5 ~ "^/mnt/scalemax/" { print $5 }' /proc/self/mountinfo | sort -r -u >"$work/shares" || exit 125
while IFS= read -r d; do umount -l -- "$d" 2>/dev/null || refuse 'the other folders shared with the virtual machine could not be hidden'; done <"$work/shares"
! awk '$5 ~ "^/mnt/scalemax/" { found = 1 } END { exit !found }' /proc/self/mountinfo || refuse 'the other folders shared with the virtual machine could not be hidden'
mount -t tmpfs -o mode=0755,size=1m scalemax-tasks /mnt/scalemax || exit 125
mkdir -p -- "$share" && mount --move -- "$own" "$share" || exit 125
rmdir -- "$own" 2>/dev/null
${keepResolv}# Other users' homes (start files a login shell would run), root's, session buses${wsl ? ', WSL\'s interop and shared folders' : ''}.
for d in ${hidden.join(' ')}; do
  [ -d "$d" ] && { mount -t tmpfs -o mode=0755,size=1m scalemax-hidden "$d" || exit 125; }
done
${restoreResolv}# The task's own home and /tmp (this folder and this task), kept between its commands; never
# another task's. Used now: the boot-time clean-up keeps it.
tkey=$key.$tag
home=${TASKS_DIR}/$tkey/home tmp=${TASKS_DIR}/$tkey/tmp
install -d -m 0700 -o root -g root ${TASKS_DIR} "${TASKS_DIR}/$tkey" || exit 125
touch -- "${TASKS_DIR}/$tkey" || exit 125
for d in "$home" "$tmp"; do
  [ ! -L "$d" ] || exit 125
  install -d -m 0700 -o "$uid" -g "$gid" -- "$d" || exit 125
done
mkdir -p /home/cowork && mount --bind -- "$home" /home/cowork || exit 125
mount --bind -- "$tmp" /tmp || exit 125
# Fresh for every command: shared memory and the other places every user may write.
for d in ${FRESH.join(' ')}; do
  [ -d "$d" ] && [ ! -L "$d" ] && { mount -t tmpfs -o mode=1777,nosuid,nodev,size=512m scalemax-fresh "$d" || exit 125; }
done
[ -d /dev/mqueue ] && { mount -t mqueue scalemax-mqueue /dev/mqueue || exit 125; }
# Every other place the command user could write in outside its task folder, home and /tmp
# (world-writable, or its own, or its group's): fresh too, or tasks could leave things there for
# each other (the real Mac had /run/screen, /run/cloud-init/tmp and Lima's /run/host-services).
# Folders get an empty tmpfs, files and FIFOs an empty read-only file over them. Listed twice: by
# root, from the modes (every entry; an entry that vanishes while it is walked, as other
# commands' session files under /run do, is not an error, anything else is), then as the command
# user, which also sees what an ACL grants it.
sweep_mark() {
  local t=$1 d=$2
  is_swept "$d" && return 0
  n=$((n + 1))
  [ "$n" -le ${SWEEP_LIMIT} ] || refuse 'the virtual machine has too many places a command could write in'
  if [ -L "$d" ]; then refuse "$d became a link while it was being made fresh"; fi
  [ -e "$d" ] || return 0
  case "$t" in
    d) [ -d "$d" ] || refuse "$d changed while it was being made fresh"
       mount -t tmpfs -o mode=1777,nosuid,nodev,size=64m scalemax-fresh "$d" || refuse "$d could not be made fresh" ;;
    *) [ -f "$d" ] || [ -p "$d" ] || refuse "$d changed while it was being made fresh"
       mount --bind -- "$work/empty.f" "$d" || refuse "$d could not be covered" ;;
  esac
  printf '%s\\0' "$d" >>"$work/swept"
}
is_swept() {
  local x
  while IFS= read -r -d '' x; do [ "$x" = "$1" ] && return 0; done <"$work/swept"
  return 1
}
: >"$work/swept"
n=0
timeout -s KILL ${SWEEP_SECONDS} find ${SWEEP_ROOTS.join(' ')} -xdev -ignore_readdir_race \\( ${sweepSkip} \\) -prune -o \\( -type d -o -type f -o -type p \\) \\( -perm -0002 -o -user "$uid" -o -group "$gid" -perm -0020 \\) -printf '%y %p\\0' -prune >"$work/writable" 2>"$work/sweep.err" || refuse "the places a command could write in could not be listed ($(head -c 200 "$work/sweep.err"))"
while IFS= read -r -d '' e; do sweep_mark "\${e%% *}" "\${e#* }"; done <"$work/writable"
# As the command user: what it can write in that the modes did not show. It cannot read every
# folder, so errors are expected here (this pass only adds to the first); a time-out refuses.
setpriv --reuid="$uid" --regid="$gid" --clear-groups -- timeout -s KILL ${SWEEP_SECONDS} find ${SWEEP_ROOTS.join(' ')} -xdev -ignore_readdir_race \\( ${sweepSkip} \\) -prune -o \\( -type d -o -type f -o -type p \\) -writable -printf '%y %p\\0' -prune >"$work/writable" 2>/dev/null
case $? in 0|1) ;; *) refuse 'the places a command could write in could not be listed in time' ;; esac
while IFS= read -r -d '' e; do sweep_mark "\${e%% *}" "\${e#* }"; done <"$work/writable"
# /sys read-only and without the cgroup tree, in both modes: the machine's lists the machine's
# interfaces in a command without network (eth0 on the real Mac), and its cgroup tree holds the
# Lima user's delegated part, which could be written (a channel between tasks, and a way to end or
# starve that user's services; fix round 1, I3). Without network a fresh sysfs of the command's
# own network namespace. With network the kernel gives the machine's sysfs again (a second one
# in the same network namespace is refused: "already mounted", the real Mac), so /sys is made
# read-only in this namespace, with nothing mounted under it. With the cgroup namespace (unshare --cgroup) the command's own
# cgroup is its root as well.
# What is mounted under /sys (the cgroup tree, securityfs with its world-writable AppArmor files,
# debugfs, tracefs and the like; the real Mac) leaves this namespace first, deepest first.
awk '$5 ~ "^/sys/" { print $5 }' /proc/self/mountinfo | sort -r -u >"$work/sysmounts" || exit 125
while IFS= read -r d; do umount -l -- "$d" 2>/dev/null || refuse 'the parts of /sys of the virtual machine could not be hidden'; done <"$work/sysmounts"
! awk '$5 ~ "^/sys/" { found = 1 } END { exit !found }' /proc/self/mountinfo || refuse 'the parts of /sys of the virtual machine could not be hidden'
if [ "$net" = off ]; then
  mount -t sysfs -o ro,nosuid,nodev,noexec scalemax-sys /sys || refuse '/sys could not be made for the command'
else
  mount -o remount,bind,ro,nosuid,nodev,noexec /sys || refuse '/sys could not be made read-only for the command'
fi
[ -z "$(ls -A /sys/fs/cgroup 2>/dev/null)" ] || refuse 'the cgroup tree could not be hidden'
${CGROUP_ROOT}cgroup_root "$(cat /proc/self/cgroup 2>/dev/null)" || refuse 'the command could not get a cgroup namespace of its own'
if [ "$net" = off ]; then
  # No network: also none through the machine's own services (name lookups, D-Bus, snapd, the
  # user session) by their Unix sockets, and resolv.conf names no server.
  for d in ${OFFLINE_DIRS.join(' ')}; do
    [ -d "$d" ] && [ ! -L "$d" ] && { mount -t tmpfs -o mode=0755,size=1m scalemax-offline "$d" || refuse "$d could not be hidden"; }
  done
  printf '# ScaleMax: no network\\n' >"$work/resolv.conf" && chmod 0644 -- "$work/resolv.conf" || exit 125
  rc=$(readlink -f -- /etc/resolv.conf)
  if [ -n "$rc" ] && [ -e "$rc" ]; then mount --bind -- "$work/resolv.conf" "$rc" || refuse 'resolv.conf could not be emptied'; fi
  for s in ${OFFLINE_SOCKETS.join(' ')}; do
    [ -S "$s" ] && { mount --bind -- "$work/empty.f" "$s" || refuse "$s could not be hidden"; }
  done
  dirs=()
  for d in ${RUN_DIRS.join(' ')}; do [ -e "$d" ] && dirs+=("$d"); done
  timeout -s KILL 10 find -H "\${dirs[@]}" -ignore_readdir_race -type s -print0 >"$work/sockets" 2>/dev/null || refuse 'the sockets of the virtual machine could not be listed'
  n=0
  while IFS= read -r -d '' s; do
    n=$((n + 1))
    [ "$n" -le ${SOCKET_LIMIT} ] || refuse 'the virtual machine has too many sockets to hide'
    [ -S "$s" ] && [ ! -L "$s" ] || continue
    mount --bind -- "$work/empty.f" "$s" || refuse "$s could not be hidden"
  done <"$work/sockets"
fi
${MOUNT_HELPERS}${PRIVATE_GUARD}${GIT_GUARD}private_guard \${priv[@]+"\${priv[@]}"}
git_guard \${subs[@]+"\${subs[@]}"}
settings_guard
verify_ro
verify_private
[ "$net" = on ] || ip link set lo up 2>/dev/null
cd -- "$share" || exit 125
term=dumb
[ "$m" = tty ] && term=xterm-256color
# A session keyring of the command's own (empty): the one it would inherit is that of the login
# it came through (Lima's ssh session, whose keyring is linked to the Lima user's keys), and a
# command possesses what its session keyring holds whatever its uid (the real Mac: a key the
# Lima user's uid had added was readable by uid 499). Joined by perl (always there: perl-base),
# as root: KEYCTL_JOIN_SESSION_KEYRING with no name. That keyring is root's and the command
# possesses it, so it is then closed to the command but for view, read and search (KEYCTL_SETPERM
# 0x0b000000): nothing can be linked into it, the persistent keyring of the uid included (fix
# round 2, I7). Then the seccomp filter (KEY_FILTER) refuses add_key, request_key and keyctl to
# everything the command starts (SECCOMP_SET_MODE_FILTER, as root: no_new_privs is not needed
# yet); perl checks that keyctl now answers ENOSYS, and only then starts the rest. Any step that
# fails refuses the command.
case "$(uname -m)" in aarch64) knr=219 snr=277 ;; x86_64) knr=250 snr=317 ;; *) refuse 'the kernel keyring of this processor is not known' ;; esac
keyjoin='my ($k, $s, $f) = splice(@ARGV, 0, 3);
sub refuse { print STDERR "[ScaleMax: $_[0], so the command did not run]\\n"; exit 125; }
syscall($k, 1, 0) >= 0 or refuse("the command could not get a session keyring of its own ($!)");
syscall($k, 5, -3, 0x0b000000) == 0 or refuse("the session keyring of the command could not be closed to it ($!)");
my $code = pack("H*", $f);
my $prog = pack("S x6 P", length($code) / 8, $code);
syscall($s, 1, 0, $prog) == 0 or refuse("the kernel key system calls could not be refused to the command ($!)");
syscall($k, 0, -3, 0) == -1 && $! + 0 == ${ENOSYS} or refuse("the kernel key system calls are still open to the command");
exec { $ARGV[0] } @ARGV or refuse("$ARGV[0] could not be started ($!)");'
kfilter=${KEY_FILTER}
gitsafe=()
${gitSafe}run=(perl -e "$keyjoin" -- "$knr" "$snr" "$kfilter" setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --
  env -i HOME=/home/cowork USER=cowork LOGNAME=cowork SHELL=/bin/bash TERM="$term" LANG=C.UTF-8 TMPDIR=/tmp
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \${gitsafe[@]+"\${gitsafe[@]}"})
f=$(mktemp -u ${STATE_DIR}/in.XXXXXXXX) && mkfifo -m 600 "$f" || exit 125
# Every process of the namespace but PID 1 and the caller (the watcher in WAIT_COMMAND).
end_all() { kill -"$1" -1 2>/dev/null; }
# The command's input (pipe, tty): the host's bytes as the watcher stores them, fed on from here.
if [ "$m" != closed ]; then
  : >"$work/input" || exit 125
  tail -c +1 -f -- "$work/input" >"$f" 2>/dev/null </dev/null 9>&- &
  disown $!
fi
case "$m" in
  tty) "\${run[@]}" script -q -e -c "stty cols 120 rows 40 2>/dev/null; $c" /dev/null <"$f" 9>&- & ;;
  pipe) "\${run[@]}" /bin/bash -c "$c" <"$f" 9>&- & ;;
  *) "\${run[@]}" /bin/bash -c "$c" </dev/null 9>&- & ;;
esac
p=$!
${WAIT_COMMAND}`;
}

const RUNNER = runnerScript('lima');

// The firewall for commands with network (Lima only): new connections from the command user to
// the host gateway (this computer: its localhost services) are dropped, DNS to it stays, replies
// to connections into the machine (Lima's own SSH) stay. The marker is written only when every
// rule went in; half a firewall is removed again, and then commands with network are refused.
const FIREWALL = `gw=$(ip -4 route show default 2>/dev/null | awk '{print $3; exit}')
hosts="$gw"
[ "\${SCALEMAX_DRIVER:-}" = lima ] && hosts="$hosts 192.168.5.2"
hosts=$(printf '%s\\n' $hosts | sort -u | tr '\\n' ' ')
ok=
if [ -n "$gw" ] && command -v nft >/dev/null 2>&1; then
  set=$(printf '%s, ' $hosts); set=\${set%, }
  nft delete table inet scalemax 2>/dev/null || true
  nft -f - <<SCALEMAX_NFT_EOF && ok=1
table inet scalemax {
  chain output {
    type filter hook output priority 0; policy accept;
    ct state established,related accept
    meta skuid != $uid accept
    ip daddr { $set } udp dport 53 accept
    ip daddr { $set } tcp dport 53 accept
    ip daddr { $set } drop
  }
}
SCALEMAX_NFT_EOF
elif [ -n "$gw" ] && command -v iptables >/dev/null 2>&1; then
  ok=1
  iptables -N SCALEMAX 2>/dev/null || iptables -F SCALEMAX || ok=
  iptables -C OUTPUT -j SCALEMAX 2>/dev/null || iptables -I OUTPUT 1 -j SCALEMAX || ok=
  iptables -A SCALEMAX -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN || ok=
  iptables -A SCALEMAX -m owner ! --uid-owner "$uid" -j RETURN || ok=
  for h in $hosts; do
    iptables -A SCALEMAX -d "$h" -p udp --dport 53 -j RETURN || ok=
    iptables -A SCALEMAX -d "$h" -p tcp --dport 53 -j RETURN || ok=
    iptables -A SCALEMAX -d "$h" -j DROP || ok=
  done
  if [ -z "$ok" ]; then
    iptables -D OUTPUT -j SCALEMAX 2>/dev/null
    iptables -F SCALEMAX 2>/dev/null
    iptables -X SCALEMAX 2>/dev/null
  fi
fi
if [ -n "$ok" ]; then touch ${STATE_DIR}/firewall; else echo 'scalemax: no firewall; commands with network will be refused' >&2; fi`;

// WSL: no rule of ours in the network every distribution shares (round 1's go).
const NO_FIREWALL = `nft delete table inet scalemax 2>/dev/null || true
if command -v iptables >/dev/null 2>&1; then
  iptables -D OUTPUT -j SCALEMAX 2>/dev/null
  iptables -F SCALEMAX 2>/dev/null
  iptables -X SCALEMAX 2>/dev/null
fi
true`;

// The command user's own uid and gid where the share does not need the host's (Lima on macOS:
// Apple's virtiofs lets any uid read and write the share, as the host user; WSL: drvfs gives the
// share the ids its mount names, and 1000 there is the user's own account in their other
// distributions, whose keys and abstract sockets share the kernel). Not the Lima user's
// (who has passwordless sudo and owns its SSH authorized_keys), in the system range so journald
// keeps its messages in the system journal (a user journal of uid 1000 and up would be readable
// by every task), and a set-up that finds the ids taken by another account stops (fix round 1, I4).
const COWORK_ID = 499;
const UID_MODES = Object.freeze(['own', 'host']);

/**
 * The boot-time set-up, as root. `driver` 'lima' or 'wsl'. `uidMode` 'own' (Lima with vz, and
 * WSL: the command user has COWORK_ID, an account of its own) or, on Lima only, 'host' (QEMU with
 * 9p on a Linux host: 9p shows the host's real ownership, so the command user must have the host
 * uid, Lima's user's; there only the hidden /home and no_new_privs stand between a command and
 * that user's sudo). On WSL drvfs gives the shared folders COWORK_ID too (lib/vm/wsl.cjs): uid
 * 1000 there is the user's own account in their other distributions, on the same kernel (fix
 * round 2, I8).
 * When it stops on purpose, it says why in STATE_DIR/failed, and every command's refusal shows
 * that (fix round 2, N7).
 */
function provisionScript({ driver = 'lima', uidMode = 'own' } = {}) {
  if (!DRIVERS.includes(driver)) throw new TypeError('Unknown driver.');
  if (!UID_MODES.includes(uidMode) || (driver === 'wsl' && uidMode !== 'own')) throw new TypeError('Unknown uid mode.');
  const runner = runnerScript(driver);
  if (runner.split('\n').includes('SCALEMAX_RUN_EOF')) throw new Error('RUNNER holds its own delimiter.');
  const fail = (why) => `{ echo 'scalemax: ${why}' >&2; echo '${why}' >${STATE_DIR}/failed; exit 1; }`;
  let uidLine;
  if (uidMode === 'own') {
    uidLine = `uid=${COWORK_ID}; gid=${COWORK_ID}; unique=1
# Ids of their own: refused when another account has them.
n=$(getent passwd "$uid" | cut -d: -f1) || true
[ -z "$n" ] || [ "$n" = cowork ] || ${fail(`uid ${COWORK_ID} belongs to another account, so commands cannot run`)}
n=$(getent group "$gid" | cut -d: -f1) || true
[ -z "$n" ] || [ "$n" = cowork ] || ${fail(`gid ${COWORK_ID} belongs to another group, so commands cannot run`)}`;
  } else {
    // Lima's user by its numeric id, the template variable Lima fills in (Lima 2 warns about
    // scripts that read its LIMA_CIDATA_* variables; the old fallback, the first uid >= 500, was
    // systemd-network on Ubuntu 24.04). Checked as a number before anything uses it.
    uidLine = `host='{{.UID}}'
[[ "$host" =~ ^[1-9][0-9]*$ ]] || ${fail('no user for commands')}
uid=$host; unique=
gid=$(getent passwd "$uid" | cut -d: -f4) || true
[ "$(getent passwd "$uid" | cut -d: -f1)" != cowork ] || ${fail('the user of the virtual machine is named cowork, which ScaleMax keeps for its commands')}`;
  }
  const keys = driver === 'wsl' ? '' : `# No kernel keys for anyone but root: every command of every task has the same uid, and the
# user keyring of a uid is one for all of them (a channel between tasks no mount covers; fix
# round 1, I2). The quotas apply to every user but root; the kernel's least is 1 key of 1 byte
# (0 is refused), and every key or keyring costs at least its description and a byte more, so
# none can be made. Lima's own logins keep working
# (pam_keyinit is optional for them; checked on the real Mac). Not on WSL: there the kernel is
# shared with the user's own distributions.
sysctl -q -w kernel.keys.maxkeys=1 kernel.keys.maxbytes=1
[ "$(cat /proc/sys/kernel/keys/maxkeys)" = 1 ] && [ "$(cat /proc/sys/kernel/keys/maxbytes)" = 1 ] || ${fail('the kernel keys could not be turned off for commands')}
`;
  return `#!/bin/bash
# Written by ScaleMax IDE (lib/vm/guest.cjs). Runs as root at every boot.
set -eu
export SCALEMAX_DRIVER=${driver}
install -d -m 0700 -o root -g root ${STATE_DIR}
rm -f ${STATE_DIR}/ready ${STATE_DIR}/firewall ${STATE_DIR}/failed
rm -rf ${STATE_DIR}/tasks
${uidLine}
[[ "$uid" =~ ^[1-9][0-9]*$ ]] && [[ "$gid" =~ ^[1-9][0-9]*$ ]] || ${fail('no user for commands')}
${keys}# Made at an earlier boot with other ids: that account goes (forced: with the host uid it shares
# its uid with Lima's user, whose processes run, and usermod refuses then; checked on the real
# Mac), and so do the tasks' homes and /tmp (their files have the old ids, which may be another
# account's now).
if getent passwd cowork >/dev/null && { [ "$(id -u cowork)" != "$uid" ] || [ "$(id -g cowork)" != "$gid" ]; }; then
  userdel -f cowork >/dev/null 2>&1 || true
  rm -rf --one-file-system ${TASKS_DIR}
fi
if getent group cowork >/dev/null && [ "$(getent group cowork | cut -d: -f3)" != "$gid" ]; then groupdel -f cowork >/dev/null 2>&1 || true; fi
# The command user: no login, not in sudo, admin or any other group that grants more.
if [ -n "$unique" ]; then
  getent group cowork >/dev/null || groupadd --system --gid "$gid" cowork
  getent passwd cowork >/dev/null || useradd --system --uid "$uid" --gid "$gid" --no-create-home --home-dir /home/cowork --shell /usr/sbin/nologin cowork
else
  getent group cowork >/dev/null || groupadd --non-unique --gid "$gid" cowork
  getent passwd cowork >/dev/null || useradd --non-unique --uid "$uid" --gid "$gid" --no-create-home --home-dir /home/cowork --shell /usr/sbin/nologin cowork
fi
[ "$(id -u cowork)" = "$uid" ] && [ "$(id -g cowork)" = "$gid" ] || ${fail('the command user could not be set up')}
usermod --shell /usr/sbin/nologin cowork >/dev/null 2>&1 || true
for g in sudo admin wheel adm lxd docker kvm libvirt systemd-journal; do gpasswd -d cowork "$g" >/dev/null 2>&1 || true; done
rm -f /etc/sudoers.d/cowork
install -d -m 0755 /var/lib/scalemax /usr/local/libexec /mnt/scalemax
install -d -m 0700 -o root -g root ${TASKS_DIR}
rm -rf ${OLD_HOME}
cat > ${RUN_PATH}.new <<'SCALEMAX_RUN_EOF'
${runner}SCALEMAX_RUN_EOF
chown root:root ${RUN_PATH}.new
chmod 0755 ${RUN_PATH}.new
mv -f ${RUN_PATH}.new ${RUN_PATH}
set +e
# Tasks' homes and /tmp: unused for ${TASK_DAYS} days go, then the oldest until all fit.
find ${TASKS_DIR} -mindepth 1 -maxdepth 1 -type d -mtime +${TASK_DAYS} -exec rm -rf -- {} + 2>/dev/null
total=$(du -sk ${TASKS_DIR} 2>/dev/null | awk '{print $1}')
for d in $(ls -1tr ${TASKS_DIR} 2>/dev/null); do
  [ "\${total:-0}" -le ${TASKS_CAP_KB} ] && break
  size=$(du -sk -- "${TASKS_DIR}/$d" 2>/dev/null | awk '{print $1}')
  rm -rf -- "${TASKS_DIR}/$d"
  total=$((total - \${size:-0}))
done
${driver === 'wsl' ? NO_FIREWALL : FIREWALL}
touch ${STATE_DIR}/ready
`;
}

/**
 * The guest argv that runs `command` for the task folder `share` (/mnt/scalemax/<name>), from
 * RUN_PATH on: the folder, the command (one argument), the input mode, the network, the task tag
 * (its own home and /tmp) and the submodule paths the host read (lib/gitlinks.cjs). The .git
 * entries to keep read-only are found in the guest itself (GIT_GUARD), never taken from here.
 */
function runArgs({ share, command, mode = 'closed', network = true, task = 'none', submodules = [], privatePaths = [] }) {
  taskDirs(share, task);
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new VmError('Give a command line.', 'INVALID_COMMAND');
  if (!MODES.includes(mode)) throw new VmError('Unknown input mode.', 'INVALID_COMMAND');
  // A path that cannot be handed on is refused, never left out (it would be left unprotected).
  const paths = [];
  for (const item of submodules || []) {
    const checked = submodulePath(item);
    if (!checked) throw new VmError('A submodule path of this folder cannot be protected in the virtual machine, so the command did not run.', 'VM_SUBMODULES');
    if (!paths.includes(checked)) paths.push(checked);
  }
  if (paths.length > MAX_SUBMODULES) throw new VmError(`This folder lists more than ${MAX_SUBMODULES} submodules, too many to protect in the virtual machine.`, 'VM_TOO_MANY_SUBMODULES');
  // The private places to mask (lib/vm/common.cjs privateInside), each after a / so the guest
  // tells them from submodule paths (which never start with one). One that cannot be handed on,
  // or too many, refuses the command: none is ever left out.
  const hidden = [];
  for (const item of privatePaths || []) {
    const checked = privatePath(item);
    if (!checked) throw new VmError('A private folder in this folder cannot be hidden in the virtual machine, so the command did not run.', 'VM_PRIVATE');
    if (!hidden.includes(checked)) hidden.push(checked);
  }
  if (hidden.length > MAX_PRIVATE) throw new VmError(`This folder holds more than ${MAX_PRIVATE} private places, too many to hide in the virtual machine.`, 'VM_PRIVATE');
  return [RUN_PATH, share, command, mode, network ? 'on' : 'off', task, ...hidden.map((item) => `/${item}`), ...paths];
}

module.exports = {
  RUNNER, WAIT_COMMAND, FIREWALL, NO_FIREWALL, GIT_GUARD, PRIVATE_GUARD, MOUNT_HELPERS, RUN_PATH, STATE_DIR, TASKS_DIR, HIDDEN, WSL_HIDDEN, FRESH,
  OFFLINE_DIRS, OFFLINE_SOCKETS, RUN_DIRS, SWEEP_ROOTS, SWEEP_SKIP, SWEEP_LIMIT, SWEEP_SECONDS, GIT_SECONDS, GIT_LIMIT,
  TASK_DAYS, TASKS_CAP_KB, COWORK_ID, runnerScript, provisionScript, runArgs, taskDirs, submodulePath,
  INPUT_LIMIT, KEY_FILTER, AUDIT_ARCH, KEY_SYSCALLS, SECCOMP_RET, ENOSYS, X32_BIT, keyFilterProgram, REMOVE_MADE, CGROUP_ROOT,
};
