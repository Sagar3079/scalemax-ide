/**
 * The Connectors page: the apps connected to the ScaleMax key (the same connections as
 * dashboard.scalemax.pro/connectors, so an app connected in one place is connected in the other),
 * then the connectors kept on this computer (src/catalog-ui.js still owns those cards).
 *
 * Main does the work (lib/hub-connectors.cjs, through window.scalemaxAPI.hub); this file draws
 * the list and asks. No key, token or sign-in address is kept here: a token typed into the dialog
 * goes to main once and the field is emptied. DOM by createElement / textContent only.
 */
import { CONNECTORS } from './data.js';
import { askConfirm } from './confirm-dialog.js';
import { connectorBadge } from './connector-badge.js';
import {
  ALL, CONNECTED, CUSTOM, cardState, isMine, categories, matches, statusLine, ordered, sameApps,
  notice, connectFallback, summary,
} from './hub-view.mjs';

// The list is asked for again when the page is opened or the window comes back after this long.
const STALE_MS = 15_000;
const bound = new WeakSet();

const state = {
  loaded: false,
  loading: false,
  loadedAt: 0,
  error: null,
  available: false,
  reason: '',
  connectors: [],
  pending: [],
  toolCounts: {},
  toolsError: '',
  // id -> what is being done to that app ('connect', 'toggle', 'end').
  busy: new Map(),
  query: '',
  category: ALL,
  showAllLocal: false,
  // The app the token form is for, or null (the form for a server by address has no app).
  tokenFor: null,
  request: 0,
};

function hub() {
  return window.scalemaxAPI?.hub || null;
}

function byId(id) {
  return document.getElementById(id);
}

function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function show(node, visible) {
  if (node) node.hidden = !visible;
}

function viewActive() {
  return Boolean(byId('view-connectors')?.classList.contains('active'));
}

function failure(result, fallback) {
  return result?.error?.message || fallback;
}

// ---- Loading ---------------------------------------------------------------------------------

async function refresh(app, { force = false } = {}) {
  const bridge = hub();
  if (!bridge?.list) {
    state.loaded = true;
    render(app);
    return;
  }
  const request = ++state.request;
  state.loading = true;
  renderBusy();
  let result;
  try {
    result = await bridge.list({ refresh: force });
  } catch {
    result = { ok: false, error: { code: 'HUB_ERROR', message: 'The list of apps could not be loaded.' } };
  }
  // A newer request is on its way: its answer is the one to show.
  if (request !== state.request) return;
  state.loading = false;
  state.loaded = true;
  state.loadedAt = Date.now();
  if (result?.ok && result.data) {
    const data = result.data;
    state.error = null;
    state.available = data.available === true;
    state.reason = typeof data.reason === 'string' ? data.reason : '';
    state.connectors = Array.isArray(data.connectors) ? data.connectors : [];
    state.pending = Array.isArray(data.pending) ? data.pending : [];
    state.toolCounts = data.toolCounts && typeof data.toolCounts === 'object' ? data.toolCounts : {};
    state.toolsError = typeof data.toolsError === 'string' ? data.toolsError : '';
  } else {
    state.error = { code: result?.error?.code || 'HUB_ERROR', message: failure(result, 'The list of apps could not be loaded.') };
    // A key ScaleMax refuses shows nobody's connections.
    if (state.error.code === 'HUB_KEY_REFUSED' || state.error.code === 'HUB_UNAVAILABLE') {
      state.connectors = [];
      state.pending = [];
      state.toolCounts = {};
    }
  }
  render(app);
}

function stale() {
  return !state.loaded || Date.now() - state.loadedAt > STALE_MS;
}

// ---- Drawing ---------------------------------------------------------------------------------

function renderBusy() {
  const button = byId('hub-refresh');
  if (!button) return;
  button.disabled = state.loading;
  button.textContent = state.loading ? 'Refreshing…' : 'Refresh';
}

