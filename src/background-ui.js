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
  if (!app.tasks.some((task) => task.id === info.taskId) || app.replies.has(info.taskId)) return null;
  const reply = app.beginReply(info.taskId, info.requestId);
  // Main saves it and stops it (Stop still works: it was sent long ago).
  reply.mainOwned = true;
  reply.sent = true;
  if (Number.isFinite(info.startedAt)) reply.startedAt = info.startedAt;
  reply.seen = 0;
  for (const event of Array.isArray(info.events) ? info.events : []) {
    if (!event || typeof event !== 'object') continue;
    applyProgress(reply, event);
    if (Number.isSafeInteger(event.seq)) reply.seen = Math.max(reply.seen, event.seq);
  }
  if (Number.isSafeInteger(info.seq)) reply.seen = Math.max(reply.seen, info.seq);
  app.updateTaskMood?.(reply);
  if (info.taskId === app.currentTaskId) app.renderChat();
  return reply;
}

/** The live reply of a request main finished and saved ends here (its message is in the task). */
export function finishAdopted(app, requestId) {
  const reply = app.replyFor(requestId);
  if (!reply || !reply.mainOwned) return false;
  app.endReply(reply.taskId, requestId, { quiet: true });
  if (reply.taskId === app.currentTaskId) app.renderChat();
  return true;
}

/** Marks the replies main asked about as let go of; returns the ids that are. */
export function detachReplies(app, requestIds) {
  const ids = [];
  for (const id of Array.isArray(requestIds) ? requestIds : []) {
    const reply = app.replyFor(id);
    if (!reply || reply.kind !== 'chat' || !reply.sent) continue;
    reply.detached = true;
    ids.push(id);
  }
  return ids;
}

export function bindBackgroundReplies(app) {
  const api = bridge();
  if (!api?.attach) return Promise.resolve();
  // Progress for replies this window does not know yet, while it attaches (applied afterwards).
  let attaching = true;
  const buffered = [];
  const provider = app.getProviderBridge?.();
  provider?.onProgress?.((event) => {
    if (!attaching || !event || typeof event.requestId !== 'string' || app.replyFor(event.requestId)) return;
    if (buffered.length < MAX_BUFFERED) buffered.push(event);
  });
  api.onDetach?.((ask) => {
    const ids = detachReplies(app, ask?.requestIds);
    void Promise.resolve(api.detached?.({ token: ask?.token, requestIds: ids })).catch(() => {});
  });
  api.onUndetach?.(() => {
    for (const reply of app.replies.values()) delete reply.detached;
  });
  api.onFinished?.((event) => finishAdopted(app, event?.requestId));
  api.onStarted?.((event) => adoptReply(app, { ...event, events: [], seq: 0 }));
  api.onFocus?.((event) => {
    if (typeof event?.taskId === 'string' && app.tasks.some((task) => task.id === event.taskId)) app.selectTask(event.taskId);
  });
  return Promise.resolve(api.attach()).then((result) => {
    if (!result?.ok || !result.data) return;
    for (const info of Array.isArray(result.data.replies) ? result.data.replies : []) adoptReply(app, info);
    for (const request of Array.isArray(result.data.approvals) ? result.data.approvals : []) queueApproval(request);
    const focus = result.data.focus;
    if (typeof focus === 'string' && app.tasks.some((task) => task.id === focus)) app.selectTask(focus);
  }).catch(() => {}).finally(() => {
    attaching = false;
    for (const event of buffered.splice(0)) app.onReplyProgress(event);
  });
}
