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
// Sockets of the user's own terminal multiplexers, editors and agents (userSockets below): a
// connection to one runs programs outside the sandbox (`tmux -S … new-window <cmd>`, a screen
// session, `emacsclient --eval`, `nvim --server … --remote-send`, kitty and WezTerm remote
// control, iTerm2's API, VS Code's CLI socket) or uses the user's keys (the SSH and GPG agents, an
// SSH ControlMaster connection). Commands may neither connect to them nor rename, remove or link
// them (or any folder above them), so they cannot be moved to a path the rules do not name.
// Seatbelt matches the real path a connection reaches, so a symbolic link to one is refused too.
// The limit: these are path rules for the places these programs use by default or that the app's
// environment names. A socket somewhere else (tmux -S at a path of the user's choosing, kitty's
// listen_on set in its config file, an SSH ControlPath in /private/tmp) is not covered.
// Folders and sockets under the home folder:
const HOME_SESSION_SOCKETS = [
  '.screen', '.emacs.d/server', '.config/emacs/server', '.local/share/wezterm',
  'Library/Application Support/iTerm2', '.ssh', '.gnupg',
];
// Folders under the command's temporary folder ($TMPDIR) and /private/tmp, each with the user's id
// appended (tmux-501, emacs501, zellij-501):
const TMP_SESSION_PREFIXES = ['tmux-', 'emacs', 'zellij-'];
// Neovim's folder there, with the user's name appended (nvim.<user>).
const TMP_USER_PREFIXES = ['nvim.'];
// Folders in /private/tmp that screen keeps every user's sessions in.
const TMP_SESSION_DIRS = ['/private/tmp/uscreens', '/private/tmp/screens'];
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
// `sockets`: how each parameter SOCKET_<n> is matched ('subpath' or 'literal'), userSockets below.
// `ancestors`: how many ANCESTOR_<n> are given, the folders above those sockets (and above
// USER_TMPDIR and RUNTIME_DIR), which may not be renamed or removed.
// `userTmp`: USER_TMPDIR is given (VS Code's and Neovim's sockets there are closed).
// `runtime`: RUNTIME_DIR ($XDG_RUNTIME_DIR) is given (Neovim's sockets there are closed).
function profile({ network = true, linkedWorktree = false, projectInAppData = false, sockets = [], ancestors = 0, userTmp = false, runtime = false } = {}) {
  const socketRules = [
    ...sockets.map((match, index) => `  (${match === 'literal' ? 'literal' : 'subpath'} (param "SOCKET_${index}"))`),
    // VS Code's (and its forks') CLI and Git sockets (the CLI one opens files and runs commands),
    // and Neovim's server sockets (nvim.<pid>.0).
    ...(userTmp ? [
      '  (require-all (subpath (param "USER_TMPDIR")) (regex #"/vscode-(ipc|git)-[^/]*\\.sock$"))',
      '  (require-all (subpath (param "USER_TMPDIR")) (regex #"/nvim\\.[0-9]+\\.[0-9]+$"))',
    ] : []),
    ...(runtime ? ['  (require-all (subpath (param "RUNTIME_DIR")) (regex #"/nvim\\.[^/]*$"))'] : []),
  ];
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
    // Last, so no allowance above reopens them: the container daemons' sockets, then the user's
    // terminal multiplexers, editors and agents (userSockets), with the network on or off.
    '(deny network-outbound',
    ...DAEMON_SOCKETS.map((socket) => `  (literal "${socket}")`),
    ...HOME_DAEMON_SOCKETS.map((relative) => `  ${home(relative)}`),
    ...socketRules,
    ')',
    // …and neither they nor a folder above them may be renamed, removed or linked to another name
    // (writes, after every allowance above, so these win).
    ...(socketRules.length || ancestors ? [
      '(deny file-write*',
      ...socketRules,
      ...Array.from({ length: ancestors }, (_, index) => `  (literal (param "ANCESTOR_${index}"))`),
      ')',
    ] : []),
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

/** A path's real spelling, also when its end does not exist yet: the deepest existing folder resolved. */
function canonicalLoose(value) {
  const rest = [];
  let current = path.resolve(value);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch { /* look one folder up */ }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(value);
    rest.unshift(path.basename(current));
    current = parent;
  }
}

/**
 * The Unix sockets (and folders of them) of the user's terminal multiplexers, editors and agents
 * that sandboxed commands may not connect to on macOS, as [{ path, match: 'subpath'|'literal' }]
 * with real paths. From fixed places and from the app's environment (where it says where they
 * are): tmux ($TMUX_TMPDIR, $TMUX), screen ($SCREENDIR), emacs, Zellij ($ZELLIJ_SOCKET_DIR),
 * WezTerm ($WEZTERM_UNIX_SOCKET), kitty ($KITTY_LISTEN_ON), iTerm2, the SSH agent
 * ($SSH_AUTH_SOCK) and ControlMaster sockets (~/.ssh), the GPG agent (~/.gnupg, $GNUPGHOME), and
 * $XDG_RUNTIME_DIR's emacs, zellij and wezterm folders. Nothing that is, or holds, the project,
 * the temporary folders or the home folder is ever listed (a socket the project starts there keeps
 * working).
 * @param {{ env?: Record<string, string|undefined>, home?: string, uid?: number, tmpdir?: string, project?: string }} options
 */
