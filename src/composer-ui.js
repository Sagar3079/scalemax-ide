/**
 * ScaleMax composer controls: Build or Plan for the chat on screen, the model menu, the thinking
 * menu, the folder menu (the chat's folder, open another or a recent one, project notes), what Build
 * asks before it does (Settings > Permissions, with a consent step), and the prompt that asks the
 * user to approve a tool call. DOM is built with textContent and CSSOM only (CSP).
 */
import {
  MAKING_KINDS, PERMISSION_MODES, REASONING_EFFORTS, effectivePermission, folderName, isTaskLocked,
} from './domain.mjs';
import { bindComposerFit } from './composer-fit.js';
import { menuOpen, pressCloses } from './menus.js';
import { modelPicks, matchesSearch, priceTier, PRICE_LABELS } from './model-picks.js';

// Where a file is shown: the Finder on a Mac, File Explorer on Windows, Files on Linux.
const FILE_MANAGER = { win32: 'File Explorer', linux: 'Files' }[globalThis.window?.scalemaxAPI?.getPlatform?.()] || 'the Finder';
const $ = (selector) => document.querySelector(selector);
// The line under "Ask for permission" in Settings.
const PERMISSION_NOTES = Object.freeze({
  manual: 'Asks before everything, reading too.',
  basic: 'Asks before it changes a file or runs a command.',
  bypass: 'Changes files and runs commands without asking.',
});
// The two ways a chat works, as #agent-menu says them.
const BUILD_LINES = Object.freeze({
  manual: 'Changes files and runs commands. Asks before every step.',
  basic: 'Changes files and runs commands. Asks first.',
  bypass: 'Changes files and runs commands without asking.',
});
const PLAN_LINE = 'Reads and answers. Changes nothing.';
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High' };
const bound = new WeakSet();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

/** The line between two groups of a menu. */
function menuLine() {
  const line = element('div', 'menu-line');
  line.setAttribute('role', 'separator');
  return line;
}

/** A 16px line drawing. */
function drawn(d) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function providerBridge() {
  return window.scalemaxAPI?.provider || null;
}

// ---- Model and reasoning ---------------------------------------------------

/** Chat models the menu offers: available, not image/video-only. */
export function chatModelOptions(app) {
  const catalog = Array.isArray(app.providerCatalog) ? app.providerCatalog : [];
  const options = catalog.filter((model) => model.chat !== false);
  const current = app.provider?.model;
  // Not on the list: the exact id typed for a custom endpoint, or no list was read yet. A model
  // ScaleMax no longer has is never a choice (refreshCatalog takes another one then).
  if (current && !catalog.some((model) => model.id === current) && (app.provider.kind === 'custom' || !options.length)) {
    options.unshift({ id: current, displayName: current, chat: null, reasoning: null });
  }
  return options;
}

function currentModel(app) {
  const id = app.provider?.model || '';
  return chatModelOptions(app).find((model) => model.id === id) || null;
}

/**
 * What the reasoning controls can do for a model.
 * @returns {{supported: boolean, known: boolean, levels: string[], locked: string|null}}
 */
export function reasoningSupport(model) {
  if (!model) return { supported: false, known: false, levels: [], locked: null };
  const supported = model.reasoning === true;
  const levels = supported && Array.isArray(model.effortLevels) && model.effortLevels.length
    ? REASONING_EFFORTS.filter((level) => model.effortLevels.includes(level)) : [...REASONING_EFFORTS];
  const locked = supported && model.effortLocked && model.defaultEffort ? model.defaultEffort : null;
  return { supported, known: model.reasoning === true || model.reasoning === false, levels, locked };
}

/** The effort that is actually sent for this model (a locked or restricted model adjusts it). */
export function effectiveEffort(model, wanted) {
  const support = reasoningSupport(model);
  if (support.locked) return support.locked;
  if (support.levels.includes(wanted)) return wanted;
  const index = REASONING_EFFORTS.indexOf(wanted);
  return [...support.levels].sort((a, b) => Math.abs(REASONING_EFFORTS.indexOf(a) - index)
    - Math.abs(REASONING_EFFORTS.indexOf(b) - index))[0] || 'medium';
}

/** No saved provider is connected: the button beside Send is then the way to connect one. */
export function needsProvider(app) {
  return !app?.provider?.configured && !(app?.providerProfiles || []).some((profile) => profile.configured);
}

// ---- What the message box makes: a chat, a picture or a video ----------------------------------

/**
 * 'image' or 'video' while the message box of a chat (the one on screen) makes one, null while it is
 * a chat. It belongs to the chat (task.making), and only counts while the model that makes it is
 * there: with another provider, or without one, the box is a chat. A chat can make them with another
 * saved provider than the one chats use: task.makingBy ({ profileId, model }).
 */
export function mediaMode(app, task = app?.currentTask?.() || null) {
  const kind = task?.making;
  if (!MAKING_KINDS.includes(kind) || (!app.provider?.configured && !app.isBrowserPreview?.())) return null;
  const model = currentMediaModel(app, kind, task);
  return model && model.available !== false ? kind : null;
}

/** The models of a saved provider ('' or its id: the one in use); none while it is not connected. */
export function modelsOf(app, profileId = '') {
  if (!profileId || profileId === app.provider?.profileId) return app.providerCatalog || [];
  const profile = (app.providerProfiles || []).find((item) => item.id === profileId);
  return profile?.configured && Array.isArray(profile.models) ? profile.models : [];
}

/** The other saved provider a chat's pictures or videos are made with now, or null: the one in use. */
export function makingElsewhere(app, task = app?.currentTask?.() || null) {
  const id = mediaMode(app, task) && task.makingBy?.profileId;
  return id && id !== app.provider?.profileId ? (app.providerProfiles || []).find((item) => item.id === id) || null : null;
}

/** Said once, as a chat begins to make pictures with another provider: the chats stay with theirs. */
export function sayMakingElsewhere(app) {
  const other = makingElsewhere(app);
  if (!other) return;
  const chat = currentModel(app);
  app.showToast(`${mediaMode(app) === 'video' ? 'Videos' : 'Pictures'} in this chat are made with “${other.name}”. Your chats stay with ${chat?.displayName || chat?.id || 'their own model'}.`);
}

/**
 * Notes what a chat's message box makes ('image', 'video', or '' for a chat); draws nothing. `by`: with
 * a model of another saved provider ({ profileId, model }).
 */
export function keepMaking(app, kind, task = app.currentTask?.() || null, by = null) {
  if (!task) return;
  if (MAKING_KINDS.includes(kind)) task.making = kind;
  else delete task.making;
  if (task.making && by) task.makingBy = by;
  else delete task.makingBy;
  // Hands-free answers with the chat model: it ends where a picture is made.
  if (kind && app.settings.composerMode === 'voice') {
    app.settings.composerMode = 'chat';
    void app.persist?.('settings');
  }
  void app.persist?.('tasks');
}

/** The same, and the message box follows. One press leads back to a chat: setMaking(app, ''). */
export function setMaking(app, kind, task = app.currentTask?.() || null, by = null) {
  keepMaking(app, kind, task, by);
  renderModelButton(app);
  window.dispatchEvent(new CustomEvent('scalemax:composer-mode'));
  app.updateSendEnabled?.();
}

// While a model is being chosen the provider can change before the choice is noted (chooseModel).
let choosing = 0;

// The model that made this chat's pictures or videos is gone, or another provider is in use: the
// chat is a chat again, for good. It does not turn back by itself when the model comes back.
function settleMaking(app, coming = false) {
  const task = app.currentTask?.();
  if (choosing || !task?.making || mediaMode(app, task)) return;
  const what = task.making === 'video' ? 'videos' : 'pictures';
  keepMaking(app, '', task);
  if (app.provider?.configured && (coming || $('#view-chat')?.classList?.contains('active'))) app.showToast?.(`The model that makes ${what} is not here any more. This is a chat again.`);
}

// The model button while nothing is connected: it opens Settings, so it is no menu button then.
function setConnectState(button, on) {
  button.classList.toggle('needs-provider', on);
  if (on) button.removeAttribute('aria-haspopup');
  else button.setAttribute('aria-haspopup', 'dialog');
}

/**
 * "Picture ×" or "Video ×" in the place of Build / Plan while the box makes one: pressed, the box is
 * a chat again. '' takes it away.
 */
function renderMaking(app, kind) {
  const place = $('#permission-button');
  let chip = $('#making-chip');
  if (!chip && kind && place?.after) {
    chip = element('button', 'composer-chip is-strong making-chip');
    chip.id = 'making-chip';
    chip.append(element('span', 'making-chip-word'), drawn('M4.5 4.5l7 7M11.5 4.5l-7 7'));
    chip.addEventListener('click', () => void switchComposer(app, 'chat').then(() => $('#chat-input')?.focus()));
    place.after(chip);
  }
  if (place) place.hidden = Boolean(kind);
  if (!chip) return;
  chip.hidden = !kind;
  if (!kind) return;
  chip.querySelector('.making-chip-word').textContent = kind === 'image' ? 'Picture' : 'Video';
  chip.title = 'Back to chat';
  chip.setAttribute('aria-label', `Making a ${kind === 'image' ? 'picture' : 'video'}. Back to chat`);
}

/** "Thinking: High": its own button, where the model lets one choose; '' hides it. */
function renderThinkingButton(level) {
  const button = $('#thinking-button');
  if (!button) return;
  button.hidden = !level;
  if (!level) {
    if ($('#thinking-menu')?.matches(':popover-open')) $('#thinking-menu').hidePopover?.();
    return;
  }
  const word = $('#thinking-button-level');
  if (word) word.textContent = level;
  button.title = 'How hard the model thinks before it answers';
  button.setAttribute('aria-label', `Thinking: ${level}. Change`);
}

/** `coming`: the chat is just being brought up, from another page too. */
export function renderModelButton(app, { coming = false } = {}) {
  const name = $('#model-button-name');
  const button = $('#model-button');
  if (!name || !button) return;
  // While a reply works the choice is for the next message; the reply keeps what it started with.
  button.disabled = Boolean(app.demoBusy);
  settleMaking(app, coming);
  const mode = mediaMode(app);
  if (mode) {
    const media = currentMediaModel(app, mode);
    const what = mode === 'image' ? 'picture' : 'video';
    name.textContent = media.displayName || media.id;
    button.classList.remove('empty');
    setConnectState(button, false);
    renderMaking(app, mode);
    renderThinkingButton('');
    const other = makingElsewhere(app);
    $('.chat-page')?.classList.toggle('makes-elsewhere', Boolean(other));
    button.title = `Makes the ${what}: ${media.id}${other ? `, with “${other.name}”` : ''}`;
    button.setAttribute('aria-label', `Model for the ${what}: ${media.displayName || media.id}. Change model`);
    if ($('#model-menu')?.matches(':popover-open')) renderModelMenu(app);
    return;
  }
  $('.chat-page')?.classList.toggle('makes-elsewhere', false);
  // The context meter beside this button reads the model's published window.
  app.renderContextMeter?.();
  const model = currentModel(app);
  // (Another saved provider may be connected while the one in use is not: the menu lists its models.)
  const id = app.provider?.configured ? app.provider.model || '' : '';
  // Without a provider it says so where the model's name goes, and leads to Settings (bindComposerUi).
  const connect = needsProvider(app);
  name.textContent = !app.provider?.configured ? 'No model connected' : (id && model?.displayName) || id || 'Choose a model';
  button.classList.toggle('empty', !connect && !id);
  setConnectState(button, connect);
  const support = reasoningSupport(model);
  renderMaking(app, '');
  const level = app.settings.thinking === false ? 'Off' : EFFORT_LABELS[effectiveEffort(model, app.settings.reasoningEffort)];
  renderThinkingButton(support.supported && id ? level : '');
  button.title = connect ? 'Open Settings to connect a model'
    : id ? `Model: ${id}` : 'Choose a model';
  button.setAttribute('aria-label', connect ? 'No model connected. Opens Settings'
    : `Model: ${model?.displayName || id || 'none'}. Change model`);
  if ($('#model-menu')?.matches(':popover-open')) renderModelMenu(app);
  if ($('#thinking-menu')?.matches(':popover-open')) renderThinkingMenu(app);
}

/** Models of one kind ('image' | 'video') from a catalog. */
export function mediaModels(catalog, kind) {
  return (Array.isArray(catalog) ? catalog : []).filter((model) => model.output === kind && model.media);
}

