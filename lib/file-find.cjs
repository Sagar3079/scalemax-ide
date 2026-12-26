'use strict';
// Finding files by name: for @-mentions in the message box ("@src/pars" → src/parser.js), like the
// file pickers of other coding apps, and for the search over the side panel's files. It walks the
// chat's folder through the workspace service, so the same guards apply (no links, secret files never
// listed), and looks at every name; a walk that has to end before that says so (`complete`), so
// nobody is told that a file is not there which was not looked at. Ranking is plain and predictable: a
// match in the file name beats one in the path, earlier and tighter matches beat later ones.

// Dependencies and what a build makes: looked through after everything else, and ranked after it.
const SKIP = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.cache', '.npm-cache', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', 'vendor', 'Pods',
  'DerivedData', '.gradle', '.idea', '.DS_Store',
]);
const LIMITS = { folders: 20_000, files: 200_000, ms: 4000, results: 20, queryChars: 200, names: 500 };
const LATE = 5000;

/**
 * Every file and folder (relative paths), breadth first, within the limits: { files, folders,
 * lateFrom, complete }. The files from index `lateFrom` on are in the folders of SKIP.
 */
async function listFiles(workspace, { limits = LIMITS, now = Date.now } = {}) {
  const started = now();
  const files = [];
  const folders = [];
  const queue = [''];
  const later = [];
  let next = 0;
  let lateFrom = Infinity;
  let complete = true;
  for (;;) {
    if (next >= queue.length) {
      if (!later.length) break;
      if (lateFrom === Infinity) lateFrom = files.length;
      queue.push(...later.splice(0));
    }
    if (next >= limits.folders || files.length >= limits.files || now() - started > limits.ms) {
      complete = false;
      break;
    }
    const folder = queue[next];
    next += 1;
    let listing;
    try {
      listing = await (typeof workspace.names === 'function' ? workspace.names(folder) : workspace.list(folder));
    } catch {
      continue;
    }
    if (listing.more) complete = false;
    for (const entry of listing.entries) {
      const relative = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.type === 'directory') {
        folders.push(relative);
        if (lateFrom === Infinity && SKIP.has(entry.name)) later.push(relative);
        else queue.push(relative);
      } else if (entry.type === 'file') {
        if (files.length >= limits.files) { complete = false; break; }
        files.push(relative);
      }
    }
  }
  return { files, folders, lateFrom, complete };
}

/**
 * A score for `path` against `query` (lower is better), or null when it does not match. The
 * query's characters must appear in order (fuzzy, like editors' quick-open); a run of them in
 * the file name scores best.
 */
function score(path, query) {
  const target = path.toLowerCase();
  const wanted = query.toLowerCase();
  if (!wanted) return path.split('/').length * 10 + path.length / 100;
  const name = target.slice(target.lastIndexOf('/') + 1);
  const inName = name.indexOf(wanted);
  if (inName >= 0) return inName + name.length / 100;
  const inPath = target.indexOf(wanted);
  if (inPath >= 0) return 100 + inPath + target.length / 100;
  // In order, with gaps: the fewer and shorter the gaps, the better.
  let position = -1;
  let gaps = 0;
  for (const char of wanted) {
    const next = target.indexOf(char, position + 1);
    if (next < 0) return null;
    if (position >= 0 && next > position + 1) gaps += next - position - 1;
    position = next;
  }
  return 1000 + gaps + target.length / 100;
}

/** The best matches for `query` among `files`, at most `limit`; those from `lateFrom` on come last. */
function rankFiles(files, query, limit = LIMITS.results, lateFrom = Infinity) {
  const text = String(query || '').trim().replace(/^@/, '').slice(0, LIMITS.queryChars);
  const scored = [];
  files.forEach((file, index) => {
    const value = score(file, text);
    if (value !== null) scored.push([value + (index >= lateFrom ? LATE : 0), file]);
  });
  scored.sort((left, right) => left[0] - right[0] || left[1].localeCompare(right[1]));
  return scored.slice(0, limit).map(([, file]) => file);
}

