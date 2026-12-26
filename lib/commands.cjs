'use strict';
// How commands are started, for the model's foreground commands (lib/workspace.cjs run()) and
// its background jobs (lib/jobs.cjs): the shell line, optionally in a terminal and in the
// sandbox (lib/sandbox.cjs), and what their output looks like to the model.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const sandbox = require('./sandbox.cjs');

// A terminal for the command, through script(1). script cannot take the socket Node gives as
// stdin ("Operation not supported on socket"), so input reaches it through cat on a pipe; the
// terminal is 120 × 40, and the command runs with `eval` so it is never re-quoted.
// script starts the command in a session (and process group) of its own, so a signal to the
// wrapper's group never reaches it: a program that ignores the terminal's hangup (nohup,
// gunicorn) outlived Stop and time limits. So the terminal's shell first writes its process id,
// which is also its group's, to descriptor GROUP_FD when the caller opened one (TERMINAL_STDIO),
// and closes it before the command runs (watchTerminalGroup).
const GROUP_FD = 3;
const TERMINAL_STDIO = Object.freeze(['pipe', 'pipe', 'pipe', 'pipe']);
const TTY_WRAPPER = '/usr/bin/script -q /dev/null /bin/zsh -f -c \'{ print -r -- $$ >&3; } 2>/dev/null; exec 3>&-; stty cols 120 rows 40 2>/dev/null; eval "$1"\' zsh "$1" < <(cat 2>/dev/null)';
// Linux's script (util-linux) takes the command as one -c string, run by $SHELL: the command
// reaches it in a variable, never pasted in, and -e passes its exit code on. It reads Node's stdin
// socket as it is (no < <(cat), which bash would wait for after the command ended). $0 is the
// shell the wrapper runs in, which then runs the command too.
const LINUX_TTY_WRAPPER = 'SCALEMAX_TTY_COMMAND="$1" SHELL="$0" /usr/bin/script -q -e -c \'{ echo $$ >&3; } 2>/dev/null; exec 3>&-; stty cols 120 rows 40 2>/dev/null; c=$SCALEMAX_TTY_COMMAND; unset SCALEMAX_TTY_COMMAND; eval "$c"\' /dev/null';
const LINUX_BASH = '/bin/bash';
// bash reads no start-up file for a command: run with -c and its input a socket (Node's pipes are
// sockets on Linux), bash takes itself for one started by rshd/sshd and reads ~/.bashrc (and
// /etc/bash.bashrc), so the user's shell set-up ran in every model command, job and hook (and
// inside the sandbox, the project-as-home's .bashrc). The app passes the login shell's PATH
// itself (lib/shell-path.cjs), as zsh -f does on macOS. BASH_ENV and ENV are never in the
// environments the callers build (they are lists of names).
const LINUX_BASH_FLAGS = Object.freeze(['--noprofile', '--norc']);
const LINUX_SCRIPT = '/usr/bin/script';

const CMD_EXE = 'C:\\Windows\\System32\\cmd.exe';

/** Whether commands can run in a terminal here: macOS, and Linux with script(1). */
function ttySupported({ platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform === 'darwin') return true;
  return platform === 'linux' && exists(LINUX_SCRIPT);
}

/**
 * The program and arguments that run a shell command line. On Windows the line goes to cmd.exe
 * in quotes, as Node's own `shell: true` does, and must be spawned with windowsVerbatimArguments
 * (commandLine says so): Node's usual quoting (\") is not what cmd.exe reads. On Linux the shell
 * is bash (as Terminal opens it there), or sh where there is none.
 */
