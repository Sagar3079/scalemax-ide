/**
 * Where the lists that open while one types stand: files after "@" (src/context-ui.js), commands after
 * "/" (src/slash-ui.js). They are manual popovers, so they print over everything else and never take
 * the focus from the message box.
 */
const $ = (selector) => document.querySelector(selector);
const CAP = 240;
const LEAST = 96;
const MARGIN = 8;
const GAP = 4;
const INSET = 12;

export function isPopover(list) {
  return typeof list?.showPopover === 'function' && Boolean(list.hasAttribute?.('popover'));
}

export function popoverOpen(list) {
  try {
    return Boolean(list?.matches?.(':popover-open'));
  } catch {
    return false;
  }
}

/**
 * Places an open list (at most `cap` high) under the message box and its tray where it fits there or
 * there is more room, else over the box, and inside the window. It never lies on the box itself: Send
 * and the other buttons stay in reach, also when the list only says that nothing was found.
 */
export function placeBoxList(list, cap = CAP) {
  const frame = $('#chat-card')?.getBoundingClientRect?.();
  if (!frame || !isPopover(list)) return;
  const lower = Math.max(frame.bottom, $('#composer-under')?.getBoundingClientRect?.().bottom || 0);
  const height = window.innerHeight;
  const spaceBelow = height - lower - GAP - MARGIN;
  const spaceAbove = frame.top - GAP - MARGIN;
  for (const property of ['max-height', 'top', 'bottom']) list.style.removeProperty(property);
  const below = Math.min(list.scrollHeight || 0, cap) <= spaceBelow || spaceBelow >= spaceAbove;
  list.dataset.side = below ? 'below' : 'above';
  list.style.setProperty('max-height', `${Math.round(Math.max(LEAST, Math.min(cap, below ? spaceBelow : spaceAbove)))}px`);
  if (below) list.style.setProperty('top', `${Math.round(lower + GAP)}px`);
  else list.style.setProperty('bottom', `${Math.round(height - frame.top + GAP)}px`);
  // As wide as the message box, a little inset.
  const width = Math.min(Math.max(160, frame.width - INSET * 2), window.innerWidth - MARGIN * 2);
  list.style.setProperty('left', `${Math.round(Math.max(MARGIN, Math.min(frame.left + INSET, window.innerWidth - width - MARGIN)))}px`);
  list.style.setProperty('width', `${Math.round(width)}px`);
}
