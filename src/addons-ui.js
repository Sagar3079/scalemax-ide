/**
 * Add-ons: the page that holds everything a chat can use when it needs it, in four tabs: Apps
 * (src/hub-ui.js), Tools (here), Skills with the experts (src/skills-ui.js, src/catalog-ui.js) and
 * Advanced with MCP servers and plugins (src/mcp-ui.js, src/plugins-ui.js). Also the list of the
 * add-ons of one chat, behind "Add-ons" in the + menu of the message box.
 */
import { CHAT_STATES, chatAddOns, chatChoice, toolRows, tokensText } from './addons-view.mjs';
import { addOnFor, addOnList, addOnsKnown, addOnsThere, loadAddOns, onAddOns, setAddOn } from './addons-store.js';
import { alwaysSetting } from './catalog-ui.js';
import { bindRowKeys, buttonNode, el, factNode, factsNode, openDetail, redraw, rowNode, switchNode } from './addons-rows.js';

export const ADDON_TABS = Object.freeze(['apps', 'tools', 'skills', 'advanced']);
// Tabs of earlier versions that are a group of another one now: [the tab, the group's heading].
const GROUPS = Object.freeze({
  experts: ['skills', 'experts-title'], mcp: ['advanced', 'mcp-title'], plugins: ['advanced', 'plugins-title'],
});
// The search field of a tab; the other tabs have none.
const SEARCHES = Object.freeze({ apps: 'addons-search', skills: 'skills-search' });

const $ = (selector) => document.querySelector(selector);
let shown = ADDON_TABS[0];

/** Shows a tab of the Add-ons page, or one of the groups in it; anything else keeps the one that shows. */
export function showAddOnsTab(name) {
  const [tab, heading] = Object.hasOwn(GROUPS, name) ? GROUPS[name] : [name, ''];
  const before = shown;
  if (ADDON_TABS.includes(tab)) shown = tab;
  for (const button of document.querySelectorAll('[data-addons-tab]')) {
    const selected = button.dataset.addonsTab === shown;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('[data-addons-panel]')) panel.hidden = panel.dataset.addonsPanel !== shown;
  for (const [name_, id] of Object.entries(SEARCHES)) {
    const field = document.getElementById(id);
    if (field) field.hidden = name_ !== shown;
  }
  const page = $('#view-connectors .page');
  if (page && before !== shown) page.scrollTop = 0;
  if (heading) $(`#${heading}`)?.scrollIntoView?.({ block: 'start' });
}

// ---- Tools --------------------------------------------------------------------------------------------

function toolDialog(app, tool) {
  const facts = [];
  if (tool.tokens) facts.push(factNode('Tokens while in use', tokensText(tool.tokens)));
  if (tool.tools) facts.push(factNode('Tools', String(tool.tools)));
  openDetail({
    title: tool.name, line: tool.line,
    parts: [el('p', 'detail-value', tool.about), facts.length ? factsNode(facts) : null, alwaysSetting(app, tool.id)],
    buttons: tool.id === 'browser' ? [buttonNode({ label: 'Clear browser data…', onClick: () => $('#browser-clear-btn')?.click(), disabled: Boolean($('#browser-clear-btn')?.disabled) })] : [],
  });
}

/**
 * Tools: a row each, with what it adds to a request while a chat uses it. The browser's own row
 * stands in the page (src/browser-ui.js owns its switch): only its figure is filled in here.
 */
