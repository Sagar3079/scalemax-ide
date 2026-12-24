'use strict';

// Replies that keep working with their window closed (settings.repliesInBackground, on by
// default; main.js wires this to the window, the store and the system).
//
// Every chat reply main runs is registered here while it runs. What it reports goes through here
// to the window that shows it (`owner`), numbered (`seq`), and is kept in a compact log, so a
// window opened later can be handed the reply as far as it got and then follow it live:
//   - closing the window (not reloading it, not a crash) with replies running asks the window to
//     let go of them (`detach`); once it closed they belong to main (`release`): main saves what
//     they produce into their task itself (`message`, through the run-id merge automations use,
//     lib/automations.cjs keepReply);
//   - a window that opens asks for the replies still running (`attach`): it gets their log, then
//     their progress. Main keeps saving them: a reply that once lost its window is always saved by
//     main, never by a window, so it is saved exactly once.
// A reload or a crashed renderer still stops the replies of that window, as before (main.js
// stopWindowWork); a released reply stopped that way is saved by main too.

const { replyFields, filterNotice } = require('./reply-fields.cjs');

// The log a reply keeps for a window that attaches later: neighbouring text pieces are joined, a
// command's output keeps its end, and past MAX_LOG_BYTES command output is no longer kept. The live
// figures (`meter`, four a second) are not in it: each one replaces the one before (entry.meter).
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_LOG_OUTPUT_BYTES = 64 * 1024;
const MAX_LOG_EVENTS = 20_000;
// A reply that ran at least this long is worth a system notification when it ends unseen.
const LONG_REPLY_MS = 60_000;
const MAX_TEXT = 1024 * 1024;
const MAX_STEPS = 200;
const MAX_NOTE_CHARS = 8 * 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bytes(value) {
  return typeof value === 'string' ? Buffer.byteLength(value) : 0;
}

function tail(text, max) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= max) return text;
  let start = buffer.length - max;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

/** The note under a reply that left pictures out to stay within the limits ('' when none). */
function picturesNotice(count) {
  if (!Number.isSafeInteger(count) || count < 1) return '';
  return `${count === 1 ? '1 picture' : `${count} pictures`} from this conversation ${count === 1 ? 'was' : 'were'} not sent again in this reply, to keep the request within the model's limits.`;
}

/** The task a chat request belongs to ("chat-<task id>-<time>"), or ''. */
function taskIdOf(requestId) {
  const match = typeof requestId === 'string' ? /^chat-(.+)-\d+$/.exec(requestId) : null;
  return match ? match[1] : '';
}

// ---- What a reply shows so far (a small copy of src/reply-ui.js applyProgress) ----------------
function createLive() {
  return { items: [], current: null, todos: null, changes: undefined, addOns: null };
}
function applyLive(live, event) {
  switch (event.phase) {
    case 'thinking':
      live.current = null;
      return;
    case 'delta':
    case 'text-set': {
      if (event.kind !== 'text' || typeof event.text !== 'string') return;
      if (!live.current) {
        live.current = { type: 'text', text: '' };
        live.items.push(live.current);
      }
      if (event.phase === 'text-set' && !event.text && live.current.text) live.current.kept = live.current.text;
      live.current.text = (event.phase === 'text-set' ? event.text : live.current.text + event.text).slice(0, MAX_TEXT);
      return;
    }
    case 'approval':
    case 'tool': {
      if (typeof event.callId !== 'string') return;
      let step = live.items.find((item) => item.type === 'tool' && item.callId === event.callId);
      if (!step) {
        step = { type: 'tool', callId: event.callId, title: '', state: 'running', server: '', tool: '' };
        live.items.push(step);
      }
      if (typeof event.title === 'string' && event.title) step.title = event.title;
      if (!step.title) step.title = typeof event.toolName === 'string' ? event.toolName : 'Tool call';
      if (typeof event.serverId === 'string') step.server = event.serverId;
      if (typeof event.toolName === 'string') step.tool = event.toolName;
      step.state = 'running';
      live.current = null;
      return;
    }
    case 'tool-done': {
      const step = live.items.find((item) => item.type === 'tool' && item.callId === event.callId);
      if (!step) return;
      step.state = event.ok === true ? 'ok' : 'done';
      if (event.ok !== true && typeof event.outcome === 'string') step.outcome = event.outcome;
      return;
    }
    case 'todos':
      if (Array.isArray(event.items)) live.todos = event.items;
      return;
    // The add-ons the reply has switched on so far, all of them in each event.
    case 'add-ons':
      if (Array.isArray(event.items)) live.addOns = event.items;
      return;
    case 'changes':
      if (event.changes === null || isRecord(event.changes)) live.changes = event.changes;
      return;
    default:
  }
}
/** What a reply that ended early leaves behind (the same rule as src/reply-ui.js partialReply). */
function livePartial(live) {
  const items = live.items;
  const last = items[items.length - 1];
  const text = last?.type === 'text' ? (last.text.trim() || String(last.kept || '').trim()) : '';
  const earlier = last?.type === 'text' ? items.slice(0, -1) : items;
  const steps = earlier.map((item) => (item.type === 'text'
    ? { type: 'note', text: item.text.slice(0, MAX_NOTE_CHARS) }
    : {
      type: 'tool', title: item.title, ok: item.state === 'ok', server: item.server, tool: item.tool,
      ...(item.state === 'running' ? { stopped: true } : {}),
      ...(item.outcome ? { outcome: item.outcome } : {}),
    })).filter((step) => step.type !== 'note' || step.text.trim()).slice(0, MAX_STEPS);
  return { text, steps, todos: Array.isArray(live.todos) ? live.todos : [], addOns: Array.isArray(live.addOns) ? live.addOns : [], changes: live.changes || null };
}

