// The Settings page's two reading aids, over the sections index.html holds:
//   - the list beside the page (#settings-nav): one link a group of sections, the one on screen marked;
//   - long explanations: two lines, and a "More" button where there is more to read.
// Nothing is hidden from screen readers: the whole explanation stays in the page.

// Each link, and the heading its group starts at. A section that is hidden (Cowork's machine, bug
// reports) is inside a group whose first section always shows.
export const SETTINGS_GROUPS = Object.freeze([
  Object.freeze({ label: 'General', heading: 'appearance-title' }),
  Object.freeze({ label: 'Chats', heading: 'projects-title' }),
  Object.freeze({ label: 'Voice', heading: 'voice-title' }),
  Object.freeze({ label: 'Long tasks', heading: 'long-tasks-title' }),
  Object.freeze({ label: 'Safety', heading: 'commands-title' }),
  Object.freeze({ label: 'Extensions', heading: 'hooks-title' }),
  Object.freeze({ label: 'Shortcuts', heading: 'shortcuts-title' }),
  Object.freeze({ label: 'Your data', heading: 'data-title' }),
  Object.freeze({ label: 'Updates', heading: 'updates-title' })
]);

// How far under the top of the page a group's heading may be and still count as the one on screen.
const READING_LINE = 120;

// The group on screen: the last one whose heading is above the reading line, or the last of all at
// the very end of the page (its sections may be too short to reach the line).
export function groupOnScreen(tops, { atEnd = false, line = READING_LINE } = {}) {
  if (!tops.length) return -1;
  if (atEnd) return tops.length - 1;
  let current = 0;
  tops.forEach((top, index) => { if (top <= line) current = index; });
  return current;
}

function bindNav(page) {
  const nav = document.getElementById('settings-nav');
  if (!nav) return;
  const links = SETTINGS_GROUPS.map((group) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'settings-nav-item';
    button.textContent = group.label;
    button.addEventListener('click', () => {
      const heading = document.getElementById(group.heading);
      if (!heading) return;
      const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const top = page.scrollTop + heading.getBoundingClientRect().top - page.getBoundingClientRect().top - 12;
      page.scrollTo({ top: Math.max(0, top), behavior: still ? 'auto' : 'smooth' });
    });
    return button;
  });
  nav.replaceChildren(...links);

  let queued = false;
  const mark = () => {
    queued = false;
    // Another page is on screen: nothing here has a place yet.
    if (!page.clientHeight) return;
    const origin = page.getBoundingClientRect().top;
    const tops = SETTINGS_GROUPS.map((group) => {
      const heading = document.getElementById(group.heading);
      return heading ? heading.getBoundingClientRect().top - origin : Infinity;
    });
    const atEnd = page.scrollTop > 0 && page.scrollTop + page.clientHeight >= page.scrollHeight - 2;
    const current = groupOnScreen(tops, { atEnd });
    links.forEach((link, index) => {
      if (index === current) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    });
  };
  page.addEventListener('scroll', () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(mark);
  }, { passive: true });
  // Opening Settings, or a change of the window's size, gives the page its height.
  if (typeof ResizeObserver === 'function') new ResizeObserver(mark).observe(page);
  mark();
}

// An explanation longer than two lines gets a "More" button after it. A live line (role="status")
// is news, not an explanation: it always shows whole.
function bindExplanations(page) {
  if (typeof ResizeObserver !== 'function') return;
  const buttons = new Map();
  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const button = buttons.get(target);
      if (!button || button.getAttribute('aria-expanded') === 'true') continue;
      button.hidden = target.scrollHeight <= target.clientHeight + 1;
    }
  });
  for (const text of page.querySelectorAll('.settings-card :is(.preference-text > .status-text, h2 + .status-text):not([role])')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'settings-more';
    button.textContent = 'More';
    button.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      const open = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', String(open));
      button.textContent = open ? 'Less' : 'More';
      text.classList.toggle('is-short', !open);
    });
    text.classList.add('is-short');
    text.after(button);
    buttons.set(text, button);
    observer.observe(text);
  }
}

export function bindSettingsPage() {
  const page = document.querySelector('#view-more > .page');
  if (!page) return;
  bindNav(page);
  bindExplanations(page);
}
