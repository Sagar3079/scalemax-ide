/*
 * How many rows the shelf of an empty chat shows (#chat-shelf, src/index.html).
 *
 * The shelf takes what the message box above it leaves (chat.css): the box may be a line or twelve
 * high, the window low, the page zoomed. A row that would be cut is not shown, and a shelf without a
 * whole row goes away, so its room is the box's. "All chats" stands there while some are not listed.
 */

const $ = (selector) => document.querySelector(selector);
// The height of a row (chat.css .shelf-row), and what stays free under the last one.
const ROW = 36;
const FREE = 8;

/** Rows that fit whole into `room` pixels. */
export function rowsThatFit(room) {
  return Math.max(0, Math.floor((room + 0.5) / ROW));
}

/** Shows the rows there is room for now. Does nothing while the shelf is not on screen. */
export function fitShelf(shelf = $('#chat-shelf')) {
  const [ways, recent, list, none, all] = ['#connect-ways', '#chat-recent', '#chat-recent-list', '#chat-recent-none', '#chat-recent-all'].map((id) => shelf?.querySelector(id));
  if (!list) return;
  shelf.classList.remove('is-off');
  recent.hidden = false;
  const rows = [...list.children];
  const count = Number(list.dataset.count) || rows.length;
  if (!shelf.getClientRects().length) return;
  const end = shelf.getBoundingClientRect().bottom - FREE;
  const fit = rowsThatFit(end - list.getBoundingClientRect().top);
  rows.forEach((row, index) => { row.hidden = index >= fit; });
  none.hidden = rows.length > 0;
  all.hidden = count <= Math.min(fit, rows.length);
  recent.hidden = fit < 1;
  // (The ways to connect a model come first; the message box has one of them, too.)
  shelf.classList.toggle('is-off', ways.hidden ? fit < 1 : ways.getBoundingClientRect().bottom > end);
}

/** Keeps it so: when the page or the message box changes its size, and when an empty chat comes up. */
export function bindShelfFit(shelf = $('#chat-shelf')) {
  const page = shelf?.closest('.chat-page');
  if (!page || typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return;
  const sizes = new ResizeObserver(() => fitShelf(shelf));
  sizes.observe(page);
  sizes.observe(page.querySelector('.chat-column'));
  let was = page.className;
  new MutationObserver(() => {
    if (page.className === was) return;
    was = page.className;
    fitShelf(shelf);
  }).observe(page, { attributes: true, attributeFilter: ['class'] });
}
