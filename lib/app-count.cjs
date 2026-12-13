'use strict';
// How many people use the app (Settings → Your data stays yours → Count this copy): once a day a
// copy tells ScaleMax that it is in use. What is sent is all of `body` below: a random number made
// here, the version, the system and the chip. No name, key, message, file or folder, and ScaleMax
// keeps no address with it (the website's lib/app-users.ts). Switched off, nothing is sent.
const { randomUUID } = require('node:crypto');

const COUNT_URL = 'https://dashboard.scalemax.pro/api/app/active';
const TIMEOUT_MS = 15_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SYSTEMS = { darwin: 'mac', win32: 'windows', linux: 'linux' };
// The website counts Indian days, so a copy that is always open is in every one of them.
const dayOf = (time) => new Date(time + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * @param {{ version: string, enabled: () => boolean, platform?: string, arch?: string, url?: string,
 *   fetchImpl?: typeof fetch, now?: () => number,
 *   store: { readAll(): object, update(change: (draft: object) => void): object } }} options
 *   store: lib/state.cjs's store; { id, day } is kept under appCount.
 */
function createAppCounter({ version, enabled, store, platform = process.platform, arch = process.arch, url = COUNT_URL, fetchImpl = fetch, now = Date.now }) {
  let busy = false;
  /** Says it, unless it was said today. Resolves to whether it was sent; never rejects. */
  async function tick() {
    const system = Object.hasOwn(SYSTEMS, platform) ? SYSTEMS[platform] : '';
    if (busy || !system || !['arm64', 'x64'].includes(arch)) return false;
    busy = true;
    try {
      if (!enabled()) return false;
      const day = dayOf(now());
      const saved = store.readAll().appCount;
      if (saved?.day === day) return false;
      const id = typeof saved?.id === 'string' && UUID_V4.test(saved.id) ? saved.id : randomUUID();
      // The number is kept first: a copy that cannot keep it would be somebody new every day.
      if (id !== saved?.id) store.update((draft) => { draft.appCount = { id, day: '' }; });
      const body = JSON.stringify({ id, version, system, arch });
      const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) return false;
      store.update((draft) => { draft.appCount = { id, day }; });
      return true;
    } catch {
      return false;
    } finally {
      busy = false;
    }
  }
  return { tick };
}

module.exports = { createAppCounter, dayOf, COUNT_URL };
