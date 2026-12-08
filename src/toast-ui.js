/**
 * Toasts: one line that says what happened, long enough to be read, with a button when there is
 * something to do about it (Undo). A new one takes the place of the last, which moves down under it
 * and stays until its own time is up, so nothing is missed when two things happen at once.
 * src/app.js showToast puts them on screen and says where; #toast is announced (role="status").
 */

const MAX_OLDER = 2;
let older = null;

/** How long a toast stays: time to read it, and longer when there is a button to press. */
export function toastTime(message, { action = false } = {}) {
  const read = 1600 + String(message ?? '').length * 55;
  return Math.round(Math.min(Math.max(read, action ? 7000 : 2600), 9000));
}

function olderList(toast) {
  if (!older) {
    older = document.createElement('div');
    older.id = 'toast-older';
    // Read out when it came; not a second time.
    older.setAttribute('aria-live', 'off');
  }
  if (toast.parentElement && older.parentElement !== toast.parentElement) toast.parentElement.append(older);
  return older;
}

// Straight under the toast, however many lines that has.
function placeOlder(toast) {
  older.style.setProperty('--toast-x', toast.style.getPropertyValue('--toast-x'));
  older.style.setProperty('--toast-top', `${(Number.parseFloat(toast.style.getPropertyValue('--toast-top')) || 52) + toast.offsetHeight + 6}px`);
}

/** The toast on screen gives its place away: it moves down for the rest of its time. */
export function keepToast(toast) {
  const left = Number(toast.dataset.until) - Date.now();
  if (!toast.classList.contains('show') || !(left > 400)) return;
  const list = olderList(toast);
  const line = document.createElement('div');
  line.className = `toast-line${toast.classList.contains('has-action') ? ' has-action' : ''}`;
  line.append(...toast.childNodes);
  list.prepend(line);
  while (list.childElementCount > MAX_OLDER) list.lastElementChild.remove();
  // A moment more: it has just moved.
  setTimeout(() => line.remove(), left + 800);
}

/** Fills the toast: its words and its buttons ({ label, run }); pressing one puts it away and runs it once. */
export function fillToast(toast, message, { actions = [], close }) {
  toast.dataset.message = String(message);
  toast.replaceChildren(String(message));
  // Once src/app.js has put it where it goes.
  if (older) queueMicrotask(() => placeOlder(toast));
  toast.classList.toggle('has-action', actions.length > 0);
  for (const { label, run } of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = label;
    button.addEventListener('click', () => {
      const line = button.closest('.toast-line');
      button.disabled = true;
      button.blur();
      if (line) line.remove();
      else close();
      run?.();
    });
    toast.append(button);
  }
}
