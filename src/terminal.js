/**
 * The side panel's Terminal: one command at a time in the folder of the chat on screen, shown the way
 * a terminal shows it. Each run is echoed as a prompt line ("$ npm test"), its output is appended
 * below the earlier runs, and it ends with a line saying how it ended and how long it took
 * ("Exit code 1 · 0.8 s"). The panel follows the end of the output while the user is reading
 * there, ↑ / ↓ recall earlier commands, and Clear (or Ctrl+L) empties the panel.
 *
 * Output and command history belong to a chat and its folder and last for the app session
 * (showTerminal, called as the chat or its folder changes). A command goes on while another chat is on
 * screen, and is there again with its output: only Stop ends it, or deleting its chat (stopTerminal),
 * or leaving the app, which asks first (runningCommands). A chat whose folder is not there runs
 * nothing: a line says why and offers the way out. Main checks the folder again for each command
 * (lib/chat-folders.cjs). Output is always written with textContent, never as HTML.
 */
import { folderState, folderWords, placeOf, takeWayOut } from './chat-folder.mjs';

const $ = (selector) => document.querySelector(selector);

// Per chat: the runs kept on screen and the commands kept for ↑ / ↓.
const MAX_RUNS = 100;
const MAX_CHARS = 1_000_000;
const MAX_HISTORY = 200;
// Within this many pixels of the end counts as "at the end": the panel keeps following it.
const FOLLOW_SLACK = 24;
const TRIMMED_NOTE = 'Earlier output was removed to keep the terminal fast.';

