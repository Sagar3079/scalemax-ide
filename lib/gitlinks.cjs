'use strict';
// Which subfolders of a project are Git submodules, as the user's own Git on this computer sees
// them: from the gitlink entries (mode 160000) of the repository's index, read here by parsing
// the index file itself (Git is never run on the project for this: its config is not trusted),
// plus the paths .gitmodules lists. `git status` enters each gitlink folder and reads the config
// there (core.fsmonitor names a program to run), so a sandboxed command or one in the Cowork
// virtual machine must never be able to make or change the Git folder at such a path. Inside the
// sandbox and the machine the main repository's Git folder (its index too) is read-only, while
// .gitmodules is an ordinary file a command can rewrite: the index is the source of truth, and
// .gitmodules only adds paths. Used by the Linux sandbox (lib/sandbox.cjs linuxPlan) and the
// Cowork machine (lib/vm/common.cjs submoduleList), so both protect the same paths.
//
// What an index listed once in this session stays protected (`memory`): that list never shrinks
// because a file changed. What .gitmodules lists is read anew every time. An index that exists but cannot be read (another version, too large, a split or
// sparse index) is reported, never taken as "no submodules".
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The parser's limits. 64 MiB holds the index of a repository with several hundred thousand
// files (about 100 bytes per entry); past that, or past the entry count, it says it cannot tell.
const INDEX_LIMITS = Object.freeze({ bytes: 64 * 1024 * 1024, entries: 1000000 });
const GITLINK = 0o160000;
const TYPE_MASK = 0o170000;
const DIRECTORY = 0o040000;
const MAX_PATH = 512;
// Parsed indexes, by file and its stat, so a large index is not read again for every command.
const parsed = new Map();
const PARSED_MAX = 32;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The gitlink paths of a Git index file's contents (`buffer`), for versions 2, 3 and 4:
 * { ok: true, version, gitlinks } or { ok: false, reason } when it cannot tell (truncated,
 * oversized, an unknown version, a split index, sparse directory entries, or any other extension
 * Git marks as required, a gitlink name that is not valid UTF-8). The hash is `hashSize` bytes
 * (the repository's object format, objectFormat()); without it, SHA-1 or SHA-256 told apart by
 * the file's checksum. An all-zero checksum (index.skipHash) is accepted.
 */
function parseIndex(buffer, { limits = INDEX_LIMITS, hashSize = null } = {}) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, reason: 'it is not a file' };
  if (buffer.length > limits.bytes) return { ok: false, reason: `it is larger than ${Math.round(limits.bytes / 1024 / 1024)} MiB` };
  if (buffer.length < 12 + 20) return { ok: false, reason: 'it is truncated' };
  if (buffer.toString('latin1', 0, 4) !== 'DIRC') return { ok: false, reason: 'it is not a Git index' };
  const version = buffer.readUInt32BE(4);
  if (version < 2 || version > 4) return { ok: false, reason: `it uses index version ${version}, which ScaleMax does not read` };
  const count = buffer.readUInt32BE(8);
  if (count > limits.entries) return { ok: false, reason: `it has more than ${limits.entries} entries` };
  // Which hash: the checksum at the end says; all zeros (index.skipHash) leaves both to try.
  const sizes = [];
  const zero = [];
  // `hashSize` (20 or 32): the repository's own object format, when known; only that is tried.
  for (const [size, algorithm] of [[20, 'sha1'], [32, 'sha256']].filter(([size]) => !hashSize || size === hashSize)) {
    if (buffer.length < 12 + size) continue;
    const trailer = buffer.subarray(buffer.length - size);
    if (trailer.every((byte) => byte === 0)) zero.push(size);
    else if (crypto.createHash(algorithm).update(buffer.subarray(0, buffer.length - size)).digest().equals(trailer)) sizes.push(size);
  }
  const candidates = sizes.length ? sizes : zero;
  if (!candidates.length) return { ok: false, reason: 'its checksum does not match (it is damaged or was being written)' };
  let failure = null;
  for (const hashSize of candidates) {
    const result = parseEntries(buffer, { version, count, hashSize });
    if (result.ok) return { ok: true, version, gitlinks: result.gitlinks };
    failure = failure || result;
  }
  return failure;
}

