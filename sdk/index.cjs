'use strict';
// @scalemax/ide-sdk: drive ScaleMax IDE from a program. query() starts the installed app with
// --headless (no window), speaks its line protocol (one JSON object per line, see README.md)
// and gives back what it says as an async iterator. No dependencies.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PRODUCTS = ['code', 'cowork'];
const PERMISSIONS = ['plan', 'basic', 'bypass'];
const DECISIONS = ['once', 'request', 'deny'];
const APP_NAME = 'ScaleMax IDE';
// How long a stopped run may take to wind down before it is ended by force.
const STOP_GRACE_MS = 5000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL_BYTES = 4096;

class ScaleMaxIdeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ScaleMaxIdeError';
    this.code = code;
  }
}

function isFile(file, exists) {
  try { return exists(file); } catch { return false; }
}

/** The executable inside a macOS .app bundle, or the path as given. */
function appExecutable(target, platform) {
  if (platform === 'darwin' && /\.app\/?$/.test(target)) {
    return path.join(target, 'Contents', 'MacOS', APP_NAME);
  }
  return target;
}

/** Where ScaleMax IDE is usually installed on this platform, in the order they are tried. */
function appCandidates({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'darwin') {
    return [
      path.join('/Applications', `${APP_NAME}.app`, 'Contents', 'MacOS', APP_NAME),
      path.join(home, 'Applications', `${APP_NAME}.app`, 'Contents', 'MacOS', APP_NAME),
    ];
  }
  if (platform === 'win32') {
    const win = path.win32;
    const list = [];
    // The per-user installer (electron-builder NSIS, oneClick) installs here.
    if (env.LOCALAPPDATA) list.push(win.join(env.LOCALAPPDATA, 'Programs', 'scalemax-ide', `${APP_NAME}.exe`));
    if (env.ProgramFiles || env.PROGRAMFILES) list.push(win.join(env.ProgramFiles || env.PROGRAMFILES, APP_NAME, `${APP_NAME}.exe`));
    return list;
  }
  return ['/opt/ScaleMax IDE/scalemax-ide', '/usr/local/bin/scalemax-ide', '/usr/bin/scalemax-ide'];
}

/**
 * The app to start: `appPath`, else SCALEMAX_IDE_PATH, else the first installed copy found.
 * Returns the path, or null when none is found.
 */
function findApp({ appPath, env = process.env, platform = process.platform, home = os.homedir(), exists = fs.existsSync } = {}) {
  const given = appPath || env.SCALEMAX_IDE_PATH;
  if (given) return appExecutable(String(given), platform);
  for (const candidate of appCandidates({ platform, env, home })) {
    if (isFile(candidate, exists)) return candidate;
  }
  return null;
}

/** The command and arguments that start `app` (a .js/.cjs/.mjs file runs with this Node). */
function launchCommand(app) {
  if (/\.(c|m)?js$/i.test(app)) return { command: process.execPath, args: [app] };
  return { command: app, args: [] };
}

function decisionOf(answer) {
  if (answer === true) return 'once';
  if (answer === false || answer === undefined || answer === null) return 'deny';
  if (typeof answer === 'string' && DECISIONS.includes(answer)) return answer;
  if (answer && typeof answer === 'object' && DECISIONS.includes(answer.decision)) return answer.decision;
  return 'deny';
}

function isAsyncIterable(value) {
  return Boolean(value) && (typeof value[Symbol.asyncIterator] === 'function' || typeof value[Symbol.iterator] === 'function') && typeof value !== 'string';
}

