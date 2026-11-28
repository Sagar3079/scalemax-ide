'use strict';
// The macOS sandbox (Seatbelt, /usr/bin/sandbox-exec) for commands the model runs, like the
// sandboxes of other coding agents. Inside it a command can:
//   - read everything except credential stores (~/.ssh, ~/.aws, ~/.gnupg, keychains, …) and
//     ScaleMax's own data;
//   - change files only in the project folder, the temporary folders and the package and build
//     caches (npm, pip, cargo, go, gradle, Xcode DerivedData, …), never the hooks or config of
//     a Git folder in the project (nor its commondir, which points git at other hooks and
//     config), nor a .git entry itself (they run code later, outside the sandbox). Commits,
//     branches and stashes work; deleting project files, .git's history included, is not
//     prevented. A task's own worktree (lib/git-flow.cjs) keeps its history in the main
//     checkout's Git folder, which commands there cannot write at all (see linkedGitDirs);
//   - use the network, or with the network off only this computer (localhost, local sockets),
//     so a dev server and its tests still work.
// Paths go in as parameters (-D NAME=value), never pasted into the profile text, so no folder
// name can change the rules.
// Linux has the same policy on bubblewrap (bwrap; linuxArgs below, after the macOS profile).
// Elsewhere (Windows), and on a Linux where bwrap cannot start, `available()` is false and every
// command asks first.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
// Shell commands the model runs must not become a back door into desktop control: the app has
// separate, permissioned computer tools for that. This does not prevent building or running
// project code (Node, compilers, test runners and the terminal wrapper stay available).
const DESKTOP_COMMANDS = [
  '/usr/bin/osascript', '/usr/bin/open', '/usr/bin/automator', '/usr/bin/shortcuts',
  '/bin/launchctl', '/usr/bin/killall', '/usr/bin/pkill', '/bin/kill',
  '/usr/bin/pbpaste', '/usr/bin/pbcopy', '/usr/sbin/screencapture',
];
// A copy of one of those programs (or a script calling the same system service) would get
// around a list of paths, so the services themselves are closed: Apple events (scripting other
// apps) and the pasteboard (the clipboard, where passwords end up).
const DESKTOP_SERVICES = ['com.apple.coreservices.appleevents', 'com.apple.pasteboard.1'];
// Local sockets that hand out more than a command should have: the Docker daemon runs containers
// that can mount any folder of this computer, so a command could leave the sandbox through it.
const DAEMON_SOCKETS = ['/private/var/run/docker.sock'];
const HOME_DAEMON_SOCKETS = ['.docker/run', '.colima', '.orbstack/run', '.rd', '.lima'];
// Folders under the home folder that commands may change: caches of package managers and
// build tools. Installing programs (~/.cargo/bin, ~/.local/bin, Homebrew) is not among them.
const HOME_CACHES = [
  '.npm', '.cache', '.node-gyp', '.yarn/berry', '.pnpm-store', '.bun/install/cache', '.cargo', 'go/pkg',
  '.gradle', '.m2', '.nuget/packages', '.cocoapods/repos', '.composer/cache', '.bundle/cache', '.expo',
  '.android/cache', 'Library/Caches', 'Library/pnpm/store', 'Library/Developer/Xcode/DerivedData',
  'Library/org.swift.swiftpm', 'Library/Logs',
];
// Inside the allowed caches, what runs code later, outside the sandbox: installed programs, and
// the configuration and init scripts the build tools read on every run. Changing those needs the
// user's OK (leave the sandbox). The package caches themselves stay writable (npx, uv run and
// every install need them), so what they hold is only as trusted as the commands that filled them.
const HOME_INSTALLS = [
  '.cargo/bin', '.cargo/env', 'go/bin',
  '.cargo/config', '.cargo/config.toml', '.cargo/credentials', '.cargo/credentials.toml',
  '.gradle/init.d', '.gradle/init.gradle', '.gradle/init.gradle.kts', '.gradle/gradle.properties',
  '.m2/settings.xml', '.m2/settings-security.xml', '.m2/extensions.xml',
];
// Credential stores and private data under the home folder that commands may not even read:
// keys and tokens, shell histories (commands typed with passwords in them), other AI tools'
// sign-ins, browsers (cookies and saved sessions), mail and messages, password managers.
const HOME_SECRETS = [
  '.ssh', '.aws', '.gnupg', '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh', '.config/gcloud',
  '.azure', '.kube', '.pypirc', '.vault-token', '.password-store', '.terraform.d/credentials.tfrc.json', 'Library/Keychains',
  '.docker/config.json', '.pgpass', '.boto', '.s3cfg', '.config/op', '.config/github-copilot', '.config/hub',
  '.cargo/credentials', '.cargo/credentials.toml',
  '.zsh_history', '.bash_history', '.zhistory', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.sqlite_history',
  '.codex', '.claude', '.claude.json', '.gemini',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge', 'Library/Application Support/Arc', 'Library/Safari', 'Library/Cookies',
  'Library/Mail', 'Library/Messages', 'Library/Group Containers/2BUA8C4S2C.com.1password',
];