// ---- The message main saves for a reply ------------------------------------------------------
/**
 * The assistant message of a reply main saves itself (its fields: lib/reply-fields.cjs).
 * `result`: what provider:send answered; `error`: why it ended early instead. `closed`: what
 * stopped it ('reload': the window it was shown in reloaded or crashed; 'quit': ScaleMax quit;
 * 'killed': ScaleMax ended without quitting, lib/cut-replies.cjs).
 */
function replyMessage(entry, { result = null, error = null, closed = '', time = Date.now() } = {}) {
  // `main`: saved by main; a copy the window saved under the same run id gives way to it.
  const message = { role: 'assistant', text: '', time, run: entry.requestId, main: true, elapsedMs: Math.max(0, time - entry.startedAt) };
  if (!error && isRecord(result)) {
    message.text = typeof result.text === 'string' ? result.text.slice(0, MAX_TEXT) : '';
    Object.assign(message, replyFields(result));
    const notice = [filterNotice(result), picturesNotice(result.picturesLeftOut)].filter(Boolean).join(' ');
    if (notice) message.notice = notice;
    return message;
  }
  const partial = livePartial(entry.live);
  const cancelled = error?.code === 'CANCELLED';
  message.text = partial.text;
  if (partial.steps.length) message.steps = partial.steps;
  if (partial.changes) message.changes = partial.changes;
  if (partial.todos.length) message.todos = partial.todos;
  if (partial.addOns.length) message.addOns = partial.addOns;
  if (isRecord(error?.publicMetrics)) message.metrics = error.publicMetrics;
  if (cancelled && closed === 'killed') {
    message.interrupted = 'closed';
    message.notice = partial.text ? 'ScaleMax was closed before the reply was finished.' : 'ScaleMax was closed before an answer was written.';
  } else if (cancelled && closed === 'quit') {
    message.interrupted = 'closed';
    message.notice = partial.text ? 'ScaleMax quit before the reply was finished.' : 'ScaleMax quit before an answer was written.';
  } else if (cancelled && closed) {
    message.interrupted = 'closed';
    message.notice = partial.text ? 'The window was reloaded before the reply was finished.' : 'The window was reloaded before an answer was written.';
  } else if (cancelled) {
    message.interrupted = 'stopped';
    message.notice = partial.text ? 'Stopped before the reply was finished.' : 'Stopped before an answer was written.';
  } else {
    message.interrupted = 'failed';
    const reason = typeof error?.message === 'string' && error.message ? error.message : 'Provider request failed';
    message.notice = `The reply ended early: ${reason}`.slice(0, 300);
  }
  return message;
}

/**
 * @param {object} [options]
 * @param {() => object|null} [options.windowContents] the open window's webContents (automation
 *   runs stream to whichever window is open)
 */