function renderNotice(app) {
  const box = byId('hub-notice');
  if (!box) return;
  const note = notice({ bridge: Boolean(hub()?.list), available: state.available, reason: state.reason, error: state.error, loaded: state.loaded });
  show(box, Boolean(note.text));
  const text = byId('hub-notice-text');
  if (text) text.textContent = note.text;
  const action = byId('hub-notice-action');
  if (!action) return;
  show(action, Boolean(note.action));
  action.textContent = note.action === 'retry' ? 'Try again' : 'Open Assistant';
  action.dataset.action = note.action;
  action.onclick = () => {
    if (action.dataset.action === 'retry') void refresh(app, { force: true });
    else if (action.dataset.action === 'assistant') app.showView?.('assistant');
  };
}

function chip(label, value) {
  const button = el('button', 'hub-chip', label);
  button.dataset.category = value;
  button.setAttribute('aria-pressed', String(state.category === value));
  return button;
}

function renderChips() {
  const row = byId('hub-chips');
  if (!row) return;
  const names = categories(state.connectors);
  const known = [ALL, CONNECTED, ...(state.connectors.some((item) => item.custom) ? [CUSTOM] : []), ...names];
  if (!known.includes(state.category)) state.category = ALL;
  const focused = document.activeElement?.closest?.('#hub-chips') ? document.activeElement.dataset.category : null;
  row.replaceChildren(
    chip('All', ALL),
    chip('Connected', CONNECTED),
    ...(known.includes(CUSTOM) ? [chip('Added by address', CUSTOM)] : []),
    ...names.map((name) => chip(name, name)),
  );
  if (focused) [...row.children].find((node) => node.dataset.category === focused)?.focus();
}

function control(button, connector, action) {
  button.dataset.hubKey = `${connector.id}:${action}`;
  button.disabled = state.busy.has(connector.id);
  return button;
}

function endButton(app, connector) {
  const button = control(el('button', 'button danger', connector.custom ? 'Remove' : 'Disconnect'), connector, 'end');
  button.setAttribute('aria-label', `${connector.custom ? 'Remove' : 'Disconnect'} ${connector.name}`);
  button.addEventListener('click', () => void endConnection(app, connector));
  return button;
}

function actions(app, connector, cardIs) {
  const row = el('div', 'connector-actions');
  const busy = state.busy.get(connector.id);
  if (cardIs === 'connected') {
    const label = el('span', 'hub-switch');
    const toggle = control(el('button', 'switch'), connector, 'toggle');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(connector.enabled));
    toggle.setAttribute('aria-label', `Use ${connector.name} in chat`);
    toggle.append(el('span', 'switch-thumb'));
    toggle.addEventListener('click', () => void setEnabled(app, connector, !connector.enabled));
    label.append(toggle, el('span', '', connector.enabled ? 'On in chat' : 'Off'));
    row.append(label, el('span', 'hub-spacer'), endButton(app, connector));
    return row;
  }
  if (cardIs === 'pending') {
    const cancel = control(el('button', 'button secondary', 'Cancel'), connector, 'cancel');
    cancel.setAttribute('aria-label', `Stop waiting for the ${connector.name} sign-in`);
    cancel.addEventListener('click', () => void cancelSignIn(app, connector));
    const again = control(el('button', 'connector-more', 'Open the page again'), connector, 'connect');
    again.setAttribute('aria-label', `Open the ${connector.name} sign-in page again`);
    again.addEventListener('click', () => void connect(app, connector));
    row.append(cancel, again);
    return row;
  }
  if (cardIs === 'coming_soon') {
    const soon = el('button', 'button secondary', 'Coming soon');
    soon.disabled = true;
    row.append(soon);
    if (connector.custom) row.append(el('span', 'hub-spacer'), endButton(app, connector));
    return row;
  }
  // A catalog token app reconnects with a new token; everything else runs its connect step again.
  const byToken = cardIs === 'token' || (cardIs === 'attention' && connector.authKind === 'token' && !connector.custom);
  const words = cardIs === 'attention' ? ['Reconnect', 'Opening…']
    : cardIs === 'turn_on' ? ['Turn on', 'Turning on…']
      : byToken ? ['Add token', 'Add token'] : ['Connect', 'Opening…'];
  const main = control(el('button', 'button primary', busy === 'connect' ? words[1] : words[0]), connector, 'connect');
  main.setAttribute('aria-label', `${words[0]} ${connector.name}`);
  main.addEventListener('click', () => (byToken ? openTokenDialog(app, connector) : void connect(app, connector)));
  row.append(main);
  if (cardIs === 'attention' || connector.custom) row.append(el('span', 'hub-spacer'), endButton(app, connector));
  return row;
}