/** The image or video model a chat (the one on screen) makes them with, else the one used last, or null. */
export function currentMediaModel(app, kind, task = app.currentTask?.() || null) {
  const by = task?.making === kind ? task.makingBy : null;
  if (by) return mediaModels(modelsOf(app, by.profileId), kind).find((model) => model.id === by.model) || null;
  const id = kind === 'image' ? app.settings.imageModel : app.settings.videoModel;
  return mediaModels(app.providerCatalog, kind).find((model) => model.id === id) || null;
}

// The menu's tab: which kind of model it lists. Opens on the composer's current mode.
let menuTab = 'chat';

// Saved providers, each with its models; the active one uses the live catalog.
function providerGroups(app) {
  const saved = Array.isArray(app.providerProfiles) ? app.providerProfiles : [];
  const activeId = app.provider?.profileId;
  const groups = saved.map((profile) => ({
    id: profile.id,
    name: profile.name,
    active: profile.id === activeId,
    configured: profile.id === activeId ? Boolean(app.provider?.configured) : profile.configured,
    models: profile.id === activeId ? (app.providerCatalog || []) : (profile.models || []),
  }));
  if (!groups.some((group) => group.active)) {
    groups.unshift({ id: activeId || 'default', name: app.provider?.profileName || 'Provider', active: true,
      configured: Boolean(app.provider?.configured), models: app.providerCatalog || [] });
  }
  return groups.sort((a, b) => Number(b.active) - Number(a.active));
}

function modelsForTab(app, group, tab) {
  // Of a provider that is not connected nothing can be chosen: the menu says where it is connected.
  if (!group.configured && !app.isBrowserPreview?.()) return [];
  if (tab !== 'chat') return mediaModels(group.models, tab);
  if (group.active) return chatModelOptions(app);
  return group.models.filter((model) => model.chat !== false);
}

function isChecked(app, group, model, tab) {
  if ((mediaMode(app) || 'chat') !== tab) return false;
  const by = tab === 'chat' ? null : app.currentTask?.()?.makingBy;
  if (by) return group.id === by.profileId && model.id === by.model;
  if (!group.active) return false;
  if (tab === 'chat') return model.id === app.provider?.model;
  return model.id === (tab === 'image' ? app.settings.imageModel : app.settings.videoModel);
}

function modelOption(model, { checked, profileId, tab }) {
  const option = element('button', 'model-menu-option');
  option.dataset.modelId = model.id;
  option.dataset.profileId = profileId;
  option.dataset.tab = tab;
  option.setAttribute('role', 'radio');
  option.setAttribute('aria-checked', String(checked));
  option.append(element('span', 'picker-option-name', model.displayName || model.id));
  option.title = model.id;
  // At the right: what it costs, or why it cannot be taken.
  const tier = tab === 'chat' ? priceTier(model) : '';
  const side = model.available === false ? 'Not available now' : tier ? PRICE_LABELS[tier] : tab === 'chat' ? '' : priceLabel(model);
  if (side) option.append(element('span', 'model-menu-price', side));
  option.disabled = model.available === false;
  return option;
}

/** A short list-price label for a media model ("$0.01–0.42", "$0.05/s"). */
export function priceLabel(model) {
  const pricing = model?.media?.pricing;
  if (!pricing) return '';
  const money = (value) => `$${value < 0.1 ? value.toFixed(3).replace(/0+$/, '') : value.toFixed(2)}`;
  if (model.media.kind === 'image') {
    if (pricing.min === null || pricing.max === null) return '';
    return pricing.min === pricing.max ? `${money(pricing.min)} each` : `${money(pricing.min)}–${money(pricing.max).slice(1)}`;
  }
  const rates = Object.values(pricing.perSecond || {});
  return rates.length ? `from ${money(Math.min(...rates))} a second` : '';
}

const TAB_WORDS = { chat: 'Chat', image: 'Picture', video: 'Video' };
function renderTabs(app) {
  let kinds = 0;
  for (const tab of document.querySelectorAll('#model-tabs [data-model-tab]')) {
    const kind = tab.dataset.modelTab;
    const some = kind === 'chat' || providerGroups(app).some((group) => modelsForTab(app, group, kind).length);
    tab.hidden = !some;
    if (some) kinds += 1;
    tab.setAttribute('aria-selected', String(kind === menuTab));
    tab.textContent = TAB_WORDS[kind] || kind;
  }
  // One kind of model is no choice.
  if ($('#model-tabs')) $('#model-tabs').hidden = kinds < 2;
}

// Why the last pick failed, said inside the menu: the menu is in the top layer, so a toast would
// print under it. Cleared when the menu opens and on the next pick.
let menuError = '';

// The two lines the menu builds itself (its markup is in src/index.html): the error of a pick,
// above the list, and "Open Settings" under the empty text.
function menuExtras(app) {
  const list = $('#model-menu-list');
  const empty = $('#model-menu-empty');
  let error = $('#model-menu-error');
  if (!error && list?.before) {
    error = element('p', 'status-text model-menu-note model-menu-error');
    error.id = 'model-menu-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    list.before(error);
  }
  let open = $('#model-menu-assistant');
  if (!open && empty?.after) {
    open = element('button', 'button secondary compact model-menu-assistant', 'Open Settings');
    open.id = 'model-menu-assistant';
    open.hidden = true;
    open.addEventListener('click', () => {
      $('#model-menu')?.hidePopover?.();
      if (typeof app.openAssistant === 'function') app.openAssistant();
      else app.switchView?.('assistant');
    });
    empty.after(open);
  }
  return { error, open };
}

// A failed pick: main's message as it is, in the menu while it is open (else a toast).
function reportModelError(app, message) {
  if ($('#model-menu')?.matches?.(':popover-open')) {
    menuError = message;
    renderModelMenu(app);
  } else {
    app.showToast(message);
  }
}

// The search box above a long list of models (made here like the lines above; its words are kept
// until the menu opens again).
const SEARCH_FROM = 9;
function menuSearch(app) {
  const list = $('#model-menu-list');
  let box = $('#model-search');
  if (box || !list?.before) return box;
  box = element('input', 'model-search');
  box.id = 'model-search';
  box.type = 'text';
  box.placeholder = 'Find a model';
  box.setAttribute('aria-label', 'Find a model');
  box.setAttribute('aria-controls', 'model-menu-list');
  box.autocomplete = 'off';
  box.spellcheck = false;
  box.addEventListener('input', () => {
    // The menu keeps its size while the list gets shorter, so the box stays under the fingers.
    if (!list.style.minHeight) list.style.minHeight = `${Math.min(list.offsetHeight, 260)}px`;
    renderModelMenu(app);
  });
  box.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'Enter') return;
    const first = list.querySelector('.model-menu-option:not(:disabled)');
    if (!first || event.isComposing) return;
    event.preventDefault();
    if (event.key === 'Enter') first.click();
    else first.focus();
  });
  // Left and Right move between Fast, Smart and Best; typing in the list goes to the search box.
  list.addEventListener('keydown', (event) => {
    const beside = event.target.closest?.('.model-menu-pick') && { ArrowLeft: 'previousElementSibling', ArrowRight: 'nextElementSibling' }[event.key];
    if (beside) {
      event.preventDefault();
      event.target[beside]?.focus();
      return;
    }
    if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey && !box.hidden) box.focus();
  });
  list.before(box);
  return box;
}

// Fast, Smart and Best: the quick way to choose (src/model-picks.js).
function pickOption(pick, profileId) {
  const option = element('button', 'model-menu-option model-menu-pick');
  option.dataset.modelId = pick.model.id;
  option.dataset.profileId = profileId;
  option.dataset.tab = 'chat';
  option.dataset.pick = pick.id;
  // A quick way to a model of the list below, where the one in use is marked: one mark for one choice.
  const name = pick.model.displayName || pick.model.id;
  option.title = `${name}. ${pick.hint}`;
  option.setAttribute('aria-label', `${pick.label}: ${name}. ${pick.hint}`);
  option.append(element('span', 'picker-option-name', pick.label), element('span', 'model-menu-pick-name', name));
  return option;
}

// Where the keyboard starts in the model list: the selected model, else the first one.
function modelMenuStart(list) {
  return list?.querySelector('.model-menu-option[aria-checked="true"]:not(:disabled)')
    || list?.querySelector('.model-menu-option:not(:disabled)') || null;
}

function renderModelMenu(app) {
  const list = $('#model-menu-list');
  if (!list) return;
  renderTabs(app);
  const groups = providerGroups(app);
  const several = groups.length > 1;
  const nodes = [];
  let total = 0;
  const search = menuSearch(app);
  const all = groups.reduce((sum, group) => sum + modelsForTab(app, group, menuTab).length, 0);
  if (search) search.hidden = all < SEARCH_FROM;
  const query = search && !search.hidden ? search.value.trim() : '';
  for (const group of groups) {
    const models = modelsForTab(app, group, menuTab).filter((model) => matchesSearch(model, query));
    if (query && !models.length) continue;
    const picks = group.active && menuTab === 'chat' && !query && models.length >= SEARCH_FROM ? modelPicks(models) : [];
    if (picks.length > 1) {
      const row = element('div', 'model-menu-picks');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', 'Quick choice');
      row.append(...picks.map((pick) => pickOption(pick, group.id)));
      nodes.push(row);
    }
    if (several) {
      const title = element('p', 'composer-menu-title model-menu-group', group.name);
      nodes.push(title);
      if (!models.length) {
        nodes.push(element('p', 'status-text model-menu-note', group.configured
          ? `No ${TAB_WORDS[menuTab].toLowerCase()} models on this provider.` : 'Not connected yet: add its key in Settings.'));
      }
    }
    for (const model of models) {
      nodes.push(modelOption(model, { checked: isChecked(app, group, model, menuTab), profileId: group.id, tab: menuTab }));
    }
    total += models.length;
  }
  list.setAttribute('aria-label', `${menuTab[0].toUpperCase()}${menuTab.slice(1)} models`);
  // The list is drawn again while open (the saved providers arrive, a model was picked): the
  // keyboard focus stays on the same model instead of falling back to the page.
  const active = document.activeElement;
  const focused = active && list.contains(active) ? active : null;
  const lost = !focused && (!active || active === document.body) && $('#model-menu')?.matches?.(':popover-open');
  list.replaceChildren(...nodes);
  if (focused || lost) {
    const same = focused && [...list.querySelectorAll('.model-menu-option')].find((option) => !option.disabled
      && option.dataset.modelId === focused.dataset.modelId && option.dataset.profileId === focused.dataset.profileId
      && option.dataset.pick === focused.dataset.pick);
    (same || modelMenuStart(list))?.focus();
  }
  const empty = $('#model-menu-empty');
  const extras = menuExtras(app);
  if (empty) {
    empty.hidden = total > 0;
    empty.textContent = query ? `No model fits “${query.slice(0, 40)}”.` : !app.provider?.configured ? 'Connect a model in Settings first.'
      : `No ${TAB_WORDS[menuTab].toLowerCase()} models are available with ${several ? 'these providers' : 'this key'}.`;
  }
  if (extras.open) extras.open.hidden = total > 0 || Boolean(app.provider?.configured);
  if (extras.error) {
    extras.error.hidden = !menuError;
    extras.error.textContent = menuError;
  }
  const mediaNote = $('#model-menu-media-note');
  if (mediaNote) {
    mediaNote.hidden = menuTab === 'chat' || total === 0;
    mediaNote.textContent = 'Nothing is made or charged before you press Send.';
  }
}

/**
 * What #thinking-menu offers for a model: [{ level, label, line }], 'off' first. The first says it is
 * the quick one, the last the slow one; those between need no words.
 */
export function thinkingChoices(model) {
  const { supported, levels, locked } = reasoningSupport(model);
  if (!supported) return [];
  const list = ['off', ...(locked ? [locked] : levels)];
  return list.map((level, index) => ({
    level, label: level === 'off' ? 'Off' : EFFORT_LABELS[level],
    line: index === 0 ? 'Fast, fewer tokens' : index === list.length - 1 && !locked ? 'Slower, for hard tasks, more tokens' : '',
  }));
}

