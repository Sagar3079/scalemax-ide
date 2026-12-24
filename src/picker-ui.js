/**
 * ScaleMax's own date picker, time picker, number stepper and slider fill, in place of the
 * system's. As with the dropdown (src/select-ui.js) the real <input> stays in the page and
 * stays the source of truth: the app goes on reading and setting input.value and listening for
 * "input" and "change".
 *
 *   date    a button that shows the day in words ("Sun, 6 Dec 2026") and opens a month calendar.
 *           Arrows move by day and week, Page Up / Down by month, Home / End to the ends of the
 *           week, Return chooses, Escape closes.
 *   time    a button that shows the time as this computer writes it and opens two columns,
 *           hours and minutes. Arrows change the value at once; Return or a minute closes.
 *   number  the field itself (typing and the arrow keys work as before) with the app's own
 *           minus and plus buttons instead of the system's spinner.
 *   range   the slider is drawn by CSS; this file only tells it how far it is filled.
 *
 * DOM by createElement only; positions through the style object, never a style attribute.
 */
import {
  addDays, addMonths, compareDates, firstEnabled, formatISODate, formatTime, lastEnabled, monthGrid, moveActive,
  parseISODate, parseTime, placePanel, rangePercent, stepNumber, typeaheadIndex, weekStartFor,
} from './controls.mjs';
import { icon, watchProperty } from './select-ui.js';

const controls = new WeakMap();
let serial = 0;

// The app's words are English, and its times have 24 hours (src/home.mjs); only the day a week
// starts on is this computer's.
const locale = () => 'en-GB';
const weekStart = () => weekStartFor(globalThis.navigator?.language || 'en-GB');
const utc = (date) => new Date(Date.UTC(date.year, date.month - 1, date.day));
const today = () => {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
};

