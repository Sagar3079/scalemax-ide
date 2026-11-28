'use strict';
// What runs inside the Cowork virtual machine, as generated text (both drivers use it):
//
//   PROVISION (root, at every boot of the machine): makes the command user "cowork" (no sudo, in
//     no admin group), its home, the per-command wrapper RUNNER at RUN_PATH, and the firewall
//     that keeps commands away from this computer's own services (the host gateway; DNS stays).
//   RUNNER (started as root for every command: sudo -n from Lima's user, wsl.exe -u root): puts
//     the command in mount and PID namespaces of its own (and a network namespace with only
//     loopback when the network is off), where only that task's folder is visible under the mount
//     root, its Git folders and .scalemax/settings.json are read-only, other users' homes and
//     session buses are hidden, and then drops to the folder owner's uid with no groups,
//     no_new_privs and no capabilities, so sudo, su, pkexec and mount cannot give it root. The
//     command is PID 1's child: when it ends, or the host side goes (Stop, a time limit, quit),
//     everything it started in the namespace ends too (a terminal's session included).
//
// The command itself only ever travels as one argument; nothing here pastes it into a script.
const { VmError, MAX_GIT_MOUNTS } = require('./common.cjs');

const RUN_PATH = '/usr/local/libexec/scalemax-run';
const STATE_DIR = '/run/scalemax';
const COWORK_HOME = '/var/lib/scalemax/home';
// Directories hidden in every command's namespace (empty file systems over them).
const HIDDEN = Object.freeze(['/home', '/root', '/run/user', '/run/dbus']);
const MODES = Object.freeze(['pipe', 'closed', 'tty']);

const RUNNER = `#!/bin/bash
# Installed by ScaleMax IDE (lib/vm/guest.cjs) at every boot. Runs one Cowork command.
# Usage (as root): scalemax-run <task folder> <command> <pipe|closed|tty> <on|off> [read-only path...]
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
say() { printf '[ScaleMax: %s]\\n' "$1" >&2; }
if [ "\${1:-}" != --inner ]; then
  [ "$(id -u)" = 0 ] || { say 'the command wrapper must start as root'; exit 125; }
  [ $# -ge 4 ] || { say 'the command wrapper was called wrongly'; exit 125; }
  case "$1" in /mnt/scalemax/*/*|*..*) say 'that is not a task folder'; exit 125 ;; /mnt/scalemax/?*) ;; *) say 'that is not a task folder'; exit 125 ;; esac
  [ -e ${STATE_DIR}/ready ] || { say 'the virtual machine is not prepared; stop it and try again'; exit 125; }
  mountpoint -q -- "$1" || { say 'the task folder is not shared with the virtual machine'; exit 125; }
  net=$4
  if [ "$net" = on ] && [ ! -e ${STATE_DIR}/firewall ]; then
    net=off
    say 'the firewall that keeps commands away from this computer is not active, so this command runs without network'
  fi
  if [ "$net" = on ]; then
    exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc -- "$0" --inner "$1" "$2" "$3" on "\${@:5}"
  fi
  exec unshare --mount --propagation private --pid --fork --kill-child --mount-proc --net -- "$0" --inner "$1" "$2" "$3" off "\${@:5}"
fi
shift
share=$1 c=$2 m=$3 net=$4
shift 4
# Root, PID 1 of this command's own namespaces. The command runs as the owner of the task folder.
uid=$(stat -c %u -- "$share") gid=$(stat -c %g -- "$share")
[ -n "$uid" ] && [ "$uid" != 0 ] || { say 'the task folder belongs to root'; exit 125; }
# Only this task's folder under /mnt/scalemax: the other tasks' folders are hidden.
own=$(mktemp -d ${STATE_DIR}/own.XXXXXXXX) || exit 125
mount --bind -- "$share" "$own" || exit 125
mount -t tmpfs -o mode=0755,size=1m scalemax-tasks /mnt/scalemax || exit 125
mkdir -p -- "$share" && mount --move -- "$own" "$share" || exit 125
rmdir -- "$own" 2>/dev/null
# Other users' homes (start files a login shell would run), root's, session buses.
for d in ${HIDDEN.join(' ')}; do
  [ -d "$d" ] && { mount -t tmpfs -o mode=0755,size=1m scalemax-hidden "$d" || exit 125; }
done
mkdir -p /home/cowork && mount --bind -- ${COWORK_HOME} /home/cowork || exit 125
# Read-only: what makes Git or ScaleMax run code on this computer later.
protect() {
  r=$(realpath -e -- "$share/$1" 2>/dev/null) || return 0
  case "$r" in "$share"|"$share"/*) ;; *) return 0 ;; esac
  mount --bind -- "$r" "$r" && mount -o remount,bind,ro -- "$r" || { say "$1 could not be made read-only, so the command did not run"; exit 125; }
}
protect .git
protect .scalemax/settings.json
for rel in "$@"; do
  case "$rel" in ''|/*|..|../*|*/..|*/../*) continue ;; esac
  protect "$rel"
done
[ "$net" = on ] || ip link set lo up 2>/dev/null
cd -- "$share" || exit 125
term=dumb
[ "$m" = tty ] && term=xterm-256color
run=(setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --
  env -i HOME=/home/cowork USER=cowork LOGNAME=cowork SHELL=/bin/bash TERM="$term" LANG=C.UTF-8
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin)
f=$(mktemp -u ${STATE_DIR}/in.XXXXXXXX) && mkfifo -m 600 "$f" || exit 125
case "$m" in
  tty) "\${run[@]}" script -q -e -c "stty cols 120 rows 40 2>/dev/null; $c" /dev/null <"$f" & ;;
  pipe) "\${run[@]}" /bin/bash -c "$c" <"$f" & ;;
  *) "\${run[@]}" /bin/bash -c "$c" </dev/null & ;;
esac
p=$!
# The connection to the host: when it closes, the command is stopped.
{ if [ "$m" = closed ]; then cat >/dev/null; else cat >"$f"; fi; } 2>/dev/null &
w=$!
wait -n -p done "$p" "$w"
s=$?
rm -f -- "$f"
if [ "\${done:-}" != "$p" ]; then
  kill -TERM -1 2>/dev/null
  sleep 2
  exit 143
fi
# PID 1 ends here: whatever the command left running in this namespace ends with it.
exit $s
`;

