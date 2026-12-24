/**
 * The parts every list of Add-ons is made of: a row (logo, name, what it does, its switch or button),
 * drawn again without losing the keyboard's place, and the dialog a click on a row opens
 * (#detail-dialog). DOM by createElement / textContent only.
 */
export function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

// A control that waits says so (aria-disabled) and does nothing, but keeps the keyboard: a disabled one drops it.
function waiting(node, busy, onClick) {
  if (busy) node.setAttribute('aria-disabled', 'true');
  if (onClick) node.addEventListener('click', (event) => { if (node.getAttribute('aria-disabled') !== 'true') onClick(event); });
}

/** A switch. `label` names it for a screen reader, `tip` says what it does; `key` finds it again after a redraw. */
export function switchNode({ label, checked, disabled = false, busy = false, key = '', tip = '', onClick }) {
  const node = el('button', 'switch');
  node.setAttribute('role', 'switch');
  node.setAttribute('aria-checked', String(Boolean(checked)));
  node.setAttribute('aria-label', label);
  if (tip) node.title = tip;
  if (key) node.dataset.key = key;
  node.disabled = Boolean(disabled);
  node.append(el('span', 'switch-thumb'));
  waiting(node, busy, onClick);
  return node;
}

/** A line button. `aria`: its name where the word alone does not say which row it belongs to. */
export function buttonNode({ label, kind = 'secondary', aria = '', disabled = false, busy = false, key = '', tip = '', onClick }) {
  const node = el('button', `button ${kind}`, label);
  if (aria) node.setAttribute('aria-label', aria);
  if (tip) node.title = tip;
  if (key) node.dataset.key = key;
  node.disabled = Boolean(disabled);
  waiting(node, busy, onClick);
  return node;
}

/**
 * One row. The name is a button when the row opens something; it covers the row, so a click anywhere
 * beside the controls opens it. `tone`: '' | 'warn' for the line; `cost`: a figure in its own column.
 */
export function rowNode({ key, badge = null, name, tag = '', line = '', tone = '', cost, end = [], busy = false, onOpen = null }) {
  const row = el('div', 'addon-row');
  row.dataset.row = key;
  if (busy) row.setAttribute('aria-busy', 'true');
  if (badge) row.append(badge);
  const title = el(onOpen ? 'button' : 'span', 'addon-name', name);
  if (onOpen) {
    title.dataset.key = `${key}:open`;
    title.setAttribute('aria-haspopup', 'dialog');
    title.addEventListener('click', onOpen);
  }
  if (tag) title.append(' ', el('span', 'addon-tag', tag));
  const text = el('span', 'addon-line', line);
  if (tone) text.dataset.tone = tone;
  row.append(title, text);
  if (cost !== undefined) row.append(el('span', 'addon-cost', cost));
  const controls = el('span', 'addon-end');
  controls.append(...end);
  row.append(controls);
  return row;
}

/** Puts `nodes` into `list`; the focus goes back to the same control, else to the same row. */
export function redraw(list, nodes) {
  if (!list) return;
  const active = document.activeElement;
  const held = active && list.contains?.(active) ? { key: active.dataset?.key || '', row: active.closest?.('[data-row]')?.dataset.row || '' } : null;
  list.replaceChildren(...nodes);
  if (!held) return;
  focusIn(list, held.key, held.row);
}

const NAMES = '.addon-name, .skill-name, .expert-name';
const LINES = '.addon-line, .skill-desc, .expert-desc';
const ROWS = '.addon-row, .skill-card, .expert-card';

/** A name or line the row cuts has a hint with all of it; one that can be read has none. */
export function hintCut(event) {
  const row = event.target.closest?.(ROWS);
  if (!row) return;
  for (const node of [row.querySelector(NAMES), row.querySelector(LINES)]) {
    if (!node) continue;
    const cut = node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight + 2;
    const hint = cut ? node.textContent : '';
    if ((node.title || node.dataset.smTip || '') !== hint) node.title = hint;
  }
}

/**
 * The keyboard in lists of rows (`scope` holds them): the arrow keys move from name to name, Home and End
 * to the first and the last. In a search field (`field`) the arrow down goes to the first row, Enter
 * opens it, and Escape empties the field.
 */
export function bindRowKeys(scope, field = null) {
  if (!scope) return;
  const names = () => [...scope.querySelectorAll('button.addon-name, button.skill-name, button.expert-name')].filter((node) => node.getClientRects().length > 0);
  for (const type of ['pointerover', 'focusin']) scope.addEventListener(type, hintCut);
  scope.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const all = names();
    const at = all.indexOf(event.target);
    if (at < 0) return;
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    if (to < 0 && field) field.focus();
    else all[Math.min(Math.max(0, to), all.length - 1)].focus();
  });
  field?.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && field.value) {
      event.preventDefault();
      event.stopPropagation();
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (event.key === 'ArrowDown' || (event.key === 'Enter' && field.value.trim())) {
      const [first] = names();
      if (!first) return;
      event.preventDefault();
      if (event.key === 'Enter') first.click();
      else first.focus();
    }
  });
}

/** Gives the focus to the control `key`, else to the first one of the row `row`; false when neither is in `scope`. */
export function focusIn(scope, key, row = '') {
  const all = [...(scope?.querySelectorAll?.('[data-key]') || [])].filter((node) => !node.disabled);
  const target = all.find((node) => key && node.dataset.key === key) || all.find((node) => row && node.closest('[data-row]')?.dataset.row === row);
  target?.focus();
  return Boolean(target);
}

// ---- The dialog -------------------------------------------------------------------------------------

/** A fact: its name at the left, the value at the right. */
export function factNode(label, value) {
  const row = el('div', 'detail-fact');
  row.append(el('span', 'detail-fact-name', label), typeof value === 'string' ? el('span', 'detail-fact-value', value) : value);
  return row;
}

/** A switch with its name and one line under it, for the dialog. */
export function settingNode({ label, line = '', control }) {
  const row = el('div', 'preference-row');
  const text = el('div', 'preference-text');
  text.append(el('span', '', label));
  if (line) text.append(el('p', 'status-text', line));
  row.append(text, control);
  return row;
}

export const factsNode = (nodes) => {
  const list = el('div', 'detail-facts');
  list.append(...nodes);
  return list;
};

/** What stands under a small head: words, or nodes. */
export function sectionNode(title, ...content) {
  const section = el('section', 'detail-section');
  section.append(el('h3', 'group-head', title), ...content.map((item) => (typeof item === 'string' ? el('p', 'detail-value', item) : item)));
  return section;
}

export function closeDetail() {
  const dialog = document.getElementById('detail-dialog');
  if (dialog?.open) dialog.close();
}

/** Opens the dialog about one thing. `buttons` stand at the bottom right, the main one last. */
export function openDetail({ title, line = '', parts = [], buttons = [] }) {
  const dialog = document.getElementById('detail-dialog');
  const content = document.getElementById('detail-content');
  if (!dialog || !content) return false;
  const heading = document.getElementById('detail-title');
  if (heading) heading.textContent = title;
  const description = document.getElementById('detail-description');
  if (description) {
    description.textContent = line;
    description.hidden = !line;
  }
  const nodes = parts.filter(Boolean);
  if (buttons.length) {
    const row = el('div', 'button-row detail-actions');
    row.append(...buttons);
    nodes.push(row);
  }
  content.replaceChildren(...nodes);
  if (!dialog.open) dialog.showModal();
  return true;
}