function createBackgroundReplies({ now = Date.now, windowContents = () => null } = {}) {
  const entries = new Map();

  function alive(contents) {
    return Boolean(contents) && typeof contents.send === 'function' && !(typeof contents.isDestroyed === 'function' && contents.isDestroyed());
  }

  function record(entry, event) {
    const log = entry.log;
    const last = log[log.length - 1];
    // Neighbouring pieces of text or thinking are one event, and a command's output keeps its end.
    if (last && event.phase === 'delta' && last.phase === 'delta' && last.kind === event.kind && typeof event.text === 'string') {
      last.text = (last.text + event.text).slice(-MAX_TEXT);
      entry.logBytes += bytes(event.text);
      last.seq = event.seq;
      return;
    }
    if (event.phase === 'tool-output') {
      if (last && last.phase === 'tool-output' && last.callId === event.callId && typeof event.text === 'string') {
        const before = bytes(last.text);
        last.text = tail(last.text + event.text, MAX_LOG_OUTPUT_BYTES);
        entry.logBytes += bytes(last.text) - before;
        last.seq = event.seq;
        return;
      }
      if (entry.logBytes > MAX_LOG_BYTES) return;
    }
    if (log.length >= MAX_LOG_EVENTS && (event.phase === 'tool-output' || event.phase === 'retry')) return;
    const kept = { ...event };
    if (kept.phase === 'tool-output' && typeof kept.text === 'string') kept.text = tail(kept.text, MAX_LOG_OUTPUT_BYTES);
    log.push(kept);
    entry.logBytes += bytes(kept.text) + 64;
  }

  return {
    LONG_REPLY_MS,
    /** Registers a reply main runs. `owner`: the webContents that asked (null: nobody, yet). */
    begin(requestId, { taskId = taskIdOf(requestId), owner = null, kind = 'chat', title = '', task = null } = {}) {
      if (typeof requestId !== 'string' || !requestId || entries.has(requestId)) return null;
      const entry = {
        requestId, taskId, kind, title, task: isRecord(task) ? task : null, startedAt: now(), owner: alive(owner) ? owner : null,
        detached: false, released: false, seq: 0, log: [], logBytes: 0, meter: null, live: createLive(),
      };
      entries.set(requestId, entry);
      return entry;
    },
    /** A progress event of the reply: kept, numbered and sent to the window that shows it. */
    progress(requestId, event) {
      const entry = entries.get(requestId);
      if (!entry || !isRecord(event)) return;
      entry.seq += 1;
      const numbered = { ...event, requestId, seq: entry.seq };
      if (event.phase === 'meter') entry.meter = numbered;
      else {
        applyLive(entry.live, numbered);
        record(entry, numbered);
      }
      const target = entry.kind === 'automation' ? windowContents() : entry.owner;
      if (alive(target)) target.send('provider:progress', numbered);
    },
    get: (requestId) => entries.get(requestId) || null,
    end(requestId) {
      entries.delete(requestId);
    },
    /** Quitting: nothing is running in the background any more (teardown saved what was). */
    clear() {
      entries.clear();
    },
    /** Chat replies the window `contentsId` shows that could keep working without it. */
    detachable(contentsId) {
      return [...entries.values()].filter((entry) => entry.kind === 'chat' && !entry.released && entry.owner?.id === contentsId).map((entry) => entry.requestId);
    },
    /**
     * Main is about to ask the window `contentsId` to let go of these replies. Until the answer
     * (finishDetach) a reply that ends is held (runner.run waits on `detachWait`), so exactly one
     * side saves it whatever the order: main when the window agreed, the window otherwise.
     */
    beginDetach(requestIds, contentsId) {
      const ids = new Set(Array.isArray(requestIds) ? requestIds : []);
      const asked = [];
      for (const entry of entries.values()) {
        if (!ids.has(entry.requestId) || entry.kind !== 'chat' || entry.owner?.id !== contentsId || entry.detaching) continue;
        entry.detaching = true;
        // A new close supersedes a hand-back still in flight: its answer no longer counts.
        delete entry.handingBack;
        entry.detachWait = new Promise((resolve) => { entry.detachDone = resolve; });
        asked.push(entry.requestId);
      }
      return asked;
    },
    /**
     * The window's answer (`agreed`): those are detached, the others it kept. With `timedOut`
     * (no answer came) main is the saver of last resort: every reply it asked about is detached,
     * since the window may have let go of them without the answer reaching main. A window that
     * did not, saves its copy under main's run id, and the merge keeps main's complete one.
     * Every reply that was being asked about stops waiting.
     */
    finishDetach(agreed, contentsId, { timedOut = false } = {}) {
      const ids = new Set(Array.isArray(agreed) ? agreed : []);
      const done = [];
      // A reply that ended meanwhile is still here: the runner waits for this before it ends it.
      for (const entry of entries.values()) {
        if (!entry.detaching || entry.owner?.id !== contentsId) continue;
        entry.detaching = false;
        if (timedOut || ids.has(entry.requestId)) {
          entry.detached = true;
          done.push(entry.requestId);
        }
        entry.detachDone?.();
      }
      return done;
    },
    /**
     * The window `contentsId` reloaded or crashed: the replies it was asked to let go of (or let
     * go of) are main's from now on and keep working, instead of stopping with it.
     */
    windowGone(contentsId) {
      const kept = [];
      for (const entry of entries.values()) {
        if (entry.released || entry.owner?.id !== contentsId || !(entry.detaching || entry.detached)) continue;
        entry.detaching = false;
        entry.detached = true;
        entry.owner = null;
        entry.released = true;
        delete entry.handingBack;
        entry.detachDone?.();
        kept.push(entry);
      }
      return kept;
    },
    /**
     * The close was cancelled: the window is asked to take its replies back. Until it says it did
     * (retaken) they stay main's, so a lost hand-back never leaves a reply saved by nobody.
     */
    handBack(contentsId) {
      const ids = [];
      for (const entry of entries.values()) {
        if (entry.released || entry.owner?.id !== contentsId || !(entry.detached || entry.detaching)) continue;
        entry.handingBack = true;
        delete entry.stopping;
        ids.push(entry.requestId);
      }
      return ids;
    },
    /**
     * The window took these back (its answer to the hand-back): they are the window's again. Only
     * from the window they were handed back to, only for replies being handed back.
     */
    retaken(requestIds, contentsId) {
      const ids = new Set(Array.isArray(requestIds) ? requestIds : []);
      const back = [];
      for (const entry of entries.values()) {
        if (!entry.handingBack || entry.released || entry.owner?.id !== contentsId || !ids.has(entry.requestId)) continue;
        entry.detached = false;
        delete entry.handingBack;
        back.push(entry.requestId);
      }
      return back;
    },
    /** The window agreed to let go of these replies when it closes (it still shows them until then). */
    detach(requestIds, contentsId) {
      const ids = new Set(Array.isArray(requestIds) ? requestIds : []);
      const done = [];
      for (const entry of entries.values()) {
        if (!ids.has(entry.requestId) || entry.kind !== 'chat' || entry.owner?.id !== contentsId) continue;
        entry.detached = true;
        done.push(entry.requestId);
      }
      return done;
    },
    /** The close was cancelled after all (unsaved editor tabs): the window keeps its replies. */
    undetach(contentsId) {
      for (const entry of entries.values()) if (entry.detached && !entry.released && entry.owner?.id === contentsId) entry.detached = false;
    },
    /** The window closed: its detached replies (and any still being asked about) belong to main. */
    release(contentsId) {
      const released = [];
      for (const entry of entries.values()) {
        if (!(entry.detached || entry.detaching) || entry.owner?.id !== contentsId) continue;
        entry.detaching = false;
        entry.detached = true;
        delete entry.handingBack;
        entry.detachDone?.();
        entry.owner = null;
        entry.released = true;
        delete entry.shownBy;
        released.push(entry);
      }
      return released;
    },
    /**
     * "Stop and close": these end as soon as the window has closed (main.js), and nothing waits for
     * them any more. A close that is cancelled after all takes it back (handBack).
     */
    stopOnClose(requestIds) {
      for (const id of Array.isArray(requestIds) ? requestIds : []) {
        const entry = entries.get(id);
        if (entry) entry.stopping = true;
      }
    },
    /** The replies that end now that the window `contentsId` is closing. */
    stoppingWith: (contentsId) => [...entries.values()].filter((entry) => entry.stopping && entry.owner?.id === contentsId).map((entry) => entry.requestId),
    /**
     * The page of the window `contentsId` died: the chat replies it showed go on without it and
     * belong to main, which hands them to the page that comes after it (attach).
     */
    takeOver(contentsId) {
      const taken = [];
      for (const entry of entries.values()) {
        if (entry.kind !== 'chat' || entry.owner?.id !== contentsId) continue;
        entry.detaching = false;
        entry.detached = true;
        entry.released = true;
        entry.owner = null;
        delete entry.shownBy;
        delete entry.handingBack;
        entry.detachDone?.();
        taken.push(entry);
      }
      return taken;
    },
    /** True for a reply main saves itself (its window let go of it). */
    mainOwned: (requestId) => Boolean(entries.get(requestId)?.released),
    /**
     * Whether main saves this reply as it ends, once: every reply its window let go of, from the
     * moment the window agreed (`detached`, the window no longer saves it from then on), not only
     * once the window has closed. True at most once per reply.
     */
    claimSave(entry) {
      if (!entry || entry.kind !== 'chat' || entry.saved || !(entry.detached || entry.released || entry.detaching)) return false;
      entry.saved = true;
      return true;
    },
    /** The window `contentsId` shows these attached replies (a reload of it stops them). */
    shown(requestIds, contentsId) {
      const ids = new Set(Array.isArray(requestIds) ? requestIds : []);
      for (const entry of entries.values()) if (entry.released && ids.has(entry.requestId) && entry.owner?.id === contentsId) entry.shownBy = contentsId;
    },
    /** True when a reload or crash of `contentsId` stops this reply (it is that window's). */
    stopsWith(requestId, contentsId) {
      const entry = entries.get(requestId);
      if (!entry) return true;
      if (!entry.released) return true;
      return entry.shownBy === contentsId;
    },
    /** True for a reply that keeps working while its window closes (detached or released). */
    detached: (requestId) => Boolean(entries.get(requestId)?.detached),
    /** Released replies still running (the process stays alive for them on Windows and Linux). */
    releasedCount: () => [...entries.values()].filter((entry) => entry.released && !entry.stopping).length,
    /**
     * A window opened: the replies main owns that are still running are shown there from now on.
     * Returns, for each, what it produced so far (its log, then the newest live figures) and the
     * number of its last event.
     */
    attach(contents) {
      const replies = [];
      for (const entry of entries.values()) {
        // Scheduled runs stream to whichever window is open, when they have a task to show in.
        if (entry.kind === 'automation' ? !entry.taskId : !entry.released) continue;
        if (entry.kind === 'chat' && alive(contents)) entry.owner = contents;
        replies.push({
          requestId: entry.requestId, taskId: entry.taskId, startedAt: entry.startedAt, seq: entry.seq, kind: entry.kind,
          ...(entry.task ? { task: { ...entry.task } } : {}),
          events: [...entry.log, ...(entry.meter ? [entry.meter] : [])].map((event) => ({ ...event })),
        });
      }
      return replies;
    },
    /** A reload or crash of the window `contentsId`: the released replies it showed are nobody's again. */
    forget(contentsId) {
      for (const entry of entries.values()) {
        if (!entry.released || entry.owner?.id !== contentsId) continue;
        entry.owner = null;
        delete entry.shownBy;
      }
    },
    running: () => [...entries.values()],
    message: replyMessage,
  };
}

