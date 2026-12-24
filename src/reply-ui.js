/**
 * Replies in progress, one per task. Several tasks can work at the same time: main gives every
 * request a folder session of its own (main.js openChatSession). A reply streams in from main
 * (lib/progress.cjs): the text and thinking as the model writes them, every tool call as a step,
 * and a command's output while it runs. The live bubble is built once and then patched, and the
 * Markdown of the text being written is redrawn at most once per frame.
 * What happens between two texts is one muted line ("Thought 6 s, read 3 files", src/reply-work.mjs);
 * opened, it shows the thinking and the steps in their order. Finished replies look the same
 * (renderReplyWork). Under it all, one line says what the reply does now and for how long.
 * A subagent (agent_task, lib/subagents.cjs) is a group in the steps: its own steps nest under the
 * step of its call, live and after the reply is finished.
 * Every step shows how long it ran. The window measures it from the progress events (main sends
 * no durations): a call runs from its 'tool' event (after any approval) to its 'tool-done', a
 * thought from the start of its round to the first word or call. Finished replies keep those times
 * with their steps (timedSteps, partialReply), so they show again after a reload.
 */
import { createMarkdownStream, renderMarkdown } from './markdown.js';
import { holdsPlace } from './reading-ui.js';
import {
  toolActivity, normalizeSteps, normalizeChanges, normalizeTodos, normalizeMetrics, AGENT_KINDS,
  STEP_OUTCOMES, stepOutcomeLabel, stepTitleForm, limitText,
} from './domain.mjs';
import { normalizeAddOns } from './task-fields.mjs';
import { renderHead } from './mascot.js';
import { callOf, replyStretches, spanText, workLine } from './reply-work.mjs';