// SBPL: every path comes from a parameter. The last matching rule wins, so the denials come last.
// `linkedWorktree`: the project is a linked worktree (GITDIR and WORKTREE_GITDIR are given).
// `projectInAppData`: the project is a task worktree ScaleMax keeps in <APPDATA>/worktrees.
function profile({ network = true, linkedWorktree = false, projectInAppData = false } = {}) {
  const home = (relative) => `(subpath (string-append (param "HOME") "/${relative}"))`;
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    '  (subpath (param "PROJECT"))',
    '  (subpath "/private/tmp")',
    '  (subpath "/private/var/folders")',
    '  (subpath "/dev")',
    ...HOME_CACHES.map((relative) => `  ${home(relative)}`),
    ')',
    '(deny file-write*',
    ...HOME_INSTALLS.map((relative) => `  ${home(relative)}`),
    ')',
    // Code in these runs later, outside the sandbox: git runs hooks, and its config can run
    // programs. That goes for every Git folder in the project (nested repositories, submodules,
    // linked worktrees' folders), and no .git entry can be made, moved or replaced (a .git file can
    // send git anywhere). commondir sends git to another folder's config and hooks, and
    // config.worktree is config too.
    '(deny file-write*',
    '  (subpath (string-append (param "PROJECT") "/.git/hooks"))',
    '  (literal (string-append (param "PROJECT") "/.git/config"))',
    '  (literal (string-append (param "PROJECT") "/.git/config.worktree"))',
    '  (literal (string-append (param "PROJECT") "/.git/commondir"))',
    '  (literal (string-append (param "PROJECT") "/.git"))',
    '  (require-all (subpath (param "PROJECT")) (regex #"/\\.git$"))',
    '  (require-all (subpath (param "PROJECT")) (regex #"/\\.git(/(modules|worktrees)/.+)?/(hooks(/.*)?|config|config\\.worktree|commondir)$"))',
    // ScaleMax's own hooks (lib/hooks.cjs) run commands outside the sandbox, so their settings
    // file is not the model's to write either (a changed one waits for the user's approval anyway).
    '  (literal (string-append (param "PROJECT") "/.scalemax/settings.json")))',
    // A linked worktree's .git file sends git to <main>/.git/worktrees/<name> (WORKTREE_GITDIR),
    // whose commondir sends it on to <main>/.git (GITDIR): the hooks and config of the main
    // checkout, which run there later, outside the sandbox, whenever the user works in it. Both
    // are outside the project, so writes there are refused anyway; these rules keep it so when
    // the main checkout sits somewhere writable (a temporary folder) and say it outright. The
    // whole Git folder is closed, not only hooks and config: it is another checkout's history,
    // and the admin folder's commondir and gitdir decide where git goes. So in a worktree a
    // sandboxed command can read history but not commit; the user's Commit button (outside the
    // sandbox, with their identity) or a command with sandbox: false (asked each time) can.
    ...(linkedWorktree ? [
      '(deny file-write*',
      '  (subpath (param "GITDIR"))',
      '  (subpath (param "WORKTREE_GITDIR")))',
    ] : []),
    '(deny file-read* file-write*',
    ...HOME_SECRETS.map((relative) => `  ${home(relative)}`),
    // A task worktree lives in ScaleMax's data (<APPDATA>/worktrees/<repo>-<task>): that one
    // folder stays open to its own commands; the rest of the data, other worktrees included,
    // stays closed.
    projectInAppData
      ? '  (require-all (subpath (param "APPDATA")) (require-not (subpath (param "PROJECT")))))'
      : '  (subpath (param "APPDATA")))',
    // Newer Git looks up every folder above a worktree when it resolves its path ("Invalid path
    // … Operation not permitted" otherwise). Above a task worktree are the data folder and its
    // worktrees folder: those two may be looked up (their metadata), never listed or read.
    ...(projectInAppData ? [
      '(allow file-read-metadata',
      '  (literal (param "APPDATA"))',
      '  (literal (string-append (param "APPDATA") "/worktrees")))',
    ] : []),
    // No desktop automation, application launching, service registration or signalling other
    // processes from a shell command. Those operations need their own explicit user approval.
    '(deny process-exec',
    ...DESKTOP_COMMANDS.map((command) => `  (literal "${command}")`),
    ')',
    '(deny mach-lookup',
    ...DESKTOP_SERVICES.map((service) => `  (global-name "${service}")`),
    ')',
    // A command may still signal what it started itself (kill $!, a test runner ending its
    // workers, a watcher restarting a server): same-sandbox is this sandbox only, not another
    // command's nor anything outside.
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    ...(network ? [] : [
      '(deny network-outbound)',
      '(allow network-outbound (remote unix-socket))',
      '(allow network-outbound (remote ip "localhost:*"))',
      // mDNSResponder is a local socket that performs public DNS for its caller. Without this
      // final denial, network-off commands can disclose arbitrary host names through it.
      '(deny network-outbound (literal "/private/var/run/mDNSResponder"))',
    ]),
    // Last, so no allowance above reopens them: the container daemons' sockets.
    '(deny network-outbound',
    ...DAEMON_SOCKETS.map((socket) => `  (literal "${socket}")`),
    ...HOME_DAEMON_SOCKETS.map((relative) => `  ${home(relative)}`),
    ')',
  ].join('\n');
}