function userSockets({ env = process.env, home = os.homedir(), uid = process.getuid?.() ?? 0, tmpdir = env.TMPDIR || os.tmpdir(), project = '', user = userName() } = {}) {
  const found = [];
  const absolute = (value) => typeof value === 'string' && value.length > 1 && value.length < 1024 && path.isAbsolute(value) && !value.includes('\0');
  const add = (value, match = 'subpath') => { if (absolute(value)) found.push({ path: canonicalLoose(value), match }); };
  const tmp = absolute(tmpdir) ? tmpdir : '';
  for (const prefix of TMP_SESSION_PREFIXES) {
    add(`/private/tmp/${prefix}${uid}`);
    if (tmp) add(path.join(tmp, `${prefix}${uid}`));
  }
  if (/^[A-Za-z0-9._-]{1,64}$/.test(String(user || ''))) {
    for (const prefix of TMP_USER_PREFIXES) {
      add(`/private/tmp/${prefix}${user}`);
      if (tmp) add(path.join(tmp, `${prefix}${user}`));
    }
  }
  // Neovim's own server ($NVIM inside its terminal; $NVIM_LISTEN_ADDRESS in older versions).
  add(env.NVIM, 'literal');
  add(env.NVIM_LISTEN_ADDRESS, 'literal');
  if (absolute(env.TMUX_TMPDIR)) add(path.join(env.TMUX_TMPDIR, `tmux-${uid}`));
  if (typeof env.TMUX === 'string') add(env.TMUX.split(',')[0], 'literal');
  for (const dir of TMP_SESSION_DIRS) add(dir);
  add(env.SCREENDIR);
  add(env.ZELLIJ_SOCKET_DIR);
  if (absolute(env.XDG_RUNTIME_DIR)) for (const name of ['emacs', 'zellij', 'wezterm']) add(path.join(env.XDG_RUNTIME_DIR, name));
  add(env.WEZTERM_UNIX_SOCKET, 'literal');
  const kitty = /^unix:(\/.+)$/.exec(String(env.KITTY_LISTEN_ON || ''));
  if (kitty) add(kitty[1], 'literal');
  if (absolute(home)) for (const relative of HOME_SESSION_SOCKETS) add(path.join(home, relative));
  add(env.SSH_AUTH_SOCK, 'literal');
  add(env.GNUPGHOME);
  // Never what holds the places commands work in: closing those would close the project's own sockets.
  const kept = [project, tmp, home, '/private/tmp', '/private/var/folders'].filter(absolute).map(canonicalLoose);
  const seen = new Set();
  return found.filter((socket) => {
    const key = `${socket.match}:${socket.path}`;
    if (seen.has(key) || socket.path === '/' || kept.some((place) => within(place, socket.path))) return false;
    seen.add(key);
    return true;
  });
}

function userName() {
  try { return os.userInfo().username; } catch { return ''; }
}