function shellArgv(command, { tty = false, platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform === 'win32') return [CMD_EXE, '/d', '/s', '/c', `"${command}"`];
  if (platform === 'darwin') {
    if (tty) return ['/bin/zsh', '-f', '-c', TTY_WRAPPER, 'zsh', command];
    return ['/bin/zsh', '-f', '-c', command];
  }
  if (platform === 'linux') {
    const bash = exists(LINUX_BASH);
    const shell = bash ? LINUX_BASH : '/bin/sh';
    const flags = bash ? LINUX_BASH_FLAGS : [];
    if (tty && exists(LINUX_SCRIPT)) return [shell, ...flags, '-c', LINUX_TTY_WRAPPER, shell, command];
    return [shell, ...flags, '-c', command];
  }
  return ['/bin/sh', '-c', command];
}

/**
 * { file, args, windowsVerbatimArguments, terminalGroup } for spawn: the command's shell line, in
 * a terminal when `tty` (where ttySupported) and in the sandbox when `box` is given
 * ({ project, network, appData }). terminalGroup (true, or absent): the terminal's shell reports
 * its process group on GROUP_FD (spawn with TERMINAL_STDIO then). Not inside bubblewrap, where the command has a
 * process namespace of its own and its number would name some other process here; there
 * stopping bwrap ends everything inside (--die-with-parent, --unshare-pid).
 */
function commandLine(command, { tty = false, box = null, stdin = 'closed', platform = process.platform, exists = fs.existsSync } = {}) {
  // The virtual machine (lib/vm/index.cjs seat()) in place of the host sandbox: the program
  // that starts the command in the guest. `placeholders` (the empty ones the guest may make for
  // its top .git and hook settings) makes the caller treat it as a sandboxed command for
  // lib/sandbox-guard.cjs, as it can write the project; its input stays a
  // pipe (stdinPipe) for as long as it runs, since the guest ends the command when that closes;
  // `release` lets go of the machine when it ended.
  if (box && box.vm) {
    const line = box.vm.commandLine(command, { root: box.project, tty: Boolean(tty), stdin });
    return {
      file: line.file, args: line.args, env: line.env || {}, windowsVerbatimArguments: false,
      placeholders: Array.isArray(line.placeholders) ? line.placeholders : [], scan: box.scan || null, release: line.release, stdinPipe: true, vm: true,
    };
  }
  const terminal = Boolean(tty) && ttySupported({ platform, exists });
  const argv = shellArgv(command, { tty: terminal, platform, exists });
  const group = terminal && !(box && platform === 'linux') ? { terminalGroup: true } : {};
  if (box) return { ...sandbox.wrap(argv, { ...box, platform }), windowsVerbatimArguments: false, ...group };
  return { file: argv[0], args: argv.slice(1), windowsVerbatimArguments: platform === 'win32', ...group };
}

// Windows programs need these to start at all (without SystemRoot even Node and cmd.exe fail),
// so the small environment the model's commands, hooks and MCP servers get keeps them there.
const WINDOWS_ENV_KEYS = Object.freeze([
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'TEMP', 'TMP', 'OS', 'PUBLIC',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'COMPUTERNAME',
]);

/** The Windows variables of `env` (Windows names are case-insensitive); nothing elsewhere. */
function platformEnvironment({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return {};
  const byName = new Map(Object.keys(env).map((key) => [key.toUpperCase(), key]));
  const out = {};
  for (const key of WINDOWS_ENV_KEYS) {
    const actual = byName.get(key.toUpperCase());
    if (actual !== undefined && typeof env[actual] === 'string') out[key] = env[actual];
  }
  return out;
}

// cmd.exe's special characters, escaped with ^ (the rules cross-spawn uses).
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function cmdArgument(arg, doubleEscape) {
  let text = String(arg);
  // Backslashes before a quote, or at the end (before the closing quote), are doubled.
  text = text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1');
  text = `"${text}"`.replace(CMD_META, '^$1');
  return doubleEscape ? text.replace(CMD_META, '^$1') : text;
}

const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
// Every process as "number parent's-number milliseconds-since-1970", one a line.
const WINDOWS_PROCESSES = "Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
// PowerShell needs over five seconds when it was not used for a while: nothing on the screen waits for it.
const WINDOWS_LIST_MS = 30_000;
// Two clocks are compared, one of them moving in steps of 15 ms.
const WINDOWS_CLOCK_MS = 50;
const windowsSearches = new Set();

/** Runs a Windows program to its end: { code, out }; code is null when it could not run. Never rejects. */
function windowsRun(file, args, { spawnImpl, timeout }) {
  return new Promise((resolve) => {
    let out = '';
    try {
      const child = spawnImpl(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout });
      child.stdout?.on('data', (chunk) => { out += chunk; });
      child.on('error', () => resolve({ code: null, out }));
      child.on('close', (code) => resolve({ code, out }));
    } catch {
      resolve({ code: null, out });
    }
  });
}

