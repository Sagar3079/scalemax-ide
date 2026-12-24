import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  firstEnabled, lastEnabled, moveActive, typeaheadIndex, placePanel,
  daysInMonth, parseISODate, formatISODate, addMonths, addDays, compareDates, weekdayOf, monthGrid, weekStartFor,
  parseTime, formatTime, stepNumber, rangePercent,
} from '../src/controls.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const item = (label, disabled = false) => ({ label, disabled });
const LIST = [item('Daily'), item('Weekly', true), item('Weekdays'), item('Once'), item('Every N minutes', true)];

// --- Lists -----------------------------------------------------------------------------------

test('the first and last choosable items skip the disabled ones', () => {
  assert.equal(firstEnabled(LIST), 0);
  assert.equal(lastEnabled(LIST), 3);
  assert.equal(firstEnabled([item('a', true), item('b')]), 1);
  assert.equal(firstEnabled([item('a', true)]), -1);
  assert.equal(lastEnabled([]), -1);
});

test('the highlight steps over disabled items and stops at the ends', () => {
  assert.equal(moveActive(LIST, 0, 1), 2, 'down from Daily skips the disabled Weekly');
  assert.equal(moveActive(LIST, 2, -1), 0, 'and up again');
  assert.equal(moveActive(LIST, 3, 1), 3, 'no wrap at the bottom: the last usable item keeps the highlight');
  assert.equal(moveActive(LIST, 0, -1), 0, 'no wrap at the top');
  assert.equal(moveActive(LIST, 0, 10), 3, 'a page down ends on the last usable item');
  assert.equal(moveActive(LIST, 3, -10), 0, 'a page up on the first');
  assert.equal(moveActive(LIST, -1, 1), 0, 'nothing highlighted: down starts at the first');
  assert.equal(moveActive(LIST, -1, -1), 3, 'nothing highlighted: up starts at the last');
  assert.equal(moveActive(LIST, 1, 1), 2, 'from a disabled item it still moves on');
  assert.equal(moveActive([], 0, 1), -1);
  assert.equal(moveActive([item('a', true), item('b', true)], 0, 1), -1, 'nothing to land on');
});

test('typing jumps to the item that starts with the letters', () => {
  assert.equal(typeaheadIndex(LIST, 'o', -1), 3, 'o: Once');
  assert.equal(typeaheadIndex(LIST, 'w', 0), 2, 'w: Weekdays, the disabled Weekly is passed over');
  assert.equal(typeaheadIndex(LIST, 'W', 0), 2, 'capitals do not matter');
  assert.equal(typeaheadIndex(LIST, 'da', 3), 0, 'several letters search from the highlight, round the end');
  assert.equal(typeaheadIndex(LIST, 'x', 0), -1);
  assert.equal(typeaheadIndex(LIST, '', 0), -1);
  const names = [item('Basic'), item('Balanced'), item('Bold'), item('Careful')];
  assert.equal(typeaheadIndex(names, 'b', 0), 1, 'the same letter again moves to the next match');
  assert.equal(typeaheadIndex(names, 'bb', 1), 2, 'and again');
  assert.equal(typeaheadIndex(names, 'b', 2), 0, 'then round to the first');
  assert.equal(typeaheadIndex(names, 'ba', 0), 0, 'different letters count the highlighted item itself');
  assert.equal(typeaheadIndex(names, 'bal', 0), 1);
  assert.equal(typeaheadIndex([item('  Padded')], 'p', -1), 0, 'leading spaces are ignored');
});

// --- Floating panels -------------------------------------------------------------------------

const VIEW = { width: 1200, height: 800 };
const anchorAt = (left, top, width = 200, height = 38) => ({ left, top, right: left + width, bottom: top + height });

test('a panel opens below its control, at its left edge', () => {
  const spot = placePanel({ anchor: anchorAt(100, 100), panel: { width: 240, height: 300 }, viewport: VIEW });
  assert.deepEqual(spot, { left: 100, top: 144, maxHeight: 648, side: 'below' });
});

test('a panel that does not fit below opens above when there is more room there', () => {
  const spot = placePanel({ anchor: anchorAt(100, 600), panel: { width: 240, height: 300 }, viewport: VIEW });
  assert.equal(spot.side, 'above');
  assert.equal(spot.top, 600 - 6 - 300);
  assert.equal(spot.maxHeight, 600 - 6 - 8);
});

test('a panel stays below when neither side fits but below has more room', () => {
  const spot = placePanel({ anchor: anchorAt(100, 300), panel: { width: 240, height: 900 }, viewport: VIEW });
  assert.equal(spot.side, 'below');
  assert.equal(spot.maxHeight, 800 - 338 - 6 - 8, 'its height is capped to the room there');
  assert.equal(spot.top, 344);
});

