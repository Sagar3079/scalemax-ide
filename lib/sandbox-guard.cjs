'use strict';
// After the Linux sandbox (lib/sandbox.cjs linuxPlan). bubblewrap's mounts protect paths that
// exist when a command starts, so a sandboxed command might still make, in its project, something
// that runs code later outside the sandbox: a .git (a nested repository, a submodule's .git, a
// .git file or link), a commondir or config.worktree in a Git folder, or .scalemax/settings.json.
//
// The guard never moves or deletes anything by itself (only the placeholders bwrap made). It is
// active only while the bubblewrap sandbox is in use (available and switched on), or while a
// folder still has something unresolved from it. Per folder it keeps a baseline of those entries:
//   - taken when the folder is opened. Before any sandboxed command ran there, what is there is
//     the user's, even when the search could not finish (the baseline is then marked partial);
//   - completed from the search each sandboxed command needs before it starts, as long as no
//     sandboxed command ran there since the last complete search;
//   - kept in main-only data (<userData>/sandbox-guard.json, 0600, never in the project, hidden
//     from sandboxed commands and not on the bridge), with what is untrusted or pending, so a
//     restart trusts nothing new.
// An entry that is new or changed against it, found after a sandboxed command ran there, is
// untrusted: ScaleMax refuses its own Git calls and hook runs in that folder (GIT_UNSAFE) until
// the user chooses in the window, Trust it or Set aside (renamed to
// <name>.scalemax-set-aside-<time>, only while no sandboxed command runs there, and only after
// every folder on the way was checked to be a real folder inside the project).
//   - A Git folder holding index.lock (an operation in progress) is pending: looked at again, and
//     never trusted by waiting: when the lock goes, or after PENDING_MAX_MS, it is untrusted.
//   - When the search could not finish after a sandboxed command ran, Git and hooks wait until
//     the user chooses Search again or Trust this folder as it is. The same choice (Trust this
//     folder as it is) is asked when the stored baseline is missing or unreadable although
//     sandboxed commands ran there.
//   - An approved command outside the sandbox, or a Git action or hook ScaleMax runs for the
//     user, is the user's: what it makes joins the baseline, unless a sandboxed command ran in
//     that folder at any time while it ran. Then what appeared is untrusted and asked about.
// The search is asynchronous and bounded in time (lib/sandbox.cjs scanGitAsync). Git calls and
// hooks wait on one only after a sandboxed command started or ended there since the last complete
// search (or while one runs, or while something is untrusted or pending).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sandbox = require('./sandbox.cjs');

const { scanGitAsync, stampOf, tempFolder } = sandbox;
const RECHECK_MS = 2000;
const PENDING_MAX_MS = 60 * 1000;
const SEARCH_BUDGET_MS = 4000;
const TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TEMP_MAX_BYTES = 1024 * 1024 * 1024;
const STATE_FILE = 'sandbox-guard.json';
const RAN_FILE = 'sandbox-guard-ran.json';
// The placeholders bwrap and the virtual machine may leave behind, in the app data.
const PLACEHOLDER_FILE = 'sandbox-placeholders.json';
// One line per sandboxed command that starts, appended by every ScaleMax process that runs them
// (the window and `scalemax --headless`, which can run at the same time): another process's line
// for a folder makes it dirty here, so what that command made is judged as a sandboxed
// command's work, never taken for the user's (final review F4 I2).
const RUNS_FILE = 'sandbox-guard-runs.log';
const RUNS_TRIM_BYTES = 256 * 1024;
const MAX_FOLDERS = 200;
const MAX_RAN = 2000;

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
const related = (a, b) => within(a, b) || within(b, a);
const isStamp = (value) => typeof value === 'string' && value.length < 200;
const isFile = (value) => typeof value === 'string' && path.isAbsolute(value);

/**
 * @param {{ io?: typeof fs, fsp?: typeof fs.promises, now?: () => number, budgetMs?: number,
 *   scan?: Function, onChange?: (list: object[]) => void, storeFile?: string|null,
 *   stateDir?: string|null, setTimer?: typeof setTimeout, enabled?: boolean,
 *   inUse?: () => boolean }} [options]
 */