// The firewall for commands with network: new connections from the command user to the host
// gateway (this computer: its localhost services) are dropped, DNS to it stays, replies to
// connections into the machine (Lima's own SSH) stay.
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
  iptables -N SCALEMAX 2>/dev/null || iptables -F SCALEMAX
  iptables -C OUTPUT -j SCALEMAX 2>/dev/null || iptables -I OUTPUT 1 -j SCALEMAX
  iptables -A SCALEMAX -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -A SCALEMAX -m owner ! --uid-owner "$uid" -j RETURN
  for h in $hosts; do
    iptables -A SCALEMAX -d "$h" -p udp --dport 53 -j RETURN
    iptables -A SCALEMAX -d "$h" -p tcp --dport 53 -j RETURN
    iptables -A SCALEMAX -d "$h" -j DROP
  done
  ok=1
fi
if [ -n "$ok" ]; then touch ${STATE_DIR}/firewall; else echo 'scalemax: no firewall; commands will run without network' >&2; fi`;

/**
 * The boot-time set-up, as root. `driver` 'lima' (the command uid is Lima's user's, who owns the
 * shared folders) or 'wsl' (uid 1000, which drvfs gives the shared folders).
 */
function provisionScript({ driver = 'lima' } = {}) {
  if (driver !== 'lima' && driver !== 'wsl') throw new TypeError('Unknown driver.');
  if (RUNNER.split('\n').includes('SCALEMAX_RUN_EOF')) throw new Error('RUNNER holds its own delimiter.');
  const uidLine = driver === 'wsl'
    ? 'uid=1000; gid=1000'
    : 'u=${LIMA_CIDATA_USER:-}; [ -n "$u" ] || u=$(getent passwd | awk -F: \'$3 >= 500 && $3 < 60000 { print $1; exit }\'); uid=$(id -u "$u"); gid=$(id -g "$u")';
  return `#!/bin/bash
# Written by ScaleMax IDE (lib/vm/guest.cjs). Runs as root at every boot.
set -eu
export SCALEMAX_DRIVER=${driver}
install -d -m 0700 -o root -g root ${STATE_DIR}
rm -f ${STATE_DIR}/ready ${STATE_DIR}/firewall
${uidLine}
[ -n "$uid" ] && [ "$uid" != 0 ] || { echo 'scalemax: no user for commands' >&2; exit 1; }
# The command user: not in sudo, admin or any other group that grants more.
getent group cowork >/dev/null || groupadd --non-unique --gid "$gid" cowork
getent passwd cowork >/dev/null || useradd --non-unique --uid "$uid" --gid "$gid" --no-create-home --home-dir /home/cowork --shell /bin/bash cowork
for g in sudo admin wheel adm lxd docker kvm libvirt; do gpasswd -d cowork "$g" >/dev/null 2>&1 || true; done
rm -f /etc/sudoers.d/cowork
install -d -m 0755 /var/lib/scalemax /usr/local/libexec /mnt/scalemax
install -d -m 0700 -o "$uid" -g "$gid" ${COWORK_HOME}
cat > ${RUN_PATH}.new <<'SCALEMAX_RUN_EOF'
${RUNNER}SCALEMAX_RUN_EOF
chown root:root ${RUN_PATH}.new
chmod 0755 ${RUN_PATH}.new
mv -f ${RUN_PATH}.new ${RUN_PATH}
set +e
${FIREWALL}
touch ${STATE_DIR}/ready
`;
}

/** A path inside the task folder to keep read-only ('a/b/.git'), or null when it is not one. */
function protectedPath(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 512 || /[\x00-\x1f\x7f\\]/.test(relative)) return null;
  if (relative.startsWith('/') || relative.split('/').some((part) => part === '..' || part === '')) return null;
  return relative;
}

/**
 * The guest argv that runs `command` for the task folder `share` (/mnt/scalemax/<name>), from
 * RUN_PATH on: the folder, the command (one argument), the input mode, the network, and the Git
 * folders found in it (relative) to keep read-only.
 */
function runArgs({ share, command, mode = 'closed', network = true, protect = [] }) {
  if (typeof share !== 'string' || !/^\/mnt\/scalemax\/[a-z0-9._-]+$/.test(share) || share.includes('..')) throw new VmError('The command has no shared folder.', 'VM_BAD_FOLDER');
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new VmError('Give a command line.', 'INVALID_COMMAND');
  if (!MODES.includes(mode)) throw new VmError('Unknown input mode.', 'INVALID_COMMAND');
  const paths = [...new Set((protect || []).map(protectedPath).filter(Boolean))];
  if (paths.length > MAX_GIT_MOUNTS) throw new VmError(`This folder holds more than ${MAX_GIT_MOUNTS} Git repositories, too many to protect in the virtual machine. Open a smaller folder, or turn off "Run commands in a virtual machine".`, 'VM_TOO_MANY_GIT');
  return [RUN_PATH, share, command, mode, network ? 'on' : 'off', ...paths];
}

module.exports = { RUNNER, FIREWALL, RUN_PATH, STATE_DIR, COWORK_HOME, HIDDEN, provisionScript, protectedPath, runArgs };
