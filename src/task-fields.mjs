/**
 * What is kept of a chat, of its messages and of a schedule's run: the one list, with the check
 * of every field. A field that is not in it is lost at the next start.
 *
 * Used where the window reads or makes them: loading the saved chats and adding a message
 * (src/app.js loadState, appendMessage), a run or reply main saved (src/scheduler.js mergeRun) and
 * a fork (src/sessions.mjs forkedTask). Main saves a reply by itself when no window has it, and
 * every run of a schedule: lib/reply-fields.cjs is its half of the list, for lib/background.cjs
 * replyMessage and lib/automations.cjs. test/task-fields.test.mjs fails when the two differ.
 *
 * Pure (no DOM, no bridge).
 */
import {
  isNotesCommand, isRecord, INTERRUPTIONS, MAKING_KINDS, NOTES_WORDS, normalizeChanges, normalizeCompaction, normalizeElapsed, normalizeLimit, normalizeMessageFiles,
  normalizeMessageImages, normalizeMetrics, normalizeSteps, normalizeTaskFolder, normalizeTodos, storedTaskMode, taskTitleParts,
} from './domain.mjs';
import { normalizeReplyFiles } from './file-kinds.mjs';
import { normalizeMakingFrom, normalizeMediaItems, normalizeMediaJob } from './media-job.mjs';
import { taskMarks } from './task-list.mjs';

const MAX_REASONING = 64 * 1024;
const MAX_WORDS = 64 * 1024;
const MAX_NOTICE = 300;
const MAX_TOOLS = 32;
const MAX_QUEUED = 50;
// The name of a custom slash command a user message was the prompt of (lib/slash-commands.cjs NAME).
export const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9_.-]{0,63}){0,2}$/;
// The request id main saved a reply or a run under (lib/automations.cjs).
export const RUN_MARKER = /^[A-Za-z0-9._:-]{1,160}$/;
const AUTOMATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
// A saved provider (lib/provider.cjs PROFILE_ID).
const PROVIDER_ID = /^[a-z0-9-]{1,40}$/;

// ---- Checks ------------------------------------------------------------------------------------
// Each gives the value to keep, or undefined for nothing.

const some = (list) => (list.length ? list : undefined);
const present = (value) => value ?? undefined;
const yes = (value) => (value === true ? true : undefined);
const matching = (pattern) => (value) => (typeof value === 'string' && pattern.test(value) ? value : undefined);

/** The tools a reply called: [{ server, tool, ok }], at most 32. */
export function normalizeToolSummaries(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => isRecord(item) && typeof item.tool === 'string').slice(0, MAX_TOOLS).map((item) => ({
    server: typeof item.server === 'string' ? item.server.slice(0, 64) : '',
    tool: item.tool.slice(0, 128),
    ok: item.ok === true,
  }));
}

// An add-on's id ("documents", "app:linear", "mcp:my-server"; lib/add-ons.cjs) and a tool's name.
const ADD_ON_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_ADD_ONS = 64;
const MAX_ADD_ON_TOOLS = 128;
const names = (value, pattern, max) => [...new Set((Array.isArray(value) ? value : []).filter((item) => typeof item === 'string' && pattern.test(item)))].slice(0, max);

/** The add-ons a reply switched on, in that order: [{ id, tools? }] (`tools`: only these of a big one). */
export function normalizeAddOns(value) {
  const result = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || !ADD_ON_ID.test(item.id) || result.some((known) => known.id === item.id)) continue;
    const tools = names(item.tools, TOOL_NAME, MAX_ADD_ON_TOOLS);
    result.push({ id: item.id, ...(tools.length ? { tools } : {}) });
    if (result.length === MAX_ADD_ONS) break;
  }
  return result;
}

/** The add-ons the user switched off or on for one chat: { off: [id], on: [id] }, or null for neither. */
export function normalizeAddOnChoice(value) {
  if (!isRecord(value)) return null;
  const off = names(value.off, ADD_ON_ID, MAX_ADD_ONS);
  const on = names(value.on, ADD_ON_ID, MAX_ADD_ONS).filter((id) => !off.includes(id));
  return off.length || on.length ? { off, on } : null;
}