/**
 * The Git folders of a linked worktree: `<project>/.git` is a file "gitdir: <admin>", where
 * <admin> is <main>/.git/worktrees/<name> and its commondir names <main>/.git. Null for any other
 * folder (a submodule's .git file has no commondir). Read only to add denials, so a made-up
 * pointer can only take rights away, never give any.
 * @returns {{ common: string, admin: string } | null}
 */
function linkedGitDirs(project) {
  try {
    const marker = path.join(project, '.git');
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.size > 4096) return null;
    const match = /^gitdir: (.+?)\s*$/m.exec(fs.readFileSync(marker, 'utf8'));
    if (!match || match[1].includes('\0')) return null;
    const admin = canonical(path.resolve(project, match[1]));
    const pointer = fs.readFileSync(path.join(admin, 'commondir'), 'utf8').trim();
    if (!pointer || pointer.includes('\0')) return null;
    return { common: canonical(path.resolve(admin, pointer)), admin };
  } catch {
    return null;
  }
}

function checkPaths(values) {
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) throw new TypeError(`The sandbox needs an absolute ${name} path.`);
  }
}

/**
 * The program and arguments that run `argv` in the sandbox for `project`: Seatbelt on macOS,
 * bubblewrap on Linux.
 * @param {{ project: string, network?: boolean, home?: string, appData: string, platform?: string }} options
 */
function wrap(argv, { project, network = true, home = os.homedir(), appData, platform = process.platform, ...rest }) {
  if (platform === 'linux') return linuxWrap(argv, { project, network, home, appData, ...rest });
  checkPaths({ project, home, appData });
  // The rules match real paths (/private/var/…, not the /var/… link to it).
  const root = canonical(project);
  const data = canonical(appData);
  const linked = linkedGitDirs(root);
  const projectInAppData = root.startsWith(`${path.join(data, 'worktrees')}${path.sep}`);
  return {
    file: SANDBOX_EXEC,
    args: [
      '-D', `PROJECT=${root}`, '-D', `HOME=${canonical(home)}`, '-D', `APPDATA=${data}`,
      ...(linked ? ['-D', `GITDIR=${linked.common}`, '-D', `WORKTREE_GITDIR=${linked.admin}`] : []),
      '-p', profile({ network, linkedWorktree: Boolean(linked), projectInAppData }), ...argv,
    ],
  };
}
function canonical(value) {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return value;
  }
}

