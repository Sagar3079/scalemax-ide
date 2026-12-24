'use strict';

// What main keeps of a reply it saves itself: one whose window closed (lib/background.cjs) and
// every run of a schedule (lib/automations.cjs). The window's list is src/task-fields.mjs
// (MESSAGE_FIELDS: the fields with `from`), which checks each value again when it takes the
// message in; test/task-fields.test.mjs fails when a field is in one list and not in the other.

const MAX_TOOLS = 32;
const MAX_STEPS = 200;
const MAX_REASONING = 64 * 1024;
const MAX_PREAMBLE = 64 * 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolSummaries(value) {
  return Array.isArray(value) ? value.filter((item) => isRecord(item) && typeof item.tool === 'string').slice(0, MAX_TOOLS)
    .map((item) => ({ server: typeof item.server === 'string' ? item.server.slice(0, 64) : '', tool: item.tool.slice(0, 128), ok: item.ok === true })) : [];
}

/** The fields of the assistant message made from what provider:send answered (`data`). */
function replyFields(data) {
  const fields = {};
  if (!isRecord(data)) return fields;
  const tools = toolSummaries(data.toolCalls);
  if (tools.length) fields.tools = tools;
  if (Array.isArray(data.steps) && data.steps.length) fields.steps = data.steps.filter(isRecord).slice(0, MAX_STEPS);
  if (isRecord(data.changes)) fields.changes = data.changes;
  if (Number.isSafeInteger(data.thinkingMs) && data.thinkingMs >= 0) fields.thinkingMs = data.thinkingMs;
  if (typeof data.reasoning === 'string' && data.reasoning.trim()) fields.reasoning = data.reasoning.slice(0, MAX_REASONING);
  if (isRecord(data.metrics)) fields.metrics = data.metrics;
  if (data.plan === true) fields.plan = true;
  if (isRecord(data.limit)) fields.limit = data.limit;
  if (Array.isArray(data.todos) && data.todos.length) fields.todos = data.todos;
  if (Array.isArray(data.addOns) && data.addOns.length) fields.addOns = data.addOns;
  return fields;
}

/** The fields the answer adds to the user message it belongs to: what was put in front of it. */
function questionFields(data) {
  return isRecord(data) && typeof data.preamble === 'string' && data.preamble ? { preamble: data.preamble.slice(0, MAX_PREAMBLE) } : {};
}

/** What ScaleMax says under a reply that ended well, or '' (the window has the same words). */
function filterNotice(data) {
  return isRecord(data) && data.cutBy === 'filter' ? 'The model\'s provider stopped this answer here.' : '';
}

module.exports = { replyFields, questionFields, filterNotice };
