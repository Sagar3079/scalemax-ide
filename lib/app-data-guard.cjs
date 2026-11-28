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

/** A path as compared here: the real case on disk; letter case ignored where the disk ignores it. */
function comparablePath(value, { platform = process.platform, io = fs } = {}) {
  let real = path.resolve(value);
  try { real = io.realpathSync.native(real); } catch { /* not there yet: as given */ }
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
      return Array.isArray(result?.entries) ? { ...result, entries: result.entries.filter((entry) => !blocked(entry.path)) } : result;
    },
    async read(relative) { check(relative); return session.read(relative); },
    async write(request) { check(request?.path); return session.write(request); },
    async create(request) { check(request?.path); return session.create(request); },
    async remove(request) { check(request?.path); return session.remove(request); },
    async absolutePath(relative) { check(relative ?? ''); return session.absolutePath(relative); },
    async gitDiff(relative = '') { check(relative); return session.gitDiff(relative); },
    async gitStatus() {
      const result = await session.gitStatus();
      return Array.isArray(result?.files) ? { ...result, files: result.files.filter((file) => !blocked(file.path)) } : result;
    },
  };
  // Documents (lib/document-tools.cjs) read and write through these.
  if (typeof session.readBinary === 'function') guarded.readBinary = async (relative) => { check(relative); return session.readBinary(relative); };
  if (typeof session.writeBinary === 'function') guarded.writeBinary = async (request) => { check(request?.path); return session.writeBinary(request); };
  return guarded;
}

module.exports = { guardAppData, comparablePath, isInside };
