/**
 * What Add-ons > Apps shows of the apps of the ScaleMax key (lib/hub-connectors.cjs): which are listed,
 * a row's state and wording, their order, and which connectors of this computer are the same app.
 * Pure (no DOM): src/hub-ui.js draws it.
 *
 * The states follow the website's own page (dashboard.scalemax.pro/connectors), so one app reads
 * the same in both places.
 */
import { folded } from './addons-view.mjs';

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

/** The apps that can be used: one that cannot be connected yet is not listed, unless it is connected or was added by address. */
export function listedApps(list, pending = []) {
  return list.filter((item) => item.available || item.connected || item.custom || pending.includes(item.id));
}

// The apps most people look for come first, then the rest by name.
const FIRST = Object.freeze([
  'gmail', 'google-drive', 'google-calendar', 'github', 'notion', 'linear', 'canva', 'stripe', 'google-docs', 'google-sheets', 'google-slides', 'slack',
  'atlassian', 'jira', 'confluence', 'airtable', 'dropbox', 'zapier',
]);
/** Where an app stands in the list: a small number for the well-known ones, the same for all others. */
export function appRank(app) {
  const at = FIRST.indexOf(app.id);
  return at < 0 ? FIRST.length : at;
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

/**
 * What a row says instead of what the app does: a sign-in that waits, or what is wrong. '' when
 * there is nothing to say.
 * @returns {{ text: string, tone: ''|'warn' }}
 */
export function statusLine(connector, state) {
  if (state === 'pending') return { text: 'Finish signing in in your browser', tone: '' };
  if (state !== 'attention') return { text: '', tone: '' };
  return {
    text: connector.status === 'needs_reauth' ? 'The sign-in has expired' : connector.lastError || 'The last request to this app failed',
    tone: 'warn',
  };
}

/**
 * The connectors kept on this computer that are the same app as one the list above can connect
 * (same id, or the same name). They are left out of the list unless signed in here.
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
    // One sign-in serves both.
    if (item.id === 'atlassian') ids.add('jira').add('confluence');
    names.add(folded(item.name));
  }
  return new Set(local.filter((entry) => ids.has(entry.id) || names.has(folded(entry.name))).map((entry) => entry.id));
}

/**
 * The note at the top of the page when the list cannot be shown, or '' when it can.
 * @returns {{ text: string, action: ''|'settings'|'retry' }}
 */
export function notice({ bridge = true, available = false, reason = '', error = null, loaded = false } = {}) {
  if (!bridge) return { text: 'Connected apps need the ScaleMax IDE desktop app.', action: '' };
  if (error) {
    if (error.code === 'HUB_KEY_REFUSED') return { text: `${error.message} Connected apps use your ScaleMax key.`, action: 'settings' };
    const why = error.message || 'The list of apps could not be loaded.';
    return { text: available ? why : `${why} Your connected apps show again as soon as it answers.`, action: 'retry' };
  }
  if (!loaded || available) return { text: '', action: '' };
  return { text: reason === 'not_scalemax' ? 'More apps connect when ScaleMax is your provider.' : 'More apps connect with a ScaleMax key.', action: 'settings' };
}

/**
 * The line under the connected apps while what they can do is not known, or ''. A reason is said
 * only when it is a sentence for a person: a server's bare "not found" helps nobody.
 */
export function toolsNote(error, apps = []) {
  if (!error || !apps.length) return '';
  const reason = String(error).trim();
  const what = apps.length === 1 ? `What ${apps[0].name} can do` : 'What these apps can do';
  return [`${what} could not be loaded.`, /^[A-Z][^{}<>]* [^{}<>]*[.!]$/.test(reason) ? reason : '', 'Your next message tries again.'].filter(Boolean).join(' ');
}

/** What a failed Connect should do next: ask for a token, or just say why. */
export function connectFallback(code, connector) {
  if (code === 'HUB_USE_TOKEN_ENDPOINT' || code === 'HUB_NEEDS_TOKEN') return 'token';
  if (code === 'HUB_SIGN_IN_NOT_ALLOWED' && (connector?.tokenHint || connector?.acceptsToken)) return 'token';
  return 'message';
}
