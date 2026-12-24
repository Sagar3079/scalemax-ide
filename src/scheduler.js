/**
 * ScaleMax IDE: the window's side of automations. The main process fires them
 * (lib/automations.cjs), also while no window is open; this window edits them (src/app.js),
 * asks for Run now, sends the instructions runs use, and takes in what main tells it after every
 * run: the automations' status and history, and the run's messages for its task.
 */
import {
  isRecord, normalizeAutomations, buildSystemPrompt, requestTemperature, requestReasoning, normalizeTaskFolder,
} from './domain.mjs';
import { RUN_MARKER, readMessage } from './task-fields.mjs';
import { shortTime } from './schedule-view.mjs';

const MAX_TEXT = 100000;

let started = null;

function bridge() {
  return globalThis.window?.scalemaxAPI?.automations || null;
}

/**
 * What runs are sent with: the user's own instructions (built here, where the expert, skill and
 * custom catalogs are), the temperature and the reasoning setting, the same as chat uses. How the
 * agent works and the permission a run has are main's to say (lib/project-notes.cjs).
 */
export function automationContext(app) {
  const settings = app.settings;
  const systemPrompt = typeof app.buildSystemPrompt === 'function' ? app.buildSystemPrompt(settings) : buildSystemPrompt(settings);
  const context = { systemPrompt, reasoning: requestReasoning(settings) };
  const temperature = requestTemperature(settings);
  if (temperature !== undefined) context.temperature = temperature;
  return context;
}

/**
 * Main's automations taken into the window's list: a record main has is replaced by main's copy
 * unless the window changed it since (a newer `editedAt`, its save still on the way); one only
 * the window has was just made here, and one only main has was just deleted here.
 */
export function mergeAutomations(own, incoming) {
  const sent = new Map((Array.isArray(incoming) ? incoming : []).filter(isRecord).map((record) => [record.id, record]));
  const fresh = new Map(normalizeAutomations(incoming).map((record) => {
    // Main decides when a schedule fires: its next slot is shown as main has it, also one that
    // comes due this very moment. (normalizeAutomations moves a passed slot on to the next one,
    // which is right for a state file read at start-up, but here the row would then show a time
    // main never fires at, and the run main is about to start would look early.)
    const nextRun = sent.get(record.id)?.nextRun;
    if (record.active && Number.isFinite(nextRun)) {
      record.nextRun = nextRun;
      record.pendingCatchUp = sent.get(record.id).pendingCatchUp === true;
    }
    return [record.id, record];
  }));
  return (Array.isArray(own) ? own : []).map((record) => {
    const main = fresh.get(record.id);
    if (!main) return record;
    return (main.editedAt || 0) >= (record.editedAt || 0) ? main : record;
  });
}

// ---- What the Automation view shows (src/app.js renderAutomations and the form) --------------

/** The permission an automation's runs work under, as the row and the form name it. */
export const AUTOMATION_PERMISSION_LABELS = Object.freeze({
  plan: 'Plan', manual: 'Ask before every tool', basic: 'Ask before changes', bypass: 'Never ask',
});

/**
 * How many steps the user themselves did not allow in a run (`note`: lib/automations.cjs, "1 tool
 * call denied: by you"); 0 when some step had nobody to ask, so that an answer is still missing.
 */
export function stepsNotAllowed(note) {
  return Number(/^(\d+) tool calls? denied: by you$/.exec(String(note || '').trim())?.[1]) || 0;
}
const steps = (count) => `${count} ${count === 1 ? 'step' : 'steps'}`;

/** How a run went, as the row and its history say it ('denied' runs need approval, or the user said no). */
export function automationStatusLabel(status, note = '') {
  const refused = status === 'denied' ? stepsNotAllowed(note) : 0;
  if (refused) return `Done, ${steps(refused)} not allowed`;
  return { denied: 'Needs approval', success: 'Done', error: 'Failed', interrupted: 'Stopped' }[status] || 'Not run yet';
}

/**
 * An automation's status line in the list. `live`: what its run in progress does now ('running',
 * or 'waiting' for an approval in this window), from main; it is shown as a state tag
 * ({ state: 'working' | 'waiting', text }) in place of how the last run went.
 */