// taskkill for these trees. It names each process it ended, and that one's parent, in the language of the computer.
async function windowsTaskkill(pids, { spawnImpl, now }) {
  const from = now();
  const { code, out } = await windowsRun('C:\\Windows\\System32\\taskkill.exe', [...pids.flatMap((pid) => ['/pid', String(pid)]), '/T', '/F'], { spawnImpl, timeout: 5000 });
  const named = (out.match(/\d+/g) || []).map(Number);
  const numbers = new Set(named.length ? [...pids, ...named] : []);
  numbers.delete(process.pid);
  return { worked: code === 0, numbers, from, to: now() + WINDOWS_CLOCK_MS };
}

// What a tree started while taskkill was at work: its parent is one that taskkill ended, and it began in that
// short time. Both must hold, since Windows gives the number of a process that is gone to another one.
async function windowsSlipped(first, tools) {
  let ended = first;
  for (let round = 0; round < 3 && ended.numbers.size; round += 1) {
    const { out } = await windowsRun(WINDOWS_POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESSES], { spawnImpl: tools.spawnImpl, timeout: WINDOWS_LIST_MS });
    const { numbers, from, to } = ended;
    const rows = out.split(/\r?\n/).map((line) => line.trim().split(' ').map(Number)).filter((row) => row.length === 3 && row.every(Number.isSafeInteger));
    // (An ended one's number that is there again is another process: what that one starts is its own.)
    for (const [pid, , born] of rows) if (born >= first.from) numbers.delete(pid);
    const left = rows.filter(([pid, parent, born]) => pid > 4 && pid !== process.pid && numbers.has(parent) && born >= from && born <= to);
    if (!left.length) return;
    // (A command line has an end.)
    ended = await windowsTaskkill(left.slice(0, 500).map(([pid]) => pid), tools);
  }
}

/**
 * Ends a process and everything it started, on Windows. There are no process groups there: a
 * command's cmd.exe dies alone, and what it started (a dev server, the node behind npx) keeps
 * running and keeps its folder busy. taskkill /T ends the whole tree, which it finds only while the
 * process itself is still there: so nothing else may end that one beside it. `orElse` is called when
 * taskkill could not do it. Resolves once it has ended: true when it worked. Never rejects.
 *
 * taskkill looks once and then ends what it saw, the process itself last: what that one starts in
 * between goes on. With `slipped` it is looked for and ended afterwards, and nobody waits for it
 * but windowsSettled().
 */
function windowsKillTree(pid, { spawnImpl = childProcess.spawn, orElse = () => {}, slipped = false, now = Date.now } = {}) {
  const tools = { spawnImpl, now };
  const first = Number.isInteger(pid) && pid > 0 ? windowsTaskkill([pid], tools) : Promise.resolve({ worked: false, numbers: new Set() });
  if (slipped) {
    // (Known from the start: a command can be over before the taskkill that ended it.)
    const search = first.then((ended) => windowsSlipped(ended, tools)).catch(() => {}).finally(() => windowsSearches.delete(search));
    windowsSearches.add(search);
  }
  return first.then(({ worked }) => {
    try { if (!worked) orElse(); } catch { /* already gone */ }
    return worked;
  });
}

