/**
 * The ScaleMax companion: a small violet pixel robot with a screen for a face.
 *
 * It shows what a task is doing. The face on its screen and the light on its antenna change with
 * the state (the light uses the same colours as the state chips: blue working, amber waiting for
 * you, green done, red failed), and it moves the way a game sprite does, in whole steps
 * (mascot.css). The drawing itself lives in pixel-characters.mjs (companionSprite).
 *
 * mascotSpec() returns plain data, so the drawing can be tested without a DOM; renderMascot()
 * turns it into SVG nodes with createElementNS and setAttribute only; setMascotState() swaps the
 * state classes, the face and the light in place, so CSS can animate the change (the little jump
 * when a task finishes).
 *
 * Variants:
 *   companion  48 px, beside a reply and on the home page: body, arms, feet (16x16 sprite)
 *   teammate   16 px, a subagent: the head only (8x8 sprite)
 *   mini       16 px, a sidebar task row: the head only (8x8 sprite)
 *
 * Layers, back to front: .mascot-body, .mascot-face, .mascot-light.
 */

import { companionSprite, pathNodes, pixelSvg } from './pixel-characters.mjs';

export const MASCOT_STATES = Object.freeze(['idle', 'thinking', 'working', 'waiting', 'done', 'error', 'queued', 'stopped']);
export const MASCOT_VARIANTS = Object.freeze(['companion', 'teammate', 'mini']);
const DEFAULT_SIZES = Object.freeze({ companion: 48, teammate: 16, mini: 16 });

/** Words for each state, as captions say them ("working · 1m 12s"). */
export const MASCOT_LABELS = Object.freeze({
  idle: 'idle',
  thinking: 'thinking',
  working: 'working',
  waiting: 'waiting for you',
  done: 'done',
  error: 'failed',
  queued: 'queued',
  stopped: 'stopped',
});

/* ---------------------------------------------------------------- */
/* Input                                                             */
/* ---------------------------------------------------------------- */

function read(options, key) {
  try {
    return options !== null && typeof options === 'object' ? options[key] : undefined;
  } catch {
    // Hostile input such as throwing getters or revoked proxies.
    return undefined;
  }
}

function normalizeState(value) {
  return typeof value === 'string' && MASCOT_STATES.includes(value) ? value : 'idle';
}

function normalizeVariant(value) {
  return typeof value === 'string' && MASCOT_VARIANTS.includes(value) ? value : 'companion';
}

function pixelSize(value, variant) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(512, Math.max(8, Math.round(n))) : DEFAULT_SIZES[variant];
}

/* ---------------------------------------------------------------- */
/* Public API                                                        */
/* ---------------------------------------------------------------- */

/**
 * Describes a mascot as plain data; no DOM needed.
 * @param {{state?: string, variant?: 'companion'|'teammate'|'mini', size?: number, settled?: boolean}} [options]
 *   `settled`: already in this state when drawn (a redraw), so entrance motion (the jump when a
 *   task finishes, the shake when one fails) does not play again. Anything odd falls back to an
 *   idle companion of the default size.
 * @returns {{state: string, variant: string, size: number, view: number, viewBox: string,
 *   settled: boolean, classes: string[], className: string, label: string,
 *   body: Array<{fill: string, d: string}>, face: Array<{fill: string, d: string}>,
 *   light: {fill: string, d: string},
 *   groups: Array<{className: string, paths: Array<{fill: string, d: string}>}>}}
 */
export function mascotSpec(options = {}) {
  const state = normalizeState(read(options, 'state'));
  const variant = normalizeVariant(read(options, 'variant'));
  const size = pixelSize(read(options, 'size'), variant);
  const settled = read(options, 'settled') === true;
  const sprite = companionSprite(variant, state);
  const classes = ['mascot', `mascot--${state}`, `mascot--${variant}`, ...(settled ? ['mascot--settled'] : [])];
  return {
    state,
    variant,
    size,
    view: sprite.size,
    viewBox: `0 0 ${sprite.size} ${sprite.size}`,
    settled,
    classes,
    className: classes.join(' '),
    label: MASCOT_LABELS[state],
    body: sprite.body,
    face: sprite.face,
    light: sprite.light,
    groups: [
      { className: 'mascot-body', paths: sprite.body },
      { className: 'mascot-face', paths: sprite.face },
      { className: 'mascot-light', paths: [sprite.light] },
    ],
  };
}

