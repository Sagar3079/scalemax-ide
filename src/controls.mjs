/**
 * The logic behind ScaleMax's own form controls: the dropdown (src/select-ui.js), the date and
 * time pickers, the number stepper and the slider (src/picker-ui.js) and the tooltip
 * (src/tooltip-ui.js). The app draws every one of these itself; nothing is left to the system's
 * default look. No DOM in this file, so node --test covers it (test/controls.test.mjs).
 */

// --- Lists (dropdown options, time columns) ---------------------------------------------------

const usable = (items, index) => index >= 0 && index < items.length && !items[index]?.disabled;

/** The first item that can be chosen, or -1. */
export function firstEnabled(items) {
  for (let index = 0; index < items.length; index += 1) if (usable(items, index)) return index;
  return -1;
}

/** The last item that can be chosen, or -1. */
export function lastEnabled(items) {
  for (let index = items.length - 1; index >= 0; index -= 1) if (usable(items, index)) return index;
  return -1;
}

/**
 * Where the highlight goes from `from` after `step` moves (negative: up). Disabled items are
 * stepped over. It stops at the ends rather than wrapping: holding the arrow key ends at the
 * last item, as people expect of a list.
 */
export function moveActive(items, from, step) {
  if (!Array.isArray(items) || !items.length) return -1;
  const direction = step < 0 ? -1 : 1;
  let index = Number.isInteger(from) ? from : -1;
  if (index < 0 || index >= items.length) return direction > 0 ? firstEnabled(items) : lastEnabled(items);
  let left = Math.abs(Math.trunc(step)) || 1;
  let landed = usable(items, index) ? index : -1;
  while (left > 0) {
    let next = index + direction;
    while (next >= 0 && next < items.length && !usable(items, next)) next += direction;
    if (next < 0 || next >= items.length) break;
    index = next;
    landed = next;
    left -= 1;
  }
  if (landed >= 0) return landed;
  return direction > 0 ? firstEnabled(items) : lastEnabled(items);
}

/**
 * The item a typed query jumps to. One letter typed again moves to the next item starting with
 * it; several letters typed quickly find the first item starting with all of them, counting the
 * highlighted item itself.
 */
export function typeaheadIndex(items, query, from = -1) {
  const text = String(query ?? '').toLocaleLowerCase();
  if (!text || !Array.isArray(items) || !items.length) return -1;
  const repeated = [...text].every((letter) => letter === text[0]);
  const needle = repeated ? text[0] : text;
  const start = repeated ? from + 1 : Math.max(from, 0);
  for (let offset = 0; offset < items.length; offset += 1) {
    const index = ((start + offset) % items.length + items.length) % items.length;
    if (!usable(items, index)) continue;
    if (String(items[index]?.label ?? '').trim().toLocaleLowerCase().startsWith(needle)) return index;
  }
  return -1;
}

// --- Floating panels --------------------------------------------------------------------------

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

/**
 * Where a floating panel (a dropdown's list, a calendar, a tooltip) goes beside its anchor.
 * It opens below when it fits there, or when there is more room below than above; otherwise
 * above. It never leaves the window: it is moved sideways into view and its height is capped
 * to the room on the side it opens (never under `minHeight`, so a list stays usable).
 * @param {{ anchor: { left: number, top: number, right: number, bottom: number },
 *   panel: { width: number, height: number }, viewport: { width: number, height: number },
 *   gap?: number, margin?: number, align?: 'start' | 'center' | 'end', prefer?: 'below' | 'above', minHeight?: number }} input
 * @returns {{ left: number, top: number, maxHeight: number, side: 'below' | 'above' }}
 */
export function placePanel({ anchor, panel, viewport, gap = 6, margin = 8, align = 'start', prefer = 'below', minHeight = 96 }) {
  const below = viewport.height - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  let side = prefer === 'above' ? 'above' : 'below';
  const room = (which) => (which === 'below' ? below : above);
  if (panel.height > room(side) && room(side === 'below' ? 'above' : 'below') > room(side)) side = side === 'below' ? 'above' : 'below';
  const maxHeight = Math.max(minHeight, Math.floor(room(side)));
  const height = Math.min(panel.height, maxHeight);
  const anchorWidth = anchor.right - anchor.left;
  let left = anchor.left;
  if (align === 'center') left = anchor.left + anchorWidth / 2 - panel.width / 2;
  if (align === 'end') left = anchor.right - panel.width;
  left = clamp(left, margin, viewport.width - margin - panel.width);
  let top = side === 'below' ? anchor.bottom + gap : anchor.top - gap - height;
  top = clamp(top, margin, viewport.height - margin - height);
  return { left: Math.round(left), top: Math.round(top), maxHeight, side };
}