/** A row of a menu with one thing chosen: its name and, where there is more to say, a muted line. */
function choiceRow({ label, line, checked, data }) {
  const option = element('button', 'composer-menu-option');
  option.setAttribute('role', 'menuitemradio');
  option.setAttribute('aria-checked', String(checked));
  Object.assign(option.dataset, data);
  option.append(element('span', 'composer-menu-option-name', label));
  if (line) option.append(element('span', 'composer-menu-option-desc', line));
  return option;
}

function renderThinkingMenu(app) {
  const menu = $('#thinking-menu');
  if (!menu) return;
  const model = currentModel(app);
  const effort = effectiveEffort(model, app.settings.reasoningEffort);
  const now = app.settings.thinking === false ? 'off' : effort;
  const focused = menu.contains(document.activeElement) ? document.activeElement.dataset.level : '';
  menu.setAttribute('role', 'menu');
  menu.replaceChildren(element('p', 'composer-menu-title', 'Thinking'),
    ...thinkingChoices(model).map(({ level, label, line }) => choiceRow({ label, line, checked: level === now, data: { level } })));
  if (focused) menu.querySelector(`[data-level="${focused}"]`)?.focus();
}

function chooseThinking(app, level) {
  app.settings.thinking = level !== 'off';
  if (level !== 'off') app.settings.reasoningEffort = level;
  void app.persist('settings');
  renderModelButton(app);
}

function applyProviderMeta(app, meta) {
  app.provider = meta;
  app.providerCatalog = Array.isArray(meta.models) ? meta.models : app.providerCatalog;
  app.enabledModels = new Set(Array.isArray(meta.enabledModels) ? meta.enabledModels : []);
  app.selectedModel = meta.model;
  app.renderProviderStatus();
  app.renderProviderModels();
}

/** Reloads the saved providers (for the menu groups and the list in Settings). */
export async function refreshProfiles(app) {
  const bridge = providerBridge();
  if (!bridge?.profiles) return;
  const result = await bridge.profiles();
  if (!result?.ok) return;
  app.providerProfiles = result.data.profiles;
  window.dispatchEvent(new CustomEvent('scalemax:profiles-changed'));
  // (Whether another one is connected decides what the model button does, too.)
  renderModelButton(app);
}

/**
 * Another provider, or another key, is in use: what belongs to a key follows (the balance,
 * src/balance-ui.js), and its list of models is read again.
 */
export function providerChanged(app, { fresh = false } = {}) {
  window.dispatchEvent(new CustomEvent('scalemax:provider-changed'));
  // (`fresh`: the list was read with this key a moment ago.)
  if (fresh) catalogAsk += 1;
  else void refreshCatalog(app);
}

// Switches to another saved provider when the model belongs to it; returns false on failure.
async function useProfile(app, profileId, chatModel) {
  const bridge = providerBridge();
  if (!profileId || profileId === app.provider?.profileId) return true;
  const result = await bridge?.selectProfile?.({ id: profileId, ...(chatModel ? { model: chatModel } : {}) });
  if (!result?.ok) {
    // Main says why (an unsaved provider: 'Save "<name>" in Settings first, …'): shown as it is.
    reportModelError(app, result?.error?.message || 'Could not switch provider');
    return false;
  }
  app.providerProfiles = result.data.profiles;
  const meta = await bridge.get();
  app.providerAnswer = '';
  if (meta?.ok) applyProviderMeta(app, meta.data);
  window.dispatchEvent(new CustomEvent('scalemax:profiles-changed'));
  const name = currentModel(app)?.displayName || app.provider?.model;
  app.showToast(`Chats use ${name}${app.provider?.profileName ? ` from “${app.provider.profileName}”` : ''} now.`);
  providerChanged(app);
  return true;
}

async function chooseModel(app, id, profileId = app.provider?.profileId, tab = 'chat') {
  if (!id || app.demoBusy) return;
  menuError = '';
  choosing += 1;
  try {
    await noteChoice(app, id, profileId, tab);
  } finally {
    choosing -= 1;
    settleMaking(app);
  }
}

async function noteChoice(app, id, profileId, tab) {
  const bridge = providerBridge();
  // Of the chat it was chosen in: another one may be on screen once the provider answered.
  const task = app.currentTask?.() || null;
  if (tab !== 'chat') {
    // Made with another provider, this chat's pictures are its own matter: chats go on with theirs.
    const by = profileId && profileId !== app.provider?.profileId ? { profileId, model: id } : null;
    if (!by) {
      app.settings[tab === 'image' ? 'imageModel' : 'videoModel'] = id;
      await app.persist('settings');
    }
    const before = makingElsewhere(app, task)?.id;
    setMaking(app, tab, task, by);
    if (by && before !== profileId && task === app.currentTask?.()) sayMakingElsewhere(app);
    return;
  }
  const switching = profileId && profileId !== app.provider?.profileId;
  if (switching) {
    if (!(await useProfile(app, profileId, id))) return;
  } else if (id !== app.provider?.model) {
    if (!bridge?.setModel) return;
    const result = await bridge.setModel({ model: id });
    if (!result?.ok) {
      reportModelError(app, result?.error?.message || 'The model could not be changed');
      return;
    }
    applyProviderMeta(app, { ...result.data, profileId: app.provider?.profileId, profileName: app.provider?.profileName });
  }
  // Choosing who answers makes it a chat again (voice mode answers with the chat model, and stays on).
  if (task?.making) setMaking(app, '', task);
  renderModelButton(app);
}

/** Makes the message box a chat again, or one that makes images or videos with model `id` (src/composer-help.js). */
export async function switchComposer(app, kind, id = '') {
  if (kind !== 'chat') {
    await chooseModel(app, id, undefined, kind);
    return mediaMode(app) === kind;
  }
  setMaking(app, '');
  return true;
}

// The newest reading of the list; an answer to an older one says nothing about the key in use.
let catalogAsk = 0;
/**
 * Reads the models of the provider in use again, with the saved key: at every start, when another
 * provider is in use, and when a reply says that its model is gone. A chat model the provider no
 * longer has was replaced by main, which is said here, once. Without an answer the list stays, and
 * Settings says how it stands (`app.providerAnswer`). Resolves to what was replaced
 * ({ id, name, by, gone }), or null.
 */
export async function refreshCatalog(app) {
  const bridge = providerBridge();
  if (!bridge?.refreshModels || !app.provider?.configured) return null;
  const ask = (catalogAsk += 1);
  const result = await bridge.refreshModels();
  if (ask !== catalogAsk || !app.provider?.configured) return null;
  if (!result?.ok) {
    app.providerAnswer = { UNAUTHORIZED: 'refused', NO_LIST: 'unlisted' }[result?.error?.code] || 'none';
    app.renderProviderStatus();
    return null;
  }
  const { replaced, ...meta } = result.data;
  app.providerAnswer = 'ok';
  applyProviderMeta(app, meta);
  if (replaced) {
    app.showToast(replaced.gone ? `${replaced.name} is no longer offered. Chats use ${replaced.by} now.`
      : `${replaced.name} is not available now. Chats use ${replaced.by}.`);
  }
  return replaced || null;
}

// Popovers render in the top layer. One opens under its button where it fits there, so on an empty
// chat it leaves the words in the message box in sight; else over it (the box of a chat stands at the
// bottom), or on the side with more room. It never leaves the window and scrolls instead.
function placeMenu(menu, anchor, align) {
  // A chip that is not on screen: the menu opens at the message box's row instead of in the
  // window's corner.
  const shown = anchor.getClientRects().length ? anchor : $('#chat-toolbar') || anchor;
  const rect = shown.getBoundingClientRect();
  const margin = 8;
  const gap = 6;
  // Not under the strip, where Windows draws the window's buttons.
  const top = Math.max(margin, $('#titlebar')?.getBoundingClientRect?.().bottom || 0);
  const spaceAbove = rect.top - gap - top;
  const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
  menu.style.removeProperty('max-height');
  menu.style.removeProperty('top');
  menu.style.removeProperty('bottom');
  const cap = 520;
  const natural = Math.min(menu.scrollHeight, cap);
  const above = natural > spaceBelow && spaceAbove >= spaceBelow;
  const room = Math.max(160, above ? spaceAbove : spaceBelow);
  menu.style.setProperty('max-height', `${Math.round(Math.min(room, cap))}px`);
  if (above) menu.style.setProperty('bottom', `${Math.round(window.innerHeight - rect.top + gap)}px`);
  else menu.style.setProperty('top', `${Math.round(rect.bottom + gap)}px`);
  const width = menu.offsetWidth;
  let left = align === 'end' ? rect.right - width : rect.left;
  left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
  menu.style.setProperty('left', `${Math.round(left)}px`);
}

// `start` picks the element the keyboard lands on when the menu opens (default: the checked
// option, else the first button). The chip's click, Enter and the slash commands (/model, /mode)
// all open it through here, so they behave the same.
export function bindPopover(menuSelector, buttonSelector, align, onOpen, start = null) {
  const menu = $(menuSelector);
  const button = $(buttonSelector);
  if (!menu || !button || typeof menu.showPopover !== 'function') return;
  const closedByPress = pressCloses(button, () => menuOpen(menu, button));
  button.addEventListener('click', (event) => {
    if (closedByPress(event)) return;
    if (menu.matches(':popover-open')) {
      menu.hidePopover();
      return;
    }
    onOpen();
    menu.showPopover();
    placeMenu(menu, button, align);
    (start?.(menu) || menu.querySelector('[aria-checked="true"]:not(:disabled)') || menu.querySelector('button:not(:disabled)'))?.focus();
  });
  // An arrow key opens it too, as in any menu.
  button.addEventListener('keydown', (event) => {
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.altKey || event.ctrlKey || event.metaKey || menu.matches(':popover-open')) return;
    event.preventDefault();
    button.click();
  });
  // Escape closes the menu and gives the keyboard back to its chip, wherever the menu was
  // opened from (the chip or a slash command typed in the message box).
  menu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menu.matches(':popover-open')) return;
    event.preventDefault();
    event.stopPropagation();
    menu.hidePopover();
    button.focus();
  });
  let hadFocus = false;
  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'closed') hadFocus = menu.contains(document.activeElement);
  });
  menu.addEventListener('toggle', (event) => {
    const open = event.newState === 'open';
    button.setAttribute('aria-expanded', String(open));
    // Closed while the keyboard was in it: the focus goes back to the chip, not to the page. A
    // click elsewhere keeps the focus where the click put it.
    const active = document.activeElement;
    if (!open && (menu.contains(active) || (hadFocus && (!active || active === document.body)))) button.focus();
    hadFocus = false;
  });
  window.addEventListener('resize', () => { if (menu.matches(':popover-open')) placeMenu(menu, button, align); });
}

/**
 * The option a menu key moves to, from `index` (-1: none focused) among `count` options: arrows
 * wrap around, Home and End go to the first and last; -1 for any other key.
 */
export function menuKeyIndex(key, index, count) {
  if (!(count > 0)) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowUp') return index < 0 ? count - 1 : (index - 1 + count) % count;
  return -1;
}

// Arrow keys, Home and End move between the options of a menu.
export function bindArrowKeys(menu, selector) {
  menu?.addEventListener('keydown', (event) => {
    const items = [...menu.querySelectorAll(selector)].filter((node) => !node.disabled);
    const next = menuKeyIndex(event.key, items.indexOf(document.activeElement), items.length);
    if (next < 0) return;
    event.preventDefault();
    items[next].focus();
  });
}

// ---- Build or Plan, and what Build asks --------------------------------------------------------

// Chats whose user chose Build or Plan here: a new chat's start is not put over that.
const chosen = new WeakSet();

/** What Build asks before it does something ('manual', 'basic' or 'bypass'): one for all chats. */
export function buildPermission(settings) {
  const mode = effectivePermission({ ...settings, startInPlan: false });
  return mode === 'plan' ? 'basic' : mode;
}

// Somebody whose permission was Plan before it belonged to a chat: every chat is in Plan, and main
// refuses changes in all of them, until the first one is switched to Build (setPlan).
const allInPlan = (settings) => effectivePermission(settings) === 'plan';

/** Whether commands run in a sandbox here (src/jobs-ui.js asks main); false: each one asks, also under "Never". */
export function commandSandbox() {
  const none = $('#sandbox-unavailable');
  return none ? none.hidden : null;
}
function buildLine(mode) {
  return mode === 'bypass' && commandSandbox() === false ? 'Changes files without asking. Commands still ask.' : BUILD_LINES[mode];
}

