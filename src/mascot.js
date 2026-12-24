/**
 * The ScaleMax companion: a small violet pixel robot with a screen for a face. Its head stands in
 * front of the working line of a reply (src/reply-ui.js); the drawing lives in pixel-characters.mjs,
 * its dark colours in mascot.css. Also here: what a chat is doing, in one word (companionStateFor,
 * taskMascotState: the tabs and Home use them, src/tabs-ui.js).
 */

import { companionHead, pixelSvg } from './pixel-characters.mjs';

/** The companion's head as a decorative inline SVG (aria-hidden; the words beside it say what goes on). */
export function renderHead() {
  const { size, body, face, light } = companionHead();
  return pixelSvg({
    view: size,
    size: headSize(),
    className: 'mascot',
    groups: [{ className: 'mascot-body', paths: body }, { className: 'mascot-face', paths: face }, { className: 'mascot-light', paths: light }],
  });
}

/* ---------------------------------------------------------------- */
/* What the app is doing, in one word                                */
/* ---------------------------------------------------------------- */

const OUTCOME_STATES = Object.freeze({ done: 'done', failed: 'error', stopped: 'error', closed: 'error' });
const AGENT_STATES = Object.freeze({ queued: 'queued', running: 'working', done: 'done', failed: 'error', stopped: 'stopped' });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Subagents of a live reply that are still at work (src/reply-ui.js: queued or running, their
// step not finished).
function workingAgents(reply) {
  const items = Array.isArray(reply.items) ? reply.items : [];
  return items.filter((item) => isObject(item) && item.type === 'tool' && isObject(item.agent)
    && item.state !== 'ok' && item.state !== 'error' && (item.agent.status === 'queued' || item.agent.status === 'running'));
}

/**
 * Maps what the app knows to a state:
 *   { outcome: 'done'|'failed'|'stopped'|'closed' }       a reply that ended → 'done' | 'error'
 *   a subagent ({ status: 'queued'|'running'|'done'|'failed'|'stopped', phase }) → its state
 *     ('waiting' while one of its calls waits for approval)
 *   a live reply (src/reply-ui.js createReply)  → 'waiting' while a call (its own or a
 *     subagent's) waits for approval, 'thinking' while the model has not written anything in this
 *     round (or is asked again), 'working' while it writes, prepares or runs tools; a media
 *     generation is 'working' ('thinking' while queued at the provider)
 * Anything else is 'idle'.
 */
export function companionStateFor(info) {
  if (!isObject(info)) return 'idle';
  try {
    if (typeof info.outcome === 'string') return Object.hasOwn(OUTCOME_STATES, info.outcome) ? OUTCOME_STATES[info.outcome] : 'idle';
    if (typeof info.status === 'string') {
      if (!Object.hasOwn(AGENT_STATES, info.status)) return 'idle';
      return info.status === 'running' && info.phase === 'approval' ? 'waiting' : AGENT_STATES[info.status];
    }
    if (info.kind === 'media') return info.mediaPhase === 'queued' ? 'thinking' : 'working';
    if (typeof info.phase !== 'string') return 'idle';
    const agents = workingAgents(info);
    if (info.phase === 'approval' || agents.some((item) => item.agent.phase === 'approval')) return 'waiting';
    if (agents.length && (info.phase === 'tool' || info.phase === 'working')) return 'working';
    switch (info.phase) {
      case 'writing':
      case 'preparing':
      case 'tool':
      case 'working':
        return 'working';
      default:
        return 'thinking';
    }
  } catch {
    return 'idle';
  }
}

/**
 * The state of a chat on its tab and on Home, or null for one that does nothing: its running
 * reply's state; a reply that finished while the task was not on screen is 'done', or 'error'
 * when it failed.
 */
export function taskMascotState({ reply = null, unread = false, failed = false } = {}) {
  if (isObject(reply)) return companionStateFor(reply);
  if (unread === true) return failed === true ? 'error' : 'done';
  return null;
}

/**
 * The size of the head, in CSS pixels: 16, or the nearest size at which every square of its 8x8
 * drawing is a whole number of the screen's own pixels (at 125% that is 19.2).
 */
export function headSize(ratio = globalThis.devicePixelRatio) {
  const pixels = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  return (Math.max(1, Math.round(2 * pixels)) * 8) / pixels;
}
