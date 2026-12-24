/**
 * Settings > Long chats and Settings > Permissions, the parts drawn by a script: where a chat is
 * summarised (settings.compactTokens, read by lib/compaction.cjs) with one line about what that means
 * for the model in use, the choice "Ask for permission" as one control cut in parts, and "Start new
 * chats in Plan" (settings.newChatsInPlan, src/composer-ui.js). DOM by createElement / textContent only.
 */
import { compactTokensOf, contextLimits, effectivePermission } from './domain.mjs';
import { newChatsInPlan, setNewChatsInPlan, setPermission } from './composer-ui.js';

export const TOKEN_CHOICES = Object.freeze([100_000, 200_000, 400_000, 600_000, 1_000_000]);
const PERMISSIONS = Object.freeze([['basic', 'Before changes'], ['manual', 'Before every step'], ['bypass', 'Never']]);

const $ = (selector) => document.querySelector(selector);

function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

/** "272k", "1M": a number of tokens as the choices write it. */
export function shortTokens(tokens) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(tokens % 1_000_000 ? 1 : 0))}M`;
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * The line under "Summarise at this many tokens": that the model in use costs more per token from a
 * point below that limit, or that it holds less, or how much text the smallest choice is.
 * `provider`: { model, officialPrices? } as main gives it; `models`: its list.
 */
export function limitLine(settings, provider, models = []) {
  const id = provider?.model || '';
  const model = models.find((item) => item?.id === id) || null;
  const name = model?.displayName || id;
  const chosen = compactTokensOf(settings);
  const { limit } = contextLimits({ contextWindow: model?.contextWindow, maxOutputTokens: model?.maxOutputTokens, compactTokens: chosen });
  const prices = provider?.officialPrices?.models;
  const above = id && prices && Object.hasOwn(prices, id) ? prices[id]?.long?.above : null;
  if (name && Number.isSafeInteger(above) && above > 0 && above < limit) return `${name} costs more per token above ${shortTokens(above)}.`;
  if (name && limit < chosen) return `${name} holds less, so it happens at ${shortTokens(limit)}.`;
  return '100k tokens is about 75,000 English words.';
}

/** The permission Build works under, whatever new chats start in. */
export const buildPermission = (settings) => effectivePermission({ ...settings, startInPlan: false });

/**
 * The line under "Ask for permission": what the choice does, with what asks all the same.
 * `sandbox`: whether commands run in one here (false: every command asks), null while not known.
 */
export function permissionLine(mode, sandbox = null) {
  if (mode === 'manual') return 'Asks before everything, reading too.';
  if (mode !== 'bypass') return 'Asks before it changes a file or runs a command.';
  return sandbox === false ? 'Changes files at once. Commands and mail still ask.'
    : 'Changes files, runs commands. Sending mail still asks.';
}

/**
 * A choice among few, one line button cut in parts: a radio group, moved in with the arrow keys.
 * @returns {{ node: HTMLElement, set: (value: string, disabled?: boolean) => void }}
 */
export function segmented({ id = '', label, describedBy = '', choices, onChoose }) {
  const node = el('div', 'segmented');
  if (id) node.id = id;
  node.setAttribute('role', 'radiogroup');
  node.setAttribute('aria-label', label);
  if (describedBy) node.setAttribute('aria-describedby', describedBy);
  const parts = choices.map(([value, text]) => {
    const part = el('button', 'segmented-option', text);
    part.dataset.value = value;
    // Bold must not move its neighbours: an unseen twin in that weight keeps the width (pages.css).
    part.dataset.name = text;
    part.setAttribute('role', 'radio');
    return part;
  });
  node.append(...parts);
  const set = (value, disabled = false) => {
    const at = parts.findIndex((part) => part.dataset.value === String(value));
    parts.forEach((part, index) => {
      part.setAttribute('aria-checked', String(index === at));
      part.tabIndex = index === Math.max(0, at) ? 0 : -1;
      part.disabled = disabled;
    });
  };
  node.addEventListener('click', (event) => {
    const part = event.target.closest?.('.segmented-option');
    if (part && !part.disabled && part.getAttribute('aria-checked') !== 'true') onChoose(part.dataset.value);
  });
  node.addEventListener('keydown', (event) => {
    const at = parts.indexOf(document.activeElement);
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1 + parts.length, ArrowUp: at - 1 + parts.length, Home: 0, End: parts.length - 1 }[event.key];
    if (at < 0 || to === undefined) return;
    event.preventDefault();
    const part = parts[to % parts.length];
    part.focus();
    if (part.getAttribute('aria-checked') !== 'true') onChoose(part.dataset.value);
  });
  return { node, set };
}

function row({ labelId, noteId, title, note = '', control }) {
  const node = el('div', 'preference-row');
  const text = el('div', 'form-group preference-text');
  const label = el('span', '', title);
  label.id = labelId;
  const line = el('p', 'status-text', note);
  line.id = noteId;
  text.append(label, line);
  node.append(text, control);
  return node;
}

const parts = { tokens: null, line: null, permission: null };

/** Everything of this file as the settings and the model are now. */
export function renderConversationSettings(app) {
  const on = app.settings?.autoCompact !== false;
  parts.tokens?.set(compactTokensOf(app.settings), !on);
  if (parts.line) {
    parts.line.textContent = limitLine(app.settings, app.provider, app.providerCatalog || []);
    parts.line.closest('.preference-row')?.classList.toggle('is-off', !on);
  }
  $('#start-in-plan-toggle')?.setAttribute('aria-checked', String(newChatsInPlan(app.settings)));
  const mode = buildPermission(app.settings);
  parts.permission?.set(mode);
  const select = $('#permission-select');
  if (parts.permission && select && select.value !== mode) select.value = mode;
  const note = $('#permission-note');
  if (note) {
    const unavailable = $('#sandbox-unavailable');
    const text = permissionLine(mode, unavailable ? unavailable.hidden : null);
    if (note.textContent !== text) note.textContent = text;
    note.classList.toggle('is-warn', mode === 'bypass');
  }
}

/** Sets what Build asks for, after the consent dialog for Never. Whether new chats start in Plan stays as it is. */
export async function choosePermission(app, mode) {
  await setPermission(app, mode);
  renderConversationSettings(app);
}

export function bindConversationSettings(app) {
  const host = $('#conversation-settings');
  if (host && !host.firstChild) {
    parts.tokens = segmented({
      id: 'compact-tokens', label: 'Summarise at this many tokens', describedBy: 'compact-tokens-desc',
      choices: TOKEN_CHOICES.map((tokens) => [String(tokens), shortTokens(tokens)]),
      onChoose: (value) => {
        app.settings.compactTokens = Number(value);
        renderConversationSettings(app);
        void app.persist('settings');
      },
    });
    const tokens = row({ labelId: 'compact-tokens-label', noteId: 'compact-tokens-desc', title: 'Summarise at this many tokens', control: parts.tokens.node });
    parts.line = tokens.querySelector('.status-text');
    host.append(tokens);
  }
  const plan = $('#permission-settings');
  if (plan && !plan.firstChild) {
    const toggle = el('button', 'switch');
    toggle.id = 'start-in-plan-toggle';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-labelledby', 'start-in-plan-label');
    toggle.setAttribute('aria-describedby', 'start-in-plan-desc');
    toggle.append(el('span', 'switch-thumb'));
    toggle.addEventListener('click', async () => {
      await setNewChatsInPlan(app, !newChatsInPlan(app.settings));
      renderConversationSettings(app);
    });
    plan.append(row({ labelId: 'start-in-plan-label', noteId: 'start-in-plan-desc', title: 'Start new chats in Plan', note: 'Nothing in the folder changes until you switch to Build.', control: toggle }));
  }
  // The dropdown stays for a narrow page (pages.css shows one of the two) and as what others read.
  const select = $('#permission-select');
  if (select && !parts.permission) {
    parts.permission = segmented({ id: 'permission-choice', label: 'Ask for permission', describedBy: 'permission-note', choices: PERMISSIONS, onChoose: (mode) => void choosePermission(app, mode) });
    select.before(parts.permission.node);
    // Here, before the page's own listener, so the parts and the dropdown always say the same.
    select.addEventListener('change', (event) => {
      event.stopImmediatePropagation();
      void choosePermission(app, select.value);
    }, true);
  }
  $('#auto-compact-toggle')?.addEventListener('click', () => renderConversationSettings(app));
  document.addEventListener('scalemax:view', (event) => { if (event.detail === 'settings') renderConversationSettings(app); });
  // The permission also changes from the message box, and whether there is a sandbox is said later.
  const watch = typeof MutationObserver === 'function' ? new MutationObserver(() => renderConversationSettings(app)) : null;
  for (const id of ['permission-note', 'sandbox-unavailable']) {
    const node = document.getElementById(id);
    if (node) watch?.observe(node, { childList: true, attributes: true, attributeFilter: ['hidden'] });
  }
  renderConversationSettings(app);
}