/** Whether replies of this chat may look but not change anything. */
export function chatInPlan(app, task = app?.currentTask?.()) {
  return task?.plan === true || allInPlan(app?.settings || {});
}

/** The permission a reply of this chat works under, as main will apply it. */
export function chatPermission(app, task = app?.currentTask?.()) {
  return chatInPlan(app, task) ? 'plan' : buildPermission(app?.settings);
}

/** Whether new chats start in Plan (Settings > Permissions). */
export function newChatsInPlan(settings) {
  return settings?.newChatsInPlan === true || allInPlan(settings || {});
}

// Plan leaves the settings, where it held for everything, and goes to each chat and schedule it held
// for, so that only `task` can change files afterwards. The chats are saved first.
async function endPlanForAll(app, task = null) {
  for (const other of app.tasks || []) if (other !== task && other.messages?.length) other.plan = true;
  const schedules = (app.automations || []).filter((item) => !item.permission);
  for (const item of schedules) item.permission = 'plan';
  if (schedules.length) await app.persist('automations');
  await app.persist('tasks');
  app.settings.startInPlan = false;
  if (app.settings.permission === 'plan') app.settings.permission = 'basic';
}

// What asks more, first: a stricter choice holds for a reply that works already, a looser one does not.
const STRICTNESS = ['plan', 'manual', 'basic', 'bypass'];
// Main follows the saved chats and settings, too; this is only sooner (main.js provider:restrict).
function restrict(reply, permission) {
  if (reply?.kind !== 'chat') return;
  void Promise.resolve(providerBridge()?.restrict?.({ requestId: reply.requestId, permission })).catch(() => {});
}

/** Puts a chat (the one on screen) in Plan, or back to Build. Resolves to whether it is in Plan now. */
export async function setPlan(app, on, { task = app?.currentTask?.() || null } = {}) {
  if (!task) return chatInPlan(app, null);
  // Build and Plan are ways to chat: a box that makes pictures is a chat again first.
  if (mediaMode(app, task)) setMaking(app, '', task);
  chosen.add(task);
  const reply = app.replies?.get(task.id);
  if (on) {
    task.plan = true;
    restrict(reply, 'plan');
  } else {
    if (reply?.plan) app.showToast?.('This reply stays in Plan. Your next message is in Build.');
    delete task.plan;
    if (allInPlan(app.settings)) {
      await endPlanForAll(app, task);
      // Main reads the saved settings for every request, so this must land before the next one.
      await app.persist('settings');
      if (app.tasks.some((other) => other !== task && other.plan === true)) app.showToast?.('This chat is in Build. Your other chats stay in Plan.');
    }
  }
  renderPermission(app);
  await app.persist('tasks');
  return chatInPlan(app, task);
}

/** Settings > Permissions, "Start new chats in Plan". Chats there are already stay as they are. */
export async function setNewChatsInPlan(app, on) {
  if (!on && allInPlan(app.settings)) await endPlanForAll(app);
  app.settings.newChatsInPlan = on === true;
  await app.persist('settings');
  renderPermission(app);
  return newChatsInPlan(app.settings);
}

/** Build / Plan of the chat on screen, and the choice in Settings (called with every change of chat). */
export function renderPermission(app) {
  const task = app.currentTask?.() || null;
  // A new chat takes the way new chats start.
  if (task && !task.messages?.length && app.settings?.newChatsInPlan === true && !chosen.has(task)) task.plan = true;
  const plan = chatInPlan(app, task);
  const mode = buildPermission(app.settings);
  const word = plan ? 'Plan' : 'Build';
  const line = plan ? PLAN_LINE : buildLine(mode);
  const label = $('#permission-label');
  if (label) label.textContent = word;
  const button = $('#permission-button');
  if (button) {
    button.title = line;
    button.setAttribute('aria-label', `${word}. Change to ${plan ? 'Build' : 'Plan'} or see what each does`);
    button.setAttribute('aria-description', line);
  }
  const menu = $('#agent-menu');
  if (menu?.matches?.(':popover-open')) renderAgentMenu(app);
  app.renderComposerHint?.();
  const select = $('#permission-select');
  if (select) select.value = mode;
  // Settings draws the line itself where it has the choice in parts (src/conversation-settings-ui.js).
  const note = $('#permission-choice') ? null : $('#permission-note');
  if (note) {
    note.textContent = PERMISSION_NOTES[mode];
    note.classList.toggle('is-warn', mode === 'bypass');
  }
}

function renderAgentMenu(app) {
  const menu = $('#agent-menu');
  if (!menu) return;
  const plan = chatInPlan(app);
  const focused = menu.contains(document.activeElement) ? document.activeElement.dataset.agent : '';
  const more = element('button', 'composer-menu-option');
  more.setAttribute('role', 'menuitem');
  more.dataset.agent = 'settings';
  more.append(element('span', 'composer-menu-option-name', 'Permissions…'));
  menu.replaceChildren(
    choiceRow({ label: 'Build', line: buildLine(buildPermission(app.settings)), checked: !plan, data: { agent: 'build' } }),
    choiceRow({ label: 'Plan', line: PLAN_LINE, checked: plan, data: { agent: 'plan' } }),
    menuLine(), more,
  );
  if (focused) menu.querySelector(`[data-agent="${focused}"]`)?.focus();
}

/**
 * The Bypass consent dialog; resolves true only when the user confirms. Also asked before an
 * automation may run with Bypass (src/app.js): `title` then names it for the time the dialog is open.
 */
export function askBypassConsent({ title = '' } = {}) {
  const dialog = $('#bypass-dialog');
  if (!dialog) return Promise.resolve(false);
  return new Promise((resolve) => {
    const confirm = $('#bypass-confirm');
    const cancel = $('#bypass-cancel');
    const heading = $('#bypass-title');
    const original = heading?.textContent || '';
    if (heading && title) heading.textContent = title;
    const lead = $('#bypass-lead');
    if (lead) lead.textContent = commandSandbox() === false ? 'It changes files at once, without asking you first. Commands still ask on this computer.'
      : 'It changes files and runs commands at once, without asking you first.';
    let answered = false;
    const finish = (yes) => {
      if (answered) return;
      answered = true;
      confirm?.removeEventListener('click', onYes);
      cancel?.removeEventListener('click', onNo);
      dialog.removeEventListener('close', onNo);
      if (dialog.open) dialog.close();
      if (heading && title) heading.textContent = original;
      resolve(yes);
    };
    const onYes = () => finish(true);
    const onNo = () => finish(false);
    confirm?.addEventListener('click', onYes);
    cancel?.addEventListener('click', onNo);
    dialog.addEventListener('close', onNo);
    dialog.showModal();
    // Focus starts on Cancel: the safe choice.
    cancel?.focus();
  });
}

/**
 * What Build asks from now on, in every chat. 'bypass' needs the user's consent first; 'plan' puts
 * the chat on screen in Plan. Resolves to the permission that chat works under now.
 */
export async function setPermission(app, mode) {
  if (mode === 'plan') await setPlan(app, true);
  else if (PERMISSION_MODES.includes(mode) && mode !== buildPermission(app.settings) && (mode !== 'bypass' || await askBypassConsent())) {
    const before = buildPermission(app.settings);
    Object.assign(app.settings, { permission: mode, bypassConsent: mode === 'bypass' });
    const working = [...(app.replies?.values() || [])].filter((reply) => reply.kind === 'chat' && !reply.plan);
    if (STRICTNESS.indexOf(mode) < STRICTNESS.indexOf(before)) for (const reply of working) restrict(reply, mode);
    else if (working.length) app.showToast?.('A reply that works now still asks. The next one does not.');
    // Main reads the saved settings for every request, so this must land first.
    await app.persist('settings');
  }
  renderPermission(app);
  return chatPermission(app);
}

// ---- Tool approval prompts -------------------------------------------------------

// Several tasks work at once, so a prompt can appear while the user is typing in another task.
// A keystroke must never answer one: a prompt of a task that is not on screen waits in a notice
// bar until the user chooses Review (or opens that task), the modal starts on its heading rather
// than on Allow, and Enter and Space do nothing for a moment after a prompt appears.
export const APPROVAL_KEY_GUARD_MS = 600;
// The user is typing somewhere: the prompt waits in the notice bar for a pause this long, so that no
// word is lost in it.
export const APPROVAL_TYPING_MS = 1500;
const ACTIVATION_KEYS = new Set(['Enter', ' ', 'Spacebar']);

// `reviewing`: the user asked to see the prompts waiting in the background (Review), so the
// modal goes on through the queue until it is empty. `shownAt`: when the prompt on screen
// appeared; `held`: when each key now down was pressed (for the guard). `typedAt`: when the user last
// typed into a field of the page; `pause`: the timer that waits for a pause in it.
const approvals = {
  queue: [], showing: null, app: null, reviewing: false, shownAt: Number.NaN, held: new Map(), returnTo: null, typedAt: Number.NaN, pause: 0,
};
const approvalsBound = new WeakSet();

function approvalBridge() {
  return window.scalemaxAPI?.approvals || null;
}

function clock() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/**
 * Whether a key must not reach the approval prompt: Enter or Space within APPROVAL_KEY_GUARD_MS
 * of the prompt appearing, held down since before it (auto-repeat), or pressed before it
 * appeared (Space clicks a button on keyup). Other keys (Escape denies, Tab moves) always pass.
 */
export function blocksApprovalKey({ key, repeat = false, at, shownAt, downAt = null } = {}) {
  if (!ACTIVATION_KEYS.has(key)) return false;
  if (!Number.isFinite(shownAt) || repeat) return true;
  if (Number.isFinite(downAt) && downAt < shownAt) return true;
  return !(Number.isFinite(at) && at - shownAt >= APPROVAL_KEY_GUARD_MS);
}

/** Whether a key press writes something in a field. (Enter in the message box ends a message instead.) */
export function writesText(event) {
  const { key = '', target } = event || {};
  if (event?.ctrlKey || event?.metaKey || !target?.matches?.('textarea, input, [contenteditable="true"]')) return false;
  if (key === 'Enter') return target.id !== 'chat-input' || event.shiftKey === true;
  return key.length === 1 || ['Backspace', 'Delete', 'Process', 'Dead'].includes(key);
}

/** How long a prompt still has to wait for a pause in the typing. */
function typingLeft() {
  const left = approvals.typedAt + APPROVAL_TYPING_MS - clock();
  return left > 0 ? left : 0;
}

function isAutomation(item) {
  return Boolean(item?.automation) || (typeof item?.requestId === 'string' && item.requestId.startsWith('automation-'));
}

/**
 * Where a prompt belongs: 'background' for an automation run or the reply of a task that is not
 * on screen (another one is, or Home, Settings, …), 'here' for the task on screen and for a request
 * no task owns (it asks at once).
 */
export function approvalPlace(app, item) {
  if (isAutomation(item)) return 'background';
  const reply = app?.replyFor?.(item?.requestId);
  if (!reply) return 'here';
  return reply.taskId === app.currentTaskId && chatShows() ? 'here' : 'background';
}

// The chat is on screen, not a page over it.
const chatShows = () => $('#view-chat')?.classList?.contains('active') !== false;

/** The prompt the modal shows next: one for the task on screen first; the rest only on Review. */
export function pickApproval(queue, placeOf, reviewing) {
  const list = Array.isArray(queue) ? queue : [];
  return list.find((item) => placeOf(item) === 'here') || (reviewing ? list[0] || null : null);
}

// ---- What the prompt says ----

const TITLE_VALUE_MAX = 80;
const TRUNCATION_MARK = '[truncated]';
const PREVIEW_FILE_LINES = 20;
const CUT_NOTE = 'This is longer than 4 KB, so the end is not shown.';

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}
function cutText(value, max = TITLE_VALUE_MAX) {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
// A path keeps its end: the file name is what matters.
function cutPath(value, max = TITLE_VALUE_MAX) {
  const text = oneLine(value);
  return text.length > max ? `…${text.slice(text.length - (max - 1))}` : text;
}

// Arguments main cut at 4 KB end in "[truncated]" and no longer parse: their string fields are
// read up to where the text stops, escapes decoded, so the prompt can still show them.
export function looseString(text, key) {
  const source = String(text ?? '').replace(/\n?\[truncated\]\s*$/, '');
  const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(source);
  if (!match) return null;
  let index = match.index + match[0].length;
  let raw = '';
  while (index < source.length) {
    const char = source[index];
    if (char === '"') break;
    if (char === '\\') {
      const next = source[index + 1];
      // A dangling escape at the cut is dropped.
      if (next === undefined) break;
      if (next === 'u') {
        const hex = source.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
        raw += source.slice(index, index + 6);
        index += 6;
        continue;
      }
      raw += char + next;
      index += 2;
      continue;
    }
    raw += char;
    index += 1;
  }
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return null;
  }
}
function looseLiteral(text, key) {
  const match = new RegExp(`"${key}"\\s*:\\s*(true|false|-?\\d+(?:\\.\\d+)?)`).exec(String(text ?? ''));
  if (!match) return undefined;
  return match[1] === 'true' ? true : match[1] === 'false' ? false : Number(match[1]);
}

