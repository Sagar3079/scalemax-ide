'use strict';

// Plugins: a folder that bundles commands, skills, hooks and MCP servers under one name.
//   <plugin>/.scalemax-plugin/plugin.json   { name, version, description } (.claude-plugin/ is read too)
//   <plugin>/commands/*.md                  slash commands, named /<plugin>:<command>
//   <plugin>/skills/<skill>/SKILL.md        skills, named <plugin>:<skill> (lib/skills.cjs)
//   <plugin>/hooks/hooks.json               hooks, in the format of .scalemax/settings.json
//   <plugin>/.mcp.json                      MCP servers: { "mcpServers": { "<name>": { command, args, env } | { url } } }
// ${SCALEMAX_PLUGIN_ROOT} (or ${CLAUDE_PLUGIN_ROOT}) in a hook command or an MCP server's command,
// arguments or environment is the plugin's folder.
//
// A plugin is installed from a local folder or an https Git address (git clone --depth 1, with
// an argument array and no shell, Git hooks off, links checked out as plain files), or picked from
// a marketplace: a marketplace.json the user added by its address or by a Git repository. Its
// files are copied into <userData>/plugins/<name>/ (links and .git left out), so nothing outside
// that folder is ever read for it.
//
// What a plugin may do on its own is small. Its commands and skills are text, like a project's.
// Its hooks run only once the user approved exactly that set (by their hash, as for a project's
// hooks), and its MCP servers are added to ScaleMax's servers only when the user confirmed their
// commands; an update that changes either asks again (the old approval no longer matches).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { parseHooks, hooksHash, hookId } = require('./hooks.cjs');
const { commandFromFile } = require('./slash-commands.cjs');
const { realFolder, readInside, listInside, within } = require('./skills.cjs');

const MANIFEST_DIRS = Object.freeze(['.scalemax-plugin', '.claude-plugin']);
const MARKETPLACE_FILES = Object.freeze(['.scalemax-plugin/marketplace.json', '.claude-plugin/marketplace.json', 'marketplace.json']);
const HOOKS_FILE = 'hooks/hooks.json';
const MCP_FILE = '.mcp.json';
const STAGING = '.staging';
const MARKETS = '.marketplaces';
const ROOT_VARIABLE = /\$\{(?:SCALEMAX_PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT)\}/g;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const LIMITS = {
  plugins: 100,
  marketplaces: 20,
  manifestBytes: 64 * 1024,
  marketplaceBytes: 1024 * 1024,
  marketplaceEntries: 500,
  // A plugin's files as they are copied in.
  files: 5000,
  fileBytes: 20 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  depth: 12,
  commands: 200,
  mcpServers: 20,
  descriptionChars: 300,
  versionChars: 40,
  urlChars: 2048,
  gitTimeoutMs: 120_000,
  // What a clone may put on disk before git is stopped (checked while it runs).
  cloneBytes: 200 * 1024 * 1024,
  cloneWatchMs: 1000,
  fetchTimeoutMs: 20_000,
};
const COPY_SKIPPED = new Set(['.git']);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneLine(text, chars) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > chars ? `${value.slice(0, chars - 1)}…` : value;
}

function sha256(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** True for a plugin or marketplace name: letters, digits, ".", "_" and "-", not starting with a dot. */
function validName(name) {
  return typeof name === 'string' && NAME.test(name);
}

/**
 * An https address the user gave for a Git repository or a marketplace.json: https only, no user
 * name or password in it, no fragment, printable. Throws INVALID_URL otherwise.
 */
function httpsUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const invalid = () => fail('INVALID_URL', 'Use an https:// address without a user name, password or "#".');
  if (!raw || raw.length > LIMITS.urlChars || /[^\x21-\x7e]/.test(raw) || raw.includes('#')) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw invalid();
  return url.href;
}

// ---- Reading a plugin ----------------------------------------------------------------------

/** The plugin.json of a plugin folder (canonical), checked: { name, version, description, file }. */
async function readManifest(dir) {
  for (const folder of MANIFEST_DIRS) {
    let file;
    try {
      file = await readInside(dir, `${folder}/plugin.json`, LIMITS.manifestBytes);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw fail('INVALID_PLUGIN', `${folder}/plugin.json could not be read: ${error.message}`);
    }
    let data;
    try { data = JSON.parse(file.content); } catch { throw fail('INVALID_PLUGIN', `${folder}/plugin.json is not valid JSON.`); }
    if (!isRecord(data)) throw fail('INVALID_PLUGIN', `${folder}/plugin.json must hold a JSON object.`);
    if (!validName(data.name)) throw fail('INVALID_PLUGIN', 'The plugin needs a "name" of letters, digits, ".", "_" and "-" (at most 64).');
    const version = typeof data.version === 'string' && !/[\x00-\x1f\x7f]/.test(data.version) ? oneLine(data.version, LIMITS.versionChars) : '';
    const description = typeof data.description === 'string' ? oneLine(data.description, LIMITS.descriptionChars) : '';
    return { name: data.name, version, description, file: `${folder}/plugin.json` };
  }
  throw fail('NOT_A_PLUGIN', 'This folder has no .scalemax-plugin/plugin.json (or .claude-plugin/plugin.json).');
}

/** The hooks of a plugin (hooks/hooks.json), as lib/hooks.cjs parses them, with their hash. */
async function readPluginHooks(dir) {
  let file;
  try {
    file = await readInside(dir, HOOKS_FILE, LIMITS.manifestBytes);
  } catch (error) {
    if (error?.code === 'ENOENT') return { hooks: [], hash: hooksHash([]), errors: [] };
    return { hooks: [], hash: hooksHash([]), errors: [`${HOOKS_FILE}: ${error.message}`] };
  }
  const parsed = parseHooks(file.content);
  return { hooks: parsed.hooks, hash: hooksHash(parsed.hooks), errors: parsed.errors.map((error) => `${HOOKS_FILE}: ${error}`) };
}

