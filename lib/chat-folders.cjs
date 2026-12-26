'use strict';

/**
 * Whose folder a request of the window works in. The side panel (Files, the editor, Changes,
 * Terminal, specs) and the message box's @ list belong to the chat on screen, so every request names
 * its folder and its chat, and it is checked here, where the work is done, not only in the window:
 *
 *   - a request that names no folder does nothing;
 *   - a chat that has messages works in its own saved folder and in no other one, whatever the
 *     request says; one that never had a folder does nothing until it was given one;
 *   - the folder must be one the user opened (`requireOpened`), and still be there.
 *
 * Each folder has a session of its own (lib/workspace.cjs), so no request ever acts on "the folder
 * that happens to be open", and looking at another chat disturbs none that is under way. A Terminal
 * command has a session to itself: it ends by itself, by its own Stop, with its chat or with the
 * window, never because another chat was opened, it takes long or it prints a lot. What it prints is
 * told while it runs. One that ends and leaves something of it at work (`server > log &`) is answered,
 * and what it left can be stopped, and ends with the chat and the window, like the command itself. No
 * Electron here (test/chat-folders.test.cjs).
 */

const path = require('node:path');
const { folderMissing, samePath } = require('./workspace.cjs');

const MAX_SESSIONS = 12;
// What is kept of a command's output (characters, the newest ones), and what is told of it at once: one
// that prints without end must not keep the window busy with drawing it. A line is drawn on its own,
// however short it is: each counts as so many characters more.
const MAX_PRINTED = 200_000;
const LINE = 16;
const MAX_TOLD = 16_000;
// In so many pieces at most (a new one with each change between stdout and stderr): each is drawn.
const MAX_PIECES = 2000;
const MAX_PIECES_TOLD = 500;
const TELL_EVERY_MS = 100;
// How often it is looked whether what a command left behind is still at work.
const BEHIND_EVERY_MS = 1000;
const GONE = new Set(['ENOENT', 'ENOTDIR', 'NOT_DIRECTORY', 'FOLDER_MISSING']);

const fail = (code, message) => Object.assign(new Error(message), { code });
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nameOf = (folder) => path.basename(folder) || folder;

/** What a request says about its place: { folder, chat }, both non-empty text, or a refusal. */
function placeOf(input) {
  const folder = isRecord(input) ? input.folder : undefined;
  const chat = isRecord(input) ? input.chat ?? input.taskId : undefined;
  if (folder === undefined || folder === null || folder === '') throw fail('NO_FOLDER', 'Choose a folder for this chat first.');
  if (typeof folder !== 'string' || folder.length > 4096 || !path.isAbsolute(folder)) throw fail('INVALID_FOLDER', "The chat's folder must be an absolute path.");
  if (typeof chat !== 'string' || !chat || chat.length > 200) throw fail('INVALID_CHAT', 'That chat is not valid.');
  return { folder, chat };
}

function weigh(text) {
  let size = text.length;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) size += LINE;
  return size;
}

/** What a command prints, in the order it came: `list` [['out' | 'err', text], …], at most about `most` characters in `pieces`. */
function createPrinted(most, pieces) {
  const printed = { list: [], size: 0, cut: false };
  printed.add = (text, stream) => {
    const { list } = printed;
    const last = list.at(-1);
    if (last?.[0] === stream) last[1] += text;
    else list.push([stream, text]);
    printed.size += weigh(text);
    // (A quarter more at first, so that not every new line moves all the others.)
    if (printed.size <= most * 1.25 && list.length <= pieces * 1.25) return;
    printed.cut = true;
    let gone = 0;
    while (printed.size > most || list.length - gone > pieces) {
      const first = list[gone];
      const weight = weigh(first[1]);
      let over = list.length - gone > pieces ? first[1].length : Math.ceil(first[1].length * Math.min(1, (printed.size - most) / weight));
      // (Not in the middle of a line.)
      const end = first[1].indexOf('\n', over);
      if (end >= 0 && end - over < 1000) over = end + 1;
      first[1] = first[1].slice(over);
      printed.size -= weight - weigh(first[1]);
      if (!first[1]) gone += 1;
    }
    list.splice(0, gone);
  };
  return printed;
}

/**
 * @param {{
 *   chats: () => Array<object>, requireOpened: (folder: string) => void,
 *   createSession: () => object, createFinder?: (session: object) => object, platform?: string, ready?: Promise<*>,
 * }} options `chats` are the saved chats; `requireOpened` throws for a folder the user never opened;
 *   `ready`: what a command waits for before it starts.
 */