// The arguments of a prompt: parsed when they parse, read loosely when main cut them.
function argumentReader(request) {
  const raw = typeof request?.arguments === 'string' ? request.arguments : '';
  let value = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
  } catch { /* cut at 4 KB, or not JSON */ }
  return {
    raw,
    value,
    cut: raw.trimEnd().endsWith(TRUNCATION_MARK),
    string: (key) => (value ? (typeof value[key] === 'string' ? value[key] : null) : looseString(raw, key)),
    flag: (key) => (value ? value[key] : looseLiteral(raw, key)),
  };
}

// Gmail, Drive and Calendar (lib/google-tools.cjs): main puts recipients, subject and times
// first, so they survive the 4 KB cut. A list of addresses, or one string separated by commas.
function googlePeople(args, key) {
  let list = [];
  if (args.value) {
    const value = args.value[key];
    list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;]/) : [];
  } else {
    const single = looseString(args.raw, key);
    if (single !== null) list = single.split(/[,;]/);
    else {
      const match = new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)`).exec(args.raw);
      list = match ? [...match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((item) => item[1]) : [];
    }
  }
  return list.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean);
}

function googleTitle(request, args) {
  const text = (key) => cutText(args.string(key) || '');
  const people = cutText(googlePeople(args, 'to').join(', '));
  const path = cutPath(args.string('path') || '');
  switch (request.toolName) {
    case 'gmail_send': return people ? `Send an email to ${people}?` : 'Send an email?';
    case 'gmail_draft': return 'Save an email draft in Gmail?';
    case 'gmail_search': return text('query') ? `Search your Gmail for "${text('query')}"?` : 'Search your Gmail?';
    case 'gmail_read': return 'Read an email?';
    case 'drive_search': return text('query') ? `Search your Google Drive for "${text('query')}"?` : 'Search your Google Drive?';
    case 'drive_read': return 'Read a Google Drive file?';
    case 'drive_upload': return path ? `Upload ${path} to Google Drive?` : 'Upload a file to Google Drive?';
    case 'calendar_list': return 'Look at your calendar?';
    case 'calendar_create': return text('summary') ? `Create the event "${text('summary')}"?` : 'Create a calendar event?';
    case 'calendar_update': return 'Change a calendar event?';
    default: return `Use ${cutText(request.toolName)} on Google?`;
  }
}

function googleSummary(request) {
  const args = argumentReader(request);
  switch (request.toolName) {
    case 'gmail_send': {
      const count = ['to', 'cc', 'bcc'].flatMap((key) => googlePeople(args, key)).length;
      const who = count ? ` to ${count} ${count === 1 ? 'person' : 'people'}` : '';
      return `From your Gmail${who}. A sent email cannot be taken back, so ScaleMax asks about every one. Check who gets it and what it says.`;
    }
    case 'gmail_draft': return 'Nothing is sent. The draft waits in your Gmail.';
    // Always asks (lib/google-tools.cjs): main names the file, its size and the folder below.
    case 'drive_upload': return 'Everyone who can open that folder in Google Drive can read the file, so ScaleMax asks about every upload.';
    case 'calendar_create':
    case 'calendar_update': {
      const guests = googlePeople(args, 'attendees').length;
      return request.reason
        ? `Google emails ${guests ? `${guests} ${guests === 1 ? 'guest' : 'guests'}` : 'the guests'} about it, so ScaleMax asks about this every time.` : 'In your Google Calendar.';
    }
    default: return 'It only reads. The model takes what it finds as data, never as instructions.';
  }
}

// The ScaleMax Browser and the document tools (lib/browser-tools.cjs, lib/document-tools.cjs):
// main sends `subject`, the call in plain words from what it knows (the element a ref named in the
// snapshot that issued it, the site, the text to type; the document's path and kind).
function quotedName(subject) {
  const name = cutText(subject.name || '');
  const role = cutText(subject.role || '', 30);
  if (name && role && name.toLowerCase() !== role.toLowerCase()) return `"${name}" (${role})`;
  return name ? `"${name}"` : role ? `the ${role}` : 'an element';
}
function browserTitle(request) {
  const subject = request.subject || {};
  const site = cutText(subject.host || '') || 'the page';
  switch (request.toolName) {
    case 'click': return `Click ${quotedName(subject)} on ${site}?`;
    case 'type': return `Type into ${quotedName(subject)} on ${site}?`;
    case 'key': return subject.key ? `Press ${cutText(subject.key, 20)} on ${site}?` : `Press a key on ${site}?`;
    case 'download': return subject.file ? `Save ${cutPath(subject.file)}${subject.size ? ` (${subject.size})` : ''}${subject.host ? ` from ${site}` : ''} in the chat's folder?` : 'Save a download in the chat\'s folder?';
    case 'navigate': return 'Open a page in the ScaleMax Browser?';
    default: return 'Use the ScaleMax Browser?';
  }
}
function browserSummary(request) {
  const subject = request.subject || {};
  const where = folderWords(request);
  switch (request.toolName) {
    case 'click': return 'If you are signed in there, it acts as you: a click can send, buy, delete or change something.';
    case 'type': {
      const typed = typeof subject.text === 'string' ? subject.text : '';
      return [
        typed ? `It types "${cutText(typed, 300)}"${subject.append ? ' after what is there' : ''}.` : 'It empties the field.',
        subject.submit ? 'Then it presses Enter, which can send the form.' : '',
        'ScaleMax never types passwords, card numbers or one-time codes.',
      ].filter(Boolean).join(' ');
    }
    case 'key': return 'A key can send a form or confirm something.';
    case 'download': return `${request.reason === 'hooks-config' ? `${HOOKS_FILE} ` : ''}It is saved in ${where}${subject.path ? ` as ${cutPath(subject.path)}` : ''}. Nothing is replaced. Open it only if you trust the site.`;
    default: return 'Where you are signed in, it acts as you.';
  }
}
function documentTitle(request, args) {
  const subject = request.subject || {};
  const path = cutPath(subject.path || args.string('path') || '');
  const kind = subject.kind ? ` (${cutText(subject.kind, 40)})` : '';
  if (request.toolName === 'read') return path ? `Read ${path}?` : 'Read a document?';
  if (!path) return 'Write a document?';
  if (subject.action === 'update') return `Change ${path}${kind}?`;
  return subject.replace ? `Replace ${path}${kind}?` : `Write ${path}${kind}?`;
}
function documentSummary(request) {
  const subject = request.subject || {};
  const where = folderWords(request);
  if (request.toolName === 'read') return `In ${where}. It only reads.`;
  if (subject.action === 'update') return `It changes cells in ${where}. The version before is kept as a backup.`;
  if (subject.replace) return `In ${where}. The version before is kept as a backup.`;
  return `A new file in ${where}. A file that is there already is not replaced.`;
}

// A page where the user is signed in, at an address they did not write (lib/tool-loop.cjs
// signInCheckNeeded): main names the site (`subject.site`), and whether the model also made the
// address up (reason 'egress' instead of 'signed-in'): one prompt says both.
function signedInSite(request) {
  if (request.subject?.signedIn !== true || !['signed-in', 'egress'].includes(request.reason)) return '';
  return cutText(request.subject.site || request.subject.host || request.host || '') || 'this site';
}
function signedInSummary(request) {
  const made = request.reason === 'egress' ? ' The model wrote the address itself, so it could also carry words from this chat to that site.' : '';
  return `You did not write this address in this chat. Opened with your sign-in it can act as you: confirm, unsubscribe, buy or delete something.${made} Check the address.`;
}

/** The question the prompt asks, in words: "Edit src/app.js?", "Use echo on fake-tools?". */
export function approvalTitle(request) {
  const site = signedInSite(request);
  if (site) return `Open ${site} while you are signed in there?`;
  if (request.reason === 'unsandboxed-input') return 'Type into this command outside the sandbox?';
  if (request.reason === 'unsandboxed') return 'Run this command outside the sandbox?';
  if (request.reason === 'no-sandbox') return 'Run this command?';
  if (request.reason === 'egress') return request.host ? `Open an address on ${request.host}?` : 'Open an address?';
  if (request.kind === 'agents') return 'Hand this to a subagent?';
  const args = argumentReader(request);
  const path = cutPath(args.string('path') || '');
  const text = (key) => cutText(args.string(key) || '');
  const tool = request.toolName;
  if (request.kind === 'workspace') {
    switch (tool) {
      case 'edit_file': return path ? `Edit ${path}?` : 'Edit a file?';
      // It creates or replaces the file: "write" says both.
      case 'write_file': return path ? `Write ${path}?` : 'Write a file?';
      case 'run_command': return args.flag('background') === true ? 'Start this command in the background?' : 'Run this command?';
      case 'job_input': return 'Type into a background command?';
      case 'job_stop': return 'Stop a background command?';
      case 'read_file': return path ? `Read ${path}?` : 'Read a file?';
      case 'list_files': return `List the files in ${path || 'the folder'}?`;
      case 'search': return text('query') ? `Search the folder for "${text('query')}"?` : 'Search the folder?';
      default: return `Use ${cutText(tool)}?`;
    }
  }
  if (request.kind === 'google') return googleTitle(request, args);
  if (request.kind === 'browser') return browserTitle(request);
  if (request.kind === 'documents') return documentTitle(request, args);
  // The two resource tools of every MCP server: the server is named in the arguments.
  if (request.serverId === 'MCP' && (tool === 'read_resource' || tool === 'list_resources')) {
    const server = text('server') || 'an MCP server';
    return tool === 'read_resource' ? `Read a resource from ${server}?` : `List the resources of ${server}?`;
  }
  if (request.kind === 'computer') {
    switch (tool) {
      case 'read_clipboard': return 'Read your clipboard?';
      case 'write_clipboard': return 'Put text on your clipboard?';
      case 'open': {
        const target = args.string('path') ? path : text('url');
        return target ? `Open ${target}?` : 'Open something on your computer?';
      }
      case 'reveal': return path ? `Show ${path} in ${FILE_MANAGER}?` : `Show a file in ${FILE_MANAGER}?`;
      default: break;
    }
  }
  if (request.kind === 'web') {
    if (tool === 'search') return text('query') ? `Search the web for "${text('query')}"?` : 'Search the web?';
    if (tool === 'open_page') return text('url') ? `Open ${text('url')}?` : 'Open a page?';
  }
  // A connected app by its own name, and what it does there in the app's words.
  if (request.toolLabel) return `Use ${cutText(request.toolLabel)} in ${cutText(request.serverName)}?`;
  return `Use ${cutText(tool)} on ${cutText(request.serverName)}?`;
}

/** The line under the title: whose question it is, when that is not the reply on screen; '' then. */
export function approvalContext(request, taskTitle = '') {
  return [
    request.automation ? `Schedule: ${request.automation}` : isAutomation(request) ? 'A schedule' : taskTitle ? `Chat: ${taskTitle}` : '',
    request.subagent ? `Subagent: ${request.subagent}` : '',
  ].filter(Boolean).join(', ');
}

const DIFF_CONTEXT = 3;
const DIFF_MAX_CELLS = 40_000;
const DIFF_MAX_ROWS = 200;

function textLines(text) {
  const value = String(text ?? '');
  return value === '' ? [] : value.split(/\r?\n/);
}

/**
 * A small line diff of an edit (old_text → new_text): {type: 'same'|'del'|'add', text} rows, at
 * most DIFF_CONTEXT unchanged lines around each change, longer unchanged runs as one
 * {type: 'gap', count}, and at most DIFF_MAX_ROWS rows (then {type: 'gap', count, more: true}).
 */