const STATE_WORDS = { connected: 'Connected', attention: 'Needs sign-in', pending: 'Waiting', coming_soon: 'Coming soon' };
const DOTS = { ok: 'ok', warn: 'fail', wait: 'pending' };

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function card(app, connector) {
  const cardIs = cardState(connector, state.pending);
  const node = el('article', 'connector-card hub-card');
  node.dataset.hubId = connector.id;
  node.setAttribute('aria-busy', String(state.busy.has(connector.id)));

  const head = el('div', 'hub-card-head');
  const badge = connectorBadge(connector.id, connector.name);
  const title = el('div', 'hub-card-title');
  title.append(el('strong', 'connector-name', connector.name));
  const under = connector.custom ? `Added by address${hostOf(connector.url) ? ` · ${hostOf(connector.url)}` : ''}` : connector.category;
  if (under) {
    const line = el('span', 'hub-card-category', under);
    if (connector.custom && connector.url) line.title = connector.url;
    title.append(line);
  }
  head.append(badge, title);
  if (STATE_WORDS[cardIs]) {
    const tag = el('span', 'badge hub-state', STATE_WORDS[cardIs]);
    tag.dataset.state = cardIs;
    head.append(tag);
  }

  const parts = [head];
  if (connector.description && !(connector.custom && connector.description === hostOf(connector.url))) {
    const description = el('p', 'connector-desc', connector.description);
    description.title = connector.description;
    parts.push(description);
  }
  const line = statusLine(connector, cardIs, Number(state.toolCounts[connector.id]) || 0);
  if (line.text) {
    const status = el('p', 'hub-status');
    status.dataset.tone = line.tone;
    if (DOTS[line.tone]) status.append(el('span', `status-dot ${DOTS[line.tone]}`));
    const words = el('span', '', line.text);
    words.title = line.text;
    status.append(words);
    parts.push(status);
  }
  const foot = el('div', 'connector-card-foot');
  foot.append(actions(app, connector, cardIs));
  node.append(...parts, foot);
  return node;
}

