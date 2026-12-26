/**
 * The words of the Schedule page, worked out without a page: when a schedule runs, where and under
 * which permission, and a point in time as short as it can be said. src/app.js draws the rows,
 * src/scheduler.js the lines about its runs. Times are written as everywhere in the app (src/home.mjs).
 */
import { fullDay, hourText } from './home.mjs';

/** "27 Dec, 09:00"; the year only when it is another one. */
export function shortTime(time, { now = Date.now() } = {}) {
  return `${fullDay(time, now)}, ${hourText(time)}`;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** When it runs: "Every Monday, 09:00", "Every hour at :15", "Once, 27 Dec, 09:00". */
export function scheduleText(automation, options = {}) {
  const clock = String(automation?.time || '');
  switch (automation?.schedule) {
    case 'once': return `Once, ${Number.isFinite(automation.runAt) ? shortTime(automation.runAt, options) : clock}`;
    case 'hourly': return `Every hour at :${String(automation.time || '00:00').slice(3)}`;
    case 'weekly': return `Every ${DAYS[automation.dayOfWeek] || 'week'}, ${clock}`;
    case 'monthly': return `Day ${automation.dayOfMonth} of every month, ${clock}`;
    case 'interval': return `Every ${automation.intervalMinutes === 1 ? 'minute' : `${automation.intervalMinutes} minutes`}`;
    default: return `Every day, ${clock}`;
  }
}

// What each permission means for a run, which often has nobody to ask: `row` in the list, `hint` under the choice.
const PERMISSIONS = Object.freeze({
  basic: { row: 'asks before changes', hint: 'Reading runs by itself. A change or a command asks in the window. With no window open it is refused.' },
  manual: { row: 'asks before every step', hint: 'Every step asks in the window. With no window open it is refused.' },
  plan: { row: 'changes nothing', hint: 'It only reads. Nothing in the folder changes.' },
  bypass: { row: 'never asks', hint: 'Changes files and runs commands without asking, also with no window open. What always asks, such as sending mail, is refused then.' },
});

// The same where commands have no sandbox to run in (Windows): each one asks, whatever is chosen.
const NO_SANDBOX = Object.freeze({
  bypass: { row: 'asks before commands', hint: 'Changes files without asking. Commands always ask, so with no window open they are refused.' },
});

const permissionOf = (permission, fallback, sandbox) => {
  const name = [permission, fallback].find((each) => Object.hasOwn(PERMISSIONS, String(each))) || 'basic';
  return (sandbox === false && NO_SANDBOX[name]) || PERMISSIONS[name];
};

/** What the chosen permission means for a run. `sandbox: false`: commands always ask here. */
export const permissionHint = (permission, { sandbox = null } = {}) => permissionOf(permission, 'basic', sandbox).hint;

/** The folder a schedule works in, or null: its own; one made before each had its own works where its chat does (lib/automations.cjs folderOf). */
export function scheduleFolder(automation, chats = []) {
  if (automation && 'folder' in automation) return automation.folder || null;
  return chats.find((chat) => chat.automationId === automation?.id)?.folder || null;
}

/** Where it runs and what it asks: "In my-shop, asks before changes". `folder`: scheduleFolder; `fallback`: the permission of a schedule made before each had its own. */
export function whereText(automation, fallback = 'basic', { sandbox = null, folder = scheduleFolder(automation) } = {}) {
  const { row } = permissionOf(automation?.permission, fallback, sandbox);
  return `${folder ? `In ${folder.name}` : 'Without a folder'}, ${row}`;
}
