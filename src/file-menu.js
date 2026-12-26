/**
 * Small shared pieces of everything about files: the icons, the app's own menu ("…" and
 * right-click), and the sheet that asks for a name (rename, new file, new folder). DOM by
 * createElement only; looks in src/files.css.
 */
import { moveActive, placePanel, typeaheadIndex } from './controls.mjs';
import { onCloseMenus } from './menus.js';

const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  // Kinds of file (src/file-kinds.mjs).
  document: ['M6 3h8l4 4v14H6Z', 'M14 3v4h4', 'M9 12h6M9 16h6'],
  pdf: ['M6 3h8l4 4v14H6Z', 'M14 3v4h4', 'M9.5 17c3-2 4.5-5.5 2.5-5.5S11 15 15 16'],
  sheet: ['M4 5h16v14H4Z', 'M4 10h16M4 14.5h16M10 5v14'],
  slides: ['M4 5h16v11H4Z', 'M12 16v4M9 20h6', 'M8 12.5v-2M12 12.5v-4M16 12.5v-3'],
  image: ['M4 5h16v14H4Z', 'm4 16.5 4.5-4.5 4 4 3-3 4.5 4.5', 'M15.5 9.5h.01'],
  audio: ['M9 18V6l10-2v12', 'M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z', 'M19 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z'],
  video: ['M4 6h16v12H4Z', 'm10.5 9.5 4 2.5-4 2.5Z'],
  archive: ['M4 8h16v11H4Z', 'M3 4h18v4H3Z', 'M10 12h4'],
  page: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M3 12h18', 'M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z'],
  book: ['M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3Z', 'M5 17a3 3 0 0 1 3-3h11'],
  calendar: ['M4 6h16v14H4Z', 'M4 10h16M8 3v4M16 3v4'],
  text: ['M6 3h8l4 4v14H6Z', 'M14 3v4h4', 'M9 11h6M9 14h6M9 17h3'],
  code: ['M6 3h8l4 4v14H6Z', 'M14 3v4h4', 'm10.5 12-2 2 2 2M13.5 12l2 2-2 2'],
  program: ['M4 5h16v14H4Z', 'm8 10 2.5 2L8 14M12.5 14.5H16'],
  data: ['M6 3h8l4 4v14H6Z', 'M14 3v4h4'],
  // Actions.
  open: ['M14 4h6v6', 'M20 4 11 13', 'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4'],
  download: ['M12 4v11', 'm7.5 11 4.5 4.5 4.5-4.5', 'M5 20h14'],
  folder: ['M3 7a2 2 0 0 1 2-2h4.5l2 2.5H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z'],
  more: ['M5.5 12h.01M12 12h.01M18.5 12h.01'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  copy: ['M9 9h11v11H9Z', 'M5 15H4V4h11v1'],
  rename: ['M4 20h4L19 9l-4-4L4 16Z', 'm13 7 4 4'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'm6 7 1 13h10l1-13', 'M10 11v5M14 11v5'],
  newfile: ['M6 3h8l4 4v14H6Z', 'M12 11v6M9 14h6'],
  newfolder: ['M3 7a2 2 0 0 1 2-2h4.5l2 2.5H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z', 'M12 10.5v5M9.5 13h5'],
  undo: ['M8 5 4 9l4 4', 'M4 9h10a5 5 0 0 1 0 10h-3'],
  edit: ['m9 8-4 4 4 4M15 8l4 4-4 4'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z', 'M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z'],
  computer: ['M3 5h18v12H3Z', 'M9 21h6M12 17v4'],
  phone: ['M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3Z', 'M11 18h2'],
  reload: ['M20 12a8 8 0 1 1-2.4-5.7', 'M20 4v4.5h-4.5'],
};

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

/** One of the drawings above, as a line icon in the text's colour. */
export function fileIcon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('data-icon', name);
  for (const d of ICONS[name] || ICONS.data) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** A button with an icon: words beside it, or (`iconOnly`) as its name and hint. */
export function iconButton(icon, label, className, run, { iconOnly = false, hint = '' } = {}) {
  const button = element('button', className);
  button.append(fileIcon(icon));
  if (iconOnly) {
    button.setAttribute('aria-label', hint || label);
    button.title = hint || label;
  } else {
    button.append(element('span', '', label));
    if (hint) button.setAttribute('aria-label', hint);
  }
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    run(event, button);
  });
  return button;
}