/** A run's duration as the result line shows it: "320 ms", "1.2 s", "2 min 5 s". */
export function formatDuration(ms) {
  const value = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  const seconds = Math.round(value / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/**
 * Command history with a shell's ↑ / ↓: previous(draft) steps back (the first step keeps what
 * was being typed), next() steps forward and past the newest gives the draft back. Null means
 * there is nowhere to go.
 */
export function createHistory(limit = MAX_HISTORY) {
  const entries = [];
  let index = -1;
  let draft = '';
  return {
    entries,
    push(command) {
      if (command && entries[entries.length - 1] !== command) entries.push(command);
      if (entries.length > limit) entries.splice(0, entries.length - limit);
      index = -1;
      draft = '';
    },
    previous(current = '') {
      if (!entries.length) return null;
      if (index === -1) {
        draft = current;
        index = entries.length - 1;
      } else if (index > 0) {
        index -= 1;
      } else {
        return null;
      }
      return entries[index];
    },
    next() {
      if (index === -1) return null;
      if (index < entries.length - 1) {
        index += 1;
        return entries[index];
      }
      index = -1;
      return draft;
    },
    reset() {
      index = -1;
      draft = '';
    },
  };
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

// The panel once bound: its elements, the sessions (one a chat and folder) and the one on screen.
const term = { output: null, input: null, form: null, run: null, stop: null, clear: null, sessions: new Map(), shown: null, count: 0 };

function sessionFor({ folder, chat }) {
  const key = `${chat}\n${folder}`;
  if (!term.sessions.has(key)) {
    // draft: what stands in the command field; running: the id of the command under way, or ''.
    term.sessions.set(key, { chat, folder, node: element('span', 'ws-term-session'), history: createHistory(), chars: 0, draft: '', running: '' });
  }
  return term.sessions.get(key);
}
// The shown session goes into the output only while it has something, so the placeholder
// (#terminal-output:empty) shows for a chat that ran nothing yet.
function attach(session) {
  if (!term.output || term.shown !== session) return;
  if (session.node.childNodes.length) {
    if (session.node.parentNode !== term.output) term.output.replaceChildren(session.node);
  } else {
    term.output.replaceChildren();
  }
}

// Run and Clear, or Stop, for the session on screen.
function drawButtons() {
  const running = Boolean(term.shown?.running);
  const off = !term.shown?.folder;
  if (term.run) {
    term.run.disabled = running || off;
    term.run.hidden = running;
  }
  if (term.stop) term.stop.hidden = !running;
  if (term.clear) term.clear.hidden = off || !term.shown.node.childNodes.length;
}

/** Shows the Terminal of the chat on screen: its runs, its ↑ / ↓ history and what was being typed. */
export function showTerminal(app) {
  if (!term.output) return;
  // Not the chat's own folder: nothing of another one, and nothing can be run.
  const open = folderState(app) === 'open';
  const place = placeOf(app);
  const session = sessionFor(open ? place : { folder: '', chat: '' });
  if (term.shown !== session) {
    if (term.shown && term.input) term.shown.draft = term.input.value;
    term.shown = session;
    if (term.input) term.input.value = session.draft;
    attach(session);
    toEnd(term.output);
  }
  if (term.input) {
    term.input.disabled = !open;
    term.input.placeholder = open ? `Run a command in ${app.folderLabel?.(place.folder) || place.folder.split(/[\\/]/).filter(Boolean).pop() || place.folder}` : '';
  }
  // Where nothing can be run: why, and the way out, in the output's place.
  const words = folderWords(app);
  const line = $('#terminal-none');
  if (line) {
    line.hidden = !words.text;
    const [text, button] = line.children;
    text.textContent = words.text;
    button.textContent = words.label;
    button.dataset.wayOut = words.action;
  }
  if (term.form) term.form.hidden = !open;
  term.output.hidden = Boolean(words.text);
  drawButtons();
}

/** The commands under way, in every chat: [{ id, chat, folder }]. */
export function runningCommands() {
  return [...term.sessions.values()].filter((session) => session.running).map(({ running, chat, folder }) => ({ id: running, chat, folder }));
}

/** A chat is deleted: its command stops, and its Terminal goes with it. */
export function stopTerminal(chat) {
  for (const [key, session] of [...term.sessions]) {
    if (session.chat !== chat || !chat) continue;
    if (session.running) void window.scalemaxAPI?.workspace?.cancel?.({ id: session.running });
    if (session !== term.shown) term.sessions.delete(key);
  }
}

function atEnd(output) {
  return output.scrollHeight - output.scrollTop - output.clientHeight <= FOLLOW_SLACK;
}
function toEnd(output) {
  output.scrollTop = output.scrollHeight;
}

function runs(session) {
  return [...session.node.children].filter((node) => node.classList.contains('ws-term-run'));
}
// Older runs go once a folder holds too many or too much text; the newest always stays.
function trim(session) {
  let list = runs(session);
  let trimmed = false;
  while (list.length > 1 && (list.length > MAX_RUNS || session.chars > MAX_CHARS)) {
    const oldest = list.shift();
    session.chars -= Number(oldest.dataset.chars) || 0;
    oldest.remove();
    trimmed = true;
  }
  if (trimmed && !session.node.querySelector('.ws-term-note')) {
    session.node.insertBefore(element('span', 'ws-term-note', TRIMMED_NOTE), session.node.firstChild);
  }
}

// Clear (button or Ctrl+L): the shown chat's finished runs go; a run still going stays, so its
// result appears when it ends. History stays.
function clearShown() {
  const session = term.shown;
  if (!session) return;
  for (const node of [...session.node.children]) {
    if (node.classList.contains('ws-term-run') && node.classList.contains('is-running')) continue;
    session.chars -= Number(node.dataset?.chars) || 0;
    node.remove();
  }
  if (session.chars < 0) session.chars = 0;
  attach(session);
  drawButtons();
}

// A trimmed copy of a stream: one final line break dropped, so blocks don't leave blank lines.
function streamText(text) {
  const value = typeof text === 'string' ? text : '';
  return value.endsWith('\n') ? value.slice(0, -1) : value;
}

function finishRun(session, block, { stdout = '', stderr = '', line, kind }) {
  const output = term.output;
  const shown = term.shown === session && output;
  const follow = shown && atEnd(output);
  block.querySelector('.ws-term-status')?.remove();
  block.classList.remove('is-running');
  let chars = 0;
  const out = streamText(stdout);
  const err = streamText(stderr);
  if (out) { block.append(element('span', 'ws-term-out', out)); chars += out.length; }
  if (err) { block.append(element('span', 'ws-term-err', err)); chars += err.length; }
  block.append(element('span', `ws-term-result is-${kind}`, line));
  block.dataset.chars = String(chars);
  session.chars += chars;
  trim(session);
  attach(session);
  if (follow) toEnd(output);
}

// How a command ended, as the run's last line says it.
function outcomeOf(result, took) {
  if (!result?.ok) {
    const message = result?.error?.message || 'Command failed';
    return { line: `${message} · ${took}`, kind: result?.error?.code === 'COMMAND_CANCELLED' ? 'stopped' : 'failed' };
  }
  const { stdout, stderr, exitCode, ended } = result.data || {};
  // Stopped, or ran into a limit: what it had printed stays.
  if (ended) return { stdout, stderr, line: `${ended.code === 'COMMAND_CANCELLED' ? 'Stopped' : ended.message} · ${took}`, kind: ended.code === 'COMMAND_CANCELLED' ? 'stopped' : 'failed' };
  const code = Number.isInteger(exitCode) ? exitCode : null;
  return { stdout, stderr, line: code === null ? `Stopped · ${took}` : `Exit code ${code} · ${took}`, kind: code === null ? 'stopped' : code === 0 ? 'ok' : 'failed' };
}

/**
 * Wires the Terminal panel to the workspace bridge.
 * @param {{showToast: (message: string) => void, workspace: {root: string}, currentTaskId?: string, refreshWorkspace?: () => void}} app
 */
export function bindTerminal(app) {
  const form = $('#terminal-form');
  const input = $('#terminal-command');
  const runButton = $('#terminal-run');
  const stopButton = $('#terminal-cancel');
  const output = $('#terminal-output');
  if (!form || !input || !runButton || !stopButton || !output) return;
  Object.assign(term, { output, input, form, run: runButton, stop: stopButton, shown: null });

  // Clear sits with Run and Stop (built here, so the page's markup stays as it is).
  let clearButton = $('#terminal-clear');
  if (!clearButton) {
    clearButton = element('button', 'button secondary compact', 'Clear');
    clearButton.id = 'terminal-clear';
    clearButton.type = 'button';
    clearButton.title = 'Clear the output (Ctrl+L)';
    stopButton.after(clearButton);
  }
  term.clear = clearButton;
  showTerminal(app);

  const bridge = () => window.scalemaxAPI?.workspace || null;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    // Whose Terminal this is now, not whose it was as the page was last drawn.
    showTerminal(app);
    const session = term.shown;
    const command = input.value.trim();
    // (While one runs its Stop stands here; without a folder there is no field.)
    if (session.running || !session.folder) return;
    if (!command) {
      app.showToast('Type a command first');
      input.focus();
      return;
    }
    const workspace = bridge();
    if (!workspace?.run) { app.showToast('Commands require the desktop app'); return; }

    session.history.push(command);
    input.value = '';
    session.draft = '';

    const block = element('span', 'ws-term-run is-running');
    const prompt = element('span', 'ws-term-cmd');
    const sign = element('span', 'ws-term-prompt', '$ ');
    sign.setAttribute('aria-hidden', 'true');
    prompt.append(sign, document.createTextNode(command));
    block.append(prompt, element('span', 'ws-term-status', 'Running…'));
    session.node.append(block);
    attach(session);
    // A new command: the panel goes to its end, as a terminal does.
    toEnd(output);

    term.count += 1;
    session.running = `term-${Date.now().toString(36)}-${term.count}`;
    drawButtons();
    const started = now();
    let outcome;
    try {
      outcome = outcomeOf(await workspace.run({ command, id: session.running, folder: session.folder, chat: session.chat }), formatDuration(now() - started));
    } catch (error) {
      outcome = { line: `${error?.message || 'Command failed'} · ${formatDuration(now() - started)}`, kind: 'failed' };
    } finally {
      session.running = '';
    }
    finishRun(session, block, outcome);
    if (term.shown === session) drawButtons();
    // It may have changed any file: the list, the open files and Git follow.
    if (app.workspace?.root === session.folder) app.folderChanged?.();
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'l' || event.key === 'L')) {
      event.preventDefault();
      clearShown();
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const history = term.shown?.history;
    if (!history) return;
    const value = event.key === 'ArrowUp' ? history.previous(input.value) : history.next();
    event.preventDefault();
    if (value === null) return;
    input.value = value;
    input.setSelectionRange?.(value.length, value.length);
  });
  // Typing something new starts from the newest command again.
  input.addEventListener('input', () => term.shown?.history.reset());

  output.addEventListener('keydown', (event) => {
    if (event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'l' || event.key === 'L')) {
      event.preventDefault();
      clearShown();
    }
  });

  clearButton.addEventListener('click', () => clearShown());
  $('#terminal-none')?.querySelector?.('button')?.addEventListener('click', (event) => void takeWayOut(app, event.currentTarget.dataset.wayOut));

  stopButton.addEventListener('click', async (event) => {
    event.preventDefault();
    const workspace = bridge();
    const id = term.shown?.running;
    if (!id || !workspace?.cancel) return;
    const result = await workspace.cancel({ id });
    if (!result?.ok) app.showToast(result?.error?.message || 'The command could not be stopped. Try again.');
  });
}