function stringList(value, max, chars) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.length <= chars && !item.includes('\0')).slice(0, max) : [];
}

/** The MCP servers of a plugin (.mcp.json), as written (before the plugin folder is filled in), with their hash. */
async function readPluginMcp(dir) {
  let file;
  try {
    file = await readInside(dir, MCP_FILE, LIMITS.manifestBytes);
  } catch (error) {
    if (error?.code === 'ENOENT') return { servers: [], hash: sha256([]), errors: [] };
    return { servers: [], hash: sha256([]), errors: [`${MCP_FILE}: ${error.message}`] };
  }
  let data;
  try { data = JSON.parse(file.content); } catch { return { servers: [], hash: sha256([]), errors: [`${MCP_FILE} is not valid JSON.`] }; }
  const map = isRecord(data?.mcpServers) ? data.mcpServers : isRecord(data) && !('mcpServers' in data) ? data : {};
  const servers = [];
  const errors = [];
  for (const [name, entry] of Object.entries(map)) {
    if (servers.length >= LIMITS.mcpServers) {
      errors.push(`Only the first ${LIMITS.mcpServers} MCP servers are used.`);
      break;
    }
    if (!validName(name) || !isRecord(entry)) {
      errors.push(`${MCP_FILE}: the server "${oneLine(name, 40)}" is not valid.`);
      continue;
    }
    if (typeof entry.url === 'string' && entry.url) {
      try {
        servers.push({ name, transport: 'http', url: httpsUrl(entry.url) });
      } catch {
        errors.push(`${MCP_FILE}: the server "${name}" needs an https:// address.`);
      }
      continue;
    }
    if (typeof entry.command !== 'string' || !entry.command.trim() || entry.command.length > 1024 || /[\0\r\n]/.test(entry.command)) {
      errors.push(`${MCP_FILE}: the server "${name}" needs a "command" or a "url".`);
      continue;
    }
    const env = {};
    if (isRecord(entry.env)) {
      for (const [key, value] of Object.entries(entry.env).slice(0, 50)) {
        if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && typeof value === 'string' && value.length <= 8192) env[key] = value;
      }
    }
    servers.push({ name, transport: 'stdio', command: entry.command.trim(), args: stringList(entry.args, 64, 4096), env });
  }
  return { servers, hash: sha256(servers), errors };
}

/** The command files of a plugin (commands/, subfolders as namespaces), as slash commands named "<plugin>:…". */
async function readPluginCommands(dir, pluginName) {
  const base = await realFolder(path.join(dir, 'commands'));
  if (!base || !within(dir, base)) return { commands: [], errors: [] };
  const listing = await listInside(base, { max: LIMITS.commands, depth: 2 });
  const commands = [];
  const errors = [];
  for (const file of listing.files) {
    if (!/\.md$/i.test(file)) continue;
    const parts = file.slice(0, -3).split('/');
    if (!parts.every((part) => NAME.test(part))) continue;
    try {
      const read = await readInside(base, file, 256 * 1024);
      commands.push({ ...commandFromFile([pluginName, ...parts].join(':'), `commands/${file}`, read.content), source: 'plugin', origin: pluginName });
    } catch (error) {
      errors.push(`commands/${file}: ${error.message}`);
    }
  }
  return { commands, errors };
}

/** The skill folders of a plugin (names only; lib/skills.cjs reads them). */
async function readPluginSkillNames(dir) {
  const base = await realFolder(path.join(dir, 'skills'));
  if (!base || !within(dir, base)) return [];
  let entries;
  try { entries = await fsp.readdir(base, { withFileTypes: true }); } catch { return []; }
  const names = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !NAME.test(entry.name)) continue;
    try {
      await readInside(path.join(base, entry.name), 'SKILL.md', 256 * 1024);
      names.push(entry.name);
    } catch { /* not a skill */ }
  }
  return names.sort().slice(0, 100);
}

/** Everything a plugin folder holds, for the window and for main. */
async function inspectPlugin(dir) {
  const real = await realFolder(dir);
  if (!real) throw fail('NOT_A_PLUGIN', 'The plugin folder is missing.');
  const manifest = await readManifest(real);
  const [commands, skills, hooks, mcp] = await Promise.all([
    readPluginCommands(real, manifest.name), readPluginSkillNames(real), readPluginHooks(real), readPluginMcp(real),
  ]);
  return { dir: real, manifest, commands: commands.commands, skills, hooks, mcp, errors: [...commands.errors, ...hooks.errors, ...mcp.errors].slice(0, 30) };
}

/** `text` with ${SCALEMAX_PLUGIN_ROOT} / ${CLAUDE_PLUGIN_ROOT} replaced by the plugin's folder. */
function withRoot(text, dir) {
  return String(text).replace(ROOT_VARIABLE, () => dir);
}