function fire(input) {
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function labelIds(input) {
  return [...(input.labels || [])].map((label) => {
    if (!label.id) label.id = `sm-label-p${(serial += 1)}`;
    return label.id;
  });
}

/** What a date and a time field share: the hidden input, a button in its place, a panel under it. */
class PanelField {
  constructor(input, { kind, iconPath, panelLabel }) {
    this.input = input;
    this.kind = kind;
    this.pressedOpen = false;
    serial += 1;
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.setAttribute('aria-haspopup', 'dialog');
    this.button.setAttribute('aria-expanded', 'false');
    this.value = document.createElement('span');
    this.value.className = 'sm-select-value';
    this.button.append(this.value, icon('sm-field-icon', iconPath));
    this.panel = document.createElement('div');
    this.panel.id = `sm-${kind}-panel-${serial}`;
    this.panel.className = `sm-panel sm-${kind}-panel`;
    this.panel.setAttribute('popover', 'auto');
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', panelLabel);
    this.button.setAttribute('aria-controls', this.panel.id);

    input.classList.add('sm-select-native');
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    this.attach();

    input.addEventListener('focus', () => this.button.focus());
    input.addEventListener('change', () => this.sync());
    input.addEventListener('input', () => this.sync());
    watchProperty(input, HTMLInputElement.prototype, 'value', () => this.sync());
    new MutationObserver(() => this.sync()).observe(input, { attributes: true });
    input.form?.addEventListener('reset', () => setTimeout(() => this.sync(), 0));

    this.button.addEventListener('pointerdown', () => { this.pressedOpen = this.isOpen(); });
    this.button.addEventListener('click', () => {
      const wasOpen = this.pressedOpen;
      this.pressedOpen = false;
      if (this.isOpen()) this.close();
      else if (!wasOpen) this.open();
    });
    this.button.addEventListener('keydown', (event) => {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        this.open();
      }
    });
    this.panel.addEventListener('toggle', (event) => { if (event.newState !== 'open') this.onClosed(); });
    // Tabbing out of the panel closes it, as leaving a system picker does.
    this.panel.addEventListener('focusout', (event) => {
      const next = event.relatedTarget;
      if (this.isOpen() && next instanceof Node && !this.panel.contains(next) && next !== this.button) this.close();
    });
    this.reposition = () => { if (this.isOpen()) this.place(); };
    this.closeOnScroll = (event) => { if (this.isOpen() && !this.panel.contains(event.target)) this.close(); };
  }

  attach() {
    if (this.input.nextSibling !== this.button) this.input.after(this.button);
    if (this.button.nextSibling !== this.panel) this.button.after(this.panel);
  }

  detach() {
    this.close();
    this.button.remove();
    this.panel.remove();
  }

  isOpen() {
    return this.panel.isConnected && this.panel.matches(':popover-open');
  }

  open() {
    if (this.isOpen() || this.button.disabled || !this.panel.isConnected) return;
    this.beforeOpen();
    this.panel.showPopover();
    this.place();
    this.button.setAttribute('aria-expanded', 'true');
    this.button.toggleAttribute('data-open', true);
    window.addEventListener('resize', this.reposition);
    document.addEventListener('scroll', this.closeOnScroll, true);
    this.afterOpen();
  }

  close({ refocus = false } = {}) {
    const inside = this.panel.contains(document.activeElement);
    if (this.isOpen()) this.panel.hidePopover();
    this.onClosed();
    if (refocus || inside) this.button.focus();
  }

  onClosed() {
    this.button.setAttribute('aria-expanded', 'false');
    this.button.toggleAttribute('data-open', false);
    window.removeEventListener('resize', this.reposition);
    document.removeEventListener('scroll', this.closeOnScroll, true);
  }

  place() {
    const panel = this.panel;
    const spot = placePanel({
      anchor: this.button.getBoundingClientRect(),
      panel: { width: panel.offsetWidth, height: panel.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      gap: 6,
      margin: 8,
      minHeight: 0,
    });
    panel.style.setProperty('left', `${spot.left}px`);
    panel.style.setProperty('top', `${spot.top}px`);
  }

  /** The button's words, its state and its name for a screen reader. */
  sync() {
    const input = this.input;
    const classes = ['sm-select', `sm-${this.kind}`, ...[...input.classList].filter((name) => name !== 'sm-select-native')];
    if (this.button.className !== classes.join(' ')) this.button.className = classes.join(' ');
    const text = this.text();
    const shown = text || this.placeholder;
    if (this.value.textContent !== shown) this.value.textContent = shown;
    this.button.toggleAttribute('data-empty', !text);
    const disabled = input.matches(':disabled');
    if (this.button.disabled !== disabled) this.button.disabled = disabled;
    if (disabled && this.isOpen()) this.close();
    const name = input.getAttribute('aria-label');
    const labelled = input.getAttribute('aria-labelledby') || labelIds(input).join(' ');
    const set = (attribute, value) => {
      if (value) this.button.setAttribute(attribute, value);
      else this.button.removeAttribute(attribute);
    };
    if (!this.value.id) this.value.id = `${this.panel.id}-value`;
    set('aria-label', name ? `${name}: ${shown}` : null);
    // The label names it and the value is read after it ("Date, Sun 6 Dec 2026").
    set('aria-labelledby', name ? null : `${labelled} ${this.value.id}`.trim());
    set('aria-describedby', input.getAttribute('aria-describedby'));
    if (this.isOpen()) this.refresh();
  }

  commit(value) {
    if (this.input.value === value) return;
    this.input.value = value;
    fire(this.input);
  }
}

// --- Date ---------------------------------------------------------------------------------------

class DateField extends PanelField {
  constructor(input) {
    super(input, { kind: 'date', iconPath: 'M2.75 6.25h10.5M5.25 2v2M10.75 2v2M4 3.25h8A1.25 1.25 0 0 1 13.25 4.5v7.75A1.25 1.25 0 0 1 12 13.5H4a1.25 1.25 0 0 1-1.25-1.25V4.5A1.25 1.25 0 0 1 4 3.25z', panelLabel: 'Choose a date' });
    this.placeholder = 'Choose a date';
    this.view = { year: today().year, month: today().month };
    this.focused = today();
    this.panel.addEventListener('click', (event) => this.onClick(event));
    this.panel.addEventListener('keydown', (event) => this.onKeydown(event));
    this.sync();
  }

  text() {
    const date = parseISODate(this.input.value);
    if (!date) return '';
    return new Intl.DateTimeFormat(locale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(utc(date));
  }

  allowed(date) {
    const min = parseISODate(this.input.min);
    const max = parseISODate(this.input.max);
    return !(min && compareDates(date, min) < 0) && !(max && compareDates(date, max) > 0);
  }

  beforeOpen() {
    const chosen = parseISODate(this.input.value);
    this.focused = chosen || today();
    this.view = { year: this.focused.year, month: this.focused.month };
    this.refresh();
  }

  afterOpen() {
    this.focusDay();
  }

  focusDay() {
    this.panel.querySelector(`.sm-calendar-day[data-date="${formatISODate(this.focused)}"]`)?.focus();
  }

  refresh() {
    const chosen = parseISODate(this.input.value);
    const now = today();
    const titleId = `${this.panel.id}-title`;
    const navButton = (className, label, path, action) => {
      const node = document.createElement('button');
      node.type = 'button';
      node.className = `sm-calendar-nav ${className}`;
      node.setAttribute('aria-label', label);
      node.dataset.action = action;
      node.append(icon('sm-calendar-arrow', path));
      return node;
    };
    const head = document.createElement('div');
    head.className = 'sm-calendar-head';
    const title = document.createElement('div');
    title.id = titleId;
    title.className = 'sm-calendar-title';
    title.setAttribute('aria-live', 'polite');
    title.textContent = new Intl.DateTimeFormat(locale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utc({ ...this.view, day: 1 }));
    head.append(navButton('is-previous', 'Previous month', 'M9.75 4 5.75 8l4 4', 'previous'), title, navButton('is-next', 'Next month', 'M6.25 4l4 4-4 4', 'next'));

    const grid = document.createElement('div');
    grid.className = 'sm-calendar-grid';
    grid.setAttribute('role', 'grid');
    grid.setAttribute('aria-labelledby', titleId);
    const weeks = monthGrid(this.view.year, this.view.month, weekStart());
    const names = document.createElement('div');
    names.className = 'sm-calendar-week sm-calendar-names';
    names.setAttribute('role', 'row');
    for (const day of weeks[0]) {
      const cell = document.createElement('span');
      cell.setAttribute('role', 'columnheader');
      cell.setAttribute('abbr', new Intl.DateTimeFormat(locale(), { weekday: 'long', timeZone: 'UTC' }).format(utc(day)));
      cell.textContent = new Intl.DateTimeFormat(locale(), { weekday: 'short', timeZone: 'UTC' }).format(utc(day)).slice(0, 2);
      names.append(cell);
    }
    grid.append(names);
    const long = new Intl.DateTimeFormat(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    for (const week of weeks) {
      const row = document.createElement('div');
      row.className = 'sm-calendar-week';
      row.setAttribute('role', 'row');
      for (const day of week) {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'sm-calendar-day';
        cell.setAttribute('role', 'gridcell');
        cell.dataset.date = formatISODate(day);
        cell.textContent = String(day.day);
        cell.setAttribute('aria-label', long.format(utc(day)));
        if (!day.inMonth) cell.classList.add('is-outside');
        if (compareDates(day, now) === 0) cell.setAttribute('aria-current', 'date');
        cell.setAttribute('aria-selected', String(Boolean(chosen) && compareDates(day, chosen) === 0));
        if (!this.allowed(day)) cell.setAttribute('aria-disabled', 'true');
        cell.tabIndex = compareDates(day, this.focused) === 0 ? 0 : -1;
        row.append(cell);
      }
      grid.append(row);
    }

    const foot = document.createElement('div');
    foot.className = 'sm-calendar-foot';
    const link = (text, action) => {
      const node = document.createElement('button');
      node.type = 'button';
      node.className = 'sm-panel-link';
      node.dataset.action = action;
      node.textContent = text;
      return node;
    };
    if (this.allowed(now)) foot.append(link('Today', 'today'));
    if (!this.input.required && this.input.value) foot.append(link('Clear', 'clear'));
    this.panel.replaceChildren(head, grid, foot);
  }

  show(date, { focus = true } = {}) {
    this.focused = date;
    this.view = { year: date.year, month: date.month };
    this.refresh();
    if (focus) this.focusDay();
  }

  choose(date) {
    if (!this.allowed(date)) return;
    this.commit(formatISODate(date));
    this.close({ refocus: true });
  }

  onClick(event) {
    const target = event.target instanceof Element ? event.target.closest('button') : null;
    if (!target || !this.panel.contains(target)) return;
    // Inside a <label> a click would also be passed on to the hidden input.
    event.preventDefault();
    const action = target.dataset.action;
    if (action === 'previous' || action === 'next') {
      const moved = addMonths(this.view, action === 'next' ? 1 : -1);
      const day = Math.min(this.focused.day, new Date(Date.UTC(moved.year, moved.month, 0)).getUTCDate());
      this.show({ ...moved, day }, { focus: false });
      this.panel.querySelector(`[data-action="${action}"]`)?.focus();
    } else if (action === 'today') this.choose(today());
    else if (action === 'clear') {
      this.commit('');
      this.close({ refocus: true });
    } else if (target.dataset.date) {
      const date = parseISODate(target.dataset.date);
      if (date) this.choose(date);
    }
  }

  onKeydown(event) {
    if (!(event.target instanceof Element) || !event.target.classList.contains('sm-calendar-day')) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const column = (new Date(Date.UTC(this.focused.year, this.focused.month - 1, this.focused.day)).getUTCDay() - weekStart() + 7) % 7;
    let next = null;
    switch (event.key) {
      case 'ArrowLeft': next = addDays(this.focused, -1); break;
      case 'ArrowRight': next = addDays(this.focused, 1); break;
      case 'ArrowUp': next = addDays(this.focused, -7); break;
      case 'ArrowDown': next = addDays(this.focused, 7); break;
      case 'Home': next = addDays(this.focused, -column); break;
      case 'End': next = addDays(this.focused, 6 - column); break;
      case 'PageUp':
      case 'PageDown': {
        const moved = addMonths(this.focused, (event.key === 'PageDown' ? 1 : -1) * (event.shiftKey ? 12 : 1));
        next = { ...moved, day: Math.min(this.focused.day, new Date(Date.UTC(moved.year, moved.month, 0)).getUTCDate()) };
        break;
      }
      default: return;
    }
    event.preventDefault();
    this.show(next);
  }
}

// --- Time ---------------------------------------------------------------------------------------

class TimeField extends PanelField {
  constructor(input) {
    super(input, { kind: 'time', iconPath: 'M8 4.75V8l2.25 1.5M13.25 8a5.25 5.25 0 1 1-10.5 0 5.25 5.25 0 0 1 10.5 0z', panelLabel: 'Choose a time' });
    this.placeholder = 'Choose a time';
    this.query = '';
    this.queryTimer = 0;
    this.panel.addEventListener('click', (event) => this.onClick(event));
    this.panel.addEventListener('keydown', (event) => this.onKeydown(event));
    this.sync();
  }

  text() {
    const time = parseTime(this.input.value);
    if (!time) return '';
    return new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(2000, 0, 1, time.hour, time.minute));
  }

  hourLabels() {
    const format = new Intl.DateTimeFormat(locale(), { hour: 'numeric' });
    return Array.from({ length: 24 }, (_, hour) => {
      const label = format.format(new Date(2000, 0, 1, hour, 0));
      return { label: /^\d+$/.test(label) ? label.padStart(2, '0') : label, value: hour };
    });
  }

  beforeOpen() {
    this.refresh();
  }

  afterOpen() {
    for (const column of this.panel.querySelectorAll('.sm-time-column')) column.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'center' });
    this.panel.querySelector('.sm-time-column')?.focus();
  }

  refresh() {
    const time = parseTime(this.input.value) || { hour: 9, minute: 0 };
    const focusedPart = document.activeElement instanceof Element && this.panel.contains(document.activeElement) ? document.activeElement.dataset.part : '';
    const scroll = new Map([...this.panel.querySelectorAll('.sm-time-column')].map((column) => [column.dataset.part, column.scrollTop]));
    const column = (part, label, items, current) => {
      const node = document.createElement('div');
      node.className = 'sm-time-column';
      node.dataset.part = part;
      node.setAttribute('role', 'listbox');
      node.setAttribute('aria-label', label);
      node.tabIndex = 0;
      for (const item of items) {
        const row = document.createElement('div');
        row.id = `${this.panel.id}-${part}-${item.value}`;
        row.className = 'sm-select-option';
        row.setAttribute('role', 'option');
        row.dataset.value = String(item.value);
        row.setAttribute('aria-selected', String(item.value === current));
        row.textContent = item.label;
        if (item.value === current) node.setAttribute('aria-activedescendant', row.id);
        node.append(row);
      }
      return node;
    };
    const minutes = Array.from({ length: 60 }, (_, minute) => ({ label: String(minute).padStart(2, '0'), value: minute }));
    const heads = document.createElement('div');
    heads.className = 'sm-time-heads';
    for (const text of ['Hour', 'Minute']) {
      const head = document.createElement('span');
      head.textContent = text;
      heads.append(head);
    }
    const columns = document.createElement('div');
    columns.className = 'sm-time-columns';
    columns.append(column('hour', 'Hour', this.hourLabels(), time.hour), column('minute', 'Minute', minutes, time.minute));
    this.panel.replaceChildren(heads, columns);
    for (const node of columns.children) {
      if (scroll.has(node.dataset.part)) node.scrollTop = scroll.get(node.dataset.part);
      if (node.dataset.part === focusedPart) node.focus();
    }
  }

  set(part, value, { reveal = true } = {}) {
    const time = parseTime(this.input.value) || { hour: 9, minute: 0 };
    this.commit(formatTime({ ...time, [part]: value }));
    if (!parseTime(this.input.value)) return;
    this.refresh();
    if (reveal) this.panel.querySelector(`.sm-time-column[data-part="${part}"] [aria-selected="true"]`)?.scrollIntoView({ block: 'nearest' });
  }

  onClick(event) {
    const row = event.target instanceof Element ? event.target.closest('.sm-select-option') : null;
    if (!row || !this.panel.contains(row)) return;
    event.preventDefault();
    const part = row.parentElement.dataset.part;
    this.set(part, Number(row.dataset.value), { reveal: false });
    // An hour is usually followed by its minutes; a minute finishes the time.
    if (part === 'minute') this.close({ refocus: true });
    else this.panel.querySelector('.sm-time-column[data-part="hour"]')?.focus();
  }

  onKeydown(event) {
    const column = event.target instanceof Element ? event.target.closest('.sm-time-column') : null;
    if (!column || event.altKey || event.ctrlKey || event.metaKey) return;
    const part = column.dataset.part;
    const items = part === 'hour' ? this.hourLabels() : Array.from({ length: 60 }, (_, minute) => ({ label: String(minute).padStart(2, '0'), value: minute }));
    const time = parseTime(this.input.value) || { hour: 9, minute: 0 };
    const current = time[part];
    const other = this.panel.querySelector(`.sm-time-column[data-part="${part === 'hour' ? 'minute' : 'hour'}"]`);
    let next = -1;
    switch (event.key) {
      case 'ArrowDown': next = moveActive(items, current, 1); break;
      case 'ArrowUp': next = moveActive(items, current, -1); break;
      case 'PageDown': next = moveActive(items, current, 5); break;
      case 'PageUp': next = moveActive(items, current, -5); break;
      case 'Home': next = firstEnabled(items); break;
      case 'End': next = lastEnabled(items); break;
      case 'ArrowRight':
      case 'ArrowLeft':
        event.preventDefault();
        other?.focus();
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (part === 'hour') other?.focus();
        else this.close({ refocus: true });
        return;
      default:
        if (/^\d$/.test(event.key)) {
          event.preventDefault();
          clearTimeout(this.queryTimer);
          this.query += event.key;
          this.queryTimer = setTimeout(() => { this.query = ''; }, 800);
          // "7" is 07, "15" is 15; a number past the column's end starts again from its last digit.
          const digits = items.map((item) => ({ label: String(item.value) }));
          let found = digits.findIndex((item) => item.label === String(Number(this.query)));
          if (found < 0) {
            this.query = event.key;
            found = typeaheadIndex(digits, this.query, -1);
          }
          if (found >= 0) this.set(part, items[found].value);
        }
        return;
    }
    event.preventDefault();
    if (next >= 0) this.set(part, items[next].value);
  }
}

