'use strict';
// What the window can do with files: open one in its own app, show it in its folder, download a
// copy, save something it made, look files up for the cards under a reply, and the Workspace
// tab's rename, new file, new folder and Trash.
//
// The window names a file by the path a reply, a tool or the file tree gave it, and none of those
// is trusted. Every path is looked up in the task's folder by a workspace session
// (lib/workspace.cjs): inside the folder, no link anywhere on the way, no second name on the disk
// (a hard link), no secret file, never ScaleMax's own data (lib/app-data-guard.cjs). Anything that
// would run when opened (an app, a script, an installer, a document with macros, a file with an
// execute bit) is only ever shown in its folder. Copies never overwrite a file. Saves outside the
// folder go where the user chose in the system's save dialog, and opening one again takes an id
// of this run, never a path.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { fileURLToPath } = require('node:url');
const { isLauncherName } = require('./computer-tools.cjs');
const { walkFolder, COPY_NOISE } = require('./folder-files.cjs');

const LIMITS = {
  pathChars: 4096,
  nameChars: 120,
  infoPaths: 100,
  saved: 300,
  previews: 400,
  textChars: 64 * 1024 * 1024,
  bytes: 64 * 1024 * 1024,
  previewImageBytes: 40 * 1024 * 1024,
  copies: 999,
  dropped: 50,
  // A folder dropped onto the tree.
  folderFiles: 5000,
  folderBytes: 1024 * 1024 * 1024,
  // The look through a task's folder for what a command made (made()).
  walk: { folders: 1500, files: 40000, ms: 2500, hits: 200 },
  windows: 200,
  windowHits: 40,
};

// Besides the launchers computer_open refuses (lib/computer-tools.cjs): what installs, mounts,
// changes settings, runs macros or is handed to an interpreter when it is double-clicked.
const RUNS = new RegExp(`\\.(?:${[
  'docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'xla', 'xll', 'xlm', 'xlsb', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm', 'wll', 'slk', 'iqy', 'oqy',
  'rqy', 'dqy', 'odc', 'one', 'accdb', 'accde', 'accda', 'accdr', 'mdb', 'mde', 'ade', 'adp', 'pub',
  'dmg', 'iso', 'img', 'vhd', 'vhdx', 'sparseimage', 'sparsebundle', 'toast', 'cab', 'apk', 'aab', 'ipa', 'xapk',
  'chm', 'hlp', 'swf', 'mobileconfig', 'configprofile', 'provisionprofile', 'rdp', 'remmina', 'ica', 'ovpn', 'shortcut', 'vsix',
  'crx', 'xpi', 'oxt', 'saver', 'kext', 'plugin', 'bundle', 'component', 'qlgenerator', 'mdimporter', 'service', 'wflow',
  'osax', 'dylib', 'so', 'dll', 'sys', 'drv', 'ocx', 'efi', 'theme', 'themepack', 'deskthemepack', 'cer', 'crt', 'der',
  'rb', 'rbw', 'pl', 'tcl', 'ahk', 'au3', 'lua', 'cjs', 'mjs', 'elf', 'bin', 'out', 'nix', 'guile', 'class', 'war',
].join('|')})$`, 'i');

const IMAGE_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
};
const AUDIO_TYPES = {
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', weba: 'audio/webm',
};
const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/mp4' };

// What a command may have made for the user. `strong` kinds count everywhere; the others not in
// a build folder, where they are parts of the build.
const STRONG = new Set([
  'docx', 'doc', 'odt', 'rtf', 'pages', 'pdf', 'epub', 'xlsx', 'xls', 'ods', 'numbers', 'pptx', 'ppt', 'odp', 'zip', 'tar', 'gz', 'tgz',
  'bz2', 'xz', '7z', 'rar', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi',
]);
const WEAK = new Set(['csv', 'tsv', 'html', 'htm', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'heic', 'tif', 'tiff', 'ics', 'psd', 'ai', 'eps']);
const NEVER_WALK = new Set([
  'node_modules', 'bower_components', 'venv', 'env', 'site-packages', '__pycache__', 'vendor', 'pods', 'deriveddata', 'coverage', 'htmlcov',
]);
const BUILD_FOLDERS = new Set(['dist', 'build', 'out', 'target', 'bin', 'obj', 'release', 'debug', 'tmp', 'temp', 'test-results', 'playwright-report']);

// Control characters, and the marks that make a name read differently from what it is
// ("photo<right-to-left>gnp.exe").
const ODD_CHARACTERS = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩﻿]/g;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

class FileActionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FileActionError';
    this.code = code;
  }
}
const refuse = (code, message) => { throw new FileActionError(code, message); };

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extension(name) {
  const match = /\.([a-z0-9-]+)$/i.exec(path.basename(String(name || '')));
  return match && match.index > 0 ? match[1].toLowerCase() : '';
}

