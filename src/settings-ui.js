// The Settings page: one section at a time. The list beside it (#settings-nav) has "Home", then a row a
// section, the one on screen marked; the row and the page's title are the same words. What the search
// of the app finds (src/settings-search.mjs) opens here at its control.
import { bindConversationSettings, renderConversationSettings } from './conversation-settings-ui.js';
import { searchSettings, settingById } from './settings-search.mjs';

// Each section: its name in the code (showSettings, data-settings in index.html) and its title.
// `group` starts a group of rows under that word.
export const SETTINGS_SECTIONS = Object.freeze([
  Object.freeze({ id: 'general', label: 'General' }),
  Object.freeze({ id: 'appearance', label: 'Appearance' }),
  Object.freeze({ id: 'shortcuts', label: 'Shortcuts' }),
  Object.freeze({ id: 'models', label: 'Models and keys', group: 'Chats' }),
  Object.freeze({ id: 'permissions', label: 'Permissions' }),
  Object.freeze({ id: 'long-chats', label: 'Long chats' }),
  Object.freeze({ id: 'voice', label: 'Voice' }),
  Object.freeze({ id: 'commands', label: 'Commands' }),
  Object.freeze({ id: 'updates', label: 'Updates', group: 'App' }),
  Object.freeze({ id: 'privacy', label: 'Privacy' }),
  Object.freeze({ id: 'about', label: 'About' }),
]);
const SVG_NS = 'http://www.w3.org/2000/svg';
const BACK = 'M10 4 6 8l4 4';

const pageNode = () => document.querySelector('#view-more .page');
// The section on screen, or the one that shows when Settings opens.
let shown = SETTINGS_SECTIONS[0].id;

/** Shows a section of Settings, from its top; resolves to the page's title, or null for no such section. */
export function showSettings(id) {
  const section = SETTINGS_SECTIONS.find((item) => item.id === id);
  if (!section) return null;
  const changed = shown !== id;
  shown = id;
  for (const node of document.querySelectorAll('#view-more [data-settings]')) node.hidden = node.dataset.settings !== id;
  for (const row of document.querySelectorAll('#settings-nav [data-settings-link]')) {
    if (row.dataset.settingsLink === id) {
      row.setAttribute('aria-current', 'true');
      // In a small window the list scrolls: the marked row is in view, whatever opened the section.
      if (row.getClientRects?.().length) row.scrollIntoView?.({ block: 'nearest' });
    } else row.removeAttribute('aria-current');
  }
  const title = document.getElementById('more-title');
  if (title && title.textContent !== section.label) title.textContent = section.label;
  const page = pageNode();
  if (page && changed) page.scrollTop = 0;
  return title;
}

function navRow(label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'place';
  const name = document.createElement('span');
  name.className = 'place-name';
  name.textContent = label;
  button.append(name);
  return button;
}

function bindNav(app) {
  const nav = document.getElementById('settings-nav');
  if (!nav) return;
  const home = navRow('Home');
  home.classList.add('settings-home');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', BACK);
  svg.append(path);
  home.prepend(svg);
  home.addEventListener('click', () => app?.switchView?.('home'));
  const nodes = [home];
  for (const section of SETTINGS_SECTIONS) {
    if (section.group) {
      const head = document.createElement('h2');
      head.className = 'group-head';
      head.textContent = section.group;
      nodes.push(head);
    }
    const row = navRow(section.label);
    row.dataset.settingsLink = section.id;
    row.addEventListener('click', () => showSettings(section.id));
    nodes.push(row);
  }
  nav.replaceChildren(...nodes);
  showSettings(shown);
}

const LABELS = Object.freeze(Object.fromEntries(SETTINGS_SECTIONS.map((section) => [section.id, section.label])));

/** The settings a search finds, as results (src/app.js renderSearch). */
export const findSettings = (query) => searchSettings(query, LABELS);

/** Opens a found setting: its section, the row in view and the keyboard on its control. */
export function openSetting(app, id) {
  const setting = settingById(id);
  if (!setting) return false;
  app.switchView('settings', setting.section);
  const control = document.getElementById(setting.control);
  // A control the app draws itself stands beside the one the page has (src/select-ui.js).
  const candidates = [control, control?.previousElementSibling, control?.nextElementSibling, ...(control?.querySelectorAll?.('button, input, select, textarea') || [])];
  const target = candidates.find((node) => node?.matches?.('button, input, textarea, [role="radiogroup"], [tabindex]') && !node.disabled && node.getClientRects().length && !node.classList.contains('sm-select-native'));
  (target || control)?.scrollIntoView?.({ block: 'center' });
  const inner = target?.matches('[role="radiogroup"]') ? target.querySelector('[tabindex="0"]') : target;
  (inner || document.getElementById('more-title'))?.focus?.();
  return true;
}

export { renderConversationSettings };

export function bindSettingsPage(app) {
  if (!pageNode()) return;
  bindNav(app);
  bindConversationSettings(app);
}