test('a panel never leaves the window sideways', () => {
  const right = placePanel({ anchor: anchorAt(1100, 100, 90), panel: { width: 320, height: 200 }, viewport: VIEW });
  assert.equal(right.left, 1200 - 8 - 320, 'pulled in from the right edge');
  const left = placePanel({ anchor: anchorAt(2, 100, 30), panel: { width: 200, height: 40 }, viewport: VIEW, align: 'center', margin: 6 });
  assert.equal(left.left, 6, 'a centred hint near the left edge is pushed in');
  const end = placePanel({ anchor: anchorAt(500, 100, 200), panel: { width: 320, height: 200 }, viewport: VIEW, align: 'end' });
  assert.equal(end.left, 700 - 320, 'align end: right edges meet');
  const centre = placePanel({ anchor: anchorAt(500, 100, 200), panel: { width: 100, height: 30 }, viewport: VIEW, align: 'center' });
  assert.equal(centre.left, 550);
});

test('a panel in a very small window keeps a usable height and stays on screen', () => {
  const spot = placePanel({ anchor: anchorAt(10, 60, 100, 30), panel: { width: 400, height: 300 }, viewport: { width: 320, height: 160 } });
  assert.equal(spot.maxHeight, 96, 'never under the minimum height');
  assert.equal(spot.left, 8, 'a panel wider than the window starts at the margin');
  assert.ok(spot.top >= 8);
});

test('a hint may ask to open above', () => {
  const spot = placePanel({ anchor: anchorAt(100, 400), panel: { width: 120, height: 30 }, viewport: VIEW, prefer: 'above', gap: 8, minHeight: 0 });
  assert.equal(spot.side, 'above');
  assert.equal(spot.top, 400 - 8 - 30);
});

// --- Dates -----------------------------------------------------------------------------------

test('dates are read and written as the form control writes them', () => {
  assert.deepEqual(parseISODate('2026-12-06'), { year: 2026, month: 12, day: 6 });
  assert.deepEqual(parseISODate(' 2028-02-29 '), { year: 2028, month: 2, day: 29 }, 'a leap day');
  assert.equal(parseISODate('2027-02-29'), null, 'not a real day');
  assert.equal(parseISODate('2026-13-01'), null);
  assert.equal(parseISODate('2026-00-10'), null);
  assert.equal(parseISODate('06/12/2026'), null);
  assert.equal(parseISODate(''), null);
  assert.equal(parseISODate(null), null);
  assert.equal(formatISODate({ year: 2026, month: 3, day: 9 }), '2026-03-09');
  assert.equal(formatISODate({ year: 987, month: 1, day: 1 }), '0987-01-01');
});

test('months and days count correctly across years and leap years', () => {
  assert.equal(daysInMonth(2026, 2), 28);
  assert.equal(daysInMonth(2028, 2), 29);
  assert.equal(daysInMonth(2026, 12), 31);
  assert.deepEqual(addMonths({ year: 2026, month: 12 }, 1), { year: 2027, month: 1 });
  assert.deepEqual(addMonths({ year: 2026, month: 1 }, -1), { year: 2025, month: 12 });
  assert.deepEqual(addMonths({ year: 2026, month: 6 }, -18), { year: 2024, month: 12 });
  assert.deepEqual(addMonths({ year: 2026, month: 6 }, 12), { year: 2027, month: 6 });
  assert.deepEqual(addDays({ year: 2026, month: 12, day: 31 }, 1), { year: 2027, month: 1, day: 1 });
  assert.deepEqual(addDays({ year: 2028, month: 3, day: 1 }, -1), { year: 2028, month: 2, day: 29 });
  assert.deepEqual(addDays({ year: 2026, month: 12, day: 6 }, 7), { year: 2026, month: 12, day: 13 });
  assert.equal(compareDates({ year: 2026, month: 12, day: 6 }, { year: 2026, month: 12, day: 6 }), 0);
  assert.equal(compareDates({ year: 2026, month: 2, day: 10 }, { year: 2026, month: 11, day: 1 }), -1);
  assert.equal(compareDates({ year: 2027, month: 1, day: 1 }, { year: 2026, month: 12, day: 31 }), 1);
  assert.equal(weekdayOf({ year: 2026, month: 12, day: 6 }), 0, '6 December 2026 is a Sunday');
  assert.equal(weekdayOf({ year: 2026, month: 12, day: 24 }), 4, '24 December 2026 is a Thursday');
});