/** Nothing of a command that was stopped is left on Windows: for whoever removes its folder next. After `ms` at the latest. */
async function windowsSettled(ms = 12_000) {
  if (!windowsSearches.size) return;
  let timer = null;
  await Promise.race([Promise.all([...windowsSearches]), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

/**
 * How to start `command args` without a shell on Windows. npx, npm, pnpm, yarn and uvx are .cmd
 * scripts there, which Node starts only through cmd.exe: the program is looked up on PATH (with
 * PATHEXT), and a script gets a cmd.exe line with each argument quoted and escaped, so no argument
 * can add a command of its own. Elsewhere, and for a real program, nothing changes.
 * @returns {{ file: string, args: string[], windowsVerbatimArguments: boolean }}
 */
function windowsProgram(command, args = [], { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const plain = { file: command, args, windowsVerbatimArguments: false };
  if (platform !== 'win32' || typeof command !== 'string' || !command) return plain;
  const vars = platformEnvironment({ platform, env });
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
  const extensions = (vars.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = /[\\/]/.test(command) || path.win32.isAbsolute(command)
    ? [command]
    : String((pathKey && env[pathKey]) || '').split(';').filter(Boolean).map((dir) => path.win32.join(dir, command));
  let found = null;
  for (const base of candidates) {
    const names = path.win32.extname(base) ? [base] : extensions.map((ext) => `${base}${ext.toLowerCase()}`);
    found = names.find((name) => exists(name)) || null;
    if (found) break;
  }
  if (!found || !/\.(?:cmd|bat)$/i.test(found)) return found ? { ...plain, file: found } : plain;
  // A shim in node_modules\.bin runs the line through cmd.exe once more.
  const shim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(found);
  const line = [path.win32.normalize(found).replace(CMD_META, '^$1'), ...args.map((arg) => cmdArgument(arg, shim))].join(' ');
  return { file: CMD_EXE, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

/**
 * Calls `onGroup(pid)` once with the process group of a terminal command (TTY_WRAPPER), as its
 * shell reported it on descriptor GROUP_FD of `child` (spawned with TERMINAL_STDIO). Only the first
 * line counts: the shell closes the descriptor before the command itself runs.
 */
function watchTerminalGroup(child, onGroup) {
  const stream = child?.stdio?.[GROUP_FD];
  if (!stream || typeof stream.on !== 'function') return;
  let text = '';
  stream.on('error', () => { /* the wrapper ended */ });
  stream.on('data', (chunk) => {
    if (text === null) return;
    text += String(chunk);
    const match = /^(\d{1,9})\n/.exec(text);
    if (!match && text.length < 16) return;
    text = null;
    stream.destroy();
    const pid = match ? Number(match[1]) : 0;
    if (pid > 1) onGroup(pid);
  });
}

/**
 * Terminal output as plain text: colour and cursor codes removed, CRLF as LF, and a line that
 * was redrawn in place (progress bars) as what it finally showed.
 */
function cleanOutput(text) {
  const value = String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b[@-Z\\-_=>]/g, '')
    .replace(/\r+\n/g, '\n');
  return value.split('\n').map((line) => {
    const cut = line.lastIndexOf('\r');
    // "\r" at the very end is a line still being drawn: keep what was there.
    const shown = cut < 0 ? line : cut === line.length - 1 ? line.slice(line.lastIndexOf('\r', cut - 1) + 1, cut) : line.slice(cut + 1);
    return shown.replace(/[^\n]\x08/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  }).join('\n');
}

module.exports = {
  shellArgv, commandLine, ttySupported, cleanOutput, watchTerminalGroup, platformEnvironment, windowsProgram, windowsKillTree, windowsSettled,
  TTY_WRAPPER, LINUX_TTY_WRAPPER, LINUX_BASH_FLAGS, TERMINAL_STDIO, GROUP_FD, WINDOWS_ENV_KEYS,
};