// A running command's output kept on screen (the end of it).
const MAX_LIVE_OUTPUT = 16 * 1024;
const MAX_LIVE_TEXT = 1024 * 1024;
// Closer than this to the bottom, the transcript follows the reply as it grows.
const FOLLOW_PX = 48;
const STATE_TEXT = { running: 'running', ok: 'done', error: 'failed', stopped: 'stopped' };
// The tense a step's title takes in each state: what it will do while it waits for approval (or
// never ran), what it is doing while it runs, what it did once done (domain.mjs stepTitleForm).
// A failed call did not do what its past-tense title says ("Sent an email"): it reads as what it tried.
const TITLE_FORMS = { approval: 'intent', running: 'progressive', stopped: 'intent', declined: 'intent', error: 'intent' };
const AGENT_STATUS_TEXT = { queued: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' };
const MAX_AGENT_DESCRIPTION = 80;
const MAX_AGENT_ERROR = 300;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function elapsedText(ms) {
  return spanText(Math.max(0, ms), { whole: true });
}
// How long a step ran: measured when it finished, or until `now` for one still running or waiting
// (a stopped reply keeps the time it had run). Null when it never ran (an approval was refused).
function stepDuration(step, now) {
  if (Number.isSafeInteger(step.durationMs) && step.durationMs >= 0) return step.durationMs;
  return step.state === 'running' && Number.isFinite(step.startedAt) ? Math.max(0, Math.round(now - step.startedAt)) : null;
}
/** A new reply for `taskId`; `kind` is 'chat' or 'media' (image and video generation). */
export function createReply({ taskId, requestId, kind = 'chat', thinking = false, mediaKind = '' }) {
  return {
    taskId, requestId, kind, mediaKind, thinking, startedAt: Date.now(),
    phase: kind === 'media' ? 'media' : 'thinking',
    activity: null, mediaPhase: '', progress: 0,
    // In order: { type: 'text', text } blocks and { type: 'tool', callId, title, state, output } steps.
    items: [],
    // The text block of the round being written (null until the model writes).
    current: null,
    // Thinking of earlier rounds, and of this one.
    reasoningDone: '', reasoningRound: '',
    // Each thought by itself: { text, startedAt, ms (null while it goes on), before } where `before`
    // is the number of items there were when it began.
    thoughts: [], thought: null,
    view: null,
  };
}
// A thought shorter than this with nothing to read is no thought.
const MIN_THOUGHT_MS = 1000;
// The model starts to think in a new round. Kept once there is something to say about it.
function startThought(reply, at) {
  if (!Array.isArray(reply.thoughts)) return;
  // The round before ended with nothing at all: asked again, and nothing was thought.
  if (reply.thought && !reply.thought.text && reply.thought.before === reply.items.length) reply.thought = null;
  endThought(reply, at);
  reply.thought = { text: '', startedAt: at, ms: null, before: reply.items.length };
}
function endThought(reply, at) {
  const { thought } = reply;
  if (!thought) return;
  reply.thought = null;
  thought.ms = Math.max(0, Math.round(at - thought.startedAt));
  if (!reply.thoughts.includes(thought) && reply.thinking && thought.ms >= MIN_THOUGHT_MS) reply.thoughts.push(thought);
}
export function replyReasoning(reply) {
  return [reply.reasoningDone, reply.reasoningRound].filter(Boolean).join('\n\n');
}
function stepFor(reply, callId) {
  return reply.items.find((item) => item.type === 'tool' && item.callId === callId) || null;
}
/** A subagent while it works: shaped like a reply, so its own progress events apply to it the same way. */
function createAgent() {
  return {
    description: '', kind: 'general', status: 'running', metrics: null, rounds: 0, error: '',
    phase: 'thinking', activity: null, items: [], current: null, reasoningDone: '', reasoningRound: '',
  };
}
// Subagents of the reply that are still at work (queued or running).
function workingAgents(reply) {
  return reply.items.filter((item) => item.type === 'tool' && item.agent && item.state !== 'ok' && item.state !== 'error'
    && (item.agent.status === 'queued' || item.agent.status === 'running'));
}

/**
 * Applies one progress event from main to the reply. Returns what changed, for patchReply:
 * { kind: 'status' | 'text' | 'reasoning' | 'step' | 'output', item?, added? }, or null.
 */
export function applyProgress(reply, event, now = Date.now()) {
  if (!reply || !event || typeof event !== 'object') return null;
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  switch (event.phase) {
    case 'thinking':
      // A new model round: its text is a new block, its thinking follows the earlier thinking.
      reply.phase = 'thinking';
      reply.activity = null;
      reply.current = null;
      reply.reasoningDone = replyReasoning(reply);
      reply.reasoningRound = '';
      reply.reasoningKept = '';
      startThought(reply, at);
      return { kind: 'status' };
    case 'delta':
    case 'text-set': {
      if (typeof event.text !== 'string') return null;
      const replace = event.phase === 'text-set';
      if (event.kind === 'reasoning') {
        if (replace && !event.text && reply.reasoningRound) reply.reasoningKept = reply.reasoningRound;
        reply.reasoningRound = (replace ? event.text : reply.reasoningRound + event.text).slice(0, MAX_LIVE_TEXT);
        if (Array.isArray(reply.thoughts)) {
          // Asked again after it had written: the same thought starts over.
          const last = reply.thoughts.at(-1);
          if (!reply.thought && replace && !event.text && last?.text) Object.assign(reply, { thought: last });
          if (!reply.thought) startThought(reply, at);
          const { thought } = reply;
          if (replace && !event.text && thought.text) thought.kept = thought.text;
          thought.text = reply.reasoningRound;
          if (thought.text && !reply.thoughts.includes(thought)) reply.thoughts.push(thought);
        }
        return { kind: 'reasoning' };
      }
      if (event.kind !== 'text') return null;
      if (event.text) endThought(reply, at);
      let added = false;
      if (!reply.current) {
        reply.current = { type: 'text', text: '' };
        reply.items.push(reply.current);
        added = true;
      }
      // A retry starts the round again with nothing (text-set ''): what was written so far is kept
      // apart, so a reply that then fails still has it (partialReply).
      if (replace && !event.text && reply.current.text) reply.current.kept = reply.current.text;
      reply.current.text = (replace ? event.text : reply.current.text + event.text).slice(0, MAX_LIVE_TEXT);
      reply.phase = 'writing';
      reply.activity = null;
      return { kind: 'text', item: reply.current, added };
    }
    case 'preparing':
      endThought(reply, at);
      reply.phase = 'preparing';
      reply.activity = toolActivity(event.serverId, event.toolName);
      return { kind: 'status' };
    case 'compacting':
      // A long reply summarizes its older steps to stay within the model's context (lib/tool-loop.cjs).
      reply.phase = 'compacting';
      reply.activity = null;
      return { kind: 'status' };
    case 'approval':
    case 'tool': {
      if (typeof event.callId !== 'string') return null;
      endThought(reply, at);
      let step = stepFor(reply, event.callId);
      const added = !step;
      if (!step) {
        step = { type: 'tool', callId: event.callId, title: '', state: '', output: '', server: '', tool: '' };
        reply.items.push(step);
      }
      if (typeof event.title === 'string' && event.title) step.title = event.title;
      if (!step.title) step.title = typeof event.toolName === 'string' ? event.toolName : 'Tool call';
      if (typeof event.serverId === 'string') step.server = event.serverId;
      if (typeof event.toolName === 'string') step.tool = event.toolName;
      // It runs from now: waiting for the user's approval does not count as running time.
      if (event.phase === 'tool' && step.state !== 'running') step.startedAt = at;
      step.state = event.phase === 'approval' ? 'approval' : 'running';
      reply.phase = event.phase;
      reply.activity = toolActivity(event.serverId, event.toolName);
      // Text written after a tool call is the next block.
      reply.current = null;
      return { kind: 'step', item: step, added };
    }
    case 'tool-output': {
      const step = stepFor(reply, event.callId);
      if (!step || typeof event.text !== 'string') return null;
      step.output = (step.output + event.text).slice(-MAX_LIVE_OUTPUT);
      return { kind: 'output', item: step };
    }
    case 'tool-done': {
      const step = stepFor(reply, event.callId);
      if (!step) return null;
      const duration = stepDuration(step, at);
      if (duration !== null) step.durationMs = duration;
      // Not run on purpose (lib/tool-loop.cjs `outcome`): denied, refused in Plan, blocked by a hook.
      const outcome = event.ok !== true && STEP_OUTCOMES.includes(event.outcome) ? event.outcome : '';
      step.state = event.ok === true ? 'ok' : outcome ? 'declined' : 'error';
      if (outcome) step.outcome = outcome;
      if (outcome === 'hook' && typeof event.hook === 'string') step.hook = event.hook.slice(0, 60);
      reply.phase = 'working';
      reply.activity = null;
      return { kind: 'step', item: step };
    }
    case 'todos': {
      // The model's to-do list (todo_write), shown above the reply while it works.
      reply.todos = normalizeTodos(event.items);
      return { kind: 'todos' };
    }
    case 'add-ons':
      // Every add-on the reply uses so far: kept with it when it ends early (partialReply), so the
      // next message has their tools. Nothing to draw: "Turned on Documents" is a step.
      reply.addOns = normalizeAddOns(event.items);
      return null;
    case 'retry':
      // The provider failed and the round is asked again (any text it showed was reset already):
      // `attempt` of `of` retries, when main says.
      reply.phase = 'retrying';
      reply.activity = null;
      // The time until now went by in a request that failed: no thought, unless some of it came.
      if (reply.thought && !reply.thought.text && !reply.thoughts.includes(reply.thought)) reply.thought = null;
      reply.retry = {
        attempt: Number.isSafeInteger(event.attempt) && event.attempt > 0 ? event.attempt : 1,
        of: Number.isSafeInteger(event.of) && event.of > 0 ? event.of : 0,
      };
      return { kind: 'status' };
    case 'subagent': {
      // The subagent of the agent_task step `callId`: how it is doing, or one of its own progress
      // events (its callIds are its own). Subagents never nest, and changes are the reply's.
      const step = stepFor(reply, event.callId);
      if (!step) return null;
      const nested = event.event && typeof event.event === 'object' && !Array.isArray(event.event) ? event.event : null;
      if (nested) {
        if (nested.phase === 'subagent' || nested.phase === 'changes') return null;
        const agent = step.agent || createAgent();
        if (!applyProgress(agent, nested, at)) return null;
        step.agent = agent;
        return { kind: 'agent', item: step };
      }
      if (!Object.hasOwn(AGENT_STATUS_TEXT, String(event.status))) return null;
      if (!step.agent) step.agent = createAgent();
      const agent = step.agent;
      agent.status = event.status;
      if (typeof event.description === 'string' && event.description.trim()) agent.description = event.description.trim().slice(0, MAX_AGENT_DESCRIPTION);
      if (AGENT_KINDS.includes(event.kind)) agent.kind = event.kind;
      const metrics = normalizeMetrics(event.metrics);
      if (metrics) agent.metrics = metrics;
      if (Number.isSafeInteger(event.rounds) && event.rounds >= 0) agent.rounds = event.rounds;
      if (typeof event.error === 'string') agent.error = event.error.slice(0, MAX_AGENT_ERROR);
      return { kind: 'agent', item: step };
    }
    case 'changes': {
      // The files the reply changed so far (kept for review and undo, also when it is stopped);
      // null when it changed every one of them back.
      if (event.changes === null) {
        reply.changes = null;
        return { kind: 'changes' };
      }
      const changes = normalizeChanges(event.changes);
      if (!changes) return null;
      reply.changes = changes;
      return { kind: 'changes' };
    }
    default:
      return null;
  }
}

// A call that runs or waits, in the tense it needs: "Reading products.js", "Using GitHub".
function callText(reply, form) {
  const step = [...reply.items].reverse().find((item) => item.type === 'tool' && (item.state === 'running' || item.state === 'approval'));
  const activity = reply.activity || (step && toolActivity(step.server, step.tool));
  if (activity && !activity.friendly && step?.server) return form === 'intent' ? `Use ${step.server}` : `Using ${step.server}`;
  const title = step ? stepTitleForm(step.title, form) : '';
  // A title without a known verb reads the same in every tense: then the kind of work is said.
  if (title && title !== step.title) return title;
  return activity ? stepTitleForm(activity.text, form) : title;
}

/** One line on what the reply is doing now ("Thinking", "Reading products.js"). */
export function statusText(reply) {
  if (reply.kind === 'media') {
    const what = reply.mediaKind === 'video' ? 'video' : 'picture';
    if (reply.mediaPhase === 'queued') return 'Your video is in the queue';
    if (reply.mediaPhase === 'downloading') return `Getting the ${what}`;
    const progress = Number.isFinite(reply.progress) && reply.progress > 0 ? `, ${reply.progress}%` : '';
    return `Making the ${what}${progress}`;
  }
  // Subagents at work: a call of theirs waiting for approval first, then how many run.
  const agents = reply.phase === 'tool' || reply.phase === 'working' ? workingAgents(reply) : [];
  if (agents.some((item) => item.agent.phase === 'approval')) return 'A subagent waits for your answer';
  if (agents.length) return agents.length === 1 ? 'Running a subagent' : `Running ${agents.length} subagents`;
  switch (reply.phase) {
    case 'approval': {
      // What it will do once allowed ("…to run a command"), not what it is doing.
      const wish = callText(reply, 'intent');
      return wish ? `Waits for your answer: ${lowerFirst(wish)}` : 'Waits for your answer';
    }
    case 'tool':
      return callText(reply, 'progressive') || 'Working';
    case 'preparing':
      return reply.activity?.friendly ? reply.activity.text : 'Preparing the next step';
    case 'writing':
      return 'Writing';
    case 'compacting':
      return 'Summarising older steps';
    case 'working':
      return 'Working';
    case 'retrying': {
      const retry = reply.retry;
      return retry?.of ? `No full answer yet, trying again (${Math.min(retry.attempt, retry.of)} of ${retry.of})` : 'No full answer yet, trying again';
    }
    default:
      if (reply.thinking) return 'Thinking';
      return reply.items.length ? 'Working' : 'Writing';
  }
}

function lowerFirst(text) {
  return text ? text[0].toLowerCase() + text.slice(1) : text;
}
// What is being written is drawn in place (src/markdown.js createMarkdownStream), by its node.
const streams = new WeakMap();
function textNode(item) {
  const node = element('div', 'msg-text md live-text');
  const stream = createMarkdownStream(node);
  stream.update(item.text);
  streams.set(node, stream);
  return node;
}
// Output without the blank lines many tools print first (npm does).
function shownOutput(text) {
  return String(text || '').replace(/^(?:[ \t]*\r?\n)+/, '');
}
function outputNode(text) {
  const pre = element('pre', 'reply-step-output');
  pre.textContent = shownOutput(text);
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', 'Command output');
  return pre;
}
// "2.4 s" at the end of a step's row; a running step's clock ticks (tickReply).
function stepTime(step) {
  if (step.state === 'running' && Number.isFinite(step.startedAt)) {
    const node = element('span', 'reply-step-time is-running', elapsedText(Date.now() - step.startedAt));
    node.dataset.startedAt = String(step.startedAt);
    return node;
  }
  // Most steps take no time worth a word.
  const text = step.durationMs >= 1000 ? spanText(step.durationMs) : '';
  return text ? element('span', 'reply-step-time', text) : null;
}
/**
 * "Edit src/a.js, waits for your answer", "Running npm test", "Edited src/a.js", "Run npm test,
 * failed", "Edit src/a.js, denied by you": the title in the tense of its state, and in words what
 * came of it when it did not simply work.
 */
function stepRow(step) {
  const row = element('div', 'reply-step-row');
  const title = element('span', 'reply-step-title', stepTitleForm(step.title, TITLE_FORMS[step.state] || 'past'));
  row.append(title);
  // A hook that blocked a call says so in its own title already ("… (blocked, 0.2s)").
  const why = step.state === 'approval' ? 'waits for your answer'
    : step.state === 'declined' ? (step.outcome === 'blocked' ? '' : lowerFirst(stepOutcomeLabel(step.outcome, step.hook)))
      : ['error', 'stopped'].includes(step.state) ? STATE_TEXT[step.state] : '';
  if (why) row.append(element('span', 'reply-step-why', why));
  else if (STATE_TEXT[step.state]) row.append(element('span', 'sr-only', `, ${STATE_TEXT[step.state]}`));
  const time = stepTime(step);
  if (time) row.append(time);
  return row;
}
// How a finished step shows: done, failed, stopped, or not run on purpose.
function finishedState(step) {
  if (step.stopped) return 'stopped';
  if (step.ok) return 'ok';
  return step.outcome ? 'declined' : 'error';
}
// "3.6k tokens"; how it stands only where that is not plain: "Running, 3.6k tokens"
function agentMeta(agent) {
  const usage = agent.metrics?.usage || {};
  const tokens = usage.totalTokens ?? (usage.inputTokens || 0) + (usage.outputTokens || 0);
  const count = tokens < 1000 ? String(tokens) : tokens < 9950 ? `${(tokens / 1000).toFixed(1)}k` : `${Math.round(tokens / 1000)}k`;
  return [(agent.status !== 'done' && AGENT_STATUS_TEXT[agent.status]) || '', tokens ? `${count} tokens` : ''].filter(Boolean).join(', ');
}
/** What a subagent did so far, in order: what it said as notes, its tool calls as steps. */
function agentItems(agent) {
  const list = element('div', 'reply-agent-items');
  for (const item of agent.items) {
    if (item.type !== 'text') {
      list.append(liveStepNode(item));
    } else if (item.text.trim()) {
      const note = element('div', 'reply-note md');
      note.append(renderMarkdown(item.text));
      list.append(note);
    }
  }
  if (!list.childElementCount && (agent.status === 'queued' || agent.status === 'running')) {
    list.append(element('div', 'reply-agent-empty', agent.status === 'queued' ? 'Waits for its turn' : 'Starting'));
  }
  if (agent.error && (agent.status === 'failed' || agent.status === 'stopped')) list.append(element('div', 'reply-step-error', agent.error));
  return list;
}
/**
 * A subagent at work: a group titled with its call, open unless the user folded it, with its
 * status and its own steps under it.
 */
function liveAgentNode(step) {
  const node = element('div', 'reply-step reply-agent');
  node.dataset.state = step.state;
  const group = element('details', 'reply-agent-group');
  group.open = step.agentOpen !== false;
  group.addEventListener('toggle', () => { step.agentOpen = group.open; });
  const summary = element('summary', 'reply-agent-summary');
  summary.append(stepRow(step), element('span', 'reply-agent-meta', agentMeta(step.agent)));
  group.append(summary, agentItems(step.agent));
  node.append(group);
  return node;
}
/** A step of a reply in progress: its title with a spinner, then its output as it arrives. */
function liveStepNode(step) {
  if (step.agent) return liveAgentNode(step);
  const node = element('div', 'reply-step');
  node.dataset.state = step.state;
  node.append(stepRow(step));
  if (step.output) node.append(outputNode(step.output));
  return node;
}
// ---- Stretches of work: one muted line each, folded -------------------------------------------

// The thinking of one round, as it is read when the line is open.
function thoughtNode(text) {
  const node = element('div', 'msg-reasoning-text', text);
  node.hidden = !text;
  return node;
}
/** The line of a stretch with its list, empty; `className` tells a live one apart. */
function stretchNode(line, className = '') {
  const node = element('details', `msg-steps${className}`);
  const summary = element('summary', 'msg-steps-summary');
  const words = element('span', 'msg-steps-line', line);
  summary.append(words);
  const list = element('div', 'msg-steps-list');
  node.append(summary, list);
  return { node, words, list };
}
// A new line in the live reply; what follows is counted in it until the model writes again.
function openStretch(view) {
  view.stretch = { ...stretchNode('', ' live-steps'), entries: [] };
  view.items.append(view.stretch.node);
  return view.stretch;
}
// "Thought 6 s, read 3 files": what is done so far. What goes on now is the working line's to say.
function sayStretch(stretch) {
  const ms = stretch.entries.reduce((sum, entry) => sum + (entry.type === 'tool' ? 0 : entry.ms || 0), 0);
  const tools = stretch.entries.filter((entry) => entry.type === 'tool');
  const done = tools.filter((item) => ['ok', 'error', 'declined'].includes(item.state));
  // Before the first of it is done there is a line only for something to read.
  const line = workLine({ ms, calls: done.map((item) => callOf({ ...item, ok: item.state === 'ok' })) })
    || (tools.some((item) => item.output || item.agent) ? 'Show what it does' : stretch.entries.some((entry) => entry.type !== 'tool' && entry.text) ? 'Show what it thinks' : '');
  if (stretch.words.textContent !== line) stretch.words.textContent = line;
  if (stretch.node.hidden !== !line) stretch.node.hidden = !line;
}
// Puts a thought, a step or a text at the end of the live reply.
function place(view, entry) {
  let node;
  if (entry.type === 'text') {
    node = textNode(entry);
    view.stretch = null;
    view.items.append(node);
  } else {
    const stretch = view.stretch || openStretch(view);
    node = entry.type === 'tool' ? liveStepNode(entry) : thoughtNode(entry.text);
    stretch.entries.push(entry);
    stretch.list.append(node);
    view.stretches.set(entry, stretch);
    sayStretch(stretch);
  }
  view.nodes.set(entry, node);
  return node;
}
// Everything of the reply that has no node yet, in order: a thought stands before the item that ended it.
function placeNew(view, reply) {
  const thoughts = (reply.thoughts || []).filter((thought) => !view.nodes.has(thought));
  reply.items.forEach((item, index) => {
    // (Some models write an empty line before a call: nothing to show, and no end of a stretch.)
    if (view.nodes.has(item) || (item.type === 'text' && !item.text.trim())) return;
    while (thoughts.length && thoughts[0].before <= index) place(view, thoughts.shift());
    place(view, item);
  });
  for (const thought of thoughts) place(view, thought);
}
// A thought's time is known once it ends: the line it is in says so then.
function sayThoughts(view, reply) {
  for (const thought of reply.thoughts || []) {
    if (thought.ms === null || view.timed.has(thought)) continue;
    view.timed.add(thought);
    const stretch = view.stretches.get(thought);
    if (stretch) sayStretch(stretch);
  }
}

const TODO_STATES = { completed: 'Done', in_progress: 'Now', pending: 'To do' };
/**
 * The model's to-do list (todo_write): a row an item with its state at the right. Used live and
 * under finished replies, where a list that is all done is folded.
 */
export function renderTodoList(todos, { live = false } = {}) {
  const items = normalizeTodos(todos);
  const done = items.filter((item) => item.status === 'completed').length;
  const box = element('details', 'reply-todos');
  box.open = live || done < items.length;
  box.setAttribute('aria-label', `To-do list, ${done} of ${items.length} done`);
  box.append(element('summary', 'reply-todos-head', `To do, ${done} of ${items.length} done`));
  const list = element('ol', 'reply-todos-list');
  for (const item of items) {
    const row = element('li', `reply-todo is-${item.status.replace('_', '-')}`);
    row.append(element('span', 'reply-todo-text', item.content), element('span', 'reply-todo-mark', TODO_STATES[item.status]));
    list.append(row);
  }
  box.append(list);
  return box;
}

/** The files a reply changed so far, while it works: names and counts. Undo and Keep come with its end. */
function liveChanges(changes) {
  const list = element('ul', 'live-changes');
  list.setAttribute('aria-label', 'Files changed so far');
  for (const file of changes?.files || []) {
    const row = element('li', 'live-change');
    row.append(element('span', 'live-change-name', file.path), element('span', 'live-change-added', file.added ? `+${file.added}` : ''),
      element('span', 'live-change-removed', file.removed ? `\u2212${file.removed}` : ''));
    list.append(row);
  }
  return list;
}

/** The bubble of a reply in progress; patchReply keeps it current. */
export function renderLiveReply(reply) {
  // The bubble it replaces never draws again. Lines the reader opened in it stay open.
  const before = reply.view;
  if (before?.frame) window.cancelAnimationFrame(before.frame);
  if (before?.agentFrame) window.cancelAnimationFrame(before.agentFrame);
  const bubble = element('div', 'chat-bubble assistant live-reply');
  bubble.dataset.requestId = reply.requestId;
  bubble.setAttribute('role', 'article');
  bubble.setAttribute('aria-label', 'ScaleMax Code');
  // `stretches`: the line each thought and step is in; `timed`: thoughts whose time is in it;
  // `agents`: subagent groups to redraw in the next frame (agentFrame).
  const view = {
    bubble, nodes: new Map(), stretches: new Map(), timed: new Set(), stretch: null,
    pending: new Set(), frame: 0, agents: new Set(), agentFrame: 0,
  };
  if (reply.kind === 'chat') {
    view.items = element('div', 'live-items');
    view.items.setAttribute('aria-busy', 'true');
    placeNew(view, reply);
    sayThoughts(view, reply);
    for (const [entry, stretch] of view.stretches) if (before?.stretches?.get(entry)?.node.open) stretch.node.open = true;
    view.changes = element('div', 'live-changes-box');
    if (reply.changes) view.changes.append(liveChanges(reply.changes));
    view.todos = element('div', 'live-todos');
    if (reply.todos?.length) view.todos.append(renderTodoList(reply.todos, { live: true }));
    bubble.append(view.items, view.changes, view.todos);
  }
  // What it does now, and for how long: the companion's head (off with body.companion-off,
  // mascot.css), the words, the time.
  const status = element('div', 'live-status');
  status.setAttribute('role', 'status');
  const figure = element('span', 'live-status-head');
  figure.setAttribute('aria-hidden', 'true');
  figure.append(renderHead());
  view.status = element('span', 'pending-reply-text');
  view.time = element('span', 'pending-reply-time');
  // The seconds are not read out one by one.
  view.time.setAttribute('aria-hidden', 'true');
  status.append(figure, view.status, view.time);
  bubble.append(status);
  reply.view = view;
  sayStatus(reply);
  return bubble;
}

// The working line. Its time starts again with every new thing the reply does, so a step that
// takes long shows; the time of the whole reply is in Usage.
function sayStatus(reply, now = Date.now()) {
  const text = statusText(reply);
  // A percentage that counts up is still the same work.
  const doing = text.replace(/, \d+%$/, '');
  if (reply.doing !== doing) {
    reply.doingSince = reply.doing === undefined ? reply.startedAt : now;
    reply.doing = doing;
  }
  const { status, time } = reply.view;
  if (status.textContent !== text) status.textContent = text;
  const passed = now - reply.doingSince >= 1000 ? elapsedText(now - reply.doingSince) : '';
  if (time.textContent !== passed) time.textContent = passed;
}

// Text that mostly grows at its end: what is there already keeps its selection.
function growText(node, text) {
  const only = node.firstChild;
  if (only?.nodeType === 3 && !only.nextSibling && text.startsWith(only.data)) only.appendData(text.slice(only.data.length));
  else node.textContent = text;
}
function nearBottom(container) {
  return !container || (!holdsPlace(container) && container.scrollHeight - container.scrollTop - container.clientHeight < FOLLOW_PX);
}
function follow(container, stick) {
  if (container && stick) container.scrollTop = container.scrollHeight;
}
// Markdown of the blocks that changed, redrawn once per frame, in the bubble that asked for it.
function drawPending(view, container) {
  view.frame = 0;
  if (!view.bubble.isConnected) return;
  const stick = nearBottom(container);
  for (const item of view.pending) {
    const node = view.nodes.get(item);
    if (node) streams.get(node)?.update(item.text);
  }
  view.pending.clear();
  follow(container, stick);
}

// Subagent groups that changed, redrawn once per frame: their status line and their steps.
function drawAgents(view, container) {
  view.agentFrame = 0;
  if (!view.bubble.isConnected) return;
  const stick = nearBottom(container);
  for (const step of view.agents) {
    const node = view.nodes.get(step);
    if (!node || !step.agent) continue;
    const meta = node.querySelector('.reply-agent-meta');
    if (meta) meta.textContent = agentMeta(step.agent);
    node.querySelector('.reply-agent-items')?.replaceWith(agentItems(step.agent));
  }
  view.agents.clear();
  follow(container, stick);
}

/**
 * Brings the live bubble up to date after applyProgress. Returns false when the bubble is not on
 * screen (the caller renders the chat again, or not at all for a task in the background).
 */
export function patchReply(reply, change, container) {
  const view = reply?.view;
  if (!view || !view.bubble.isConnected || !change) return false;
  const stick = nearBottom(container);
  if (view.items) {
    placeNew(view, reply);
    sayThoughts(view, reply);
  }
  if (change.kind === 'todos' && view.todos) {
    view.todos.replaceChildren(...(reply.todos?.length ? [renderTodoList(reply.todos, { live: true })] : []));
  } else if (change.kind === 'changes' && view.changes) {
    view.changes.replaceChildren(...(reply.changes ? [liveChanges(reply.changes)] : []));
  } else if (change.kind === 'reasoning') {
    const box = view.nodes.get(reply.thought);
    if (box) {
      const following = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
      growText(box, reply.thought.text);
      box.hidden = !reply.thought.text;
      sayStretch(view.stretches.get(reply.thought));
      if (following) box.scrollTop = box.scrollHeight;
    }
  } else if (change.kind === 'text') {
    view.pending.add(change.item);
    if (!view.frame) view.frame = window.requestAnimationFrame(() => drawPending(view, container));
  } else if (change.kind === 'step') {
    const node = view.nodes.get(change.item);
    if (node) {
      node.dataset.state = change.item.state;
      node.querySelector('.reply-step-row')?.replaceWith(stepRow(change.item));
    }
    const stretch = view.stretches.get(change.item);
    if (stretch) sayStretch(stretch);
  } else if (change.kind === 'agent') {
    if (view.stretches.has(change.item)) sayStretch(view.stretches.get(change.item));
    // The step became a subagent's group: drawn as one now; after that its insides once per frame.
    const node = view.nodes.get(change.item);
    if (node && !node.classList.contains('reply-agent')) {
      const group = liveAgentNode(change.item);
      view.nodes.set(change.item, group);
      node.replaceWith(group);
    } else if (node) {
      view.agents.add(change.item);
      if (!view.agentFrame) view.agentFrame = window.requestAnimationFrame(() => drawAgents(view, container));
    }
  } else if (change.kind === 'output') {
    const node = view.nodes.get(change.item);
    if (node) {
      let pre = node.querySelector('.reply-step-output');
      if (!pre) {
        pre = outputNode('');
        node.append(pre);
      }
      const following = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
      growText(pre, shownOutput(change.item.output));
      if (following) pre.scrollTop = pre.scrollHeight;
      if (view.stretches.has(change.item)) sayStretch(view.stretches.get(change.item));
    }
  }
  sayStatus(reply);
  follow(container, stick);
  return true;
}

/** Updates the elapsed time (and status) of a reply on screen; called once a second. */
export function tickReply(reply) {
  const view = reply?.view;
  if (!view || !view.bubble.isConnected) return;
  const now = Date.now();
  sayStatus(reply, now);
  // The clocks of the steps that are running, the subagents' own included.
  for (const node of view.bubble.querySelectorAll('.reply-step-time.is-running')) {
    const started = Number(node.dataset.startedAt);
    if (Number.isFinite(started)) node.textContent = elapsedText(now - started);
  }
}

// Why a call was not run (denied, Plan, a hook), as fields to spread into a kept step.
function outcomeFields(item) {
  if (item.state !== 'declined' || !item.outcome) return {};
  return { outcome: item.outcome, ...(item.hook ? { hook: item.hook } : {}) };
}
// The running time a stopped step keeps, as a field to spread into it.
function durationField(item, now) {
  const duration = stepDuration(item, now);
  return duration === null ? {} : { durationMs: duration };
}

// A subagent of a stopped reply, as kept with its step: one still at work was stopped with it.
function stoppedAgent(agent, now) {
  const steps = agent.items.map((item) => (item.type === 'text'
    ? { type: 'note', text: item.text }
    : {
      type: 'tool', title: item.title, ok: item.state === 'ok', server: item.server, tool: item.tool,
      ...(item.state === 'running' || item.state === 'approval' ? { stopped: true } : {}),
      ...outcomeFields(item),
      ...durationField(item, now),
    }));
  const status = agent.status === 'queued' || agent.status === 'running' ? 'stopped' : agent.status;
  return { kind: agent.kind, status, steps, ...(agent.metrics ? { metrics: agent.metrics } : {}), ...(agent.rounds ? { rounds: agent.rounds } : {}) };
}

// A thought as a kept step: how long it was and how much of the reply's `reasoning` it is.
const thoughtText = (thought) => (thought.text.trim() || (thought.kept || '').trim());
const thoughtStep = (thought, now) => ({
  type: 'thought', durationMs: thought.ms ?? Math.max(0, Math.round(now - thought.startedAt)), chars: thoughtText(thought).length,
});

/**
 * What a stopped reply leaves behind: the text written so far as the answer, the rest as steps
 * (a call that was still running is marked stopped). Null when nothing was written or done.
 */
export function partialReply(reply, now = Date.now()) {
  if (!reply || reply.kind !== 'chat') return null;
  const items = reply.items;
  const last = items[items.length - 1];
  // A retry that started the round again keeps what was written before it (applyProgress).
  const text = last?.type === 'text' ? (last.text.trim() || String(last.kept || '').trim()) : '';
  const earlier = last?.type === 'text' ? items.slice(0, -1) : items;
  const thoughts = [...(reply.thoughts || [])];
  const steps = normalizeSteps([
    ...earlier.flatMap((item, index) => {
      const before = [];
      while (thoughts.length && thoughts[0].before <= index) before.push(thoughtStep(thoughts.shift(), now));
      return [...before, item.type === 'text'
        ? { type: 'note', text: item.text }
        : {
          type: 'tool', title: item.title, ok: item.state === 'ok', server: item.server, tool: item.tool, output: item.output,
          ...(item.state === 'running' || item.state === 'approval' ? { stopped: true } : {}),
          ...outcomeFields(item),
          ...durationField(item, now),
          ...(item.agent ? { agent: stoppedAgent(item.agent, now) } : {}),
        }];
    }),
    ...thoughts.map((thought) => thoughtStep(thought, now)),
  ]);
  const reasoning = reply.thoughts?.length ? reply.thoughts.map(thoughtText).filter(Boolean).join('\n\n')
    : [reply.reasoningDone, reply.reasoningRound || reply.reasoningKept || ''].filter(Boolean).join('\n\n');
  const changes = reply.changes || null;
  const todos = normalizeTodos(reply.todos);
  if (!text && !steps.length && !reasoning && !changes && !todos.length) return null;
  return { text, steps, reasoning, changes, todos, ...(reply.addOns?.length ? { addOns: reply.addOns } : {}) };
}

const sameTitle = (a, b) => typeof a === 'string' && typeof b === 'string'
  && a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/**
 * Main's steps of a finished reply (they carry no times) with the running time the window measured
 * for each call, and the thoughts between them ({ type: 'thought', durationMs, chars }; the words are
 * in the reply's `reasoning`). Main's steps and the live ones are in the same order, but main also
 * lists calls that never started (skipped, refused before running), so each of main's calls takes the
 * next live step with the same title. A subagent's own steps are matched the same way.
 */
export function timedSteps(steps, reply, now = Date.now()) {
  const thoughts = [...(reply?.thoughts || [])];
  const listed = Array.isArray(steps) || !thoughts.length ? steps : [];
  if (!Array.isArray(listed) || !reply || !Array.isArray(reply.items)) return steps;
  const thoughtsUpTo = (index) => {
    const found = [];
    while (thoughts.length && thoughts[0].before <= index) found.push(thoughtStep(thoughts.shift(), now));
    return found;
  };
  // Which live item one of main's steps is, or -1. An empty line is no note in main's list.
  let next = 0;
  const live = reply.items.map((item, index) => ({ item, index })).filter(({ item }) => item && (item.type === 'tool' || item.text?.trim()));
  const match = (step) => {
    if (step.type === 'note') return live[next]?.item.type === 'text' ? next : -1;
    return live.findIndex(({ item }, index) => index >= next && item.type === 'tool' && sameTitle(item.title, step.title));
  };
  const timed = listed.flatMap((step) => {
    const found = step && typeof step === 'object' && (step.type === 'tool' || step.type === 'note') ? match(step) : -1;
    if (found < 0) return [step];
    next = found + 1;
    const { item, index } = live[found];
    const before = thoughtsUpTo(index);
    if (step.type === 'note') return [...before, step];
    const own = { ...step, ...durationField(item, now) };
    if (item.agent && step.agent && typeof step.agent === 'object' && Array.isArray(step.agent.steps)) {
      own.agent = { ...step.agent, steps: timedSteps(step.agent.steps, item.agent, now) };
    }
    return [...before, own];
  });
  return [...timed, ...thoughtsUpTo(Infinity)];
}

/**
 * A finished subagent's step: folded, with how it ended and what it used, and its own steps drawn
 * like the reply's (they never hold another subagent: normalizeSteps drops those).
 */
function finishedAgentNode(step) {
  const agent = step.agent;
  const state = agent.status === 'stopped' ? 'stopped' : finishedState(step);
  const node = element('details', 'reply-step reply-agent');
  node.dataset.state = state;
  const head = element('summary', 'reply-step-summary');
  head.append(stepRow({ ...step, state }), element('span', 'reply-agent-meta', agentMeta(agent)));
  const list = element('div', 'reply-agent-items');
  list.append(...normalizeSteps(agent.steps, { nested: true }).map(finishedNode));
  if (state === 'error' && step.preview) list.append(element('div', 'reply-step-error', step.preview));
  node.append(head, list);
  return node;
}

function noteNode(text) {
  const note = element('div', 'reply-note md');
  note.append(renderMarkdown(text));
  return note;
}
// One entry of an open line: what was thought, what was said on the way, or a step.
function finishedNode(step) {
  if (step.type === 'thought') return thoughtNode(step.text || '');
  if (step.type === 'note') return noteNode(step.text);
  if (step.agent) return finishedAgentNode(step);
  const state = finishedState(step);
  const node = element(step.output ? 'details' : 'div', 'reply-step');
  node.dataset.state = state;
  const row = stepRow({ ...step, state });
  if (step.output) {
    const head = element('summary', 'reply-step-summary');
    head.append(row);
    node.append(head, outputNode(step.output));
  } else {
    node.append(row);
    // A failed call says why; a hook that blocked one says what it said, without alarm.
    if (state === 'error' && step.preview) node.append(element('div', 'reply-step-error', step.preview));
    else if (step.outcome === 'blocked' && step.preview) node.append(element('div', 'reply-step-why-detail', step.preview));
  }
  return node;
}

// The way of each finished reply, as long as the reply is there: a chat that is drawn again does not
// build hundreds of steps again.
const works = new WeakMap();
/**
 * What a finished reply did before its answer, in the order it happened: a folded line for each
 * stretch of thinking and tools, and what the model said between them. [] for nothing.
 */
export function renderReplyWork(message) {
  if (message?.role !== 'assistant') return [];
  const kept = works.get(message);
  if (kept && kept.steps === message.steps && kept.reasoning === message.reasoning) return kept.nodes;
  // Replies of the first versions kept only the names of the tools.
  const steps = message.steps?.length ? normalizeSteps(message.steps)
    : (message.tools || []).map((call) => ({ type: 'tool', title: '', server: call.server, tool: call.tool, ok: call.ok === true }));
  const nodes = replyStretches({ steps, reasoning: message.reasoning, thinkingMs: message.thinkingMs }).map((item) => {
    if (item.type === 'note') return noteNode(item.text);
    const shown = item.parts.filter((part) => (part.type === 'thought' ? part.text : part.title));
    // Nothing to open: a plain line on the same edge.
    if (!shown.length) return element('div', 'msg-steps-plain', item.line);
    const { node, list } = stretchNode(item.line);
    list.append(...shown.map(finishedNode));
    return node;
  });
  works.set(message, { steps: message.steps, reasoning: message.reasoning, nodes });
  return nodes;
}

// ---- A reply that reached a limit (lib/tool-loop.cjs `limit`) ------------------------------
// The follow-up Continue sends: written by the app, the same every time.
export const CONTINUE_PROMPT = 'Continue the task from where you stopped. Pick up exactly where your last reply left off, without repeating work that is already done.';

/**
 * The note under a reply that reached a limit, with Continue under it (only under the task's
 * newest reply). `onContinue` sends the fixed follow-up; it resolves to true once it was sent.
 */
export function renderLimitNote(message, { last = false, onContinue = null } = {}) {
  const text = limitText(message?.limit);
  if (!text) return null;
  const box = element('div', 'msg-limit');
  box.setAttribute('role', 'note');
  box.append(element('span', 'msg-limit-text', text));
  if (last && typeof onContinue === 'function') {
    const button = element('button', 'button secondary compact msg-limit-continue', 'Continue');
    button.type = 'button';
    button.addEventListener('click', () => {
      if (button.disabled) return;
      button.disabled = true;
      void Promise.resolve(onContinue()).catch(() => false).then((sent) => { if (!sent && button.isConnected) button.disabled = false; });
    });
    box.append(button);
  }
  return box;
}