test('a month is always six full weeks, padded with its neighbours', () => {
  const weeks = monthGrid(2026, 12, 1);
  assert.equal(weeks.length, 6);
  assert.ok(weeks.every((week) => week.length === 7));
  assert.deepEqual(weeks[0][0], { year: 2026, month: 11, day: 30, inMonth: false }, 'a Monday start: 30 November leads');
  assert.deepEqual(weeks[0][1], { year: 2026, month: 12, day: 1, inMonth: true });
  assert.deepEqual(weeks[5][6], { year: 2027, month: 1, day: 10, inMonth: false });
  assert.equal(weeks.flat().filter((day) => day.inMonth).length, 31);
  const sunday = monthGrid(2026, 12, 0);
  assert.deepEqual(sunday[0][0], { year: 2026, month: 11, day: 29, inMonth: false }, 'a Sunday start');
  assert.deepEqual(sunday[0][2], { year: 2026, month: 12, day: 1, inMonth: true });
  const february = monthGrid(2027, 2, 1);
  assert.deepEqual(february[0][0], { year: 2027, month: 2, day: 1, inMonth: true }, 'a month that starts on the week start has no lead');
  assert.equal(february.flat().filter((day) => day.inMonth).length, 28);
  for (const week of weeks) for (const day of week) assert.equal((weekdayOf(day) + 6) % 7, week.indexOf(day), 'each column is one weekday');
});

test('the week starts where the locale starts it, on Monday when unknown', () => {
  assert.equal(weekStartFor('en-GB'), 1);
  assert.equal(weekStartFor('en-US'), 0);
  assert.equal(weekStartFor('not a locale !!'), 1);
  assert.equal(weekStartFor(''), 1);
});

// --- Times -----------------------------------------------------------------------------------

test('times are read and written as the form control writes them', () => {
  assert.deepEqual(parseTime('09:05'), { hour: 9, minute: 5 });
  assert.deepEqual(parseTime('23:59:30'), { hour: 23, minute: 59 }, 'seconds are accepted and dropped');
  assert.deepEqual(parseTime('00:00:00.500'), { hour: 0, minute: 0 });
  assert.equal(parseTime('24:00'), null);
  assert.equal(parseTime('12:60'), null);
  assert.equal(parseTime('9:05'), null);
  assert.equal(parseTime(''), null);
  assert.equal(formatTime({ hour: 9, minute: 5 }), '09:05');
  assert.equal(formatTime({ hour: 0, minute: 0 }), '00:00');
});

// --- Numbers ---------------------------------------------------------------------------------

test('the plus and minus buttons move one step and stay inside the limits', () => {
  assert.equal(stepNumber('60', { min: '1', max: '1440', step: '1' }, 1), 61);
  assert.equal(stepNumber('60', { min: '1', max: '1440', step: '1' }, -1), 59);
  assert.equal(stepNumber('1', { min: '1', max: '1440' }, -1), 1, 'never under the minimum');
  assert.equal(stepNumber('1440', { min: '1', max: '1440' }, 1), 1440, 'never over the maximum');
  assert.equal(stepNumber('5000', { min: '1', max: '1440' }, -1), 1440, 'a typed value outside the limits is pulled in');
  assert.equal(stepNumber('', { min: '5', max: '10' }, 1), 5, 'an empty field starts at the minimum');
  assert.equal(stepNumber('', {}, 1), 0, 'or at 0 when there is none');
  assert.equal(stepNumber('abc', { min: '2' }, -1), 2);
  assert.equal(stepNumber('3', {}, 1), 4, 'no step given: 1');
  assert.equal(stepNumber('3', { step: 'any' }, 1), 4);
  assert.equal(stepNumber('3', { step: '0' }, 1), 4);
  assert.equal(stepNumber('0.1', { step: '0.2' }, 1), 0.3, 'no stray binary digits');
  assert.equal(stepNumber('1.25', { step: '0.5' }, -1), 0.75);
  assert.equal(stepNumber('-2', { step: '5' }, 1), 3);
});

test('a slider knows how far along it is', () => {
  assert.equal(rangePercent(50, 0, 100), 50);
  assert.equal(rangePercent('2', '1', '5'), 25);
  assert.equal(rangePercent(0, 0, 100), 0);
  assert.equal(rangePercent(100, 0, 100), 100);
  assert.equal(rangePercent(150, 0, 100), 100, 'never past the end');
  assert.equal(rangePercent(-5, 0, 100), 0);
  assert.equal(rangePercent(5, 10, 10), 0, 'an empty track');
  assert.equal(rangePercent('x', 0, 100), 0);
  assert.equal(rangePercent(30, '', ''), 30, 'the form defaults: 0 to 100');
});

// --- How the page uses them ------------------------------------------------------------------

const CONTROL_FILES = ['src/controls.mjs', 'src/select-ui.js', 'src/picker-ui.js', 'src/tooltip-ui.js', 'src/controls-ui.js'];

