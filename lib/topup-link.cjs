'use strict';

// "Top up" in the rail: opens the ScaleMax top-up page in the user's browser, already signed in.
//
// The browser cannot be handed the key in an address (it would stay in the history and in any log
// on the way). So the app asks ScaleMax for a one-time sign-in link with the key, and opens that:
//
//   POST https://dashboard.scalemax.pro/api/user/app-login-link     (lib/provider.cjs accountLinkFetch)
//        Authorization: Bearer <the saved ScaleMax key>      {"next": "/billing"}
//   ->   {"ok": true, "url": "https://dashboard.scalemax.pro/api/user/partner-login?token=<64 hex>"}
//
// The link works once, for five minutes, and stops working when the key is replaced. It is a
// credential, so it goes straight to the browser: it is never logged, kept, or given to the window.
// Only a link of exactly that shape on ScaleMax's own dashboard is ever opened.
//
// When a link cannot be had (no key saved, a key ScaleMax cannot sign in by link, the site not
// reachable), the button still does something useful: it opens the sign-in page, which lands on
// the same top-up page after the key is pasted once, or the plans page when there is no key yet.
//
// Two pages can be asked for (TOP_UP_PAGES): /billing, the key's own packs (tokens or credit; the
// rail's Top up), and /voice/credits, where voice characters and transcription minutes are sold
// (voice mode's and dictation's Top up). Anything else is /billing. A dashboard that cannot sign
// in to /voice/credits yet answers `invalid_next`; the page itself is opened then, and the
// dashboard asks for the key there.

const DASHBOARD_ORIGIN = 'https://dashboard.scalemax.pro';
const LINK_PATH = '/api/user/partner-login';
const TOP_UP_PATH = '/billing';
const TOP_UP_PAGES = Object.freeze([TOP_UP_PATH, '/voice/credits']);
const signInUrl = (page) => `${DASHBOARD_ORIGIN}/login?next=${page}`;
const SIGN_IN_URL = signInUrl(TOP_UP_PATH);
const PLANS_URL = `${DASHBOARD_ORIGIN}/pricing`;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const MAX_ANSWER_BYTES = 16 * 1024;
const REQUEST_MS = 12_000;
// A second click within this time reuses the page just opened instead of making another link.
const REPEAT_MS = 2500;

// What the window says after each outcome. Plain, one sentence, never a link or a key.
const MESSAGES = Object.freeze({
  signed_in: 'The page to add credit is open in your browser. You are already signed in.',
  no_key: 'Opened ScaleMax plans in your browser. With your ScaleMax key in Settings, this button signs you in by itself.',
  link_unavailable: 'Opened the sign-in page in your browser. Paste your ScaleMax key there once; this key cannot be signed in automatically.',
  key_refused: 'Opened the sign-in page in your browser. ScaleMax did not accept the saved key; check it in Settings.',
  rate_limited: 'Opened the sign-in page in your browser. Too many sign-in links were made for this key; try again later.',
  unreachable: 'Opened the sign-in page in your browser. Automatic sign-in was not available just now; paste your ScaleMax key there.',
  page_opened: 'Opened the page in your browser. If it asks, sign in there with your ScaleMax key.',
});

/**
 * The one-time link ScaleMax answered with, if it is exactly what this app expects: https, the
 * dashboard's own host, the sign-in path, one `token` of 64 hex characters and nothing else.
 * Anything else is refused (null), so an unexpected answer can never send the browser elsewhere.
 */
function trustedLink(value) {
  if (typeof value !== 'string' || value.length > 400) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.origin !== DASHBOARD_ORIGIN || url.pathname !== LINK_PATH) return null;
  if (url.username || url.password || url.hash) return null;
  const names = [...url.searchParams.keys()];
  if (names.length !== 1 || names[0] !== 'token') return null;
  if (!TOKEN_PATTERN.test(url.searchParams.get('token') || '')) return null;
  return url.href;
}

/** The page asked for, from the list only (anything else is the token page). */
function topUpPage(next) {
  return typeof next === 'string' && TOP_UP_PAGES.includes(next) ? next : TOP_UP_PATH;
}

/** Why no link came back, from ScaleMax's own answer: one of the MESSAGES names. */
function refusalReason(status, body) {
  const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : '';
  if (code === 'invalid_next') return 'page_opened';
  if (code === 'link_unavailable') return 'link_unavailable';
  if (code === 'invalid_key' || code === 'key_unavailable') return 'key_refused';
  if (code === 'rate_limited' || status === 429) return 'rate_limited';
  return 'unreachable';
}

async function readAnswer(response) {
  let text = '';
  try { text = await response.text(); } catch { return null; }
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return null;
  try {
    const body = JSON.parse(text);
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

/**
 * @param {{provider: {hubAccount: Function, accountLinkFetch: Function}, openExternal: (url: string) => unknown,
 *   now?: () => number, requestMs?: number}} options
 */
function createTopupLink({ provider, openExternal, now = () => Date.now(), requestMs = REQUEST_MS } = {}) {
  if (!provider || typeof provider.hubAccount !== 'function' || typeof provider.accountLinkFetch !== 'function') {
    throw new TypeError('createTopupLink needs the provider.');
  }
  if (typeof openExternal !== 'function') throw new TypeError('createTopupLink needs openExternal.');
  // Per page: the click running now, and the last one (a quick second click reuses it).
  const running = new Map();
  const last = new Map();

  async function show(url, outcome) {
    await openExternal(url);
    return { signedIn: outcome === 'signed_in', outcome, message: MESSAGES[outcome] };
  }

  async function run(page) {
    let account;
    try { account = provider.hubAccount(); } catch { account = { available: false }; }
    if (!account || account.available !== true) return show(PLANS_URL, 'no_key');
    let response;
    try {
      response = await provider.accountLinkFetch({
        body: JSON.stringify({ next: page }),
        signal: AbortSignal.timeout(requestMs),
      });
    } catch {
      return show(signInUrl(page), 'unreachable');
    }
    const body = await readAnswer(response);
    const link = response.status === 200 && body && body.ok === true ? trustedLink(body.url) : null;
    if (link) return show(link, 'signed_in');
    const reason = refusalReason(response.status, body);
    // This dashboard cannot sign in to that page yet: the page itself (it asks for the key).
    if (reason === 'page_opened' && page !== TOP_UP_PATH) return show(`${DASHBOARD_ORIGIN}${page}`, reason);
    return show(signInUrl(page), reason === 'page_opened' ? 'unreachable' : reason);
  }

  /**
   * Opens a top-up page: { next } is one of TOP_UP_PAGES (/billing when absent or anything else).
   * Resolves to { signedIn, outcome, message }: what happened, in words the window can show.
   * Never resolves to, logs or keeps the link itself.
   */
  function open(options) {
    const page = topUpPage(options?.next);
    if (running.has(page)) return running.get(page);
    const before = last.get(page);
    if (before && now() - before.at < REPEAT_MS) return Promise.resolve(before.result);
    const promise = run(page).then((result) => {
      last.set(page, { at: now(), result });
      return result;
    }).finally(() => { running.delete(page); });
    running.set(page, promise);
    return promise;
  }

  return { open };
}

module.exports = {
  createTopupLink, trustedLink, MESSAGES, SIGN_IN_URL, PLANS_URL, TOP_UP_PAGES,
};