/** A file name that is safe on every system: no folders, no odd characters, not too long. */
function safeName(value, fallback = 'file') {
  let name = String(value ?? '').split(/[/\\]/).pop().replace(ODD_CHARACTERS, '').replace(/[<>:"|?*]/g, '-').trim().replace(/[. ]+$/, '');
  if (!name || /^\.+$/.test(name)) name = fallback;
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  const ext = path.extname(name);
  if (name.length > LIMITS.nameChars) name = ext.length > 0 && ext.length <= 16 ? name.slice(0, LIMITS.nameChars - ext.length).trimEnd() + ext : name.slice(0, LIMITS.nameChars).trimEnd();
  return name;
}

/** The words for a name the user typed that cannot be used, or '' when it can. */
function nameProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return 'Type a name.';
  if (value !== value.trim() || /[. ]$/.test(value)) return 'A name cannot start or end with a space, or end with a dot.';
  if (value.length > 200) return 'That name is too long.';
  ODD_CHARACTERS.lastIndex = 0;
  if (ODD_CHARACTERS.test(value) || /[<>:"|?*\\/]/.test(value)) return 'A name cannot have any of these: / \\ : * ? " < > |';
  if (value === '.' || value === '..' || WINDOWS_RESERVED.test(value)) return 'That name is kept for the system. Try another one.';
  return '';
}

/** Whether opening this file would run something, so it is only shown in its folder. */
function runsWhenOpened(name, stat = null, platform = process.platform) {
  if (isLauncherName(name) || RUNS.test(path.basename(String(name || '')))) return true;
  // A name that ends in dots or spaces is another name to Windows.
  if (platform === 'win32' && /[. ]$/.test(String(name || ''))) return true;
  // The permission to run says nothing about a document: on a USB stick or a shared drive every
  // file has it, and its app opens it all the same.
  const ext = extension(name);
  if (STRONG.has(ext) || WEAK.has(ext) || previewType(name) || ext === 'txt' || ext === 'md') return false;
  return Boolean(stat && platform !== 'win32' && stat.isFile() && (stat.mode & 0o111) !== 0);
}

/** The picture, sound or video type the window can show for a file name, or null. */
function previewType(name) {
  const ext = extension(name);
  if (IMAGE_TYPES[ext]) return { kind: 'image', mime: IMAGE_TYPES[ext] };
  if (AUDIO_TYPES[ext]) return { kind: 'audio', mime: AUDIO_TYPES[ext] };
  if (VIDEO_TYPES[ext]) return { kind: 'video', mime: VIDEO_TYPES[ext] };
  return null;
}

function inside(relative, api) {
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

/**
 * The project-relative spellings a path may mean, likeliest first ('' is the folder itself), and
 * whether it names a place outside the folder. A reply writes paths in every way there is:
 * relative, "./x", with backslashes, with the folder's own name in front, absolute (also through
 * a link such as /tmp on a Mac), "~/…", a file: address. Whatever comes out is still only a
 * candidate: the workspace session checks it.
 * @returns {{ tries: string[], outside: boolean }}
 */
function candidates(value, root, { platform = process.platform, home = os.homedir(), realpath = () => null } = {}) {
  const nothing = { tries: [], outside: true };
  if (typeof value !== 'string' || value.length > LIMITS.pathChars || value.includes('\0')) return nothing;
  const api = platform === 'win32' ? path.win32 : path.posix;
  const tries = [];
  const add = (relative) => {
    const clean = relative.split(api.sep).join('/').replace(/\/+$/, '');
    if (!tries.includes(clean)) tries.push(clean);
  };
  // The real place of a path: other spellings of the folder, letter case, links inside the folder.
  const addReal = (full) => {
    let real = null;
    try { real = realpath(full); } catch { real = null; }
    const relative = real ? api.relative(root, real) : '..';
    if (!inside(relative, api)) return false;
    add(relative);
    return true;
  };
  let given = value.trim();
  if (/^file:/i.test(given)) {
    try { given = fileURLToPath(given, { windows: platform === 'win32' }); } catch { return nothing; }
  }
  if (/^~[/\\]/.test(given)) given = api.join(home, given.slice(2));
  if (given === '' || given === '.' || given === './') return { tries: [''], outside: false };
  // "/src/app.js" on Windows is no full path: it starts at the folder, like everywhere below.
  const absolute = api.isAbsolute(given) && !(platform === 'win32' && /^[/\\](?![/\\])/.test(given));
  let outside = false;
  if (absolute) {
    const relative = api.relative(root, api.normalize(given));
    outside = !inside(relative, api);
    if (!outside) add(relative);
    if (addReal(given)) outside = false;
  }
  if (!absolute || (platform !== 'win32' && outside)) {
    const slashes = (platform === 'win32' || !given.includes('/') ? given.replace(/\\/g, '/') : given).replace(/^\/+/, '');
    const normal = path.posix.normalize(slashes);
    if (normal === '..' || normal.startsWith('../')) return { tries, outside: !tries.length };
    const relative = normal === '.' ? '' : normal;
    add(relative);
    addReal(api.join(root, ...relative.split('/')));
    const name = api.basename(root);
    if (name && relative.startsWith(`${name}/`)) add(relative.slice(name.length + 1));
  }
  // A link writes a space as %20.
  if (/%[0-9a-f]{2}/i.test(given)) {
    let decoded = given;
    try { decoded = decodeURIComponent(given); } catch { decoded = given; }
    if (decoded !== given) for (const relative of candidates(decoded, root, { platform, home, realpath }).tries) add(relative);
  }
  return { tries, outside };
}

/**
 * Plain words for what a workspace session refused. `name` is the file's name.
 */
function plainError(error, name = 'That file') {
  switch (error?.code) {
    case 'ENOENT':
    case 'ENOTDIR':
    case 'NOT_DIRECTORY':
    case 'FOLDER_MISSING':
      return new FileActionError('MISSING', `${name} was moved or deleted.`);
    case 'INVALID_PATH':
      return new FileActionError('OUTSIDE', `${name} is not in this chat's folder, so ScaleMax leaves it alone.`);
    case 'SENSITIVE_PATH':
      return new FileActionError('PRIVATE', `${name} is private, so ScaleMax leaves it alone.`);
    case 'SYMLINK':
    case 'HARDLINK':
      return new FileActionError('LINK', `${name} is a link to another file, so ScaleMax leaves it alone.`);
    case 'EXISTS':
    case 'EEXIST':
    case 'ENOTEMPTY':
      return new FileActionError('EXISTS', 'There is already something with that name.');
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return new FileActionError('NO_PERMISSION', `Your computer did not let ScaleMax use ${name}.`);
    case 'ENOSPC':
      return new FileActionError('DISK_FULL', 'Your disk is full. Make some room and try again.');
    case 'EBUSY':
    case 'WRITE_BUSY':
      return new FileActionError('BUSY', `${name} is busy right now. Try again in a moment.`);
    case 'NO_WORKSPACE':
      return new FileActionError('NO_WORKSPACE', 'Open a folder first.');
    default:
      return error;
  }
}

/**
 * An open file ({ handle, stat }) as the answer to a request of the window, in parts when it asks
 * for a part (a video that is seeked in). The handle is closed when it has been read.
 */
async function streamFile({ handle, stat }, request, extra = {}) {
  const size = stat.size;
  const headers = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  let start = 0;
  let end = size - 1;
  if (range && size > 0) {
    start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
    end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(size - 1, Number(range[2]));
    if (!(start <= end)) {
      await handle.close().catch(() => {});
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
  }
  if (!size) {
    await handle.close().catch(() => {});
    return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': '0' } });
  }
  const body = Readable.toWeb(handle.createReadStream({ start, end }));
  if (!range) return new Response(body, { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
  return new Response(body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
}

/**
 * @param {{
 *   folderOf: (taskId: string|null, input: { folder?: string }) => Promise<string>|string,
 *   withFolder: <T>(root: string, run: (session: object) => Promise<T>) => Promise<T>,
 *   window?: () => object|null,
 *   shell: { openPath(path: string): Promise<string>, showItemInFolder(path: string): void, trashItem?(path: string): Promise<void> },
 *   saveDialog: (options: object) => Promise<{ canceled: boolean, filePath?: string }>,
 *   downloads: () => string,
 *   fileIcon?: (path: string) => Promise<object>,
 *   notify?: (payload: object) => void,
 *   madeAt?: (root: string) => number,
 *   platform?: string, home?: string, io?: typeof fs,
 * }} options `madeAt` is when ScaleMax finished making this folder as a chat's separate copy (0: it did not); `folderOf` is the folder a task works in, or a refusal, `withFolder` runs
 *   with a guarded workspace session on it, `workspace(where)` is the checked session of the folder the file tree shows ({ folder, chat }).
 */
function createFileActions({
  folderOf, withFolder, workspace = () => null, shell, saveDialog, downloads, fileIcon = null, notify = () => {}, blocked = () => false, madeAt = () => 0,
  platform = process.platform, home = os.homedir(), io = fs,
}) {
  const fsp = io.promises;
  const constants = io.constants || fs.constants;
  const noFollow = constants.O_NOFOLLOW || 0;
  const nonBlock = constants.O_NONBLOCK || 0;

  // ---- finding a file ------------------------------------------------------------------------
  function taskIdOf(input) {
    const id = isRecord(input) ? input.taskId : undefined;
    if (id === undefined || id === null || id === '') return null;
    if (typeof id !== 'string' || id.length > 200) refuse('INVALID_TASK', 'That chat is not valid.');
    return id;
  }
  function pathOf(input) {
    const value = isRecord(input) ? input.path : undefined;
    if (typeof value !== 'string' || !value.trim() || value.length > LIMITS.pathChars) refuse('INVALID_PATH', 'That file is not valid.');
    return value;
  }
  const shortName = (value) => safeName(String(value).replace(/[/\\]+$/, ''), 'That file');

  /** The checked entry for a path in the session's folder: { path, relative, type, stat }. */
  async function find(session, value) {
    const root = session.current()?.path;
    if (!root) refuse('NO_WORKSPACE', 'Open a folder first.');
    const { tries, outside } = candidates(value, root, { platform, home, realpath: (given) => io.realpathSync.native(given) });
    let problem = null;
    for (const relative of tries) {
      try {
        const entry = await session.inspect(relative);
        if (entry.type === 'other') refuse('NOT_FILE', `${shortName(value)} is not a file.`);
        if (entry.type === 'file' && entry.stat.nlink !== 1) throw Object.assign(new Error('hard link'), { code: 'HARDLINK' });
        return entry;
      } catch (error) {
        if (!problem || problem.code === 'ENOENT') problem = error;
      }
    }
    if (outside && (!problem || problem.code === 'ENOENT')) problem = { code: 'INVALID_PATH' };
    throw plainError(problem, shortName(value));
  }
  async function withEntry(input, run) {
    const taskId = taskIdOf(input);
    const value = pathOf(input);
    const root = await folderOf(taskId, input);
    return withFolder(root, async (session) => run(await find(session, value), session, root));
  }

  async function openAbsolute(absolute, stat) {
    const name = path.basename(absolute);
    if (stat.isDirectory() || runsWhenOpened(name, stat, platform)) {
      shell.showItemInFolder(absolute);
      return { opened: false, shown: true, reason: stat.isDirectory() ? 'folder' : 'program', name };
    }
    const failure = await shell.openPath(absolute);
    if (failure) refuse('OPEN_FAILED', `Your computer has no app that opens ${name}.`);
    return { opened: true, shown: false, name };
  }
  const open = (input) => withEntry(input, (entry) => openAbsolute(entry.path, entry.stat));
  const reveal = (input) => withEntry(input, (entry) => {
    shell.showItemInFolder(entry.path);
    return { shown: true, name: path.basename(entry.path) };
  });

  /** What each path is: never fails for one of them, so a list of cards always shows. */
  async function info(input) {
    const taskId = taskIdOf(input);
    const paths = isRecord(input) && Array.isArray(input.paths) ? input.paths : null;
    if (!paths || paths.length > LIMITS.infoPaths || paths.some((item) => typeof item !== 'string')) refuse('INVALID_PATH', 'Those files are not valid.');
    const missing = (value, reason) => ({ path: value, exists: false, type: null, size: 0, reason });
    let root;
    try {
      root = await folderOf(taskId, input);
      return {
        root,
        files: await withFolder(root, async (session) => {
          const files = [];
          for (const value of paths) {
            try {
              const entry = await find(session, value);
              files.push(describe(value, entry, root, input.preview === true));
            } catch (error) {
              files.push(missing(value, error?.code || 'UNAVAILABLE'));
            }
          }
          return files;
        }),
      };
    } catch (error) {
      // The whole folder is gone, or was never opened here.
      const code = plainError(error)?.code || 'UNAVAILABLE';
      return { root: root || '', files: paths.map((value) => missing(value, code === 'MISSING' ? 'FOLDER_MISSING' : code)) };
    }
  }
  function describe(value, entry, root, preview) {
    const name = path.basename(entry.path);
    const file = entry.type === 'file';
    const type = file ? previewType(name) : null;
    const shown = type && (type.kind !== 'image' || entry.stat.size <= LIMITS.previewImageBytes) ? type : null;
    return {
      path: value,
      relative: entry.relative,
      name,
      exists: true,
      type: entry.type,
      size: file ? entry.stat.size : 0,
      modified: Math.round(entry.stat.mtimeMs),
      runs: file && runsWhenOpened(name, entry.stat, platform),
      ...(preview && shown ? { preview: { kind: shown.kind, mime: shown.mime, url: previewUrl(root, entry.relative, entry.stat) } } : {}),
    };
  }

  // ---- previews: scalemax-media://f-<token>/ --------------------------------------------------
  // A picture, sound or video in the folder, shown in the window. The address is a random token
  // of this run; every request looks the file up again by the folder's rules, so it stops working
  // when the file becomes a link or leaves the folder.
  const tokens = new Map();
  const tokenKeys = new Map();
  function previewUrl(root, relative, stat) {
    const key = `${root}\n${relative}`;
    let token = tokenKeys.get(key);
    if (!token) {
      token = `f-${randomBytes(16).toString('hex')}`;
      tokenKeys.set(key, token);
      tokens.set(token, { root, relative, key });
      if (tokens.size > LIMITS.previews) {
        const [oldest, item] = tokens.entries().next().value;
        tokens.delete(oldest);
        tokenKeys.delete(item.key);
      }
    }
    // The version makes a changed picture a new address.
    return `scalemax-media://${token}/?v=${Math.round(stat.mtimeMs)}-${stat.size}`;
  }

  /** Opens the checked file itself: the one that was looked at, never one put in its place. */
  async function openChecked(entry) {
    const handle = await fsp.open(entry.path, constants.O_RDONLY | noFollow | nonBlock);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.ino !== entry.stat.ino || stat.dev !== entry.stat.dev) refuse('CHANGED', `${path.basename(entry.path)} changed just now. Try again.`);
      return { handle, stat };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /**
   * Opens a file by its exact path in a folder the user opened, by the folder's rules: { handle,
   * stat, path }. For what the window shows in a frame (lib/page-frames.cjs).
   */
  function openInFolder(root, relative) {
    return withFolder(root, async (session) => {
      const entry = await session.inspect(relative);
      if (entry.type !== 'file' || entry.stat.nlink !== 1) refuse('NOT_FILE', 'That is not a file.');
      return { ...(await openChecked(entry)), path: entry.path };
    });
  }

  async function servePreview(item, request) {
    const notFound = () => new Response('Not found', { status: 404 });
    let opened;
    try {
      opened = await withFolder(item.root, async (session) => openChecked(await find(session, item.relative)));
    } catch {
      return notFound();
    }
    const type = previewType(item.relative);
    if (!type) {
      await opened.handle.close().catch(() => {});
      return notFound();
    }
    return streamFile(opened, request, {
      'Content-Type': type.mime,
      // A drawing (SVG) is only ever a picture: nothing in it runs or loads.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    });
  }
  /** The answer to a scalemax-media: request for a preview, or null when it is not one. */
  function serve(request) {
    let token = '';
    try { token = new URL(request.url).hostname; } catch { return null; }
    if (!token.startsWith('f-')) return null;
    const item = tokens.get(token);
    return item ? servePreview(item, request) : new Response('Not found', { status: 404 });
  }

  // ---- saving and downloading ----------------------------------------------------------------
  // Where this run saved things, by id: the toast's Open and Show in folder name the id.
  const saved = new Map();
  function remember(filePath) {
    const id = randomUUID();
    saved.set(id, filePath);
    if (saved.size > LIMITS.saved) saved.delete(saved.keys().next().value);
    return { saved: true, id, name: path.basename(filePath), path: filePath };
  }
  async function savedPath(input) {
    const filePath = isRecord(input) && typeof input.id === 'string' ? saved.get(input.id) : null;
    if (!filePath) refuse('MISSING', 'ScaleMax no longer knows where that file is.');
    try {
      return { filePath, stat: await fsp.stat(filePath) };
    } catch {
      return refuse('MISSING', `${path.basename(filePath)} was moved or deleted.`);
    }
  }
  async function openSaved(input) {
    const { filePath, stat } = await savedPath(input);
    return openAbsolute(filePath, stat);
  }
  async function revealSaved(input) {
    const { filePath } = await savedPath(input);
    shell.showItemInFolder(filePath);
    return { shown: true, name: path.basename(filePath) };
  }

  const numbered = (name, number) => {
    if (number < 2) return name;
    const ext = path.extname(name);
    return `${name.slice(0, name.length - ext.length)} (${number})${ext}`;
  };
  /** A new file called `name` in `folder`, or "name (2)", … : { handle, path }; never an existing one. */
  async function createUnique(folder, name) {
    for (let number = 1; number <= LIMITS.copies; number += 1) {
      const target = path.join(folder, numbered(name, number));
      try {
        return { handle: await fsp.open(target, 'wx', 0o644), path: target };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    return refuse('EXISTS', `There are too many files called ${name} in Downloads.`);
  }
  /** Copies an open file into the handle of a new one; a copy that fails part-way is removed. */
  async function pour(source, target, targetPath) {
    try {
      await pipeline(source.createReadStream({ autoClose: false, start: 0 }), target.createWriteStream());
    } catch (error) {
      await target.close().catch(() => {});
      await fsp.unlink(targetPath).catch(() => {});
      throw error;
    }
  }

  function dialogOptions(name) {
    const ext = extension(name);
    return {
      defaultPath: path.join(downloads(), name),
      ...(ext ? { filters: [{ name: `${ext.toUpperCase()} file`, extensions: [ext] }, { name: 'All files', extensions: ['*'] }] } : {}),
    };
  }
  async function askWhere(name) {
    const { canceled, filePath } = await saveDialog(dialogOptions(name));
    return canceled || !filePath ? null : filePath;
  }

  /**
   * A copy of a file in the task's folder, straight into Downloads (one click, like a browser);
   * with `ask`, or when Downloads cannot be written, where the user says.
   */
  function saveCopy(input) {
    return withEntry(input, async (entry) => {
      if (entry.type !== 'file') refuse('FOLDER', 'That is a folder. Use Show in folder.');
      const { handle: source } = await openChecked(entry);
      try {
        const name = safeName(path.basename(entry.path));
        if (input.ask !== true) {
          let target = null;
          try {
            target = await createUnique(downloads(), name);
          } catch (error) {
            if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EROFS'].includes(error?.code)) throw error;
          }
          if (target) {
            await pour(source, target.handle, target.path);
            return remember(target.path);
          }
        }
        const filePath = await askWhere(name);
        if (!filePath) return { saved: false };
        // The file itself, chosen again: it is already there.
        const same = await fsp.stat(filePath).catch(() => null);
        if (same && same.ino === entry.stat.ino && same.dev === entry.stat.dev) return remember(filePath);
        await pour(source, await fsp.open(filePath, 'w', 0o644), filePath);
        return remember(filePath);
      } catch (error) {
        throw plainError(error, path.basename(entry.path));
      } finally {
        await source.close().catch(() => {});
      }
    });
  }

  /** Saves text or bytes (or what `data()` makes, once there is a place for it) where the user chooses. */
  async function saveData(name, data) {
    const filePath = await askWhere(safeName(name));
    if (!filePath) return { saved: false };
    const content = typeof data === 'function' ? await data() : data;
    try {
      await fsp.writeFile(filePath, content, { mode: 0o644 });
    } catch (error) {
      throw plainError(error, path.basename(filePath));
    }
    return remember(filePath);
  }
  function saveText(input) {
    const text = isRecord(input) ? input.text : undefined;
    if (typeof text !== 'string' || text.length > LIMITS.textChars) refuse('INVALID_CONTENT', 'There is nothing to save, or it is too big.');
    return saveData(safeName(input.name, 'text.txt'), text);
  }
  function saveBytes(input) {
    const data = isRecord(input) ? input.data : undefined;
    if (typeof data !== 'string' || data.length > Math.ceil(LIMITS.bytes / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) refuse('INVALID_CONTENT', 'There is nothing to save, or it is too big.');
    return saveData(safeName(input.name, 'file'), Buffer.from(data, 'base64'));
  }

  /**
   * will-download: something in the window started a download (a link with `download`). What the
   * page made itself goes to Downloads, like a browser, and the page says where it went; a
   * download from anywhere else never starts.
   */
  function download(event, item, contents, ownContents) {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(item.getURL())?.[1]?.toLowerCase();
    if (!ownContents || contents !== ownContents || !['blob', 'data', 'scalemax-media'].includes(scheme)) {
      event.preventDefault();
      return;
    }
    const name = safeName(item.getFilename(), 'download');
    let target = '';
    for (let number = 1; number <= LIMITS.copies && !target; number += 1) {
      const candidate = path.join(downloads(), numbered(name, number));
      if (!io.existsSync(candidate)) target = candidate;
    }
    if (target) item.setSavePath(target);
    item.once('done', (_event, state) => {
      if (state === 'cancelled') return;
      if (state !== 'completed') notify({ saved: false, name });
      else notify(remember(item.getSavePath() || target));
    });
  }

  // ---- what a reply's commands made -----------------------------------------------------------
  /**
   * The files that appeared or changed in the task's folder during each of `windows` ({ since,
   * until } in milliseconds) and that a person would want: { files: [[{ path, size }]], complete }.
   */
  async function made(input) {
    const taskId = taskIdOf(input);
    const given = isRecord(input) && Array.isArray(input.windows) ? input.windows : null;
    if (!given || given.length > LIMITS.windows || given.some((item) => !isRecord(item) || !Number.isFinite(item.since) || !Number.isFinite(item.until) || item.until < item.since)) {
      refuse('INVALID_TIME', 'Those times are not valid.');
    }
    const root = await folderOf(taskId, input);
    // Making a separate copy gives every file of the project a new time: none of them was made by
    // the reply that was asked for with it.
    const copied = madeAt(root) || 0;
    const windows = given.map(({ since, until }) => ({ since: copied ? Math.max(since, copied + 1) : since, until }));
    return withFolder(root, async (session) => {
      const { hits, complete } = await walk(root, windows);
      const files = windows.map(() => []);
      for (const hit of hits) {
        let entry;
        try { entry = await find(session, hit.relative); } catch { continue; }
        if (entry.type !== 'file' || !entry.stat.size) continue;
        windows.forEach((item, index) => {
          if (files[index].length < LIMITS.windowHits && within(entry.stat, item)) files[index].push({ path: entry.relative, size: entry.stat.size });
        });
      }
      return { files, complete };
    });
  }
  const within = (stat, { since, until }) => [stat.mtimeMs, stat.birthtimeMs].some((time) => time >= since && time <= until);

  async function walk(root, windows) {
    const started = Date.now();
    const limits = LIMITS.walk;
    const hits = [];
    const queue = [{ relative: '', build: false }];
    let folders = 0;
    let files = 0;
    let complete = true;
    const full = () => folders >= limits.folders || files >= limits.files || hits.length >= limits.hits || Date.now() - started > limits.ms;
    while (queue.length) {
      if (full()) { complete = false; break; }
      const { relative, build } = queue.shift();
      folders += 1;
      let entries;
      try { entries = await fsp.readdir(path.join(root, ...relative.split('/').filter(Boolean)), { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const name = entry.name;
        if (name.startsWith('.') || name.startsWith('~$')) continue;
        const child = relative ? `${relative}/${name}` : name;
        if (entry.isDirectory()) {
          const lower = name.toLowerCase();
          if (!NEVER_WALK.has(lower) && !isLauncherName(name) && child.split('/').length <= 12) queue.push({ relative: child, build: build || BUILD_FOLDERS.has(lower) });
          continue;
        }
        if (!entry.isFile()) continue;
        files += 1;
        const ext = extension(name);
        if (!STRONG.has(ext) && (build || !WEAK.has(ext))) continue;
        let stat;
        try { stat = await fsp.lstat(path.join(root, ...child.split('/'))); } catch { continue; }
        if (windows.some((item) => within(stat, item))) hits.push({ relative: child });
        if (full()) break;
      }
    }
    return { hits, complete };
  }

  // ---- the side panel's file tree ----------------------------------------------------------
  async function userFolder(where) {
    const session = await workspace(where);
    if (!session?.current()) refuse('NO_WORKSPACE', 'Open a folder first.');
    return session;
  }
  const lastName = (value) => String(value ?? '').split('/').pop();
  function checkName(name) {
    const problem = nameProblem(name);
    if (problem) refuse('INVALID_NAME', problem);
  }
  async function onTree(where, value, run) {
    try {
      return await run(await userFolder(where));
    } catch (error) {
      if (error?.code === 'SENSITIVE_PATH') refuse('PRIVATE', 'ScaleMax keeps that name for private files. Try another one.');
      throw plainError(error, lastName(value) || 'That file');
    }
  }
  const tree = {
    newFile: (input, where) => onTree(where, input?.path, async (session) => {
      checkName(lastName(input?.path));
      const made = await session.create({ path: input.path, content: '' });
      return { path: made.path };
    }),
    newFolder: (input, where) => onTree(where, input?.path, (session) => {
      checkName(lastName(input?.path));
      return session.makeDirectory({ path: input.path });
    }),
    rename: (input, where) => onTree(where, input?.from, (session) => {
      checkName(lastName(input?.to));
      return session.rename({ from: input.from, to: input.to });
    }),
    trash: (input, where) => onTree(where, input?.path, async (session) => {
      const value = pathOf(input);
      try {
        return await session.trash({ path: value }, (absolute) => shell.trashItem(absolute));
      } catch (error) {
        if (typeof error?.code === 'string') throw error;
        return refuse('TRASH_FAILED', `${lastName(value)} could not be moved to the ${platform === 'win32' ? 'Recycle Bin' : 'Trash'}.`);
      }
    }),
    // Files and folders dropped onto the tree. Their paths come from the preload
    // (webUtils.getPathForFile of what the user really dropped), never from the page.
    // { added: [path of each file or folder], skipped: [{ name, reason }], files: how many, left: of folders, how many were left out }
    drop: (input, where) => onTree(where, '', async (session) => {
      const folder = isRecord(input) && typeof input.folder === 'string' ? input.folder : '';
      const sources = isRecord(input) && Array.isArray(input.sources) ? input.sources : [];
      if (!sources.length || sources.length > LIMITS.dropped || sources.some((item) => typeof item !== 'string' || !path.isAbsolute(item))) {
        refuse('INVALID_DROP', `Drop up to ${LIMITS.dropped} files at a time.`);
      }
      const root = session.current().path;
      const added = [];
      const skipped = [];
      let files = 0;
      let left = 0;
      // Another save in the folder is waited for, and nothing goes into a folder opened meanwhile.
      const write = async (run) => {
        for (let tries = 0; ; tries += 1) {
          if (session.current()?.path !== root) refuse('FOLDER_CHANGED', 'Another folder was opened, so copying stopped.');
          try {
            return await run();
          } catch (error) {
            if (error?.code !== 'WRITE_BUSY' || tries > 200) throw error;
            await session.idle();
          }
        }
      };
      // "name", "name (2)"… of what `make` makes: the first one that is free.
      const unique = async (name, make, { directory = false } = {}) => {
        for (let number = 1; number <= LIMITS.copies; number += 1) {
          const free = directory && number > 1 ? `${name} (${number})` : numbered(name, number);
          const relative = folder ? `${folder}/${free}` : free;
          try {
            return await write(() => make(relative));
          } catch (error) {
            if (error?.code !== 'EXISTS') throw error;
          }
        }
        return refuse('EXISTS', `There are too many files called ${name}.`);
      };
      const copyFolder = async (source, name) => {
        if (inside(path.relative(source, await fsp.realpath(root)), path)) refuse('HOLDS_PROJECT', `${name} holds this project.`);
        if (blocked(source)) refuse('PRIVATE', `${name} is private.`);
        const found = await walkFolder(source, { maxFiles: LIMITS.folderFiles, maxDepth: 40, hidden: true, noise: COPY_NOISE, blocked, io: fsp });
        if (found.more || found.bytes > LIMITS.folderBytes) refuse('TOO_BIG', `${name} is too big to copy.`);
        const made = await unique(name, (relative) => session.makeDirectory({ path: relative }), { directory: true });
        added.push(made.path);
        left += found.left;
        for (const item of found.folders) {
          try { await write(() => session.makeDirectory({ path: `${made.path}/${item}` })); } catch (error) { if (error?.code === 'FOLDER_CHANGED') throw error; }
        }
        for (const item of found.files) {
          let handle = null;
          try {
            handle = await fsp.open(item.path, constants.O_RDONLY | nonBlock | noFollow);
            if (!(await handle.stat()).isFile()) throw new Error('not a file');
            await write(() => session.importFile({ path: `${made.path}/${item.name}` }, handle));
            files += 1;
          } catch (error) {
            if (['FOLDER_CHANGED', 'ENOSPC'].includes(error?.code)) throw error;
            left += 1;
          } finally {
            await handle?.close().catch(() => {});
          }
        }
      };
      for (const source of sources) {
        const name = path.basename(source);
        const parent = path.relative(root, source);
        // Dragged from this folder: it is already in it.
        if (inside(parent, path)) { skipped.push({ name, reason: 'inside' }); continue; }
        let handle = null;
        try {
          if ((await fsp.stat(source)).isDirectory()) {
            await copyFolder(await fsp.realpath(source), name);
            continue;
          }
          handle = await fsp.open(source, constants.O_RDONLY | nonBlock);
          if (!(await handle.stat()).isFile()) { skipped.push({ name, reason: 'UNAVAILABLE' }); continue; }
          added.push((await unique(name, (relative) => session.importFile({ path: relative }, handle))).path);
          files += 1;
        } catch (error) {
          skipped.push({ name, reason: plainError(error, name)?.code || 'UNAVAILABLE' });
          if (error?.code === 'FOLDER_CHANGED') break;
        } finally {
          await handle?.close().catch(() => {});
        }
      }
      return { added, skipped, files, left };
    }),
  };

  /** Drags a file out of the window (to the desktop, another app, a mail). */
  async function drag(sender, input) {
    try {
      await withEntry(input, async (entry) => {
        const icon = await fileIcon?.(entry.path);
        if (icon && !sender.isDestroyed()) sender.startDrag({ file: entry.path, icon });
      });
    } catch { /* A file that cannot be dragged simply stays where it is. */ }
  }

  const channels = {
    'files:open': (_event, input) => open(input),
    'files:reveal': (_event, input) => reveal(input),
    'files:info': (_event, input) => info(input),
    'files:made': (_event, input) => made(input),
    'files:save-copy': (_event, input) => saveCopy(input),
    'files:save-text': (_event, input) => saveText(input),
    'files:save-bytes': (_event, input) => saveBytes(input),
    'files:open-saved': (_event, input) => openSaved(input),
    'files:reveal-saved': (_event, input) => revealSaved(input),
    'files:new-file': (_event, input, where) => tree.newFile(input, where),
    'files:new-folder': (_event, input, where) => tree.newFolder(input, where),
    'files:rename': (_event, input, where) => tree.rename(input, where),
    'files:trash': (_event, input, where) => tree.trash(input, where),
    'files:drop': (_event, input, where) => tree.drop(input, where),
    'files:drag': (event, input) => drag(event.sender, input),
  };

  return { channels, serve, withEntry, openInFolder, download, saveData, remember, open, reveal, info, made, saveCopy, saveText, saveBytes, openSaved, revealSaved, tree, drag };
}

module.exports = { createFileActions, streamFile, candidates, safeName, nameProblem, runsWhenOpened, previewType, plainError, LIMITS, FileActionError };