function renderLists(app) {
  const mineList = byId('hub-mine');
  const allList = byId('hub-list');
  if (!mineList || !allList) return;
  // Redrawing replaces the buttons: the focus goes to the same control, or the same card.
  const active = document.activeElement;
  const focusKey = active?.closest?.('#hub-mine, #hub-list') ? active.dataset.hubKey || `${active.closest('[data-hub-id]')?.dataset.hubId || ''}:` : '';

  const filter = { query: state.query, category: state.category, pending: state.pending };
  const shown = ordered(state.connectors, state.pending).filter((item) => matches(item, filter));
  const mine = shown.filter((item) => isMine(item, state.pending));
  const rest = shown.filter((item) => !isMine(item, state.pending));
  mineList.replaceChildren(...mine.map((item) => card(app, item)));
  allList.replaceChildren(...rest.map((item) => card(app, item)));

  show(byId('hub-mine-section'), mine.length > 0);
  // "Connected" alone hides the rest of the list, not an empty heading.
  show(byId('hub-all-section'), state.category !== CONNECTED || mine.length === 0);
  const mineTitle = byId('hub-mine-title');
  if (mineTitle) mineTitle.textContent = `Connected · ${mine.length}`;
  const allTitle = byId('hub-all-title');
  if (allTitle) {
    allTitle.textContent = state.category === CONNECTED ? 'Connected'
      : `${mine.length ? 'More apps' : 'All apps'} · ${rest.length}`;
  }
  const empty = byId('hub-empty');
  if (empty) {
    const nothing = state.category === CONNECTED ? mine.length === 0 : rest.length === 0 && mine.length === 0;
    show(empty, nothing);
    if (nothing && empty.firstChild) {
      empty.firstChild.textContent = state.category === CONNECTED && !state.query.trim()
        ? 'Nothing is connected yet. ' : 'No app matches that. ';
    }
  }
  const total = byId('hub-summary');
  if (total) {
    const filtered = state.query.trim() || state.category !== ALL;
    total.textContent = `${filtered ? `${shown.length} shown · ` : ''}${summary(state.connectors, state.pending)}`;
  }

  if (focusKey) {
    const [id] = focusKey.split(':');
    const scope = document.querySelector(`#view-connectors [data-hub-id="${CSS.escape(id)}"]`);
    const target = (focusKey.endsWith(':') ? null : document.querySelector(`#view-connectors [data-hub-key="${CSS.escape(focusKey)}"]`))
      || scope?.querySelector('button:not(:disabled)');
    target?.focus();
  }
}

/** The cards catalog-ui.js draws for the connectors kept on this computer: which of them show. */
function renderLocal() {
  const list = byId('connectors-list');
  if (!list) return;
  const same = sameApps(CONNECTORS, state.available ? state.connectors : []);
  const words = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  // A chip for one kind of app in the list above says nothing about these.
  const chipHides = state.category !== ALL && state.category !== CONNECTED;
  let repeats = 0;
  let visible = 0;
  for (const node of list.children) {
    const id = node.querySelector('[data-connector-action]')?.dataset.connectorAction;
    const entry = CONNECTORS.find((item) => item.id === id);
    const signedIn = node.dataset.localConnected === 'true';
    const repeat = Boolean(id && same.has(id) && !signedIn);
    const text = entry ? `${entry.name} ${entry.category} ${entry.description}`.toLowerCase() : node.textContent.toLowerCase();
    const found = words.every((word) => text.includes(word));
    const kept = found && !chipHides && (state.category !== CONNECTED || signedIn);
    if (kept && repeat) repeats += 1;
    const showing = kept && (!repeat || state.showAllLocal);
    if (node.hidden !== !showing) node.hidden = !showing;
    if (showing) visible += 1;
  }
  const title = byId('connectors-title');
  if (title) title.textContent = `On this computer · ${visible}`;
  const toggle = byId('hub-local-toggle');
  if (toggle) {
    show(toggle, repeats > 0);
    toggle.textContent = state.showAllLocal ? 'Hide repeats' : 'Show all';
    toggle.setAttribute('aria-pressed', String(state.showAllLocal));
  }
  const note = byId('hub-local-note');
  if (note) {
    show(note, repeats > 0 || visible === 0);
    note.textContent = repeats > 0
      ? `${repeats} app${repeats === 1 ? ' that is' : 's that are'} also in the list above ${state.showAllLocal ? (repeats === 1 ? 'is shown here too' : 'are shown here too') : (repeats === 1 ? 'is not repeated here' : 'are not repeated here')}. Signing in here stays on this computer and is not shared with the website.`
      : 'Nothing here matches.';
  }
}