/** A shell word for a folder in a hook command (POSIX quotes, or cmd.exe double quotes). */
function shellQuote(value, platform = process.platform) {
  if (platform === 'win32') return `"${String(value).replace(/"/g, '""')}"`;
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// ---- Copying files in ----------------------------------------------------------------------

/**
 * Copies a plugin's files from `source` to `dest` (which must not exist): regular files and
 * folders only (links and .git left out), within LIMITS.
 */
async function copyTree(source, dest) {
  const totals = { files: 0, bytes: 0 };
  async function copy(from, to, depth) {
    if (depth > LIMITS.depth) throw fail('PLUGIN_TOO_DEEP', 'The plugin has folders nested too deeply.');
    await fsp.mkdir(to, { recursive: depth === 0 });
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || COPY_SKIPPED.has(entry.name)) continue;
      const fromPath = path.join(from, entry.name);
      const toPath = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await copy(fromPath, toPath, depth + 1);
      } else if (entry.isFile()) {
        const stat = await fsp.lstat(fromPath);
        if (!stat.isFile()) continue;
        totals.files += 1;
        totals.bytes += stat.size;
        if (totals.files > LIMITS.files) throw fail('PLUGIN_TOO_LARGE', `A plugin may have at most ${LIMITS.files} files.`);
        if (stat.size > LIMITS.fileBytes || totals.bytes > LIMITS.totalBytes) throw fail('PLUGIN_TOO_LARGE', 'The plugin is too large (at most 20 MB per file, 100 MB in all).');
        await fsp.copyFile(fromPath, toPath, fs.constants.COPYFILE_EXCL);
        // The installed copy is read-only; treeHash notices any change anyway.
        await fsp.chmod(toPath, stat.mode & 0o7555).catch(() => {});
      }
    }
  }
  await copy(source, dest, 0);
  return totals;
}

// ---- The installed copy, hashed -------------------------------------------------------------

// The last tree hash per folder, with the signature it was made for (paths, modes, sizes, times,
// inodes): an unchanged signature means unchanged files, so only a change is read again. ctime
// is in it, and no program can set that back, so a file changed and restored is noticed.
const treeCache = new Map();

/**
 * The hash of a whole folder: every path, its kind and mode, and every file's contents (a link,
 * which the copy never makes, counts with its target). Approvals are made against it, so any
 * change to any file of a plugin (a script a hook runs, a server's code) asks again.
 */
async function treeHash(root) {
  const entries = [];
  async function walk(dir, prefix, depth) {
    const list = await fsp.readdir(dir, { withFileTypes: true });
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of list) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const stat = await fsp.lstat(full);
      const meta = [rel, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join('|');
      const mode = stat.mode & 0o7777;
      if (stat.isSymbolicLink()) entries.push({ rel, kind: 'link', meta, extra: await fsp.readlink(full) });
      else if (stat.isDirectory()) {
        entries.push({ rel, kind: 'dir', meta, extra: String(mode) });
        if (depth < LIMITS.depth + 4) await walk(full, rel, depth + 1);
        else entries.push({ rel, kind: 'deep', meta: 'deep', extra: '' });
      } else if (stat.isFile()) entries.push({ rel, kind: 'file', meta, extra: String(mode), full });
      else entries.push({ rel, kind: 'other', meta, extra: String(mode) });
    }
  }
  await walk(root, '', 0);
  const signature = sha256(entries.map((entry) => entry.meta));
  const cached = treeCache.get(root);
  if (cached?.signature === signature) return cached.hash;
  const hash = crypto.createHash('sha256');
  for (const entry of entries) {
    hash.update(`${entry.kind}\0${entry.rel}\0${entry.extra}\0`);
    if (entry.full) hash.update(crypto.createHash('sha256').update(await fsp.readFile(entry.full)).digest('hex'));
    hash.update('\n');
  }
  const value = hash.digest('hex');
  treeCache.set(root, { signature, hash: value });
  if (treeCache.size > 200) treeCache.delete(treeCache.keys().next().value);
  return value;
}

/** The bytes under a folder (links counted as themselves), stopping early once over `cap`. */
async function folderBytes(root, cap = Infinity) {
  let total = 0;
  const queue = [root];
  while (queue.length) {
    const dir = queue.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        queue.push(full);
        continue;
      }
      try { total += (await fsp.lstat(full)).size; } catch { /* gone meanwhile */ }
      if (total > cap) return total;
    }
  }
  return total;
}

// ---- Git -----------------------------------------------------------------------------------

/** The environment git gets: enough to run, no prompts (a missing password fails instead). */
function gitEnvironment(env = process.env) {
  const result = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'GIT_SSL_CAINFO']) {
    if (typeof env[key] === 'string') result[key] = env[key];
  }
  // (Its words in English: gitProblem reads them.)
  result.LC_ALL = 'C';
  result.GIT_TERMINAL_PROMPT = '0';
  result.GCM_INTERACTIVE = 'never';
  return result;
}

/**
 * The arguments of the clone: one commit, https only (no other protocol even through a redirect
 * or a submodule), no Git hooks, links as plain files, no templates.
 */
function cloneArgs(url, dest) {
  return [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.symlinks=false', '-c', 'core.fsmonitor=false',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    'clone', '--depth', '1', '--no-tags', '--single-branch', '--template=', '--', url, dest,
  ];
}