function checkOptions(options) {
  if (!options || typeof options !== 'object') throw new TypeError('query() needs an options object.');
  const { prompt, product = 'code', permission = 'basic', maxRounds, onApproval } = options;
  if (typeof prompt === 'string') {
    if (!prompt.trim()) throw new TypeError('prompt must not be empty.');
  } else if (!isAsyncIterable(prompt)) {
    throw new TypeError('prompt must be a string or an (async) iterable of messages.');
  }
  if (!PRODUCTS.includes(product)) throw new TypeError(`product must be one of: ${PRODUCTS.join(', ')}.`);
  if (!PERMISSIONS.includes(permission)) throw new TypeError(`permission must be one of: ${PERMISSIONS.join(', ')}.`);
  if (permission === 'bypass' && options.allowBypass !== true) {
    throw new TypeError('permission "bypass" runs every tool without asking; pass allowBypass: true to confirm.');
  }
  if (maxRounds !== undefined && (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 64)) {
    throw new TypeError('maxRounds must be a whole number from 1 to 64.');
  }
  if (onApproval !== undefined && typeof onApproval !== 'function') throw new TypeError('onApproval must be a function.');
  if (options.cwd !== undefined && typeof options.cwd !== 'string') throw new TypeError('cwd must be a folder path.');
  if (options.model !== undefined && (typeof options.model !== 'string' || !options.model.trim())) throw new TypeError('model must be a model id.');
}

/** The app's command line for these options. */
function headlessArgs(options, interactive) {
  const args = ['--headless', '--output-format', 'stream-json', '--input-format', interactive ? 'stream-json' : 'text'];
  args.push('--cwd', path.resolve(options.cwd || process.cwd()));
  args.push('--product', options.product || 'code', '--permission', options.permission || 'basic');
  if (options.permission === 'bypass') args.push('--allow-bypass');
  if (options.model) args.push('--model', options.model.trim());
  if (options.maxRounds !== undefined) args.push('--max-rounds', String(options.maxRounds));
  if (options.mcp === false) args.push('--no-mcp');
  if (typeof options.prompt === 'string') args.push('--print', options.prompt);
  return args;
}

/**
 * Runs one conversation in ScaleMax IDE without its window.
 * @returns an async iterator of the app's messages (system, assistant_delta, step,
 *   approval_request, result, error), which also has stop().
 */
