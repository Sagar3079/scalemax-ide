'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { TextDecoder } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { commandLine, ttySupported, watchTerminalGroup, TERMINAL_STDIO, platformEnvironment } = require('./commands.cjs');
const { endTree, groupLives } = require('./end-tree.cjs');
const { DEFAULT_LANG } = require('./shell-path.cjs');
const { guard: sandboxGuard } = require('./sandbox-guard.cjs');

const LIMIT = 1024 * 1024;
// Binary files (documents the document tools write and read, lib/document-tools.cjs).
const BINARY_LIMIT = 25 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 600_000;
// An endless command that prints without a pause is read this many bytes at a time, with a rest after
// each (it waits meanwhile), so that the app goes on answering. A tiny piece is as much work as a
// bigger one, and counts as this many.
const BURST_BYTES = 256 * 1024;
const BURST_PIECE = 512;
const BURST_REST_MS = 25;
// Its output is kept in at most this many pieces before they are put together.
const MAX_PIECES = 4096;
// How long a stopped command's output may take to close: a program that went off on its own can hold it.
const CLOSE_WAIT_MS = 300;
// One level of the folder as it is listed, and how many names of one are read at most.
const LIST_LIMIT = 1000;
const MAX_NAMES = 200_000;
const NAME_ORDER = new Intl.Collator();
const EXCLUDED = new Set(['node_modules', '.cache', '.npm-cache', 'dist', 'out']);
// Private service and agent-state directories (dot-directories ending in -ai)
// are never exposed to the workspace, alongside credentials and key material.
// `.env.example` / `.sample` / `.template` / `.dist` are the committed templates that say which
// variables exist (no values), so they stay readable; every other `.env*` is hidden. Also hidden:
// direnv and Wrangler secrets, Postgres passwords, Terraform state and variables (they hold
// secrets), key stores (Java, PuTTY, KeePass, Apple .p8 keys) and cloud service-account keys.
const SECRET_COMPONENT = /^(?:\.git|\.[a-z0-9-]+-ai|\.ssh|\.aws|\.azure|\.gcloud|\.gnupg|\.docker|\.kube|\.config|\.local|\.secrets?|\.credentials?|\.env(?:\.(?!(?:example|sample|template|dist)$)[^/]*)?|\.envrc|\.dev\.vars|\.pgpass|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.gitconfig|\.git-credentials|\.dockercfg|\.(?:bash|zsh|python|node_repl|psql|mysql)_history|\.(?:bashrc|zshrc|zshenv)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\..*)?|secrets?(?:\..*)?|service[-_]?account[^/]*\.json|.*\.tfstate(?:\.backup)?|.*\.(?:pem|key|p12|pfx|keystore|jks|ppk|kdbx|p8|tfvars))$/i;
const GIT_PREFIX = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null', '-c', 'core.pager=cat'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The folder a chat works in was moved, renamed or deleted, or its drive is not there. */
function folderMissing(root) {
  return fail('FOLDER_MISSING', `This chat's folder "${path.basename(root) || root}" is no longer available.`);
}

function hash(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Windows paths name the same file whatever their letter case.
function samePath(a, b, platform = process.platform) {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameVersion(a, b) {
  return sameFile(a, b) && a.size === b.size && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function text(bytes) {
  if (bytes.length > LIMIT) throw fail('FILE_TOO_LARGE', 'Files must be at most 1 MiB.');
  let value;
  try {
    value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw fail('INVALID_UTF8', 'Only valid UTF-8 text files can be opened.');
  }
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(value)) throw fail('BINARY_FILE', 'Binary files are not supported.');
  return value;
}

function sensitive(parts) {
  return parts.some(part => SECRET_COMPONENT.test(part)) || parts.some((part, i) => part.toLowerCase() === '.cache' && parts[i + 1]?.toLowerCase() === 'editor-backups');
}

/**
 * True for a project-relative path the workspace never shows (secret files, private service
 * folders, editor backups), for other services that must keep the same files out of sight
 * (lib/git-flow.cjs leaves them out of what a commit message is written from).
 */
function secretPath(value) {
  return typeof value === 'string' && Boolean(value) && sensitive(value.split('/').filter(Boolean));
}

function relativePath(value, allowEmpty = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.includes('\\') || path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value)) {
    throw fail('INVALID_PATH', 'Use a project-relative path with forward slashes.');
  }
  if (value === '' && allowEmpty) return '';
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) throw fail('INVALID_PATH', 'Empty, dot, parent, and alternate-stream path components are not allowed.');
  if (sensitive(parts)) throw fail('SENSITIVE_PATH', 'Access to secret files and private service directories is denied.');
  return parts.join('/');
}