/**
 * Runs one reply through the registry: registered while it runs, and settled exactly once when it
 * ends. A reply that ends while its window is being asked to let go of it waits for the answer.
 * `save(entry, outcome)` saves a reply main owns; `settled(entry, outcome)` runs after it left the
 * registry (notifications, the tray). The result says whether main saved it (`savedByMain`), so
 * the window never saves it a second time; a failure carries the same mark.
 */
function createReplyRunner({ registry, save = () => {}, settled = () => {} }) {
  return {
    async run(requestId, beginOptions, send) {
      const entry = registry.begin(requestId, beginOptions);
      let result = null;
      let failure = null;
      try {
        result = await send(entry);
      } catch (error) {
        failure = error;
      }
      let saved = false;
      if (entry) {
        if (entry.detaching && entry.detachWait) await entry.detachWait;
        if (registry.claimSave(entry)) {
          saved = true;
          try { save(entry, { result, error: failure }); } catch (error) { console.error('[ScaleMax] A background reply could not be saved:', error?.message); }
        }
        registry.end(requestId);
        try { settled(entry, { result, error: failure, saved }); } catch { /* telling is best effort */ }
      }
      if (failure) {
        if (saved && failure && typeof failure === 'object') failure.savedByMain = true;
        throw failure;
      }
      return saved && isRecord(result) ? { ...result, savedByMain: true } : result;
    },
  };
}

