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
//     are read-only (or empty read-only placeholders where they do not exist yet), other users'
//     homes and session buses are hidden, and then drops to the folder owner's uid with no
//     groups, no_new_privs and no capabilities, so sudo, su, pkexec and mount cannot give it root.
//     The command is PID 1's child: when it ends, or the host side goes (Stop, a time limit,
//     quit), everything it started in the namespace ends too (a terminal's session included).
//
// The command itself only ever travels as one argument; nothing here pastes it into a script.
const { VmError } = require('./common.cjs');

const RUN_PATH = '/usr/local/libexec/scalemax-run';
const STATE_DIR = '/run/scalemax';
// Per task (per task folder): its own home and /tmp, kept between that task's commands. Root
// only (0700), so a command reaches its own through the bind mounts and never another task's.
const TASKS_DIR = '/var/lib/scalemax/tasks';
// Round 1's home, shared by every task: removed at boot.
const OLD_HOME = '/var/lib/scalemax/home';
// Directories hidden in every command's namespace (empty file systems over them).
const HIDDEN = Object.freeze(['/home', '/root', '/run/user', '/run/dbus']);
// WSL also: its interop sockets (the way to start Windows programs), the folder every WSL
// distribution shares, and WSLg's display and sound sockets (the Windows desktop).
const WSL_HIDDEN = Object.freeze(['/run/WSL', '/mnt/wsl', '/mnt/wslg']);
// Fresh and empty for every command: shared memory and the other places every user may write.
const FRESH = Object.freeze(['/dev/shm', '/var/tmp', '/run/lock', '/var/crash']);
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

/** The task's own folders in the guest, from its share (/mnt/scalemax/<name>-<hash>, host-made). */
function taskDirs(share) {
  if (typeof share !== 'string' || !/^\/mnt\/scalemax\/[a-z0-9._-]+$/.test(share) || share.includes('..')) throw new VmError('The command has no shared folder.', 'VM_BAD_FOLDER');
  const key = share.slice('/mnt/scalemax/'.length);
  if (key.startsWith('.')) throw new VmError('The command has no shared folder.', 'VM_BAD_FOLDER');
  return { key, home: `${TASKS_DIR}/${key}/home`, tmp: `${TASKS_DIR}/${key}/tmp` };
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
inside_dir() {
  R=$(realpath -e -- "$1" 2>/dev/null) || refuse "$2 names a Git folder that is not in this task's folder"
  [ "$R" = "$(realpath -m -s -- "$1" 2>/dev/null)" ] || refuse "$2 names its Git folder through a link"
  case "$R" in "$share"/*) ;; *) refuse "$2 names a Git folder outside this task's folder" ;; esac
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
# An empty read-only placeholder over a path that did not exist ($2: d or f).
place() {
  local rel=\${1#"$share"/} made=1
  if [ "$2" = d ]; then mkdir -m 0755 -- "$1" 2>/dev/null || made=; else ( set -C; : >"$1" ) 2>/dev/null || made=; fi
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
  local n=0 g st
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
ro_mounted() {
  local o
  [ "$(realpath -e -- "$1" 2>/dev/null)" = "$1" ] || return 1
  o=$(findmnt -rn -o VFS-OPTIONS "-$2" "$1" 2>/dev/null | tail -n 1)
  case ",$o," in *,ro,*) return 0 ;; esac
  return 1
}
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
# Usage (as root): scalemax-run <task folder> <command> <pipe|closed|tty> <on|off>
set -u
umask 022
PATH=/usr/sbin:/usr/bin:/sbin:/bin
say() { printf '[ScaleMax: %s]\\n' "$1" >&2; }
refuse() { say "$1, so the command did not run"; exit 125; }
if [ "\${1:-}" != --inner ]; then
  [ "$(id -u)" = 0 ] || { say 'the command wrapper must start as root'; exit 125; }
  [ $# -eq 4 ] || { say 'the command wrapper was called wrongly'; exit 125; }
  case "$1" in /mnt/scalemax/*/*|*..*) say 'that is not a task folder'; exit 125 ;; /mnt/scalemax/?*) ;; *) say 'that is not a task folder'; exit 125 ;; esac
  case "$4" in on|off) ;; *) say 'the command wrapper was called wrongly'; exit 125 ;; esac
  [ -e ${STATE_DIR}/ready ] || { say 'the virtual machine is not prepared; stop it and try again'; exit 125; }
  mountpoint -q -- "$1" || { say 'the task folder is not shared with the virtual machine'; exit 125; }
${firewallCheck}  if [ "$4" = on ]; then
    exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc -- "$0" --inner "$1" "$2" "$3" on
  fi
  exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --ipc --net -- "$0" --inner "$1" "$2" "$3" off
