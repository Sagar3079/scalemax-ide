'use strict';

// What is left on the ScaleMax key, for the rail: "1.2M tokens left", "$4.20 left", "Unlimited".
//
//   GET https://api.scalemax.pro/v1/usage      (lib/provider.cjs usageFetch; the key never comes here)
//
// Only the figure crosses to the window. It is asked for rarely: at most once in MIN_AGE_MS
// (FRESH_MS after a top-up), however often the window wants it, and one answer serves every ask
// that comes while it is on its way.

const MIN_AGE_MS = 5 * 60_000;
const FRESH_MS = 20_000;
const REQUEST_MS = 12_000;
const MAX_ANSWER_BYTES = 256 * 1024;
const LEVELS = new Set(['ok', 'low', 'critical', 'empty', 'unlimited']);

const amount = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : null);

/** ScaleMax's usage answer as { kind: 'tokens' | 'credit' | 'unlimited', left, level }, or null when it says nothing usable. */
function balanceFrom(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const mode = answer.key?.mode;
  const said = answer.balance_status?.level;
  const level = LEVELS.has(said) ? said : 'ok';
  if (mode === 'unlimited') return { kind: 'unlimited', left: null, level: 'ok' };
  if (mode === 'token_budget') {
    if (answer.tokens?.remaining === null) return { kind: 'unlimited', left: null, level: 'ok' };
    const left = amount(answer.tokens?.remaining);
    return left === null ? null : { kind: 'tokens', left: Math.floor(left), level: left <= 0 ? 'empty' : level };
  }
  if (mode === 'credit') {
    const left = amount(answer.credits?.remaining);
    return left === null ? null : { kind: 'credit', left, level: left <= 0 ? 'empty' : level };
  }
  return null;
}

/**
 * @param {{provider: {hubAccount: Function, usageFetch: Function}, now?: () => number}} options
 */
function createBalance({ provider, now = () => Date.now() } = {}) {
  if (!provider || typeof provider.hubAccount !== 'function' || typeof provider.usageFetch !== 'function') {
    throw new TypeError('createBalance needs the provider.');
  }
  // The last answer, for the key it is about.
  let last = { key: '', at: -Infinity, balance: null };
  let running = null;

  async function ask(key) {
    let balance = null;
    try {
      const response = await provider.usageFetch({ signal: AbortSignal.timeout(REQUEST_MS) });
      const text = response.status === 200 ? await response.text() : '';
      if (text && Buffer.byteLength(text) <= MAX_ANSWER_BYTES) balance = balanceFrom(JSON.parse(text));
      // A key that is not accepted has no balance to show; any other failure keeps the last figure.
      else if (response.status !== 401 && response.status !== 403 && last.key === key) balance = last.balance;
    } catch {
      if (last.key === key) balance = last.balance;
    }
    last = { key, at: now(), balance };
    return balance;
  }

  /** The balance of the key in use, or null (no ScaleMax key, or not known). `fresh`: the user just topped up. */
  async function get({ fresh = false } = {}) {
    let account;
    try { account = provider.hubAccount(); } catch { account = null; }
    if (account?.available !== true) return null;
    const key = account.fingerprint;
    if (last.key === key && now() - last.at < (fresh ? FRESH_MS : MIN_AGE_MS)) return last.balance;
    if (running?.key === key) return running.promise;
    const entry = { key, promise: null };
    entry.promise = ask(key).finally(() => { if (running === entry) running = null; });
    running = entry;
    return entry.promise;
  }

  return { get };
}

module.exports = { createBalance, balanceFrom, MIN_AGE_MS, FRESH_MS };
