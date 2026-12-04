/**
 * ScaleMax IDE: Preferences > Long tasks. How many hours one reply may work
 * (settings.longTaskHours, 1 to 24, default 8), whether replies keep working with the window
 * closed (repliesInBackground), system notifications about long replies (replyNotifications)
 * and keeping the computer awake while replies run (preventSleep). Main reads them when a reply
 * starts, when the window closes, and when a reply ends (main.js, lib/background.cjs).
 */
export const HOUR_CHOICES = Object.freeze([1, 2, 4, 8, 12, 24]);
export const LONG_TASK_SWITCHES = Object.freeze({
  'replies-background-toggle': 'repliesInBackground',
  'reply-notifications-toggle': 'replyNotifications',
  'prevent-sleep-toggle': 'preventSleep',
});

/** The hours a reply may work, from the settings (8 when unset). */
export function longTaskHours(settings) {
  const value = settings?.longTaskHours;
  return Number.isInteger(value) && value >= 1 && value <= 24 ? value : 8;
}

export function renderLongTaskSettings(app, doc = globalThis.document) {
  if (!doc) return;
  const select = doc.querySelector('#long-task-hours');
  if (select) {
    const hours = longTaskHours(app.settings);
    const choices = HOUR_CHOICES.includes(hours) ? HOUR_CHOICES : [...HOUR_CHOICES, hours].sort((a, b) => a - b);
    if (select.options?.length !== choices.length) {
      select.replaceChildren(...choices.map((value) => {
        const option = doc.createElement('option');
        option.value = String(value);
        option.textContent = `${value} hour${value === 1 ? '' : 's'}`;
        return option;
      }));
    }
    select.value = String(hours);
  }
  for (const [id, key] of Object.entries(LONG_TASK_SWITCHES)) {
    doc.querySelector(`#${id}`)?.setAttribute('aria-checked', String(app.settings?.[key] !== false));
  }
}

/**
 * The task's mode: its own when it has one (a task owns its product), else the one picked above
 * the message box. 'working' is ScaleMax Cowork.
 */
export function taskMode(app) {
  const task = typeof app.currentTask === 'function' ? app.currentTask() : null;
  const own = typeof task?.mode === 'string' ? task.mode : (typeof task?.product === 'string' ? task.product : '');
  return own || app.settings?.mode || 'working';
}

/** "Schedule a task" shows on Cowork's empty task only (the CSS hides it once there are messages). */
export function renderScheduleAction(app, doc = globalThis.document) {
  const holder = doc?.querySelector?.('.home-schedule');
  if (holder) holder.hidden = taskMode(app) !== 'working';
}

export function bindLongTaskSettings(app, doc = globalThis.document) {
  if (!doc) return;
  renderLongTaskSettings(app, doc);
  renderScheduleAction(app, doc);
  // The mode can change from several places (the pills, the chip's menu, /mode, another task):
  // after any click the button follows it.
  doc.addEventListener?.('click', () => queueMicrotask(() => renderScheduleAction(app, doc)));
  doc.querySelector('#long-task-hours')?.addEventListener('change', async (event) => {
    const value = Number(event.target?.value);
    if (!Number.isInteger(value) || value < 1 || value > 24) return;
    app.settings.longTaskHours = value;
    await app.persist('settings');
  });
  // Cowork's empty task: "Schedule a task" opens the Scheduled tasks view at a new schedule.
  doc.querySelector('#home-schedule-task')?.addEventListener('click', () => {
    app.switchView?.('automation');
    doc.querySelector('#automation-name')?.focus?.();
  });
  for (const [id, key] of Object.entries(LONG_TASK_SWITCHES)) {
    doc.querySelector(`#${id}`)?.addEventListener('click', async () => {
      app.settings[key] = app.settings[key] === false;
      renderLongTaskSettings(app, doc);
      await app.persist('settings');
    });
  }
}