// Saves, creations and deletions in one folder run one after another, whichever workspace
// session they come from (the window's, and one per running reply or undo). Each checks the
// file's revision right before it changes the file, so two writers can never both succeed on
// the same version of a file.
const rootLocks = new Map();
function lockRoot(root) {
  const previous = rootLocks.get(root) || Promise.resolve();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => held);
  rootLocks.set(root, tail);
  return previous.then(() => () => {
    release();
    if (rootLocks.get(root) === tail) rootLocks.delete(root);
  });
}
function createWorkspace({ approve = async () => false, getPermission = () => 'ask', io = fs, homeDir = os.homedir(), execFileImpl = childProcess.execFile, spawnImpl = childProcess.spawn } = {}) {
  const fsp = io.promises || io;
  const constants = io.constants || fs.constants;
  const noFollow = constants.O_NOFOLLOW || 0;
  let selected = null;
  let generation = 0;
  let selections = 0;
  let disposed = false;
  let writeBusy = false;
  let active = null;
  // Commands that were stopped and have not ended yet (lib/end-tree.cjs).
  const endings = new Set();
  const gitChildren = new Set();

  function current() {
    return selected ? { name: path.basename(selected.path), path: selected.path } : null;
  }

  function session() {
    if (disposed) throw fail('DISPOSED', 'This workspace service has been disposed.');
    if (!selected) throw fail('NO_WORKSPACE', 'Choose a project folder first.');
    return selected;
  }

  function assertSession(captured) {
    if (disposed || selected !== captured || captured.generation !== generation) throw fail('SESSION_CHANGED', 'The selected project changed; retry in the current workspace.');
  }

  async function permission() {
    const value = await getPermission();
    if (value === 'readonly' || value === 'read-only') throw fail('READ_ONLY', 'Writes and commands are disabled in read-only mode.');
  }

  // Inspect ancestors as well as the leaf: O_NOFOLLOW alone protects only the leaf.
  async function walkAbsolute(absolute) {
    const base = path.parse(absolute).root;
    let cursor = base;
    let stat = await fsp.lstat(base);
    const parts = absolute.slice(base.length).split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (!stat.isDirectory()) throw fail('NOT_DIRECTORY', 'A path component is not a directory.');
      cursor = path.join(cursor, parts[i]);
      stat = await fsp.lstat(cursor);
      if (stat.isSymbolicLink()) throw fail('SYMLINK', 'Symbolic links are not allowed in workspace paths.');
    }
    return stat;
  }

  // The folder on disk is still the one that was selected (not replaced or redirected).
  async function rootUnchanged(captured) {
    let stat;
    try {
      stat = await walkAbsolute(captured.path);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'NOT_DIRECTORY'].includes(error.code)) throw folderMissing(captured.path);
      throw error;
    }
    if (!stat.isDirectory() || !sameFile(stat, captured.stat) || !samePath(await fsp.realpath(captured.path), captured.path)) throw fail('SESSION_CHANGED', 'The selected project directory was replaced or redirected.');
  }

  async function verifyRoot(captured) {
    assertSession(captured);
    await rootUnchanged(captured);
    assertSession(captured);
  }

  async function resolve(captured, relative, { empty = false, missing = false } = {}) {
    relative = relativePath(relative, empty);
    await verifyRoot(captured);
    let absolute = captured.path;
    let stat = captured.stat;
    const parts = relative ? relative.split('/') : [];
    for (let i = 0; i < parts.length; i++) {
      if (!stat.isDirectory()) throw fail('NOT_DIRECTORY', 'A path component is not a directory.');
      absolute = path.join(absolute, parts[i]);
      try {
        stat = await fsp.lstat(absolute);
      } catch (error) {
        if (missing && error.code === 'ENOENT') {
          assertSession(captured);
          return { absolute: path.join(captured.path, ...parts), stat: null, relative };
        }
        throw error;
      }
      if (stat.isSymbolicLink()) throw fail('SYMLINK', 'Symbolic links are not allowed in workspace paths.');
    }
    if (!samePath(await fsp.realpath(absolute), absolute)) throw fail('SYMLINK', 'The path resolves outside its canonical location.');
    assertSession(captured);
    return { absolute, stat, relative };
  }

  function regular(stat, binary = false) {
    if (!stat.isFile()) throw fail('NOT_FILE', 'Only existing regular files are supported.');
    if (stat.nlink !== 1) throw fail('HARDLINK', 'Hard-linked files are not supported.');
    if (stat.size > (binary ? BINARY_LIMIT : LIMIT)) throw fail('FILE_TOO_LARGE', binary ? 'Files must be at most 25 MB.' : 'Files must be at most 1 MiB.');
  }

  // `binary`: any bytes up to 25 MB (content is null); otherwise UTF-8 text up to 1 MiB.
  async function snapshot(captured, relative, binary = false) {
    const entry = await resolve(captured, relative);
    regular(entry.stat, binary);
    const handle = await fsp.open(entry.absolute, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK || 0));
    try {
      const before = await handle.stat();
      regular(before, binary);
      if (!sameVersion(before, entry.stat)) throw fail('CONFLICT', 'The file changed while it was being opened.');
      // A binary read takes the file's size (one byte more shows a file that grew meanwhile).
      const buffer = Buffer.alloc((binary ? Math.min(BINARY_LIMIT, before.size) : LIMIT) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const bytes = buffer.subarray(0, length);
      const content = binary ? null : text(bytes);
      const after = await handle.stat();
      const checked = await resolve(captured, relative);
      if (!sameVersion(before, after) || !sameVersion(after, checked.stat) || after.size !== length) throw fail('CONFLICT', 'The file changed while it was being read.');
      return { ...entry, stat: after, bytes, content, revision: hash(bytes) };
    } finally {
      await handle.close();
    }
  }

  /** Stops the command under way; asked again while it takes its time to end, it is killed at once. */
  function cancel() {
    const job = active;
    if (!job) return false;
    if (job.cancelled) {
      job.ending?.now();
      return Boolean(job.ending);
    }
    job.cancelled = true;
    job.notifyCancel();
    if (job.stop) job.stop(fail('COMMAND_CANCELLED', 'Command cancelled.'));
    else if (active === job) active = null;
    return true;
  }

  function invalidate() {
    generation++;
    selected = null;
    if (!active?.cancelled) cancel();
    for (const child of gitChildren) {
      try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
    }
  }

  // The open folder stays open until the new one passes every check, so a refused or vanished
  // folder never leaves the app without one. The newest call wins. Any folder can be opened
  // (home, Desktop, Documents and Downloads included); only private service folders such as
  // ~/.ssh are refused, and secret files stay hidden inside every folder.
  async function select(root) {
    if (disposed) throw fail('DISPOSED', 'This workspace service has been disposed.');
    const token = ++selections;
    if (typeof root !== 'string' || root.includes('\0') || !path.isAbsolute(root) || root.startsWith('//') || root.startsWith('\\\\')) throw fail('INVALID_ROOT', 'Choose an absolute local project directory.');
    const parts = root.slice(path.parse(root).root.length).split(path.sep).filter(Boolean);
    if (parts.some(part => part === '.' || part === '..') || sensitive(parts)) throw fail('INVALID_ROOT', 'Choose a project directory outside private or redirected paths.');
    const absolute = path.resolve(root);
    const stat = await walkAbsolute(absolute);
    if (!stat.isDirectory()) throw fail('NOT_DIRECTORY', 'The selected project must be a directory.');
    const canonical = await fsp.realpath(absolute);
    // Windows also spells a folder in other ways (letter case, 8.3 short names such as RUNNER~1);
    // walkAbsolute has already refused every link and junction on the way, so there the folder is
    // simply used as Windows spells it.
    if (canonical !== absolute && process.platform !== 'win32') throw fail('SYMLINK', 'Choose the canonical project folder, not a symbolic link or alias.');
    const finalStat = await walkAbsolute(canonical);
    if (!sameFile(stat, finalStat)) throw fail('SESSION_CHANGED', 'The project directory changed during selection.');
    if (disposed || selections !== token) throw fail('SESSION_CHANGED', 'A newer project selection superseded this request.');
    invalidate();
    selected = { path: canonical, stat: finalStat, generation };
    // Linux: placeholders a crash left go, and the baseline of its Git folders is taken (in the
    // background: lib/sandbox-guard.cjs).
    sandboxGuard.open(canonical).catch(() => {});
    return current();
  }

  // The names in one directory that the window and the model may know of ({ name, path, type }), in
  // the order they are shown: folders first, then by name. `more`: there are too many to name.
  async function namesIn(captured, relative) {
    const entry = await resolve(captured, relative, { empty: true });
    if (!entry.stat.isDirectory()) throw fail('NOT_DIRECTORY', 'Choose a directory to list.');
    const found = [];
    let more = false;
    const directory = await fsp.opendir(entry.absolute, { bufferSize: 256 });
    try {
      for (;;) {
        const item = await directory.read();
        if (!item) break;
        if (EXCLUDED.has(item.name.toLowerCase())) continue;
        const itemPath = relative ? `${relative}/${item.name}` : item.name;
        try { relativePath(itemPath); } catch { continue; }
        if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile())) continue;
        if (found.length >= MAX_NAMES) { more = true; break; }
        found.push({ name: item.name, path: itemPath, type: item.isDirectory() ? 'directory' : 'file' });
      }
    } finally {
      await directory.close();
    }
    await resolve(captured, relative, { empty: true });
    found.sort((a, b) => (a.type === b.type ? NAME_ORDER.compare(a.name, b.name) : a.type === 'directory' ? -1 : 1));
    return { found, more };
  }

  /**
   * One level of the folder: { path, entries, total }. Of a directory with more than LIST_LIMIT
   * entries the first ones in the order they are shown; `total` says how many there are.
   */
  async function list(relative = '') {
    const captured = session();
    const { found } = await namesIn(captured, relative);
    const parent = (await resolve(captured, relative, { empty: true })).absolute;
    const entries = [];
    let total = found.length;
    // A file with a second name on the disk is not listed; nor is one that was deleted or became
    // something else since its name was read.
    const listed = async (item) => {
      try {
        const stat = await fsp.lstat(path.join(parent, item.name));
        return item.type === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        return false;
      }
    };
    for (let at = 0; at < found.length && entries.length < LIST_LIMIT; at += 100) {
      const some = found.slice(at, at + 100);
      const kept = await Promise.all(some.map(listed));
      const good = some.filter((_item, index) => kept[index]);
      total -= some.length - good.length;
      entries.push(...good.slice(0, LIST_LIMIT - entries.length));
    }
    // Still the directory the names were read in.
    await resolve(captured, relative, { empty: true });
    return { path: relative, entries, total };
  }

  /**
   * Every name in one directory, for searches (lib/file-find.cjs): { path, entries, more }. Only
   * names: each file is looked at when it is opened.
   */
  async function names(relative = '') {
    const { found, more } = await namesIn(session(), relative);
    return { path: relative, entries: found, more };
  }

  async function read(relative) {
    const item = await snapshot(session(), relative);
    return { path: item.relative, content: item.content, revision: item.revision };
  }

  /** Any file up to 25 MB as bytes, with its revision (for documents, images and other binaries). */
  async function readBinary(relative) {
    const item = await snapshot(session(), relative, true);
    return { path: item.relative, bytes: Buffer.from(item.bytes), revision: item.revision, size: item.bytes.length };
  }

  async function backupDirectory(captured, create) {
    await verifyRoot(captured);
    let absolute = captured.path;
    for (const part of ['.cache', 'editor-backups']) {
      absolute = path.join(absolute, part);
      let stat;
      try { stat = await fsp.lstat(absolute); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!create) return null;
        await verifyRoot(captured);
        const parent = await walkAbsolute(path.dirname(absolute));
        if (!parent.isDirectory()) throw fail('NOT_DIRECTORY', 'The backup parent is not a directory.');
        try { await fsp.mkdir(absolute, { mode: 0o700 }); } catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
        stat = await fsp.lstat(absolute);
      }
      if (stat.isSymbolicLink()) throw fail('SYMLINK', 'The backup directory cannot contain symbolic links.');
      if (!stat.isDirectory()) throw fail('NOT_DIRECTORY', 'The backup path is not a directory.');
      await walkAbsolute(absolute);
    }
    assertSession(captured);
    // The folder ignores itself (like .pytest_cache), so Git never offers the backups for a
    // commit and a task worktree with saves in it can still be merged and removed. A folder
    // made before this gets the file on its next backup.
    if (create) {
      try { await createExclusive(path.join(absolute, '.gitignore'), Buffer.from('# Backups ScaleMax makes before it overwrites a file.\n*\n'), 0o600); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return absolute;
  }

  async function createExclusive(absolute, bytes, mode) {
    const handle = await fsp.open(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    let stat;
    try {
      await handle.writeFile(bytes);
      await handle.chmod(mode);
      await handle.sync();
      stat = await handle.stat();
    } finally {
      await handle.close();
    }
    return stat;
  }

  // The bytes of a save: UTF-8 text (request.content), or any bytes up to 25 MB (request.bytes).
  function contentBytes(request, binary) {
    if (binary) {
      if (!(request.bytes instanceof Uint8Array)) throw fail('INVALID_CONTENT', 'File content must be bytes.');
      if (request.bytes.length > BINARY_LIMIT) throw fail('FILE_TOO_LARGE', 'Files must be at most 25 MB.');
      // A copy: the caller's array cannot change while approval is pending.
      return Buffer.from(request.bytes);
    }
    if (typeof request.content !== 'string') throw fail('INVALID_CONTENT', 'File content must be a string.');
    const bytes = Buffer.from(request.content, 'utf8');
    if (text(bytes) !== request.content) throw fail('INVALID_UTF8', 'Content contains invalid Unicode.');
    return bytes;
  }

  async function write(request) {
    return overwrite(request, false);
  }

  /**
   * Saves a binary file: a new one when `revision` is null (never over an existing file), else
   * over the version with that revision (readBinary()), with a backup like write().
   * @param {{ path: string, bytes: Uint8Array, revision: string|null }} request
   */
  async function writeBinary(request) {
    return request?.revision === null ? createFile(request, true) : overwrite(request, true);
  }

  async function overwrite(request, binary) {
    const captured = session();
    if (writeBusy) throw fail('WRITE_BUSY', 'Another save is awaiting approval or completing.');
    writeBusy = true;
    let temporary = null;
    const unlock = await lockRoot(captured.path);
    try {
      await permission();
      const relative = relativePath(request?.path);
      const bytes = contentBytes(request, binary);
      if (typeof request.revision !== 'string' || !/^[a-f0-9]{64}$/.test(request.revision)) throw fail('CONFLICT', 'Supply the SHA-256 revision returned by read().');
      const before = await snapshot(captured, relative, binary);
      if (before.revision !== request.revision) throw fail('CONFLICT', 'The file changed; reload it before saving.');
      await backupDirectory(captured, false);
      assertSession(captured);
      const approved = await approve('Save project file', `Overwrite existing file: ${relative}\nProject: ${captured.path}\nFull path: ${before.absolute}\nNew size: ${bytes.length} bytes\nAn exact backup will be saved in .cache/editor-backups.`);
      assertSession(captured);
      if (approved !== true) throw fail('APPROVAL_DENIED', 'File save was not approved.');
      await permission();
      const after = await snapshot(captured, relative, binary);
      if (after.revision !== request.revision || !sameVersion(before.stat, after.stat)) throw fail('CONFLICT', 'The file changed while approval was pending; reload it before saving.');
      const backupRoot = await backupDirectory(captured, true);
      const backup = path.join(backupRoot, `${hash(Buffer.from(relative)).slice(0, 16)}-${crypto.randomUUID()}.bak`);
      await createExclusive(backup, after.bytes, 0o600);
      const checked = await snapshot(captured, relative, binary);
      if (checked.revision !== request.revision || !sameVersion(after.stat, checked.stat)) throw fail('CONFLICT', 'The file changed before saving; no overwrite was performed.');
      const temporaryPath = path.join(path.dirname(after.absolute), `.scalemax-${crypto.randomUUID()}.tmp`);
      await resolve(captured, relative);
      const temporaryStat = await createExclusive(temporaryPath, bytes, after.stat.mode & 0o7777);
      temporary = { path: temporaryPath, stat: temporaryStat };
      await permission();
      const final = await snapshot(captured, relative, binary);
      if (final.revision !== request.revision || !sameVersion(after.stat, final.stat)) throw fail('CONFLICT', 'The file changed immediately before saving; no overwrite was performed.');
      const tempStat = await walkAbsolute(temporary.path);
      if (!sameVersion(tempStat, temporary.stat) || !tempStat.isFile() || tempStat.nlink !== 1) throw fail('CONFLICT', 'The staged save was replaced or modified.');
      await verifyRoot(captured);
      assertSession(captured);
      await fsp.rename(temporary.path, final.absolute);
      temporary = null;
      sandboxGuard.accept(final.absolute);
      // Saved: reported as saved even when the session ended meanwhile (a stopped reply), so
      // the change is recorded for undo.
      if (binary) return { path: relative, revision: hash(bytes), size: bytes.length };
      return { path: relative, content: request.content, revision: hash(bytes) };
    } finally {
      if (temporary) {
        try {
          // Checked on disk, not against the session: a session disposed mid-save (a stopped
          // reply) must still remove its own staging file.
          await rootUnchanged(captured);
          const stat = await walkAbsolute(temporary.path);
          if (sameFile(stat, temporary.stat) && stat.isFile() && stat.nlink === 1) await fsp.unlink(temporary.path);
        } catch { /* Never remove an unverified path; a failed save may leave its own staging file. */ }
      }
      unlock();
      markIdle();
    }
  }

  // Creates a new text file (never overwrites; use write() with a revision for that). Missing
  // parent folders are created one level at a time, and no path component may be a link.
  async function create(request) {
    return createFile(request, false);
  }

  async function createFile(request, binary) {
    const captured = session();
    if (writeBusy) throw fail('WRITE_BUSY', 'Another save is awaiting approval or completing.');
    writeBusy = true;
    const unlock = await lockRoot(captured.path);
    try {
      await permission();
      const relative = relativePath(request?.path);
      const bytes = contentBytes(request, binary);
      const existing = await resolve(captured, relative, { missing: true });
      if (existing.stat) throw fail('EXISTS', 'That file already exists; read it and save it with its revision instead.');
      const approved = await approve('Create project file', `Create new file: ${relative}\nProject: ${captured.path}\nSize: ${bytes.length} bytes`);
      assertSession(captured);
      if (approved !== true) throw fail('APPROVAL_DENIED', 'File creation was not approved.');
      await permission();
      await verifyRoot(captured);
      let absolute = captured.path;
      for (const part of relative.split('/').slice(0, -1)) {
        absolute = path.join(absolute, part);
        let stat;
        try {
          stat = await fsp.lstat(absolute);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          try { await fsp.mkdir(absolute, { mode: 0o755 }); } catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
          stat = await fsp.lstat(absolute);
        }
        if (stat.isSymbolicLink()) throw fail('SYMLINK', 'Symbolic links are not allowed in workspace paths.');
        if (!stat.isDirectory()) throw fail('NOT_DIRECTORY', 'A path component is not a directory.');
      }
      const target = await resolve(captured, relative, { missing: true });
      if (target.stat) throw fail('EXISTS', 'That file already exists; read it and save it with its revision instead.');
      try {
        await createExclusive(target.absolute, bytes, 0o644);
        sandboxGuard.accept(target.absolute);
      } catch (error) {
        if (error.code === 'EEXIST') throw fail('EXISTS', 'That file already exists; read it and save it with its revision instead.');
        throw error;
      }
      // Created: reported as created even when the session ended meanwhile (see write()).
      if (binary) return { path: relative, revision: hash(bytes), size: bytes.length };
      return { path: relative, content: request.content, revision: hash(bytes) };
    } finally {
      unlock();
      markIdle();
    }
  }

  // Deletes one project file (the undo of a file a reply created). Guarded like write(): the
  // revision must still match (nothing changed since the caller looked), no links, no secret
  // paths, and the file is backed up in .cache/editor-backups first. Folders are left as they are.
  // `binary: true` deletes any file up to 25 MB (one readBinary() returned the revision of).
  async function remove(request) {
    const binary = request?.binary === true;
    const captured = session();
    if (writeBusy) throw fail('WRITE_BUSY', 'Another save is awaiting approval or completing.');
    writeBusy = true;
    const unlock = await lockRoot(captured.path);
    try {
      await permission();
      const relative = relativePath(request?.path);
      if (typeof request.revision !== 'string' || !/^[a-f0-9]{64}$/.test(request.revision)) throw fail('CONFLICT', 'Supply the SHA-256 revision returned by read().');
      const before = await snapshot(captured, relative, binary);
      if (before.revision !== request.revision) throw fail('CONFLICT', 'The file changed; reload it before deleting it.');
      const approved = await approve('Delete project file', `Delete file: ${relative}\nProject: ${captured.path}\nAn exact backup will be saved in .cache/editor-backups.`);
      assertSession(captured);
      if (approved !== true) throw fail('APPROVAL_DENIED', 'File deletion was not approved.');
      await permission();
      const backupRoot = await backupDirectory(captured, true);
      const backup = path.join(backupRoot, `${hash(Buffer.from(relative)).slice(0, 16)}-${crypto.randomUUID()}.bak`);
      await createExclusive(backup, before.bytes, 0o600);
      const checked = await snapshot(captured, relative, binary);
      if (checked.revision !== request.revision || !sameVersion(before.stat, checked.stat)) throw fail('CONFLICT', 'The file changed before it could be deleted; nothing was deleted.');
      await verifyRoot(captured);
      assertSession(captured);
      await fsp.unlink(checked.absolute);
      return { path: relative, removed: true };
    } finally {
      unlock();
      markIdle();
    }
  }

  // The user's own file actions in the Workspace tab (lib/file-actions.cjs): rename, a new folder,
  // move to the Trash, files dropped onto the tree. Same rules as a save (inside the project, no
  // links, no secret paths, one change at a time in a folder); nothing is ever overwritten.
  async function change(run) {
    const captured = session();
    if (writeBusy) throw fail('WRITE_BUSY', 'Another save is awaiting approval or completing.');
    writeBusy = true;
    const unlock = await lockRoot(captured.path);
    try {
      await permission();
      return await run(captured);
    } finally {
      unlock();
      markIdle();
    }
  }

  async function parentFolder(captured, relative) {
    const parent = await resolve(captured, relative.split('/').slice(0, -1).join('/'), { empty: true });
    if (!parent.stat.isDirectory()) throw fail('NOT_DIRECTORY', 'A path component is not a directory.');
    return parent;
  }

  /** Renames or moves one file or folder inside the project: { from, to }, project-relative. */
  async function rename(request) {
    return change(async (captured) => {
      const from = await resolve(captured, relativePath(request?.from));
      const to = relativePath(request?.to);
      const directory = from.stat.isDirectory();
      if (!directory && !from.stat.isFile()) throw fail('NOT_FILE', 'Only files and folders can be renamed.');
      if (to === from.relative) return { from: from.relative, path: to, type: directory ? 'directory' : 'file' };
      if (directory && to.startsWith(`${from.relative}/`)) throw fail('INVALID_PATH', 'A folder cannot be moved into itself.');
      const parent = await parentFolder(captured, to);
      const target = path.join(parent.absolute, to.split('/').at(-1));
      let existing = null;
      try { existing = await fsp.lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      // The same file under another letter case (a disk that ignores case): only its name changes.
      const sameName = existing && sameFile(existing, from.stat) && target.toLowerCase() === from.absolute.toLowerCase();
      if (existing && !sameName) throw fail('EXISTS', 'Something with that name is already there.');
      await verifyRoot(captured);
      await fsp.rename(from.absolute, target);
      return { from: from.relative, path: to, type: directory ? 'directory' : 'file' };
    });
  }

  /** Makes one new folder (its parent must exist). */
  async function makeDirectory(request) {
    return change(async (captured) => {
      const relative = relativePath(request?.path);
      const parent = await parentFolder(captured, relative);
      const target = path.join(parent.absolute, relative.split('/').at(-1));
      try {
        await fsp.mkdir(target, { mode: 0o755 });
      } catch (error) {
        if (error.code === 'EEXIST') throw fail('EXISTS', 'Something with that name is already there.');
        throw error;
      }
      return { path: relative };
    });
  }

  /** Moves one file or folder to the system's Trash with `moveToTrash(absolute)`; never the project folder itself. */
  async function trash(request, moveToTrash) {
    return change(async (captured) => {
      const entry = await resolve(captured, relativePath(request?.path));
      await moveToTrash(entry.absolute);
      return { path: entry.relative, removed: true };
    });
  }

  /** Copies an outside file the user dropped (`handle`, open for reading) to a new project file. */
  async function importFile(request, handle) {
    return change(async (captured) => {
      const relative = relativePath(request?.path);
      const parent = await parentFolder(captured, relative);
      const target = path.join(parent.absolute, relative.split('/').at(-1));
      let copy;
      try {
        copy = await fsp.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o644);
      } catch (error) {
        if (error.code === 'EEXIST') throw fail('EXISTS', 'Something with that name is already there.');
        throw error;
      }
      try {
        await pipeline(handle.createReadStream({ autoClose: false, start: 0 }), copy.createWriteStream());
      } catch (error) {
        await copy.close().catch(() => {});
        await fsp.unlink(target).catch(() => {});
        throw error;
      }
      return { path: relative };
    });
  }

  // Waiters for the end of the save, creation or deletion in progress (idle()).
  let idleWaiters = [];
  function markIdle() {
    writeBusy = false;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
  /** Resolves when no save, creation or deletion of this session is in progress. */
  function idle() {
    return writeBusy ? new Promise((resolve) => { idleWaiters.push(resolve); }) : Promise.resolve();
  }

  function environment() {
    const env = { HOME: homeDir, PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' };
    for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM']) if (typeof process.env[key] === 'string') env[key] = process.env[key];
    // Windows programs need their system variables (lib/commands.cjs); nothing changes elsewhere.
    Object.assign(env, platformEnvironment());
    // Opened from the Finder the app has no locale at all (lib/shell-path.cjs fills it in when it
    // can): without one, Ruby (CocoaPods), Python and friends fail on any non-ASCII text.
    if (!env.LANG) env.LANG = DEFAULT_LANG;
    return env;
  }

  async function git(captured, args) {
    await verifyRoot(captured);
    // Not while something a sandboxed command made here is untrusted (lib/sandbox-guard.cjs).
    try {
      await sandboxGuard.check(captured.path);
    } catch (error) {
      throw fail('GIT_UNSAFE', error.message);
    }
    // LC_ALL=C: Git's messages stay in English, which repository() reads.
    const env = { ...environment(), LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_ATTR_NOSYSTEM: '1', GIT_PAGER: 'cat', PAGER: 'cat' };
    return new Promise((resolvePromise, reject) => {
      let child;
      let finished = false;
      let total = 0;
      let overflow = false;
      const done = (error, stdout = Buffer.alloc(0), stderr = Buffer.alloc(0)) => {
        finished = true;
        if (child) gitChildren.delete(child);
        try { assertSession(captured); } catch (sessionError) { reject(sessionError); return; }
        stdout = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
        stderr = Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr || '');
        if (overflow || stdout.length + stderr.length > LIMIT || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { reject(fail('OUTPUT_LIMIT', 'Git output exceeded 1 MiB; narrow the requested path.')); return; }
        if (error?.code === 'ENOENT') { reject(fail('GIT_UNAVAILABLE', 'Git was not found. Install Git and make it available on PATH.')); return; }
        if (error?.killed || error?.code === 'ETIMEDOUT') { reject(fail('GIT_TIMEOUT', 'Git exceeded its 5-second limit.')); return; }
        if (error && !Number.isInteger(error.code)) { reject(fail('GIT_ERROR', `Unable to run Git: ${error.message}`)); return; }
        resolvePromise({ code: error ? error.code : 0, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') });
      };
      try {
        child = execFileImpl('git', [...GIT_PREFIX, ...args], { cwd: captured.path, env, shell: false, encoding: 'buffer', maxBuffer: LIMIT, timeout: 5000, killSignal: 'SIGKILL', windowsHide: true }, done);
        if (child && !finished) {
          gitChildren.add(child);
          const count = chunk => {
            total += Buffer.byteLength(chunk);
            if (total > LIMIT && !overflow) { overflow = true; child.kill('SIGKILL'); }
          };
          child.stdout?.on('data', count);
          child.stderr?.on('data', count);
        }
      } catch (error) { done(error); }
    });
  }

  function gitSuccess(result) {
    if (result.code !== 0) throw fail('GIT_ERROR', `Git failed (${result.code}): ${result.stderr.trim() || 'No diagnostic was returned.'}`);
    return result.stdout;
  }

  async function exists(absolute) {
    try {
      await fsp.lstat(absolute);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async function repository(captured) {
    await verifyRoot(captured);
    let metadata = null;
    try {
      metadata = await fsp.lstat(path.join(captured.path, '.git'));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (metadata?.isSymbolicLink()) throw fail('SYMLINK', 'Git metadata cannot be a symbolic link.');
    // A commondir in a .git folder sends Git to another folder's config and hooks, which then run
    // here. Git writes one only under .git/worktrees/ (a linked worktree's .git is a file), so a
    // .git folder holding one was made by hand or by a command; the sandbox refuses to write it.
    // A linked worktree (a task's own checkout, lib/git-flow.cjs) is a repository root like any
    // other: its .git file names <main>/.git/worktrees/<name>, and hooks stay off either way.
    if (metadata?.isDirectory() && await exists(path.join(captured.path, '.git', 'commondir'))) {
      throw fail('GIT_UNSAFE', 'This project\'s .git folder points Git at another folder (.git/commondir), so ScaleMax does not run Git here. Remove .git/commondir if you did not put it there.');
    }
    const result = await git(captured, ['rev-parse', '--show-toplevel']);
    if (result.code !== 0 && /fatal: not a git repository(?:\s|\()/i.test(result.stderr)) return false;
    const top = gitSuccess(result).replace(/\r?\n$/, '');
    // Git for Windows writes the folder with forward slashes (C:/Users/...).
    return process.platform === 'win32' ? samePath(path.win32.normalize(top), captured.path) : top === captured.path;
  }

  function visibleGitPath(value) {
    try { relativePath(value); } catch { return false; }
    return !value.split('/').some(part => EXCLUDED.has(part.toLowerCase()));
  }

  async function gitStatus() {
    const captured = session();
    if (!await repository(captured)) return { isRepo: false, branch: null, files: [] };
    const status = gitSuccess(await git(captured, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all']));
    const branchResult = await git(captured, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = branchResult.code === 1 ? '(detached HEAD)' : gitSuccess(branchResult).replace(/\r?\n$/, '');
    const records = status.split('\0');
    const files = [];
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (!record) continue;
      if (record.length < 4 || record[2] !== ' ') throw fail('GIT_ERROR', 'Git returned malformed status output.');
      const state = record.slice(0, 2);
      const filePath = record.slice(3);
      if (/[RC]/.test(state)) {
        const source = records[++i];
        if (!source) throw fail('GIT_ERROR', 'Git returned an incomplete rename record.');
        if (!visibleGitPath(source)) continue;
      }
      const candidate = filePath.endsWith('/') ? filePath.slice(0, -1) : filePath;
      if (visibleGitPath(candidate)) files.push({ status: state, path: candidate });
    }
    assertSession(captured);
    return { isRepo: true, branch, files };
  }

  async function gitDiff(relative = '') {
    const captured = session();
    relative = relativePath(relative, true);
    await resolve(captured, relative, { empty: true, missing: true });
    if (!await repository(captured)) throw fail('NOT_REPOSITORY', 'The selected project is not the root of a Git repository.');
    const flags = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', '--submodule=short'];
    // Enumerate first so an all-project diff cannot disclose tracked secret files.
    const names = gitSuccess(await git(captured, ['diff', ...flags, '--name-only', '-z', '--', ...(relative ? [relative] : [])]));
    const paths = [];
    for (const name of names.split('\0').filter(Boolean)) {
      if (!visibleGitPath(name)) continue;
      await resolve(captured, name, { missing: true });
      paths.push(name);
    }
    if (!paths.length) return '';
    return gitSuccess(await git(captured, ['diff', ...flags, '--', ...paths]));
  }

  function checkJob(job) {
    if (job.cancelled) throw fail('COMMAND_CANCELLED', 'Command cancelled.');
    assertSession(job.session);
  }

  /**
   * Runs one shell command in the project folder.
   * @param {{command: string, timeoutMs?: number, endless?: boolean, onOutput?: (text: string, stream: 'out'|'err') => void, signal?: AbortSignal}} request
   *   timeoutMs: 1 s to 10 min (default 30 s); endless: the user's own command (Terminal), which only
   *   ends by itself or by cancel(), however long it runs and however much it prints (the end of it is
   *   kept); onOutput hears stdout and stderr as they arrive; an aborted signal stops the command like
   *   cancel().
   */
  async function run(request) {
    const captured = session();
    const command = request?.command;
    if (typeof command !== 'string' || !command.trim() || command.length > 4000 || command.includes('\0')) throw fail('INVALID_COMMAND', 'Provide a nonempty command of at most 4000 characters without NUL bytes.');
    const timeoutMs = request?.timeoutMs === undefined ? COMMAND_TIMEOUT_MS : request.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_COMMAND_TIMEOUT_MS) throw fail('INVALID_COMMAND', 'The command time limit must be between 1 second and 10 minutes.');
    const endless = request?.endless === true;
    const onOutput = typeof request?.onOutput === 'function' ? request.onOutput : null;
    const signal = request?.signal && typeof request.signal.addEventListener === 'function' ? request.signal : null;
    const tty = request?.tty === true && ttySupported();
    const sandbox = request?.sandbox && typeof request.sandbox === 'object' ? request.sandbox : null;
    if (sandbox && (typeof sandbox.appData !== 'string' || !path.isAbsolute(sandbox.appData))) throw fail('INVALID_COMMAND', 'The sandbox needs the app data folder.');
    if (active) throw fail('COMMAND_BUSY', 'Another command is running or awaiting approval.');
    const job = { session: captured, cancelled: false, stop: null, notifyCancel: null };
    const cancelled = new Promise(resolvePromise => { job.notifyCancel = () => resolvePromise(false); });
    active = job;
    const onAbort = () => {
      if (job.cancelled) return;
      job.cancelled = true;
      job.notifyCancel();
      job.stop?.(fail('COMMAND_CANCELLED', 'Command cancelled.'));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const seconds = Math.round(timeoutMs / 1000);
    try {
      await permission();
      await verifyRoot(captured);
      checkJob(job);
      const how = `${tty ? 'in a terminal' : 'without a terminal'}, ${sandbox?.vm ? `in the virtual machine${sandbox.network === false ? ' without network' : ''}` : sandbox ? `in the sandbox${sandbox.network === false ? ' without network' : ''}` : 'outside the sandbox'}`;
      const approved = await Promise.race([Promise.resolve().then(() => approve('Run project command', `Command (executed exactly as shown):\n${command}\n\nWorking directory:\n${captured.path}\n\nRuns ${how}. ${endless ? 'It runs until it ends or is stopped.' : `Limits: ${seconds} seconds and 1 MiB combined output.`}`)), cancelled]);
      checkJob(job);
      if (approved !== true) throw fail('APPROVAL_DENIED', 'Command execution was not approved.');
      await permission();
      await verifyRoot(captured);
      checkJob(job);
      // In a terminal (tty) and in the sandbox for this very folder, when asked (lib/commands.cjs).
      const box = sandbox ? { project: captured.path, network: sandbox.network !== false, appData: sandbox.appData, ...(sandbox.vm ? { vm: sandbox.vm } : {}) } : null;
      // The virtual machine: running, with this folder mounted (and its Git folders read-only).
      // A folder that runs on this computer instead never gets the machine (lib/vm/service.cjs
      // decides before the approval card and the model's text); prepare() refuses one that
      // changed since, so a command never runs elsewhere than it was described.
      if (box?.vm) box.scan = await box.vm.prepare(captured.path);
      // Linux: the search for Git folders the sandbox needs, done first without holding up the app.
      else if (box && process.platform === 'linux') box.scan = await sandboxGuard.prepare(captured.path);
      // Outside it: what a sandboxed command made before is judged now, not taken for this one's.
      else if (!box) await sandboxGuard.settled(captured.path);
      checkJob(job);
      return await new Promise((resolvePromise, reject) => {
        const stdout = [];
        const stderr = [];
        let size = 0;
        let child;
        const groups = new Set();
        let timer;
        let finished = false;
        let failure = null;
        // A Linux sandbox's check of what the command left, or the new baseline after a command
        // outside it (lib/sandbox-guard.cjs).
        let ticket = null;
        let release = null;
        const outsideToken = box ? null : sandboxGuard.outside(captured.path, { checked: true, endless });
        function finish(code, error) {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          job.stop = null;
          // The virtual machine lets go; its note when the machine died under the command.
          const vmNote = release ? Promise.resolve(release(code)).catch(() => '') : Promise.resolve('');
          const textOf = (pieces) => (endless ? Buffer.concat(pieces).subarray(-LIMIT) : Buffer.concat(pieces)).toString('utf8');
          const errorText = textOf(stderr);
          const out = textOf(stdout);
          const guardNote = ticket ? Promise.resolve(sandboxGuard.end(ticket)).catch(() => '') : Promise.resolve('');
          const checked = Promise.all([vmNote, guardNote]).then((notes) => notes.filter(Boolean).join('\n'));
          if (outsideToken) outsideToken.done().catch(() => {});
          checked.then((guarded) => {
            const result = { stdout: out, stderr: guarded ? `${errorText}${errorText && !errorText.endsWith('\n') ? '\n' : ''}${guarded}\n` : errorText, exitCode: Number.isInteger(code) ? code : null };
            // The user's command ended by itself and left something of it at work (`server > log &`).
            if (endless && !failure && groupLives(child?.pid)) result.behind = { lives: () => groupLives(child.pid), end: () => endTree({ pid: child.pid }) };
            const finalError = failure || error;
            if (finalError) reject(Object.assign(finalError, result));
            else resolvePromise(result);
          });
        }
        let closed;
        const whenClosed = new Promise((done) => { closed = done; });
        job.stop = error => {
          if (finished || failure) return;
          failure = error;
          clearTimeout(timer);
          const ending = endTree(child, { groups });
          job.ending = ending;
          endings.add(ending);
          // It has ended when all it started has, also when somebody else still holds its output.
          void ending.done.then(() => Promise.race([whenClosed, new Promise((done) => { setTimeout(done, CLOSE_WAIT_MS); })])).then(() => {
            endings.delete(ending);
            for (const stream of [child?.stdout, child?.stderr]) stream?.destroy?.();
            finish(null);
          });
        };
        // One decoder per stream, so a character split between two reads is not garbled.
        const decoders = new Map();
        let burst = 0;
        function takeRest() {
          burst = 0;
          const streams = [child.stdout, child.stderr];
          for (const stream of streams) stream.pause();
          setTimeout(() => { for (const stream of streams) stream.resume(); }, BURST_REST_MS);
        }
        function collect(destination, chunk) {
          if (finished || failure) return;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const available = endless ? bytes.length : LIMIT - size;
          const kept = bytes.subarray(0, Math.max(0, available));
          destination.push(kept);
          size += Math.min(bytes.length, available);
          if (endless) {
            // Only the end of it is kept.
            if (size > 3 * LIMIT || destination.length > MAX_PIECES) {
              for (const pieces of [stdout, stderr]) pieces.splice(0, pieces.length, Buffer.from(Buffer.concat(pieces).subarray(-LIMIT)));
              size = stdout[0].length + stderr[0].length;
            }
            burst += Math.max(bytes.length, BURST_PIECE);
            if (burst >= BURST_BYTES) takeRest();
          }
          if (onOutput && kept.length) {
            if (!decoders.has(destination)) decoders.set(destination, new TextDecoder('utf-8'));
            const text = decoders.get(destination).decode(kept, { stream: true });
            if (text) {
              try { onOutput(text, destination === stderr ? 'err' : 'out'); } catch { /* a listener never stops the command */ }
            }
          }
          if (bytes.length > available) job.stop(fail('OUTPUT_LIMIT', 'Command output exceeded 1 MiB; the process group was terminated.'));
        }
        const windows = process.platform === 'win32';
        const env = tty ? { ...environment(), TERM: 'xterm-256color' } : environment();
        try {
          // Inside the try: the Linux sandbox refuses a folder too large to check (SandboxError).
          const line = commandLine(command, { tty, box });
          const { file, args, windowsVerbatimArguments, terminalGroup } = line;
          if (typeof line.release === 'function') release = line.release;
          if (Array.isArray(line.placeholders)) ticket = sandboxGuard.begin(captured.path, { ...line, label: command });
          // A command in the virtual machine keeps an open input (the guest ends it when that closes).
          child = spawnImpl(file, args, { cwd: captured.path, env: line.env ? { ...env, ...line.env } : env, shell: false, detached: !windows, stdio: terminalGroup ? [...TERMINAL_STDIO] : tty || line.stdinPipe ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments });
          // A terminal command's own process group, stopped with the rest (reported after a stop:
          // what is left of it ends now).
          watchTerminalGroup(child, (pid) => { groups.add(pid); if (failure) job.ending.now(); });
          child.on('error', error => finish(null, fail('COMMAND_FAILED', `Unable to start the command: ${error.message}`)));
          child.on('close', code => { closed(); if (!failure) finish(code); });
          // The terminal's input side waits for input that never comes: end it with the command.
          if (tty || line.stdinPipe) {
            child.stdin?.on('error', () => {});
            child.on('exit', () => { try { child.stdin?.end(); } catch { /* closed */ } });
          }
          child.stdout.on('data', chunk => collect(stdout, chunk));
          child.stderr.on('data', chunk => collect(stderr, chunk));
          if (!endless) timer = setTimeout(() => job.stop?.(fail('COMMAND_TIMEOUT', `Command exceeded ${seconds} seconds; the process group was terminated.`)), timeoutMs);
        } catch (error) { finish(null, fail('COMMAND_FAILED', `Unable to start the command: ${error.message}`)); }
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (active === job) active = null;
    }
  }

  /**
   * Ends the service, and a command under way: at once, or (`gently`) with the time a stop gives it.
   * Resolves when that has ended.
   */
  function dispose({ gently = false } = {}) {
    if (!disposed) {
      disposed = true;
      invalidate();
    }
    if (!gently) for (const ending of endings) ending.now();
    return Promise.all([...endings].map(({ done }) => done)).then(() => {});
  }

  // The full path of a project file or folder, after the same checks as reading it (no links, no
  // secret paths, inside the project). For handing a file to the operating system, never for
  // reading it here.
  async function absolutePath(relative) {
    const captured = session();
    const entry = await resolve(captured, relative, { empty: true });
    if (entry.stat.isSymbolicLink()) throw fail('SYMLINK', 'Symbolic links are not allowed in workspace paths.');
    return { path: entry.absolute, relative: entry.relative, type: entry.stat.isDirectory() ? 'directory' : 'file' };
  }

  /** What a path is on disk, after the same checks as reading it: its full path, type and lstat. */
  async function inspect(relative) {
    const entry = await resolve(session(), relative, { empty: true });
    return { path: entry.absolute, relative: entry.relative, type: entry.stat.isDirectory() ? 'directory' : entry.stat.isFile() ? 'file' : 'other', stat: entry.stat };
  }

  return { select, current, list, names, read, readBinary, write, writeBinary, create, remove, rename, makeDirectory, trash, importFile, idle, absolutePath, inspect, gitStatus, gitDiff, run, cancel, dispose };
}

module.exports = { createWorkspace, folderMissing, secretPath, samePath, BINARY_LIMIT, LIST_LIMIT };