// ---- The menu --------------------------------------------------------------------------------
let openedMenu = null;
// The button whose press has just closed its menu: the click of that press does not open it again.
let pressedShut = null;
onCloseMenus(() => closeMenu());

/** Closes the open menu, if any. */
export function closeMenu() {
  openedMenu?.close();
}

/**
 * Opens a menu under `anchor` (a button) or at `point` ({ x, y }, a right-click).
 * `items`: { label, icon?, danger?, disabled?, run() }; null is a line between groups. The arrow
 * keys, Home, End and typing move; Escape, a press elsewhere, a scroll or leaving the window
 * closes; the focus goes back to `returnFocus` (the anchor). Not a popover="auto": the release of
 * the right button that opened it would count as a press elsewhere and close it.
 */
export function openMenu({ anchor = null, point = null, items, label, returnFocus = anchor }) {
  if (anchor && pressedShut === anchor) {
    pressedShut = null;
    return null;
  }
  closeMenu();
  const entries = (items || []).filter((item, index, all) => item || (index > 0 && index < all.length - 1 && all[index - 1]));
  const menu = element('div', 'composer-menu file-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  menu.setAttribute('popover', 'manual');
  menu.tabIndex = -1;
  const buttons = [];
  for (const item of entries) {
    if (!item) {
      const line = element('div', 'file-menu-line');
      line.setAttribute('role', 'separator');
      menu.append(line);
      continue;
    }
    const button = element('button', `composer-menu-option file-menu-option${item.danger ? ' is-danger' : ''}`);
    button.setAttribute('role', 'menuitem');
    button.tabIndex = -1;
    button.disabled = item.disabled === true;
    button.append(fileIcon(item.icon || 'data'), element('span', 'composer-menu-option-name', item.label));
    button.addEventListener('click', () => {
      close({ focus: true });
      item.run();
    });
    button.addEventListener('pointermove', () => { if (document.activeElement !== button && !button.disabled) button.focus({ preventScroll: true }); });
    buttons.push({ button, label: item.label, get disabled() { return button.disabled; } });
    menu.append(button);
  }
  let typed = '';
  let typedAt = 0;
  const focusAt = (index) => { if (index >= 0) buttons[index].button.focus(); };
  const current = () => buttons.findIndex((item) => item.button === document.activeElement);
  menu.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      close({ focus: true });
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusAt(moveActive(buttons, current(), event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusAt(event.key === 'Home' ? moveActive(buttons, -1, 1) : moveActive(buttons, -1, -1));
    } else if (event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      typed = Date.now() - typedAt < 700 ? typed + event.key : event.key;
      typedAt = Date.now();
      focusAt(typeaheadIndex(buttons, typed, current()));
    }
  });
  menu.addEventListener('contextmenu', (event) => event.preventDefault());
  const outside = (event) => {
    if (menu.contains(event.target)) return;
    if (anchor?.contains(event.target)) {
      pressedShut = anchor;
      window.addEventListener('pointerup', () => setTimeout(() => { pressedShut = null; }), { once: true, capture: true });
    }
    close();
  };
  const away = () => close();
  const scrolled = (event) => { if (!menu.contains(event.target)) close(); };
  const keys = (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close({ focus: true }); } };
  function close({ focus = false } = {}) {
    if (openedMenu !== handle) return;
    openedMenu = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('scroll', scrolled, true);
    document.removeEventListener('keydown', keys, true);
    window.removeEventListener('blur', away);
    window.removeEventListener('resize', away);
    const inside = menu.contains(document.activeElement);
    anchor?.setAttribute('aria-expanded', 'false');
    menu.remove();
    const target = typeof returnFocus === 'function' ? returnFocus() : returnFocus;
    if ((focus || inside) && target?.isConnected) target.focus({ preventScroll: true });
  }
  const handle = { close };
  openedMenu = handle;
  (document.querySelector('dialog[open]') || document.body).append(menu);
  menu.showPopover?.();
  const box = point ? { left: point.x, right: point.x, top: point.y, bottom: point.y } : anchor.getBoundingClientRect();
  const size = { width: menu.offsetWidth, height: menu.offsetHeight };
  const place = placePanel({
    anchor: box, panel: size, viewport: { width: window.innerWidth, height: window.innerHeight },
    gap: point ? 2 : 6, align: point ? 'start' : 'end',
  });
  // No room for all of it on either side, but in the window: over its button, rather than cut off.
  const whole = size.height > place.maxHeight && size.height + 16 <= window.innerHeight;
  menu.style.left = `${place.left}px`;
  menu.style.top = `${whole ? window.innerHeight - 8 - size.height : place.top}px`;
  menu.style.maxHeight = `${whole ? size.height : place.maxHeight}px`;
  anchor?.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('scroll', scrolled, true);
  document.addEventListener('keydown', keys, true);
  window.addEventListener('blur', away);
  window.addEventListener('resize', away);
  // The keyboard goes into the menu: on its first choice when a button opened it.
  if (point) menu.focus({ preventScroll: true });
  else focusAt(moveActive(buttons, -1, 1));
  return handle;
}