/**
 * A chat's add-ons as its next request sends them (lib/add-ons.cjs): { off, on, loaded }. `loaded`:
 * what its replies switched on, each once, in the order it was first used, with the tools picked from
 * a big one in the order they came. The order matters: the request then starts like the one before
 * it, and the provider reads that part from its cache.
 */
export function requestAddOns(task) {
  const { off, on } = normalizeAddOnChoice(task?.addOns) || { off: [], on: [] };
  const loaded = [];
  for (const message of Array.isArray(task?.messages) ? task.messages : []) {
    if (!isRecord(message) || message.role !== 'assistant') continue;
    for (const item of normalizeAddOns(message.addOns)) {
      if (off.includes(item.id)) continue;
      const known = loaded.find((entry) => entry.id === item.id);
      if (!known) loaded.push(item);
      else if (known.tools || item.tools) known.tools = [...new Set([...(known.tools || []), ...(item.tools || [])])];
    }
  }
  return { off, on, loaded };
}

/** Messages waiting for the running reply to end: [{ id, text, images?, files?, command?, typed?, time? }]. */
export function normalizeQueue(value) {
  const queue = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || !RUN_MARKER.test(item.id) || typeof item.text !== 'string' || queue.some((known) => known.id === item.id)) continue;
    const { images, files, command, typed } = messageFields(item, 'user');
    if (!item.text.trim() && !images && !files) continue;
    queue.push({
      id: item.id, text: item.text,
      ...(images ? { images } : {}), ...(files ? { files } : {}), ...(command ? { command } : {}), ...(typed !== undefined ? { typed } : {}),
      ...(Number.isFinite(item.time) ? { time: item.time } : {}),
    });
    if (queue.length === MAX_QUEUED) break;
  }
  return queue;
}

// ---- Messages ----------------------------------------------------------------------------------

/**
 * Every field of a message besides its role, text and time.
 *   role  only messages of this role have it
 *   from  a reply's: the name it has in what provider:send answers. Main keeps exactly these when
 *         it saves a reply or a run itself (lib/reply-fields.cjs)
 *   read  (value, { role, kept }): what is kept, undefined for nothing; `kept`: the fields before it
 */
