/**
 * What floats over the page: the menus of buttons, the lists that open while one types, the menu of a
 * right-click. One rule for all of them (a menu closes when its button is pressed again, with Escape,
 * and when another page or chat comes up; one at a time), and one place for where the keyboard goes
 * when what had it is gone.
 */
const closers = new Set();

/** `close` puts away what a part of the page keeps open by itself (a list under the message box, a right-click menu). */
export function onCloseMenus(close) {
  closers.add(close);
}

function openPopovers() {
  try {
    return [...document.querySelectorAll('[popover]')].filter((menu) => menu.matches(':popover-open'));
  } catch {
    return [];
  }
}

/** Puts away every menu that is open. */
export function closeMenus() {
  for (const close of closers) close();
  // (The others belong to nobody here: a tooltip, a hint. The browser closes those that say "auto".)
  for (const menu of openPopovers()) if (['', 'auto'].includes(menu.getAttribute('popover'))) menu.hidePopover();
}

/**
 * A press on a button closes its open menu before the click arrives (the browser, as the mouse goes
 * up; a menu of our own, as it goes down). The answer to "was it this click that closed it?", so that
 * the click does not open the menu again. `isOpen`: whether a menu of this button is open.
 */
export function pressCloses(button, isOpen) {
  let was = false;
  button.addEventListener('pointerdown', () => { was = isOpen(); });
  return (event) => {
    const closed = was;
    was = false;
    // Enter, Space and a click from code have no press before them.
    return closed && event?.detail !== 0;
  };
}

/** Whether the menu, or one that opened from it (`data-button`: the id of the button it hangs on), is open. */
export function menuOpen(menu, button) {
  return menu.matches(':popover-open') || openPopovers().some((node) => Boolean(button?.id) && node.dataset.button === button.id);
}

// ---- The keyboard ---------------------------------------------------------------------------------

// An entry of a menu that is closed stands for the button the menu hangs on.
function standIn(node) {
  const menu = node?.closest?.('[popover]');
  if (!menu?.id || openPopovers().includes(menu)) return node;
  return document.querySelector(`[aria-controls="${menu.id}"]`) || node;
}

const takes = (node) => Boolean(node?.isConnected) && !node.disabled && node.checkVisibility?.() !== false && typeof node.focus === 'function';

/** Gives the keyboard to the first of `targets` that can take it; an entry of a closed menu counts as the menu's button. */
export function giveFocus(...targets) {
  const target = targets.map(standIn).find(takes);
  target?.focus();
  return Boolean(target);
}

/** Whether the keyboard is nowhere: what had it is gone, hidden or switched off. */
export function focusLost() {
  const active = document.activeElement;
  return !active || active === document.body || active.disabled === true || active.checkVisibility?.() === false;
}

/** Runs something a button waits for: the button is off meanwhile, and has the keyboard again if it had it. */
export async function whileOff(button, run) {
  const had = document.activeElement === button;
  button.disabled = true;
  try {
    return await run();
  } finally {
    button.disabled = false;
    if (had && focusLost()) giveFocus(button);
  }
}

/** Another page or another chat is on screen: nothing of the one before stays open over it. */
export function bindMenus(app) {
  let front = app.currentTaskId;
  document.addEventListener('scalemax:view', () => closeMenus());
  document.addEventListener('scalemax:tabs', (event) => {
    if (event.detail?.active === front) return;
    front = event.detail?.active;
    closeMenus();
  });
}