/**
 * Renders a mascot as a decorative inline SVG element (aria-hidden; the words around it say what
 * it shows). Takes a spec from mascotSpec(), or the same options mascotSpec() takes.
 * @returns {SVGSVGElement}
 */
export function renderMascot(spec) {
  const data = spec && typeof spec === 'object' && Array.isArray(read(spec, 'groups')) && read(spec, 'classes')
    ? spec : mascotSpec(spec);
  return pixelSvg({ view: data.view, size: data.size, className: data.className, groups: data.groups });
}

function classesOf(el) {
  try {
    return String(el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}

/** The state a rendered mascot shows now, or null for something that is not a mascot. */
export function mascotStateOf(el) {
  if (!el || typeof el.getAttribute !== 'function') return null;
  const classes = classesOf(el);
  if (!classes.includes('mascot')) return null;
  return MASCOT_STATES.find((state) => classes.includes(`mascot--${state}`)) || null;
}

function redraw(el, selector, paths) {
  const groups = typeof el.querySelectorAll === 'function' ? [...el.querySelectorAll(selector)] : [];
  for (const group of groups) group.replaceChildren(...pathNodes(paths));
}

/**
 * Moves a rendered mascot to `state` in place: the state class is swapped and the face and the
 * antenna light are redrawn, while the body stays the same nodes, so CSS animates the change (the
 * jump on 'done'). Nothing happens when it already shows that state. Returns whether `el` is a
 * mascot.
 */
export function setMascotState(el, state) {
  const current = mascotStateOf(el);
  if (current === null && !classesOf(el).includes('mascot')) return false;
  const next = normalizeState(state);
  if (current === next) return true;
  const classes = classesOf(el);
  const variant = MASCOT_VARIANTS.find((name) => classes.includes(`mascot--${name}`)) || 'companion';
  const kept = classes.filter((name) => name !== 'mascot--settled' && !MASCOT_STATES.some((item) => name === `mascot--${item}`));
  el.setAttribute('class', [...kept, `mascot--${next}`].join(' '));
  const sprite = companionSprite(variant, next);
  redraw(el, '.mascot-face', sprite.face);
  redraw(el, '.mascot-light', [sprite.light]);
  return true;
}

/* ---------------------------------------------------------------- */
/* What the app is doing → how the companion looks                   */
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
 * Maps what the app knows to a mascot state:
 *   { outcome: 'done'|'failed'|'stopped'|'closed' }       a reply that ended → 'done' | 'error'
 *   a subagent ({ status: 'queued'|'running'|'done'|'failed'|'stopped', phase }) → teammate state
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
 * A sidebar task row's mini mascot, or null for an idle task (it shows nothing): its running
 * reply's state; a reply that finished while the task was not on screen is 'done', or 'error'
 * when it failed.
 */
export function taskMascotState({ reply = null, unread = false, failed = false } = {}) {
  if (isObject(reply)) return companionStateFor(reply);
  if (unread === true) return failed === true ? 'error' : 'done';
  return null;
}

// A task row's printed state tag (styles.css .sm-state-tag) for each mini mascot state.
const TASK_TAGS = Object.freeze({
  thinking: Object.freeze({ state: 'working', label: 'Working' }),
  working: Object.freeze({ state: 'working', label: 'Working' }),
  waiting: Object.freeze({ state: 'waiting', label: 'Waiting for you' }),
  done: Object.freeze({ state: 'done', label: 'Done' }),
  error: Object.freeze({ state: 'failed', label: 'Failed' }),
  queued: Object.freeze({ state: 'queued', label: 'Queued' }),
  stopped: Object.freeze({ state: 'stopped', label: 'Stopped' }),
});

/**
 * The state tag under an active sidebar task's title, from its mini mascot state (taskMascotState):
 * WORKING (thinking or working), WAITING FOR YOU, DONE (finished while away), FAILED, QUEUED or
 * STOPPED. Null for an idle task, which keeps its one line.
 * @returns {{state: 'working'|'waiting'|'done'|'failed'|'queued'|'stopped', label: string} | null}
 */
export function taskStateTag(mood) {
  return typeof mood === 'string' && Object.hasOwn(TASK_TAGS, mood) ? TASK_TAGS[mood] : null;
}

/** "working · 1m 12s": the state's words, then the time when there is one. */
export function mascotCaption(state, elapsed = '') {
  const words = MASCOT_LABELS[normalizeState(state)];
  return typeof elapsed === 'string' && elapsed ? `${words} · ${elapsed}` : words;
}
