'use strict';

// The permission a reply works under, read in main: the window can ask for less than the saved
// settings allow, never for more. src/domain.mjs effectivePermission reads the settings the same
// way for what the window shows (test/permissions.test.cjs compares the two).

const MODES = ['plan', 'manual', 'basic', 'bypass'];
// Earlier values: a read-only one is Plan; the others ask, because bypassing everything always
// needs a fresh consent.
const LEGACY = { ask: 'basic', 'auto-write': 'basic', full: 'basic', readonly: 'plan' };

/**
 * The permission the saved settings give: Bypass only with the consent the user gave in the
 * dialog, and Plan for a value saved as Plan before Plan belonged to a chat or while chats start
 * in Plan (`startInPlan`). A schedule without a permission of its own runs under this one, so a
 * Plan user's old schedules stay read-only too.
 */
function savedPermission(settings) {
  const saved = settings !== null && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  if (saved.startInPlan === true) return 'plan';
  const mode = MODES.includes(saved.permission) ? saved.permission
    : (Object.hasOwn(LEGACY, String(saved.permission)) ? LEGACY[saved.permission] : 'basic');
  return mode === 'bypass' && saved.bypassConsent !== true ? 'basic' : mode;
}

/**
 * The permission of one request. `readOnly`: a command that may only look (/review);
 * `plan`: the request says its chat is in Plan (only `true` counts, and it can only make the
 * reply stricter); `own`: the permission of the schedule it belongs to (lib/automations.cjs
 * runPermission), or null; `settings`: the saved settings, read only when nothing else decides.
 * @param {{ readOnly?: boolean, plan?: unknown, own?: string|null, settings: () => object }} request
 */
function requestPermission({ readOnly = false, plan = false, own = null, settings }) {
  if (readOnly || plan === true) return 'plan';
  if (MODES.includes(own)) return own;
  try {
    return savedPermission(settings());
  } catch {
    // The settings cannot be read: ask before everything.
    return 'manual';
  }
}

/** The stricter of two permissions; one that is not known counts as the strictest that asks. */
function stricterOf(one, other) {
  const rank = (mode) => (MODES.includes(mode) ? MODES.indexOf(mode) : MODES.indexOf('manual'));
  return MODES[Math.min(rank(one), rank(other))];
}

/**
 * The permission of a reply while it works: what it started with, or what its chat and the settings
 * say now when that is stricter (Plan chosen, or "Before changes" after "Never"). It never gets
 * looser than it started. A schedule's run with a permission of its own follows its chat's Plan only.
 * main.js tells it what the window saves; lib/tool-loop.cjs asks it before every call.
 * @param {string} started  what requestPermission() gave when the reply began
 * @param {{ own?: string|null }} [options]  the permission of the schedule it belongs to
 */
function createRunningPermission(started, { own = null } = {}) {
  let plan = false;
  let saved = null;
  const current = () => (plan ? 'plan' : saved === null ? started : stricterOf(started, saved));
  return {
    /** The window saved its chats: whether this one is in Plan. */
    chatPlan(on) { plan = on === true; },
    /** The window saved the settings. */
    settings(value) { if (!MODES.includes(own)) saved = savedPermission(value); },
    /** The same, said at once ('plan', 'manual' or 'basic'). Whether the reply is that strict now. */
    restrict(mode) {
      if (mode === 'plan') plan = true;
      else saved = saved === null ? stricterOf(started, mode) : stricterOf(saved, mode);
      return stricterOf(current(), mode) === current();
    },
    current,
  };
}

/**
 * The settings as they go into the state file. While every chat is in Plan (`startInPlan`) the file
 * says `permission: 'plan'`, as it did before Plan belonged to a chat, so that an older version that
 * opens it changes nothing either. What Build asks is kept beside it; src/domain.mjs
 * normalizeSettings reads both back.
 */
function settingsToSave(settings) {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings) || settings.startInPlan !== true || settings.permission === 'plan') return settings;
  const never = settings.permission === 'bypass' && settings.bypassConsent === true;
  return {
    ...settings, permission: 'plan', prePlanPermission: settings.permission === 'manual' ? 'manual' : 'basic',
    ...(never ? { neverAskAfterPlan: true } : {}),
  };
}

module.exports = { savedPermission, requestPermission, stricterOf, createRunningPermission, settingsToSave };