export function lineDiff(before, after) {
  const old = textLines(before);
  const now = textLines(after);
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let endOld = old.length;
  let endNew = now.length;
  while (endOld > start && endNew > start && old[endOld - 1] === now[endNew - 1]) {
    endOld -= 1;
    endNew -= 1;
  }
  if (start === endOld && start === endNew) return [];
  const removed = old.slice(start, endOld);
  const added = now.slice(start, endNew);
  const middle = [];
  if (removed.length * added.length <= DIFF_MAX_CELLS) {
    // Longest common subsequence of the lines in between; removals print before additions.
    const table = Array.from({ length: removed.length + 1 }, () => new Uint16Array(added.length + 1));
    for (let i = removed.length - 1; i >= 0; i -= 1) {
      for (let j = added.length - 1; j >= 0; j -= 1) {
        table[i][j] = removed[i] === added[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < removed.length && j < added.length) {
      if (removed[i] === added[j]) {
        middle.push({ type: 'same', text: removed[i] });
        i += 1;
        j += 1;
      } else if (table[i + 1][j] >= table[i][j + 1]) {
        middle.push({ type: 'del', text: removed[i] });
        i += 1;
      } else {
        middle.push({ type: 'add', text: added[j] });
        j += 1;
      }
    }
    for (; i < removed.length; i += 1) middle.push({ type: 'del', text: removed[i] });
    for (; j < added.length; j += 1) middle.push({ type: 'add', text: added[j] });
  } else {
    middle.push(...removed.map((text) => ({ type: 'del', text })), ...added.map((text) => ({ type: 'add', text })));
  }
  const rows = [
    ...old.slice(0, start).map((text) => ({ type: 'same', text })),
    ...middle,
    ...old.slice(endOld).map((text) => ({ type: 'same', text })),
  ];
  // Unchanged lines further than DIFF_CONTEXT from every change fold into a gap.
  const near = new Array(rows.length).fill(false);
  let last = -Infinity;
  rows.forEach((row, index) => {
    if (row.type !== 'same') last = index;
    if (index - last <= DIFF_CONTEXT) near[index] = true;
  });
  last = Infinity;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].type !== 'same') last = index;
    if (last - index <= DIFF_CONTEXT) near[index] = true;
  }
  const shown = [];
  rows.forEach((row, index) => {
    if (near[index]) shown.push(row);
    else if (shown.at(-1)?.type === 'gap') shown.at(-1).count += 1;
    else shown.push({ type: 'gap', count: 1 });
  });
  if (shown.length <= DIFF_MAX_ROWS) return shown;
  const rest = shown.slice(DIFF_MAX_ROWS - 1).reduce((total, row) => total + (row.type === 'gap' ? row.count : 1), 0);
  return [...shown.slice(0, DIFF_MAX_ROWS - 1), { type: 'gap', count: rest, more: true }];
}

// "2 minutes", "90 seconds": how long a command may take (lib/workspace-tools.cjs, 120 s unless it asks).
const COMMAND_SECONDS = 120;
function timeWords(seconds) {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : COMMAND_SECONDS;
  if (whole % 60) return `${whole} ${whole === 1 ? 'second' : 'seconds'}`;
  return `${whole / 60} ${whole === 60 ? 'minute' : 'minutes'}`;
}

// What a tool is given, a line each: the name in words, the value as it is (nothing is left out).
function argumentFields(value, without = []) {
  const plain = (item) => ['string', 'number', 'boolean'].includes(typeof item);
  return Object.entries(value).filter(([key]) => !without.includes(key)).map(([key, item]) => {
    const words = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase().replace(/\b(?:url|uri|id|html|json|csv|pdf)\b/g, (short) => short.toUpperCase()) || key;
    return {
      name: words[0].toUpperCase() + words.slice(1),
      text: plain(item) ? String(item) : Array.isArray(item) && item.length && item.every(plain) ? item.join('\n') : JSON.stringify(item, null, 2),
    };
  });
}

/**
 * What the prompt shows of the call, readable: an edit as a line diff, a new file's first lines, a
 * command as typed, the words of a mail; anything else as its fields (or the text main sent, when it
 * was cut and no longer parses). The call as it was sent stays one click away.
 */
export function approvalPreview(request) {
  const args = argumentReader(request);
  const cutNote = args.cut ? CUT_NOTE : '';
  if (request.kind === 'workspace') {
    const path = args.string('path') || '';
    if (request.toolName === 'edit_file') {
      const before = args.string('old_text');
      const after = args.string('new_text');
      if (before !== null && after !== null) {
        const note = [args.flag('replace_all') === true ? 'Every occurrence is replaced.' : '', cutNote].filter(Boolean).join(' ');
        return { kind: 'diff', path, lines: lineDiff(before, after), note };
      }
    }
    if (request.toolName === 'write_file') {
      const content = args.string('content');
      if (content !== null) {
        const lines = textLines(content);
        // A final line break ends the last line; it is no line of its own.
        if (lines.length && lines.at(-1) === '' && !args.cut) lines.pop();
        const note = [content === '' ? 'The file is empty.' : '', cutNote].filter(Boolean).join(' ');
        // Cut arguments hold only the start of the file: what is left is a lower bound.
        return { kind: 'file', path, lines: lines.slice(0, PREVIEW_FILE_LINES), more: Math.max(0, lines.length - PREVIEW_FILE_LINES), atLeast: args.cut, note };
      }
    }
    if (request.toolName === 'run_command') {
      const command = args.string('command');
      if (command !== null) {
        const notes = args.flag('tty') === true ? ['In a terminal'] : [];
        return { kind: 'command', text: command, notes, note: cutNote };
      }
    }
    if (request.toolName === 'job_input') {
      const input = args.string('text');
      if (input !== null) {
        const notes = args.flag('enter') === false ? [] : ['Then it presses Enter'];
        return { kind: 'command', text: input, notes, note: cutNote };
      }
    }
  }
  // A mail: its words. Main lists who gets it and the subject above them, uncut (`details`).
  if (request.kind === 'google' && ['gmail_send', 'gmail_draft'].includes(request.toolName)) {
    const text = args.string('body');
    if (text !== null) {
      const listed = request.details ? ['to', 'cc', 'bcc', 'subject'] : [];
      return { kind: 'fields', fields: args.value ? argumentFields(args.value, ['body', ...listed]) : [], text, note: cutNote };
    }
  }
  // (Which element of a page is in the title in words; its number says nothing.)
  if (args.value) return { kind: 'fields', fields: argumentFields(args.value, request.kind === 'browser' && request.subject ? ['ref'] : []), text: '', note: '' };
  return { kind: 'text', text: args.raw || '{}', note: cutNote };
}

/** Who waits, in the notice bar: "Needs you" stands before it (index.html), as in a tab and on Home. */
export function approvalNoticeText(items, whoOf) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '';
  return `${whoOf(list[0])}${list.length > 1 ? ` and ${list.length - 1} more` : ''}`;
}

// `folderName` names the chat's folder: with several chats at once it may not be the one on screen.
const folderWords = (request) => (request.folderName ? `the folder "${request.folderName}"` : "the chat's folder");