function createGuard({
  io = fs, fsp = fs.promises, now = Date.now, budgetMs = SEARCH_BUDGET_MS, scan = null, onChange = () => {}, storeFile = null,
  stateDir = null, setTimer = setTimeout, enabled = process.platform === 'linux',
  inUse = () => sandbox.available(), processId = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`,
} = {}) {
  let testSearch = null;
  let inUseNow = inUse;
  let tempRoot = null; // the app data (setAppData)
  const search = (root) => (testSearch || scan || ((folder) => scanGitAsync(folder, { fsp, budgetMs, now })))(root);
  // root → folder state (see track()).
  const roots = new Map();
  let changeListener = onChange;
  let explicitStateDir = Boolean(stateDir);
  // Switched on for the virtual machine (enable()): then it also applies to every folder a
  // VM command ran in (the stored list), and to no other folder unless its sandbox is in use.
  let ranScoped = false;

  function sandboxInUse() {
    try { return Boolean(inUseNow()); } catch { return false; }
  }

  // ---- the stored state (main-only data) -----------------------------------------------------
  // { version, folders: { root: record } } and, apart, the folders sandboxed commands ran in (so
  // a lost or broken state file is noticed).
  let stored = null; // { folders: object, broken: boolean }
  let ran = null; // Set of roots
  const stateFile = () => (stateDir ? path.join(stateDir, STATE_FILE) : null);
  const ranFile = () => (stateDir ? path.join(stateDir, RAN_FILE) : null);
  const runsFile = () => (stateDir ? path.join(stateDir, RUNS_FILE) : null);
  // How far this process has read the runs log (null: from its end, when next asked).
  let runsOffset = null;
  try { if (stateDir) runsOffset = io.statSync(path.join(stateDir, RUNS_FILE)).size; } catch { runsOffset = stateDir ? 0 : null; }
  function loadState() {
    if (stored) return stored;
    stored = { folders: Object.create(null), broken: false };
    ran = new Set();
    const file = stateFile();
    if (!file) return stored;
    try {
      const data = JSON.parse(io.readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || data.version !== 1 || !data.folders || typeof data.folders !== 'object') throw new Error('shape');
      for (const [root, record] of Object.entries(data.folders)) if (isFile(root)) stored.folders[root] = record;
    } catch (error) {
      if (error?.code !== 'ENOENT') stored.broken = true;
    }
    try {
      const list = JSON.parse(io.readFileSync(ranFile(), 'utf8'));
      if (Array.isArray(list)) for (const root of list) if (isFile(root)) ran.add(root);
    } catch { /* none yet */ }
    return stored;
  }
  function writeSecret(file, text) {
    io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    io.writeFileSync(temporary, text, { mode: 0o600 });
    try { io.chmodSync(temporary, 0o600); } catch { /* best effort */ }
    io.renameSync(temporary, file);
  }
  function recordOf(entry) {
    return {
      baseline: entry.baseline ? [...entry.baseline] : null,
      partial: entry.partial, dirty: entry.dirty || entry.sandboxed > 0, decide: entry.decide, incomplete: entry.incomplete,
      untrusted: [...entry.untrusted], pending: [...entry.pending], touched: entry.touched,
    };
  }
  function persist() {
    const file = stateFile();
    if (!file) return;
    // Read, merge, write: another process (headless) may have written records since. Its runs
    // first make this process's own records of those folders dirty.
    syncRuns();
    stored = null;
    loadState();
    for (const [root, entry] of roots) {
      if (entry.baseline || entry.decide || entry.dirty || entry.untrusted.size || entry.pending.size) stored.folders[root] = recordOf(entry);
    }
    const kept = Object.entries(stored.folders).sort((a, b) => (Number(b[1]?.touched) || 0) - (Number(a[1]?.touched) || 0)).slice(0, MAX_FOLDERS);
    stored.folders = Object.assign(Object.create(null), Object.fromEntries(kept));
    try {
      writeSecret(file, `${JSON.stringify({ version: 1, folders: stored.folders })}\n`);
      stored.broken = false;
    } catch { /* kept in memory; the next change tries again */ }
  }
  function noteRan(root) {
    const file = ranFile();
    loadState();
    if (ran.has(root)) return;
    ran.add(root);
    if (!file) return;
    // Merged with what another process wrote meanwhile.
    try {
      const list = JSON.parse(io.readFileSync(file, 'utf8'));
      if (Array.isArray(list)) for (const item of list) if (isFile(item)) ran.add(item);
    } catch { /* none yet */ }
    try { writeSecret(file, `${JSON.stringify([...ran].slice(-MAX_RAN))}\n`); } catch { /* best effort */ }
  }
  /** A sandboxed command of this process starts in `root`: one line in the runs log. */
  function markRun(root) {
    const file = runsFile();
    if (!file) return;
    try {
      io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      io.appendFileSync(file, `${JSON.stringify({ p: processId, r: root })}\n`, { mode: 0o600 });
    } catch { /* best effort: the stored record says so too */ }
  }
  function logSize() {
    try { return io.statSync(runsFile()).size; } catch { return 0; }
  }
  /**
   * The runs another ScaleMax process logged since this one last looked: each makes the folders
   * it touched (and those inside or around them) dirty here, as one of this process's own would.
   */
  function syncRuns() {
    const file = runsFile();
    if (!file) return;
    const size = logSize();
    if (runsOffset === null || size < runsOffset) {
      // First look (or the log was trimmed): from here on.
      runsOffset = runsOffset === null ? size : 0;
      if (runsOffset === size) return;
    }
    if (size === runsOffset) return;
    let text = '';
    try {
      const fd = io.openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(Math.min(size - runsOffset, 4 * 1024 * 1024));
        const read = io.readSync(fd, buffer, 0, buffer.length, runsOffset);
        text = buffer.subarray(0, read).toString('utf8');
      } finally {
        io.closeSync(fd);
      }
    } catch {
      return;
    }
    const end = text.lastIndexOf('\n');
    if (end < 0) return;
    runsOffset += Buffer.byteLength(text.slice(0, end + 1));
    loadState();
    for (const line of text.slice(0, end).split('\n')) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (!item || item.p === processId || !isFile(item.r)) continue;
      ran.add(item.r);
      for (const [other, entry] of roots) {
        if (!related(item.r, other)) continue;
        entry.dirty = true;
        entry.changes += 1;
        for (const window of entry.windows) window.overlap = true;
      }
    }
  }
  /** Whether sandboxed commands ran in `root` before (the record of it, or its private /tmp). */
  function ranBefore(root, { temp = true } = {}) {
    loadState();
    if (ran.has(root)) return true;
    if (!temp || !tempRoot) return false;
    try { return io.lstatSync(tempFolder(tempRoot, root)).isDirectory(); } catch { return false; }
  }
  function restore(entry, record) {
    if (!record || typeof record !== 'object') return false;
    const pairs = (list, ok) => (Array.isArray(list) ? list.filter((item) => Array.isArray(item) && item.length === 2 && isFile(item[0]) && ok(item[1])) : null);
    const baseline = record.baseline === null ? null : pairs(record.baseline, isStamp);
    const untrusted = pairs(record.untrusted, (item) => item && isStamp(item.stamp));
    const pending = pairs(record.pending, (item) => item && isStamp(item.stamp) && Number.isFinite(item.since));
    if ((record.baseline !== null && !baseline) || !untrusted || !pending) return false;
    entry.baseline = baseline ? new Map(baseline) : null;
    entry.partial = Boolean(record.partial);
    entry.dirty = Boolean(record.dirty);
    entry.decide = Boolean(record.decide) || (!entry.baseline && entry.dirty);
    entry.incomplete = Boolean(record.incomplete);
    entry.untrusted = new Map(untrusted.map(([file, item]) => [file, { stamp: item.stamp, source: String(item.source || 'a sandboxed command').slice(0, 300) }]));
    entry.pending = new Map(pending.map(([file, item]) => [file, { stamp: item.stamp, since: item.since, source: String(item.source || 'a sandboxed command').slice(0, 300) }]));
    return true;
  }

  function track(root, { temp = true } = {}) {
    let entry = roots.get(root);
    if (!entry) {
      entry = {
        root, baseline: null, partial: false, sandboxed: 0, outside: 0, windows: new Set(),
        // dirty: a sandboxed command started here since the last complete search.
        dirty: false, decide: false, incomplete: false, changes: 0, scanning: null, touched: now(),
        untrusted: new Map(), pending: new Map(), placeholders: new Set(), labels: new Set(), recheck: null,
      };
      loadState();
      const record = stored.folders[root];
      // Missing or unreadable after sandboxed commands ran here: the user decides.
      const restored = Boolean(record) && restore(entry, record);
      if (!restored && (record || ranBefore(root, { temp }))) entry.decide = true;
      roots.set(root, entry);
    }
    entry.touched = now();
    return entry;
  }
  /** Every folder in memory or on record that contains `folder` or lies inside it. */
  function relatedRoots(folder) {
    loadState();
    const names = new Set([...roots.keys(), ...Object.keys(stored.folders), ...ran]);
    return [...names].filter((root) => related(folder, root)).map((root) => [root, track(root)]);
  }
  const busy = (root) => [...roots].some(([other, entry]) => entry.sandboxed > 0 && related(root, other));
  const unresolved = (entry) => entry.dirty || entry.decide || entry.incomplete || entry.untrusted.size > 0 || entry.pending.size > 0;
  /** On for this folder: the sandbox is in use, or something from it is still unresolved here. */
  const ranHere = (entry) => {
    loadState();
    return ran.has(entry.root);
  };
  const active = (entry) => enabled && (sandboxInUse() || unresolved(entry) || entry.sandboxed > 0 || (ranScoped && ranHere(entry)));
  const needsSearch = (root, entry) => !entry.decide && (!entry.baseline || entry.dirty || busy(root) || entry.pending.size > 0 || entry.untrusted.size > 0);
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
      for (const [file, item] of entry.pending) list.push({ root, path: file, relative: path.relative(root, file), source: item.source, kind: 'pending', canSetAside: false });
      if (entry.decide) list.push({ root, path: root, relative: '', source: '', kind: 'decide', canSetAside: false, canTrustFolder: !busy(root) });
      else if (entry.incomplete) list.push({ root, path: root, relative: '', source: '', kind: 'incomplete', canSetAside: false, canTrustFolder: !busy(root) });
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
  function scheduleRecheck(root, entry) {
    if (entry.recheck) return;
    entry.recheck = setTimer(() => {
      entry.recheck = null;
      refresh(root, entry, { force: true }).catch(() => {});
    }, RECHECK_MS);
    entry.recheck?.unref?.();
  }

  /**
   * Compares a search with the baseline. `dirty`: a sandboxed command ran here since the last
   * complete search, so what is new is untrusted; otherwise what is new is the user's.
   */
  function evaluate(root, entry, found, dirty) {
    const seen = new Set();
    for (const [file, stamp] of found.stamps) {
      seen.add(file);
      if (entry.placeholders.has(file) || entry.baseline.get(file) === stamp) {
        entry.untrusted.delete(file);
        entry.pending.delete(file);
        continue;
      }
      const untrusted = entry.untrusted.get(file);
      if (untrusted) {
        untrusted.stamp = stamp; // Trust it compares with this
        continue;
      }
      const pending = entry.pending.get(file);
      if (!pending && !dirty) {
        entry.baseline.set(file, stamp);
        continue;
      }
      // Never trusted by waiting: when the operation ends, or after PENDING_MAX_MS, untrusted.
      if (busyGit(file)) {
        const since = pending ? pending.since : now();
        const source = pending ? pending.source : sourceText(entry);
        if (now() - since < PENDING_MAX_MS) {
          entry.pending.set(file, { stamp, since, source });
          scheduleRecheck(root, entry);
          continue;
        }
        entry.pending.delete(file);
        entry.untrusted.set(file, { stamp, source: `${source}; Git work there did not finish` });
        continue;
      }
      entry.pending.delete(file);
      entry.untrusted.set(file, { stamp, source: pending ? pending.source : sourceText(entry) });
    }
    // What is gone is no longer a danger (only a complete search can say so).
    if (found.complete) {
      for (const file of [...entry.untrusted.keys()]) if (!seen.has(file)) entry.untrusted.delete(file);
      for (const file of [...entry.pending.keys()]) if (!seen.has(file)) entry.pending.delete(file);
    }
    if (!entry.untrusted.size && !entry.pending.size && entry.sandboxed === 0) entry.labels.clear();
  }

  /** One search of `root` and what follows from it (callers hold entry.scanning). */
  async function searchOnce(root, entry) {
    const changes = entry.changes;
    const dirtyBefore = entry.dirty || busy(root);
    const found = await search(root);
    const dirty = dirtyBefore || entry.changes !== changes || busy(root);
    if (entry.decide) return;
    if (!entry.baseline) {
      // No baseline although a sandboxed command ran here: the user decides.
      if (dirty) entry.decide = true;
      else {
        entry.baseline = new Map(found.stamps);
        entry.partial = !found.complete;
      }
      return;
    }
    evaluate(root, entry, found, dirty);
    if (found.complete) {
      entry.incomplete = false;
      if (entry.changes === changes && !busy(root)) entry.dirty = false;
    } else if (dirty) {
      entry.incomplete = true;
    } else {
      entry.partial = true;
    }
  }

  /** Searches `root` again when something calls for it (one search at a time). */
  async function refresh(root, entry, { force = false } = {}) {
    const wanted = entry.changes;
    while (entry.scanning) {
      const started = entry.scanning.started;
      await entry.scanning.promise.catch(() => {});
      // A search that started after what asked for this one is enough.
      if (started >= wanted) return;
      if (!force && !needsSearch(root, entry)) return;
    }
    if (!force && !needsSearch(root, entry)) return;
    if (entry.decide) return;
    const before = JSON.stringify(view());
    const promise = searchOnce(root, entry);
    entry.scanning = { promise, started: entry.changes };
    try {
      await promise;
    } catch {
      entry.dirty = true;
    } finally {
      entry.scanning = null;
    }
    persist();
    if (JSON.stringify(view()) !== before) changed();
  }

  function refusal(root, entry) {
    if (entry.decide) {
      return `ScaleMax has no record of the Git folders that were in ${root} before sandboxed commands ran there, so it does not run Git or hooks there until the user chooses Trust this folder as it is in the window.`;
    }
    if (entry.incomplete) {
      return `ScaleMax could not finish checking ${root} for Git folders a sandboxed command may have made (too many folders, or it took too long), so it does not run Git or hooks there until the user chooses Search again or Trust this folder as it is in the window.`;
    }
    const untrusted = [...entry.untrusted.keys()].map((file) => path.relative(root, file));
    if (untrusted.length) {
      return `${untrusted.slice(0, 5).join(', ')} appeared or changed while a sandboxed command ran, and Git or a hook would run code it holds outside the sandbox. ScaleMax does not run Git or hooks in this folder until the user chooses Trust it or Set aside in the window.`;
    }
    const pending = [...entry.pending.keys()].map((file) => path.relative(root, file));
    if (pending.length) return `ScaleMax is waiting for Git work in progress (${pending.slice(0, 5).join(', ')}) that a sandboxed command may have started, before it runs Git or hooks in this folder. Try again in a moment.`;
    return '';
  }

  // ---- the API -------------------------------------------------------------------------------
  /**
   * A folder is opened: placeholders a crash left there go, and the folder is searched. What is
   * untrusted or pending stays so (also from before a restart); before any sandboxed command ran
   * there, what is there is the user's.
   */
  async function open(root) {
    if (!enabled || typeof root !== 'string' || !path.isAbsolute(root)) return;
    syncRuns();
    const entry = track(root);
    if (!active(entry)) return;
    cleanPlaceholders(root);
    await refresh(root, entry, { force: true });
  }

  /** The search linuxPlan needs just before a sandboxed command starts (asynchronous). */
  async function prepare(root) {
    return search(root);
  }

  /**
   * A sandboxed command starts in `root`: `placeholders` are the paths bwrap will create, `scan`
   * (linuxPlan's, taken just before) completes the baseline while nothing sandboxed ran here
   * since the last complete search, `label` names the command.
   */
  function begin(root, { placeholders = [], scan: before = null, label = '' } = {}) {
    const entry = track(root, { temp: false });
    if (enabled && before?.stamps instanceof Map && !entry.decide) {
      if (!entry.baseline && !entry.dirty && !busy(root)) {
        entry.baseline = new Map(before.stamps);
        entry.partial = !before.complete;
      } else if (entry.baseline && !entry.dirty && !busy(root) && entry.outside === 0 && before.complete) {
        for (const [file, stamp] of before.stamps) {
          if (!entry.untrusted.has(file) && !entry.pending.has(file) && !entry.placeholders.has(file)) entry.baseline.set(file, stamp);
        }
        entry.partial = false;
      }
    }
    for (const [other, item] of roots) {
      if (!related(root, other)) continue;
      item.dirty = true;
      item.changes += 1;
      for (const window of item.windows) window.overlap = true;
    }
    entry.sandboxed += 1;
    if (label) entry.labels.add(String(label).replace(/\s+/g, ' ').slice(0, 80));
    for (const file of placeholders) entry.placeholders.add(file);
    if (placeholders.length) writeStore([...readStore(), ...placeholders]);
    if (enabled) {
      noteRan(root);
      markRun(root);
      persist();
    }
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
    for (const [other, item] of roots) if (related(ticket.root, other)) item.changes += 1;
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
   * Before an approved command outside the sandbox starts in `folder`: the search, when a
   * sandboxed command ran there since the last complete one, so what is new is judged now (as
   * untrusted), not taken for the command's. Never throws.
   */
  async function settled(folder) {
    if (!enabled || typeof folder !== 'string' || !path.isAbsolute(folder)) return;
    syncRuns();
    for (const [root, entry] of relatedRoots(folder)) {
      if (active(entry)) await refresh(root, entry).catch(() => {});
    }
  }

  /**
   * An approved command outside the sandbox, or a Git action or hook for the user, runs in
   * `folder`. Call settled() first (or check(), and pass `checked`), so what is new when it starts
   * is judged then. What appears while it runs is the user's: it joins the baseline from the
   * search the next sandboxed command needs (begin), as nothing sandboxed ran since. Unless a
   * sandboxed command ran in that folder at any time in between: then, when it ends, what
   * appeared is judged as usual (untrusted), and the user is asked.
   * `endless`: a command of the user's that may run for days (a server in Terminal). While one runs, what
   * was made before a sandboxed command starts is still taken over then: nothing sandboxed made it.
   * Returns { ready, done() }; done() searches only after such an overlap.
   */
  function outside(folder, { checked = false, endless = false } = {}) {
    const none = { ready: Promise.resolve(), done: async () => {} };
    if (!enabled || typeof folder !== 'string' || !path.isAbsolute(folder)) return none;
    syncRuns();
    const windows = relatedRoots(folder).filter(([, entry]) => active(entry)).map(([root, entry]) => {
      const window = { root, entry, overlap: busy(root) };
      if (!endless) entry.outside += 1;
      entry.windows.add(window);
      return window;
    });
    if (!windows.length) return none;
    const ready = checked ? Promise.resolve() : Promise.all(windows.map(({ root, entry }) => refresh(root, entry).catch(() => {}))).then(() => {});
    let finished = false;
    return {
      ready,
      done: async () => {
        if (finished) return;
        finished = true;
        await ready;
        for (const window of windows) {
          const { root, entry } = window;
          if (!endless) entry.outside = Math.max(0, entry.outside - 1);
          entry.windows.delete(window);
          if (window.overlap) await refresh(root, entry, { force: true }).catch(() => {});
        }
      },
    };
  }

  /**
   * Before ScaleMax runs Git or a hook in `folder`: throws GuardError (GIT_UNSAFE) while something
   * there is untrusted, pending or unchecked. Searches only after a sandboxed command started or
   * ended there since the last complete search (or while one runs or something is unresolved).
   */
  async function check(folder) {
    if (!enabled || typeof folder !== 'string') return;
    syncRuns();
    for (const [root, entry] of relatedRoots(folder)) {
      if (!active(entry)) continue;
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
      persist();
      changed();
      throw new GuardError(`${path.relative(root, file)} changed again; look at it once more before trusting it.`, 'GUARD_CHANGED');
    }
    if (!entry.baseline) entry.baseline = new Map();
    if (stamp) entry.baseline.set(file, stamp);
    entry.untrusted.delete(file);
    persist();
    changed();
  }

  /** The user asks for the search again (after an incomplete one). */
  async function searchAgain(root) {
    const entry = roots.get(root);
    if (!entry || !entry.incomplete || entry.decide) throw new GuardError('Nothing to search again there.', 'GUARD_UNKNOWN');
    await refresh(root, entry, { force: true });
    changed();
    return view();
  }

  /**
   * The user's decision: the folder as it is now is the baseline (after an incomplete search, or
   * when its stored baseline was lost). What is listed as untrusted or pending stays listed.
   */
  async function trustFolder(root) {
    const entry = roots.get(root);
    if (!entry || !(entry.incomplete || entry.decide)) throw new GuardError('Nothing to trust there.', 'GUARD_UNKNOWN');
    const stillRunning = () => new GuardError('A sandboxed command is still running in this folder. Stop it first, then decide.', 'GUARD_BUSY');
    if (busy(root)) throw stillRunning();
    const changes = entry.changes;
    const found = await search(root);
    if (busy(root) || entry.changes !== changes) throw stillRunning();
    if (!entry.baseline) entry.baseline = new Map();
    for (const [file, stamp] of found.stamps) {
      if (entry.untrusted.has(file) || entry.pending.has(file) || entry.placeholders.has(file)) continue;
      entry.baseline.set(file, stamp);
    }
    entry.partial = !found.complete;
    entry.decide = false;
    entry.incomplete = false;
    entry.dirty = false;
    persist();
    changed();
    return view();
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
    persist();
    changed();
    return path.relative(root, target);
  }

  /** ScaleMax itself saved `file` (an approved save, outside the sandbox): it joins the baseline. */
  function accept(file) {
    if (!enabled || typeof file !== 'string') return;
    if (stateDir) loadState();
    for (const [root, entry] of roots) {
      if (!within(file, root) || !entry.baseline) continue;
      const stamp = stampOf(file, io);
      if (stamp) entry.baseline.set(file, stamp);
      entry.untrusted.delete(file);
      entry.pending.delete(file);
    }
    persist();
  }

  // ---- the private /tmp folders --------------------------------------------------------------
  /** Where the private temporary folders are (the app data), for the clean-ups below. */
  function setAppData(appData) {
    tempRoot = typeof appData === 'string' && path.isAbsolute(appData) ? appData : null;
    if (!explicitStateDir) {
      stateDir = tempRoot;
      stored = null;
      // Runs logged before this process started are in the stored records already.
      runsOffset = stateDir ? logSize() : null;
    }
  }
  /** At the window's start: a long runs log starts again (nothing reads its old lines). */
  function trimRuns() {
    const file = runsFile();
    if (!file || logSize() <= RUNS_TRIM_BYTES) return;
    try { io.writeFileSync(file, '', { mode: 0o600 }); runsOffset = 0; } catch { /* left */ }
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
    open, prepare, begin, end, settled, outside, check, trust, setAside, searchAgain, trustFolder, accept, view,
    cleanPlaceholders, cleanTemps, capTemp, setAppData, trimRuns,
    /** Whether the bubblewrap sandbox is in use (available and switched on); main sets it. */
    setInUse(fn) { inUseNow = typeof fn === 'function' ? fn : () => false; },
    onChange(listener) { changeListener = typeof listener === 'function' ? listener : () => {}; },
    setStore(file) { storeFile = typeof file === 'string' && path.isAbsolute(file) ? file : null; },
    active: () => [...roots].filter(([, entry]) => entry.sandboxed > 0).map(([root]) => root),
    enabled: () => enabled,
    /**
     * Switches the guard on for the virtual machine (lib/vm), also where it starts off
     * (macOS, Windows): VM commands can write a project like bubblewrap ones. It applies to the
     * folders a VM command ran in (while it runs, and from the stored list), not to every folder:
     * a Code project where no VM command ran keeps Git as before. One way until quit.
     */
    enable() {
      enabled = true;
      ranScoped = true;
    },
    /** For tests: switch the guard on or off and replace its search; forget every folder. */
    testing(options = {}) {
      if ('on' in options) {
        ranScoped = false;
        enabled = Boolean(options.on);
        inUseNow = options.on ? () => true : inUse;
      }
      if ('searchWith' in options) testSearch = options.searchWith || null;
      if ('stateDir' in options) {
        stateDir = options.stateDir || null;
        explicitStateDir = Boolean(stateDir);
        runsOffset = stateDir ? logSize() : null;
      }
      roots.clear();
      stored = null;
      ran = null;
    },
  };
}

const guard = createGuard();

module.exports = { createGuard, guard, GuardError, RECHECK_MS, PENDING_MAX_MS, TEMP_MAX_AGE_MS, TEMP_MAX_BYTES, STATE_FILE, RUNS_FILE, PLACEHOLDER_FILE };