export function automationStatusLine(automation, live = null, formatTime = shortTime) {
  const next = automation?.active && Number.isFinite(automation.nextRun)
    ? `Next ${formatTime(automation.nextRun)}` : (automation?.active ? 'Not scheduled' : 'Paused');
  const last = Number.isFinite(automation?.lastRun) ? ` ${formatTime(automation.lastRun)}` : '';
  const tag = live === 'waiting' ? { state: 'waiting', text: 'Waiting for approval' }
    : live === 'running' ? { state: 'working', text: 'Running…' } : null;
  return { tag, text: `${tag ? '' : `${automationStatusLabel(automation?.lastStatus, automation?.history?.[0]?.note)}${last} · `}${next}` };
}

/** One line about a past run: "<time> · Done: <preview>", "<time> · Needs approval (<note>): …". */
export function automationHistoryLine(entry, formatTime = shortTime) {
  const status = `${automationStatusLabel(entry?.status, entry?.note)}${entry?.status === 'denied' && entry.note && !stepsNotAllowed(entry.note) ? ` (${entry.note})` : ''}`;
  return `${formatTime(entry?.time)} · ${status}${entry?.preview ? `: ${entry.preview}` : ''}`;
}

/**
 * The folders the form offers, each once ({ name, path }): the current task's folder first, then
 * the recent folders main remembers, then folders other automations work in.
 */
export function automationFolderChoices({ current = null, recent = [], automations = [] } = {}) {
  const seen = new Set();
  const choices = [];
  const add = (folder) => {
    if (!isRecord(folder) || typeof folder.path !== 'string' || !folder.path || seen.has(folder.path)) return;
    seen.add(folder.path);
    const name = typeof folder.name === 'string' && folder.name ? folder.name : folder.path.split('/').filter(Boolean).pop() || folder.path;
    choices.push({ name, path: folder.path });
  };
  add(current);
  for (const folder of Array.isArray(recent) ? recent : []) add(folder);
  for (const automation of Array.isArray(automations) ? automations : []) add(automation?.folder);
  return choices;
}

// One message of a run (or of a chat reply main finished while no window had it, lib/background.cjs)
// as the window keeps it: every field src/task-fields.mjs lists.
function runMessage(value) {
  if (!isRecord(value) || typeof value.run !== 'string' || !RUN_MARKER.test(value.run)) return null;
  const message = readMessage(value);
  return message && { ...message, text: message.text.slice(0, MAX_TEXT) };
}

/**
 * Adds the messages of a run main appended to its task (`run`: { task, messages }) to the
 * window's tasks, creating the task when the window does not have it. A message the window
 * already has (same run, same role) is never added twice. Returns the task, or null.
 */
export function mergeRun(tasks, run) {
  const shell = isRecord(run) && isRecord(run.task) ? run.task : null;
  if (!Array.isArray(tasks) || !shell || typeof shell.id !== 'string' || typeof shell.title !== 'string') return null;
  const messages = (Array.isArray(run.messages) ? run.messages : []).map(runMessage).filter(Boolean);
  let task = tasks.find((item) => item.id === shell.id);
  // A chat reply main saved (lib/background.cjs) goes only into a task this window still has: a
  // task deleted here is never brought back.
  if (!task && run.chat === true) return null;
  if (!task) {
    task = { id: shell.id, title: shell.title, messages: [], createdAt: Number.isFinite(shell.createdAt) ? shell.createdAt : Date.now(), updatedAt: Date.now() };
    tasks.unshift(task);
  }
  for (const message of messages) {
    const at = task.messages.findIndex((item) => item.run === message.run && item.role === message.role);
    // The window's own copy of a reply main also saved (the same run id): main's complete copy
    // takes its place; one main saved already stays.
    if (at !== -1 && message.main === true && task.messages[at].main !== true) task.messages[at] = message;
    else if (at === -1) task.messages.push(message);
  }
  // The task made when a first run started (src/background-ui.js) now holds that run.
  if (messages.length) delete task.placeholder;
  task.title = shell.title;
  if (typeof shell.automationId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(shell.automationId)) task.automationId = shell.automationId;
  const folder = normalizeTaskFolder(shell.folder);
  if (folder && !task.folder) task.folder = folder;
  task.updatedAt = Math.max(Number.isFinite(task.updatedAt) ? task.updatedAt : 0, Number.isFinite(shell.updatedAt) ? shell.updatedAt : 0);
  return task;
}