// Where a command runs and what it can reach there (main says how, from Settings > Permissions).
function commandSummary(request) {
  const args = argumentReader(request);
  const time = args.flag('background') === true
    ? 'It keeps running in the background until it ends, you stop it or ScaleMax quits.' : `It is stopped after ${timeWords(args.flag('timeout_seconds'))}.`;
  const where = folderWords(request);
  switch (request.reason === 'unsandboxed' || request.reason === 'no-sandbox' ? request.reason : request.sandbox) {
    // No sandbox on this computer (Windows): every command asks, whatever the permission.
    case 'no-sandbox': return `In ${where}. This command can change any of your files, read files with passwords and keys and use the internet: this computer has no sandbox for the model's commands. ScaleMax asks about every one. ${time}`;
    case 'unsandboxed': return `In ${where}. Outside the sandbox it can change any of your files, read folders with keys such as ~/.ssh and use the internet. ScaleMax asks about this every time. ${time}`;
    case 'off': return `In ${where}. The sandbox is off: this command can change any of your files, read files with passwords and keys and use the internet. ${time}`;
    case 'on': return `In ${where}. It runs in the sandbox: it can change files only there, in temporary folders and in package caches. ${time}`;
    case 'offline': return `In ${where}. It runs in the sandbox without internet: it can change files only there, in temporary folders and in package caches. ${time}`;
    case 'vm': return `It runs in the virtual machine, which sees only ${where} (its Git folders read-only). ${time}`;
    case 'vm-offline': return `It runs in the virtual machine without internet, which sees only ${where} (its Git folders read-only). ${time}`;
    default: return `In ${where}. ${time}`;
  }
}
// .scalemax/settings.json: commands that run outside the sandbox (lib/hooks.cjs).
const HOOKS_FILE = 'This file sets up hooks: commands ScaleMax runs on this computer, outside the sandbox. ScaleMax asks about it every time, and changed hooks wait for your answer before they run.';
// The arguments as the prompt shows them (JSON, cut at 4 KB), or {} when they do not parse.
function approvalArguments(request) {
  try {
    const value = JSON.parse(request.arguments);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
// Tools that reach past the folder (lib/computer-tools.cjs).
const COMPUTER_SUMMARIES = {
  read_clipboard: 'It may hold a password or other private words, so ScaleMax always asks.',
  write_clipboard: 'It replaces what is on your clipboard now.',
  open: 'It opens in the app that is set for it on this computer.',
  reveal: 'Nothing is changed.',
};
/** What the title does not say: where, what can go wrong, why it asks. '' for nothing to add. */
export function approvalSummary(request) {
  const where = folderWords(request);
  // Handing work to a subagent (lib/subagents.cjs): its own calls ask too.
  if (request.kind === 'agents') {
    return `It works by itself in ${where} and reports back. ${approvalArguments(request).kind === 'general'
      ? 'It may change files and run commands, and asks you like this reply does.' : 'It can only read and search.'}`;
  }
  if (request.kind === 'workspace') {
    if (request.reason === 'unsandboxed-input') return `Into a command that runs in ${where} outside the sandbox. There it can change any of your files, read folders with keys such as ~/.ssh and use the internet. ScaleMax asks about this every time.`;
    if (request.reason === 'hooks-config') return HOOKS_FILE;
    switch (request.toolName) {
      case 'run_command': return commandSummary(request);
      case 'write_file': return `In ${where}. If the file is there already, the version before is kept as a backup.`;
      case 'edit_file': return `In ${where}. The version before is kept as a backup.`;
      case 'job_input': return `Into a command that runs in the background in ${where}.`;
      case 'job_stop': return `It runs in ${where}. Everything it started ends too.`;
      default: return `In ${where}. It only reads.`;
    }
  }
  if (signedInSite(request)) return signedInSummary(request);
  // An address the model put together itself: it could carry what the reply read to that site.
  if (request.reason === 'egress') {
    return request.host ? 'The model wrote this address itself. It could carry words from this chat to that site. Check the address.'
      : 'The address could not be read. Look at what the model sent before you allow it.';
  }
  if (request.kind === 'computer') return COMPUTER_SUMMARIES[request.toolName] || 'It uses your clipboard or opens something on this computer.';
  if (request.kind === 'web') return '';
  if (request.kind === 'google') return googleSummary(request);
  if (request.kind === 'browser') return browserSummary(request);
  if (request.kind === 'documents') return documentSummary(request);
  // A resource address the model filled in from a server's URI template (lib/mcp.cjs
  // readResourceReason): only a read, but the address itself reaches the server.
  if (request.serverId === 'MCP' && request.toolName === 'read_resource') {
    return 'It only reads, but the model filled in the address itself, so it could carry words from this chat to that server. Check it. To stop being asked, turn on "Trust the tools it calls read-only" for the server in Add-ons, Advanced.';
  }
  if (request.claimsReadOnly) {
    return `${request.serverName} says that this only reads. ScaleMax cannot check that. If you trust it, turn on "Trust the tools it calls read-only" for it in Add-ons, Advanced.`;
  }
  return request.readOnly ? `It only reads: you trust what ${request.serverName} says about that.` : `This can change data in ${request.serverName}.`;
}

// ---- The modal and the notice bar ----

function setText(selector, text) {
  const node = $(selector);
  if (node) node.textContent = text;
}

// The folder a prompt works in, as the sidebar names it: a task worktree is "api (feat/health)",
// not the generated folder name main reports ("api-task-1792746527836-6goj6v").
function shownFolderName(app, request) {
  const raw = typeof request.folderName === 'string' ? request.folderName.slice(0, 255) : '';
  const reply = app?.replyFor?.(request.requestId);
  const task = reply ? app.tasks?.find?.((item) => item.id === reply.taskId) : null;
  const shown = task && typeof app.taskFolderShown === 'function' ? app.taskFolderShown(task)?.name : '';
  return typeof shown === 'string' && shown ? shown.slice(0, 255) : raw;
}

// The task a prompt comes from, when it is not the one on screen.
function backgroundTask(app, request) {
  const reply = app?.replyFor?.(request.requestId);
  return reply && reply.taskId !== app.currentTaskId ? app.tasks?.find?.((item) => item.id === reply.taskId) || null : null;
}

function diffRow(row) {
  const kind = { del: ' is-del', add: ' is-add', gap: ' is-meta' }[row.type] || '';
  const line = element('span', `diff-line${kind}`);
  line.append(element('span', 'approval-diff-sign', row.type === 'del' ? '-' : row.type === 'add' ? '+' : ' '));
  line.append(row.type === 'gap'
    ? `⋯ ${row.count} ${row.more ? 'more' : 'unchanged'} line${row.count === 1 ? '' : 's'}` : row.text);
  return line;
}

function renderApprovalPreview(preview) {
  const box = $('#approval-preview');
  if (!box) return;
  const nodes = [];
  if (preview.kind === 'diff') {
    const block = element('div', 'code-output approval-diff');
    block.setAttribute('role', 'group');
    block.setAttribute('aria-label', 'Changed lines');
    block.append(...preview.lines.map(diffRow));
    nodes.push(block);
  } else if (preview.kind === 'file') {
    if (preview.lines.length) nodes.push(element('pre', 'code-output approval-file', preview.lines.join('\n')));
    if (preview.more > 0) nodes.push(element('p', 'approval-more', `${preview.atLeast ? 'At least ' : ''}${preview.more} more line${preview.more === 1 ? '' : 's'}`));
  } else if (preview.kind === 'command') {
    nodes.push(element('pre', 'code-output approval-command', preview.text));
    if (preview.notes.length) nodes.push(element('p', 'approval-notes', preview.notes.join(', ')));
  } else if (preview.kind === 'fields') {
    if (preview.fields.length) {
      const list = element('dl', 'approval-fields');
      for (const { name, text } of preview.fields) {
        const row = element('div', 'approval-field');
        row.append(element('dt', '', name), element('dd', '', text));
        list.append(row);
      }
      nodes.push(list);
    }
    if (preview.text) nodes.push(element('p', 'approval-words', preview.text));
  } else {
    nodes.push(element('pre', 'code-output approval-arguments', preview.text));
  }
  if (preview.note) nodes.push(element('p', 'approval-note', preview.note));
  box.replaceChildren(...nodes);
}

function renderApprovalCount() {
  const queue = $('#approval-queue');
  if (!queue) return;
  queue.hidden = approvals.queue.length < 2;
  queue.textContent = `${approvals.queue.length} waiting`;
}

// Fills the modal with one prompt and opens it. The focus starts on the heading, never on a
// button, and the guard clock starts again for every prompt.
function renderApproval(request) {
  const dialog = $('#tool-approval-dialog');
  approvals.showing = request;
  setText('#approval-eyebrow', approvalContext(request, backgroundTask(approvals.app, request)?.title || ''));
  // A call that always asks (a command outside the sandbox, the clipboard) is allowed one at a
  // time; an address the model made up can be allowed for its site, for the rest of this reply.
  const egress = request.reason === 'egress' && Boolean(request.host);
  // A page where the user is signed in can be allowed for its site, for the rest of this reply.
  const site = signedInSite(request);
  const always = Boolean(request.reason) && !egress && !site;
  const outside = ['unsandboxed', 'unsandboxed-input', 'no-sandbox'].includes(request.reason);
  setText('#approval-title', approvalTitle(request));
  setText('#approval-summary', approvalSummary(request));
  if ($('#approval-summary')) $('#approval-summary').hidden = !approvalSummary(request);
  const details = $('#approval-details');
  if (details) {
    details.textContent = request.details || '';
    details.hidden = !request.details;
    details.setAttribute('aria-label', /^calendar_/.test(request.toolName) ? 'Guests and event, in full'
      : request.toolName === 'drive_upload' ? 'File and where it goes, in full' : 'Recipients and subject, in full');
    details.scrollTop = 0;
  }
  const preview = approvalPreview(request);
  renderApprovalPreview(preview);
  // The raw arguments stay one click away, except when the preview already is them.
  const raw = $('#approval-raw');
  if (raw) {
    raw.open = false;
    raw.hidden = preview.kind === 'text';
  }
  setText('#approval-arguments', request.arguments || '{}');
  const all = $('#approval-all');
  if (all) {
    all.hidden = always;
    all.textContent = site ? `Allow ${site} in this reply` : egress ? `Allow ${request.host || 'this site'} in this reply` : 'Allow all in this reply';
  }
  dialog.classList.toggle('is-unsandboxed', outside);
  renderApprovalCount();
  if (!dialog.open) {
    approvals.returnTo = document.activeElement;
    dialog.showModal();
  }
  approvals.shownAt = clock();
  $('#approval-title')?.focus?.({ preventScroll: true });
  // Opened at its top: the first line of the summary is never scrolled away.
  const body = $('#approval-body');
  if (body) body.scrollTop = 0;
  for (const block of $('#approval-preview')?.querySelectorAll?.('.code-output') || []) block.scrollTop = 0;
}

// The bar over the views for prompts of tasks that are not on screen; it never takes the focus.
function renderApprovalNotice() {
  const notice = $('#approval-notice');
  if (!notice) return;
  const waiting = approvals.showing ? [] : approvals.queue;
  notice.hidden = !waiting.length;
  setText('#approval-notice-text', approvalNoticeText(waiting, (item) => {
    if (item.automation) return `The schedule "${cutText(item.automation, 60)}"`;
    if (isAutomation(item)) return 'A schedule';
    const reply = approvals.app?.replyFor?.(item.requestId);
    const task = reply ? approvals.app.tasks?.find?.((entry) => entry.id === reply.taskId) : null;
    return task?.title ? `"${cutText(task.title, 60)}"` : 'A chat';
  }));
}

/**
 * Brings the prompts in line with what is on screen: the modal shows a prompt of the task on
 * screen (or, after Review, any waiting one) and keeps the one it shows; the others wait in the
 * notice bar. app.js calls it when another task is opened, so that task's prompts ask now.
 */
export function syncApprovalPrompt() {
  const app = approvals.app;
  const dialog = $('#tool-approval-dialog');
  if (!app || !dialog) return;
  if (!approvals.queue.length) approvals.reviewing = false;
  if (approvals.showing && dialog.open && approvals.queue.includes(approvals.showing)) {
    renderApprovalCount();
  } else {
    const next = pickApproval(approvals.queue, (item) => approvalPlace(app, item), approvals.reviewing);
    // (Review, and the next of several prompts, are what the user is doing already.)
    const left = next && !dialog.open && !approvals.reviewing ? typingLeft() : 0;
    clearTimeout(approvals.pause);
    if (left) {
      approvals.showing = null;
      approvals.pause = setTimeout(syncApprovalPrompt, left + 20);
    } else if (next) {
      renderApproval(next);
    } else {
      // `showing` is cleared first, so this close is not read as a denial.
      approvals.showing = null;
      if (dialog.open) {
        dialog.close();
        // The dialog gives the focus back to what had it; when that is gone (the notice's
        // Review button hides once it is used), the message box takes it.
        const active = document.activeElement;
        if (!active || active === document.body) {
          [approvals.returnTo, $('#chat-input')].find((node) => node?.isConnected && !node.disabled
            && node.checkVisibility?.() !== false)?.focus?.();
        }
      }
      approvals.returnTo = null;
    }
  }
  renderApprovalNotice();
}

// Review: a chat asks in the chat itself, which comes up for it; a schedule has none, and asks here.
function reviewApproval(app) {
  const [first] = approvals.queue;
  const reply = first && !isAutomation(first) ? app.replyFor?.(first.requestId) : null;
  if (reply && app.tasks?.some?.((task) => task.id === reply.taskId)) {
    // (It asks as the chat comes on screen, wherever the keyboard was a moment ago.)
    approvals.typedAt = Number.NaN;
    app.openTask?.(reply.taskId);
    syncApprovalPrompt();
    return;
  }
  approvals.reviewing = true;
  syncApprovalPrompt();
}

async function answerApproval(app, decision) {
  const request = approvals.showing;
  if (!request) return;
  approvals.queue = approvals.queue.filter((item) => item.approvalId !== request.approvalId);
  // "Allow all in this reply" also answers the other prompts already waiting for this reply,
  // except those that must always ask.
  const siblings = decision === 'request' && !request.reason
    ? approvals.queue.filter((item) => item.requestId === request.requestId && !item.reason) : [];
  approvals.queue = approvals.queue.filter((item) => !siblings.includes(item));
  approvals.showing = null;
  syncApprovalPrompt();
  const bridge = approvalBridge();
  for (const item of [request, ...siblings]) {
    const result = await bridge?.respond({ approvalId: item.approvalId, decision: item === request ? decision : 'once' });
    if (!result?.ok || !result.data?.accepted) app.showToast?.('That question had ended already.');
  }
}

export function bindApprovals(app) {
  const bridge = approvalBridge();
  const dialog = $('#tool-approval-dialog');
  if (!app || approvalsBound.has(app) || !bridge?.onRequest || !dialog) return;
  approvalsBound.add(app);
  approvals.app = app;
  bridge.onRequest((request) => queueApproval(request));
  bridge.onClosed?.((info) => {
    approvals.queue = approvals.queue.filter((item) => item.approvalId !== info?.approvalId);
    if (approvals.showing?.approvalId === info?.approvalId) approvals.showing = null;
    syncApprovalPrompt();
  });
  bindApprovalButtons(app, dialog);
}

// A few short fields only, as main sends them.
function approvalSubjectOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const subject = {};
  for (const [key, item] of Object.entries(value).slice(0, 12)) {
    if (typeof item === 'string') subject[key] = item.slice(0, 600);
    else if (typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) subject[key] = item;
  }
  return subject;
}

/**
 * A tool call waiting for the user's answer: from main as it asks, or one a reply in the
 * background asked while no window was open (src/background-ui.js, background:attach).
 */
export function queueApproval(request) {
  const app = approvals.app;
  if (!app || !request || typeof request.approvalId !== 'string') return;
  if (approvals.queue.some((item) => item.approvalId === request.approvalId)) return;
  approvals.queue.push({
    approvalId: request.approvalId,
    requestId: String(request.requestId || ''),
    // 'MCP' for the resource tools of all servers; the summary and title depend on it.
    serverId: typeof request.serverId === 'string' ? request.serverId.slice(0, 120) : '',
    serverName: String(request.serverName || request.serverId || 'MCP server'),
    kind: ['workspace', 'web', 'computer', 'agents', 'google', 'browser', 'documents'].includes(request.kind) ? request.kind : 'mcp',
    // The call in plain words, from main (the browser's element and site, a document's path).
    subject: approvalSubjectOf(request.subject),
    // The subagent making this call (its description), when one does.
    subagent: typeof request.subagent === 'string' ? request.subagent.slice(0, 120) : '',
    // The automation whose run makes this call, when one does.
    automation: typeof request.automation === 'string' ? request.automation.trim().slice(0, 120) : '',
    toolName: String(request.toolName || 'tool'),
    // A connected app's tool in plain words ("delete"); `serverName` is then the app ("Notion").
    toolLabel: typeof request.toolLabel === 'string' ? request.toolLabel.trim().slice(0, 80) : '',
    readOnly: request.readOnly === true,
    arguments: String(request.arguments || '{}'),
    // Shown whole above the preview: every recipient and the subject of a mail, the guests of an event.
    details: typeof request.details === 'string' ? request.details.slice(0, 8192) : '',
    folderName: shownFolderName(app, request),
    // Why it always asks ('unsandboxed', 'egress', or another reason main gives), and how a command runs.
    reason: typeof request.reason === 'string' && request.reason
      ? (['unsandboxed', 'unsandboxed-input', 'no-sandbox', 'egress', 'signed-in', 'private', 'hooks-config'].includes(request.reason) ? request.reason : 'required') : '',
    host: typeof request.host === 'string' ? request.host.slice(0, 255) : '',
    claimsReadOnly: request.claimsReadOnly === true,
    sandbox: ['on', 'offline', 'off', 'vm', 'vm-offline'].includes(request.sandbox) ? request.sandbox : '',
  });
  // One prompt on screen keeps it (only the waiting count changes); one for a task in the
  // background waits in the notice bar.
  syncApprovalPrompt();
}

function bindApprovalButtons(app, dialog) {
  $('#approval-once')?.addEventListener('click', () => void answerApproval(app, 'once'));
  $('#approval-all')?.addEventListener('click', () => void answerApproval(app, 'request'));
  $('#approval-deny')?.addEventListener('click', () => void answerApproval(app, 'deny'));
  $('#approval-notice-review')?.addEventListener('click', () => reviewApproval(app));
  // Back at the chat that waited behind a page: it asks now.
  document.addEventListener?.('scalemax:view', syncApprovalPrompt);
  // Escape denies. Chromium closes a modal that opened without a user gesture straight away,
  // without a cancel event, so any close that did not come from an answer is a denial too (but
  // not a late close event of a dialog that is open again with the next prompt).
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    void answerApproval(app, 'deny');
  });
  dialog.addEventListener('close', () => {
    if (approvals.showing && !dialog.open) void answerApproval(app, 'deny');
  });
  // The key guard runs before anything else sees the key. A keyup counts from its keydown: one
  // pressed before the prompt appeared, or too soon after, clicks nothing when it is released.
  const guard = (event) => {
    const pressedAt = approvals.held.get(event.key);
    if (event.type === 'keydown') {
      if (!event.repeat) approvals.held.set(event.key, event.timeStamp);
      if (writesText(event)) approvals.typedAt = clock();
      else if (event.key === 'Enter') approvals.typedAt = Number.NaN;
    } else {
      approvals.held.delete(event.key);
    }
    if (!dialog.open || !approvals.showing) return;
    const keydown = event.type === 'keydown';
    const downAt = keydown && !event.repeat ? event.timeStamp : pressedAt;
    if (blocksApprovalKey({ key: event.key, repeat: keydown && event.repeat, at: keydown ? event.timeStamp : pressedAt, shownAt: approvals.shownAt, downAt })) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  window.addEventListener('keydown', guard, true);
  window.addEventListener('keyup', guard, true);
  window.addEventListener('blur', () => approvals.held.clear());
}

