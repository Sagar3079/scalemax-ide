/**
 * The work of a reply between its words, as one line a stretch: "Thought 6 s, read 3 files,
 * searched once". A stretch is every thought and tool call up to the next thing the model says.
 * Pure (no DOM, no bridge): src/reply-ui.js draws it, live and under finished replies.
 */
import { stepOutcome, toolActivity, toolCallGroups } from './domain.mjs';

// Said another way in the line than in a step of its own.
const WORDS = {
  'Workspace\u0000search': (count) => (count === 1 ? 'searched once' : `searched ${count} times`),
  'Workspace\u0000edit_file': (count) => (count === 1 ? 'made an edit' : `made ${count} edits`),
  'Add-ons\u0000use_addon': (count) => (count === 1 ? 'turned on an add-on' : `turned on ${count} add-ons`),
};
const lowerFirst = (text) => (text ? text[0].toLowerCase() + text.slice(1) : text);
const upperFirst = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

/** How long something took, in words: "0.4 s", "6 s", "1 min 12 s", "2 h 5 min"; '' for no duration. */
export function spanText(ms, { whole = false } = {}) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (!whole && ms < 100) return 'under 0.1 s';
  if (!whole && ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

// "read 3 files", "ran 2 commands (1 failed)", "used GitHub 3 times" for each kind of call.
function callWords(calls) {
  const known = [];
  const others = new Map();
  let stopped = false;
  for (const each of calls) {
    // One that was cut off ran; it did not fail. The end of the line says it was stopped.
    stopped ||= each.stopped === true;
    const call = each.stopped ? { ...each, ok: true } : each;
    const own = Boolean(WORDS[`${call.server}\u0000${call.tool}`]);
    if (own || !call.tool || toolActivity(call.server, call.tool).friendly) known.push(call);
    else others.set(call.server || call.tool, (others.get(call.server || call.tool) || 0) + 1);
  }
  const words = toolCallGroups(known.filter((call) => call.tool)).map((group) => {
    const say = WORDS[`${group.server}\u0000${group.tool}`];
    const done = group.count - group.failed - group.declined;
    if (say && done === group.count) return say(done);
    // Nobody let it run (denied, Plan, a hook).
    if (group.declined === group.count) return `did not ${lowerFirst(group.label).replace(/(?: ×\d+)? · .+$/, '')}`;
    // Some of them failed: how many there were, and how many of those ("ran 2 commands (1 failed)").
    const ran = group.count - group.declined;
    const label = done > 0 && group.failed
      ? `${toolCallGroups(Array.from({ length: ran }, () => ({ server: group.server, tool: group.tool, ok: true })))[0].label} · ${group.failed} failed${group.declined ? `, ${group.declined} not run` : ''}`
      : group.label;
    return lowerFirst(label).replace(/ · (.+)$/, ' ($1)');
  });
  for (const [name, count] of others) {
    if (name === 'Hooks') words.push(count === 1 ? 'ran a hook' : `ran ${count} hooks`);
    else words.push(`used ${name}${count > 1 ? ` ${count} times` : ''}`);
  }
  // Steps of very old replies carry only their title.
  const bare = known.filter((call) => !call.tool).length;
  if (bare) words.push(bare === 1 ? 'did one step' : `did ${bare} steps`);
  if (stopped) words.push('stopped');
  return words;
}

/**
 * The line of one stretch: `ms` is how long the model thought in it (0 or null: not at all or not
 * known), `calls` its tool calls that ended ({ server, tool, ok, outcome?, stopped? }). '' for nothing yet.
 */
export function workLine({ ms = 0, calls = [] } = {}) {
  const words = callWords(calls);
  if (Number.isFinite(ms) && ms > 0) words.unshift(`thought ${spanText(Math.max(1000, ms), { whole: true })}`);
  return upperFirst(words.join(', '));
}

// The apps of the ScaleMax key all come through one server (lib/hub-connectors.cjs SERVER_ID). Which
// one a call went to stands in its title: "CoinGecko · get-coin-info".
const APPS_SERVER = 'ScaleMax Connectors';
const appOf = (step) => /^(.{1,60}?) · /.exec(step.title || '')?.[1] || 'a connected app';

/** The call of a kept step as `workLine` counts it. */
export function callOf(step) {
  const outcome = stepOutcome(step);
  return { server: step.server === APPS_SERVER ? appOf(step) : step.server || '', tool: step.tool || '', ok: step.ok === true, ...(outcome ? { outcome } : {}), ...(step.stopped ? { stopped: true } : {}) };
}

/**
 * The thinking of a reply cut to its thoughts. Main keeps it as one text, each thought trimmed and a
 * blank line between them; the steps carry how long each was. null when the two do not fit together.
 */
export function cutReasoning(reasoning, thoughts) {
  const text = typeof reasoning === 'string' ? reasoning : '';
  const long = thoughts.filter((thought) => thought.chars > 0);
  if (long.reduce((sum, thought) => sum + thought.chars, 0) + Math.max(0, long.length - 1) * 2 !== text.length) return null;
  let at = 0;
  return thoughts.map((thought) => {
    if (!(thought.chars > 0)) return '';
    const part = text.slice(at, at + thought.chars);
    at += thought.chars + 2;
    return part;
  });
}

/**
 * A finished reply's way to its answer, in the order it happened:
 *   { type: 'note', text }                  what the model said on the way
 *   { type: 'work', line, parts }           a stretch: parts are { type: 'thought', text, ms } and steps
 * `steps` are kept steps (domain.mjs normalizeSteps). Without a time for each thought (a reply main
 * kept, or one from an earlier version) all the thinking belongs to the first stretch. `thinkingMs`
 * is the time of all model calls, writing included, so without a word of thinking it says nothing.
 */
export function replyStretches({ steps = [], reasoning = '', thinkingMs = 0 } = {}) {
  const thoughts = steps.filter((step) => step.type === 'thought');
  const texts = thoughts.length ? cutReasoning(reasoning, thoughts) : null;
  const whole = typeof reasoning === 'string' ? reasoning.trim() : '';
  const parts = [];
  if (!thoughts.length && whole) parts.push({ type: 'thought', text: whole, ms: thinkingMs || 0 });
  let next = 0;
  for (const step of steps) {
    if (step.type !== 'thought') {
      parts.push(step);
      continue;
    }
    // The texts do not fit the times: the first thought shows all of it.
    parts.push({ type: 'thought', text: texts ? texts[next] : next === 0 ? whole : '', ms: step.durationMs || 0 });
    next += 1;
  }
  const result = [];
  let work = null;
  for (const part of parts) {
    if (part.type === 'note') {
      result.push(part);
      work = null;
      continue;
    }
    if (!work) {
      work = { type: 'work', line: '', parts: [] };
      result.push(work);
    }
    work.parts.push(part);
  }
  for (const item of result) {
    if (item.type !== 'work') continue;
    const ms = item.parts.reduce((sum, part) => sum + (part.type === 'thought' ? part.ms : 0), 0);
    item.line = workLine({ ms, calls: item.parts.filter((part) => part.type === 'tool').map(callOf) }) || 'Thinking';
  }
  return result;
}
