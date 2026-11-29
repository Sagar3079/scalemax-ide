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
//     groups, no_new_privs and no capabilities, so sudo, su, pkexec and mount cannot give it root.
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
// After those: every folder under these (one file system each, so not the fresh ones above) that
// the command user could still write in gets a fresh one too, except where the command's own
// places are, the shares and what the kernel provides. At most SWEEP_LIMIT, or it is refused.
// /usr (but /usr/local), /boot and /snap hold only what packages put there, root's alone: left
// out, the search takes a fraction of a second even right after a boot (the whole disk took more
// than 10 seconds there on the real Mac, which refused the command).
const SWEEP_ROOTS = Object.freeze(['/', '/run', '/dev', '/usr/local']);
const SWEEP_SKIP = Object.freeze(['/proc', '/sys', '/mnt/scalemax', '/tmp', '/home', '/root', '/var/lib/scalemax', STATE_DIR, '/dev/pts', '/usr', '/boot', '/snap']);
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
  if [ -L "$g" ]; then
    refuse "$rel is a link"
  elif [ -d "$g" ]; then
    ro_onto self "$g" || refuse "$rel could not be made read-only"
    printf '%s\\0' "$g" >>"$work/hits"
    git_common "$g" "$rel"
  elif [ -f "$g" ]; then
    ro_onto self "$g" || refuse "$rel could not be made read-only"
    printf '%s\\0' "$g" >>"$work/hits"
    # Read only now that it cannot change. Another name for the same file could still change it.
    [ "$(stat -c %h -- "$g" 2>/dev/null)" = 1 ] || refuse "$rel has other names (hard links)"
    one_line "$g"
    case "$LINE" in 'gitdir: '?*) t=\${LINE#gitdir: } ;; *) refuse "$rel is not a Git link file" ;; esac
    case "$t" in /*) ;; *) t=\${g%/*}/$t ;; esac
    inside_dir "$t" "$rel"
    printf '%s\\0' "$R" >>"$work/targets"
  else
    refuse "$rel is neither a folder nor a file"
  fi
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
  if [ -L "$d" ]; then
    refuse "the submodule folder $1 is a link"
  elif [ -d "$d" ]; then
    if [ -e "$d/.git" ] || [ -L "$d/.git" ]; then is_hit "$d/.git" || git_entry "$d/.git"; else place "$d/.git" d; fi
  elif [ ! -e "$d" ]; then
    top=$d
    while [ "\${top%/*}" != "$share" ] && [ ! -e "\${top%/*}" ] && [ ! -L "\${top%/*}" ]; do top=\${top%/*}; done
    [ -d "\${top%/*}" ] && [ ! -L "\${top%/*}" ] || return 0
    is_hit "$top" || place "$top" d
  fi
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
  timeout -s KILL ${GIT_SECONDS} find -P "$share" -name .git -prune -print0 >"$work/git" 2>/dev/null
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
    if [ -e "$share/.git" ] || [ -L "$share/.git" ]; then git_entry "$share/.git"; else place "$share/.git" d; fi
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
  local s="$share/.scalemax" f="$share/.scalemax/settings.json"
  if [ -L "$s" ]; then
    refuse ".scalemax is a link"
  elif [ -d "$s" ]; then
    if [ -L "$f" ]; then
      refuse ".scalemax/settings.json is a link"
    elif [ -f "$f" ] || [ -d "$f" ]; then
      ro_onto self "$f" || refuse ".scalemax/settings.json could not be made read-only"
      [ -d "$f" ] || [ "$(stat -c %h -- "$f" 2>/dev/null)" = 1 ] || refuse ".scalemax/settings.json has other names (hard links)"
      printf '%s\\0' "$f" >>"$work/hits"
    elif [ -e "$f" ]; then
      refuse ".scalemax/settings.json is neither a file nor a folder"
    else
      place "$f" f
    fi
  elif [ -f "$s" ]; then
    ro_onto self "$s" || refuse ".scalemax could not be made read-only"
    printf '%s\\0' "$s" >>"$work/hits"
  elif [ -e "$s" ]; then
    refuse ".scalemax is neither a folder nor a file"
  else
    place "$s" d
  fi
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

// The end of the RUNNER, once the command runs in the background as $p: it waits for the
// command, or for the connection to the host to close ($m: closed, pipe or tty; $f the command's
// input), which stops it (143). Not `wait -n -p done "$p" "$w"`: bash 5.2 (Ubuntu 24.04) has
// already reaped a command that ended before the wait began, says "no such job" and waits for the
// connection alone, so every quick command was stopped as if the host had gone (the first run on
// a real Mac). `wait "$p"` gives the status of a command that ended already; the watcher tells PID
// 1 by a signal that the connection closed. And its input is named (<&0): without that bash gives
// a background job /dev/null, so the connection looked closed at once.
const WAIT_COMMAND = `gone=
trap 'gone=1' USR1
# The connection to the host (this script's input, named as such: bash gives a background job
# /dev/null otherwise, which looked like a closed connection at once): when it closes, the
# command is stopped.
{ if [ "$m" = closed ]; then cat >/dev/null; else cat >"$f"; fi; kill -USR1 $$; } <&0 2>/dev/null 9>&- &
# Out of the job table: bash would print "Killed" into the command's output when finish ends it.
disown $!
while :; do
  wait "$p"
  s=$?
  # Ended (reaped by that wait): its own status, even if the connection closed meanwhile.
  kill -0 "$p" 2>/dev/null || { gone=; break; }
  [ -z "$gone" ] || break
done
rm -f -- "$f"
if [ -n "$gone" ]; then
  kill -TERM -1 2>/dev/null
  sleep 2
  exit 143
fi
# PID 1 ends here: whatever the command left running in this namespace ends with it (finish).
exit $s
`;

/** The per-command wrapper for `driver` ('lima' or 'wsl'). */
function runnerScript(driver = 'lima') {
  if (!DRIVERS.includes(driver)) throw new TypeError('Unknown driver.');
  const wsl = driver === 'wsl';
  const hidden = wsl ? [...HIDDEN, ...WSL_HIDDEN] : [...HIDDEN];
  // Lima: a command with network needs the firewall (no firewall: refused). WSL: no firewall.
  const firewallCheck = wsl ? '' : `  if [ "$4" = on ] && [ ! -e ${STATE_DIR}/firewall ]; then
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
  [ -e ${STATE_DIR}/ready ] || { say 'the virtual machine is not prepared; stop it and try again'; exit 125; }
  mountpoint -q -- "$1" || { say 'the task folder is not shared with the virtual machine'; exit 125; }
${firewallCheck}  if [ "$4" = on ]; then
    exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc -- "$0" --inner "$1" "$2" "$3" on "\${@:5}"
  fi
  exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --net -- "$0" --inner "$1" "$2" "$3" off "\${@:5}"
fi
shift
share=$1 c=$2 m=$3 net=$4 tag=$5
# What is left: the private paths (each after a /), for private_guard, and the submodule paths,
# for git_guard.
shift 5
priv=() subs=()
for a in "$@"; do case "$a" in /*) priv+=("\${a#/}") ;; *) subs+=("$a") ;; esac; done
# Root, PID 1 of this command's own namespaces. The command runs as the owner of the task folder.
key=\${share##*/}
case "$key" in ''|.*|*[!a-z0-9._-]*) say 'that is not a task folder'; exit 125 ;; esac
# The command user (PROVISION made it with the uid that owns the shares on the host side: Lima's
# user, WSL's 1000). Never the share's owner as the guest reports it: Apple's virtiofs (Lima, vz)
# shows every file as owned by whoever asks (root sees root), so that says nothing.
uid=$(id -u cowork 2>/dev/null) gid=$(id -g cowork 2>/dev/null)
[[ "$uid" =~ ^[1-9][0-9]*$ ]] && [[ "$gid" =~ ^[1-9][0-9]*$ ]] || { say 'the command user of the virtual machine is missing or is root; stop the virtual machine and try again'; exit 125; }
install -d -m 0700 ${STATE_DIR}/tasks || exit 125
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
      while IFS= read -r -d '' p; do
        umount -l -- "$p" 2>/dev/null
        if [ -d "$p" ] && [ ! -L "$p" ]; then rmdir -- "$p" 2>/dev/null
        elif [ -f "$p" ] && [ ! -L "$p" ] && [ ! -s "$p" ]; then rm -f -- "$p"
        fi
      done <"$madefile"
      rm -f -- "$madefile"
    fi
  fi
  rm -rf --one-file-system -- "$work"
  exit "$r"
}
trap finish EXIT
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
# Every other folder the command user could write in outside its task folder, home and /tmp
# (world-writable, or its own, or its group's): fresh too, or tasks could leave things there
# for each other (the real Mac had /run/screen, /run/cloud-init/tmp and Lima's
# /run/host-services, which belongs to Lima's user and so to the command's uid).
timeout -s KILL ${SWEEP_SECONDS} find ${SWEEP_ROOTS.join(' ')} -xdev \\( ${SWEEP_SKIP.map((dir) => `-path ${dir}`).join(' -o ')} \\) -prune -o -type d \\( -perm -0002 -o -user "$uid" -o \\( -group "$gid" -perm -0020 \\) \\) -print0 -prune >"$work/writable" 2>/dev/null || refuse 'the folders a command could write in could not be listed'
n=0
while IFS= read -r -d '' d; do
  n=$((n + 1))
  [ "$n" -le ${SWEEP_LIMIT} ] || refuse 'the virtual machine has too many folders a command could write in'
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  mount -t tmpfs -o mode=1777,nosuid,nodev,size=64m scalemax-fresh "$d" || refuse "$d could not be made fresh"
done <"$work/writable"
if [ "$net" = off ]; then
  # A sysfs of this network namespace: the one the machine mounted at boot still lists the
  # machine's own interfaces (eth0, its address) under /sys/class/net.
  mount -t sysfs -o nosuid,nodev,noexec scalemax-sys /sys || refuse '/sys could not be made for a command without network'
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
  timeout -s KILL 10 find -H "\${dirs[@]}" -type s -print0 >"$work/sockets" 2>/dev/null || refuse 'the sockets of the virtual machine could not be listed'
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
run=(setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --
  env -i HOME=/home/cowork USER=cowork LOGNAME=cowork SHELL=/bin/bash TERM="$term" LANG=C.UTF-8 TMPDIR=/tmp
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin)
f=$(mktemp -u ${STATE_DIR}/in.XXXXXXXX) && mkfifo -m 600 "$f" || exit 125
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

/**
 * The boot-time set-up, as root. `driver` 'lima' (the command uid is Lima's user's, who owns the
 * shared folders) or 'wsl' (uid 1000, which drvfs gives the shared folders).
 */
function provisionScript({ driver = 'lima' } = {}) {
  if (!DRIVERS.includes(driver)) throw new TypeError('Unknown driver.');
  const runner = runnerScript(driver);
  if (runner.split('\n').includes('SCALEMAX_RUN_EOF')) throw new Error('RUNNER holds its own delimiter.');
  const uidLine = driver === 'wsl'
    ? 'uid=1000; gid=1000'
    // Lima's user, by the template variable Lima fills in (Lima 2 warns about scripts that read
    // its LIMA_CIDATA_* variables, and the old fallback, the first uid >= 500, was systemd-network
    // on Ubuntu 24.04). A name that is not a plain user name stops the set-up.
    : `u='{{.User}}'; [[ "$u" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo 'scalemax: no user for commands' >&2; exit 1; }; uid=$(id -u "$u"); gid=$(id -g "$u")`;
  return `#!/bin/bash
# Written by ScaleMax IDE (lib/vm/guest.cjs). Runs as root at every boot.
set -eu
export SCALEMAX_DRIVER=${driver}
install -d -m 0700 -o root -g root ${STATE_DIR}
rm -f ${STATE_DIR}/ready ${STATE_DIR}/firewall
rm -rf ${STATE_DIR}/tasks
${uidLine}
[[ "$uid" =~ ^[1-9][0-9]*$ ]] && [[ "$gid" =~ ^[1-9][0-9]*$ ]] || { echo 'scalemax: no user for commands' >&2; exit 1; }
# The command user: not in sudo, admin or any other group that grants more.
getent group cowork >/dev/null || groupadd --non-unique --gid "$gid" cowork
getent passwd cowork >/dev/null || useradd --non-unique --uid "$uid" --gid "$gid" --no-create-home --home-dir /home/cowork --shell /bin/bash cowork
# Made at an earlier boot with other ids (a changed Lima user): the ids now.
[ "$(id -u cowork)" = "$uid" ] && [ "$(id -g cowork)" = "$gid" ] || { groupmod --non-unique --gid "$gid" cowork; usermod --non-unique --uid "$uid" --gid "$gid" cowork; }
for g in sudo admin wheel adm lxd docker kvm libvirt; do gpasswd -d cowork "$g" >/dev/null 2>&1 || true; done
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
  TASK_DAYS, TASKS_CAP_KB, runnerScript, provisionScript, runArgs, taskDirs, submodulePath,
};
