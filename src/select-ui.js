/**
 * ScaleMax's own dropdown. Every <select> in the window is drawn by the app, not by the system:
 * a button showing the choice, and a list in the app's look that opens under it.
 *
 * The <select> stays in the page, out of sight, and stays the one source of truth: the rest of
 * the app goes on reading and setting select.value, filling it with <option>s and listening for
 * "change", and none of that code changes. This file mirrors it:
 *   - the button and the list are put right after the select (inside the same dialog or form, so
 *     the list also works in a modal dialog), and follow it when it is moved or removed;
 *   - choosing an option sets select.value and fires "input" and "change", as the system's does;
 *   - select.value set by code, options added or renamed, disabled and hidden all show at once.
 * A select made later (the image and video options) is picked up as it enters the page
 * (src/controls-ui.js watches for them).
 *
 * Keyboard, as on a system dropdown: Space, Return or the arrows open it; arrows, Home, End and
 * Page keys move; typing letters jumps to an option; Return or Space chooses; Escape closes
 * without choosing (and does not close the dialog around it). DOM by createElement only.
 */
import { firstEnabled, lastEnabled, moveActive, placePanel, typeaheadIndex } from './controls.mjs';
import { tipOf } from './tooltip-ui.js';

const SVG = 'http://www.w3.org/2000/svg';
const controllers = new WeakMap();
let serial = 0;

/** A 16 px line icon in the app's stroke (drawn by CSS: .sm-control-icon). */
export function icon(className, d) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('sm-control-icon', className);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

/** Runs `after` whenever code sets `name` on this element (select.value = …), which fires no event. */
export function watchProperty(element, prototype, name, after) {
  const original = Object.getOwnPropertyDescriptor(prototype, name);
  if (!original?.set || !original.get) return;
  Object.defineProperty(element, name, {
    configurable: true,
    enumerable: original.enumerable,
    get() { return original.get.call(this); },
    set(value) {
      original.set.call(this, value);
      after();
    },
  });
}

function optionLabel(option) {
  return (option.label || option.textContent || '').trim();
}