/**
 * Every file and folder with `query` in its name, shallow ones first: { entries: [{ path, name,
 * type }], total, complete }. At most `limit` entries; `total` says how many there are.
 */
function matchingNames({ files, folders, complete }, query, limit = LIMITS.names) {
  const wanted = String(query || '').trim().toLowerCase().slice(0, LIMITS.queryChars);
  const entries = [];
  let total = 0;
  if (wanted) {
    for (const [type, paths] of [['directory', folders], ['file', files]]) {
      for (const path of paths) {
        const name = path.slice(path.lastIndexOf('/') + 1);
        if (!name.toLowerCase().includes(wanted)) continue;
        total += 1;
        if (entries.length < limit) entries.push({ path, name, type });
      }
    }
  }
  return { entries, total, complete };
}

/**
 * A file finder on one workspace service. The listing is kept for a few seconds, so typing
 * "@s", "@sr", "@src" walks the folder once.
 */
function createFileFinder({ getWorkspace, now = Date.now, ttlMs = 5000 }) {
  let cache = null;
  // The walk in progress, by folder: keys typed meanwhile wait for it instead of starting more.
  let walking = null;
  async function listing(workspace, root) {
    if (cache && cache.root === root && now() - cache.at <= ttlMs) return cache;
    if (!walking || walking.root !== root) {
      const walk = { root };
      walk.promise = listFiles(workspace, { now }).then((listed) => {
        if (walking === walk) cache = { root, at: now(), ...listed };
        return listed;
      }).finally(() => { if (walking === walk) walking = null; });
      walking = walk;
    }
    return walking.promise;
  }
  return {
    async find(query) {
      const workspace = getWorkspace();
      const folder = workspace?.current?.();
      if (!folder) return { folder: null, files: [], complete: true };
      const listed = await listing(workspace, folder.path);
      return { folder, files: rankFiles(listed.files, query, LIMITS.results, listed.lateFrom), complete: listed.complete };
    },
    /** Files and folders with `query` in their name (matchingNames). */
    async search(query) {
      const workspace = getWorkspace();
      const folder = workspace?.current?.();
      if (!folder) return { entries: [], total: 0, complete: true };
      return matchingNames(await listing(workspace, folder.path), query);
    },
    forget() { cache = null; walking = null; },
  };
}

/**
 * A folder named with @ ("@src/"): what is in it, `depth` levels deep, as project-relative paths
 * (folders end in "/"), dependency and build folders named but not opened. At most `max` entries.
 * Through the workspace service like everything here, so links and secret files never appear.
 * @returns {Promise<{ path: string, lines: string[], complete: boolean }>}
 */
async function folderListing(workspace, relative = '', { depth = 2, max = 300 } = {}) {
  const root = String(relative || '').trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
  // The folder itself must be listable: a missing or secret one fails here, with its reason.
  const first = (await workspace.list(root)).entries;
  const lines = [];
  let complete = true;
  const queue = [{ path: root, level: 1, entries: first }];
  while (queue.length) {
    const folder = queue.shift();
    let entries = folder.entries;
    if (!entries) {
      try {
        entries = (await workspace.list(folder.path)).entries;
      } catch {
        continue;
      }
    }
    for (const entry of entries) {
      if (lines.length >= max) {
        complete = false;
        break;
      }
      const path = folder.path ? `${folder.path}/${entry.name}` : entry.name;
      if (entry.type !== 'directory') {
        lines.push(path);
        continue;
      }
      lines.push(`${path}/`);
      if (folder.level < depth && !SKIP.has(entry.name)) queue.push({ path, level: folder.level + 1, entries: null });
    }
    if (!complete) break;
  }
  return { path: root, lines, complete };
}

module.exports = { createFileFinder, listFiles, rankFiles, matchingNames, score, folderListing, SKIP, LIMITS };
