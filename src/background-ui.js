/**
 * ScaleMax IDE: replies that work on while the window is closed (lib/background.cjs in main).
 *
 * - Closing the window with replies running: main asks this window to let go of them
 *   (onDetach). They are marked `detached`: the window no longer holds its close back for them,
 *   and does not save them as cut off when it goes (src/app.js keepRunningReplies); main saves
 *   them into their tasks itself once they finish.
 * - A window that opens attaches to the replies main still runs: each is shown in its task as
 *   far as it got (its progress so far, replayed), then follows live; its approvals are asked
 *   here. Main saves it when it ends (the message arrives through automations:changed, like an
 *   automation run's) and says so (onFinished): the live reply then ends here.
 * - A scheduled task's run streams into its task the same way while it works (onStarted).
 * - Clicking a system notification opens the window on its task (onFocus, or `focus` on attach).
 */
import { applyProgress } from './reply-ui.js';
import { queueApproval } from './composer-ui.js';
import { noteMeter } from './meter-ui.js';
import { keepWaiting, sendWaiting, waitAgain } from './queue-ui.js';

const MAX_BUFFERED = 4000;

function bridge() {
  return globalThis.window?.scalemaxAPI?.background || null;
}

/**
 * Shows a reply main runs in its task (`info`: { requestId, taskId, startedAt, seq?, events? }).
 * Its events so far are replayed; later events with a higher number follow through
 * app.onReplyProgress. Returns the live reply, or null when its task is not here or busy.
 */
export function adoptReply(app, info) {
  if (!info || typeof info.requestId !== 'string' || typeof info.taskId !== 'string') return null;
  const existing = app.replyFor(info.requestId);
  if (existing) return existing;
  // A scheduled task's first run: its task is made here as it starts (main gives it the same id
  // when it saves the run; src/scheduler.js removes it again if the run ends with nothing).
  const shell = info.task && typeof info.task === 'object' && info.task.id === info.taskId ? info.task : null;
  if (!app.tasks.some((task) => task.id === info.taskId) && info.kind === 'automation' && shell) {
    const time = Number.isFinite(info.startedAt) ? info.startedAt : Date.now();
    app.tasks.unshift({
      id: shell.id, title: typeof shell.title === 'string' ? shell.title.slice(0, 200) : 'Schedule', messages: [], createdAt: time, updatedAt: time,
      ...(typeof shell.automationId === 'string' ? { automationId: shell.automationId } : {}),
      ...(shell.folder && typeof shell.folder.path === 'string' ? { folder: { name: String(shell.folder.name || ''), path: shell.folder.path } } : {}),
      placeholder: true,
    });
    app.renderTasks?.();
  }
  if (!app.tasks.some((task) => task.id === info.taskId) || app.replies.has(info.taskId)) return null;
  const reply = app.beginReply(info.taskId, info.requestId);
  // Main saves it and stops it (Stop still works: it was sent long ago).
  reply.mainOwned = true;
  reply.sent = true;
  if (Number.isFinite(info.startedAt)) reply.startedAt = info.startedAt;
  reply.seen = 0;
  for (const event of Array.isArray(info.events) ? info.events : []) {
    if (!event || typeof event !== 'object') continue;
    if (event.phase === 'meter') noteMeter(app, reply, event);
    else applyProgress(reply, event);
    if (Number.isSafeInteger(event.seq)) reply.seen = Math.max(reply.seen, event.seq);
  }
  if (Number.isSafeInteger(info.seq)) reply.seen = Math.max(reply.seen, info.seq);
  app.updateTaskMood?.(reply);
  waitAgain(app, info.taskId);
  if (info.taskId === app.currentTaskId) app.renderChat();
  return reply;
}

/**
 * The live reply of a request main finished and saved ends here: one this window attached to, or
 * one it let go of when it was to close (also when the close was then cancelled). Its message
 * comes through the run merge; the window never saves it itself.
 */
export function finishAdopted(app, requestId) {
  const reply = app.replyFor(requestId);
  // Main sends this only for a reply it saved itself (or a scheduled run it records).
  if (!reply) return false;
  reply.mainSaved = true;
  app.endReply(reply.taskId, requestId, { quiet: true });
  if (reply.taskId === app.currentTaskId) app.renderChat();
  // (Its message came just before this.) What waited for its end goes on, as after any other reply.
  const last = app.tasks.find((task) => task.id === reply.taskId)?.messages?.at(-1);
  sendWaiting(app, { taskId: reply.taskId, ok: last?.role === 'assistant' && last.run === requestId && !last.interrupted });
  return true;
}

/** The replies main asked about that this window can let go of (sent chat replies). */
export function detachableReplies(app, requestIds) {
  return (Array.isArray(requestIds) ? requestIds : []).filter((id) => {
    const reply = app.replyFor(id);
    return Boolean(reply && reply.kind === 'chat' && reply.sent);
  });
}

/**
 * Marks as let go of exactly the replies main detached (its answer to background:detached): main
 * saves those, and this window no longer does, also when the page goes away.
 */
