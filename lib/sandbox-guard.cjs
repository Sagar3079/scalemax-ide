'use strict';
// After the Linux sandbox (lib/sandbox.cjs linuxPlan). bubblewrap's mounts protect paths that
// exist when a command starts, so a sandboxed command might still make, in its project, something
// that runs code later outside the sandbox: a .git (a nested repository, a submodule's .git, a
// .git file or link), a commondir or config.worktree in a Git folder, or .scalemax/settings.json.
//
// The guard never moves or deletes anything by itself (only the placeholders bwrap made). It keeps
// a baseline of those entries per folder, taken when the folder is opened and again after every
// approved outside-sandbox command or Git action ScaleMax runs for the user. An entry that is new
// or changed against it, found after a sandboxed command ran, is untrusted:
//   - ScaleMax refuses its own Git calls and hook runs in that folder (GIT_UNSAFE) until the user
//     decides in the window: Trust it (it joins the baseline) or Set aside (it is renamed to
//     <name>.scalemax-set-aside-<time>, only while no sandboxed command runs there, and only after
//     every folder on the way was checked to be a real folder inside the project);
//   - the window hears it at once (onChange) and the model with the command's result.
// The same goes when the search could not finish (too many folders, or out of time): Git and hooks
// wait, as a Git folder past the search could be anything. A Git folder holding index.lock (an
// operation in progress) is looked at again shortly, and Git waits meanwhile. While an approved
// outside command runs, what appears is held (Git waits) and joins the baseline when it ends (so
// a sandboxed job running at the same time could slip something in then: the price of not
// questioning the user's own approved work).
//
// The search is asynchronous and bounded in time (lib/sandbox.cjs scanGitAsync), and its result
// is reused until a sandboxed command starts, runs or ends there.
const fs = require('node:fs');
const path = require('node:path');
const { scanGitAsync, stampOf, tempFolder, GIT_SEARCH } = require('./sandbox.cjs');

const RECHECK_MS = 2000;
const TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TEMP_MAX_BYTES = 1024 * 1024 * 1024;