// ---- Linux: bubblewrap ------------------------------------------------------------------------
// The same policy as the profile above, made of mounts: the whole disk read-only, then the
// writable places bound over it, then what must stay closed hidden over those. Each command gets
// its own process namespace (it can signal only what it started, and sees no other process) and
// IPC namespace, and with the network off its own network namespace, where only its own localhost
// exists (so a dev server and its tests work in one command, but a command cannot reach a server
// another command started). Unlike Seatbelt, mounts match paths that exist when the command
// starts, not patterns: what is protected is found first (the Git folders below, the secrets that
// exist), and a Git folder or file made later (a new nested repository, a commondir where there
// was none) is not covered. The environment the app gives commands is already small (no DISPLAY,
// D-Bus address or SSH agent), and the sockets behind those are closed here too. With the network
// on, abstract sockets (the X server's, on some systems the session bus's) stay reachable, as they
// belong to the network namespace: the X server's cookie (~/.Xauthority) is hidden, but a server
// that lets in every program of the same user would still answer. Network off closes them too.
// The command is not put in a session of its own (--new-session): the app starts it detached, so
// it has no controlling terminal to type into, and Stop's SIGTERM still reaches its process group.
const BWRAP_PATHS = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'];
// Package and build caches commands may change. Narrower than macOS's where a tool keeps code it
// runs next to its cache (~/.cargo/bin, ~/.gradle/init.d, ~/.m2/settings.xml): a mount cannot
// refuse a file that does not exist yet, so only the cache folders themselves are opened.
const LINUX_HOME_CACHES = [
  '.npm', '.cache', '.node-gyp', '.yarn/berry', '.pnpm-store', '.local/share/pnpm/store', '.bun/install/cache',
  '.cargo/registry', '.cargo/git', 'go/pkg', '.gradle/caches', '.gradle/wrapper', '.gradle/native', '.gradle/daemon',
  '.m2/repository', '.nuget/packages', '.composer/cache', '.bundle/cache', '.expo', '.android/cache',
];
// Made before a command starts when missing (empty, private), or npm and most tools would fail on
// a read-only home folder the first time.
const LINUX_HOME_CACHES_MADE = ['.cache', '.npm'];
// macOS's list without its Library folders, plus where Linux keeps keyrings, browser profiles,
// mail, the X server's cookie and container registry sign-ins.
const LINUX_HOME_SECRETS = [
  ...HOME_SECRETS.filter((relative) => !relative.startsWith('Library/')),
  '.local/share/keyrings', '.local/share/kwalletd', '.kde/share/apps/kwallet', '.kde4/share/apps/kwallet', '.pki',
  '.Xauthority', '.ICEauthority', '.config/containers/auth.json', '.local/share/containers/auth.json',
  '.config/google-chrome', '.config/google-chrome-beta', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.config/vivaldi', '.config/opera', '.mozilla', '.thunderbird', '.var/app', '.config/1Password', '.config/Bitwarden',
  '.config/keybase', '.local/share/fish/fish_history', '.local/share/recently-used.xbel',
  '.config/Claude', '.config/Cursor/User/globalStorage', '.config/Code/User/globalStorage',
];
// Desktop control from a shell command: the sockets behind these are closed anyway; the programs
// are made unrunnable as well, as on macOS.
const LINUX_DESKTOP_COMMANDS = [
  'xdg-open', 'gio', 'gtk-launch', 'kde-open', 'kde-open5', 'kioclient', 'kioclient5', 'gnome-open', 'xdotool', 'ydotool',
  'wtype', 'wmctrl', 'xclip', 'xsel', 'wl-copy', 'wl-paste', 'dbus-send', 'gdbus', 'busctl', 'qdbus', 'notify-send',
  'gnome-screenshot', 'spectacle', 'grim', 'scrot', 'xwd', 'loginctl', 'systemd-run', 'pkexec',
];
const LINUX_BIN_DIRS = ['/usr/bin', '/bin', '/usr/local/bin', '/usr/sbin', '/sbin'];
// Container and virtual-machine daemons (a container can mount any folder of this computer) and
// snapd (installs programs).
const LINUX_DAEMON_SOCKETS = [
  '/run/docker.sock', '/var/run/docker.sock', '/run/podman/podman.sock', '/run/containerd/containerd.sock',
  '/run/crio/crio.sock', '/run/libvirt/libvirt-sock', '/var/run/libvirt/libvirt-sock', '/run/snapd.socket', '/run/snapd-snap.socket',
  '/var/lib/lxd/unix.socket', '/var/snap/lxd/common/lxd/unix.socket', '/var/lib/incus/unix.socket', '/run/incus/unix.socket',
];
const LINUX_HOME_DAEMON_SOCKETS = [...HOME_DAEMON_SOCKETS, '.docker/desktop'];
// With the network off, local sockets that look names up on the network for their caller (as
// mDNSResponder does on macOS): the system bus (systemd-resolved, Avahi), resolved's own socket,
// nscd and Avahi.
const LINUX_RESOLVER_SOCKETS = [
  '/run/dbus/system_bus_socket', '/var/run/dbus/system_bus_socket', '/run/systemd/resolve/io.systemd.Resolve',
  '/run/nscd/socket', '/var/run/nscd/socket', '/run/avahi-daemon/socket', '/var/run/avahi-daemon/socket',
];
// Sockets in /tmp for the X server and session managers (desktop control).
const LINUX_TMP_SOCKET_DIRS = ['/tmp/.X11-unix', '/tmp/.ICE-unix'];
// Git folders are looked for this deep and this many folders into a project, not in these.
const GIT_SEARCH = { depth: 6, folders: 4000, skip: new Set(['node_modules', '.venv', 'venv', '__pycache__', '.tox', '.next', '.cache']) };
// What runs code later in a Git folder, or sends git to another folder's hooks and config.
const GIT_PROTECTED = ['hooks', 'config', 'config.worktree', 'commondir'];
const GIT_ADMIN_PROTECTED = ['config.worktree', 'commondir', 'gitdir'];

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

