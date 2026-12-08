/** Settings, "About you": two texts kept with the settings (src/personal.mjs says how they are used). */
import { PERSONAL_MAX_CHARS } from './personal.mjs';

const FIELDS = [['#about-you', 'aboutYou'], ['#reply-style', 'replyStyle']];
const $ = (selector) => document.querySelector(selector);
let timer = 0;

function count(box) {
  const left = $(`#${box.id}-left`);
  if (!left) return;
  const room = PERSONAL_MAX_CHARS - box.value.length;
  // Said only when it starts to matter.
  left.textContent = room > 200 ? '' : room > 0 ? `${room} characters left` : 'That is as long as it can be.';
}

/** Puts the saved texts in the page (src/app.js applySettingsToUI). */
export function renderPersonalize(app) {
  for (const [selector, key] of FIELDS) {
    const box = $(selector);
    if (!box || box === document.activeElement) continue;
    box.value = typeof app.settings[key] === 'string' ? app.settings[key] : '';
    count(box);
  }
}

export function bindPersonalize(app) {
  for (const [selector, key] of FIELDS) {
    const box = $(selector);
    if (!box) continue;
    box.maxLength = PERSONAL_MAX_CHARS;
    box.addEventListener('input', () => {
      app.settings[key] = box.value;
      count(box);
      const saved = $('#personal-saved');
      if (saved) saved.textContent = '';
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await app.persist('settings');
        if (saved) saved.textContent = 'Saved';
      }, 500);
    });
  }
  renderPersonalize(app);
}
