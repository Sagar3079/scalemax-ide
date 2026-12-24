'use strict';
// Headless runs: `ScaleMax IDE --headless -p "…"` runs one conversation without a window and
// prints it on stdout (lib/headless-args.cjs reads the options). main.js hands over to
// startHeadless() before it builds anything of its own, so a headless process never opens the
// app's state store for writing, never fires automations and never creates a window. It is
// meant to run while the app is open elsewhere:
//   - it reads the saved providers, secrets, settings, MCP servers and approved hooks, and
//     writes none of them (createReadOnlyStore: a write is applied to a copy and dropped);
//   - its own records (the conversation, the changes of each reply) live in <userData>/headless/;
//   - Chromium's own storage goes to <userData>/headless/chromium, away from the window's.
//
// A reply goes the way a chat reply goes in main.js `provider:send`: a workspace session on the
// folder, hooks, the project context, the tools, the tool loop and the progress forwarder
// (name repair included), the changes recorded per reply. Approvals go to whoever drives the
// process over stdin (--input-format stream-json); with nobody there a call that needs approval
// is denied as unattended, like an automation run with no window.
//
// The line protocol (--output-format stream-json), one JSON object per line:
//   { type: 'system', subtype: 'init', session, cwd, product, mode, permission, model, mcp, version }
//   { type: 'assistant_delta', turn, round, kind: 'text'|'reasoning', text, replace? }
//       replace: true means `text` is the whole text of this round so far, not a new piece
//   { type: 'step', turn, phase: 'approval'|'started'|'output'|'done'|'todos', callId, … }
//   { type: 'approval_request', turn, id, server, serverId, tool, readOnly, arguments, reason?, host?, subagent? }
//   { type: 'result', turn, session, subtype: 'success'|'stopped', text, model, usage, cost, changedFiles, … }
//   { type: 'error', turn?, fatal?, code, message }   fatal: the run ends; neither: one input line was refused
// and the caller may send (--input-format stream-json):
//   { type: 'user', text }                                   another turn (queued)
//   { type: 'approval_response', id, decision: 'once'|'request'|'deny' }
//   { type: 'stop' }                                         stops the reply in progress
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { parseHeadlessArgs, HELP } = require('./headless-args.cjs');
const { createStore } = require('./state.cjs');
const { createMetrics } = require('./metrics.cjs');
const { createToolLoop } = require('./tool-loop.cjs');
const { createProgressForwarder } = require('./progress.cjs');
const { createCheckpoints } = require('./checkpoints.cjs');
const { createJobManager } = require('./jobs.cjs');
const sandbox = require('./sandbox.cjs');
const { platformEnvironment } = require('./commands.cjs');
const { createWorkspace } = require('./workspace.cjs');
const { createWorkspaceTools, SERVER_ID: WORKSPACE_SERVER_ID } = require('./workspace-tools.cjs');
const { createReplyTools, SERVER_ID: ADD_ONS_SERVER_ID } = require('./add-ons.cjs');
const { createWebTools } = require('./web-tools.cjs');
const { createComputerTools, SERVER_ID: COMPUTER_SERVER_ID } = require('./computer-tools.cjs');
const { agentFamilies, MAX_ROUNDS } = require('./modes.cjs');
const { createSpecTools } = require('./specs.cjs');
const { createTodoTools } = require('./todo-tools.cjs');
const { collectNames, restoreNames, modelNames } = require('./reply-names.cjs');
const { createProjectNotes, prepareChatRequest } = require('./project-notes.cjs');
const { normalizeContext } = require('./automations.cjs');
const { compactTokensOf } = require('./compaction.cjs');
const hooksLib = require('./hooks.cjs');
const { guardAppData, comparablePath, isInside } = require('./app-data-guard.cjs');
const skillsLib = require('./skills.cjs');
const { createDocumentTools, SERVER_ID: DOCUMENTS_SERVER_ID } = require('./document-tools.cjs');

const STATE_FILE_NAME = 'scalemax-state.json';
// The skills built into ScaleMax (main.js BUILTIN_SKILLS_DIR).
const BUILTIN_SKILLS_DIR = path.join(__dirname, '..', 'assets', 'skills');
const HEADLESS_DIR = 'headless';
const APPROVAL_TIMEOUT_MS = 15 * 60_000;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_TURN_BYTES = 1024 * 1024;
const MAX_QUEUED_TURNS = 32;
// Conversations kept in <userData>/headless/sessions (the newest).
const MAX_SESSIONS = 100;
const STOPPED_NOTE = '[This reply was stopped before it finished.]';
const FAILED_NOTE = '[This reply failed before it finished.]';
const DECISIONS = new Set(['once', 'request', 'deny']);

class HeadlessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HeadlessError';
    this.code = code;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---- The line protocol ----------------------------------------------------------------------

/** One message as one line. JSON never contains a raw line break, so a line is a message. */
function encodeMessage(message) {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Splits a byte stream into lines (UTF-8 safe across chunks). A line over `maxLineBytes` is
 * dropped whole and reported with `onOverflow`.
 */
function createLineReader({ onLine, onOverflow = () => {}, maxLineBytes = MAX_LINE_BYTES } = {}) {
  if (typeof onLine !== 'function') throw new TypeError('onLine is required.');
  let parts = [];
  let size = 0;
  let skipping = false;
  const take = (buffer) => {
    if (skipping) return;
    size += buffer.length;
    if (size > maxLineBytes) {
      skipping = true;
      parts = [];
      size = 0;
      onOverflow();
      return;
    }
    parts.push(buffer);
  };
  const emitLine = () => {
    if (!skipping) {
      const text = Buffer.concat(parts).toString('utf8').replace(/\r$/, '');
      if (text.trim()) onLine(text);
    }
    parts = [];
    size = 0;
    skipping = false;
  };
  return {
    push(chunk) {
      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      let index = buffer.indexOf(0x0a);
      while (index !== -1) {
        take(buffer.subarray(0, index));
        emitLine();
        buffer = buffer.subarray(index + 1);
        index = buffer.indexOf(0x0a);
      }
      if (buffer.length) take(buffer);
    },
    end() {
      if (parts.length || skipping) emitLine();
    },
  };
}

/** Reads one line the caller sent. Throws a HeadlessError('INVALID_MESSAGE') for anything else. */
function parseInputMessage(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    throw new HeadlessError('INVALID_MESSAGE', 'Each line must be one JSON object.');
  }
  if (!isRecord(value) || typeof value.type !== 'string') throw new HeadlessError('INVALID_MESSAGE', 'A message needs a "type".');
  if (value.type === 'user') {
    const text = typeof value.text === 'string' ? value.text : typeof value.content === 'string' ? value.content : null;
    if (text === null || !text.trim()) throw new HeadlessError('INVALID_MESSAGE', 'A user message needs nonempty "text".');
    if (Buffer.byteLength(text) > MAX_TURN_BYTES) throw new HeadlessError('INVALID_MESSAGE', 'A user message may be at most 1 MB.');
    return { type: 'user', text };
  }
  if (value.type === 'approval_response') {
    if (typeof value.id !== 'string' || !value.id || value.id.length > 128) throw new HeadlessError('INVALID_MESSAGE', 'An approval response needs the "id" of its request.');
    if (!DECISIONS.has(value.decision)) throw new HeadlessError('INVALID_MESSAGE', 'An approval "decision" is "once", "request" or "deny".');
    return { type: 'approval_response', id: value.id, decision: value.decision };
  }
  if (value.type === 'stop') return { type: 'stop' };
  throw new HeadlessError('INVALID_MESSAGE', `Unknown message type "${String(value.type).slice(0, 40)}".`);
}