/** The kind of `file` without following a last link: 'dir', 'file', 'other', or null. */
function kind(file, io) {
  try {
    const stat = io.lstatSync(file);
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'link' : 'other';
  } catch {
    return null;
  }
}

/** The real path of an existing `file` and its kind there, or null. */
function resolved(file, io) {
  try {
    const real = io.realpathSync.native ? io.realpathSync.native(file) : io.realpathSync(file);
    const type = kind(real, io);
    return type ? { real, type } : null;
  } catch {
    return null;
  }
}

/**
 * The Git folders in a project, for mounts that keep their hooks and config read-only:
 * { dirs } (a repository's Git folder, its submodules' under modules/), { admins } (linked
 * worktrees' folders under worktrees/), { files } (a .git file, which sends git elsewhere) and
 * { links } (a .git link, whose target is a Git folder or file under another name).
 */
function gitEntries(root, io = fs) {
  const dirs = [];
  const admins = [];
  const files = [];
  const links = [];
  const queue = [{ folder: root, depth: 0 }];
  let seen = 0;
  const addGitDir = (gitDir, nesting = 0) => {
    dirs.push(gitDir);
    if (nesting > 4) return;
    for (const name of list(path.join(gitDir, 'worktrees'), io)) admins.push(path.join(gitDir, 'worktrees', name));
    for (const name of list(path.join(gitDir, 'modules'), io)) moduleDirs(path.join(gitDir, 'modules', name), nesting + 1);
  };
  // modules/<name> is a Git folder, or (for a submodule at a/b) holds one further down.
  const moduleDirs = (folder, nesting) => {
    if (nesting > 6) return;
    if (kind(path.join(folder, 'HEAD'), io) === 'file' || kind(path.join(folder, 'config'), io) === 'file') addGitDir(folder, nesting);
    else for (const name of list(folder, io)) moduleDirs(path.join(folder, name), nesting + 1);
  };
  while (queue.length && seen < GIT_SEARCH.folders) {
    const { folder, depth } = queue.shift();
    seen += 1;
    let entries;
    try {
      entries = io.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.name === '.git') {
        if (entry.isDirectory()) addGitDir(full);
        else if (entry.isFile()) files.push(full);
        else if (entry.isSymbolicLink()) links.push(full);
      } else if (entry.isDirectory() && depth < GIT_SEARCH.depth && !GIT_SEARCH.skip.has(entry.name)) {
        queue.push({ folder: full, depth: depth + 1 });
      }
    }
  }
  return { dirs, admins, files, links };
}
function list(folder, io) {
  try {
    return io.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * bwrap's arguments for running `argv` in the sandbox for `project`, from what exists on disk now
 * (`io` is node:fs; tests pass their own folders). Missing caches in LINUX_HOME_CACHES_MADE and a
 * missing hooks folder of a Git folder in the project are made first, so they can be mounted.
 * @param {{ project: string, network?: boolean, home: string, appData: string,
 *   env?: Record<string, string|undefined>, uid?: number, io?: typeof fs }} options
 */
function linuxArgs(argv, { project, network = true, home, appData, env = process.env, uid = process.getuid?.() ?? 0, io = fs }) {
  checkPaths({ project, home, appData });
  const real = (value) => resolved(value, io)?.real || value;
  const root = real(project);
  const homeDir = real(home);
  const data = real(appData);
  const args = ['--die-with-parent', '--unshare-pid', '--unshare-ipc', ...(network ? [] : ['--unshare-net'])];
  args.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc');
  // A cache (or TMPDIR) never opens the home folder or the whole disk, as a link to / would.
  const writable = (target, { guardHome = true } = {}) => {
    const found = resolved(target, io);
    if (!found || found.type !== 'dir' || found.real === '/' || (guardHome && within(homeDir, found.real))) return;
    args.push('--bind', found.real, found.real);
  };
  const hidden = new Set();
  const hide = (target, { empty = false } = {}) => {
    const found = resolved(target, io);
    if (!found || found.real === '/' || hidden.has(found.real)) return;
    hidden.add(found.real);
    // A folder becomes an empty one; for a secret, one that cannot be listed or read (so the
    // command is told "Permission denied", as Seatbelt says "Operation not permitted"). A file or
    // socket becomes /dev/null.
    if (found.type === 'dir') {
      args.push('--tmpfs', found.real);
      if (!empty) args.push('--chmod', '0000', found.real, '--remount-ro', found.real);
    } else {
      args.push('--ro-bind', '/dev/null', found.real);
    }
  };
  const readOnly = (target) => {
    const found = resolved(target, io);
    if (found) args.push('--ro-bind', found.real, found.real);
  };

  // Writable: temporary folders, package caches, the project.
  writable('/tmp', { guardHome: false });
  writable('/var/tmp', { guardHome: false });
  if (typeof env.TMPDIR === 'string' && path.isAbsolute(env.TMPDIR)) writable(env.TMPDIR);
  for (const relative of LINUX_HOME_CACHES_MADE) {
    try { io.mkdirSync(path.join(homeDir, relative), { recursive: true, mode: 0o700 }); } catch { /* read-only home: left closed */ }
  }
  for (const relative of LINUX_HOME_CACHES) writable(path.join(homeDir, relative));
  args.push('--bind', root, root);
  // Closed: credential stores and private data, then ScaleMax's own data (a task worktree inside
  // it is opened again, alone).
  for (const relative of LINUX_HOME_SECRETS) hide(path.join(homeDir, relative));
  if (root !== data && within(root, path.join(data, 'worktrees'))) {
    // Left listable (an empty folder holding just the way to this worktree), and writable, as a
    // read-only remount would reach the worktree's own mount too.
    hide(data, { empty: true });
    args.push('--bind', root, root);
  } else {
    hide(data);
  }
  // Read-only inside the writable places: programs and build configuration (writable only when
  // the project holds the home folder), Git folders' hooks and config, and ScaleMax's hooks settings.
  for (const relative of HOME_INSTALLS) {
    if (within(path.join(homeDir, relative), root)) readOnly(path.join(homeDir, relative));
  }
  const git = gitEntries(root, io);
  for (const gitDir of git.dirs) {
    // A link among them can be swapped for a file (a mount covers what it points to, not the
    // link): such a Git folder is read-only as a whole.
    if (GIT_PROTECTED.some((name) => kind(path.join(gitDir, name), io) === 'link')) {
      args.push('--ro-bind', gitDir, gitDir);
      continue;
    }
    // Bound onto itself, so the folder cannot be moved away and replaced by another.
    args.push('--bind', gitDir, gitDir);
    if (!kind(path.join(gitDir, 'hooks'), io)) {
      try { io.mkdirSync(path.join(gitDir, 'hooks')); } catch { /* left as it is */ }
    }
    for (const name of GIT_PROTECTED) readOnly(path.join(gitDir, name));
  }
  for (const admin of git.admins) for (const name of GIT_ADMIN_PROTECTED) readOnly(path.join(admin, name));
  for (const file of git.files) args.push('--ro-bind', file, file);
  // What a .git link points to is protected as a whole (the link itself is not: see above).
  for (const link of git.links) readOnly(link);
  // A linked worktree's history lives in the main checkout's Git folder: read-only as a whole.
  const linked = linkedGitDirs(root);
  if (linked) {
    readOnly(linked.common);
    readOnly(linked.admin);
  }
  readOnly(path.join(root, '.scalemax', 'settings.json'));
  // Desktop control and the daemons: programs that cannot run, sockets that are not there.
  const programs = new Set();
  for (const name of LINUX_DESKTOP_COMMANDS) {
    for (const dir of LINUX_BIN_DIRS) {
      const found = resolved(path.join(dir, name), io);
      if (found?.type === 'file' && !programs.has(found.real)) {
        programs.add(found.real);
        args.push('--ro-bind', '/dev/null', found.real);
      }
    }
  }
  const runtime = typeof env.XDG_RUNTIME_DIR === 'string' && path.isAbsolute(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : `/run/user/${uid}`;
  // The session bus, Wayland, PulseAudio, keyring and agent sockets live in the runtime folder.
  if (runtime.startsWith('/run/')) hide(runtime, { empty: true });
  for (const dir of LINUX_TMP_SOCKET_DIRS) hide(dir, { empty: true });
  if (typeof env.SSH_AUTH_SOCK === 'string' && path.isAbsolute(env.SSH_AUTH_SOCK)) hide(env.SSH_AUTH_SOCK, { empty: true });
  // A session bus outside the runtime folder (unix:path=/tmp/dbus-…, on older systems).
  for (const [, socket] of String(env.DBUS_SESSION_BUS_ADDRESS || '').matchAll(/(?:^|[;,])unix:(?:[^;]*,)?path=([^,;]+)/g)) {
    if (path.isAbsolute(socket)) hide(socket, { empty: true });
  }
  for (const socket of LINUX_DAEMON_SOCKETS) hide(socket, { empty: true });
  for (const relative of LINUX_HOME_DAEMON_SOCKETS) hide(path.join(homeDir, relative));
  if (!network) for (const socket of LINUX_RESOLVER_SOCKETS) hide(socket, { empty: true });
  args.push('--chdir', root);
  return [...args, ...argv];
}

function linuxWrap(argv, options) {
  const bwrap = linuxStatus().bwrap || BWRAP_PATHS[0];
  return { file: bwrap, args: linuxArgs(argv, options) };
}

// What the probe runs: the namespaces and mount kinds every sandboxed command uses.
const PROBE_ARGS = [
  '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
  '--tmpfs', '/tmp', '--chmod', '0000', '/tmp', '--remount-ro', '/tmp', '/bin/sh', '-c', 'exit 0',
];
const INSTALL_HINT = 'Install bubblewrap with your package manager (sudo apt install bubblewrap on Debian and Ubuntu, sudo dnf install bubblewrap on Fedora, sudo pacman -S bubblewrap on Arch), then open ScaleMax IDE again.';
const USERNS_HINT = 'This system does not let programs create the user namespaces bubblewrap needs. On Ubuntu 23.10 and later AppArmor blocks them: run sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (and add that line to a file in /etc/sysctl.d to keep it), or install an AppArmor profile for bwrap. Elsewhere check that kernel.unprivileged_userns_clone and user.max_user_namespaces are not 0. Then open ScaleMax IDE again.';

/** Why bwrap failed, in plain words, from what it printed. */
function probeReason(output, bwrap) {
  const text = String(output || '');
  if (/unknown option|unrecognized option/i.test(text)) return `The bubblewrap at ${bwrap} is too old for the sandbox (it needs version 0.5 or later). Update the bubblewrap package, then open ScaleMax IDE again.`;
  if (/namespace|uid map|uid_map|setgroups|permission denied|operation not permitted|no permissions/i.test(text)) return USERNS_HINT;
  const line = text.split('\n').map((part) => part.trim()).find(Boolean) || 'it gave no reason';
  return `bubblewrap could not start a sandbox here (${line.slice(0, 200)}).`;
}

/**
 * Whether bwrap runs a sandbox on this computer, tried once with the options every command uses:
 * { available, bwrap, reason }.
 */
function probeLinux({ exists = fs.existsSync, spawnSync = childProcess.spawnSync } = {}) {
  const bwrap = BWRAP_PATHS.find((candidate) => exists(candidate));
  if (!bwrap) return { available: false, bwrap: null, reason: `bubblewrap (bwrap), which the sandbox runs commands in, is not installed. ${INSTALL_HINT}` };
  let result;
  try {
    result = spawnSync(bwrap, PROBE_ARGS, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
  } catch (error) {
    return { available: false, bwrap, reason: probeReason(error?.message, bwrap) };
  }
  if (result.status === 0) return { available: true, bwrap, reason: '' };
  if (result.error) return { available: false, bwrap, reason: probeReason(result.error.message, bwrap) };
  return { available: false, bwrap, reason: probeReason(`${result.stderr || ''}\n${result.stdout || ''}`, bwrap) };
}
let linuxProbe = null;
function linuxStatus() {
  if (!linuxProbe) linuxProbe = probeLinux();
  return linuxProbe;
}

/**
 * Whether model commands can be sandboxed here, and if not why: { available, reason }. macOS
 * needs sandbox-exec; Linux runs bwrap once to find out (`probe` replaces that in tests).
 */
function status({ platform = process.platform, exists = fs.existsSync, probe = null } = {}) {
  if (platform === 'darwin') {
    return exists(SANDBOX_EXEC) ? { available: true, reason: '' } : { available: false, reason: 'This Mac has no /usr/bin/sandbox-exec, so commands cannot be sandboxed.' };
  }
  if (platform === 'linux') {
    const { available: ok, reason } = probe ? probe() : linuxStatus();
    return { available: Boolean(ok), reason: ok ? '' : String(reason || '') };
  }
  return { available: false, reason: 'The sandbox needs macOS, or Linux with bubblewrap. Here the model\'s commands run without one.' };
}

/** True where commands can be sandboxed: macOS with sandbox-exec, Linux where bwrap works. */
function available(options = {}) {
  return status(options).available;
}

/**
 * A hint for the model when a sandboxed command was refused something ("Operation not
 * permitted"), so it can tell the user or ask to leave the sandbox. Empty otherwise.
 */
function refusalHint(output, { platform = process.platform } = {}) {
  // bubblewrap's refusals read "Permission denied" (a closed folder) or "Read-only file system".
  const refused = platform === 'linux' ? /operation not permitted|permission denied|read-only file system/i : /operation not permitted/i;
  if (typeof output !== 'string' || !refused.test(output)) return '';
  return '[ScaleMax: this command ran in the sandbox. There it can change files only in the project folder, temporary folders and package caches; cannot change .git hooks or config (nor, in a separate worktree, the main checkout\'s Git folder, so no commits there); cannot read credential folders such as ~/.ssh, shell histories or browser data; cannot control desktop apps, use the clipboard or reach Docker; and may have no network. If this command must do more, run just it again with sandbox: false (the user is asked each time); keep other commands in the sandbox.]';
}

module.exports = {
  available, status, wrap, profile, refusalHint, linkedGitDirs, SANDBOX_EXEC, DESKTOP_COMMANDS, DESKTOP_SERVICES, DAEMON_SOCKETS, HOME_DAEMON_SOCKETS,
  HOME_CACHES, HOME_INSTALLS, HOME_SECRETS,
  linuxArgs, gitEntries, probeLinux, probeReason, BWRAP_PATHS, PROBE_ARGS, LINUX_HOME_CACHES, LINUX_HOME_SECRETS, LINUX_DESKTOP_COMMANDS,
  LINUX_DAEMON_SOCKETS, LINUX_RESOLVER_SOCKETS,
};