function render(app) {
  renderBusy();
  renderNotice(app);
  const body = byId('hub-body');
  // The list stays up while a refresh fails (a dropped connection): the notice says so above it.
  show(body, state.available && (!state.error || state.connectors.length > 0));
  if (body && !body.hidden) {
    renderChips();
    renderLists(app);
    const tools = byId('hub-tools-note');
    if (tools) {
      show(tools, Boolean(state.toolsError));
      tools.textContent = state.toolsError ? `The tools of your connected apps could not be loaded: ${state.toolsError} They are asked for again with your next message.` : '';
    }
  }
  show(byId('hub-add-custom'), state.available);
  renderLocal();
}

// ---- Doing -----------------------------------------------------------------------------------

async function during(app, connector, what, run) {
  if (state.busy.has(connector.id)) return null;
  state.busy.set(connector.id, what);
  render(app);
  try {
    return await run();
  } catch {
    return { ok: false, error: { code: 'HUB_ERROR', message: 'The request to your connected apps failed.' } };
  } finally {
    state.busy.delete(connector.id);
    render(app);
  }
}

async function connect(app, connector) {
  const result = await during(app, connector, 'connect', () => hub().connect({ id: connector.id }));
  if (!result) return;
  if (!result.ok) {
    if (connectFallback(result.error?.code, connector) === 'token') {
      openTokenDialog(app, connector, result.error?.code === 'HUB_SIGN_IN_NOT_ALLOWED' ? failure(result, '') : '');
      return;
    }
    app.showToast(failure(result, `${connector.name} was not connected`));
    return;
  }
  app.showToast(result.data?.pending
    ? `Finish signing in to ${connector.name} in your browser`
    : `${connector.name} is connected`);
  await refresh(app, { force: true });
}

async function cancelSignIn(app, connector) {
  await during(app, connector, 'end', () => hub().cancel({ id: connector.id }));
  await refresh(app);
}

async function setEnabled(app, connector, enabled) {
  if (state.busy.has(connector.id)) return;
  // Shown at once; put back if ScaleMax says no.
  connector.enabled = enabled;
  const result = await during(app, connector, 'toggle', () => hub().setEnabled({ id: connector.id, enabled }));
  if (!result) return;
  if (!result.ok) {
    connector.enabled = !enabled;
    app.showToast(failure(result, `${connector.name} could not be switched`));
    render(app);
    return;
  }
  await refresh(app, { force: true });
}

async function endConnection(app, connector) {
  const sure = await askConfirm(connector.custom ? {
    title: `Remove ${connector.name}?`,
    message: 'The server, its sign-in and its tools are removed from your ScaleMax key: here and on the website.',
    confirmLabel: 'Remove',
    danger: true,
  } : {
    title: `Disconnect ${connector.name}?`,
    message: 'The assistant stops using it, here and on the website. ScaleMax deletes the sign-in it holds for this key.',
    note: 'You can connect it again at any time.',
    confirmLabel: 'Disconnect',
    danger: true,
  });
  if (!sure) return;
  const result = await during(app, connector, 'end', () => (connector.custom
    ? hub().removeCustom({ id: connector.id })
    : hub().disconnect({ id: connector.id })));
  if (!result) return;
  if (!result.ok) {
    app.showToast(failure(result, `${connector.name} could not be ${connector.custom ? 'removed' : 'disconnected'}`));
    return;
  }
  app.showToast(`${connector.name} ${connector.custom ? 'removed' : 'disconnected'}`);
  await refresh(app, { force: true });
}

// ---- The dialog: a token for an app, or a server by its address -------------------------------

function setStatus(id, text, warn = false) {
  const node = byId(id);
  if (!node) return;
  node.textContent = text;
  node.dataset.tone = warn ? 'warn' : '';
}

function clearSecrets() {
  for (const id of ['hub-token', 'hub-custom-token']) {
    const field = byId(id);
    if (field) field.value = '';
  }
}