/** Runs git with an argument array (no shell), bounded in time and output. */
function runGit(args, {
  spawnImpl = childProcess.spawn, git = 'git', cwd = os.tmpdir(), timeoutMs = LIMITS.gitTimeoutMs, env = gitEnvironment(),
  watch = null, maxBytes = LIMITS.cloneBytes, watchMs = LIMITS.cloneWatchMs,
} = {}) {
  return new Promise((resolveRun, rejectRun) => {
    let child;
    let settled = false;
    let watcher = null;
    const done = () => {
      settled = true;
      clearInterval(watcher);
    };
    const resolve = () => { if (!settled) { done(); resolveRun(); } };
    const reject = (error) => { if (!settled) { done(); rejectRun(error); } };
    try {
      child = spawnImpl(git, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      reject(fail('GIT_FAILED', `Git could not be started: ${oneLine(error?.message, 160)}`));
      return;
    }
    let stderr = '';
    child.stderr?.on('data', (chunk) => { if (stderr.length < 8192) stderr += String(chunk); });
    child.stdout?.on('data', () => {});
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      reject(fail('GIT_TIMEOUT', 'Git took too long to fetch the plugin.'));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(fail('GIT_FAILED', error?.code === 'ENOENT' ? 'Git is not installed, so a plugin cannot be fetched from a Git address.' : `Git failed: ${oneLine(error?.message, 160)}`));
    });
    // What the clone writes is watched: past `maxBytes` git is stopped (a repository could
    // otherwise fill the disk within the time limit).
    if (watch) {
      let checking = false;
      watcher = setInterval(async () => {
        if (checking || settled) return;
        checking = true;
        try {
          if (await folderBytes(watch, maxBytes) > maxBytes) {
            clearTimeout(timer);
            try { child.kill('SIGKILL'); } catch { /* gone */ }
            reject(fail('GIT_TOO_LARGE', `The repository is larger than ${Math.round(maxBytes / (1024 * 1024))} MB, so it was not fetched.`));
          }
        } finally {
          checking = false;
        }
      }, watchMs);
    }
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(fail('GIT_FAILED', gitProblem(stderr, code)));
    });
  });
}

/** Why Git could not fetch a repository, in words for a person; Git's own only where these do not fit. */
function gitProblem(stderr, code = 1) {
  const said = String(stderr || '');
  if (/could not read Username|Authentication failed|Repository not found|repository .* (?:not found|does not exist)|not appear to be a git repository|returned error: 40[134]/i.test(said)) {
    return 'No repository was found at this address, or it is private. Check the address.';
  }
  if (/Could not resolve host|Failed to connect|Connection (?:timed out|refused|reset)|Network is unreachable|unable to access/i.test(said)) {
    return 'The address could not be reached. Check your connection and try again.';
  }
  // Without the lines about its progress (they name the app's own folders), and without anything that
  // looks like a credential in an address.
  const words = said.split(/\r?\n/).filter((line) => line.trim() && !/^(?:Cloning into|remote: )/.test(line.trim())).join(' ');
  return `Git could not fetch it: ${oneLine(words.replace(/https:\/\/[^@\s/]+@/g, 'https://'), 300) || `exit code ${code}`}`;
}

// ---- A bounded download ----------------------------------------------------------------------

/**
 * A response's body as text, refused past `maxBytes`: a Content-Length over it is refused before
 * anything is read, and the body is read as a stream and dropped as soon as it grows past it.
 */
async function boundedText(response, maxBytes) {
  const tooLarge = () => fail('MARKETPLACE_TOO_LARGE', `The marketplace file is larger than ${Math.round(maxBytes / 1024)} KiB.`);
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* nothing to cancel */ }
    throw tooLarge();
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    // A response without a stream (a stand-in): still bounded.
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw tooLarge();
    return text;
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      try { await reader.cancel(); } catch { /* gone */ }
      throw tooLarge();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---- The plugin manager --------------------------------------------------------------------

/**
 * Installed plugins and marketplaces, kept in `<dir>` (the files) and in main's own state
 * (`read` / `write`: { plugins: { [name]: record }, marketplaces: [...] }).
 * @param {object} options
 * @param {string} options.dir <userData>/plugins
 * @param {() => object} options.read
 * @param {(value: object) => void} options.write
 * @param {Function} [options.spawnImpl] for git
 * @param {Function} [options.fetchImpl] for a marketplace.json address
 */