// ---- What a headless process reads ------------------------------------------------------------

/**
 * The app's state file, read live and never written. `update` runs the mutator on a copy and
 * drops the result, so a service that keeps bookkeeping (MCP status) still works. MCP servers
 * signed in with OAuth are left out: refreshing a rotating token without saving it would sign
 * the window out of that server.
 */
function createReadOnlyStore(file, { io = fs } = {}) {
  // Validates the file once, like the app; never renames or rewrites a damaged one.
  const store = createStore(file, { io });
  const readAll = () => {
    const data = store.readAll();
    if (isRecord(data.mcpServers)) {
      const servers = {};
      for (const [id, record] of Object.entries(data.mcpServers)) {
        if (isRecord(record) && record.auth !== undefined && record.auth !== null) continue;
        servers[id] = record;
      }
      data.mcpServers = servers;
    }
    return data;
  };
  return {
    readAll,
    get: (key) => {
      const data = readAll();
      return Object.hasOwn(data, key) ? data[key] : undefined;
    },
    update(mutator) {
      const draft = structuredClone(readAll());
      const result = mutator(draft);
      return result === undefined ? draft : result;
    },
  };
}

/**
 * The app's secrets (lib/local-secrets.cjs) for reading only. The key file is read as it is and
 * used only when it is exactly 32 bytes; a missing or damaged key (or one the window is writing
 * right now) means nothing can be decrypted, and nothing on disk is created, renamed or changed.
 */
const KEY_BYTES = 32;
function readOnlySecrets(keyFile, { io = fs } = {}) {
  const refuse = () => { throw Object.assign(new Error('A headless run never changes the secrets key.'), { code: 'EREADONLY' }); };
  const keyIo = {
    readFileSync(file) {
      const bytes = io.readFileSync(file);
      if (bytes.length !== KEY_BYTES) throw Object.assign(new Error('The secrets key is damaged.'), { code: 'EBADKEY' });
      return bytes;
    },
    chmodSync: () => {},
    renameSync: refuse,
    mkdirSync: refuse,
    writeFileSync: refuse,
  };
  const { createLocalSecrets } = require('./local-secrets.cjs');
  const secrets = createLocalSecrets({ keyFile, io: keyIo });
  return {
    isEncryptionAvailable: () => secrets.isEncryptionAvailable(),
    decryptString(value) {
      if (!secrets.isEncryptionAvailable()) throw new Error('No usable secrets key is saved.');
      return secrets.decryptString(value);
    },
    encryptString() {
      throw new Error('A headless run saves no secrets.');
    },
  };
}

// ---- The app's own data is never part of a project --------------------------------------------
// guardAppData (lib/app-data-guard.cjs, shared with the window's replies) wraps the workspace
// session so that nothing under the app's data folder can be listed, read, written or removed
// through it, also when the project folder contains that folder (a project opened at ~).

// ---- Approvals ------------------------------------------------------------------------------

/**
 * Asks the caller about tool calls over the line protocol. Detached (no stdin responder, or the
 * responder went away) every call that needs approval is 'unattended': denied at once.
 */
function createApprover({ emit, serverName = (id) => id, timeoutMs = APPROVAL_TIMEOUT_MS, turnOf = () => undefined }) {
  let attended = false;
  let sequence = 0;
  const pending = new Map();
  function approve(request, { signal } = {}) {
    if (!attended) return Promise.resolve('unattended');
    return new Promise((resolve) => {
      sequence += 1;
      const id = `approval-${sequence}`;
      let timer = null;
      const finish = (decision) => {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(decision);
      };
      const onAbort = () => finish('deny');
      pending.set(id, finish);
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(() => finish('deny'), timeoutMs);
      const turn = turnOf(request?.requestId);
      emit({
        type: 'approval_request',
        ...(turn !== undefined ? { turn } : {}),
        id,
        server: serverName(request.serverId),
        serverId: request.serverId,
        tool: request.toolName,
        readOnly: request.readOnly === true,
        arguments: typeof request.arguments === 'string' ? request.arguments : '',
        ...(typeof request.reason === 'string' && request.reason ? { reason: request.reason } : {}),
        ...(typeof request.host === 'string' && request.host ? { host: request.host.slice(0, 255) } : {}),
        ...(typeof request.subagent === 'string' && request.subagent ? { subagent: request.subagent.slice(0, 120) } : {}),
      });
    });
  }
  return {
    approve,
    attend() { attended = true; },
    /** The responder is gone: what waits is unattended, and so is everything after. */
    detach() {
      attended = false;
      for (const finish of [...pending.values()]) finish('unattended');
    },
    respond(id, decision) {
      const finish = pending.get(id);
      if (!finish) return false;
      finish(decision);
      return true;
    },
    get pending() { return pending.size; },
  };
}

// ---- The conversation -----------------------------------------------------------------------

const NO_MCP = Object.freeze({
  chatTools: async () => ({ tools: [], resolve: () => null, errors: [] }),
  callTool: async () => { throw new HeadlessError('MCP_DISABLED', 'MCP servers are off in this run.'); },
});
const NO_CLIPBOARD = Object.freeze({ readText: () => '', writeText: () => {} });
const NO_SHELL = Object.freeze({
  openPath: async () => 'Opening files is not available here.',
  openExternal: async () => { throw new Error('Opening addresses is not available here.'); },
  showItemInFolder: () => {},
});