function openDialog(kind) {
  const dialog = byId('hub-dialog');
  if (!dialog || typeof dialog.showModal !== 'function') return null;
  show(byId('hub-token-form'), kind === 'token');
  show(byId('hub-custom-form'), kind === 'custom');
  clearSecrets();
  setStatus('hub-token-status', '');
  setStatus('hub-custom-status', '');
  if (!dialog.open) dialog.showModal();
  return dialog;
}

function openTokenDialog(app, connector, why = '') {
  if (!openDialog('token')) { app.showToast('The token form is not available'); return; }
  state.tokenFor = connector;
  byId('hub-dialog-title').textContent = `Add a token for ${connector.name}`;
  byId('hub-dialog-description').textContent = why
    || `${connector.name} is connected with a token you create in ${connector.name} itself. It then works here and on the website.`;
  byId('hub-token-hint').textContent = connector.tokenHint || '';
  const link = /^https:\/\//.test(connector.tokenHelpUrl || '') ? connector.tokenHelpUrl : '';
  show(byId('hub-token-help'), Boolean(link));
  byId('hub-token-help-url').textContent = link;
  byId('hub-token')?.focus();
}

function openCustomDialog(app) {
  if (!openDialog('custom')) { app.showToast('The form is not available'); return; }
  state.tokenFor = null;
  byId('hub-dialog-title').textContent = 'Add an app by its address';
  byId('hub-dialog-description').textContent = 'For an app that is not in the list: give the address of its remote MCP server. It is added to your ScaleMax key, so it shows up on the website too.';
  for (const id of ['hub-custom-name', 'hub-custom-url']) {
    const field = byId(id);
    if (field) field.value = '';
  }
  byId('hub-custom-name')?.focus();
}

function closeDialog() {
  const dialog = byId('hub-dialog');
  if (dialog?.open) dialog.close();
}

function formBusy(formId, busy, label) {
  const form = byId(formId);
  if (!form) return;
  for (const node of form.querySelectorAll('button, input')) node.disabled = busy;
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.textContent = busy ? 'Checking…' : label;
}

async function submitToken(app) {
  const connector = state.tokenFor;
  const field = byId('hub-token');
  if (!connector || !field) return;
  const token = field.value.trim();
  if (!token) { setStatus('hub-token-status', 'Paste the token first.', true); field.focus(); return; }
  formBusy('hub-token-form', true, 'Connect');
  setStatus('hub-token-status', `Checking the token with ${connector.name}…`);
  let result;
  try {
    result = await hub().saveToken({ id: connector.id, token });
  } catch {
    result = { ok: false, error: { message: 'The token could not be sent.' } };
  }
  formBusy('hub-token-form', false, 'Connect');
  if (!result?.ok) {
    setStatus('hub-token-status', failure(result, `${connector.name} did not accept that token.`), true);
    field.focus();
    field.select?.();
    return;
  }
  const count = Number(result.data?.toolCount) || 0;
  closeDialog();
  app.showToast(`${connector.name} is connected${count ? ` · ${count} tool${count === 1 ? '' : 's'}` : ''}`);
  await refresh(app, { force: true });
}

async function submitCustom(app) {
  const name = (byId('hub-custom-name')?.value || '').trim();
  const url = (byId('hub-custom-url')?.value || '').trim();
  const token = (byId('hub-custom-token')?.value || '').trim();
  if (!name) { setStatus('hub-custom-status', 'Give it a name.', true); byId('hub-custom-name')?.focus(); return; }
  if (!/^https:\/\/\S+$/.test(url)) { setStatus('hub-custom-status', 'The address must start with https://.', true); byId('hub-custom-url')?.focus(); return; }
  formBusy('hub-custom-form', true, 'Add');
  setStatus('hub-custom-status', 'Connecting to the server…');
  let result;
  try {
    result = await hub().addCustom({ name, url, ...(token ? { token } : {}) });
  } catch {
    result = { ok: false, error: { message: 'The server could not be added.' } };
  }
  formBusy('hub-custom-form', false, 'Add');
  if (!result?.ok) {
    setStatus('hub-custom-status', failure(result, 'The server could not be added.'), true);
    return;
  }
  const data = result.data || {};
  closeDialog();
  if (data.pending) {
    app.showToast(`Finish signing in to ${name} in your browser${data.tokenIgnored ? ' (the token was not needed)' : ''}`);
  } else {
    const count = Number(data.toolCount) || 0;
    app.showToast(`${name} is connected${count ? ` · ${count} tool${count === 1 ? '' : 's'}` : ''}`);
  }
  state.category = ALL;
  await refresh(app, { force: true });
}