// ---- Asking for a name -----------------------------------------------------------------------
let nameSheet = null;

/**
 * Asks for a name in a small sheet. `problem(name)` says in words what is wrong with one ('' when
 * nothing); `submit(name)` does the work and answers '' or the words why it could not, which show
 * in the sheet. Resolves to the name, or null when the user closed the sheet. `select`: how much
 * of the value is selected to start with (a file's name without its extension).
 */
export function askName({ title, label = 'Name', value = '', confirmLabel = 'Save', select = value.length, problem = () => '', submit = async () => '', returnFocus = null }) {
  nameSheet?.close();
  const opener = returnFocus || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const dialog = element('dialog', 'consent-dialog file-name-dialog');
  const head = element('div', 'dialog-header');
  const heading = element('h2', '', title);
  heading.id = 'file-name-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  head.append(heading);
  const body = element('form', 'dialog-body');
  body.noValidate = true;
  const caption = element('label', 'sr-only', label);
  caption.htmlFor = 'file-name-input';
  const input = element('input', 'file-name-input');
  input.id = 'file-name-input';
  input.type = 'text';
  input.value = value;
  input.maxLength = 200;
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.placeholder = label;
  input.setAttribute('aria-describedby', 'file-name-problem');
  const note = element('p', 'file-name-problem');
  note.id = 'file-name-problem';
  note.setAttribute('role', 'status');
  const row = element('div', 'button-row consent-actions');
  const cancel = element('button', 'button secondary', 'Cancel');
  const save = element('button', 'button primary', confirmLabel);
  save.type = 'submit';
  row.append(cancel, save);
  body.append(caption, input, note, row);
  dialog.append(head, body);
  document.body.append(dialog);
  nameSheet = dialog;
  return new Promise((resolve) => {
    let answer = null;
    let busy = false;
    const check = () => {
      const words = input.value.trim() === value ? '' : problem(input.value.trim());
      note.textContent = input.value.trim() ? words : '';
      input.setAttribute('aria-invalid', String(Boolean(note.textContent)));
      save.disabled = busy || !input.value.trim() || Boolean(words);
      return !save.disabled;
    };
    input.addEventListener('input', check);
    cancel.addEventListener('click', () => dialog.close());
    body.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!check()) return;
      const name = input.value.trim();
      busy = true;
      save.disabled = true;
      const words = await submit(name).catch((error) => error?.message || 'That did not work. Try again.');
      busy = false;
      if (words) {
        check();
        note.textContent = words;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        return;
      }
      answer = name;
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (nameSheet === dialog) nameSheet = null;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(answer);
    });
    dialog.showModal();
    input.focus();
    input.setSelectionRange(0, select);
    check();
  });
}