function writePrivateJson(file, value, io = fs) {
  io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
  io.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  io.renameSync(temporary, file);
}

function pruneSessions(dir, keep = MAX_SESSIONS, io = fs) {
  let names = [];
  try { names = io.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return; }
  const entries = [];
  for (const name of names) {
    try { entries.push({ file: path.join(dir, name), time: io.statSync(path.join(dir, name)).mtimeMs }); } catch { /* gone */ }
  }
  entries.sort((left, right) => right.time - left.time);
  for (const entry of entries.slice(keep)) {
    try { io.rmSync(entry.file, { force: true }); } catch { /* next time */ }
  }
}

function publicError(error, fallbackCode = 'HEADLESS_ERROR') {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : fallbackCode;
  const message = error instanceof Error && error.message ? error.message.slice(0, 2000) : 'The reply failed.';
  return { code, message };
}

function costOf(metrics) {
  if (!metrics) return null;
  return {
    status: metrics.costStatus || 'unreported',
    ...(Number.isSafeInteger(metrics.costNanoUsd) ? { usd: metrics.costNanoUsd / 1e9, nanoUsd: metrics.costNanoUsd } : {}),
    // What the same tokens cost at the model maker's own API price, when that is known for all of them.
    ...(metrics.officialStatus === 'priced' && Number.isSafeInteger(metrics.officialNanoUsd) ? { officialUsd: metrics.officialNanoUsd / 1e9 } : {}),
    ...(metrics.pricing?.currency ? { currency: metrics.pricing.currency } : {}),
  };
}

function changedFilesOf(changes) {
  if (!changes || !Array.isArray(changes.files)) return [];
  return changes.files.map((file) => ({
    path: file.path, kind: file.kind, added: file.added, removed: file.removed,
    ...(file.mixed ? { mixed: true } : {}),
  }));
}

/**
 * Writes protocol messages to a stream that may be slower than the reply. While the stream is
 * full (`write` returned false) messages wait, and the many small ones of a reply are merged
 * as they wait: text pieces of one round into one piece, a command's output into its last 64 KB.
 * What waits is therefore bounded by the reply itself, never by how slow the reader is.
 * `drained()` resolves once everything is written (awaited between turns and at the end).
 * Once `abandon()`ed (the reader closed the stream) it is done for good: later messages are
 * dropped and `drained()` resolves at once, so a destroyed stream that never emits 'drain'
 * cannot hold the run.
 */