test('the page loads the custom controls: their styles after the tokens and the page parts, their script as a module', () => {
  const html = read('src/index.html');
  const controls = html.indexOf('<link rel="stylesheet" href="controls.css"');
  const at = (file) => html.indexOf(`<link rel="stylesheet" href="${file}.css"`);
  assert.ok(controls > 0, 'controls.css is linked');
  const order = ['tokens', 'base', 'shell', 'chat', 'meter', 'addons', 'pages'].map(at);
  assert.ok(order.every((place) => place > 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'tokens first, then what every page is made of');
  assert.equal(html.indexOf('<link rel="stylesheet"'), order[0]);
  assert.ok(controls > order.at(-1), 'and the controls over them');
  assert.match(html, /<script type="module" src="controls-ui\.js"><\/script>/);
  assert.ok(html.indexOf('src="controls-ui.js"') > html.indexOf('src="app.js"'), 'after the app, which fills the selects');
});

test('the control files build their DOM by hand and never write markup or inline styles', () => {
  for (const path of CONTROL_FILES) {
    const source = read(path);
    assert.doesNotMatch(source, /\.innerHTML|\.outerHTML|insertAdjacentHTML/, `${path}: no markup strings`);
    assert.doesNotMatch(source, /setAttribute\(\s*['"]style['"]/, `${path}: no style attribute`);
    assert.doesNotMatch(source, /\.style\.cssText/, `${path}: no style text`);
  }
});

test('every dropdown, date, time, number and slider in the page is one the app draws itself', () => {
  const entry = read('src/controls-ui.js');
  for (const kind of ['select', 'input[type="date"]', 'input[type="time"]', 'input[type="number"]', 'input[type="range"]']) {
    assert.ok(entry.includes(kind), `controls-ui.js covers ${kind}`);
  }
  assert.match(entry, /MutationObserver/, 'and the ones added later');
  assert.match(entry, /startTooltips\(\)/, 'the hints start with them');
  const css = read('src/controls.css');
  assert.match(css, /\.sm-select-native\s*\{/, 'the real control is hidden, not removed');
  for (const part of ['.sm-select-list', '.sm-calendar-day', '.sm-time-column', '.sm-number-step', '.sm-tooltip',
    'input[type="checkbox"]', 'input[type="radio"]', 'input[type="range"]', '::-webkit-slider-thumb', '::-webkit-search-cancel-button', '::-webkit-resizer', 'progress']) {
    assert.ok(css.includes(part), `controls.css styles ${part}`);
  }
  assert.match(css, /prefers-reduced-motion/, 'the open animation is dropped for reduced motion');
});

test('no hint is left to the system tooltip, and no question to the system box', () => {
  const tooltip = read('src/tooltip-ui.js');
  assert.match(tooltip, /removeAttribute\('title'\)/, 'titles are moved out of the page');
  assert.match(tooltip, /attributeFilter: \['title'\]/, 'also the ones set later');
  assert.match(tooltip, /aria-label|aria-description/, 'a screen reader keeps the words');
  const sources = readdirSync(new URL('../src/', import.meta.url)).filter((name) => /\.(js|mjs)$/.test(name));
  assert.ok(sources.length > 40, 'the source folder was read');
  for (const name of sources) {
    const source = read(`src/${name}`).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(source, /\b(?:window\.)?alert\(/, `${name}: no system alert`);
    assert.doesNotMatch(source, /\bwindow\.prompt\(/, `${name}: no system prompt`);
    // The confirmation sheet keeps one fallback for a page that has no sheet at all.
    if (name !== 'confirm-dialog.js') assert.doesNotMatch(source, /\bwindow\.confirm\(|(?<![.\w])confirm\(/, `${name}: asks in the app's own sheet`);
    // A hint is cleared by setting it to '' (removing a title already moved out changes nothing).
    if (name !== 'tooltip-ui.js') assert.doesNotMatch(source, /removeAttribute\(\s*['"]title['"]\s*\)/, `${name}: clears a hint with title = ''`);
  }
});

test('forms that check their own fields do not show the system validation bubble', () => {
  const html = read('src/index.html');
  for (const id of ['provider-form', 'automation-form', 'plugins-git-form', 'plugins-market-form', 'terminal-form']) {
    const tag = html.match(new RegExp(`<form[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `#${id} is in the page`);
    assert.match(tag[0], /\bnovalidate\b/, `#${id} is novalidate`);
  }
  // No form is left that could show it: a form with a required field, a pattern or a typed
  // address either checks itself (novalidate) or is listed here with the reason.
  const forms = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map((match) => match[0]);
  assert.ok(forms.length >= 10, 'the forms were read');
  for (const form of forms) {
    const open = form.slice(0, form.indexOf('>') + 1);
    const checks = /\srequired[\s>/]|\spattern=|type="(?:url|email)"|\sminlength=/.test(form.slice(open.length));
    if (checks) assert.match(open, /\bnovalidate\b/, `${open} checks its own fields`);
  }
});