// net::ERR_ABORTED: a load that was called off; the page that was there stays.
const LOAD_CALLED_OFF = -3;

/**
 * Calls `onReplaced` when a window's page is gone because another took its place: a reload that
 * went ahead, or an error page shown instead. Only then is the old page's work stopped.
 *
 * `did-start-loading` is not that moment. It also comes for a reload the page then holds back
 * (unsaved files, a reply still running: will-prevent-unload), and that page stays, with its
 * replies. `did-navigate` comes only once the new page is really there. The first page a window
 * shows replaces nothing.
 * @param {{ on: (name: string, run: Function) => unknown }} contents  the window's webContents
 * @param {() => void} onReplaced
 */
function watchPageReplaced(contents, onReplaced) {
  let hasPage = false;
  contents.on('did-navigate', () => {
    const replaced = hasPage;
    hasPage = true;
    if (replaced) onReplaced();
  });
  // A reload that failed: the error page is in the page's place (did-navigate does not come then).
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (hasPage && isMainFrame === true && code !== LOAD_CALLED_OFF) onReplaced();
  });
}

/**
 * Whether quitting asks "N replies are still working. Quit anyway?": only on the first quit
 * attempt (`asked`), never once teardown began (`quitting`), only with no window open and replies
 * working in the background.
 */