const MAX_WAITING_OUTPUT = 64 * 1024;
// A reader that takes nothing at all for this long (while messages wait) is given up on. Any
// progress restarts the wait, so a slow but live reader always gets everything.
const IDLE_READER_MS = 60_000;
// After Stop, how long the run may take to wind down before the process exits anyway.
const STOP_DEADLINE_MS = 15_000;
function createMessageWriter({ write, onDrain = null }) {
  const waiting = [];
  let blocked = false;
  let abandoned = false;
  let idle = [];
  const progress = new Set();
  // flush() waiters to tell when the stream is abandoned with messages unsent.
  const lost = [];
  const settle = () => {
    if (!abandoned && (blocked || waiting.length)) return;
    const resolvers = idle;
    idle = [];
    lost.length = 0;
    for (const resolve of resolvers) resolve();
  };
  const put = (message) => {
    if (abandoned) return;
    let accepted;
    try { accepted = write(encodeMessage(message)); } catch { accepted = true; /* the reader went away */ }
    if (accepted === false && typeof onDrain === 'function' && !abandoned) {
      blocked = true;
      onDrain(() => {
        if (abandoned) return;
        blocked = false;
        for (const listener of [...progress]) listener();
        pump();
      });
    }
  };
  function pump() {
    while (!abandoned && !blocked && waiting.length) put(waiting.shift());
    settle();
  }
  function merge(message) {
    const last = waiting[waiting.length - 1];
    if (last && message.type === 'assistant_delta' && last.type === 'assistant_delta'
      && last.turn === message.turn && last.round === message.round && last.kind === message.kind) {
      if (message.replace) waiting[waiting.length - 1] = message;
      else last.text += message.text;
      return true;
    }
    if (last && message.type === 'step' && message.phase === 'output' && last.type === 'step' && last.phase === 'output'
      && last.callId === message.callId) {
      const text = last.text + message.text;
      last.text = text.length > MAX_WAITING_OUTPUT ? text.slice(-MAX_WAITING_OUTPUT) : text;
      return true;
    }
    return false;
  }
  return {
    send(message) {
      if (abandoned) return;
      if (!blocked && !waiting.length) { put(message); return; }
      if (!merge(message)) waiting.push({ ...message });
    },
    drained() {
      if (abandoned || (!blocked && !waiting.length)) return Promise.resolve();
      return new Promise((resolve) => idle.push(resolve));
    },
    /**
     * Waits until everything is written. Gives up (false) only when the reader took nothing for
     * `idleMs` while messages waited, or the stream was abandoned with messages unsent.
     */
    flush({ idleMs = IDLE_READER_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
      if (abandoned) return Promise.resolve(waiting.length === 0 && !blocked);
      if (!blocked && !waiting.length) return Promise.resolve(true);
      return new Promise((resolve) => {
        let timer = null;
        const done = (complete) => {
          clearTimer(timer);
          progress.delete(restart);
          resolve(complete);
        };
        function restart() {
          clearTimer(timer);
          timer = setTimer(() => done(false), idleMs);
        }
        progress.add(restart);
        restart();
        idle.push(() => done(true));
        lost.push(() => done(false));
      });
    },
    /** Hands every waiting message to the stream as it is (it buffers them), before an exit. */
    handOver() {
      if (abandoned) return;
      const rest = waiting.splice(0);
      for (const message of rest) {
        try { write(encodeMessage(message)); } catch { /* the reader went away */ }
      }
      blocked = false;
      settle();
    },
    /** The reader is gone: nothing more will be written. */
    abandon() {
      const unsent = waiting.length > 0 || blocked;
      abandoned = true;
      waiting.length = 0;
      blocked = false;
      if (unsent) for (const give of lost.splice(0)) give();
      lost.length = 0;
      settle();
    },
    get waiting() { return waiting.length; },
    get abandoned() { return abandoned; },
  };
}

/**
 * Runs one headless conversation.
 * @param {object} params
 * @param {object} params.options what lib/headless-args.cjs parsed
 * @param {object} params.services { provider, mcp (null with --no-mcp), store (read-only),
 *   userData, version, clipboard?, shell?, shellPathReady?, homeDir?, now?, sessionId? }
 * @param {object} params.io { write(text), writeError(text), stdin? (a Readable, for
 *   --input-format), onStop?(handler) registers what SIGINT runs }
 * @returns {Promise<number>} the exit code: 0 when every turn answered, else 1
 */
async function runHeadless({ options, services, io }) {
  const write = (text) => { try { io.write(text); } catch { /* the reader went away */ } };
  const writeError = (text) => { try { (io.writeError || io.write)(text); } catch { /* nobody listens */ } };
  const stream = options.outputFormat === 'stream-json';
  const writer = createMessageWriter({ write: (text) => io.write(text), onDrain: io.onDrain || null });
  io.onBroken?.(() => writer.abandon());
  const emit = (message) => { if (stream) writer.send(message); };
  const flushOptions = {
    idleMs: services.idleReaderMs ?? IDLE_READER_MS,
    ...(services.setTimer ? { setTimer: services.setTimer } : {}),
    ...(services.clearTimer ? { clearTimer: services.clearTimer } : {}),
  };
  let readerLost = false;
  // json and text: one turn, its result (or error) at the end.
  let finalMessage = null;
  const report = (message) => {
    if (stream) emit(message);
    else finalMessage = message;
  };
  const fail = (code, message, turn) => {
    // Without a turn it ends the run (`fatal`); errors about one input line are not reported here.
    report({ type: 'error', ...(turn !== undefined ? { turn } : { fatal: true }), code, message });
  };
  const finishOutput = () => {
    if (stream || !finalMessage) return;
    if (options.outputFormat === 'json') write(encodeMessage(finalMessage));
    else if (finalMessage.type === 'result' && finalMessage.subtype === 'stopped') writeError('Stopped.\n');
    else if (finalMessage.type === 'result') write(`${finalMessage.text}${finalMessage.text.endsWith('\n') ? '' : '\n'}`);
    else writeError(`Error: ${finalMessage.message}\n`);
  };

  const { provider, mcp: mcpManager = null, store, userData } = services;
  const homeDir = services.homeDir || os.homedir();
  const now = services.now || Date.now;
  const sessionId = services.sessionId || `headless${crypto.randomBytes(8).toString('hex')}`;
  const headlessDir = path.join(userData, HEADLESS_DIR);
  const sessionsDir = path.join(headlessDir, 'sessions');
  // Which product the caller asked for (--product, only for older scripts) is said back in the
  // first message. One thing depends on it: the clipboard and opening things in other apps are
  // offered with `cowork` only, as before.
  const mode = options.mode;
  const permission = options.permission;

  // ---- Checks before anything runs ----
  let cwd;
  try {
    cwd = fs.realpathSync.native(options.cwd);
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a folder');
  } catch {
    fail('INVALID_FOLDER', `The folder "${options.cwd}" does not exist or is not a folder.`);
    finishOutput();
    return 1;
  }
  // The app's own data (saved settings, the secrets key, this run's records) is never a project;
  // a folder that contains it (~) is, with that folder kept out (guardAppData).
  const appData = comparablePath(userData);
  if (isInside(comparablePath(cwd), appData)) {
    fail('INVALID_FOLDER', 'The folder is inside ScaleMax IDE\'s own data folder; choose a project folder.');
    finishOutput();
    return 1;
  }
  let config;
  try {
    config = provider.get();
  } catch (error) {
    fail('PROVIDER_ERROR', publicError(error).message);
    finishOutput();
    return 1;
  }
  if (!config?.configured) {
    fail('PROVIDER_NOT_CONFIGURED', 'No provider is set up. Open ScaleMax IDE and add one in Settings first.');
    finishOutput();
    return 1;
  }
  const models = Array.isArray(config.models) ? config.models : [];
  let model = '';
  if (options.model) {
    const wanted = options.model.toLowerCase();
    const entry = models.find((item) => typeof item?.id === 'string' && (item.id.toLowerCase() === wanted
      || (typeof item.displayName === 'string' && item.displayName.toLowerCase() === wanted)));
    if (entry && (entry.chat === false || entry.available === false)) {
      fail('UNKNOWN_MODEL', `${entry.displayName || entry.id} cannot answer chat messages right now.`);
      finishOutput();
      return 1;
    }
    if (!entry && models.length) {
      fail('UNKNOWN_MODEL', `The active provider does not offer the model "${options.model}".`);
      finishOutput();
      return 1;
    }
    model = entry ? entry.id : options.model;
  }

  // The sandbox guard (lib/sandbox-guard.cjs, shared with lib/workspace.cjs and lib/jobs.cjs)
  // keeps its record in the app data, as in the window: what a headless sandboxed command makes
  // in a project is then judged by the window too (final review F4 I2), and placeholders a
  // crashed run leaves are cleaned up there (F4 M8). Switched on also on macOS and Windows, for
  // folders a virtual machine's command left untrusted entries in (F4 I3).
  const sandboxGuard = services.sandboxGuard || require('./sandbox-guard.cjs').guard;
  try {
    sandboxGuard.setAppData(userData);
    sandboxGuard.setStore(path.join(userData, require('./sandbox-guard.cjs').PLACEHOLDER_FILE));
    sandboxGuard.enable();
  } catch { /* a guard without its record still refuses what it saw itself */ }

  // ---- Services for the conversation (as main.js builds them for a chat reply) ----
  const settings = () => {
    try { return store.get('settings') || {}; } catch { return {}; }
  };
  // Linux: a folder whose Git submodules cannot be told asks before each command instead
  // (lib/sandbox.cjs folderPolicy), as in the window.
  const commandPolicy = () => {
    const saved = settings();
    return sandbox.folderPolicy({
      available: sandbox.available(),
      sandbox: sandbox.available() && saved.sandbox !== false,
      network: saved.sandboxNetwork !== false,
      appData: userData,
    }, cwd);
  };
  const jobs = services.jobs || createJobManager({
    environment: () => {
      const env = { HOME: homeDir, PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' };
      for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR']) if (typeof process.env[key] === 'string') env[key] = process.env[key];
      Object.assign(env, platformEnvironment());
      return env;
    },
    onUpdate: () => {},
  });
  const mcp = options.mcp && mcpManager ? mcpManager : NO_MCP;
  const webTools = createWebTools(services.webOptions || {});
  const sessions = new Set();
  const serverName = (serverId) => {
    if (serverId === WORKSPACE_SERVER_ID) return 'Workspace';
    if (serverId === webTools.SERVER_ID) return 'Web';
    if (serverId === COMPUTER_SERVER_ID) return 'Computer';
    if (serverId === skillsLib.SERVER_ID) return 'Skills';
    if (serverId === DOCUMENTS_SERVER_ID) return 'Documents';
    if (serverId === ADD_ONS_SERVER_ID) return 'Add-ons';
    try {
      return (mcp.list?.() || []).find((server) => server.id === serverId)?.name || serverId;
    } catch {
      return serverId;
    }
  };
  const turns = new Map();
  const approver = createApprover({ emit, serverName, timeoutMs: services.approvalTimeoutMs || APPROVAL_TIMEOUT_MS, turnOf: (requestId) => turns.get(requestId) });
  const replyNameRepair = (names, responseModel) => {
    const current = provider.get();
    const entry = Array.isArray(current.models) ? current.models.find((item) => item.id === (model || current.model)) : null;
    const replacements = modelNames({ modelId: model || current.model, displayName: entry?.displayName, responseModel });
    return (text) => restoreNames(text, { names, replacements });
  };
  const folderName = path.basename(cwd) || cwd;
  const restorer = (sources, { model: responseModel } = {}) => {
    const names = collectNames(sources, [folderName]);
    return names.length ? replyNameRepair(names, responseModel) : null;
  };
  const toolLoop = createToolLoop({ provider, mcp: NO_MCP, approve: approver.approve, restorer, maxRounds: 25 });
  const { createSubagents } = require('./subagents.cjs');
  const subagents = createSubagents({
    provider,
    approve: approver.approve,
    restorer,
    restoreStream: (sources, name) => {
      const names = collectNames(sources, name ? [name] : []);
      return names.length ? replyNameRepair(names) : null;
    },
    modelFor: (kind) => {
      const chosen = settings().subagentModels;
      return isRecord(chosen) && typeof chosen[kind] === 'string' ? chosen[kind] : '';
    },
  });
  const checkpoints = createCheckpoints({ dir: path.join(headlessDir, 'checkpoints') });
  try { checkpoints.prune(); } catch { /* next run */ }
  const hookApprovals = hooksLib.createHookApprovals({
    read: () => store.readAll().hookSettings,
    // Hooks are approved in the window only.
    write: () => { throw new HeadlessError('READ_ONLY', 'Hooks are approved in the ScaleMax IDE window.'); },
  });
  // The user's own instructions (what scheduled runs use), when the window has sent them.
  let instructions = null;
  try { instructions = normalizeContext(store.get('automationContext')); } catch { instructions = null; }
  // Skills: built in, the user's and the project's (as the window offers them, without plugins),
  // less those switched off in the window (Add-ons > Skills); a headless run switches none.
  const skillSettings = skillsLib.createSkillSettings({
    read: () => store.readAll().skillSettings,
    write: () => { throw new HeadlessError('READ_ONLY', 'Skills are switched on and off in the ScaleMax IDE window.'); },
  });
  const offeredSkills = async () => {
    try {
      const loaded = await skillsLib.loadSkills(skillsLib.skillRoots({ builtinDir: services.builtinSkillsDir ?? BUILTIN_SKILLS_DIR, home: homeDir, project: cwd }));
      return skillSettings.active(loaded.skills);
    } catch {
      return [];
    }
  };
  // Documents: files the app did not write are parsed in a worker thread with its own limits
  // (lib/documents/isolate.cjs). PDFs are printed by a hidden page of Electron, as in the window
  // (startHeadless hands it over); without one the PDF tool is not offered (lib/document-tools.cjs).
  let parseRunner = null;
  const runParse = services.runParse || ((job, options) => {
    parseRunner ||= require('./documents/isolate.cjs').createWorkerRunner();
    return parseRunner(job, options);
  });
  const renderPdf = typeof services.renderPdf === 'function' ? services.renderPdf : undefined;
  const worktreesDir = path.join(userData, 'worktrees');
  const isTaskWorktree = (folder) => typeof folder === 'string' && folder.startsWith(worktreesDir + path.sep);

  const openSession = async (root) => {
    const session = createWorkspace({ approve: async () => true, getPermission: () => 'ask', homeDir });
    sessions.add(session);
    try {
      await session.select(root);
      return session;
    } catch (error) {
      sessions.delete(session);
      session.dispose();
      throw error;
    }
  };
  const closeSession = (session) => {
    if (!session) return;
    sessions.delete(session);
    session.dispose();
  };

  // ---- The record of this conversation ----
  const record = {
    version: 1, id: sessionId, createdAt: now(), updatedAt: now(), cwd, product: options.product, mode, permission,
    model: model || config.model || '', messages: [], turns: [],
  };
  const save = () => {
    record.updatedAt = now();
    try {
      writePrivateJson(path.join(sessionsDir, `${sessionId}.json`), record);
    } catch (error) {
      writeError(`[ScaleMax] The conversation could not be saved: ${error?.code || 'error'}\n`);
    }
  };
  try { pruneSessions(sessionsDir, MAX_SESSIONS - 1); } catch { /* next run */ }

  let history = [];
  let previousTodos = [];
  // The add-ons this conversation switched on (lib/add-ons.cjs): they stay for its later turns.
  let addOns = [];
  let current = null;
  let failures = 0;
  let answered = 0;

  async function runTurn(text, turn) {
    const requestId = `chat-${sessionId}-${turn}`;
    const tracked = { requestId, stopped: false, hooks: null };
    current = tracked;
    turns.set(requestId, turn);
    const checkStopped = () => {
      if (tracked.stopped) throw new HeadlessError('CANCELLED', 'Provider request was cancelled.');
    };
    let session = null;
    let home = null;
    let recorder = null;
    let forward = null;
    let streamRound = 0;
    const started = now();
    const messages = [...history, { role: 'user', content: text }];
    const finished = (entry, assistantText) => {
      history = [...messages, { role: 'assistant', content: assistantText }];
      record.messages = history.map(({ role, content }) => ({ role, content }));
      record.turns.push({ turn, ...entry });
      save();
    };
    try {
      await services.shellPathReady;
      checkStopped();
      session = await openSession(cwd);
      try { home = await openSession(homeDir); } catch { home = null; }
      checkStopped();
      recorder = checkpoints.recorder({ requestId, folder: session.current() });
      const onChange = recorder ? (change) => {
        try { recorder.record(change); } catch { /* the change itself happened */ }
      } : null;
      const guarded = guardAppData(session, appData);
      const getSession = () => guarded;
      const tools = createWorkspaceTools({ getWorkspace: getSession, onChange, jobs, commandPolicy, homeDir });
      const todos = createTodoTools({ initial: previousTodos });
      const skills = skillsLib.createSkillTools();
      const skillList = await offeredSkills();
      skills.use(skillList);
      checkStopped();
      const families = {
        workspace: tools,
        web: webTools,
        computer: createComputerTools({ getWorkspace: getSession, clipboard: services.clipboard || NO_CLIPBOARD, shell: services.shell || NO_SHELL }),
        specs: createSpecTools({ getWorkspace: getSession, onChange }),
        todos,
        agents: subagents,
        skills,
        // Recorded with the reply's changes, like any other edit (as binary files).
        documents: createDocumentTools({ getWorkspace: getSession, onChange, renderPdf, runParse }),
      };
      const offered = agentFamilies({ narrow: options.product !== 'cowork' }).filter((family) => families[family]);
      const source = createReplyTools({
        families: Object.fromEntries(offered.map((family) => [family, families[family]])),
        mcp,
        serverName,
        // What is switched off for every chat in the window is off here too.
        settings: store.readAll().addOnSettings,
        chat: { off: [], on: [], loaded: addOns },
        // The prompt is the user's own writing: its words may switch an add-on on.
        typed: text,
      });
      const notes = createProjectNotes({ getWorkspace: getSession, isTaskWorktree });
      // Hooks the user approved in the window for this folder, and their own (~/.scalemax).
      const scopes = await hooksLib.loadScopes({ project: guarded, user: home });
      closeSession(home);
      home = null;
      const hooks = hooksLib.createHookSet({
        hooks: hookApprovals.active(scopes),
        cwd,
        env: hooksLib.hookEnvironment({ folder: cwd }),
        base: { cwd, folder: cwd, task_id: hooksLib.taskIdOf(requestId), request_id: requestId },
      });
      const steps = [];
      let context = '';
      if (hooks.has('UserPromptSubmit')) {
        const controller = new AbortController();
        tracked.hooks = controller;
        let calls = 0;
        try {
          const outcome = await hooks.run('UserPromptSubmit', { prompt: text }, {
            signal: controller.signal, report: () => {}, nextCallId: () => `prompt-${(calls += 1)}`,
          });
          steps.push(...outcome.steps);
          if (outcome.block) throw new HeadlessError('HOOK_BLOCKED', `A UserPromptSubmit hook you set up stopped this message: ${outcome.reason}`);
          context = outcome.context;
        } finally {
          tracked.hooks = null;
        }
      }
      checkStopped();
      const input = {
        requestId,
        messages,
        systemPrompt: instructions?.systemPrompt || '',
        ...(instructions && instructions.temperature !== undefined ? { temperature: instructions.temperature } : {}),
        ...(instructions?.reasoning ? { reasoning: instructions.reasoning } : {}),
      };
      const prepared = await prepareChatRequest(input, {
        workspaceTools: tools,
        projectNotes: notes,
        permission,
        commandsAsk: !sandbox.available(),
        todos: previousTodos,
        skillsInstructions: skillsLib.skillsInstructions(skillList),
      });
      // Kept with the message: the next turn sends it again as it was.
      if (prepared.preamble) messages[messages.length - 1].preamble = prepared.preamble;
      prepared.input = hooksLib.withPromptContext(prepared.input, context);
      const sourcesForRepair = [prepared.input.systemPrompt, ...prepared.input.messages.map((message) => message?.content)];
      const repairNames = collectNames(sourcesForRepair, [folderName]);
      forward = createProgressForwarder({
        send: (event) => {
          if (!event || typeof event !== 'object') return;
          switch (event.phase) {
            case 'thinking':
              streamRound = Number.isSafeInteger(event.round) ? event.round : streamRound + 1;
              break;
            case 'delta':
              emit({ type: 'assistant_delta', turn, round: streamRound, kind: event.kind, text: event.text });
              break;
            case 'text-set':
              emit({ type: 'assistant_delta', turn, round: streamRound, kind: event.kind, text: event.text, replace: true });
              break;
            case 'approval':
            case 'tool':
              emit({
                type: 'step', turn, phase: event.phase === 'tool' ? 'started' : 'approval', callId: event.callId, title: event.title,
                server: serverName(event.serverId), tool: event.toolName,
              });
              break;
            case 'tool-output':
              emit({ type: 'step', turn, phase: 'output', callId: event.callId, text: event.text });
              break;
            case 'tool-done':
              emit({ type: 'step', turn, phase: 'done', callId: event.callId, ok: event.ok === true, ...(event.outcome ? { outcome: event.outcome } : {}) });
              break;
            case 'todos':
              emit({ type: 'step', turn, phase: 'todos', items: Array.isArray(event.items) ? event.items : [] });
              break;
            default:
              break;
          }
        },
        restore: repairNames.length ? replyNameRepair(repairNames) : null,
      });
      checkStopped();
      let result;
      try {
        result = await toolLoop.send(prepared.input, {
          permission,
          maxRounds: options.maxRounds || MAX_ROUNDS,
          compactTokens: compactTokensOf(settings()),
          autoCompact: settings()?.autoCompact !== false,
          source,
          folderName,
          onProgress: forward.push,
          hooks: hooks.count ? hooks : null,
          model,
          modelWritten: [...(Array.isArray(previousTodos) ? previousTodos.map((item) => item.content) : []), ...prepared.modelWritten],
          // The prompts given on the command line or through the SDK are the user's own writing.
          userWritten: messages.filter((message) => message.role === 'user' && typeof message.content === 'string').map((message) => message.content),
        });
      } finally {
        forward.close();
        addOns = source.inUse();
      }
      if (Array.isArray(result.todos)) previousTodos = result.todos;
      const metrics = createMetrics(result);
      const changes = recorder?.summary() || null;
      const answer = typeof result.text === 'string' ? result.text : '';
      const message = {
        type: 'result', turn, session: sessionId, subtype: 'success', text: answer,
        model: metrics?.model || result.model || model || config.model || '',
        usage: metrics?.usage || null,
        cost: costOf(metrics),
        changedFiles: changedFilesOf(changes),
        ...(changes ? { checkpoint: changes.id } : {}),
        steps: (steps.length ? steps.length : 0) + (Array.isArray(result.steps) ? result.steps.length : 0),
        durationMs: Math.max(0, now() - started),
        ...(permission === 'plan' ? { plan: true } : {}),
      };
      answered += 1;
      finished({ status: 'success', text: answer, metrics, changedFiles: message.changedFiles }, answer);
      report(message);
    } catch (error) {
      forward?.close();
      const metrics = createMetrics(error?.usageSnapshot);
      const changes = recorder?.summary() || null;
      failures += 1;
      if (tracked.stopped || error?.code === 'CANCELLED') {
        const message = {
          type: 'result', turn, session: sessionId, subtype: 'stopped', text: '',
          model: metrics?.model || model || config.model || '',
          usage: metrics?.usage || null,
          cost: costOf(metrics),
          changedFiles: changedFilesOf(changes),
          ...(changes ? { checkpoint: changes.id } : {}),
          durationMs: Math.max(0, now() - started),
        };
        finished({ status: 'stopped', metrics, changedFiles: message.changedFiles }, STOPPED_NOTE);
        report(message);
      } else {
        const { code, message } = publicError(error, 'PROVIDER_ERROR');
        finished({ status: 'error', code, metrics, changedFiles: changedFilesOf(changes) }, FAILED_NOTE);
        fail(code, message, turn);
      }
    } finally {
      closeSession(home);
      if (session) {
        closeSession(session);
        // A save that was finishing when the reply stopped completes (or stops before it
        // changes the file), so the list of changes is complete.
        let timer = null;
        await Promise.race([session.idle(), new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
        clearTimeout(timer);
      }
      turns.delete(requestId);
      if (current === tracked) current = null;
    }
  }

  function stopCurrent() {
    const tracked = current;
    if (!tracked) return false;
    tracked.stopped = true;
    tracked.hooks?.abort();
    toolLoop.cancel(tracked.requestId);
    return true;
  }

  // ---- Driving it ----
  const queue = [];
  let turnCount = 0;
  let inputEnded = false;
  let ending = false;
  let wake = null;
  const poke = () => { const resolve = wake; wake = null; resolve?.(); };
  const stopAll = () => {
    ending = true;
    queue.length = 0;
    approver.detach();
    stopCurrent();
    poke();
  };
  io.onStop?.(stopAll);
  // The process is about to exit at once (the stop deadline): end every command now, so nothing
  // is left running detached.
  io.onForceStop?.(() => {
    for (const session of [...sessions]) closeSession(session);
    jobs.stopAll();
  });

  emit({
    type: 'system', subtype: 'init', session: sessionId, cwd, product: options.product, mode, permission,
    model: model || config.model || '', mcp: Boolean(options.mcp && mcpManager), version: services.version || '',
  });

  if (options.inputFormat === 'stream-json') {
    approver.attend();
    if (options.prompt) queue.push(options.prompt);
    const stdin = io.stdin;
    const reader = createLineReader({
      onLine: (line) => {
        let message;
        try {
          message = parseInputMessage(line);
        } catch (error) {
          emit({ type: 'error', code: error.code || 'INVALID_MESSAGE', message: error.message });
          return;
        }
        if (message.type === 'user') {
          if (ending) return;
          if (queue.length >= MAX_QUEUED_TURNS) {
            emit({ type: 'error', code: 'TOO_MANY_TURNS', message: `At most ${MAX_QUEUED_TURNS} messages can wait.` });
            return;
          }
          queue.push(message.text);
          poke();
        } else if (message.type === 'approval_response') {
          if (!approver.respond(message.id, message.decision)) {
            emit({ type: 'error', code: 'UNKNOWN_APPROVAL', message: `No approval request "${message.id}" is waiting.` });
          }
        } else if (message.type === 'stop') {
          queue.length = 0;
          stopCurrent();
        }
      },
      onOverflow: () => emit({ type: 'error', code: 'INVALID_MESSAGE', message: 'A line was longer than 2 MB and was ignored.' }),
    });
    const ended = () => {
      if (inputEnded) return;
      inputEnded = true;
      reader.end();
      // Nobody is left to answer: approvals now are unattended.
      approver.detach();
      poke();
    };
    if (stdin) {
      stdin.on('data', (chunk) => reader.push(chunk));
      stdin.on('end', ended);
      stdin.on('close', ended);
      stdin.on('error', ended);
      stdin.resume?.();
    } else {
      ended();
    }
  } else {
    let prompt = options.prompt;
    if (!prompt && io.stdin && !io.stdin.isTTY) {
      const chunks = [];
      let size = 0;
      for await (const chunk of io.stdin) {
        size += chunk.length;
        if (size > MAX_TURN_BYTES) break;
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      if (size > MAX_TURN_BYTES) {
        fail('INVALID_ARGUMENTS', 'The prompt on stdin is larger than 1 MB.');
        finishOutput();
        jobs.stopAll();
        return 1;
      }
      prompt = Buffer.concat(chunks).toString('utf8');
    }
    if (!prompt || !prompt.trim()) {
      fail('NO_PROMPT', 'Give the prompt with -p "…" or on stdin.');
      finishOutput();
      jobs.stopAll();
      return 1;
    }
    queue.push(prompt);
    inputEnded = true;
  }

  try {
    for (;;) {
      if (queue.length && !ending) {
        // A slow reader catches up before the next reply starts; one that takes nothing for a
        // long time (or is gone) ends the run.
        if (!(await writer.flush(flushOptions))) {
          readerLost = true;
          break;
        }
        turnCount += 1;
        await runTurn(queue.shift(), turnCount);
        continue;
      }
      if (ending || inputEnded) break;
      await new Promise((resolve) => { wake = resolve; });
    }
  } finally {
    approver.detach();
    for (const session of [...sessions]) closeSession(session);
    jobs.stopAll();
  }
  // Everything still waiting goes out. A live reader is waited for as long as it makes progress;
  // one that took nothing for IDLE_READER_MS, or closed stdout, loses what waits, and then the run
  // never counts as a success. Whatever still waits is handed to stdout before the exit.
  if (!readerLost && !(await writer.flush(flushOptions))) readerLost = true;
  writer.handOver();
  if (!turnCount) {
    if (!ending && !readerLost) fail('NO_PROMPT', 'No message arrived on stdin.');
    finishOutput();
    return 1;
  }
  finishOutput();
  return failures === 0 && answered > 0 && !ending && !readerLost ? 0 : 1;
}

// ---- Start-up from main.js ------------------------------------------------------------------

/**
 * Arms the exit deadline after Stop: once, after `ms`, the commands still running are ended
 * (`forceStop`) and then the process exits.
 */
function createStopDeadline({ forceStop, exit, ms = STOP_DEADLINE_MS, setTimer = setTimeout }) {
  let armed = false;
  return () => {
    if (armed) return;
    armed = true;
    const timer = setTimer(() => {
      forceStop();
      exit(1);
    }, ms);
    timer?.unref?.();
  };
}

/**
 * The io runHeadless gets in the real process: stdout with backpressure, and a reader that went
 * away ('error' such as EPIPE, or 'close') abandons the writer and stops the conversation.
 * `stop()` is what a signal runs; `running()` says whether a conversation registered one.
 */
function createProcessIo({ stdout, stderr, stdin }) {
  let stopHandler = null;
  let brokenHandler = null;
  let forceHandler = null;
  let broken = false;
  const onBroken = () => {
    if (broken) return;
    broken = true;
    brokenHandler?.();
    stopHandler?.();
  };
  stdout.on?.('error', onBroken);
  stdout.on?.('close', onBroken);
  return {
    io: {
      write: (text) => (broken ? false : stdout.write(text)),
      onDrain: (resume) => stdout.once('drain', resume),
      onBroken: (handler) => { brokenHandler = handler; if (broken) handler(); },
      writeError: (text) => stderr.write(text),
      stdin,
      onStop: (handler) => { stopHandler = handler; },
      onForceStop: (handler) => { forceHandler = handler; },
    },
    stop: () => stopHandler?.(),
    forceStop: () => { try { forceHandler?.(); } catch { /* exiting anyway */ } },
    running: () => Boolean(stopHandler),
  };
}

/**
 * Called by main.js instead of building the app when the process was started with --headless.
 * Builds only what one conversation needs, read-only over the app's data, runs it and exits.
 */
function startHeadless({ electron, argv = process.argv, shellPathReady = Promise.resolve(), stdout = process.stdout, stderr = process.stderr, stdin = process.stdin } = {}) {
  const { app } = electron;
  const exitWith = (code) => {
    // Flushed first: a pipe on macOS is written asynchronously.
    let done = false;
    const exit = () => { if (!done) { done = true; app.exit(code); } };
    try { stdout.write('', () => stderr.write('', exit)); } catch { exit(); }
    setTimeout(exit, 2000);
  };
  try { app.dock?.hide?.(); } catch { /* not macOS */ }
  // A PDF is printed by a hidden page: closing it must not end the run (Electron's default).
  app.on?.('window-all-closed', () => {});
  let options;
  try {
    options = parseHeadlessArgs(argv);
  } catch (error) {
    stderr.write(`Error: ${error.message}\n`);
    app.whenReady().then(() => exitWith(1), () => exitWith(1));
    return;
  }
  if (options.help) {
    stdout.write(`${HELP}\n`);
    app.whenReady().then(() => exitWith(0), () => exitWith(0));
    return;
  }
  const userData = app.getPath('userData');
  // Chromium's own storage (cookies, caches) apart from the window's, which may be open.
  try { app.setPath('sessionData', path.join(userData, HEADLESS_DIR, 'chromium')); } catch { /* older Electron */ }

  const processIo = createProcessIo({ stdout, stderr, stdin });
  let firstStop = 0;
  // After Stop the process ends within STOP_DEADLINE_MS, whatever still holds the run.
  const stopDeadline = createStopDeadline({ forceStop: processIo.forceStop, exit: (code) => app.exit(code) });
  // Ctrl+C is Stop. One Ctrl+C may arrive twice (Node's handler and Chromium's shutdown, which
  // asks the app to quit): what comes within a second counts once. A later one does not wait
  // for the reply to wind down.
  const onSignal = () => {
    const at = Date.now();
    // Nothing runs yet: nothing to wind down.
    if (!processIo.running()) { app.exit(1); return; }
    if (!firstStop) {
      firstStop = at;
      stopDeadline();
      processIo.stop();
    } else if (at - firstStop > 1000) {
      app.exit(1);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  // A quit (Chromium's answer to SIGINT/SIGTERM, Cmd+Q is impossible without a window) is a Stop
  // too: the conversation ends with its stopped result, and app.exit() below skips this event.
  app.on('before-quit', (event) => {
    event.preventDefault();
    onSignal();
  });
  // The reader closed our stdout (createProcessIo): nobody to answer to; exit in time too.
  stdout.on?.('error', stopDeadline);
  stdout.on?.('close', stopDeadline);

  app.whenReady().then(async () => {
    try { app.setActivationPolicy?.('prohibited'); } catch { /* not macOS */ }
    try { app.dock?.hide?.(); } catch { /* not macOS */ }
    const { createProvider } = require('./provider.cjs');
    const { createMcpManager } = require('./mcp.cjs');
    const keyFile = path.join(userData, 'secrets.key');
    let store;
    try {
      store = createReadOnlyStore(path.join(userData, STATE_FILE_NAME));
    } catch (error) {
      const message = { type: 'error', fatal: true, code: 'STATE_UNREADABLE', message: `The app's saved settings could not be read: ${error.message}` };
      if (options.outputFormat === 'text') stderr.write(`Error: ${message.message}\n`);
      else stdout.write(encodeMessage(message));
      exitWith(1);
      return;
    }
    const secrets = readOnlySecrets(keyFile);
    const provider = createProvider({ store, safeStorage: secrets, approve: async () => false });
    const mcp = options.mcp ? createMcpManager({ store, safeStorage: secrets, clientInfo: { name: 'ScaleMax', version: app.getVersion() } }) : null;
    let code = 1;
    try {
      code = await runHeadless({
        options,
        services: {
          provider, mcp, store, userData, version: app.getVersion(), shellPathReady,
          clipboard: electron.clipboard, shell: electron.shell,
          renderPdf: electron.BrowserWindow && electron.session
            ? require('./documents/pdf-window.cjs').createPdfRenderer({ BrowserWindow: electron.BrowserWindow, session: electron.session }) : undefined,
        },
        io: processIo.io,
      });
    } catch (error) {
      stderr.write(`Error: ${publicError(error).message}\n`);
      code = 1;
    }
    if (mcp) {
      let timer = null;
      await Promise.race([mcp.closeAll().catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, 3500); })]);
      clearTimeout(timer);
    }
    exitWith(code);
  }).catch((error) => {
    stderr.write(`Error: ${publicError(error).message}\n`);
    exitWith(1);
  });
}

module.exports = {
  runHeadless, startHeadless, encodeMessage, createLineReader, parseInputMessage, createReadOnlyStore, readOnlySecrets,
  createApprover, createMessageWriter, createProcessIo, createStopDeadline, guardAppData, comparablePath, HeadlessError, HEADLESS_DIR, APPROVAL_TIMEOUT_MS,
};