class SelectControl {
  constructor(select) {
    this.select = select;
    this.active = -1;
    this.query = '';
    this.queryTimer = 0;
    this.swallowSpace = false;
    this.pressedOpen = false;
    serial += 1;
    const listId = `sm-select-list-${serial}`;

    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.setAttribute('role', 'combobox');
    this.button.setAttribute('aria-haspopup', 'listbox');
    this.button.setAttribute('aria-expanded', 'false');
    this.button.setAttribute('aria-controls', listId);
    this.value = document.createElement('span');
    this.value.className = 'sm-select-value';
    this.button.append(this.value, icon('sm-select-chevron', 'M4 6.25 8 10.25l4-4'));

    this.list = document.createElement('div');
    this.list.id = listId;
    this.list.className = 'sm-select-list';
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('popover', 'auto');
    this.list.tabIndex = -1;

    select.classList.add('sm-select-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    this.attach();

    // A label's click, or code calling select.focus(), lands on the button.
    select.addEventListener('focus', () => this.button.focus());
    select.addEventListener('change', () => this.sync());
    select.addEventListener('input', () => this.sync());
    watchProperty(select, HTMLSelectElement.prototype, 'value', () => this.sync());
    watchProperty(select, HTMLSelectElement.prototype, 'selectedIndex', () => this.sync());
    this.observer = new MutationObserver(() => this.sync());
    this.observer.observe(select, { childList: true, subtree: true, attributes: true, characterData: true });
    select.form?.addEventListener('reset', () => setTimeout(() => this.sync(), 0));

    this.button.addEventListener('keydown', (event) => this.onKeydown(event));
    this.button.addEventListener('keyup', (event) => {
      if (event.key === ' ' && this.swallowSpace) event.preventDefault();
      this.swallowSpace = false;
    });
    // A press on the button while the list is open closes it (the browser's own light dismiss,
    // on pointer up); the click that follows must not open it again.
    this.button.addEventListener('pointerdown', () => { this.pressedOpen = this.isOpen(); });
    this.button.addEventListener('click', () => {
      const wasOpen = this.pressedOpen;
      this.pressedOpen = false;
      if (this.isOpen()) this.close();
      else if (!wasOpen) this.open();
    });
    // Escape and a click elsewhere close it without this file being asked.
    this.list.addEventListener('toggle', (event) => { if (event.newState !== 'open') this.onClosed(); });
    this.list.addEventListener('pointermove', (event) => {
      const index = this.indexOf(event.target);
      if (index >= 0 && !this.items[index].disabled) this.setActive(index, false);
    });
    this.list.addEventListener('click', (event) => {
      // Inside a <label> (the image and video options) a click would also be passed to the select.
      event.preventDefault();
      const index = this.indexOf(event.target);
      if (index >= 0) this.choose(index);
    });
    this.reposition = () => { if (this.isOpen()) this.place(); };
    this.closeOnScroll = (event) => { if (this.isOpen() && !this.list.contains(event.target)) this.close(); };
    this.sync();
  }

  get items() {
    return [...this.select.options].map((option) => ({ label: optionLabel(option), disabled: option.disabled, value: option.value }));
  }

  /** Puts the button and the list right after the select (again, when the select was moved). */
  attach() {
    if (this.select.nextSibling !== this.button) this.select.after(this.button);
    if (this.button.nextSibling !== this.list) this.button.after(this.list);
  }

  detach() {
    if (this.isOpen()) this.close();
    this.button.remove();
    this.list.remove();
  }

  isOpen() {
    return this.list.isConnected && this.list.matches(':popover-open');
  }

  /** Opens the list already in its place (drawn, shown and placed in one go: no jump). */
  open() {
    if (this.isOpen() || this.button.disabled || !this.list.isConnected) return;
    this.render();
    this.list.showPopover();
    const items = this.items;
    const selected = this.select.selectedIndex;
    this.place();
    this.setActive(selected >= 0 && !items[selected]?.disabled ? selected : firstEnabled(items), true);
    this.button.setAttribute('aria-expanded', 'true');
    this.button.toggleAttribute('data-open', true);
    window.addEventListener('resize', this.reposition);
    document.addEventListener('scroll', this.closeOnScroll, true);
  }

  close() {
    if (this.isOpen()) this.list.hidePopover();
    this.onClosed();
  }

  /** The button and (when open) the list say what the select says now. */
  sync() {
    const select = this.select;
    // The select's own classes carry the per-place sizing (.media-select, .long-task-hours).
    const classes = ['sm-select', ...[...select.classList].filter((name) => name !== 'sm-select-native')];
    if (this.button.className !== classes.join(' ')) this.button.className = classes.join(' ');
    const chosen = select.selectedOptions[0];
    const text = chosen ? optionLabel(chosen) : '';
    if (this.value.textContent !== text) this.value.textContent = text;
    this.button.toggleAttribute('data-empty', !text);
    const disabled = select.matches(':disabled');
    if (this.button.disabled !== disabled) this.button.disabled = disabled;
    if (disabled && this.isOpen()) this.close();

    const labels = [...(select.labels || [])].map((label) => {
      if (!label.id) label.id = `sm-label-${(serial += 1)}`;
      return label.id;
    });
    const name = select.getAttribute('aria-label');
    const labelledby = select.getAttribute('aria-labelledby') || labels.join(' ');
    this.mirror('aria-label', name);
    this.mirror('aria-labelledby', name ? null : labelledby || null);
    this.mirror('aria-describedby', select.getAttribute('aria-describedby'));
    // The select's hint, whether or not src/tooltip-ui.js has moved it out of the title yet.
    const hint = tipOf(select);
    if (tipOf(this.button) !== hint) this.button.title = hint;
    if (this.isOpen()) this.render();
  }

  mirror(name, value) {
    if (value) {
      if (this.button.getAttribute(name) !== value) this.button.setAttribute(name, value);
    } else if (this.button.hasAttribute(name)) this.button.removeAttribute(name);
  }

  /** Draws the options. Called as the list opens, and again when they change while it is open. */
  render() {
    const selected = this.select.selectedIndex;
    const rows = this.items.map((item, index) => {
      const row = document.createElement('div');
      row.id = `${this.list.id}-${index}`;
      row.className = 'sm-select-option';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === selected));
      if (item.disabled) row.setAttribute('aria-disabled', 'true');
      row.dataset.index = String(index);
      const label = document.createElement('span');
      label.className = 'sm-select-option-label';
      label.textContent = item.label;
      row.append(label, icon('sm-select-check', 'M3.5 8.4 6.6 11.5 12.5 4.9'));
      return row;
    });
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'sm-select-empty';
      empty.textContent = 'Nothing to choose yet';
      rows.push(empty);
    }
    this.list.replaceChildren(...rows);
    if (this.isOpen()) {
      this.setActive(Math.min(this.active, this.items.length - 1), false);
      this.place();
    }
  }

  onClosed() {
    this.active = -1;
    this.button.setAttribute('aria-expanded', 'false');
    this.button.toggleAttribute('data-open', false);
    this.button.removeAttribute('aria-activedescendant');
    window.removeEventListener('resize', this.reposition);
    document.removeEventListener('scroll', this.closeOnScroll, true);
  }

  /** Under the button, as wide as it at least; above it when there is no room below. */
  place() {
    const list = this.list;
    const anchor = this.button.getBoundingClientRect();
    list.style.setProperty('max-height', 'none');
    list.style.setProperty('min-width', `${Math.round(anchor.width)}px`);
    const spot = placePanel({
      anchor,
      panel: { width: list.offsetWidth, height: list.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      gap: 6,
      margin: 8,
    });
    list.style.setProperty('left', `${spot.left}px`);
    list.style.setProperty('top', `${spot.top}px`);
    list.style.setProperty('max-height', `${Math.min(spot.maxHeight, 336)}px`);
    list.dataset.side = spot.side;
  }

  indexOf(target) {
    const row = target instanceof Element ? target.closest('.sm-select-option') : null;
    return row && this.list.contains(row) ? Number(row.dataset.index) : -1;
  }

  setActive(index, reveal) {
    this.active = index;
    for (const row of this.list.querySelectorAll('.sm-select-option')) {
      const on = Number(row.dataset.index) === index;
      row.classList.toggle('is-active', on);
      if (on) {
        this.button.setAttribute('aria-activedescendant', row.id);
        if (reveal) row.scrollIntoView({ block: 'nearest' });
      }
    }
    if (index < 0) this.button.removeAttribute('aria-activedescendant');
  }

  /** The user's choice: the select takes it and says so, exactly as the system's dropdown does. */
  choose(index) {
    const option = this.select.options[index];
    if (!option || option.disabled) return;
    this.close();
    if (this.select.selectedIndex === index) return;
    this.select.selectedIndex = index;
    this.select.dispatchEvent(new Event('input', { bubbles: true }));
    this.select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  typed(letter) {
    clearTimeout(this.queryTimer);
    this.query += letter;
    this.queryTimer = setTimeout(() => { this.query = ''; }, 700);
    const open = this.isOpen();
    const found = typeaheadIndex(this.items, this.query, open ? this.active : this.select.selectedIndex);
    if (found < 0) return;
    if (open) this.setActive(found, true);
    else this.choose(found);
  }

  onKeydown(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const open = this.isOpen();
    const items = this.items;
    const move = (index) => {
      event.preventDefault();
      if (!open) {
        this.open();
        return;
      }
      if (index >= 0) this.setActive(index, true);
    };
    switch (event.key) {
      case 'ArrowDown': move(moveActive(items, this.active, 1)); break;
      case 'ArrowUp': move(moveActive(items, this.active, -1)); break;
      case 'PageDown': move(moveActive(items, this.active, 8)); break;
      case 'PageUp': move(moveActive(items, this.active, -8)); break;
      case 'Home': if (open) move(firstEnabled(items)); break;
      case 'End': if (open) move(lastEnabled(items)); break;
      case 'Enter':
      case ' ':
        // Closed: the button's own click opens the list. Open: choose the highlighted option.
        if (this.query && event.key === ' ') {
          event.preventDefault();
          this.swallowSpace = true;
          this.typed(' ');
        } else if (open) {
          event.preventDefault();
          this.swallowSpace = event.key === ' ';
          if (this.active >= 0) this.choose(this.active);
          else this.close();
        }
        break;
      case 'Tab':
        this.close();
        break;
      default:
        if (event.key.length === 1) {
          event.preventDefault();
          this.typed(event.key);
        }
    }
  }
}

/** Gives one <select> the app's dropdown. Safe to call twice. A list box (multiple, size > 1) is left alone. */
export function enhanceSelect(select) {
  if (!(select instanceof HTMLSelectElement) || select.multiple || select.size > 1) return null;
  const existing = controllers.get(select);
  if (existing) {
    existing.attach();
    existing.sync();
    return existing;
  }
  const control = new SelectControl(select);
  controllers.set(select, control);
  return control;
}

/** The select left the page for good: its button and list go with it. */
export function releaseSelect(select) {
  controllers.get(select)?.detach();
}