// --- Dates ------------------------------------------------------------------------------------

const pad = (number, width = 2) => String(number).padStart(width, '0');

/** Days in a month (month 1 to 12). */
export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** "2026-12-06" as { year, month, day }, or null when it is not a real calendar date. */
export function parseISODate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** { year, month, day } as "2026-12-06". */
export function formatISODate({ year, month, day }) {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/** The month `count` months away (negative: earlier), as { year, month }. */
export function addMonths({ year, month }, count) {
  const index = year * 12 + (month - 1) + Math.trunc(count);
  return { year: Math.floor(index / 12), month: (index % 12 + 12) % 12 + 1 };
}

/** The date `count` days away (negative: earlier). */
export function addDays({ year, month, day }, count) {
  const moved = new Date(Date.UTC(year, month - 1, day + Math.trunc(count)));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

/** -1, 0 or 1 as `a` is before, the same day as, or after `b`. */
export function compareDates(a, b) {
  const left = formatISODate(a);
  const right = formatISODate(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** 0 (Sunday) to 6 (Saturday) for a date. */
export function weekdayOf({ year, month, day }) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * A month as six weeks of seven days, starting on `weekStart` (0 Sunday … 6 Saturday), with the
 * neighbouring months' days filling the first and last weeks. Always six rows, so the calendar
 * keeps one height from month to month.
 */
export function monthGrid(year, month, weekStart = 1) {
  const first = { year, month, day: 1 };
  const lead = (weekdayOf(first) - weekStart + 7) % 7;
  const weeks = [];
  for (let week = 0; week < 6; week += 1) {
    const days = [];
    for (let column = 0; column < 7; column += 1) {
      const date = addDays(first, week * 7 + column - lead);
      days.push({ ...date, inMonth: date.month === month && date.year === year });
    }
    weeks.push(days);
  }
  return weeks;
}

/** The weekday a week starts on where `locale` is used (0 Sunday … 6 Saturday); Monday when unknown. */
export function weekStartFor(locale) {
  try {
    const info = new Intl.Locale(locale || 'en-GB');
    const week = typeof info.getWeekInfo === 'function' ? info.getWeekInfo() : info.weekInfo;
    const first = Number(week?.firstDay);
    if (first >= 1 && first <= 7) return first % 7;
  } catch { /* an unknown locale: Monday */ }
  return 1;
}

// --- Times ------------------------------------------------------------------------------------

/** "09:05" (or "09:05:30") as { hour, minute }, or null. */
export function parseTime(text) {
  const match = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/** { hour, minute } as "09:05". */
export function formatTime({ hour, minute }) {
  return `${pad(hour)}:${pad(minute)}`;
}

// --- Numbers ----------------------------------------------------------------------------------

const decimals = (number) => {
  const text = String(number);
  if (text.includes('e-')) return Number(text.split('e-')[1]) || 0;
  return text.includes('.') ? text.split('.')[1].length : 0;
};

/**
 * A number field's value after one press of its plus (direction 1) or minus (-1) button: one
 * `step` away, kept between `min` and `max`, and without the stray digits binary arithmetic
 * adds (0.1 + 0.2). An empty or unreadable value starts from `min`, or from 0.
 */
export function stepNumber(value, { min, max, step } = {}, direction = 1) {
  const size = Number(step) > 0 ? Number(step) : 1;
  const low = min === '' || min === undefined || min === null || !Number.isFinite(Number(min)) ? -Infinity : Number(min);
  const high = max === '' || max === undefined || max === null || !Number.isFinite(Number(max)) ? Infinity : Number(max);
  const current = value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
  let next;
  if (current === null) next = Number.isFinite(low) ? low : 0;
  else next = current + (direction < 0 ? -size : size);
  next = Math.min(Math.max(next, low), high);
  const places = Math.min(Math.max(decimals(size), current === null ? 0 : decimals(current)), 10);
  return Number(next.toFixed(places));
}

/** How far along its track a slider is, 0 to 100. */
export function rangePercent(value, min = 0, max = 100) {
  const low = Number.isFinite(Number(min)) && min !== '' ? Number(min) : 0;
  const high = Number.isFinite(Number(max)) && max !== '' ? Number(max) : 100;
  const now = Number(value);
  if (!(high > low) || !Number.isFinite(now)) return 0;
  return Math.min(Math.max(((now - low) / (high - low)) * 100, 0), 100);
}
