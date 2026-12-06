/**
 * What the Connectors page shows, worked out from the hub's list (lib/hub-connectors.cjs): a
 * card's state and wording, the category chips, the search, and which of the connectors kept on
 * this computer are the same app as one in the list. Pure (no DOM): src/hub-ui.js draws it.
 *
 * The states follow the website's own page (dashboard.scalemax.pro/connectors), so one app reads
 * the same in both places.
 */

export const ALL = 'all';
export const CONNECTED = 'connected';
export const CUSTOM = 'custom';

/**
 * One card's state.
 * @returns {'pending'|'attention'|'connected'|'coming_soon'|'turn_on'|'token'|'connect'}
 */
export function cardState(connector, pending = []) {
  if (pending.includes(connector.id)) return 'pending';
  if (connector.connected && (connector.status === 'needs_reauth' || connector.status === 'error')) return 'attention';
  if (connector.connected) return 'connected';
  if (!connector.available) return 'coming_soon';
  if (connector.authKind === 'none') return 'turn_on';
  return connector.authKind === 'token' ? 'token' : 'connect';
}

/** True for a card that belongs under "Connected": connected, or waiting for its sign-in. */
export function isMine(connector, pending = []) {
  return connector.connected || pending.includes(connector.id);
}

/** Category names, most apps first, then by name. Servers added by address have their own chip. */
export function categories(list) {
  const counts = new Map();
  for (const item of list) {
    if (item.custom || !item.category) continue;
    counts.set(item.category, (counts.get(item.category) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

function folded(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

/** Whether a card passes the search box and the chosen chip. */
export function matches(connector, { query = '', category = ALL, pending = [] } = {}) {
  if (category === CONNECTED && !isMine(connector, pending)) return false;
  if (category === CUSTOM && !connector.custom) return false;
  if (category !== ALL && category !== CONNECTED && category !== CUSTOM && (connector.custom || connector.category !== category)) return false;
  const words = folded(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = folded(`${connector.name} ${connector.category} ${connector.description}`);
  return words.every((word) => text.includes(word));
}

/** One or two letters for the badge beside the name. */
export function initials(name) {
  const words = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = [...words[0]][0] || '?';
  const second = words.length > 1 ? [...words[1]][0] : '';
  return (first + second).toUpperCase();
}

/** A steady number 0–5 from the id: which of six tints the badge takes. */
export function tone(id) {
  let sum = 0;
  for (const char of String(id || '')) sum = (sum * 31 + char.codePointAt(0)) % 9973;
  return sum % 6;
}

function toolsText(count) {
  return `${count} tool${count === 1 ? '' : 's'} in chat`;
}

/**
 * The line under the description: who is signed in, what is wrong, or what a click does.
 * @returns {{ text: string, tone: ''|'ok'|'warn'|'wait' }}
 */
export function statusLine(connector, state, toolCount = 0) {
  if (state === 'pending') return { text: 'Finish signing in in your browser. This updates by itself.', tone: 'wait' };
  if (state === 'attention') {
    return {
      text: connector.status === 'needs_reauth' ? 'The sign-in expired. Reconnect to keep using it.'
        : connector.lastError || 'The last request to this app failed. Reconnect to fix it.',
      tone: 'warn',
    };
  }
  if (state === 'connected') {
    if (!connector.enabled) return { text: 'Off: not used in chat until you turn it on.', tone: '' };
    const parts = [];
    if (connector.accountLabel) parts.push(`Signed in as ${connector.accountLabel}`);
    if (toolCount > 0) parts.push(toolsText(toolCount));
    return { text: parts.join(' · ') || 'Connected', tone: 'ok' };
  }
  // The card's tag and its button already say "Coming soon": the line is only for a reason.
  if (state === 'coming_soon') return { text: connector.unavailableReason === 'Coming soon' ? '' : connector.unavailableReason || '', tone: '' };
  if (state === 'turn_on') return { text: 'No sign-in needed', tone: '' };
  if (state === 'token') return { text: 'Uses a token you create in the app', tone: '' };
  return { text: 'Opens the app in your browser to sign in', tone: '' };
}

/** Connected and waiting cards first (those that need attention before the rest), then the list's own order. */
export function ordered(list, pending = []) {
  const rank = (item) => {
    const state = cardState(item, pending);
    return state === 'attention' ? 0 : state === 'pending' ? 1 : state === 'connected' ? 2 : 3;
  };
  return list.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map((entry) => entry.item);
}

/**
 * The connectors kept on this computer that are the same app as one the list above can connect
 * (same id, or the same name). They are left out of "On this computer" unless signed in there.
 * @param {{ id: string, name: string }[]} local
 * @param {object[]} hub
 * @returns {Set<string>} local ids
 */
export function sameApps(local, hub) {
  const ids = new Set();
  const names = new Set();
  for (const item of hub) {
    if (item.custom || !item.available) continue;
    ids.add(item.id);
    names.add(folded(item.name));
  }
  return new Set(local.filter((entry) => ids.has(entry.id) || names.has(folded(entry.name))).map((entry) => entry.id));
}

/**
 * The note at the top of the page when the list cannot be shown, or '' when it can.
 * @returns {{ text: string, action: ''|'assistant'|'retry' }}
 */
export function notice({ bridge = true, available = false, reason = '', error = null, loaded = false } = {}) {
  if (!bridge) return { text: 'Connected apps need the ScaleMax IDE desktop app.', action: '' };
  if (error) {
    if (error.code === 'HUB_KEY_REFUSED') return { text: `${error.message} Connected apps use your ScaleMax key.`, action: 'assistant' };
    return { text: error.message || 'The list of apps could not be loaded.', action: 'retry' };
  }
  if (!loaded) return { text: '', action: '' };
  if (available) return { text: '', action: '' };
  if (reason === 'not_scalemax') {
    return { text: 'Connected apps work with ScaleMax as the provider. Choose ScaleMax in Assistant to use them; the connectors on this computer still work.', action: 'assistant' };
  }
  return { text: 'Add your ScaleMax key in Assistant to connect apps. The same key shows the same connections here and on dashboard.scalemax.pro.', action: 'assistant' };
}

/** What a failed Connect should do next: ask for a token, or just say why. */
export function connectFallback(code, connector) {
  if (code === 'HUB_USE_TOKEN_ENDPOINT' || code === 'HUB_NEEDS_TOKEN') return 'token';
  if (code === 'HUB_SIGN_IN_NOT_ALLOWED' && (connector?.tokenHint || connector?.acceptsToken)) return 'token';
  return 'message';
}

/** "3 connected · 145 apps" above the list. */
export function summary(list, pending = []) {
  const mine = list.filter((item) => item.connected).length;
  const waiting = list.filter((item) => !item.connected && pending.includes(item.id)).length;
  const parts = [`${mine} connected`];
  if (waiting) parts.push(`${waiting} waiting for sign-in`);
  parts.push(`${list.length} app${list.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