// --- Number -------------------------------------------------------------------------------------

class NumberField {
  constructor(input) {
    this.input = input;
    this.wrap = document.createElement('span');
    this.wrap.className = 'sm-number';
    this.minus = this.stepButton('Decrease', 'M4 8h8', -1);
    this.plus = this.stepButton('Increase', 'M4 8h8M8 4v8', 1);
    input.before(this.wrap);
    this.wrap.append(this.minus, input, this.plus);
    new MutationObserver(() => this.sync()).observe(input, { attributes: true });
    this.sync();
  }

  stepButton(label, path, direction) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'sm-number-step';
    // The arrow keys already step the field; these are for the pointer.
    node.tabIndex = -1;
    node.setAttribute('aria-label', label);
    node.append(icon('sm-number-icon', path));
    let hold = 0;
    let repeat = 0;
    const stop = () => {
      clearTimeout(hold);
      clearInterval(repeat);
    };
    const press = () => {
      const input = this.input;
      if (input.matches(':disabled') || input.readOnly) return;
      const next = String(stepNumber(input.value, { min: input.min, max: input.max, step: input.step }, direction));
      if (next === input.value) return;
      input.value = next;
      fire(input);
    };
    node.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      this.input.focus();
      press();
      // Held down, it keeps counting, as the system's spinner does.
      hold = setTimeout(() => { repeat = setInterval(press, 70); }, 420);
    });
    for (const name of ['pointerup', 'pointerleave', 'pointercancel', 'blur']) node.addEventListener(name, stop);
    // A click from the keyboard or an accessibility tool (no pointer went down first).
    node.addEventListener('click', (event) => { if (event.detail === 0) press(); });
    return node;
  }

  sync() {
    const input = this.input;
    const classes = ['sm-number', ...[...input.classList].map((name) => `${name}-wrap`)];
    if (this.wrap.className !== classes.join(' ')) this.wrap.className = classes.join(' ');
    const disabled = input.matches(':disabled');
    this.minus.disabled = disabled;
    this.plus.disabled = disabled;
    this.wrap.hidden = input.hidden;
  }

  attach() {
    if (this.input.parentElement !== this.wrap) {
      this.input.before(this.wrap);
      this.wrap.append(this.minus, this.input, this.plus);
    }
  }

  detach() {
    this.wrap.remove();
  }
}