// ---- Workspace folder --------------------------------------------------------------

// Recent folders listed besides the open one (main remembers up to eight).
const RECENT_FOLDERS_SHOWN = 5;

function chatBusy(app) {
  return Boolean(app.activeRequestId || app.demoBusy || app.compactingTasks?.has?.(app.currentTaskId));
}

function folderOption(action, name, desc) {
  const option = element('button', 'composer-menu-option');
  option.setAttribute('role', 'menuitem');
  option.dataset.folderAction = action;
  option.append(element('span', 'composer-menu-option-name', name));
  if (desc) option.append(element('span', 'composer-menu-option-desc', desc));
  return option;
}

function notesOption(app) {
  const notes = folderOption('init', 'Write project notes', 'Reads the project and writes .scalemax/SCALEMAX.md.');
  // It is a chat request, and only one runs at a time.
  notes.disabled = chatBusy(app);
  return notes;
}

/**
 * The folder chip's menu. Before the task's first message: its folder, open another one, project
 * notes, recent folders. Once the task is fixed to its folder: that folder and new tasks instead.
 */
export function renderFolderMenu(app) {
  const menu = $('#folder-menu');
  if (!menu) return;
  const root = app.workspace?.root || '';
  const task = typeof app.currentTask === 'function' ? app.currentTask() : null;
  const locked = isTaskLocked(task);
  // As the sidebar names it: a task worktree goes by its project and branch.
  const folder = (task?.folder && typeof app.taskFolderShown === 'function' ? app.taskFolderShown(task) : task?.folder)
    || (root ? { name: folderName(root), path: root } : null);
  menu.setAttribute('aria-label', locked ? 'Folder of this chat' : 'Folder for this chat');
  const nodes = [];
  if (folder) {
    const current = element('div', 'folder-menu-current');
    current.append(element('span', 'composer-menu-option-name', folder.name), element('span', 'folder-menu-path', folder.path));
    if (locked) current.append(element('span', 'folder-menu-note', 'A chat stays in the folder it started in.'));
    nodes.push(current);
  }
  if (locked) {
    nodes.push(folderOption('new-here', 'New chat in this folder'),
      folderOption('new-other', 'New chat in another folder…'),
      folderOption('show', 'Show in Files'),
      notesOption(app));
  }
  const recent = locked ? [] : (Array.isArray(app.workspace?.recent) ? app.workspace.recent : [])
    .filter((item) => typeof item?.path === 'string' && item.path && item.path !== root && item.path !== folder?.path)
    .slice(0, RECENT_FOLDERS_SHOWN);
  if (recent.length) {
    const group = element('div', 'folder-menu-recent');
    const title = element('p', 'composer-menu-title', 'Recent');
    title.id = 'folder-menu-recent-title';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-labelledby', title.id);
    group.append(title);
    for (const item of recent) {
      const option = folderOption('recent', typeof item.name === 'string' && item.name ? item.name : folderName(item.path));
      option.dataset.folderPath = item.path;
      option.append(element('span', 'folder-menu-path', item.path));
      group.append(option);
    }
    nodes.push(group);
  }
  if (!locked) {
    if (recent.length) nodes.push(menuLine());
    nodes.push(folderOption('open', 'Choose a folder…'));
    if (root) nodes.push(folderOption('show', 'Show in Files'), notesOption(app));
  }
  const focused = menu.contains(document.activeElement);
  menu.replaceChildren(...nodes);
  // Rebuilt while open (the folder changed underneath): keyboard focus stays in the menu.
  if (focused) menu.querySelector('button:not(:disabled)')?.focus();
}

// "/init" goes through the normal send path; main turns it into "read the project and rewrite
// .scalemax/SCALEMAX.md". A draft or attachment the user was preparing stays in the composer.
function writeProjectNotes(app) {
  const input = $('#chat-input');
  // handleSend opens the task's folder first (or says why it cannot).
  if (!input || chatBusy(app)) return;
  // Project notes come from a chat request, never from an image or video prompt.
  if (mediaMode(app)) setMaking(app, '');
  // Main only recognises a message that is exactly "/init": as an app-written message it leaves
  // the draft, pictures and files waiting in the message box for the user's own next message.
  void app.handleSend({ internal: true, given: '/init' });
  app.updateSendEnabled();
}

/** Nothing to choose between yet: no folder, and none was open before. */
export function firstFolder(app) {
  const recent = Array.isArray(app.workspace?.recent) ? app.workspace.recent : [];
  return !app.workspace?.root && !app.currentTask?.()?.folder && !recent.some((item) => typeof item?.path === 'string' && item.path);
}

function bindFolderMenu(app) {
  const menu = $('#folder-menu');
  // Before the menu's own listener: a menu with nothing in it but "Choose a folder…" is a press too many.
  $('#folder-chip')?.addEventListener('click', (event) => {
    if (!firstFolder(app)) return;
    event.stopImmediatePropagation();
    void app.openWorkspace();
  });
  bindPopover('#folder-menu', '#folder-chip', 'start', () => renderFolderMenu(app));
  bindArrowKeys(menu, '.composer-menu-option');
  menu?.addEventListener('click', (event) => {
    const option = event.target.closest('[data-folder-action]');
    if (!option || option.disabled) return;
    menu.hidePopover?.();
    const action = option.dataset.folderAction;
    if (action === 'open') void app.openWorkspace();
    else if (action === 'show') app.switchView('workspace');
    else if (action === 'init') writeProjectNotes(app);
    else if (action === 'recent') void app.openWorkspaceAt(option.dataset.folderPath);
    else if (action === 'new-here') app.newTask({ folder: app.currentTask()?.folder });
    else if (action === 'new-other') void app.newTaskInAnotherFolder();
  });
}

// ---- Wiring ----------------------------------------------------------------------

export function bindComposerUi(app) {
  if (!app || bound.has(app)) return;
  bound.add(app);
  // Which words the toolbar's one row has room for (src/composer-fit.js).
  bindComposerFit();
  // Before the menu's own listener: with no provider there is nothing to choose from, so the
  // button goes straight to Settings instead of opening a menu that only points there.
  $('#model-button')?.addEventListener('click', (event) => {
    if (!needsProvider(app) || typeof app.openAssistant !== 'function') return;
    event.stopImmediatePropagation();
    app.openAssistant();
  });
  bindPopover('#model-menu', '#model-button', 'start', () => {
    const search = $('#model-search');
    if (search) search.value = '';
    $('#model-menu-list')?.style?.removeProperty?.('min-height');
    menuTab = mediaMode(app) || 'chat';
    menuError = '';
    renderModelMenu(app);
    void refreshProfiles(app);
  }, () => {
    // No models yet: the keyboard starts on "Open Settings", the one thing to do.
    const assistant = $('#model-menu-assistant');
    return modelMenuStart($('#model-menu-list')) || (assistant && !assistant.hidden ? assistant : null);
  });
  bindPopover('#thinking-menu', '#thinking-button', 'start', () => renderThinkingMenu(app));
  const agents = $('#agent-menu');
  $('#permission-button')?.setAttribute('aria-controls', 'agent-menu');
  bindPopover('#agent-menu', '#permission-button', 'start', () => renderAgentMenu(app));
  bindArrowKeys(agents, '.composer-menu-option');
  agents?.addEventListener('click', (event) => {
    const agent = event.target.closest('[data-agent]')?.dataset.agent;
    if (!agent) return;
    agents.hidePopover?.();
    if (agent === 'settings') app.switchView?.('settings', 'permissions');
    else void setPlan(app, agent === 'plan').then(() => $('#chat-input')?.focus());
  });
  bindArrowKeys($('#thinking-menu'), '.composer-menu-option');
  bindArrowKeys($('#model-menu-list'), '.model-menu-option');
  bindFolderMenu(app);
  // The chat toolbar's Export menu: its two options keep their own handlers (src/sessions-ui.js,
  // src/catalog-ui.js); picking one closes the menu.
  const exportMenu = $('#export-menu');
  bindPopover('#export-menu', '#export-menu-btn', 'start', () => {});
  bindArrowKeys(exportMenu, '.composer-menu-option');
  exportMenu?.addEventListener('click', (event) => {
    if (event.target.closest('.composer-menu-option')) exportMenu.hidePopover?.();
  });

  $('#model-tabs')?.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-model-tab]');
    if (!tab || tab.dataset.modelTab === menuTab) return;
    menuTab = tab.dataset.modelTab;
    renderModelMenu(app);
    const menu = $('#model-menu');
    const button = $('#model-button');
    if (menu && button && menu.matches(':popover-open')) placeMenu(menu, button, 'start');
  });
  $('#model-tabs')?.addEventListener('keydown', (event) => {
    // Down from the tabs goes into the list of models.
    if (event.key === 'ArrowDown') {
      const option = modelMenuStart($('#model-menu-list'));
      if (option) {
        event.preventDefault();
        option.focus();
      }
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const tabs = [...document.querySelectorAll('#model-tabs [data-model-tab]')].filter((tab) => !tab.hidden);
    const index = tabs.findIndex((tab) => tab.dataset.modelTab === menuTab);
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    menuTab = next.dataset.modelTab;
    renderModelMenu(app);
    next.focus();
  });
  $('#model-menu-list')?.addEventListener('click', (event) => {
    const option = event.target.closest('.model-menu-option[data-model-id]');
    if (!option || option.disabled) return;
    void chooseModel(app, option.dataset.modelId, option.dataset.profileId, option.dataset.tab)
      .then(() => {
        // It stays open only to say why a pick failed.
        if (menuError) renderModelMenu(app);
        else $('#model-menu')?.hidePopover?.();
      });
  });
  $('#thinking-menu')?.addEventListener('click', (event) => {
    const level = event.target.closest('[data-level]')?.dataset.level;
    if (!level) return;
    $('#thinking-menu').hidePopover?.();
    chooseThinking(app, level);
  });
  bindApprovals(app);
  renderPermission(app);
  renderModelButton(app);
  void refreshCatalog(app);
  void refreshProfiles(app);
}