function shouldConfirmQuit({ quitting = false, asked = false, windows = 0, released = 0 } = {}) {
  return !quitting && !asked && windows === 0 && released > 0;
}

/**
 * Whether a reply's end (or its need for approval) gets a system notification: it ran a minute
 * or more, or it needs approval with no window open, and the window is closed or not in front.
 */
function shouldNotify({ enabled = true, startedAt, time = Date.now(), windowOpen = false, focused = false, approval = false } = {}) {
  if (!enabled) return false;
  if (approval && !windowOpen) return true;
  if (windowOpen && focused) return false;
  return Number.isFinite(startedAt) && time - startedAt >= LONG_REPLY_MS;
}

/**
 * Keeps the computer from suspending the app while replies run (Electron's powerSaveBlocker,
 * 'prevent-app-suspension'), when the setting allows it.
 */
function createSleepGuard({ blocker, enabled = () => true }) {
  let id = null;
  return {
    update(running) {
      const want = running > 0 && enabled();
      try {
        if (want && id === null) id = blocker.start('prevent-app-suspension');
        else if (!want && id !== null) {
          if (blocker.isStarted(id)) blocker.stop(id);
          id = null;
        }
      } catch { /* sleeping is the system's call in the end */ }
      return id !== null;
    },
    active: () => id !== null,
  };
}

/**
 * A system notification's words: the task's title and how it went, never the reply's text (it
 * can quote files or secrets, and notifications show on the lock screen).
 */
function noticeText(kind, taskTitle = '') {
  const title = typeof taskTitle === 'string' && taskTitle.trim() ? taskTitle.trim().slice(0, 80) : '';
  if (kind === 'approval') return { title: 'ScaleMax needs your approval', body: title ? `${title}: a tool call waits for your answer.` : 'A tool call waits for your answer.' };
  if (kind === 'failed') return { title: 'A reply ended early', body: title ? `${title}: the reply did not finish. Open it to see why.` : 'A reply did not finish. Open it to see why.' };
  return { title: 'A reply finished', body: title ? `${title}: the reply is done.` : 'A reply is done.' };
}

/**
 * Which window may be asked: only one that said it is ready (background:attach), so a prompt is
 * never sent to a page whose listeners do not exist yet. A reload or close takes it back.
 */
function createWindowGate() {
  let ready = null;
  return {
    attached(contents) { ready = contents?.id ?? null; },
    reset(contentsId) { if (ready === contentsId) ready = null; },
    target(contents) {
      if (!contents || ready === null || contents.id !== ready) return null;
      return typeof contents.isDestroyed === 'function' && contents.isDestroyed() ? null : contents;
    },
  };
}

/**
 * A quit in progress (before-quit) that may still be cancelled (the unsaved-tabs prompt, or "Quit
 * anyway?"): while it is, closing the window does not leave replies in the background.
 */
function createQuitGate() {
  let quitting = false;
  return {
    begin() { quitting = true; },
    cancel() { quitting = false; },
    active: () => quitting,
  };
}

/** Whether closing a window leaves its running replies working in the background. */
function keepsRepliesOnClose({ quitting = false, closing = false, enabled = true, running = 0 } = {}) {
  return !quitting && !closing && enabled && running > 0;
}

module.exports = {
  createBackgroundReplies, shouldNotify, createSleepGuard, replyMessage, taskIdOf, noticeText, createWindowGate,
  createQuitGate, keepsRepliesOnClose, createReplyRunner, shouldConfirmQuit, watchPageReplaced, picturesNotice, LONG_REPLY_MS, MAX_LOG_BYTES,
};