function createPlugins({
  dir, read, write, spawnImpl = childProcess.spawn, fetchImpl = globalThis.fetch, git = 'git', now = () => new Date().toISOString(), platform = process.platform,
  cloneBytes = LIMITS.cloneBytes, cloneWatchMs = LIMITS.cloneWatchMs,
} = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new TypeError('Plugins need an absolute folder.');
  if (typeof read !== 'function' || typeof write !== 'function') throw new TypeError('Plugins need read and write.');

  function state() {
    let value;
    try { value = read(); } catch { value = null; }
    const plugins = {};
    if (isRecord(value?.plugins)) {
      for (const [name, record] of Object.entries(value.plugins)) {
        if (!validName(name) || !isRecord(record) || !isRecord(record.source)) continue;
        plugins[name] = {
          enabled: record.enabled !== false,
          source: record.source,
          hooksHash: typeof record.hooksHash === 'string' && /^[a-f0-9]{64}$/.test(record.hooksHash) ? record.hooksHash : '',
          mcpHash: typeof record.mcpHash === 'string' && /^[a-f0-9]{64}$/.test(record.mcpHash) ? record.mcpHash : '',
          mcpIds: stringList(record.mcpIds, LIMITS.mcpServers, 200),
          installedAt: typeof record.installedAt === 'string' ? record.installedAt : '',
          updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
        };
      }
    }
    const marketplaces = Array.isArray(value?.marketplaces)
      ? value.marketplaces.filter((item) => isRecord(item) && /^[a-f0-9]{12}$/.test(item.id || '') && typeof item.url === 'string' && ['json', 'git'].includes(item.kind)).slice(0, LIMITS.marketplaces)
      : [];
    return { plugins, marketplaces };
  }
  function save(next) {
    write({ plugins: next.plugins, marketplaces: next.marketplaces });
  }
  function recordOf(name) {
    const record = validName(name) ? state().plugins[name] : undefined;
    if (!record) throw fail('NO_PLUGIN', 'That plugin is not installed.');
    return record;
  }
  const folderOf = (name) => path.join(dir, name);

  async function staging() {
    const folder = path.join(dir, STAGING, crypto.randomUUID());
    await fsp.mkdir(path.dirname(folder), { recursive: true });
    return folder;
  }
  async function removeFolder(folder) {
    // Only ever inside the plugins folder.
    if (!folder.startsWith(dir + path.sep)) return;
    await fsp.rm(folder, { recursive: true, force: true });
  }

  /** The plugin's files from its source into a staging folder (removed by the caller; on a failure, here). */
  async function fetchSource(source) {
    const into = await staging();
    try {
      return await fetchInto(source, into);
    } catch (error) {
      await removeFolder(into);
      throw error;
    }
  }
  async function fetchInto(source, into) {
    if (source.type === 'folder') {
      const from = await realFolder(source.path);
      if (!from) throw fail('NOT_A_PLUGIN', 'That folder is not there any more.');
      if (within(dir, from) || within(from, dir)) throw fail('NOT_A_PLUGIN', 'Choose a plugin folder outside ScaleMax\'s own plugins folder.');
      // Checked before anything is copied: a folder that is no plugin is never copied in.
      await readManifest(from);
      await copyTree(from, into);
      return into;
    }
    if (source.type === 'git') {
      const cloned = await staging();
      try {
        await runGit(cloneArgs(httpsUrl(source.url), cloned), { spawnImpl, git, watch: cloned, maxBytes: cloneBytes, watchMs: cloneWatchMs });
        const from = await realFolder(cloned);
        if (!from) throw fail('GIT_FAILED', 'Git did not fetch anything.');
        await readManifest(from);
        await copyTree(from, into);
      } finally {
        await removeFolder(cloned);
      }
      return into;
    }
    if (source.type === 'marketplace') {
      const entry = await marketplaceEntry(source.marketplace, source.plugin);
      if (entry.source.type === 'git') return fetchSource(entry.source);
      // A folder inside a Git marketplace's own copy.
      const market = await marketplaceFolder(source.marketplace);
      const from = await realFolder(path.join(market, ...entry.source.path.split('/')));
      if (!from || !within(market, from)) throw fail('NOT_A_PLUGIN', 'That plugin\'s folder is not in its marketplace.');
      await readManifest(from);
      await copyTree(from, into);
      return into;
    }
    throw fail('INVALID_SOURCE', 'Install a plugin from a folder, a Git address or a marketplace.');
  }

  /**
   * What an approval is made against, read now: the hooks (or servers) as written, the whole
   * installed tree and its folder. A change to any file of the plugin changes both.
   */
  async function currentHashes(name) {
    const real = await realFolder(folderOf(name));
    if (!real) return null;
    const [hooks, mcp, tree] = await Promise.all([readPluginHooks(real), readPluginMcp(real), treeHash(real)]);
    return { real, hooks, mcp, tree, hooksHash: sha256(['hooks', hooks.hash, tree, real]), mcpHash: sha256(['mcp', mcp.hash, tree, real]) };
  }

  /** The window's view of one plugin. */
  async function describe(name, record) {
    const base = { name, enabled: record.enabled, source: publicSource(record.source), installedAt: record.installedAt, updatedAt: record.updatedAt };
    let info;
    try {
      info = await inspectPlugin(folderOf(name));
    } catch (error) {
      return { ...base, version: '', description: '', broken: error.message, commands: [], skills: [], hooks: { list: [], hash: '', approved: false, pending: false }, mcp: { servers: [], hash: '', approved: false, pending: false }, errors: [] };
    }
    const current = await currentHashes(name).catch(() => null);
    const hooksApproved = info.hooks.hooks.length > 0 && Boolean(record.hooksHash) && record.hooksHash === current?.hooksHash;
    const mcpApproved = info.mcp.servers.length > 0 && Boolean(record.mcpHash) && record.mcpHash === current?.mcpHash && record.mcpIds.length > 0;
    return {
      ...base,
      version: info.manifest.version,
      description: info.manifest.description,
      commands: info.commands.map((command) => ({ name: command.name, description: command.description })),
      skills: info.skills.map((skill) => `${name}:${skill}`),
      hooks: {
        list: info.hooks.hooks.map((hook) => ({ event: hook.event, matcher: hook.matcher, command: hook.command, timeout: hook.timeout })),
        hash: current?.hooksHash || '', approved: hooksApproved, pending: info.hooks.hooks.length > 0 && !hooksApproved,
      },
      mcp: {
        servers: info.mcp.servers.map((server) => (server.transport === 'http'
          ? { name: server.name, transport: 'http', url: server.url }
          : {
            name: server.name, transport: 'stdio', command: withRoot(server.command, info.dir), args: server.args.map((arg) => withRoot(arg, info.dir)),
            cwd: info.dir, env: Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, withRoot(value, info.dir)])),
          })),
        hash: current?.mcpHash || '', approved: mcpApproved, pending: info.mcp.servers.length > 0 && !mcpApproved,
      },
      errors: info.errors,
    };
  }

  async function list() {
    const { plugins, marketplaces } = state();
    const views = [];
    for (const name of Object.keys(plugins).sort()) views.push(await describe(name, plugins[name]));
    return { plugins: views, marketplaces: marketplaces.map((item) => ({ id: item.id, url: item.url, kind: item.kind, name: item.name || '' })) };
  }

  /** Installs from { type: 'folder', path } | { type: 'git', url } | { type: 'marketplace', marketplace, plugin }. */
  async function install(source) {
    const clean = normalizeSource(source);
    if (Object.keys(state().plugins).length >= LIMITS.plugins) throw fail('TOO_MANY_PLUGINS', `At most ${LIMITS.plugins} plugins can be installed.`);
    const staged = await fetchSource(clean);
    try {
      const manifest = await readManifest(await realFolder(staged));
      if (state().plugins[manifest.name]) throw fail('PLUGIN_EXISTS', `A plugin called "${manifest.name}" is installed already. Update or remove it first.`);
      const target = folderOf(manifest.name);
      await removeFolder(target);
      await fsp.rename(staged, target);
      const next = state();
      const at = now();
      next.plugins[manifest.name] = { enabled: true, source: clean, hooksHash: '', mcpHash: '', mcpIds: [], installedAt: at, updatedAt: at };
      save(next);
      return describe(manifest.name, next.plugins[manifest.name]);
    } finally {
      await removeFolder(staged);
    }
  }

  /**
   * Fetches a plugin again from where it came from. Approvals stay keyed by hash, so changed hooks
   * wait for the user again; MCP servers that changed are handed back (`removedMcpIds`) for main
   * to remove, and wait for the user's confirmation again.
   */
  async function update(name) {
    const record = recordOf(name);
    const staged = await fetchSource(record.source);
    try {
      const manifest = await readManifest(await realFolder(staged));
      if (manifest.name !== name) throw fail('PLUGIN_RENAMED', `The update is a plugin called "${manifest.name}", not "${name}". Remove this one and install that one.`);
      const before = await currentHashes(name).catch(() => null);
      const target = folderOf(name);
      const old = `${await staging()}-old`;
      await fsp.rename(target, old).catch(() => {});
      try {
        await fsp.rename(staged, target);
      } catch (error) {
        await fsp.rename(old, target).catch(() => {});
        throw error;
      }
      await removeFolder(old);
      const after = await currentHashes(name);
      const next = state();
      const current = next.plugins[name];
      let removedMcpIds = [];
      // Any change to the plugin's files: both approvals go, and so do its servers.
      if (!before || !after || before.tree !== after.tree) {
        removedMcpIds = current.mcpIds;
        current.hooksHash = '';
        current.mcpHash = '';
        current.mcpIds = [];
      }
      current.updatedAt = now();
      save(next);
      return { plugin: await describe(name, current), removedMcpIds };
    } finally {
      await removeFolder(staged);
    }
  }

  /** Removes a plugin and its files; hands back the MCP servers it added, for main to remove. */
  async function remove(name) {
    const record = recordOf(name);
    const next = state();
    delete next.plugins[name];
    save(next);
    await removeFolder(folderOf(name));
    return { removed: true, removedMcpIds: record.mcpIds };
  }

  /**
   * Switches a plugin on or off. Off: its servers are handed back for main to remove (the
   * approval is kept). On: `restoreMcpHash` names the approval to add them again with, when it
   * still holds for the files as they are now; otherwise the approval goes.
   */
  async function setEnabled(name, enabled) {
    recordOf(name);
    const next = state();
    const record = next.plugins[name];
    record.enabled = Boolean(enabled);
    let removedMcpIds = [];
    let restoreMcpHash = '';
    if (!enabled) {
      removedMcpIds = record.mcpIds;
      record.mcpIds = [];
    } else if (record.mcpHash) {
      const current = await currentHashes(name).catch(() => null);
      if (current && current.mcpHash === record.mcpHash && !record.mcpIds.length) restoreMcpHash = record.mcpHash;
      else if (!current || current.mcpHash !== record.mcpHash) {
        removedMcpIds = record.mcpIds;
        record.mcpHash = '';
        record.mcpIds = [];
      }
    }
    save(next);
    return { name, enabled: Boolean(enabled), removedMcpIds, restoreMcpHash };
  }

  /**
   * Checks every plugin's approvals against its files as they are now: an approval that no longer
   * holds goes, and the servers it covered are handed back for main to remove.
   */
  async function verify() {
    const next = state();
    const removedMcpIds = [];
    let changed = false;
    for (const [name, record] of Object.entries(next.plugins)) {
      if (!record.hooksHash && !record.mcpHash && !record.mcpIds.length) continue;
      const current = await currentHashes(name).catch(() => null);
      if (record.hooksHash && record.hooksHash !== current?.hooksHash) {
        record.hooksHash = '';
        changed = true;
      }
      if ((record.mcpHash || record.mcpIds.length) && record.mcpHash !== current?.mcpHash) {
        removedMcpIds.push(...record.mcpIds);
        record.mcpHash = '';
        record.mcpIds = [];
        changed = true;
      }
    }
    if (changed) save(next);
    return { removedMcpIds };
  }

  /** Allows the plugin's hooks exactly as shown (`hash`), or takes that back (`hash` null). */
  async function approveHooks(name, hash) {
    recordOf(name);
    const next = state();
    if (hash === null) {
      next.plugins[name].hooksHash = '';
    } else {
      const current = await currentHashes(name);
      if (!current?.hooks.hooks.length) throw fail('NO_HOOKS', 'This plugin has no hooks.');
      if (hash !== current.hooksHash) throw fail('HOOKS_CHANGED', 'This plugin changed since its hooks were shown. Look at them again before allowing them.');
      next.plugins[name].hooksHash = hash;
    }
    save(next);
    return describe(name, next.plugins[name]);
  }

  /**
   * The plugin's MCP servers as main adds them (mcp.save input), when `hash` is still what the
   * window showed: the plugin folder filled in for ${SCALEMAX_PLUGIN_ROOT}, run in that folder.
   */
  async function mcpServersFor(name, hash) {
    const record = recordOf(name);
    if (!record.enabled) throw fail('PLUGIN_OFF', 'Switch the plugin on first.');
    const current = await currentHashes(name);
    if (!current?.mcp.servers.length) throw fail('NO_MCP', 'This plugin has no MCP servers.');
    if (hash !== current.mcpHash) throw fail('MCP_CHANGED', 'This plugin changed since its servers were shown. Look at them again before adding them.');
    const { real, mcp } = current;
    return mcp.servers.map((server) => (server.transport === 'http'
      ? { name: `${name} ${server.name}`.slice(0, 64), transport: 'http', url: server.url }
      : {
        name: `${name} ${server.name}`.slice(0, 64), transport: 'stdio', command: withRoot(server.command, real),
        args: server.args.map((arg) => withRoot(arg, real)), cwd: real,
        env: Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, withRoot(value, real)])),
      }));
  }

  /** The MCP servers main added for a plugin (their ids). */
  function mcpIds(name) {
    return recordOf(name).mcpIds.slice();
  }

  /** Records that the user confirmed the servers with `hash` and main added them as `ids`. */
  function recordMcp(name, hash, ids) {
    recordOf(name);
    const next = state();
    next.plugins[name].mcpHash = hash;
    next.plugins[name].mcpIds = stringList(ids, LIMITS.mcpServers, 200);
    save(next);
  }

  /** The enabled plugins' folders: { name, dir } (for skills and commands). */
  function enabled() {
    const { plugins } = state();
    return Object.keys(plugins).sort().filter((name) => plugins[name].enabled).map((name) => ({ name, dir: folderOf(name) }));
  }

  /** The slash commands of the enabled plugins ("<plugin>:<command>"). */
  async function commands() {
    const all = [];
    for (const plugin of enabled()) {
      const real = await realFolder(plugin.dir);
      if (!real) continue;
      all.push(...(await readPluginCommands(real, plugin.name)).commands);
    }
    return all;
  }

  /**
   * The hooks that may run: those of enabled plugins whose hooks the user approved in exactly
   * this form, with the plugin folder filled in (quoted) for ${SCALEMAX_PLUGIN_ROOT}.
   */
  async function activeHooks() {
    const { plugins } = state();
    const hooks = [];
    for (const { name, dir: folder } of enabled()) {
      const approved = plugins[name].hooksHash;
      if (!approved || !(await realFolder(folder))) continue;
      const current = await currentHashes(name).catch(() => null);
      if (!current || current.hooksHash !== approved) continue;
      const { real } = current;
      for (const hook of current.hooks.hooks) {
        hooks.push({
          ...hook,
          command: hook.command.replace(ROOT_VARIABLE, () => shellQuote(real, platform)),
          scope: 'plugin',
          plugin: name,
          pluginRoot: real,
          id: hookId(`plugin:${name}`, '', hook),
          // Checked again right before the hook starts (lib/hooks.cjs createHookSet): a file of
          // the plugin changed since this reply began means it does not run.
          check: async () => (await currentHashes(name).catch(() => null))?.hooksHash === approved && state().plugins[name]?.hooksHash === approved,
        });
      }
    }
    return hooks;
  }

  // ---- Marketplaces ----

  async function fetchJson(url) {
    if (typeof fetchImpl !== 'function') throw fail('FETCH_FAILED', 'This marketplace cannot be fetched here.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LIMITS.fetchTimeoutMs);
    try {
      const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow', headers: { accept: 'application/json' } });
      if (response.url && !String(response.url).startsWith('https://')) throw fail('FETCH_FAILED', 'The marketplace moved to an address that is not https.');
      if (!response.ok) throw fail('FETCH_FAILED', `The marketplace answered ${response.status}.`);
      return JSON.parse(await boundedText(response, LIMITS.marketplaceBytes));
    } catch (error) {
      if (error?.code) throw error;
      throw fail('FETCH_FAILED', error?.name === 'AbortError' ? 'The marketplace took too long to answer.' : 'The marketplace could not be read.');
    } finally {
      clearTimeout(timer);
    }
  }

  // A Git marketplace's own copy: <dir>/.marketplaces/<id> (fetched again on refresh).
  async function marketplaceFolder(id, { refresh = false } = {}) {
    const market = state().marketplaces.find((item) => item.id === id);
    if (!market) throw fail('NO_MARKETPLACE', 'That marketplace is not added.');
    if (market.kind !== 'git') throw fail('NOT_GIT', 'That marketplace is a file, not a repository.');
    const folder = path.join(dir, MARKETS, id);
    if (refresh || !(await realFolder(folder))) {
      const cloned = await staging();
      try {
        await runGit(cloneArgs(market.url, cloned), { spawnImpl, git, watch: cloned, maxBytes: cloneBytes, watchMs: cloneWatchMs });
        await removeFolder(folder);
        await fsp.mkdir(path.dirname(folder), { recursive: true });
        await fsp.rename(cloned, folder);
      } finally {
        await removeFolder(cloned);
      }
    }
    return realFolder(folder);
  }

  /** The plugins a marketplace.json lists: { name, description, version, source }. */
  function parseMarketplace(data, kind) {
    if (!isRecord(data) || !Array.isArray(data.plugins)) throw fail('INVALID_MARKETPLACE', 'A marketplace.json needs a "plugins" list.');
    const entries = [];
    for (const item of data.plugins.slice(0, LIMITS.marketplaceEntries)) {
      if (!isRecord(item) || !validName(item.name)) continue;
      let source = null;
      const raw = isRecord(item.source) ? item.source.url || item.source.repo || item.source.path : item.source;
      if (typeof raw === 'string' && /^https:\/\//i.test(raw)) {
        try { source = { type: 'git', url: httpsUrl(raw) }; } catch { source = null; }
      } else if (typeof raw === 'string' && kind === 'git') {
        const clean = raw.replace(/^\.\//, '').replace(/\/+$/, '');
        if (clean && !clean.split('/').some((part) => !part || part === '.' || part === '..') && !clean.includes('\\') && !path.isAbsolute(clean)) source = { type: 'path', path: clean };
      }
      if (!source) continue;
      entries.push({
        name: item.name,
        description: typeof item.description === 'string' ? oneLine(item.description, LIMITS.descriptionChars) : '',
        version: typeof item.version === 'string' ? oneLine(item.version, LIMITS.versionChars) : '',
        source,
      });
    }
    return { name: typeof data.name === 'string' && validName(data.name) ? data.name : '', entries };
  }

  async function readMarketplace(market, { refresh = false } = {}) {
    if (market.kind === 'json') return parseMarketplace(await fetchJson(market.url), 'json');
    const folder = await marketplaceFolder(market.id, { refresh });
    for (const file of MARKETPLACE_FILES) {
      try {
        const read = await readInside(folder, file, LIMITS.marketplaceBytes);
        return parseMarketplace(JSON.parse(read.content), 'git');
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        if (error instanceof SyntaxError) throw fail('INVALID_MARKETPLACE', `${file} is not valid JSON.`);
        throw error;
      }
    }
    throw fail('INVALID_MARKETPLACE', 'That repository has no marketplace.json.');
  }

  async function marketplaceEntry(id, plugin) {
    const market = state().marketplaces.find((item) => item.id === id);
    if (!market) throw fail('NO_MARKETPLACE', 'That marketplace is not added.');
    const { entries } = await readMarketplace(market);
    const entry = entries.find((item) => item.name === plugin);
    if (!entry) throw fail('NO_PLUGIN', `The marketplace does not list "${oneLine(plugin, 64)}".`);
    return entry;
  }

  /** Adds a marketplace by the address of its marketplace.json, or of a Git repository holding one. */
  async function addMarketplace(input) {
    const url = httpsUrl(isRecord(input) ? input.url : input);
    const kind = /\.json$/i.test(new URL(url).pathname) ? 'json' : 'git';
    const next = state();
    if (next.marketplaces.some((item) => item.url === url)) throw fail('MARKETPLACE_EXISTS', 'That marketplace is added already.');
    if (next.marketplaces.length >= LIMITS.marketplaces) throw fail('TOO_MANY_MARKETPLACES', `At most ${LIMITS.marketplaces} marketplaces can be added.`);
    const market = { id: crypto.createHash('sha256').update(url).digest('hex').slice(0, 12), url, kind, name: '', addedAt: now() };
    next.marketplaces.push(market);
    save(next);
    try {
      const read = await readMarketplace(market, { refresh: true });
      const saved = state();
      const entry = saved.marketplaces.find((item) => item.id === market.id);
      if (entry) entry.name = read.name;
      save(saved);
      return { id: market.id, url, kind, name: read.name, plugins: read.entries.length };
    } catch (error) {
      await removeMarketplace(market.id).catch(() => {});
      throw error;
    }
  }

  async function removeMarketplace(id) {
    const next = state();
    const before = next.marketplaces.length;
    next.marketplaces = next.marketplaces.filter((item) => item.id !== id);
    save(next);
    if (typeof id === 'string' && /^[a-f0-9]{12}$/.test(id)) await removeFolder(path.join(dir, MARKETS, id));
    return { removed: next.marketplaces.length < before };
  }

  /** Every marketplace's plugins, each with whether it is installed; a marketplace that fails says why. */
  async function browse({ refresh = false } = {}) {
    const { plugins, marketplaces } = state();
    const results = [];
    for (const market of marketplaces) {
      try {
        const read = await readMarketplace(market, { refresh });
        results.push({
          id: market.id, url: market.url, name: read.name || market.name || '',
          plugins: read.entries.map((entry) => ({ name: entry.name, description: entry.description, version: entry.version, installed: Boolean(plugins[entry.name]) })),
        });
      } catch (error) {
        results.push({ id: market.id, url: market.url, name: market.name || '', plugins: [], error: error.message });
      }
    }
    return { marketplaces: results };
  }

  return {
    list, install, update, remove, setEnabled, verify, approveHooks, mcpServersFor, mcpIds, recordMcp, enabled, commands, activeHooks,
    addMarketplace, removeMarketplace, browse, folderOf,
  };
}

/** A source as the window may name it, checked. */
function normalizeSource(source) {
  if (!isRecord(source)) throw fail('INVALID_SOURCE', 'Install a plugin from a folder, a Git address or a marketplace.');
  if (source.type === 'folder') {
    if (typeof source.path !== 'string' || !path.isAbsolute(source.path) || source.path.length > 4096 || source.path.includes('\0')) throw fail('INVALID_SOURCE', 'Choose the plugin\'s folder.');
    return { type: 'folder', path: source.path };
  }
  if (source.type === 'git') return { type: 'git', url: httpsUrl(source.url) };
  if (source.type === 'marketplace') {
    if (typeof source.marketplace !== 'string' || !/^[a-f0-9]{12}$/.test(source.marketplace) || !validName(source.plugin)) throw fail('INVALID_SOURCE', 'Choose a plugin of a marketplace.');
    return { type: 'marketplace', marketplace: source.marketplace, plugin: source.plugin };
  }
  throw fail('INVALID_SOURCE', 'Install a plugin from a folder, a Git address or a marketplace.');
}

/** What the window sees of where a plugin came from. */
function publicSource(source) {
  if (source?.type === 'folder') return { type: 'folder', label: source.path };
  if (source?.type === 'git') return { type: 'git', label: source.url };
  if (source?.type === 'marketplace') return { type: 'marketplace', label: source.plugin };
  return { type: 'unknown', label: '' };
}

module.exports = {
  LIMITS, MANIFEST_DIRS, HOOKS_FILE, MCP_FILE,
  validName, httpsUrl, readManifest, readPluginHooks, readPluginMcp, readPluginCommands, inspectPlugin, withRoot, shellQuote,
  copyTree, treeHash, folderBytes, boundedText, cloneArgs, gitEnvironment, gitProblem, runGit, createPlugins, normalizeSource, publicSource,
};
