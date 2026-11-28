'use strict';
// After the Linux sandbox (lib/sandbox.cjs linuxPlan): bubblewrap's mounts protect paths that
// exist when a command starts, so this checks what a sandboxed command might still have made in
// its project that runs code later outside the sandbox: a .git entry that was not there (a nested
// repository, a .git file or link), a changed .git, commondir or config.worktree, a new or changed
// .scalemax/settings.json. Such an entry is set aside (renamed to <name>.scalemax-set-aside-<time>,
// so Git and the hooks no longer see it) and reported to the model with the command's output.
// The check runs when a sandboxed command ends, and before ScaleMax itself runs Git or a hook in
// that folder while one is still running. It also removes the placeholders bwrap made for the
// read-only mounts (empty folders and files) once the last sandboxed command of the folder ended.
//
// While a sandboxed command runs, the same kinds of entries made outside the sandbox (the user's
// own `git init` in a subfolder) are set aside too, and reported: rename them back to keep them.
// ScaleMax's own saves of .scalemax/settings.json are acknowledged (acknowledge()).
const fs = require('node:fs');
const path = require('node:path');
const { scanGit, stampOf } = require('./sandbox.cjs');

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
}

/**
 * @param {{ io?: typeof fs, now?: () => number, scan?: (root: string, io: typeof fs) => { stamps: Map<string,string> } }} [options]
 */
function createGuard({ io = fs, now = Date.now, scan = scanGit } = {}) {
  // root → { active, baseline: Map(path → stamp), placeholders: Set, notes: [] }
  const roots = new Map();

  function setAside(root, entry) {
    const current = scan(root, io).stamps;
    for (const [file, stamp] of current) {
      if (entry.placeholders.has(file) || entry.baseline.get(file) === stamp) continue;
      // An empty placeholder of another command's run that is now gone, or a file inside an
      // entry already moved, is skipped by the rename failing.
      const target = `${file}.scalemax-set-aside-${now()}`;
      try {
        io.renameSync(file, target);
        entry.notes.push(path.relative(root, file) || file);
      } catch { /* gone already */ }
    }
    entry.baseline = scan(root, io).stamps;
  }

  /**
   * A sandboxed command starts in `root`; `placeholders` are the paths bwrap will create there.
   * `scan` (linuxPlan's, taken just before) is the baseline when the folder has no other.
   */
  function begin(root, { placeholders = [], scan: before = null } = {}) {
    let entry = roots.get(root);
    if (!entry) {
      entry = { active: 0, baseline: before?.stamps ? new Map(before.stamps) : scan(root, io).stamps, placeholders: new Set(), notes: [] };
      roots.set(root, entry);
    }
    entry.active += 1;
    for (const file of placeholders) entry.placeholders.add(file);
    return { root, ended: false };
  }

  /** The command ended: check, and with the folder's last one, remove the placeholders. Returns the report, or ''. */
  function end(ticket) {
    if (!ticket || ticket.ended) return '';
    ticket.ended = true;
    const entry = roots.get(ticket.root);
    if (!entry) return '';
    entry.active -= 1;
    try { setAside(ticket.root, entry); } catch { /* the folder is gone */ }
    if (entry.active > 0) return report(entry);
    for (const file of entry.placeholders) removePlaceholder(file);
    roots.delete(ticket.root);
    return report(entry);
  }

  function removePlaceholder(file) {
    try {
      const stat = io.lstatSync(file);
      if (stat.isDirectory()) io.rmdirSync(file); // only when still empty
      else if (stat.isFile() && stat.size === 0) io.unlinkSync(file);
    } catch { /* not empty, or gone: left as it is */ }
  }

  function report(entry) {
    const names = entry.notes.splice(0);
    if (!names.length) return '';
    return `[ScaleMax: set aside ${names.join(', ')}: a Git folder or file or the hooks settings appeared or changed while a sandboxed command ran, and would run code outside the sandbox later. Each was renamed to <name>.scalemax-set-aside-<time>; tell the user, who can rename it back if they made it.]`;
  }

  /**
   * Before ScaleMax runs Git or a hook in `folder`: checks every folder with a sandboxed command
   * running that holds it or lies in it. The report waits for that command's end.
   */
  function check(folder) {
    if (typeof folder !== 'string' || !roots.size) return;
    for (const [root, entry] of roots) {
      if (within(folder, root) || within(root, folder)) {
        try { setAside(root, entry); } catch { /* the folder is gone */ }
      }
    }
  }

  /** ScaleMax itself saved `file` (outside the sandbox): it is the new baseline. */
  function acknowledge(file) {
    if (typeof file !== 'string' || !roots.size) return;
    for (const [root, entry] of roots) {
      if (!within(file, root)) continue;
      const stamp = stampOf(file, io);
      if (stamp) entry.baseline.set(file, stamp);
    }
  }

  return { begin, end, check, acknowledge, active: () => [...roots.keys()] };
}

const guard = createGuard();

module.exports = { createGuard, guard };