export const MESSAGE_FIELDS = Object.freeze({
  tools: { from: 'toolCalls', read: (value) => some(normalizeToolSummaries(value)) },
  // What the reply did on the way (files read, commands run and their output).
  steps: { role: 'assistant', from: 'steps', read: (value) => some(normalizeSteps(value)) },
  // It was stopped, failed or cut off part way (the next request tells the model so).
  interrupted: { role: 'assistant', read: (value) => (INTERRUPTIONS.includes(value) ? value : undefined) },
  // The files the reply changed in its folder (lib/checkpoints.cjs keeps their versions).
  changes: { role: 'assistant', from: 'changes', read: (value) => present(normalizeChanges(value)) },
  // "Thought for Ns" and any thinking text stay with the answer across restarts.
  thinkingMs: { role: 'assistant', from: 'thinkingMs', read: (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined) },
  reasoning: { role: 'assistant', from: 'reasoning', read: (value) => (typeof value === 'string' && value.trim() ? value.slice(0, MAX_REASONING) : undefined) },
  // How long the reply took, from Send to its end.
  elapsedMs: { role: 'assistant', read: (value) => present(normalizeElapsed(value)) },
  // How long the first word took (src/meter-ui.js firstWordOf): the Usage tab still says it after a restart.
  firstWordMs: { role: 'assistant', read: (value) => present(normalizeElapsed(value)) },
  metrics: { role: 'assistant', from: 'metrics', read: (value) => present(normalizeMetrics(value)) },
  // Written in Plan: nothing was changed, and the card offering to run it stays under the reply…
  plan: { role: 'assistant', from: 'plan', read: yes },
  // …unless it was run already: the card then says so instead of offering it again.
  planRun: { role: 'assistant', read: (value, { kept }) => (kept.plan ? yes(value) : undefined) },
  // It stopped at its round or time limit: the note (and Continue) stay under it.
  limit: { role: 'assistant', from: 'limit', read: (value) => present(normalizeLimit(value)) },
  todos: { role: 'assistant', from: 'todos', read: (value) => some(normalizeTodos(value)) },
  // The add-ons the reply switched on: the next request offers their tools again.
  addOns: { role: 'assistant', from: 'addOns', read: (value) => some(normalizeAddOns(value)) },
  images: { role: 'user', read: (value) => some(normalizeMessageImages(value)) },
  // The user's attached files; under a reply, the files its commands made once they were looked for
  // (src/files-ui.js), an empty list included.
  files: { read: (value, { role }) => (role === 'user' ? some(normalizeMessageFiles(value)) : present(normalizeReplyFiles(value))) },
  // The custom slash command this message is the prompt of: a Retry sends it as that command again.
  command: { role: 'user', read: matching(COMMAND_NAME) },
  // What the user typed when the sent text is not theirs (domain.mjs typedWords).
  typed: { role: 'user', read: (value) => (typeof value === 'string' ? value.slice(0, MAX_WORDS) : undefined) },
  // What ScaleMax put in front of the message when it was sent (the date, the folder, …). It is
  // sent again exactly like this, so the start of the conversation never changes.
  preamble: { role: 'user', from: 'preamble', read: (value) => (typeof value === 'string' && value ? value.slice(0, MAX_WORDS) : undefined) },
  // Generated images and videos (files stay in the app's media folder).
  media: { read: (value) => some(normalizeMediaItems(value)) },
  mediaRequest: { read: (value) => (typeof value === 'string' && value ? value.slice(0, 300) : undefined) },
  mediaJob: { read: (value) => present(normalizeMediaJob(value)) },
  // A note from ScaleMax under a reply (why it failed, for example).
  notice: { read: (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_NOTICE) : undefined) },
  // The run or reply main saved it with (lib/automations.cjs): main stops adding it to what this
  // window saves once it sees this mark, and one copy of a reply is kept.
  run: { read: matching(RUN_MARKER) },
  // Saved by main (lib/background.cjs): a window copy under the same run id gives way to it.
  main: { role: 'assistant', read: yes },
});

/** The fields of a message in `source` that are kept for its `role`, checked; the others are left out. */
export function messageFields(source, role) {
  const kept = {};
  if (!isRecord(source)) return kept;
  for (const [key, field] of Object.entries(MESSAGE_FIELDS)) {
    if ((field.role && field.role !== role) || !Object.hasOwn(source, key)) continue;
    const value = field.read(source[key], { role, kept });
    if (value !== undefined) kept[key] = value;
  }
  return kept;
}

/** A saved message as the window keeps it, or null when it is none. */
export function readMessage(value, now = Date.now()) {
  if (!isRecord(value) || !['user', 'assistant'].includes(value.role) || typeof value.text !== 'string') return null;
  return { role: value.role, text: value.text, time: Number.isFinite(value.time) ? value.time : now, ...messageFields(value, value.role) };
}

// ---- Chats -------------------------------------------------------------------------------------

const mark = (key) => (value) => taskMarks({ [key]: value })[key];

/**
 * Every field of a chat besides its id, title, messages and times (and `versions`, which
 * src/versions.mjs takes apart and puts back).
 *   fork  a copy of the chat has it too
 *   read  (value, { messages }): what is kept, undefined for nothing
 */
