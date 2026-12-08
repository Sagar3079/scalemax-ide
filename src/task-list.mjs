/**
 * The sidebar's task list, without its DOM (src/task-menu-ui.js draws it): what a task remembers
 * about itself there (pinned, archived, named by the user, a reply not seen yet), what goes in
 * which section, and the name a task gets from its first message. Tested in test/task-list.test.mjs.
 */
import { isRecord, plainPreview, taskGroups } from './domain.mjs';

export const MAX_TASK_NAME = 120;
// A folder with more tasks than this shows the newest of them and a "Show all" button.
export const ROWS_SHOWN = 30;
const MAX_AUTO_TITLE = 46;

const when = (value) => (Number.isFinite(value) && value > 0 ? value : 0);

/** A task's marks as they are saved with it (src/app.js loadState): only the ones that are set. */
export function taskMarks(task) {
  const marks = {};
  if (!isRecord(task)) return marks;
  if (when(task.pinned)) marks.pinned = task.pinned;
  if (when(task.archived)) marks.archived = task.archived;
  if (task.named === true) marks.named = true;
  if (task.unread === true) marks.unread = true;
  return marks;
}

export const isPinned = (task) => when(task?.pinned) > 0;
export const isArchived = (task) => when(task?.archived) > 0;

/** The task to have on screen at start: the last one used that is not put away, or null. */
export function startTask(tasks) {
  return (Array.isArray(tasks) ? tasks : []).find((task) => !isArchived(task)) || null;
}

/**
 * The sidebar's sections: pinned tasks (the first pinned on top), the folders with theirs (and
 * chats from before tasks had folders), and the archived ones, the last one put away first.
 */
export function taskSections(tasks, currentTaskId) {
  const list = (Array.isArray(tasks) ? tasks : []).filter((task) => isRecord(task) && typeof task.id === 'string');
  const shown = (task) => Array.isArray(task.messages) && task.messages.length > 0;
  const archived = list.filter((task) => isArchived(task) && shown(task)).sort((left, right) => right.archived - left.archived);
  const live = list.filter((task) => !isArchived(task));
  const pinned = live.filter((task) => isPinned(task) && shown(task)).sort((left, right) => left.pinned - right.pinned);
  const { groups, legacy } = taskGroups(live.filter((task) => !pinned.includes(task)), currentTaskId);
  return { pinned, groups, legacy, archived };
}

/** The rows a long group shows: the newest, and the one on screen wherever it is. */
export function rowsShown(tasks, currentTaskId, { all = false, limit = ROWS_SHOWN } = {}) {
  if (all || tasks.length <= limit + 3) return tasks;
  return tasks.filter((task, index) => index < limit || task.id === currentTaskId);
}