function copy(app, text, label) {
  if (!text) return;
  if (!navigator.clipboard?.writeText) { app.showToast('Clipboard is unavailable'); return; }
  navigator.clipboard.writeText(text)
    .then(() => app.showToast(`${label} copied`))
    .catch(() => app.showToast('Could not copy'));
}

// ---- Wiring ----------------------------------------------------------------------------------

export function bindHubUi(app) {
  if (!app || typeof app !== 'object' || bound.has(app)) return;
  bound.add(app);
  if (!byId('view-connectors')) return;

  const search = byId('hub-search');
  search?.addEventListener('input', () => {
    state.query = search.value;
    renderLists(app);
    renderLocal();
  });
  byId('hub-chips')?.addEventListener('click', (event) => {
    const button = event.target.closest('.hub-chip');
    if (!button) return;
    state.category = button.dataset.category || ALL;
    render(app);
  });
  byId('hub-clear')?.addEventListener('click', () => {
    state.query = '';
    state.category = ALL;
    if (search) search.value = '';
    render(app);
    search?.focus();
  });
  byId('hub-refresh')?.addEventListener('click', () => void refresh(app, { force: true }));
  byId('hub-add-custom')?.addEventListener('click', () => openCustomDialog(app));
  byId('hub-local-toggle')?.addEventListener('click', () => {
    state.showAllLocal = !state.showAllLocal;
    renderLocal();
  });

  const dialog = byId('hub-dialog');
  if (dialog) {
    byId('hub-token-form')?.addEventListener('submit', (event) => { event.preventDefault(); void submitToken(app); });
    byId('hub-custom-form')?.addEventListener('submit', (event) => { event.preventDefault(); void submitCustom(app); });
    for (const id of ['hub-dialog-close', 'hub-token-cancel', 'hub-custom-cancel']) byId(id)?.addEventListener('click', closeDialog);
    byId('hub-token-help-copy')?.addEventListener('click', () => copy(app, byId('hub-token-help-url')?.textContent, 'Link'));
    // The window never leaves the app: main opens web links in the browser (main.js window-open handler).
    byId('hub-token-help-open')?.addEventListener('click', () => {
      const link = byId('hub-token-help-url')?.textContent || '';
      if (/^https:\/\//.test(link)) window.open(link, '_blank', 'noopener,noreferrer');
    });
    // However it closes, nothing typed as a secret stays in the page.
    dialog.addEventListener('close', () => { clearSecrets(); state.tokenFor = null; });
  }

  // catalog-ui.js redraws its cards and marks the ones signed in on this computer.
  const local = byId('connectors-list');
  if (local && typeof MutationObserver === 'function') {
    new MutationObserver(() => renderLocal()).observe(local, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-local-connected'] });
  }

  // Main says when a sign-in finished in the browser, when the key changed and when tools loaded.
  hub()?.onChanged?.(() => void refresh(app));
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail === 'connectors') void refresh(app, { force: stale() });
  });
  // Back from the browser (a sign-in there, or a change made on the website).
  window.addEventListener('focus', () => {
    if (viewActive() && (state.pending.length > 0 || stale())) void refresh(app, { force: true });
  });

  // The list is asked for when the page is opened, not at start: nothing is sent for a page
  // nobody looks at.
  render(app);
  if (viewActive()) void refresh(app);
}