function renderTools(app) {
  const list = $('#tools-list');
  if (!list) return;
  const rows = toolRows(addOnList());
  redraw(list, rows.filter((tool) => tool.id !== 'browser').map((tool) => rowNode({
    key: `tool:${tool.id}`, name: tool.name, line: tool.known && !tool.there && tool.on && tool.missing ? tool.missing : tool.line,
    cost: tokensText(tool.tokens), onOpen: () => toolDialog(app, tool),
    end: [switchNode({
      label: `Chats may use ${tool.name}`, tip: `Chats may use ${tool.name}`, checked: tool.on, disabled: !tool.known, key: `tool:${tool.id}:switch`,
      onClick: async (event) => {
        event.currentTarget.disabled = true;
        const problem = await setAddOn({ id: tool.id, on: !tool.on });
        if (problem) app.showToast(problem);
        document.querySelector(`[data-key="tool:${tool.id}:switch"]`)?.focus();
      },
    })],
  })));
  const browser = rows.find((tool) => tool.id === 'browser');
  const row = $('[data-row="tool:browser"]');
  if (!row || !browser) return;
  const cost = row.querySelector('.addon-cost');
  if (cost) cost.textContent = tokensText(browser.tokens);
  const name = row.querySelector('.addon-name');
  if (name) name.onclick = () => toolDialog(app, toolRows(addOnList()).find((tool) => tool.id === 'browser'));
}

// ---- The + menu -----------------------------------------------------------------------------------------

const MANAGE = 'manage';
const CHEVRON = 'M6 4l4 4-4 4';

function chevron() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'composer-chevron');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', CHEVRON);
  svg.append(path);
  return svg;
}

const taskOf = (app) => app.tasks?.find((task) => task.id === app.currentTaskId) || null;

/** The row "Add-ons" of the + menu, with how many are in use in this chat. */
function renderEntry(app) {
  const host = $('#addons-menu');
  const count = host?.querySelector('.addons-entry-count');
  if (!count) return;
  const used = chatAddOns(addOnList(), taskOf(app)).filter((item) => item.state === 'used').length;
  count.textContent = used ? `${used} in use` : '';
}

function chatRow(app, item) {
  const row = el('button', 'composer-menu-option addons-option');
  row.dataset.addon = item.id;
  row.setAttribute('role', 'menuitemcheckbox');
  const on = item.state !== 'off';
  row.setAttribute('aria-checked', String(on));
  const thumb = el('span', 'switch addons-option-switch');
  thumb.setAttribute('aria-checked', String(on));
  thumb.setAttribute('aria-hidden', 'true');
  thumb.append(el('span', 'switch-thumb'));
  row.append(el('span', 'composer-menu-option-name', item.name), ...(CHAT_STATES[item.state] ? [el('span', 'addons-option-state', CHAT_STATES[item.state])] : []), thumb);
  return row;
}

function renderQuick(app) {
  const menu = $('#addons-quick');
  if (!menu) return;
  const focused = menu.contains(document.activeElement) ? document.activeElement.dataset.addon : '';
  const items = chatAddOns(addOnList(), taskOf(app));
  const rows = items.map((item) => chatRow(app, item));
  const line = el('div', 'menu-line');
  line.setAttribute('role', 'separator');
  const manage = el('button', 'composer-menu-option');
  manage.setAttribute('role', 'menuitem');
  manage.dataset.addon = MANAGE;
  manage.append(el('span', 'composer-menu-option-name', 'Manage add-ons…'));
  const note = !addOnsThere() ? 'Add-ons need the desktop app.' : !addOnsKnown() ? 'Looking…' : 'None can be used here yet.';
  menu.replaceChildren(el('p', 'composer-menu-title', 'Add-ons in this chat'), ...(rows.length ? rows : [el('p', 'composer-menu-note', note)]), line, manage);
  if (focused) [...menu.querySelectorAll('[data-addon]')].find((node) => node.dataset.addon === focused)?.focus();
}

/** Over the + button, as its own menu stands; where there is no room above, under it. */
function placeQuick(menu, anchor) {
  const rect = anchor.getBoundingClientRect();
  const above = rect.top - 14;
  const below = window.innerHeight - rect.bottom - 14;
  const up = Math.min(menu.scrollHeight, 420) <= above || above >= below;
  menu.style.setProperty('max-height', `${Math.round(Math.min(420, Math.max(160, up ? above : below)))}px`);
  menu.style.setProperty(up ? 'bottom' : 'top', `${Math.round(up ? window.innerHeight - rect.top + 6 : rect.bottom + 6)}px`);
  menu.style.removeProperty(up ? 'top' : 'bottom');
  menu.style.setProperty('left', `${Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)))}px`);
}