function updateStatus(app, state) {
  if (typeof document === 'undefined') return;
  const node = document.querySelector('#scheduler-status');
  if (!node) return;
  if (!app.provider?.configured) {
    node.textContent = 'Connect a model in Settings to run schedules.';
    return;
  }
  const automations = Array.isArray(app.automations) ? app.automations : [];
  const waiting = automations.filter((automation) => state.waiting.has(automation.id));
  const running = automations.filter((automation) => state.running.has(automation.id) && !state.waiting.has(automation.id));
  const next = automations
    .filter((automation) => automation.active && Number.isFinite(automation.nextRun))
    .reduce((soonest, automation) => (!soonest || automation.nextRun < soonest.nextRun ? automation : soonest), null);
  const parts = [];
  if (waiting.length) parts.push(`Waiting for your approval: ${waiting.map((automation) => automation.name).join(', ')}`);
  if (running.length) parts.push(`Running: ${running.map((automation) => automation.name).join(', ')}…`);
  parts.push(next ? `Next run: ${next.name} on ${shortTime(next.nextRun)}` : automations.length ? 'All schedules are paused.' : 'Nothing is planned yet.');
  // the Schedule page off: nothing fires while the window is closed.
  if (next && app.settings?.automationsInBackground === false && staysOpen()) parts.push('Runs only while ScaleMax has a window open.');
  node.textContent = parts.join(' · ');
}

// the Schedule page: whether main fires automations while no window is open.
/**
 * The Schedule page, under its switch: on macOS ScaleMax stays in the Dock with no
 * window and runs schedules; on Windows and Linux it quits with its last window (unless replies
 * still work, main.js window-all-closed), so a schedule waits for the next start (F3 M3).
 */
export function scheduledTasksBackgroundText(platform) {
  if (staysOpen(platform)) {
    return 'ScaleMax stays in the Dock for them. Off, one that comes due waits until you open the window.';
  }
  return 'Schedules run while ScaleMax is open. One that comes due while it is closed runs when you open it again.';
}

// Only a Mac keeps the app without a window: elsewhere there is nothing to choose, so a line stands
// in the place of the switch.
function staysOpen(platform = globalThis.window?.scalemaxAPI?.getPlatform?.() || '') {
  return platform === 'darwin' || !platform;
}

function renderBackgroundToggle(app) {
  if (typeof document === 'undefined') return;
  for (const id of ['#automations-background-toggle', '#automations-background-label']) {
    const node = document.querySelector(id);
    if (node) node.hidden = !staysOpen();
  }
  document.querySelector('#automations-background-toggle')
    ?.setAttribute('aria-checked', String(app.settings?.automationsInBackground !== false));
  const desc = document.querySelector('#automations-background-desc');
  if (desc) desc.textContent = scheduledTasksBackgroundText(globalThis.window?.scalemaxAPI?.getPlatform?.() || '');
}