// --- Range --------------------------------------------------------------------------------------

class RangeField {
  constructor(input) {
    this.input = input;
    input.classList.add('sm-range');
    input.addEventListener('input', () => this.sync());
    input.addEventListener('change', () => this.sync());
    watchProperty(input, HTMLInputElement.prototype, 'value', () => this.sync());
    new MutationObserver(() => this.sync()).observe(input, { attributes: true, attributeFilter: ['min', 'max', 'step', 'value'] });
    this.sync();
  }

  sync() {
    const percent = `${rangePercent(this.input.value, this.input.min, this.input.max).toFixed(2)}%`;
    if (this.input.style.getPropertyValue('--sm-range-fill') !== percent) this.input.style.setProperty('--sm-range-fill', percent);
  }

  attach() {}

  detach() {}
}

const KINDS = { date: DateField, time: TimeField, number: NumberField, range: RangeField };

/** Gives a date, time, number or range input the app's own control. Safe to call twice. */
export function enhanceInput(input) {
  if (!(input instanceof HTMLInputElement)) return null;
  const existing = controls.get(input);
  if (existing) {
    existing.attach();
    return existing;
  }
  const Kind = KINDS[input.type];
  if (!Kind) return null;
  const control = new Kind(input);
  controls.set(input, control);
  return control;
}

/** The input left the page for good: what was drawn for it goes too. */
export function releaseInput(input) {
  controls.get(input)?.detach();
}