async function switchInChat(app, id) {
  const task = taskOf(app);
  const item = addOnFor(id);
  if (!task || !item) return;
  const wanted = chatAddOns(addOnList(), task).find((one) => one.id === id)?.state === 'off';
  const choice = chatChoice(task, item, wanted);
  if (choice) task.addOns = choice;
  else delete task.addOns;
  renderQuick(app);
  renderEntry(app);
  await app.persist?.('tasks');
}

function bindQuick(app) {
  const host = $('#addons-menu');
  const anchor = $('#attach-btn');
  if (!host || !anchor || host.firstChild) return;
  const entry = el('button', 'composer-menu-option addons-entry');
  entry.id = 'addons-open';
  entry.setAttribute('role', 'menuitem');
  entry.setAttribute('aria-haspopup', 'menu');
  entry.append(el('span', 'composer-menu-option-name', 'Add-ons'), el('span', 'addons-entry-count'), chevron());
  host.append(entry);
  host.hidden = false;
  const menu = el('div', 'composer-menu addons-quick');
  menu.id = 'addons-quick';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Add-ons in this chat');
  menu.setAttribute('popover', 'auto');
  // It hangs on the + button: pressed again, that closes it (src/menus.js).
  menu.dataset.button = anchor.id;
  const parent = $('#attach-menu');
  (parent?.parentNode || document.body).append(menu);
  parent?.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    renderEntry(app);
    void loadAddOns();
  });
  // The + menu closes by itself (src/attachments-ui.js); the list takes its place.
  entry.addEventListener('click', () => {
    parent?.hidePopover?.();
    renderQuick(app);
    menu.showPopover?.();
    placeQuick(menu, anchor);
    (menu.querySelector('.addons-option') || menu.querySelector('button'))?.focus();
  });
  menu.addEventListener('click', (event) => {
    const id = event.target.closest?.('[data-addon]')?.dataset.addon;
    if (!id) return;
    if (id === MANAGE) {
      menu.hidePopover?.();
      app.showView?.('add-ons', 'tools');
    } else void switchInChat(app, id);
  });
  menu.addEventListener('keydown', (event) => {
    const rows = [...menu.querySelectorAll('[data-addon]')];
    const at = rows.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1 + rows.length, Home: 0, End: rows.length - 1 }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      rows[to % rows.length]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      menu.hidePopover?.();
      anchor.focus();
    }
  });
  window.addEventListener?.('resize', () => { if (menu.matches?.(':popover-open')) placeQuick(menu, anchor); });
}

export function bindAddOns(app) {
  bindQuick(app);
  const list = $('#view-connectors .word-tabs');
  if (!list) return;
  list.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-addons-tab]');
    if (tab) app.switchView('add-ons', tab.dataset.addonsTab);
  });
  list.addEventListener('keydown', (event) => {
    const at = ADDON_TABS.indexOf(shown);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + ADDON_TABS.length, Home: 0, End: ADDON_TABS.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    app.switchView('add-ons', ADDON_TABS[to % ADDON_TABS.length]);
    $(`#addons-tab-${shown}`)?.focus();
  });
  for (const tab of ADDON_TABS) bindRowKeys(document.getElementById(`addons-${tab}`), SEARCHES[tab] ? document.querySelector(`#${SEARCHES[tab]} input`) : null);
  const draw = () => {
    renderTools(app);
    renderEntry(app);
    if ($('#addons-quick')?.matches?.(':popover-open')) renderQuick(app);
  };
  onAddOns(draw);
  draw();
  void loadAddOns();
}
