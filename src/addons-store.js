/**
 * What main says about the add-ons (lib/add-ons.cjs, through window.scalemaxAPI.addOns): which there
 * are, which are on for all chats, which come with a chat's first message, and about how many tokens
 * each adds while it is in use. One copy for the page, the apps' switches and the + menu.
 */
const state = { list: [], known: false, listeners: new Set(), request: 0, bound: false };

const bridge = () => (typeof window === 'undefined' ? null : window.scalemaxAPI?.addOns || null);
const tell = () => { for (const listener of state.listeners) listener(); };

/** Whether this window can ask main about add-ons at all. */
export const addOnsThere = () => Boolean(bridge()?.list && bridge()?.set);
/** Every add-on as main listed it last ([] until it has). */
export const addOnList = () => state.list;
/** One add-on by its id ('gmail', 'app:notion', 'mcp:files'), or null. */
export const addOnFor = (id) => state.list.find((item) => item.id === id) || null;
/** True once main has answered. */
export const addOnsKnown = () => state.known;

/** Asks main for the list. A slower, older answer never replaces a newer one. */
export async function loadAddOns() {
  if (!addOnsThere()) return state.list;
  if (!state.bound) {
    state.bound = true;
    bridge().onChanged?.(() => void loadAddOns());
  }
  const request = state.request += 1;
  let result = null;
  try { result = await bridge().list(); } catch { /* what was known stays */ }
  if (request !== state.request || !result?.ok || !Array.isArray(result.data)) return state.list;
  state.list = result.data.filter((item) => item && typeof item.id === 'string');
  state.known = true;
  tell();
  return state.list;
}

/** Switches an add-on for all chats (`on`), or lets it come with a chat's first message (`always`). Resolves to '' or what went wrong. */
export async function setAddOn(input) {
  if (!addOnsThere()) return 'Add-ons need the desktop app.';
  let result = null;
  try { result = await bridge().set(input); } catch { /* said below */ }
  await loadAddOns();
  return result?.ok ? '' : result?.error?.message || 'The add-on could not be switched.';
}

/** Runs `listener` after every answer of main; returns how to stop it. */
export function onAddOns(listener) {
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}