function query(options) {
  checkOptions(options);
  const { prompt, onApproval, signal } = options;
  const single = typeof prompt === 'string';
  // Approvals and further turns need the app's stdin; without them a call that needs approval is
  // denied as unattended by the app itself.
  const interactive = Boolean(onApproval) || !single;

  const buffered = [];
  const waiting = [];
  let finished = false;
  let failure = null;
  let child = null;
  let started = false;
  let stdinOpen = false;
  let stopTimer = null;
  let sawEnd = false;
  let stderrTail = '';

  const deliver = (message) => {
    if (finished) return;
    const next = waiting.shift();
    if (next) next.resolve({ value: message, done: false });
    else buffered.push(message);
  };
  const finish = (error = null) => {
    if (finished) return;
    finished = true;
    failure = error;
    // stopTimer is left alone: a run stopped by return() must still be ended by force if it
    // does not wind down (it is cleared when the app's process closes).
    signal?.removeEventListener?.('abort', onAbort);
    for (const next of waiting.splice(0)) {
      if (error && !buffered.length) next.reject(error);
      else next.resolve({ value: undefined, done: true });
    }
  };
  const send = (message) => {
    if (!stdinOpen || !child?.stdin) return;
    try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* the app is gone */ }
  };
  const closeInput = () => {
    if (!stdinOpen) return;
    stdinOpen = false;
    try { child.stdin.end(); } catch { /* already closed */ }
  };
  function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (stdinOpen) {
      send({ type: 'stop' });
      closeInput();
    } else {
      // The app treats SIGINT as Stop (on Windows this ends the process at once).
      try { child.kill('SIGINT'); } catch { /* gone */ }
    }
    if (!stopTimer) {
      stopTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, STOP_GRACE_MS);
      stopTimer.unref?.();
    }
  }
  function onAbort() { stop(); }

  async function answer(request) {
    let decision = 'deny';
    try {
      decision = decisionOf(await onApproval(request));
    } catch {
      decision = 'deny';
    }
    send({ type: 'approval_response', id: request.id, decision });
  }

  function onMessage(message) {
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
    if (message.type === 'approval_request' && onApproval) void answer(message);
    deliver(message);
    // One prompt: once its turn has ended there is nothing more to say.
    if (single && (message.type === 'result' || (message.type === 'error' && message.turn !== undefined))) closeInput();
    const ends = message.type === 'result' || (message.type === 'error' && (message.turn !== undefined || message.fatal === true));
    // A turn's end, or the run's (fatal). An error with neither (a line the app could not read, an unknown approval
    // id) ends nothing, so an exit after it still reports APP_EXITED.
    if (ends) sawEnd = true;
  }

  async function feed() {
    try {
      for await (const item of prompt) {
        if (!stdinOpen) break;
        const text = typeof item === 'string' ? item : item && typeof item === 'object' ? (item.text ?? item.content) : undefined;
        if (typeof text !== 'string' || !text.trim()) continue;
        send({ type: 'user', text });
      }
    } catch { /* the caller's iterable failed: no more turns */ }
    closeInput();
  }

  function start() {
    if (started) return;
    started = true;
    if (signal?.aborted) {
      finish(new ScaleMaxIdeError('ABORTED', 'The query was aborted before it started.'));
      return;
    }
    const app = findApp({ appPath: options.appPath, env: { ...process.env, ...(options.env || {}) } });
    if (!app) {
      finish(new ScaleMaxIdeError('APP_NOT_FOUND', 'ScaleMax IDE was not found. Install it, or set SCALEMAX_IDE_PATH to the app.'));
      return;
    }
    const { command, args } = launchCommand(app);
    const env = { ...process.env, ...(options.env || {}) };
    // The app must start as the app, not as plain Node.
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      child = spawn(command, [...args, ...headlessArgs(options, interactive)], {
        stdio: [interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        env,
      });
    } catch (error) {
      finish(new ScaleMaxIdeError('APP_START_FAILED', `ScaleMax IDE could not be started: ${error.message}`));
      return;
    }
    stdinOpen = interactive;
    child.stdin?.on('error', () => { stdinOpen = false; });
    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      pending += chunk;
      let index = pending.indexOf('\n');
      while (index !== -1) {
        const line = pending.slice(0, index).trim();
        pending = pending.slice(index + 1);
        if (line) {
          try { onMessage(JSON.parse(line)); } catch { /* not a protocol line */ }
        }
        index = pending.indexOf('\n');
      }
      if (pending.length > MAX_LINE_BYTES) pending = '';
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.on('error', (error) => {
      finish(new ScaleMaxIdeError('APP_START_FAILED', `ScaleMax IDE could not be started: ${error.message}`));
    });
    child.on('close', (code, closeSignal) => {
      clearTimeout(stopTimer);
      if (pending.trim()) {
        try { onMessage(JSON.parse(pending.trim())); } catch { /* not a protocol line */ }
      }
      if (!sawEnd && code !== 0) {
        deliver({
          type: 'error', code: 'APP_EXITED',
          message: `ScaleMax IDE ended (${closeSignal || `exit code ${code}`}) without an answer.${stderrTail.trim() ? ` ${stderrTail.trim().split('\n').slice(-3).join(' ')}` : ''}`,
        });
      }
      finish();
    });
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (!single) void feed();
  }

  const iterator = {
    next() {
      start();
      if (buffered.length) return Promise.resolve({ value: buffered.shift(), done: false });
      if (finished) {
        if (failure) {
          const error = failure;
          failure = null;
          return Promise.reject(error);
        }
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    async return(value) {
      // The caller stopped reading: the conversation stops too.
      stop();
      buffered.length = 0;
      finish();
      return { value, done: true };
    },
    stop,
    [Symbol.asyncIterator]() { return this; },
  };
  return iterator;
}

module.exports = { query, findApp, appCandidates, headlessArgs, ScaleMaxIdeError };