/** A name the user typed: one line, no control characters (nor any that turn the text round), at most 120 characters; '' when nothing is left. */
export function cleanTaskName(value) {
  const line = String(value ?? '').replace(/[\u0000-\u001f\u007f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...line].slice(0, MAX_TASK_NAME).join('').trim();
}

const GREETING = /^(?:h+i+|hey+|hel+o+|hl+o+|yo+|hola|namaste|sup|test(?:ing)?|ok(?:ay)?|thanks?|thank you|good (?:morning|afternoon|evening)|are you (?:there|working)|you there)(?: (?:there|all|team|scalemax|bro|sir|again|everyone|dear|friend|buddy))*[\s!.?,…]*$/i;

/** True for a message that says hello and nothing else: it cannot name a task. */
export function isGreeting(text) {
  return typeof text === 'string' && text.length < 60 && GREETING.test(text.replace(/\s+/g, ' ').trim());
}

/** `text` cut between words, with "…" when something was cut. */
function cutTitle(text, max = MAX_AUTO_TITLE) {
  const letters = [...text];
  if (letters.length <= max) return text;
  const cut = letters.slice(0, max).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space >= max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.(-]+$/, '')}…`;
}

/** The name a message gives its task: its words without Markdown or pasted code, one short line. */
export function titleFromMessage(text) {
  const raw = typeof text === 'string' ? text : '';
  // Pasted code says little about what is asked; if there is nothing else, it has to do.
  const words = raw.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  const flat = (value) => plainPreview(value).replace(/\s+/g, ' ').trim();
  const plain = flat(words) || flat(raw) || raw.replace(/\s+/g, ' ').trim();
  // The first line, unless it is only a greeting or a word before the request itself.
  const lines = plainPreview(words).split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const first = lines.length > 1 ? lines.find((line) => !isGreeting(line) && line.length >= 12) || '' : '';
  const title = cutTitle(first || plain);
  return title ? title.charAt(0).toLocaleUpperCase() + title.slice(1) : '';
}

/**
 * The name a task takes as the user sends `text`, or '' to keep the one it has: its first message
 * names it; if that was only a greeting, the next one does. A name the user gave is never changed.
 * @param {object} task before the message is added
 * @param {{ pictures?: number }} extra how many pictures go with it
 */
export function autoTitle(task, text, { pictures = 0 } = {}) {
  if (!isRecord(task) || task.named === true) return '';
  const said = (Array.isArray(task.messages) ? task.messages : []).filter((message) => isRecord(message) && message.role === 'user');
  const greeted = said.length > 0 && said.every((message) => isGreeting(message.text))
    && String(task.title).toLowerCase() === titleFromMessage(said.at(-1).text).toLowerCase();
  if (said.length && !greeted) return '';
  return titleFromMessage(text) || (pictures ? (pictures === 1 ? 'Picture' : 'Pictures') : '');
}

/** The task `step` rows from the current one in the order the list shows them, round and round; '' for none. */
export function neighbourTask(ids, currentId, step) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return '';
  const at = list.indexOf(currentId);
  if (at < 0) return step > 0 ? list[0] : list.at(-1);
  if (list.length === 1) return '';
  return list[(at + step + list.length) % list.length];
}

/** The task to show after `id` left the list: the one under it, else over it, else ''. */
export function taskAfter(ids, id) {
  const at = ids.indexOf(id);
  if (at < 0) return ids[0] || '';
  return ids[at + 1] || ids[at - 1] || '';
}

/** Where `needle` is in `text`, as pieces to draw: [{ text, hit }]. Any case; every place it is. */
export function matchPieces(text, needle) {
  const whole = typeof text === 'string' ? text : '';
  const find = typeof needle === 'string' ? needle.trim().toLowerCase() : '';
  const lower = whole.toLowerCase();
  // A letter that changes length in lower case (İ) would shift the places found.
  if (!find || lower.length !== whole.length) return whole ? [{ text: whole, hit: false }] : [];
  const pieces = [];
  let from = 0;
  for (let at = lower.indexOf(find); at >= 0; at = lower.indexOf(find, from)) {
    if (at > from) pieces.push({ text: whole.slice(from, at), hit: false });
    pieces.push({ text: whole.slice(at, at + find.length), hit: true });
    from = at + find.length;
  }
  if (from < whole.length) pieces.push({ text: whole.slice(from), hit: false });
  return pieces;
}

/** The window's title: the task's name, then the app's. */
export function windowTitle(title) {
  const name = cleanTaskName(title);
  return name ? `${name} — ScaleMax` : 'ScaleMax';
}

/** The tasks with a reply not seen yet. Kept with the tasks themselves, so it outlives a restart. */
export class UnreadTasks extends Set {
  /** @param {() => object[]} tasksOf the tasks as they are now */
  constructor(tasksOf) {
    super();
    this.tasksOf = tasksOf;
    for (const task of tasksOf()) if (task?.unread === true) super.add(task.id);
  }
  add(id) {
    const task = this.tasksOf().find((item) => item?.id === id);
    if (task) task.unread = true;
    return super.add(id);
  }
  delete(id) {
    const task = this.tasksOf().find((item) => item?.id === id);
    if (task) delete task.unread;
    return super.delete(id);
  }
}