fi
shift
share=$1 c=$2 m=$3 net=$4
# Root, PID 1 of this command's own namespaces. The command runs as the owner of the task folder.
key=\${share##*/}
case "$key" in ''|.*|*[!a-z0-9._-]*) say 'that is not a task folder'; exit 125 ;; esac
uid=$(stat -c %u -- "$share") gid=$(stat -c %g -- "$share")
[ -n "$uid" ] && [ "$uid" != 0 ] || { say 'the task folder belongs to root'; exit 125; }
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
mount -t tmpfs -o mode=0755,size=1m scalemax-tasks /mnt/scalemax || exit 125
mkdir -p -- "$share" && mount --move -- "$own" "$share" || exit 125
rmdir -- "$own" 2>/dev/null
${keepResolv}# Other users' homes (start files a login shell would run), root's, session buses${wsl ? ', WSL\'s interop and shared folders' : ''}.
for d in ${hidden.join(' ')}; do
  [ -d "$d" ] && { mount -t tmpfs -o mode=0755,size=1m scalemax-hidden "$d" || exit 125; }
done
${restoreResolv}# The task's own home and /tmp, kept between its commands; never another task's.
home=${TASKS_DIR}/$key/home tmp=${TASKS_DIR}/$key/tmp
install -d -m 0700 -o root -g root ${TASKS_DIR} "${TASKS_DIR}/$key" || exit 125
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
  timeout -s KILL 10 find -H "\${dirs[@]}" -type s -print0 >"$work/sockets" 2>/dev/null || refuse 'the sockets of the virtual machine could not be listed'
  n=0
  while IFS= read -r -d '' s; do
    n=$((n + 1))
    [ "$n" -le ${SOCKET_LIMIT} ] || refuse 'the virtual machine has too many sockets to hide'
    [ -S "$s" ] && [ ! -L "$s" ] || continue
    mount --bind -- "$work/empty.f" "$s" || refuse "$s could not be hidden"
  done <"$work/sockets"
fi
${MOUNT_HELPERS}${GIT_GUARD}git_guard
settings_guard
verify_ro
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
# The connection to the host: when it closes, the command is stopped.
{ if [ "$m" = closed ]; then cat >/dev/null; else cat >"$f"; fi; } 2>/dev/null 9>&- &
w=$!
wait -n -p done "$p" "$w"
s=$?
rm -f -- "$f"
if [ "\${done:-}" != "$p" ]; then
  kill -TERM -1 2>/dev/null
  sleep 2
  exit 143
fi
# PID 1 ends here: whatever the command left running in this namespace ends with it (finish).
exit $s
`;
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
    : 'u=${LIMA_CIDATA_USER:-}; [ -n "$u" ] || u=$(getent passwd | awk -F: \'$3 >= 500 && $3 < 60000 { print $1; exit }\'); uid=$(id -u "$u"); gid=$(id -g "$u")';
  return `#!/bin/bash
# Written by ScaleMax IDE (lib/vm/guest.cjs). Runs as root at every boot.
set -eu
export SCALEMAX_DRIVER=${driver}
install -d -m 0700 -o root -g root ${STATE_DIR}
rm -f ${STATE_DIR}/ready ${STATE_DIR}/firewall
rm -rf ${STATE_DIR}/tasks
${uidLine}
[ -n "$uid" ] && [ "$uid" != 0 ] || { echo 'scalemax: no user for commands' >&2; exit 1; }
# The command user: not in sudo, admin or any other group that grants more.
getent group cowork >/dev/null || groupadd --non-unique --gid "$gid" cowork
getent passwd cowork >/dev/null || useradd --non-unique --uid "$uid" --gid "$gid" --no-create-home --home-dir /home/cowork --shell /bin/bash cowork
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
${driver === 'wsl' ? NO_FIREWALL : FIREWALL}
touch ${STATE_DIR}/ready
`;
}

/**
 * The guest argv that runs `command` for the task folder `share` (/mnt/scalemax/<name>), from
 * RUN_PATH on: the folder, the command (one argument), the input mode and the network. What to
 * keep read-only is found in the guest itself (GIT_GUARD), never taken from here.
 */
function runArgs({ share, command, mode = 'closed', network = true }) {
  taskDirs(share);
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new VmError('Give a command line.', 'INVALID_COMMAND');
  if (!MODES.includes(mode)) throw new VmError('Unknown input mode.', 'INVALID_COMMAND');
  return [RUN_PATH, share, command, mode, network ? 'on' : 'off'];
}

module.exports = {
  RUNNER, FIREWALL, NO_FIREWALL, GIT_GUARD, MOUNT_HELPERS, RUN_PATH, STATE_DIR, TASKS_DIR, HIDDEN, WSL_HIDDEN, FRESH,
  OFFLINE_DIRS, OFFLINE_SOCKETS, RUN_DIRS, GIT_SECONDS, GIT_LIMIT,
  runnerScript, provisionScript, runArgs, taskDirs,
};