export function startScheduler(app) {
  if (started) return started;
  const api = bridge();
  // `waiting`: automations whose run waits for an answer to an approval in this window.
  const state = { running: new Set(), waiting: new Set(), pushed: '' };
  const sync = () => {
    if (typeof app.renderAutomations === 'function') app.renderAutomations();
    updateStatus(app, state);
  };

  // Main gets the instructions again only when they changed (a setting, an expert, a skill).
  function pushContext() {
    if (!api?.setContext) return;
    let context;
    try {
      context = automationContext(app);
    } catch (error) {
      console.warn('[scheduler] The instructions for automations could not be built:', error);
      return;
    }
    const text = JSON.stringify(context);
    if (text === state.pushed) return;
    state.pushed = text;
    void Promise.resolve(api.setContext(context)).then((result) => {
      if (result?.ok === false && state.pushed === text) state.pushed = '';
    }, () => {
      if (state.pushed === text) state.pushed = '';
    });
  }

  // What main says after every change: the automations as it stored them, which run now, and
  // after a run how it went and the messages it added to its task.
  function applyChange(change) {
    if (!isRecord(change)) return;
    if (Array.isArray(change.automations)) app.automations = mergeAutomations(app.automations, change.automations);
    if (Array.isArray(change.running)) state.running = new Set(change.running.filter((id) => typeof id === 'string'));
    if (Array.isArray(change.waiting)) state.waiting = new Set(change.waiting.filter((id) => typeof id === 'string'));
    if (isRecord(change.run)) {
      const task = mergeRun(app.tasks, change.run);
      if (task) {
        void app.persist('tasks');
        if (typeof app.renderTasks === 'function') app.renderTasks();
        if (app.currentTaskId === task.id) app.renderChat?.();
        else app.unreadTasks?.add?.(task.id);
      }
    }
    const finished = isRecord(change.finished) ? change.finished : null;
    // A first run that ended with nothing saved: the task made for it while it ran goes again.
    if (finished && finished.status !== 'success' && finished.status !== 'denied' && Array.isArray(app.tasks)) {
      const index = app.tasks.findIndex((task) => task.placeholder === true && task.automationId === finished.id && !task.messages?.length);
      if (index !== -1) {
        const [gone] = app.tasks.splice(index, 1);
        if (app.currentTaskId === gone.id) app.currentTaskId = app.tasks[0]?.id || null;
        void app.persist?.('tasks');
        app.renderTasks?.();
        app.renderChat?.();
      }
    }
    if (finished?.status === 'success') app.showToast(`Schedule finished: ${finished.name}`);
    else if (finished?.status === 'denied' && stepsNotAllowed(finished.note)) {
      app.showToast(`Schedule finished: ${finished.name}. You did not allow ${steps(stepsNotAllowed(finished.note))}.`);
    } else if (finished?.status === 'denied') {
      app.showToast(`Schedule needs your answer: ${finished.name}${typeof finished.note === 'string' && finished.note ? ` — ${finished.note}` : ''}`);
    // CANCELLED: the window deleted it while it ran, and said so itself.
    } else if (finished?.status === 'error' && finished.code !== 'PROVIDER_NOT_CONFIGURED' && finished.code !== 'CANCELLED') {
      app.showToast(`Schedule failed: ${finished.name} — ${finished.message || 'Provider request failed'}`);
    }
    sync();
  }

  const unsubscribe = api?.onChanged ? api.onChanged(applyChange) : () => {};
  const doc = typeof document === 'undefined' ? null : document;
  const onToggle = async () => {
    app.settings.automationsInBackground = app.settings.automationsInBackground === false;
    renderBackgroundToggle(app);
    updateStatus(app, state);
    await app.persist('settings');
  };
  doc?.querySelector('#automations-background-toggle')?.addEventListener('click', onToggle);
  renderBackgroundToggle(app);
  pushContext();
  // What happened before this window listened: runs in progress, and runs saved after it read
  // the state file (each is taken in once, like an announced run, without a toast).
  const ready = api?.state
    ? Promise.resolve(api.state()).then((result) => {
      if (!result?.ok || !isRecord(result.data)) return;
      const { running, waiting, automations, runs } = result.data;
      applyChange({
        running: Array.isArray(running) ? running : [], waiting: Array.isArray(waiting) ? waiting : [],
        ...(Array.isArray(automations) ? { automations } : {}),
      });
      for (const run of Array.isArray(runs) ? runs : []) applyChange({ run });
    }).catch(() => {}).finally(sync)
    : Promise.resolve(sync());

  started = {
    applyChange,
    pushContext,
    async runNow(automationId) {
      if (!api?.runNow) {
        app.showToast('Schedules need the desktop app');
        return 'error';
      }
      // A schedule made or edited a moment ago reaches main first: its save is queued before this.
      await app.saveQueue;
      const result = await api.runNow({ id: automationId });
      if (!result?.ok) {
        app.showToast(result?.error?.message || 'The schedule could not be run');
        return 'error';
      }
      if (result.data?.code === 'PROVIDER_NOT_CONFIGURED') app.showToast('Connect a model in Settings first');
      return result.data?.status || 'error';
    },
    // Resolves once the window knows which runs are in progress (used by tests).
    ready,
    /**
     * Redraws the status line ("Next run: …", the provider hint) after the window changed
     * something itself: a pause, resume, edit or delete, or a provider connected in Settings.
     * It never redraws the list (src/app.js renderAutomations calls this).
     */
    refreshStatus() {
      updateStatus(app, state);
    },
    /** True while a run of this automation is in progress (main said so). */
    isRunning(automationId) {
      return state.running.has(automationId);
    },
    /** What this automation's run in progress does now: 'waiting' (for an approval), 'running' or null. */
    liveState(automationId) {
      if (state.waiting.has(automationId)) return 'waiting';
      return state.running.has(automationId) ? 'running' : null;
    },
    stop() {
      unsubscribe?.();
      doc?.querySelector('#automations-background-toggle')?.removeEventListener('click', onToggle);
      started = null;
    },
  };
  return started;
}