/** The folders above `paths` (not / itself), each once. */
function ancestorsOf(paths) {
  const found = new Set();
  for (const value of paths) {
    for (let current = path.dirname(value); current !== path.dirname(current); current = path.dirname(current)) found.add(current);
  }
  return [...found];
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
  // `env`, `uid` and `tmpdir` replace the app's own in tests.
  const env = rest.env || process.env;
  const tmpdir = rest.tmpdir || env.TMPDIR || os.tmpdir();
  const sockets = userSockets({ env, home, uid: rest.uid ?? process.getuid?.() ?? 0, tmpdir, project: root, ...(rest.user !== undefined ? { user: rest.user } : {}) });
  const usable = (value) => typeof value === 'string' && value.length > 1 && path.isAbsolute(value) && !value.includes('\0');
  const userTmp = usable(tmpdir) ? canonicalLoose(tmpdir) : '';
  const runtimeDir = usable(env.XDG_RUNTIME_DIR) ? canonicalLoose(env.XDG_RUNTIME_DIR) : '';
  // The temporary and runtime folders themselves may not be renamed either (their sockets would go along).
  const ancestors = ancestorsOf([...sockets.map((socket) => socket.path), ...[userTmp, runtimeDir].filter(Boolean).map((dir) => path.join(dir, 'x'))]);
  return {
    file: SANDBOX_EXEC,
    args: [
      '-D', `PROJECT=${root}`, '-D', `HOME=${canonical(home)}`, '-D', `APPDATA=${data}`,
      ...(linked ? ['-D', `GITDIR=${linked.common}`, '-D', `WORKTREE_GITDIR=${linked.admin}`] : []),
      ...sockets.flatMap((socket, index) => ['-D', `SOCKET_${index}=${socket.path}`]),
      ...ancestors.flatMap((dir, index) => ['-D', `ANCESTOR_${index}=${dir}`]),
      ...(userTmp ? ['-D', `USER_TMPDIR=${userTmp}`] : []),
      ...(runtimeDir ? ['-D', `RUNTIME_DIR=${runtimeDir}`] : []),
      '-p', profile({
        network, linkedWorktree: Boolean(linked), projectInAppData, sockets: sockets.map((socket) => socket.match),
        ancestors: ancestors.length, userTmp: Boolean(userTmp), runtime: Boolean(runtimeDir),
      }), ...argv,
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
// writable places bound over it, then what must stay closed hidden over those.
//   - Each command gets its own session, process namespace (it signals only what it started and
//     sees no other process) and IPC namespace, and a private /tmp and /var/tmp: a folder of its
//     project's own in ScaleMax's data, kept across commands, so the user's sockets in /tmp
//     (tmux, emacs, SSH agents and ControlMaster, X) are out of reach. /run/user/<uid> (session
//     bus, Wayland, keyring, agents) and /run/screen are empty folders.
//   - With the network off it gets its own network namespace, where only its own localhost exists
//     (a dev server and its tests work in one command; a server another command started is out of
//     reach). Abstract sockets (the X server's, an abstract session bus) belong to the network
//     namespace, and Debian's and Ubuntu's X servers let in every program of the user: when this
//     computer has such sockets the network is always unshared, and given back through pasta (from
//     the passt package) when it is installed, or else off (desktopSockets, linuxWrap).
//   - Git folders are read-only as a whole (no commits, branches or stashes in the sandbox: those
//     run with sandbox: false, as in a macOS task worktree). Mounts match paths that exist, not
//     patterns, so where a .git or .scalemax entry does not exist yet a read-only placeholder is
//     mounted, which ScaleMax removes from the folder afterwards (lib/sandbox-guard.cjs), and
//     whatever Git folder a command still managed to make (a nested repository) is set aside
//     after the command and before ScaleMax runs Git or a hook there.
const BWRAP_PATHS = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'];
const PASTA_PATHS = ['/usr/bin/pasta', '/usr/local/bin/pasta', '/bin/pasta'];
// pasta gives the command's network namespace a connection of its own; nothing the command
// listens on is published on this computer's ports (-t none -u none). Left at pasta's defaults:
// connections to the namespace's loopback reach ports bound on this computer's loopback (-T auto,
// -U auto), and the gateway address maps to it, so with the network on this computer's localhost
// services are reachable, as on macOS. With the network off pasta is not used: --unshare-net, the
// command's own localhost only (stricter than macOS, where this computer's localhost stays open).
const PASTA_ARGS = ['--config-net', '--quiet', '-t', 'none', '-u', 'none', '--'];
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
// macOS's list without its Library folders, plus where Linux keeps keyrings, browser profiles
// (also snap and Flatpak browsers: Ubuntu's Firefox and Chromium are snaps), mail, the X server's
// cookie and container registry sign-ins.
const LINUX_HOME_SECRETS = [
  ...HOME_SECRETS.filter((relative) => !relative.startsWith('Library/')),
  '.local/share/keyrings', '.local/share/kwalletd', '.kde/share/apps/kwallet', '.kde4/share/apps/kwallet', '.pki',
  '.Xauthority', '.ICEauthority', '.config/containers/auth.json', '.local/share/containers/auth.json',
  '.config/google-chrome', '.config/google-chrome-beta', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.config/vivaldi', '.config/opera', '.mozilla', '.thunderbird',
  'snap/firefox', 'snap/chromium', 'snap/brave', 'snap/opera', 'snap/vivaldi', 'snap/thunderbird', 'snap/microsoft-edge',
  '.var/app', '.config/1Password', '.config/Bitwarden',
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
// The user's own sessions outside /tmp and the runtime folder: screen keeps them here.
const LINUX_SESSION_DIRS = ['/run/screen', '/var/run/screen'];
// With the network off, local sockets that look names up on the network for their caller (as
// mDNSResponder does on macOS): the system bus (systemd-resolved, Avahi), resolved's own socket,
// nscd and Avahi.
const LINUX_RESOLVER_SOCKETS = [
  '/run/dbus/system_bus_socket', '/var/run/dbus/system_bus_socket', '/run/systemd/resolve/io.systemd.Resolve',
  '/run/nscd/socket', '/var/run/nscd/socket', '/run/avahi-daemon/socket', '/var/run/avahi-daemon/socket',
];
// Abstract sockets of the desktop, as /proc/net/unix lists them: the X server, the session
// manager, a session bus.
const DESKTOP_ABSTRACT = /^@(?:\/tmp\/\.X11-unix\/X\d+$|\/tmp\/\.ICE-unix\/|\/tmp\/dbus-|\/run\/user\/\d+\/bus|\/run\/dbus\/|\/var\/run\/dbus\/)/;
// Git folders are looked for this deep and this many folders into a project, not in these (they
// hold installed packages and build output). A project past either limit is not sandboxed: the
// command is refused with the reason, as a Git folder found too late would be writable.
const GIT_SEARCH = {
  depth: 12, folders: 20000,
  skip: new Set(['node_modules', '.venv', 'venv', '__pycache__', '.tox', '.next', '.nuxt', '.cache', '.gradle', '.terraform', 'target']),
};
// The asynchronous search (scanGitAsync, used by lib/sandbox-guard.cjs and before each sandboxed
// command) goes further: it never holds up the main process, and it has a time budget.
const GIT_SEARCH_ASYNC = { depth: 40, folders: 150000 };
// In a Git folder, what sends git to another folder's config and hooks.
const GIT_WATCHED = ['commondir', 'config.worktree'];
const SETTINGS_FILE = path.join('.scalemax', 'settings.json');

class SandboxError extends Error {
  constructor(message, code = 'SANDBOX_REFUSED') {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
  }
}

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

/** The kind of `file` without following a last link: 'dir', 'file', 'link', 'other', or null. */
function kind(file, io) {
  try {
    const stat = io.lstatSync(file);
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'link' : 'other';
  } catch {
    return null;
  }
}

// In a Git folder, the files that decide what runs: its config (core.fsmonitor, core.hooksPath,
// aliases, …), what sends git elsewhere, and the hooks folder (each hook, by size and time).
const GIT_DECIDING = ['config', 'config.worktree', 'commondir'];
const GIT_HOOKS_LISTED = 500;
const statKind = (stat) => (stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'link' : 'other');
// Its change time too: a command can set a file's modification time back after a same-size edit,
// never its change time. A link also says what it leads to (`target`, its stat or null).
const statText = (stat) => `${statKind(stat)}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const statLine = (name, stat, target) => {
  if (!stat) return `${name}:-`;
  if (!stat.isSymbolicLink()) return `${name}:${statText(stat)}`;
  return `${name}:${statText(stat)}->${target ? `${target.dev}:${statText(target)}` : '-'}`;
};
function stampLine(stat, digest) {
  const type = statKind(stat);
  // A folder's own time changes with every commit, so a Git folder is its inode and what decides
  // what runs in it (a digest, so the stamp stays short).
  return type === 'dir' ? `dir:${stat.dev}:${stat.ino}:${digest}` : `${type}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}
const digestOf = (lines) => require('node:crypto').createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 24);
function gitFolderDigest(dir, io) {
  const lstat = (file) => { try { return io.lstatSync(file); } catch { return null; } };
  const line = (name, file) => {
    const stat = lstat(file);
    let target = null;
    if (stat?.isSymbolicLink()) { try { target = io.statSync(file); } catch { target = null; } }
    return statLine(name, stat, target);
  };
  const lines = GIT_DECIDING.map((name) => line(name, path.join(dir, name)));
  const hooks = path.join(dir, 'hooks');
  lines.push(line('hooks', hooks));
  let hooksDir = false;
  try { hooksDir = io.statSync(hooks).isDirectory(); } catch { /* none */ }
  if (hooksDir) {
    // At most GIT_HOOKS_LISTED names are read, never the whole of a huge folder.
    const names = [];
    let more = false;
    try {
      if (typeof io.opendirSync === 'function') {
        const handle = io.opendirSync(hooks);
        try {
          for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
            if (names.length >= GIT_HOOKS_LISTED) { more = true; break; }
            names.push(entry.name);
          }
        } finally {
          handle.closeSync();
        }
      } else {
        names.push(...io.readdirSync(hooks).slice(0, GIT_HOOKS_LISTED));
      }
    } catch {
      lines.push('hooks:unreadable');
    }
    for (const name of names.sort()) lines.push(line(`hooks/${name}`, path.join(hooks, name)));
    if (more) lines.push('hooks:more');
  }
  return digestOf(lines);
}
async function gitFolderDigestAsync(dir, fsp) {
  const lstat = async (file) => { try { return await fsp.lstat(file); } catch { return null; } };
  const line = async (name, file) => {
    const stat = await lstat(file);
    let target = null;
    if (stat?.isSymbolicLink()) { try { target = await fsp.stat(file); } catch { target = null; } }
    return statLine(name, stat, target);
  };
  const lines = [];
  for (const name of GIT_DECIDING) lines.push(await line(name, path.join(dir, name)));
  const hooks = path.join(dir, 'hooks');
  lines.push(await line('hooks', hooks));
  let hooksDir = false;
  try { hooksDir = (await fsp.stat(hooks)).isDirectory(); } catch { /* none */ }
  if (hooksDir) {
    const names = [];
    let more = false;
    try {
      const handle = await fsp.opendir(hooks);
      try {
        for (let entry = await handle.read(); entry; entry = await handle.read()) {
          if (names.length >= GIT_HOOKS_LISTED) { more = true; break; }
          names.push(entry.name);
        }
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      lines.push('hooks:unreadable');
    }
    for (const name of names.sort()) lines.push(await line(`hooks/${name}`, path.join(hooks, name)));
    if (more) lines.push('hooks:more');
  }
  return digestOf(lines);
}

/**
 * What identifies an entry for lib/sandbox-guard.cjs: its kind and inode; for a file its size and
 * time too; for a folder (a Git folder) the files in it that decide what runs: config,
 * config.worktree, commondir and the hooks folder's listing with sizes and times. Null when it
 * does not exist.
 */
function stampOf(file, io = fs) {
  try {
    const stat = io.lstatSync(file);
    return stampLine(stat, stat.isDirectory() ? gitFolderDigest(file, io) : '');
  } catch {
    return null;
  }
}
/** stampOf without holding up the main process (`fsp` is node:fs/promises); the same stamps. */
async function stampOfAsync(file, fsp = fs.promises) {
  try {
    const stat = await fsp.lstat(file);
    return stampLine(stat, stat.isDirectory() ? await gitFolderDigestAsync(file, fsp) : '');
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
 * The Git entries of a project: every .git (folder, file or link) found, as { path, type }, and
 * `stamps`, a Map of path → stampOf for those, their commondir and config.worktree, and
 * .scalemax/settings.json (lib/sandbox-guard.cjs compares two of them). `complete` is false when
 * the search stopped at GIT_SEARCH's limits.
 */
function scanGit(root, io = fs) {
  const entries = [];
  const stamps = new Map();
  const queue = [{ folder: root, depth: 0 }];
  let seen = 0;
  let complete = true;
  const note = (file) => {
    const stamp = stampOf(file, io);
    if (stamp) stamps.set(file, stamp);
  };
  note(path.join(root, SETTINGS_FILE));
  while (queue.length) {
    if (seen >= GIT_SEARCH.folders) {
      complete = false;
      break;
    }
    const { folder, depth } = queue.shift();
    seen += 1;
    let list;
    try {
      list = io.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of list) {
      const full = path.join(folder, entry.name);
      if (entry.name === '.git') {
        const type = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other';
        entries.push({ path: full, type });
        note(full);
        if (type === 'dir') for (const name of GIT_WATCHED) note(path.join(full, name));
      } else if (entry.isDirectory() && !GIT_SEARCH.skip.has(entry.name)) {
        if (depth >= GIT_SEARCH.depth) complete = false;
        else queue.push({ folder: full, depth: depth + 1 });
      }
    }
  }
  return { entries, stamps, complete };
}

/**
 * scanGit without holding up the main process: the folders are read asynchronously, and the
 * search also stops (complete: false) after `budgetMs`. `fsp` is node:fs/promises.
 */
async function scanGitAsync(root, { fsp = fs.promises, budgetMs = 2000, now = Date.now, limits = GIT_SEARCH_ASYNC } = {}) {
  const entries = [];
  const stamps = new Map();
  const started = now();
  let complete = true;
  const note = async (file) => {
    const stamp = await stampOfAsync(file, fsp);
    if (stamp) stamps.set(file, stamp);
  };
  await note(path.join(root, SETTINGS_FILE));
  const queue = [{ folder: root, depth: 0 }];
  let seen = 0;
  while (queue.length) {
    if (seen >= limits.folders || now() - started > budgetMs) {
      complete = false;
      break;
    }
    const { folder, depth } = queue.shift();
    seen += 1;
    let list;
    try {
      list = await fsp.readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of list) {
      const full = path.join(folder, entry.name);
      if (entry.name === '.git') {
        const type = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other';
        entries.push({ path: full, type });
        await note(full);
        if (type === 'dir') for (const name of GIT_WATCHED) await note(path.join(full, name));
      } else if (entry.isDirectory() && !GIT_SEARCH.skip.has(entry.name)) {
        if (depth >= limits.depth) complete = false;
        else queue.push({ folder: full, depth: depth + 1 });
      }
    }
  }
  // The submodules .gitmodules lists are looked at even under a folder the search skips
  // (node_modules, target, ...) or past its depth: only in `stamps` (what the guard compares),
  // not in `entries`, so the sandbox's own arguments stay as they were.
  for (const relative of await submodulePathsAsync(root, fsp)) {
    const full = path.join(root, relative, '.git');
    if (stamps.has(full)) continue;
    await note(full);
    let isDir = false;
    try { isDir = (await fsp.lstat(full)).isDirectory(); } catch { /* not there */ }
    if (isDir) for (const name of GIT_WATCHED) await note(path.join(full, name));
  }
  return { entries, stamps, complete };
}

/** The relative paths inside the project that a .gitmodules text lists (at most 200). */
function parseSubmodules(text) {
  const found = [];
  for (const [, value] of String(text || '').matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
    const relative = path.normalize(value.replace(/^"(.*)"$/, '$1'));
    if (!relative || relative === '.' || path.isAbsolute(relative) || relative.split(path.sep).includes('..') || relative.includes('\0')) continue;
    if (!found.includes(relative)) found.push(relative);
    if (found.length >= 200) break;
  }
  return found;
}

// Nested submodules: a submodule's own .gitmodules is followed this deep, for this many paths in all.
const SUBMODULE_LIMITS = { depth: 4, paths: 200 };

/**
 * The submodule paths .gitmodules lists, relative and inside the project (anything else is
 * ignored), and those the submodules' own .gitmodules list (nested submodules, followed only into
 * real folders inside the project, SUBMODULE_LIMITS): an uninitialised submodule's folder has no
 * .git yet, so it gets a placeholder.
 */
function submodulePaths(root, io = fs) {
  const realRoot = resolved(root, io)?.real || root;
  const read = (folder) => {
    try {
      const file = path.join(root, folder, '.gitmodules');
      if (kind(file, io) !== 'file') return '';
      return String(io.readFileSync(file, 'utf8')).slice(0, 256 * 1024);
    } catch {
      return '';
    }
  };
  const inside = (folder) => {
    const found = resolved(path.join(root, folder), io);
    return Boolean(found && found.type === 'dir' && within(found.real, realRoot));
  };
  return collectSubmodules(read, inside);
}
/** submodulePaths without holding up the main process (`fsp` is node:fs/promises). */
async function submodulePathsAsync(root, fsp = fs.promises) {
  let realRoot = root;
  try { realRoot = await fsp.realpath(root); } catch { /* as given */ }
  const read = async (folder) => {
    try {
      const file = path.join(root, folder, '.gitmodules');
      if (!(await fsp.lstat(file)).isFile()) return '';
      return String(await fsp.readFile(file, 'utf8')).slice(0, 256 * 1024);
    } catch {
      return '';
    }
  };
  const inside = async (folder) => {
    try {
      const real = await fsp.realpath(path.join(root, folder));
      return (await fsp.stat(real)).isDirectory() && within(real, realRoot);
    } catch {
      return false;
    }
  };
  return collectSubmodules(read, inside);
}
/** The walk both use; `read` and `inside` may return promises (then so does this). */
function collectSubmodules(read, inside) {
  const found = [];
  const step = (queue) => {
    if (!queue.length || found.length >= SUBMODULE_LIMITS.paths) return found;
    const [{ folder, depth }, ...rest] = queue;
    const handle = (text) => {
      const next = [...rest];
      for (const relative of parseSubmodules(text)) {
        const full = folder ? path.join(folder, relative) : relative;
        if (found.includes(full)) continue;
        if (found.length >= SUBMODULE_LIMITS.paths) break;
        found.push(full);
        if (depth + 1 < SUBMODULE_LIMITS.depth) next.push({ folder: full, depth: depth + 1, check: true });
      }
      return step(next);
    };
    const visit = (ok) => {
      if (!ok) return step(rest);
      const text = read(folder);
      return text instanceof Promise ? text.then(handle) : handle(text);
    };
    const ok = queue[0].check ? inside(folder) : true;
    return ok instanceof Promise ? ok.then(visit) : visit(ok);
  };
  return step([{ folder: '', depth: 0, check: false }]);
}

/**
 * Where a .git file ("gitdir: <folder>") sends git, as an absolute path, or null. Read only to
 * add read-only binds, so a made-up pointer can only take rights away.
 */
function gitfileTarget(marker, io = fs) {
  try {
    const stat = io.lstatSync(marker);
    if (!stat.isFile() || stat.size > 4096) return null;
    const match = /^gitdir: (.+?)\s*$/m.exec(String(io.readFileSync(marker, 'utf8')));
    if (!match || match[1].includes('\0')) return null;
    return path.resolve(path.dirname(marker), match[1]);
  } catch {
    return null;
  }
}

/** The project's private /tmp and /var/tmp live here (lib/sandbox-guard.cjs cleans them up). */
function tempFolder(appData, root) {
  return path.join(appData, 'sandbox-tmp', folderHash(root));
}
/**
 * Whether this computer's desktop has abstract sockets a sandboxed command could reach with the
 * network on: the X server's, the session manager's, a session bus (or the bus address says so).
 */
function desktopSockets({ readFile = fs.readFileSync, env = process.env } = {}) {
  if (/(?:^|;)unix:(?:[^;]*,)?abstract=/.test(String(env.DBUS_SESSION_BUS_ADDRESS || ''))) return true;
  let text = '';
  try {
    text = String(readFile('/proc/net/unix', 'utf8'));
  } catch {
    return false;
  }
  return text.split('\n').some((line) => {
    const fields = line.trim().split(/\s+/);
    return fields.length >= 8 && DESKTOP_ABSTRACT.test(fields[fields.length - 1]);
  });
}

function folderHash(value) {
  return require('node:crypto').createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * bwrap's arguments for running `argv` in the sandbox for `project`, from what exists on disk now
 * (`io` is node:fs; tests pass their own folders): { args, placeholders, scan }. `placeholders`:
 * paths bwrap creates in the project for the read-only placeholders (empty folders or files),
 * which lib/sandbox-guard.cjs removes again. Missing caches in LINUX_HOME_CACHES_MADE and the
 * private temporary folders are made first. Throws SandboxError for a project too large to check.
 * `userns`: inside pasta's namespace, where the user is root, a user namespace of bwrap's own
 * with the real ids and no capabilities.
 * @param {{ project: string, network?: boolean, home: string, appData: string,
 *   env?: Record<string, string|undefined>, uid?: number, gid?: number, io?: typeof fs, userns?: boolean }} options
 */
function linuxPlan(argv, {
  project, network = true, home, appData, env = process.env, uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0,
  io = fs, userns = false, scan: given = null,
}) {
  checkPaths({ project, home, appData });
  const real = (value) => resolved(value, io)?.real || value;
  const root = real(project);
  const homeDir = real(home);
  const data = real(appData);
  const installs = HOME_INSTALLS.map((relative) => path.join(homeDir, relative));
  const args = ['--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', ...(network ? [] : ['--unshare-net'])];
  if (userns) args.push('--unshare-user', '--uid', String(uid), '--gid', String(gid), '--cap-drop', 'ALL');
  args.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc');
  // A cache never opens the home folder, the whole disk (a link to /) or a folder holding code
  // that runs later (a link from .gradle/caches to .gradle).
  const writable = (target) => {
    const found = resolved(target, io);
    if (!found || found.type !== 'dir' || found.real === '/' || within(homeDir, found.real)) return;
    if (installs.some((install) => within(install, found.real))) return;
    args.push('--bind', found.real, found.real);
  };
  const privateTemp = (target) => within(target, '/tmp') || within(target, '/var/tmp');
  const hidden = new Set();
  const hide = (target, { empty = false } = {}) => {
    const found = resolved(target, io);
    // What is in /tmp and /var/tmp is not there anyway (they are private).
    if (!found || found.real === '/' || hidden.has(found.real) || privateTemp(found.real)) return;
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

  // Writable: private temporary folders, package caches, the project.
  const temp = tempFolder(data, root);
  try {
    for (const name of ['tmp', 'var-tmp']) io.mkdirSync(path.join(temp, name), { recursive: true, mode: 0o700 });
    // Its time says when the project last had a command (old ones are removed at start).
    try { io.utimesSync(temp, new Date(), new Date()); } catch { /* left as it is */ }
    args.push('--bind', path.join(temp, 'tmp'), '/tmp', '--bind', path.join(temp, 'var-tmp'), '/var/tmp');
  } catch {
    args.push('--tmpfs', '/tmp', '--tmpfs', '/var/tmp');
  }
  args.push('--setenv', 'TMPDIR', '/tmp');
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
  // Read-only, after every writable place: programs and build configuration next to the caches,
  // every Git folder, .git file and what a .git link points to, a linked worktree's main Git
  // folder, and ScaleMax's hooks settings.
  for (const install of installs) readOnly(install);
  // A search done just before (lib/sandbox-guard.cjs prepare(), asynchronously), or one now.
  const scan = given && given.stamps instanceof Map ? given : scanGit(root, io);
  if (!scan.complete) {
    throw new SandboxError(`This folder is too large for the sandbox to check for Git folders in time (more than ${GIT_SEARCH.folders} folders or ${GIT_SEARCH.depth} levels, not counting node_modules and build caches), so the command was not run. Run it with sandbox: false (the user is asked), or open a smaller folder.`, 'SANDBOX_TOO_LARGE');
  }
  // A .git file's Git folder (a submodule's, in the main checkout's .git/modules or anywhere else)
  // is read-only too.
  const gitfileFolder = (marker) => {
    const target = gitfileTarget(marker, io);
    if (target && resolved(target, io)?.type === 'dir') readOnly(target);
  };
  for (const entry of scan.entries) {
    readOnly(entry.path);
    if (entry.type === 'file') gitfileFolder(entry.path);
  }
  // A submodule's Git entry under a folder the search skips (node_modules, target, …), past its
  // depth or listed by a submodule's own .gitmodules: read-only as well (an existing one; a
  // missing one gets a placeholder below).
  const bound = new Set(scan.entries.map((entry) => entry.path));
  const submodules = submodulePaths(root, io);
  for (const relative of submodules) {
    const marker = path.join(root, relative, '.git');
    if (bound.has(marker) || !kind(marker, io)) continue;
    readOnly(marker);
    gitfileFolder(marker);
  }
  const linked = linkedGitDirs(root);
  if (linked) {
    readOnly(linked.common);
    readOnly(linked.admin);
  }
  // Placeholders where these do not exist yet, so a command cannot make them: an empty read-only
  // .git folder (Git looks past an empty folder, so a repository above still works) and .scalemax
  // folder, or an empty settings file.
  const placeholders = [];
  const placeholder = (target, type) => {
    placeholders.push(target);
    if (type === 'dir') args.push('--tmpfs', target, '--remount-ro', target);
    else args.push('--ro-bind', '/dev/null', target);
  };
  if (!kind(path.join(root, '.git'), io)) placeholder(path.join(root, '.git'), 'dir');
  // Submodules in .gitmodules without a .git yet: a placeholder for their .git, or for the
  // folder itself when it is not there.
  for (const relative of submodules) {
    const folder = path.join(root, relative);
    const there = kind(folder, io);
    if (there === 'dir' && !kind(path.join(folder, '.git'), io)) placeholder(path.join(folder, '.git'), 'dir');
    else if (!there) {
      // The highest missing folder on the way, so bwrap makes nothing else.
      let top = folder;
      while (path.dirname(top) !== root && !kind(path.dirname(top), io)) top = path.dirname(top);
      if (kind(path.dirname(top), io) === 'dir' && !placeholders.includes(top)) placeholder(top, 'dir');
    }
  }
  const settingsFolder = kind(path.join(root, '.scalemax'), io);
  if (!settingsFolder) placeholder(path.join(root, '.scalemax'), 'dir');
  else if (settingsFolder === 'dir' && !kind(path.join(root, SETTINGS_FILE), io)) placeholder(path.join(root, SETTINGS_FILE), 'file');
  else readOnly(path.join(root, SETTINGS_FILE));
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
  // The runtime folder holds the session bus, Wayland, PulseAudio, keyring and agent sockets.
  const runtime = typeof env.XDG_RUNTIME_DIR === 'string' && path.isAbsolute(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : `/run/user/${uid}`;
  const runtimeFound = resolved(runtime, io);
  if (runtimeFound && !within(homeDir, runtimeFound.real)) hide(runtime, { empty: true });
  for (const dir of LINUX_SESSION_DIRS) hide(dir, { empty: true });
  for (const name of ['SSH_AUTH_SOCK', 'XAUTHORITY', 'WAYLAND_DISPLAY']) {
    if (typeof env[name] === 'string' && path.isAbsolute(env[name])) hide(env[name], { empty: name !== 'XAUTHORITY' });
  }
  // A session bus outside the runtime folder (unix:path=/tmp/dbus-…, on older systems).
  for (const [, socket] of String(env.DBUS_SESSION_BUS_ADDRESS || '').matchAll(/(?:^|;)unix:(?:[^;]*,)?path=([^,;]+)/g)) {
    if (path.isAbsolute(socket)) hide(socket, { empty: true });
  }
  for (const socket of LINUX_DAEMON_SOCKETS) hide(socket, { empty: true });
  for (const relative of LINUX_HOME_DAEMON_SOCKETS) hide(path.join(homeDir, relative));
  if (!network) for (const socket of LINUX_RESOLVER_SOCKETS) hide(socket, { empty: true });
  args.push('--chdir', root);
  return { args: [...args, ...argv], placeholders, scan };
}

/** linuxPlan's arguments alone. */
function linuxArgs(argv, options) {
  return linuxPlan(argv, options).args;
}

/**
 * How a command runs in the Linux sandbox: { file, args, placeholders, scan, network }, network
 * being 'host' (shared), 'pasta' (a namespace of its own with pasta's connection), 'off' (as
 * asked) or 'closed' (asked for, but this desktop's abstract sockets would be reachable and there
 * is no pasta). `desktop` and `pasta` replace the checks in tests.
 */
function linuxWrap(argv, { network = true, desktop, pasta, bwrap, ...options }) {
  const exposed = network && (desktop ?? desktopSockets({ env: options.env || process.env }));
  const status = (pasta === undefined || bwrap === undefined) ? linuxStatus() : {};
  const pastaPath = pasta === undefined ? status.pasta || null : pasta;
  const route = !network ? 'off' : !exposed ? 'host' : pastaPath ? 'pasta' : 'closed';
  const plan = linuxPlan(argv, { ...options, network: route === 'host' || route === 'pasta', userns: route === 'pasta' });
  const program = bwrap || status.bwrap || BWRAP_PATHS[0];
  const extra = { placeholders: plan.placeholders, scan: plan.scan, network: route };
  if (route === 'pasta') return { file: pastaPath, args: [...PASTA_ARGS, program, ...plan.args], ...extra };
  return { file: program, args: plan.args, ...extra };
}

// What the probe runs: the namespaces and mount kinds every sandboxed command uses.
const PROBE_ARGS = [
  '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
  '--tmpfs', '/tmp', '--chmod', '0000', '/tmp', '--remount-ro', '/tmp', '--setenv', 'TMPDIR', '/tmp', '/bin/sh', '-c', 'exit 0',
];
const INSTALL_HINT = 'Install bubblewrap with your package manager (sudo apt install bubblewrap on Debian and Ubuntu, sudo dnf install bubblewrap on Fedora, sudo pacman -S bubblewrap on Arch), then open ScaleMax IDE again.';
const USERNS_HINT = 'This system does not let programs create the user namespaces bubblewrap needs. On Ubuntu 23.10 and later AppArmor blocks them: run sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (and add that line to a file in /etc/sysctl.d to keep it), or install an AppArmor profile for bwrap. Elsewhere check that kernel.unprivileged_userns_clone and user.max_user_namespaces are not 0. Then open ScaleMax IDE again.';
const PASTA_HINT = 'This desktop lets every program of yours into its X server or session bus through sockets the network brings along, so sandboxed commands get no network here. Install pasta (sudo apt install passt on Debian and Ubuntu, sudo dnf install passt on Fedora) and open ScaleMax IDE again to give them their own; until then a command that needs the network runs outside the sandbox, and ScaleMax asks every time.';

/** Why bwrap failed, in plain words, from what it printed. */
function probeReason(output, bwrap) {
  const text = String(output || '');
  if (/unknown option|unrecognized option/i.test(text)) return `The bubblewrap at ${bwrap} is too old for the sandbox (it needs version 0.5 or later). Update the bubblewrap package, then open ScaleMax IDE again.`;
  if (/namespace|uid map|uid_map|setgroups|permission denied|operation not permitted|no permissions/i.test(text)) return USERNS_HINT;
  const line = text.split('\n').map((part) => part.trim()).find(Boolean) || 'it gave no reason';
  return `bubblewrap could not start a sandbox here (${line.slice(0, 200)}).`;
}

/**
 * Whether bwrap runs a sandbox on this computer, tried once with the options every command uses,
 * and whether pasta can give such a sandbox a network of its own: { available, bwrap, reason,
 * pasta }.
 */
function probeLinux({ exists = fs.existsSync, spawnSync = childProcess.spawnSync, uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0 } = {}) {
  const bwrap = BWRAP_PATHS.find((candidate) => exists(candidate));
  if (!bwrap) return { available: false, bwrap: null, reason: `bubblewrap (bwrap), which the sandbox runs commands in, is not installed. ${INSTALL_HINT}`, pasta: null };
  const run = (file, args) => {
    try {
      return spawnSync(file, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    } catch (error) {
      return { status: null, error };
    }
  };
  const result = run(bwrap, PROBE_ARGS);
  if (result.status !== 0) {
    const output = result.error ? result.error.message : `${result.stderr || ''}\n${result.stdout || ''}`;
    return { available: false, bwrap, reason: probeReason(output, bwrap), pasta: null };
  }
  const pastaPath = PASTA_PATHS.find((candidate) => exists(candidate)) || null;
  let pasta = null;
  if (pastaPath) {
    const inner = PROBE_ARGS.filter((arg) => arg !== '--unshare-net');
    const userns = ['--unshare-user', '--uid', String(uid), '--gid', String(gid), '--cap-drop', 'ALL'];
    // The user namespace options go with the other namespace options, before the mounts.
    const tried = run(pastaPath, [...PASTA_ARGS, bwrap, ...inner.slice(0, 4), ...userns, ...inner.slice(4)]);
    if (tried.status === 0) pasta = pastaPath;
  }
  return { available: true, bwrap, reason: '', pasta };
}
let linuxProbe = null;
function linuxStatus() {
  if (!linuxProbe) linuxProbe = probeLinux();
  return linuxProbe;
}

/**
 * Whether model commands can be sandboxed here, and if not why: { available, reason, network }.
 * network: { available, reason } says whether sandboxed commands can have the network (Linux:
 * not on a desktop with abstract sockets and no pasta). macOS needs sandbox-exec; Linux runs bwrap
 * once to find out (`probe` and `desktop` replace the checks in tests).
 */
function status({ platform = process.platform, exists = fs.existsSync, probe = null, desktop } = {}) {
  const openNetwork = { available: true, reason: '' };
  if (platform === 'darwin') {
    return exists(SANDBOX_EXEC)
      ? { available: true, reason: '', network: openNetwork }
      : { available: false, reason: 'This Mac has no /usr/bin/sandbox-exec, so commands cannot be sandboxed.', network: openNetwork };
  }
  if (platform === 'linux') {
    const found = probe ? probe() : linuxStatus();
    if (!found.available) return { available: false, reason: String(found.reason || ''), network: openNetwork };
    const exposed = desktop ?? desktopSockets();
    const network = exposed && !found.pasta ? { available: false, reason: PASTA_HINT } : openNetwork;
    return { available: true, reason: '', network };
  }
  return { available: false, reason: 'The sandbox needs macOS, or Linux with bubblewrap. Here the model\'s commands run without one.', network: openNetwork };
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
  if (platform === 'linux') return LINUX_HINT;
  return '[ScaleMax: this command ran in the sandbox. There it can change files only in the project folder, temporary folders and package caches; cannot change .git hooks or config (nor, in a separate worktree, the main checkout\'s Git folder, so no commits there); cannot read credential folders such as ~/.ssh, shell histories or browser data; cannot control desktop apps, use the clipboard or reach Docker; and may have no network. If this command must do more, run just it again with sandbox: false (the user is asked each time); keep other commands in the sandbox.]';
}

const LINUX_HINT = '[ScaleMax: this command ran in the sandbox. There it can change files only in the project folder, its own temporary folder and package caches; cannot change any Git folder (no commits, branches, stashes or git init: run those with sandbox: false) nor .scalemax/settings.json; cannot read credential folders such as ~/.ssh, shell histories or browser data; cannot control desktop apps, use the clipboard or reach Docker; and may have no network. If this command must do more, run just it again with sandbox: false (the user is asked each time); keep other commands in the sandbox.]';

module.exports = {
  available, status, wrap, profile, refusalHint, linkedGitDirs, userSockets, SANDBOX_EXEC, DESKTOP_COMMANDS, DESKTOP_SERVICES, DAEMON_SOCKETS, HOME_DAEMON_SOCKETS,
  HOME_SESSION_SOCKETS, TMP_SESSION_PREFIXES, TMP_USER_PREFIXES, TMP_SESSION_DIRS, ancestorsOf,
  HOME_CACHES, HOME_INSTALLS, HOME_SECRETS,
  linuxArgs, linuxPlan, linuxWrap, scanGit, scanGitAsync, submodulePaths, submodulePathsAsync, gitfileTarget, SUBMODULE_LIMITS, tempFolder, stampOf, stampOfAsync, desktopSockets, probeLinux, probeReason, SandboxError,
  BWRAP_PATHS, PASTA_PATHS, PASTA_ARGS, PROBE_ARGS, GIT_SEARCH, GIT_SEARCH_ASYNC, SETTINGS_FILE, LINUX_HOME_CACHES, LINUX_HOME_SECRETS,
  LINUX_DESKTOP_COMMANDS, LINUX_DAEMON_SOCKETS, LINUX_RESOLVER_SOCKETS, LINUX_SESSION_DIRS,
};
