'use strict';
// The app's own data folder (<userData>: scalemax-state.json with the approved hooks, the Bypass
// consent and the providers, the secrets key, checkpoints, headless records) is never part of a
// project. A reply working in a folder that contains it (a project opened at ~) must not list,
// read, write or remove anything in it through its tools: guardAppData wraps the reply's workspace
// session so that the file, document, computer, spec, notes and hook tools refuse such paths.
// Commands are kept out of it by the sandbox (lib/sandbox.cjs), or ask first where there is none.
//
// One exception: a task worktree lives in <userData>/worktrees/<repo>-<task>. A reply whose folder
// is such a worktree (`allowRoot` says so) works inside that one folder, and nowhere else in the
// app's data. Paths are compared by their real path on disk (a link inside the worktree that
// leads into the data folder is refused), with letter case ignored where the disk ignores it.
const fs = require('node:fs');
const path = require('node:path');

/**
 * A path as compared here: its real spelling on disk (for a path that does not exist yet, its
 * deepest existing folder resolved, so a Windows short name such as SCALEM~1 or a link on the way
 * is seen through), with letter case ignored where the disk ignores it.
 */
function comparablePath(value, { platform = process.platform, io = fs } = {}) {
  const given = path.resolve(value);
  let real = given;
  const rest = [];
  for (let current = given; ; current = path.dirname(current)) {
    try {
      real = path.join(io.realpathSync.native(current), ...rest);
      break;
    } catch { /* look one folder up */ }
    if (path.dirname(current) === current) break;
    rest.unshift(path.basename(current));
  }
  return platform === 'darwin' || platform === 'win32' ? real.toLowerCase() : real;
}
function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

const deny = () => Object.assign(new Error('That is ScaleMax IDE\'s own data folder, which a reply can never reach.'), { code: 'SENSITIVE_PATH' });

/**
 * Wraps a workspace session (lib/workspace.cjs) so nothing under `appData` can be reached through
 * it. `allowRoot(root)`: true when the session's folder is a task worktree ScaleMax keeps in the
 * data folder; that folder (and only it) stays open.
 * @param {object} session
 * @param {string} appData
 * @param {{ platform?: string, io?: typeof fs, allowRoot?: (root: string) => boolean }} [options]
 */
function guardAppData(session, appData, { platform = process.platform, io = fs, allowRoot = () => false } = {}) {
  if (!session || typeof appData !== 'string' || !appData) throw new TypeError('guardAppData needs a session and the app data folder.');
  const data = comparablePath(appData, { platform, io });
  const opened = (root) => {
    try { return Boolean(allowRoot(root)); } catch { return false; }
  };
  const blocked = (relative) => {
    const root = session.current()?.path;
    if (!root || typeof relative !== 'string') return false;
    const target = comparablePath(path.join(root, ...relative.split('/').filter(Boolean)), { platform, io });
    if (!isInside(target, data)) return false;
    // A task worktree: its own files only.
    return !(opened(root) && isInside(target, comparablePath(root, { platform, io })));
  };
  const check = (relative) => { if (blocked(relative)) throw deny(); };
  const guarded = {
    ...session,
    async list(relative = '') {
      check(relative);
      const result = await session.list(relative);
      if (!Array.isArray(result?.entries)) return result;
      const entries = result.entries.filter((entry) => !blocked(entry.path));
      return { ...result, entries, ...(Number.isSafeInteger(result.total) ? { total: result.total - (result.entries.length - entries.length) } : {}) };
    },
    async read(relative) { check(relative); return session.read(relative); },
    async write(request) { check(request?.path); return session.write(request); },
    async create(request) { check(request?.path); return session.create(request); },
    async remove(request) { check(request?.path); return session.remove(request); },
    async absolutePath(relative) { check(relative ?? ''); return session.absolutePath(relative); },
    async inspect(relative) { check(relative ?? ''); return session.inspect(relative); },
    async rename(request) { check(request?.from); check(request?.to); return session.rename(request); },
    async makeDirectory(request) { check(request?.path); return session.makeDirectory(request); },
    async trash(request, move) { check(request?.path); return session.trash(request, move); },
    async importFile(request, handle) { check(request?.path); return session.importFile(request, handle); },
    async gitDiff(relative = '') {
      check(relative);
      const diff = await session.gitDiff(relative);
      const root = session.current()?.path;
      // A diff of the whole folder: the files in the data folder are taken out of it.
      if (typeof diff !== 'string' || !root || !isInside(data, comparablePath(root, { platform, io }))) return diff;
      return withoutBlocked(diff, blocked);
    },
    async gitStatus() {
      const result = await session.gitStatus();
      return Array.isArray(result?.files) ? { ...result, files: result.files.filter((file) => !blocked(file.path)) } : result;
    },
  };
  if (typeof session.names === 'function') {
    guarded.names = async (relative = '') => {
      check(relative);
      const result = await session.names(relative);
      return { ...result, entries: result.entries.filter((entry) => !blocked(entry.path)) };
    };
  }
  // Documents (lib/document-tools.cjs) read and write through these.
  if (typeof session.readBinary === 'function') guarded.readBinary = async (relative) => { check(relative); return session.readBinary(relative); };
  if (typeof session.writeBinary === 'function') guarded.writeBinary = async (request) => { check(request?.path); return session.writeBinary(request); };
  return guarded;
}

/**
 * A unified diff (git diff --no-renames) without the files `blocked(relative)` refuses. A file
 * whose header cannot be read (a quoted name) is left out too, as it might be one of them.
 */
function withoutBlocked(diff, blocked) {
  const sections = diff.split(/(?=^diff --git )/m);
  return sections.filter((section) => {
    if (!section.startsWith('diff --git ')) return true;
    const header = section.slice(0, section.indexOf('\n') === -1 ? section.length : section.indexOf('\n'));
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(header);
    if (!match || match[1] !== match[2]) return false;
    return !blocked(match[1]);
  }).join('');
}

module.exports = { guardAppData, comparablePath, isInside, withoutBlocked };