function parseEntries(buffer, { version, count, hashSize }) {
  const end = buffer.length - hashSize;
  const truncated = { ok: false, reason: 'it is truncated' };
  const gitlinks = [];
  let at = 12;
  let previous = '';
  for (let index = 0; index < count; index += 1) {
    const start = at;
    const fixed = 40 + hashSize + 2;
    if (at + fixed > end) return truncated;
    const mode = buffer.readUInt32BE(at + 24);
    const flags = buffer.readUInt16BE(at + 40 + hashSize);
    at += fixed;
    if (flags & 0x4000) {
      if (version < 3) return { ok: false, reason: 'an entry has extended flags in a version 2 index' };
      if (at + 2 > end) return truncated;
      at += 2;
    }
    const length = flags & 0x0fff;
    let name;
    if (version === 4) {
      // The length of the previous path to drop (a varint), then the rest of this one.
      if (at >= end) return truncated;
      let byte = buffer[at++];
      let strip = byte & 0x7f;
      while (byte & 0x80) {
        if (at >= end || strip > 0xffffff) return truncated;
        byte = buffer[at++];
        strip = ((strip + 1) * 128) + (byte & 0x7f);
      }
      if (strip > Buffer.byteLength(previous, 'latin1')) return { ok: false, reason: 'an entry\'s path is damaged' };
      const nul = buffer.indexOf(0, at);
      if (nul < 0 || nul >= end) return truncated;
      name = previous.slice(0, previous.length - strip) + buffer.toString('latin1', at, nul);
      at = nul + 1;
    } else {
      const nul = buffer.indexOf(0, at);
      if (nul < 0 || nul >= end) return truncated;
      name = buffer.toString('latin1', at, nul);
      // Padded with 1 to 8 NUL bytes to a multiple of 8 from the entry's start.
      const size = ((at - start) + (nul - at) + 8) & ~7;
      if (start + size > end) return truncated;
      for (let pad = nul; pad < start + size; pad += 1) if (buffer[pad] !== 0) return { ok: false, reason: 'an entry is damaged' };
      at = start + size;
    }
    if (length < 0x0fff && length !== name.length) return { ok: false, reason: 'an entry\'s path length does not match' };
    previous = name;
    const type = mode & TYPE_MASK;
    // A sparse index keeps whole folders as one entry: what is in them is not listed.
    if (type === DIRECTORY) return { ok: false, reason: 'it is a sparse index, which ScaleMax does not read' };
    if (type === GITLINK) {
      // A name that is not valid UTF-8 would be changed by decoding it, and the path protected
      // would not be the real one.
      try {
        gitlinks.push(UTF8.decode(Buffer.from(name, 'latin1')));
      } catch {
        return { ok: false, reason: 'a submodule path in it is not valid UTF-8' };
      }
    }
  }
  // Extensions: optional ones (a capital first letter) are skipped; a required one (a split
  // index's "link", a sparse index's "sdir", anything newer) means this reader cannot tell.
  while (at < end) {
    if (at + 8 > end) return truncated;
    const signature = buffer.toString('latin1', at, at + 4);
    const size = buffer.readUInt32BE(at + 4);
    if (!(signature.charCodeAt(0) >= 65 && signature.charCodeAt(0) <= 90)) {
      const what = signature === 'link' ? 'it is a split index' : signature === 'sdir' ? 'it is a sparse index' : `it needs the extension "${signature.replace(/[^\x20-\x7e]/g, '?')}"`;
      return { ok: false, reason: `${what}, which ScaleMax does not read` };
    }
    if (at + 8 + size > end) return truncated;
    at += 8 + size;
  }
  return { ok: true, gitlinks };
}

/**
 * Reads and parses the index file `file`: { exists: false } when there is none, else
 * parseIndex's answer. Opened without blocking (a FIFO put there cannot hold up ScaleMax), only
 * when it is a regular file within the size limit.
 */
