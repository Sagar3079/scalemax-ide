'use strict';
// Ends a command with everything it started. A command leads a process group of its own
// (`detached`), but what it starts may lead another one, as the scripts of a task runner do, and no
// signal to the first group reaches those. So it is asked first (SIGTERM to its group: a runner then
// ends its scripts, a server cleans up), and what is still there after a moment is ended, each with
// its group. Whose child a process is can only be seen while its parent lives: it is noted before the
// first signal. What left the command long ago on purpose (a daemon) is not part of it any more.
const childProcess = require('node:child_process');
const { windowsKillTree } = require('./commands.cjs');

const GRACE_MS = 1500;
// How long what was killed may take to be gone, and how often it is looked at.
const LAST_MS = 1000;
const LOOK_MS = 40;

/** Every process as { pid, parent, group }; none when they cannot be listed (its groups are known then). */
function processes() {
  const { stdout } = childProcess.spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 1000, maxBuffer: 16 * 1024 * 1024 });
  return String(stdout || '').split('\n').map((line) => line.trim().split(/\s+/).map(Number))
    .filter((row) => row.length === 3 && row.every(Number.isInteger)).map(([pid, parent, group]) => ({ pid, parent, group }));
}

/** Whether there is a process (or, for a negative number, a group) of that number to send to. */
function send(id, signal = 0) {
  try {
    process.kill(id, signal);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Whether anything of a command's process group is still there. Never on Windows, which has none. */
const groupLives = (group, platform = process.platform) => platform !== 'win32' && group > 1 && send(-group);

// pid -> group of everything in the command's groups, of what was `known` before, and of what they started.
function family(rows, groups, known) {
  const own = rows.find((row) => row.pid === process.pid)?.group;
  const found = new Map();
  const add = (row) => { if (!found.has(row.pid) && row.group !== own) found.set(row.pid, row.group); };
  // (Another process may have an old number by now: not in the same group. One of a command's own may lead
  // a group since it was noted.)
  for (const row of rows) if (groups.includes(row.group) || (known.has(row.pid) && [known.get(row.pid), row.pid].includes(row.group))) add(row);
  for (const pid of found.keys()) for (const row of rows) if (row.parent === pid) add(row);
  return found;
}

/**
 * Ends `child` (started as the leader of a group) and all it started.
 * @param {{ pid?: number, kill?: Function }} child
 * @param {{ groups?: Set<number>, graceMs?: number, platform?: string }} [options] groups: others the
 *   command has (its terminal's, lib/commands.cjs); one that becomes known later may still be added
 * @returns {{ done: Promise<void>, now: () => void }} done: nothing of it is left (or it cannot be
 *   ended, after at most graceMs and a second); now(): no more time, it is killed at once
 */
function endTree(child, { groups = new Set(), graceMs = GRACE_MS, platform = process.platform, spawnImpl } = {}) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 1) return { done: Promise.resolve(), now() {} };
  // Windows has no groups, and no way to ask: taskkill ends the tree. The command itself is killed only
  // when that failed, since without it nobody finds what it started.
  if (platform === 'win32') return { done: windowsKillTree(pid, { spawnImpl, slipped: true, orElse: () => child.kill?.('SIGKILL') }), now() {} };
  const own = () => [pid, ...groups];
  let known = family(processes(), own(), new Map());
  let killed = false;
  let until = Date.now() + graceMs;
  function now() {
    const rows = processes();
    if (rows.length) known = family(rows, own(), known);
    for (const group of new Set([...own(), ...known.values()])) send(-group, 'SIGKILL');
    for (const one of known.keys()) send(one, 'SIGKILL');
    if (!killed) until = Date.now() + LAST_MS;
    killed = true;
  }
  for (const group of own()) send(-group, 'SIGTERM');
  const done = new Promise((resolve) => {
    const look = () => {
      const left = own().some((group) => send(-group)) || [...known.keys()].some((one) => send(one));
      if (!left || (killed && Date.now() >= until)) {
        resolve();
        return;
      }
      if (Date.now() >= until) now();
      setTimeout(look, LOOK_MS);
    };
    look();
  });
  return { done, now };
}

module.exports = { endTree, groupLives, GRACE_MS };