function createChatFolders({ chats, requireOpened, createSession, createFinder = null, platform = process.platform, ready = null }) {
  // Folder -> { session, finder, opening }; the one used last stands last.
  const open = new Map();
  // Terminal commands under way: id -> { chat, folder, owner, session, behind, ended }. behind: what one that
  // has ended left at work; ended: settles once nothing of it is left.
  const runs = new Map();

  const same = (a, b) => samePath(a, b, platform);
  const chatOf = (id) => {
    let list;
    try { list = chats(); } catch { list = []; }
    return (Array.isArray(list) ? list : []).find((task) => isRecord(task) && task.id === id) || null;
  };

  /**
   * The saved folder a chat is bound to: a path, '' for one with messages that has none, and null
   * while it is free to choose (it has no message yet, or it was not saved yet).
   */
  function boundTo(id) {
    const task = chatOf(id);
    if (!task || !Array.isArray(task.messages) || !task.messages.some((message) => message?.role === 'user')) return null;
    return typeof task.folder?.path === 'string' ? task.folder.path : '';
  }

  /** Refuses a folder that is not the chat's own. */
  function requireOwn(id, folder) {
    const own = boundTo(id);
    if (own === null || (own && same(own, folder))) return;
    if (!own) throw fail('NO_FOLDER', 'Choose a folder for this chat first.');
    throw fail('OTHER_FOLDER', `This chat works in "${nameOf(own)}". Nothing was done in "${nameOf(folder)}".`);
  }

  /** The folder a request may work in, or a refusal. */
  function folderFor(input) {
    const { folder, chat } = placeOf(input);
    requireOwn(chat, folder);
    requireOpened(folder);
    return folder;
  }

  async function opened(root) {
    const session = createSession();
    try {
      await session.select(root);
    } catch (error) {
      session.dispose();
      throw GONE.has(error?.code) ? folderMissing(root) : error;
    }
    return session;
  }

  function drop(root, entry) {
    if (open.get(root) === entry) open.delete(root);
    void entry.ready.then(async ({ session }) => {
      await session.idle?.();
      session.dispose();
    }, () => {});
  }

  /** The session of a folder: the one it has, or a new one when it was moved, replaced or never opened. */
  async function entryFor(root) {
    const known = open.get(root);
    if (known) {
      try {
        const entry = await known.ready;
        await entry.session.inspect('');
        open.delete(root);
        open.set(root, known);
        return entry;
      } catch {
        drop(root, known);
      }
    }
    const entry = { ready: opened(root).then((session) => ({ session, finder: createFinder ? createFinder(session) : null })) };
    open.set(root, entry);
    for (const [oldest, item] of open) {
      if (open.size <= MAX_SESSIONS) break;
      if (oldest !== root) drop(oldest, item);
    }
    try {
      return await entry.ready;
    } catch (error) {
      if (open.get(root) === entry) open.delete(root);
      throw error;
    }
  }

  /** The checked session for a request of the window. */
  async function session(input) {
    return (await entryFor(folderFor(input))).session;
  }

  /** The file finder of the request's folder (lib/file-find.cjs). */
  async function finder(input) {
    return (await entryFor(folderFor(input))).finder;
  }

  // Its files changed: what was found by name before is looked up again.
  function changed(root) {
    void open.get(root)?.ready.then((entry) => entry.finder?.forget?.(), () => {});
  }

  /**
   * Runs one Terminal command of a chat, in that chat's folder, for as long as it takes. It answers
   * with what it printed, stdout and stderr apart and `output` in the order it came (`cut`: only the
   * end of it), and, when it was stopped, `ended` ({ code, message }). `behind`: something it started is
   * still at work, and onOutput(null) says when that has ended.
   * @param {{ folder: string, chat: string, id?: string, command: string }} request
   * @param {*} owner whose window it is (stopAll)
   * @param {(output: Array<['out'|'err', string]>|null) => void} [onOutput] hears what it prints while it runs
   */
  async function run(request, owner = null, onOutput = null) {
    const { chat } = placeOf(request);
    const folder = folderFor(request);
    const id = typeof request.id === 'string' && /^[\w-]{1,80}$/.test(request.id) ? request.id : `run-${chat}`;
    if (runs.has(id) || [...runs.values()].some((item) => item.chat === chat && !item.behind)) throw fail('COMMAND_BUSY', 'Another command of this chat is still running.');
    const entry = { chat, folder, owner, session: null, stopped: false, behind: null };
    let over;
    entry.ended = new Promise((resolve) => { over = resolve; });
    runs.set(id, entry);
    const printed = createPrinted(MAX_PRINTED, MAX_PIECES);
    let news = null;
    let timer = null;
    const hear = (text, stream) => {
      printed.add(text, stream);
      if (!onOutput) return;
      news ||= createPrinted(MAX_TOLD, MAX_PIECES_TOLD);
      news.add(text, stream);
      timer ||= setTimeout(() => {
        const { list } = news;
        timer = null;
        news = null;
        try { onOutput(list); } catch { /* a listener never stops the command */ }
      }, TELL_EVERY_MS);
    };
    const gone = () => {
      runs.delete(id);
      over();
    };
    const said = () => ({ output: printed.list, ...(printed.cut ? { cut: true } : {}) });
    try {
      await Promise.race([ready, new Promise((resolve) => { entry.halt = resolve; })]);
      if (!entry.stopped) entry.session = await opened(folder);
      if (entry.stopped) throw fail('COMMAND_CANCELLED', 'Command cancelled.');
      const { behind, ...result } = await entry.session.run({ command: request.command, endless: true, onOutput: hear });
      // (What is only just ending is not still at work.)
      if (behind) await new Promise((resolve) => { setTimeout(resolve, 200); });
      if (!behind?.lives()) return { ...result, ...said() };
      const look = () => {
        if (behind.lives() || !runs.has(id)) return;
        clearInterval(looking);
        gone();
        try { onOutput?.(null); } catch { /* a listener never stops anything */ }
      };
      const looking = setInterval(look, BEHIND_EVERY_MS);
      looking.unref();
      let ending = null;
      entry.behind = { end: () => {
        if (ending) { ending.now(); return; }
        ending = behind.end();
        // (Nobody waits longer for one that cannot be ended.)
        void ending.done.then(() => { over(); look(); });
      } };
      if (entry.stopped) setTimeout(entry.behind.end, 0);
      return { ...result, ...said(), behind: true };
    } catch (error) {
      if (typeof error?.stdout !== 'string') throw error;
      return { stdout: error.stdout, stderr: error.stderr, exitCode: null, ...said(), ended: { code: error.code, message: error.message } };
    } finally {
      clearTimeout(timer);
      if (!entry.behind) gone();
      entry.session?.dispose();
      changed(folder);
    }
  }

  // `again`: the user presses Stop, and one that takes its time to end since an earlier press is killed at
  // once (lib/workspace.cjs cancel). A window or an app that closes meanwhile leaves it that time.
  function stop(match, { again = false } = {}) {
    let count = 0;
    for (const [id, entry] of runs) {
      if (!match(entry, id) || (entry.stopped && !again)) continue;
      entry.stopped = true;
      entry.halt?.();
      if (entry.behind) entry.behind.end();
      else entry.session?.cancel();
      count += 1;
    }
    return count;
  }

  return {
    folderFor,
    requireOwn,
    session,
    finder,
    changed,
    run,
    /** Stops the command `id`, or the one of `chat`: true when there was one. */
    cancel: (input) => {
      const { id, chat } = isRecord(input) ? input : {};
      if (typeof id !== 'string' && typeof chat !== 'string') return false;
      return stop((entry, key) => (typeof id === 'string' ? key === id : entry.chat === chat), { again: true }) > 0;
    },
    /** Stops every command in a folder that is about to be removed; resolves once they have ended. */
    stopIn: async (folder) => {
      const there = [...runs.values()].filter((entry) => same(entry.folder, folder));
      stop((entry) => there.includes(entry));
      await Promise.all(there.map((entry) => entry.ended));
      return there.length;
    },
    /** Stops every command of a window that went away. */
    stopAll: (owner) => stop((entry) => owner === undefined || entry.owner === owner),
    running: () => runs.size,
    /** Ends everything; resolves once every command has ended. */
    dispose() {
      stop(() => true);
      for (const [root, entry] of [...open]) drop(root, entry);
      return Promise.all([...runs.values()].map((entry) => entry.ended)).then(() => {});
    },
  };
}

module.exports = { createChatFolders, placeOf };
