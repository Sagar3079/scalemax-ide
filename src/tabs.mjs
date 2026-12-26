/**
 * The open chats, as the strip shows them: which ones, in what order, which one is in front and
 * which were closed last. Pure (no DOM): src/tabs-ui.js draws them, src/app.js keeps the state in
 * app.tabs. A tab is a chat's id; closing one never stops, archives or deletes the chat.
 *
 * Kept in this computer's localStorage, not with the settings: it changes with every click.
 */

export const TABS_KEY = 'scalemax-tabs';
const MAX_OPEN = 60;
const MAX_CLOSED = 20;

const idList = (value, limit) => [...new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && id))].slice(-limit);

/** { open: the ids left to right, active: the one in front ('' for none), closed: closed last at the end }. */
export function makeTabs({ open = [], active = '', closed = [] } = {}) {
  const ids = idList(open, MAX_OPEN);
  return {
    open: ids,
    active: typeof active === 'string' && ids.includes(active) ? active : '',
    closed: idList(closed, MAX_CLOSED).filter((id) => !ids.includes(id)),
  };
}

/** What was stored, or no tabs when it makes no sense. */
export function readTabs(text) {
  try {
    const value = JSON.parse(text);
    return makeTabs(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  } catch {
    return makeTabs();
  }
}

export const tabsJson = (tabs) => JSON.stringify(makeTabs(tabs));

/**
 * `id` in front: its own tab when it has one, else a new one at the right end. In a full strip the
 * tab that was not used for the longest time (`usedAt(id)`) closes for it, as if the user had closed
 * it, so reopenTab brings it back: one that `busy` names (it works, asks something or has news) only
 * when they all are.
 */
export function openTab(tabs, id, { usedAt = () => 0, busy = () => false } = {}) {
  if (typeof id !== 'string' || !id) return tabs;
  const closed = tabs.closed.filter((item) => item !== id);
  if (tabs.open.includes(id)) return makeTabs({ open: tabs.open, active: id, closed });
  const full = tabs.open.length >= MAX_OPEN;
  const oldest = full ? [...tabs.open].sort((left, right) => Number(busy(left)) - Number(busy(right)) || usedAt(left) - usedAt(right))[0] : '';
  return makeTabs({
    open: [...tabs.open.filter((item) => item !== oldest), id], active: id, closed: oldest ? [...closed, oldest] : closed,
  });
}

/** The tab to show once `id` is closed: the one at its right, else at its left, else ''. */
export function nextAfterClose(tabs, id) {
  const at = tabs.open.indexOf(id);
  if (at < 0) return tabs.active;
  return tabs.open[at + 1] || tabs.open[at - 1] || '';
}

/**
 * Closes a tab. The one in front hands over to its neighbour (`active` then says which one, '' when
 * it was the last). It can be opened again (reopenTab).
 */
export function closeTab(tabs, id) {
  if (!tabs.open.includes(id)) return tabs;
  const active = tabs.active === id ? nextAfterClose(tabs, id) : tabs.active;
  return makeTabs({ open: tabs.open.filter((item) => item !== id), active, closed: [...tabs.closed.filter((item) => item !== id), id] });
}

/** The tab closed last, open again and in front; `known(id)` says whether its chat still exists. */
export function reopenTab(tabs, known = () => true) {
  const closed = tabs.closed.filter((id) => known(id));
  const id = closed.at(-1);
  return id ? openTab({ ...tabs, closed }, id) : makeTabs({ ...tabs, closed });
}

/** `id` at place `index` (0 is the first), the others in their order. */
export function moveTab(tabs, id, index) {
  if (!tabs.open.includes(id)) return tabs;
  const open = tabs.open.filter((item) => item !== id);
  open.splice(Math.max(0, Math.min(open.length, Number.isInteger(index) ? index : open.length)), 0, id);
  return makeTabs({ ...tabs, open });
}

/** The open tabs in the order of `ids` (the strip after a tab was dragged); a tab that `ids` leaves out stays at the end. */
export function orderTabs(tabs, ids) {
  const wanted = (Array.isArray(ids) ? ids : []).filter((id) => tabs.open.includes(id));
  return makeTabs({ ...tabs, open: [...wanted, ...tabs.open.filter((id) => !wanted.includes(id))] });
}

/**
 * Closes every tab `which` names: 'others' than `id`, or those at its 'right'. `id` comes to the
 * front when the one in front goes. They can be opened again one by one, the rightmost first.
 */
export function closeTabs(tabs, id, which) {
  const at = tabs.open.indexOf(id);
  if (at < 0) return tabs;
  const gone = tabs.open.filter((item, index) => (which === 'right' ? index > at : item !== id));
  if (!gone.length) return tabs;
  return makeTabs({
    open: tabs.open.filter((item) => !gone.includes(item)),
    active: gone.includes(tabs.active) ? id : tabs.active,
    closed: [...tabs.closed.filter((item) => !gone.includes(item)), ...gone],
  });
}

/**
 * Where a dragged tab goes: 1 past the tab at its right, -1 past the one at its left, 0 nowhere.
 * It passes a neighbour once its own edge is over that one's middle, so it never goes to and fro.
 * @param {{ left: number, width: number }} tab where the pointer holds it
 * @param {{ left: number, width: number } | null} before the tab at its left, where it stands
 * @param {{ left: number, width: number } | null} after the one at its right
 */
export function dragStep(tab, before, after) {
  if (after && tab.left + tab.width > after.left + after.width / 2) return 1;
  if (before && tab.left < before.left + before.width / 2) return -1;
  return 0;
}

/** Only tabs of chats that are still there; one that went hands over to its neighbour. */
export function keepTabs(tabs, known) {
  const gone = tabs.open.filter((id) => !known(id));
  if (!gone.length) return tabs;
  let next = tabs;
  for (const id of gone) next = closeTab(next, id);
  return makeTabs({ ...next, closed: next.closed.filter((id) => known(id)) });
}

/** The tab `step` places from the one in front, round and round; '' when there is no other one. */
export function stepTab(tabs, step) {
  const { open, active } = tabs;
  if (open.length < 2) return open[0] === active ? '' : open[0] || '';
  const at = open.indexOf(active);
  if (at < 0) return step > 0 ? open[0] : open.at(-1);
  return open[(at + step + open.length) % open.length];
}

/** The tab of ⌘1 … ⌘9: the first eight by their place, 9 is the last one; '' for none. */
export function tabAt(tabs, number) {
  if (number === 9) return tabs.open.at(-1) || '';
  return tabs.open[number - 1] || '';
}