export const TASK_FIELDS = Object.freeze({
  folder: { fork: true, read: (value) => present(normalizeTaskFolder(value)) },
  // Pinned, archived, named by the user, a reply not seen yet (src/task-list.mjs).
  pinned: { read: mark('pinned') },
  archived: { read: mark('archived') },
  named: { read: mark('named') },
  unread: { read: mark('unread') },
  // The product it was started in, from when there were two: kept as it is.
  mode: { fork: true, read: (value) => present(storedTaskMode({ mode: value })) },
  // Plan: replies in it may look but not change anything.
  plan: { fork: true, read: yes },
  // Its message box makes pictures ('image') or videos ('video'); a new chat, a copy too, is a chat.
  making: { read: (value) => (MAKING_KINDS.includes(value) ? value : undefined) },
  // …with a model of another saved provider than the one chats use: { profileId, model }.
  makingBy: { read: (value) => (isRecord(value) && PROVIDER_ID.test(value.profileId) && typeof value.model === 'string' && value.model
    ? { profileId: value.profileId, model: value.model.slice(0, 256) } : undefined) },
  // …and what the next one starts from: the picture to change, the video's first one.
  makingFrom: { read: (value) => present(normalizeMakingFrom(value)) },
  addOns: { fork: true, read: (value) => present(normalizeAddOnChoice(value)) },
  // Messages waiting for the reply that runs (only the window has them; none of it is sent yet).
  queue: { read: (value) => some(normalizeQueue(value)) },
  // The schedule whose runs this chat collects (lib/automations.cjs).
  automationId: { read: matching(AUTOMATION_ID) },
  // The summary of older turns, while some turn after it is left.
  compaction: { fork: true, read: (value, { messages }) => {
    const compaction = normalizeCompaction(value);
    return compaction && compaction.through < messages.length ? compaction : undefined;
  } },
  // The separate worktree it works in (src/gitflow-ui.js).
  worktree: { fork: true, read: (value) => present(normalizeWorktree(value)) },
});

/** The fields of `task` that are kept beside `messages`, checked. `fork`: only those a copy takes along. */
export function taskFields(task, messages, { fork = false } = {}) {
  const kept = {};
  if (!isRecord(task)) return kept;
  for (const [key, field] of Object.entries(TASK_FIELDS)) {
    if ((fork && !field.fork) || !Object.hasOwn(task, key)) continue;
    const value = field.read(task[key], { messages });
    if (value !== undefined) kept[key] = value;
  }
  return kept;
}

// Names the app gave in an earlier version, in the words of this one: a copy was a "(fork)", and the chat
// that wrote the project notes was called after the command. A name of the user's own stays.
function readTitle({ title, named }) {
  if (named === true) return title;
  const { title: bare, fork } = taskTitleParts(title);
  return fork ? `${bare} (copy)` : isNotesCommand(title) ? NOTES_WORDS : title;
}

/** The saved chats as the window keeps them; anything that is not a chat is dropped. */
export function readTasks(value, now = Date.now()) {
  if (!Array.isArray(value)) return [];
  return value.filter((task) => isRecord(task) && typeof task.id === 'string' && typeof task.title === 'string').map((task) => {
    const messages = (Array.isArray(task.messages) ? task.messages : []).map((message) => readMessage(message, now)).filter(Boolean);
    return {
      id: task.id, title: readTitle(task), messages,
      createdAt: Number.isFinite(task.createdAt) ? task.createdAt : now,
      updatedAt: Number.isFinite(task.updatedAt) ? task.updatedAt : now,
      ...taskFields(task, messages),
    };
  });
}

const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/;
const BRANCH = /^[A-Za-z0-9._/-]{1,120}$/;
/**
 * The separate worktree a task works in (src/gitflow-ui.js), as kept with the task:
 * { path, branch, base, mainRoot, mainName, createdAt, removed? }, or null when unusable.
 */
export function normalizeWorktree(value) {
  if (!isRecord(value)) return null;
  const { path, branch, base, mainRoot, mainName } = value;
  if (typeof path !== 'string' || path.length > 4096 || !ABSOLUTE.test(path)) return null;
  if (typeof mainRoot !== 'string' || mainRoot.length > 4096 || !ABSOLUTE.test(mainRoot)) return null;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return null;
  const worktree = {
    path,
    branch,
    base: typeof base === 'string' && BRANCH.test(base) ? base : null,
    mainRoot,
    mainName: typeof mainName === 'string' && mainName.trim() ? mainName.slice(0, 256) : mainRoot.split(/[\\/]/).filter(Boolean).pop() || mainRoot,
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : 0,
  };
  if (value.removed === true) worktree.removed = true;
  return worktree;
}