export function detachReplies(app, requestIds) {
  const ids = [];
  for (const id of Array.isArray(requestIds) ? requestIds : []) {
    const reply = app.replyFor(id);
    if (!reply || reply.kind !== 'chat') continue;
    reply.detached = true;
    ids.push(id);
  }
  return ids;
}

/**
 * Main asks to keep these replies working when the window closes. They are let go of at once,
 * before the answer goes out: from this moment the window's own close prompt and its save on
 * unload leave them to main (main closes the window only once it has this answer). Main answers
 * which it detached; one it did not (it ended meanwhile, or the answer came too late) comes back.
 * Each agreement is numbered (`detachEpoch`), so an older hand-back answer arriving after it
 * (Close, Cancel, Close again within one round trip) does not take the reply back again.
 */
export async function agreeToDetach(app, api, ask) {
  const ids = detachReplies(app, detachableReplies(app, ask?.requestIds));
  for (const id of ids) {
    const reply = app.replyFor(id);
    if (reply) reply.detachEpoch = (reply.detachEpoch || 0) + 1;
  }
  keepWaiting(app, ids.map((id) => app.replyFor(id)?.taskId).filter(Boolean));
  let answer = null;
  try {
    answer = await api.detached?.({ token: ask?.token, requestIds: ids });
  } catch {
    answer = null;
  }
  const kept = answer?.ok && Array.isArray(answer.data?.detached) ? new Set(answer.data.detached) : new Set();
  for (const id of ids) {
    const reply = app.replyFor(id);
    if (reply && !kept.has(id)) delete reply.detached;
  }
  return [...kept];
}

/**
 * The close was cancelled (unsaved editor tabs): the replies main hands back are the window's
 * again, once it has told main so (main saves them until then). Every handed-back reply this
 * window holds is confirmed, also one it never let go of (main stopped waiting for its answer and
 * kept it anyway): otherwise main would keep it for good, and "Stop and close" or a reload would
 * leave it running. Returns the ids main gave back.
 */
export async function takeRepliesBack(app, api, requestIds = null) {
  const wanted = Array.isArray(requestIds) ? new Set(requestIds) : null;
  const held = [...app.replies.values()].filter((reply) => reply.kind === 'chat' && !reply.mainOwned
    && (wanted ? wanted.has(reply.requestId) : reply.detached));
  if (!held.length) return [];
  // The agreement each was under when it was handed back: a newer one (a second close) wins.
  const epochs = new Map(held.map((reply) => [reply.requestId, reply.detachEpoch || 0]));
  let answer = null;
  try {
    answer = await api?.retaken?.({ requestIds: [...epochs.keys()] });
  } catch {
    answer = null;
  }
  const back = answer?.ok && Array.isArray(answer.data?.retaken) ? answer.data.retaken.filter((id) => epochs.has(id)) : [];
  for (const id of back) {
    const reply = app.replyFor(id);
    if (reply && (reply.detachEpoch || 0) === epochs.get(id)) delete reply.detached;
  }
  return back;
}

export function bindBackgroundReplies(app) {
  const api = bridge();
  // Now a message without an answer is known to have none on its way (src/app.js renderUnanswered).
  const known = () => {
    app.repliesKnown = true;
    app.renderChat();
  };
  if (!api?.attach) {
    known();
    return Promise.resolve();
  }
  // Progress for replies this window does not know yet, while it attaches (applied afterwards).
  let attaching = true;
  const buffered = [];
  const provider = app.getProviderBridge?.();
  provider?.onProgress?.((event) => {
    if (!attaching || !event || typeof event.requestId !== 'string' || app.replyFor(event.requestId)) return;
    if (buffered.length < MAX_BUFFERED) buffered.push(event);
  });
  api.onDetach?.((ask) => agreeToDetach(app, api, ask));
  api.onUndetach?.((event) => { void takeRepliesBack(app, api, event?.requestIds); });
  api.onFinished?.((event) => finishAdopted(app, event?.requestId));
  api.onStarted?.((event) => adoptReply(app, { ...event, kind: 'automation', events: [], seq: 0 }));
  api.onFocus?.((event) => {
    if (typeof event?.taskId === 'string' && app.tasks.some((task) => task.id === event.taskId)) app.openTask(event.taskId);
  });
  return Promise.resolve(api.attach()).then((result) => {
    if (!result?.ok || !result.data) return;
    const shown = [];
    for (const info of Array.isArray(result.data.replies) ? result.data.replies : []) {
      if (adoptReply(app, info)) shown.push(info.requestId);
    }
    // Main stops on a reload only what this window really shows.
    if (shown.length) void Promise.resolve(api.shown?.({ requestIds: shown })).catch(() => {});
    for (const request of Array.isArray(result.data.approvals) ? result.data.approvals : []) queueApproval(request);
    const focus = result.data.focus;
    if (typeof focus === 'string' && app.tasks.some((task) => task.id === focus)) app.openTask(focus);
  }).catch(() => {}).finally(() => {
    attaching = false;
    for (const event of buffered.splice(0)) app.onReplyProgress(event);
    known();
  });
}
