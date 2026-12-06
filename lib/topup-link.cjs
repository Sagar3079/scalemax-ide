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

const DASHBOARD_ORIGIN = 'https://dashboard.scalemax.pro';
const LINK_PATH = '/api/user/partner-login';
const TOP_UP_PATH = '/billing';
const SIGN_IN_URL = `${DASHBOARD_ORIGIN}/login?next=${TOP_UP_PATH}`;
const PLANS_URL = `${DASHBOARD_ORIGIN}/pricing`;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const MAX_ANSWER_BYTES = 16 * 1024;
const REQUEST_MS = 12_000;
// A second click within this time reuses the page just opened instead of making another link.
const REPEAT_MS = 2500;

// What the window says after each outcome. Plain, one sentence, never a link or a key.
const MESSAGES = Object.freeze({
  signed_in: 'Top up opened in your browser. You are already signed in.',
  no_key: 'Opened ScaleMax plans in your browser. Add your ScaleMax key in Assistant and Top up signs you in by itself.',
  link_unavailable: 'Opened the sign-in page in your browser. Paste your ScaleMax key there once; this key cannot be signed in automatically.',
  key_refused: 'Opened the sign-in page in your browser. ScaleMax did not accept the saved key; check it in Assistant.',
  rate_limited: 'Opened the sign-in page in your browser. Too many sign-in links were made for this key; try Top up again later.',
  unreachable: 'Opened the sign-in page in your browser. Automatic sign-in was not available just now; paste your ScaleMax key there.',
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

/** Why no link came back, from ScaleMax's own answer: one of the MESSAGES names. */
function refusalReason(status, body) {
  const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : '';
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
  let running = null;
  let last = { at: -Infinity, result: null };

  async function show(url, outcome) {
    await openExternal(url);
    return { signedIn: outcome === 'signed_in', outcome, message: MESSAGES[outcome] };
  }

  async function run() {
    let account;
    try { account = provider.hubAccount(); } catch { account = { available: false }; }
    if (!account || account.available !== true) return show(PLANS_URL, 'no_key');
    let response;
    try {
      response = await provider.accountLinkFetch({
        body: JSON.stringify({ next: TOP_UP_PATH }),
        signal: AbortSignal.timeout(requestMs),
      });
    } catch {
      return show(SIGN_IN_URL, 'unreachable');
    }
    const body = await readAnswer(response);
    const link = response.status === 200 && body && body.ok === true ? trustedLink(body.url) : null;
    if (link) return show(link, 'signed_in');
    return show(SIGN_IN_URL, refusalReason(response.status, body));
  }

  /**
   * Opens the top-up page. Resolves to { signedIn, outcome, message }: what happened, in words the
   * window can show. Never resolves to, logs or keeps the link itself.
   */
  function open() {
    if (running) return running;
    if (last.result && now() - last.at < REPEAT_MS) return Promise.resolve(last.result);
    running = run().then((result) => {
      last = { at: now(), result };
      return result;
    }).finally(() => { running = null; });
    return running;
  }

  return { open };
}

module.exports = { createTopupLink, trustedLink, MESSAGES, SIGN_IN_URL, PLANS_URL };