class GuardError extends Error {
  constructor(message, code = 'GIT_UNSAFE') {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
}

/**
 * @param {{ io?: typeof fs, fsp?: typeof fs.promises, now?: () => number, budgetMs?: number,
 *   scan?: Function, onChange?: (list: object[]) => void, storeFile?: string|null,
 *   setTimer?: typeof setTimeout, enabled?: boolean }} [options]
 */
function createGuard({
  io = fs, fsp = fs.promises, now = Date.now, budgetMs = 2000, scan = null, onChange = () => {}, storeFile = null,
  setTimer = setTimeout, enabled = process.platform === 'linux',
} = {}) {
  let testSearch = null;
  const search = (root) => (testSearch || scan || ((folder) => scanGitAsync(folder, { fsp, budgetMs, now })))(root);
  // root → folder state (see track()).
  const roots = new Map();
  let changeListener = onChange;

  function track(root, baseline = null) {
    let entry = roots.get(root);
    if (!entry) {
      entry = {
        baseline: baseline ? new Map(baseline) : null,
        sandboxed: 0, outside: 0,
        dirty: true, scanning: null, incomplete: false,
        untrusted: new Map(), pending: new Set(), placeholders: new Set(), labels: new Set(), recheck: null,
      };
      roots.set(root, entry);
    }
    return entry;
  }

  // ---- placeholders (also after a crash) -----------------------------------------------------
  function readStore() {
    if (!storeFile) return [];
    try {
      const list = JSON.parse(io.readFileSync(storeFile, 'utf8'));
      return Array.isArray(list) ? list.filter((item) => typeof item === 'string' && path.isAbsolute(item)) : [];
    } catch {
      return [];
    }
  }
  function writeStore(list) {
    if (!storeFile) return;
    try {
      io.mkdirSync(path.dirname(storeFile), { recursive: true });
      io.writeFileSync(storeFile, `${JSON.stringify([...new Set(list)])}\n`, { mode: 0o600 });
    } catch { /* best effort: the next open cleans what it finds */ }
  }
  /** Removes placeholders that are still empty, deepest first (a settings file before its folder). */
  function removePlaceholders(files) {
    const kept = [];
    for (const file of [...files].sort((a, b) => b.split(path.sep).length - a.split(path.sep).length)) {
      try {
        const stat = io.lstatSync(file);
        if (stat.isDirectory()) io.rmdirSync(file); // only when still empty
        else if (stat.isFile() && stat.size === 0) io.unlinkSync(file);
        else kept.push(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') kept.push(file);
      }
    }
    return kept;
  }
  /** Placeholders a crash left: all of them (app start), or those in `root` (a folder opened). */
  function cleanPlaceholders(root = null) {
    const listed = readStore();
    const busy = (file) => [...roots].some(([folder, entry]) => entry.sandboxed > 0 && within(file, folder));
    const mine = listed.filter((file) => (!root || within(file, root)) && !busy(file));
    removePlaceholders(mine);
    writeStore(listed.filter((file) => !mine.includes(file)));
  }

  // ---- what is found -------------------------------------------------------------------------
  function view() {
    const list = [];
    for (const [root, entry] of roots) {
      for (const [file, item] of entry.untrusted) list.push({ root, path: file, relative: path.relative(root, file), source: item.source, kind: 'untrusted', canSetAside: entry.sandboxed === 0 });
      for (const file of entry.pending) list.push({ root, path: file, relative: path.relative(root, file), source: '', kind: 'pending', canSetAside: false });
      if (entry.incomplete) list.push({ root, path: root, relative: '', source: '', kind: 'incomplete', canSetAside: false });
    }
    return list;
  }
  function changed() {
    try { changeListener(view()); } catch { /* the window is gone */ }
  }
  function sourceText(entry) {
    const labels = [...entry.labels].slice(-3);
    return labels.length ? `a sandboxed command (${labels.join('; ')})` : 'a sandboxed command';
  }
  function busyGit(file) {
    // An operation in progress keeps index.lock in its Git folder.
    const gitDir = path.basename(file) === '.git' ? file : path.dirname(file);
    try { return io.lstatSync(path.join(gitDir, 'index.lock')).isFile(); } catch { return false; }
  }

  /** Compares a search with the baseline; returns whether anything new is untrusted. */
  function evaluate(root, entry, found) {
    entry.incomplete = !found.complete;
    let fresh = false;
    const seen = new Set();
    for (const [file, stamp] of found.stamps) {
      seen.add(file);
      if (entry.baseline?.get(file) === stamp || entry.placeholders.has(file)) {
        entry.untrusted.delete(file);
        entry.pending.delete(file);
        continue;
      }
      if (entry.untrusted.get(file)?.stamp === stamp) continue;
      if (entry.outside > 0) {
        entry.pending.add(file);
        continue;
      }
      if (busyGit(file)) {
        entry.pending.add(file);
        if (!entry.recheck) {
          entry.recheck = setTimer(() => { entry.recheck = null; entry.dirty = true; check(root).catch(() => {}); }, RECHECK_MS);
          entry.recheck?.unref?.();
        }
        continue;
      }
      entry.pending.delete(file);
      entry.untrusted.set(file, { stamp, source: sourceText(entry) });
      fresh = true;
    }
    for (const file of [...entry.untrusted.keys()]) if (!seen.has(file)) entry.untrusted.delete(file);
    for (const file of [...entry.pending]) if (!seen.has(file)) entry.pending.delete(file);
    if (!entry.untrusted.size && !entry.pending.size && entry.sandboxed === 0) entry.labels.clear();
    return fresh;
  }

  /** Searches `root` again unless nothing ran there since the last search (one search at a time). */
  async function refresh(root, entry, { force = false } = {}) {
    // Reused while nothing ran; searched again while something is refused, so it clears as soon
    // as the user removed it.
    const settled = !entry.untrusted.size && !entry.pending.size && !entry.incomplete;
    if (!force && !entry.dirty && entry.sandboxed === 0 && entry.baseline && settled) return;
    if (entry.scanning) return entry.scanning;
    entry.dirty = false;
    entry.scanning = (async () => {
      try {
        const found = await search(root);
        if (!entry.baseline) {
          entry.baseline = new Map(found.stamps);
          entry.incomplete = !found.complete;
          return;
        }
        const before = JSON.stringify(view());
        evaluate(root, entry, found);
        if (JSON.stringify(view()) !== before) changed();
      } catch {
        entry.dirty = true;
      } finally {
        entry.scanning = null;
      }
    })();
    return entry.scanning;
  }

  function refusal(root, entry) {
    if (entry.incomplete) {
      return `ScaleMax could not finish checking ${root} for Git folders a sandboxed command may have made (more than ${GIT_SEARCH.folders} folders, or it took too long), so it does not run Git or hooks there for now. Remove folders the commands made, or open a smaller folder.`;
    }
    const untrusted = [...entry.untrusted.keys()].map((file) => path.relative(root, file));
    if (untrusted.length) {
      return `${untrusted.slice(0, 5).join(', ')} appeared or changed while a sandboxed command ran, and Git or a hook would run code it holds outside the sandbox. ScaleMax does not run Git or hooks in this folder until the user chooses Trust it or Set aside in the window.`;
    }
    const pending = [...entry.pending].map((file) => path.relative(root, file));
    if (pending.length) return `ScaleMax is waiting for Git work in progress (${pending.slice(0, 5).join(', ')}) before it runs Git or hooks in this folder. Try again in a moment.`;
    return '';
  }

  // ---- the API -------------------------------------------------------------------------------
  /** A folder is opened: placeholders a crash left there go, and the baseline is taken. */
  async function open(root) {
    if (!enabled || typeof root !== 'string' || !path.isAbsolute(root)) return;
    cleanPlaceholders(root);
    const entry = track(root);
    if (entry.sandboxed === 0 && entry.outside === 0 && !entry.untrusted.size) {
      entry.baseline = null;
      await refresh(root, entry, { force: true });
    }
  }

  /** The search linuxPlan needs just before a sandboxed command starts (asynchronous). */
  async function prepare(root) {
    return search(root);
  }

  /**
   * A sandboxed command starts in `root`: `placeholders` are the paths bwrap will create, `scan`
   * (linuxPlan's) is the baseline when the folder has none yet, `label` names the command.
   */
  function begin(root, { placeholders = [], scan: before = null, label = '' } = {}) {
    const entry = track(root, enabled && before?.stamps ? before.stamps : null);
    entry.sandboxed += 1;
    entry.dirty = true;
    if (label) entry.labels.add(String(label).replace(/\s+/g, ' ').slice(0, 80));
    for (const file of placeholders) entry.placeholders.add(file);
    if (placeholders.length) writeStore([...readStore(), ...placeholders]);
    return { root, ended: false };
  }

  /**
   * The command ended: with the folder's last one its placeholders go; then the folder is checked.
   * Resolves the note for the model ('' when nothing is untrusted).
   */
  async function end(ticket) {
    if (!ticket || ticket.ended) return '';
    ticket.ended = true;
    const entry = roots.get(ticket.root);
    if (!entry) return '';
    entry.sandboxed = Math.max(0, entry.sandboxed - 1);
    entry.dirty = true;
    if (entry.sandboxed === 0 && entry.placeholders.size) {
      const files = [...entry.placeholders];
      const kept = removePlaceholders(files);
      entry.placeholders = new Set(kept);
      writeStore(readStore().filter((file) => !files.includes(file) || kept.includes(file)));
    }
    if (!enabled) return '';
    await refresh(ticket.root, entry, { force: true });
    if (entry.sandboxed === 0) capTemp(ticket.root).catch(() => {});
    const reason = refusal(ticket.root, entry);
    changed();
    return reason ? `[ScaleMax: ${reason}]` : '';
  }

  /**
   * An approved command outside the sandbox, or a Git action for the user, runs in `folder`:
   * what appears meanwhile is held, and joins the baseline when it ends. Returns { done() }.
   */
  function outside(folder) {
    if (!enabled || typeof folder !== 'string') return { done: async () => {} };
    const related = [...roots].filter(([root]) => within(folder, root) || within(root, folder)).map(([root]) => root);
    if (!related.length && path.isAbsolute(folder)) related.push(folder);
    const entries = related.map((root) => [root, track(root)]);
    for (const [, entry] of entries) entry.outside += 1;
    let finished = false;
    return {
      done: async () => {
        if (finished) return;
        finished = true;
        for (const [root, entry] of entries) {
          entry.outside = Math.max(0, entry.outside - 1);
          if (entry.outside > 0) continue;
          try {
            const found = await search(root);
            if (!entry.baseline) entry.baseline = new Map();
            entry.incomplete = !found.complete;
            for (const [file, stamp] of found.stamps) {
              if (entry.untrusted.has(file) || entry.placeholders.has(file)) continue;
              entry.baseline.set(file, stamp);
            }
            entry.pending.clear();
            entry.dirty = false;
          } catch {
            entry.dirty = true;
          }
          changed();
        }
      },
    };
  }

  /**
   * Before ScaleMax runs Git or a hook in `folder`: throws GuardError (GIT_UNSAFE) while something
   * there is untrusted, held or unchecked. Searches again only when a sandboxed command ran.
   */
  async function check(folder) {
    if (!enabled || typeof folder !== 'string' || !roots.size) return;
    for (const [root, entry] of roots) {
      if (!(within(folder, root) || within(root, folder))) continue;
      await refresh(root, entry);
      const reason = refusal(root, entry);
      if (reason) throw new GuardError(reason);
    }
  }

  /** The user trusts `file`: it joins the baseline as it is now. */
  function trust(root, file) {
    const entry = roots.get(root);
    const item = entry?.untrusted.get(file);
    if (!item) throw new GuardError('Nothing to trust there.', 'GUARD_UNKNOWN');
    const stamp = stampOf(file, io);
    if (stamp && stamp !== item.stamp) {
      item.stamp = stamp;
      changed();
      throw new GuardError(`${path.relative(root, file)} changed again; look at it once more before trusting it.`, 'GUARD_CHANGED');
    }
    if (stamp) entry.baseline.set(file, stamp);
    entry.untrusted.delete(file);
    changed();
  }

  /**
   * The user sets `file` aside: renamed beside itself, after checking that every folder from the
   * project to it is a real folder (no link) inside the project, and that it is what was found.
   * Refused while a sandboxed command runs there (one could swap a folder for a link meanwhile).
   */
  function setAside(root, file) {
    const entry = roots.get(root);
    const item = entry?.untrusted.get(file);
    if (!item) throw new GuardError('Nothing to set aside there.', 'GUARD_UNKNOWN');
    if (entry.sandboxed > 0) throw new GuardError('A sandboxed command is still running in this folder. Stop it first, then set this aside.', 'GUARD_BUSY');
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new GuardError('That path is not inside the project.', 'GUARD_OUTSIDE');
    let current = root;
    const parts = relative.split(path.sep);
    try {
      if (!io.lstatSync(root).isDirectory()) throw new Error('root');
      for (const part of parts.slice(0, -1)) {
        current = path.join(current, part);
        const stat = io.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new GuardError(`${path.relative(root, current)} is not a real folder of the project (a link?), so nothing was renamed.`, 'GUARD_LINK');
      }
      const realParent = io.realpathSync.native ? io.realpathSync.native(path.dirname(file)) : io.realpathSync(path.dirname(file));
      if (realParent !== path.dirname(file) || !within(realParent, root)) throw new GuardError('That path leads outside the project, so nothing was renamed.', 'GUARD_LINK');
    } catch (error) {
      if (error instanceof GuardError) throw error;
      throw new GuardError('That path is no longer there.', 'GUARD_GONE');
    }
    if (stampOf(file, io) !== item.stamp) {
      item.stamp = stampOf(file, io) || item.stamp;
      changed();
      throw new GuardError(`${relative} changed again; look at it once more before setting it aside.`, 'GUARD_CHANGED');
    }
    const target = `${file}.scalemax-set-aside-${now()}`;
    io.renameSync(file, target);
    entry.untrusted.delete(file);
    changed();
    return path.relative(root, target);
  }

  /** ScaleMax itself saved `file` (an approved save, outside the sandbox): it joins the baseline. */
  function accept(file) {
    if (!enabled || typeof file !== 'string') return;
    for (const [root, entry] of roots) {
      if (!within(file, root) || !entry.baseline) continue;
      const stamp = stampOf(file, io);
      if (stamp) entry.baseline.set(file, stamp);
      entry.untrusted.delete(file);
      entry.pending.delete(file);
    }
  }

  // ---- the private /tmp folders --------------------------------------------------------------
  let tempRoot = null;
  /** Where the private temporary folders are (the app data), for the clean-ups below. */
  function setAppData(appData) {
    tempRoot = typeof appData === 'string' && path.isAbsolute(appData) ? appData : null;
  }
  async function sizeOf(folder, limit) {
    let total = 0;
    const queue = [folder];
    while (queue.length && total <= limit) {
      const current = queue.shift();
      let list;
      try { list = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
      for (const item of list) {
        const full = path.join(current, item.name);
        if (item.isDirectory()) queue.push(full);
        else {
          try { total += (await fsp.lstat(full)).size; } catch { /* gone */ }
        }
      }
    }
    return total;
  }
  async function emptyFolder(folder) {
    for (const name of ['tmp', 'var-tmp']) {
      const inner = path.join(folder, name);
      let list = [];
      try { list = await fsp.readdir(inner); } catch { continue; }
      for (const item of list) await fsp.rm(path.join(inner, item), { recursive: true, force: true }).catch(() => {});
    }
  }
  /** After a project's last sandboxed command: a private temporary folder over the cap is emptied. */
  async function capTemp(root, { maxBytes = TEMP_MAX_BYTES } = {}) {
    if (!tempRoot) return;
    const folder = tempFolder(tempRoot, root);
    if ((await sizeOf(folder, maxBytes)) > maxBytes && !(roots.get(root)?.sandboxed > 0)) await emptyFolder(folder);
  }
  /** At start: private temporary folders of projects without a command for a week go. */
  async function cleanTemps({ maxAgeMs = TEMP_MAX_AGE_MS } = {}) {
    if (!tempRoot) return;
    const base = path.join(tempRoot, 'sandbox-tmp');
    let list = [];
    try { list = await fsp.readdir(base, { withFileTypes: true }); } catch { return; }
    const busy = new Set([...roots].filter(([, entry]) => entry.sandboxed > 0).map(([root]) => tempFolder(tempRoot, root)));
    for (const item of list) {
      const folder = path.join(base, item.name);
      if (!item.isDirectory() || busy.has(folder)) continue;
      try {
        if (now() - (await fsp.lstat(folder)).mtimeMs > maxAgeMs) await fsp.rm(folder, { recursive: true, force: true });
      } catch { /* left */ }
    }
  }

  return {
    open, prepare, begin, end, outside, check, trust, setAside, accept, view,
    cleanPlaceholders, cleanTemps, capTemp, setAppData,
    onChange(listener) { changeListener = typeof listener === 'function' ? listener : () => {}; },
    setStore(file) { storeFile = typeof file === 'string' && path.isAbsolute(file) ? file : null; },
    active: () => [...roots].filter(([, entry]) => entry.sandboxed > 0).map(([root]) => root),
    enabled: () => enabled,
    /** For tests: switch the guard on or off and replace its search; forget every folder. */
    testing(options = {}) {
      if ('on' in options) enabled = Boolean(options.on);
      if ('searchWith' in options) testSearch = options.searchWith || null;
      roots.clear();
    },
  };
}

const guard = createGuard();

module.exports = { createGuard, guard, GuardError, RECHECK_MS, TEMP_MAX_AGE_MS, TEMP_MAX_BYTES };