function readIndex(file, { io = fs, limits = INDEX_LIMITS, hashSize = null } = {}) {
  let fd;
  try {
    fd = io.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { exists: false };
    return { exists: true, ok: false, reason: 'it cannot be opened' };
  }
  try {
    const stat = io.fstatSync(fd);
    if (!stat.isFile()) return { exists: true, ok: false, reason: 'it is not a regular file' };
    if (stat.size > limits.bytes) return { exists: true, ok: false, reason: `it is larger than ${Math.round(limits.bytes / 1024 / 1024)} MiB` };
    const key = `${file}\0${hashSize || 0}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (parsed.has(key)) return { exists: true, ...parsed.get(key) };
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = io.readSync(fd, buffer, read, stat.size - read, read);
      if (!n) break;
      read += n;
    }
    const result = parseIndex(read === stat.size ? buffer : buffer.subarray(0, read), { limits, hashSize });
    if (limits === INDEX_LIMITS) {
      if (parsed.size >= PARSED_MAX) parsed.delete(parsed.keys().next().value);
      parsed.set(key, result);
    }
    return { exists: true, ...result };
  } catch {
    return { exists: true, ok: false, reason: 'it cannot be read' };
  } finally {
    try { io.closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * The Git folder of the repository at `folder`: { dir } (its .git folder, or the folder a .git
 * file names, also through a link), { none: true } without a .git, or { reason } when it cannot
 * be told.
 */
function gitDirOf(folder, io = fs) {
  const dotGit = path.join(folder, '.git');
  let stat;
  try {
    stat = io.lstatSync(dotGit);
  } catch {
    return { none: true };
  }
  // A link is followed to read its index (the Linux sandbox keeps a linked .git's target
  // read-only; the virtual machine refuses to run with one).
  if (stat.isSymbolicLink()) {
    try {
      stat = io.statSync(dotGit);
    } catch {
      return { none: true };
    }
  }
  if (stat.isDirectory()) return { dir: dotGit };
  if (!stat.isFile() || stat.size > 4096) return { reason: '.git is not a Git link file' };
  try {
    const match = /^gitdir: (.+?)\s*$/m.exec(String(io.readFileSync(dotGit, 'utf8')));
    if (!match) return { none: true };
    return { dir: path.resolve(folder, match[1]) };
  } catch {
    return { none: true };
  }
}

/**
 * The id size of the repository whose Git folder is `gitDir`, from extensions.objectformat in
 * its config (a worktree's: its commondir's), read as a plain file (Git is not run): { size: 20 }
 * for SHA-1 (the default), { size: 32 } for SHA-256, or { reason } when it cannot be told.
 */
function objectFormat(gitDir, io = fs) {
  let common = gitDir;
  try {
    const file = path.join(gitDir, 'commondir');
    if (io.lstatSync(file).isFile()) {
      const line = String(io.readFileSync(file, 'utf8')).split(/\r?\n/)[0].trim();
      if (!line) return { reason: 'its commondir is empty' };
      common = path.resolve(gitDir, line);
    }
  } catch { /* no commondir */ }
  let text;
  try {
    const file = path.join(common, 'config');
    const stat = io.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return { reason: 'its config cannot be read' };
    text = String(io.readFileSync(file, 'utf8'));
  } catch {
    return { reason: 'its config cannot be read, so its object format is not known' };
  }
  let section = '';
  let value = null;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    const header = /^\s*\[([^\]]*)\](.*)$/.exec(line);
    if (header) {
      section = header[1].trim().toLowerCase();
      line = header[2];
    }
    const pair = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (section === 'extensions' && pair && pair[1].toLowerCase() === 'objectformat') {
      value = String(pair[2] || '').replace(/\s[;#].*$/, '').trim().replace(/^"(.*)"$/, '$1').toLowerCase();
    }
  }
  if (value === null || value === 'sha1') return { size: 20 };
  if (value === 'sha256') return { size: 32 };
  return { reason: `it uses the object format "${value.replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}", which ScaleMax does not read` };
}

/** The relative paths inside the project that a .gitmodules text lists, with '/' (at most `max`). */
function parseSubmodules(text, max = 1000) {
  const found = [];
  for (const [, value] of String(text || '').matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
    const relative = path.normalize(value.replace(/^"(.*)"$/, '$1'));
    if (!relative || relative === '.' || path.isAbsolute(relative) || relative.split(path.sep).includes('..') || relative.includes('\0')) continue;
    if (!found.includes(relative)) found.push(relative);
    if (found.length >= max) break;
  }
  return found;
}

/** A path that can be handed on as it is ('vendor/lib'), or null. */
function safePath(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > MAX_PATH || /[\x00-\x1f\x7f\\]/.test(relative)) return null;
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return null;
  return relative;
}

/**
 * A memory of the paths an index listed per folder (one per session; the Linux sandbox has its
 * own). Only those: a command cannot change an index, and what .gitmodules says is read anew
 * each time, so a refusal it causes clears as soon as the file is fixed.
 */
function createMemory() {
  return new Map();
}
const sessionMemory = createMemory();

/**
 * The submodule paths of the project at `root`, relative with '/': the gitlinks of its index and
 * of the indexes of those submodules (nested, at most `depth` levels), every gitlink `memory` saw
 * for `root` before, and what .gitmodules lists now. Returns { paths, trusted, error }.
 * `trusted`: the paths that come from an index reached only through indexes (a command in the
 * sandbox or the machine cannot change those). `error` is null, or { reason, trusted }: `trusted`
 * true when the trusted part itself cannot be told (an index there that cannot be read, its
 * object format unknown, a gitlink path that cannot be protected, submodules nested deeper than
 * `depth`, more than `max` of them), false when only what .gitmodules adds now is at fault (more
 * than `max` in all, nested deeper than `depth`). A path only .gitmodules names is never looked
 * into as a repository (a .git file there is the command's own): a placeholder is all it needs.
 * Never runs Git.
 */
function submoduleSet(root, { io = fs, max = 64, depth = 3, memory = sessionMemory } = {}) {
  const trusted = new Set();
  const extra = new Set();
  let error = null;
  const fail = (reason, isTrusted) => {
    if (!error || (isTrusted && !error.trusted)) error = { reason, trusted: isTrusted };
  };
  const where = (prefix) => (prefix ? `the submodule ${prefix}` : 'this folder');
  // What the folder at `prefix` names: its index's gitlinks (only when it is itself reached
  // through indexes) and its .gitmodules paths.
  const look = (prefix, isTrusted) => {
    const folder = prefix ? path.join(root, ...prefix.split('/')) : root;
    const found = [];
    if (isTrusted) {
      const repository = gitDirOf(folder, io);
      if (repository.reason) {
        fail(`the Git folder of ${where(prefix)} cannot be read (${repository.reason})`, true);
      } else if (repository.dir) {
        const indexFile = path.join(repository.dir, 'index');
        let present = false;
        try { io.lstatSync(indexFile); present = true; } catch { /* no index */ }
        if (present) {
          const format = objectFormat(repository.dir, io);
          const index = format.reason ? null : readIndex(indexFile, { io, hashSize: format.size });
          if (format.reason) fail(`the Git index of ${where(prefix)} cannot be read: ${format.reason}`, true);
          else if (index.exists && !index.ok) fail(`the Git index of ${where(prefix)} cannot be read: ${index.reason}`, true);
          else if (index.exists) {
            for (const link of index.gitlinks) {
              const safe = safePath(link);
              if (!safe) {
                fail(`the Git index of ${where(prefix)} lists a submodule path that cannot be protected`, true);
                continue;
              }
              found.push({ relative: safe, fromIndex: true });
            }
          }
        }
      }
    }
    let modules = '';
    try {
      const file = path.join(folder, '.gitmodules');
      if (io.lstatSync(file).isFile()) modules = String(io.readFileSync(file, 'utf8')).slice(0, 256 * 1024);
    } catch { /* none */ }
    for (const relative of parseSubmodules(modules)) {
      const safe = safePath(relative.split(path.sep).join('/'));
      if (safe) found.push({ relative: safe, fromIndex: false });
    }
    return found;
  };
  const walk = (prefix, level, isTrusted) => {
    if (trusted.size > max || extra.size > max * 4) return;
    const next = [];
    for (const { relative, fromIndex } of look(prefix, isTrusted)) {
      const full = prefix ? `${prefix}/${relative}` : relative;
      if (full.length > MAX_PATH) {
        fail(`a submodule path under ${where(prefix)} is too long to protect`, fromIndex);
        continue;
      }
      if (fromIndex) {
        extra.delete(full);
        if (!trusted.has(full)) next.push({ full, fromIndex });
        trusted.add(full);
      } else if (!trusted.has(full) && !extra.has(full)) {
        extra.add(full);
        next.push({ full, fromIndex });
      }
      if (trusted.size > max) {
        fail(`this folder has more than ${max} submodules`, true);
        return;
      }
    }
    if (level < depth) {
      for (const child of next) walk(child.full, level + 1, child.fromIndex);
      return;
    }
    // At the depth limit: a submodule that has submodules of its own would be left out, and a
    // path left out is a path not protected. Refused instead.
    for (const child of next) {
      const deeper = look(child.full, child.fromIndex);
      if (deeper.length) fail(`submodules are nested more than ${depth} levels deep (under ${child.full})`, deeper.some((item) => item.fromIndex));
    }
  };
  walk('', 1, true);
  // Never fewer gitlinks than before in this session (what .gitmodules says is taken as it is now).
  const seen = memory ? memory.get(root) : null;
  if (seen) for (const item of seen) { trusted.add(item); extra.delete(item); }
  if (memory) memory.set(root, new Set(trusted));
  if (trusted.size > max) fail(`this folder has more than ${max} submodules`, true);
  else if (trusted.size + extra.size > max) fail(`this folder lists more than ${max} submodules (with .gitmodules)`, false);
  return { paths: [...trusted, ...extra], trusted: [...trusted], error };
}

module.exports = { INDEX_LIMITS, parseIndex, readIndex, gitDirOf, objectFormat, parseSubmodules, safePath, submoduleSet, createMemory, sessionMemory };
