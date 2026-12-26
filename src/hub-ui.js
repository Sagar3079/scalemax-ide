/**
 * Add-ons > Apps: one list of the apps a chat can use, "Connected" and "Available". They come from two
 * places: the apps of the ScaleMax key (the same connections as dashboard.scalemax.pro/connectors, so
 * one connected here is connected there) and those signed in on this computer only (src/catalog-ui.js).
 * An app both have stands in the list once; its dialog offers the other way.
 *
 * Main does the work (lib/hub-connectors.cjs, through window.scalemaxAPI.hub); this file draws the
 * list and asks. No key, token or sign-in address is kept here: a token typed into the dialog goes
 * to main once and the field is emptied. DOM by createElement / textContent only.
 */
import { CONNECTORS } from './data.js';
import { askConfirm } from './confirm-dialog.js';
import { connectorBadge } from './connector-badge.js';
import { cardState, statusLine, sameApps, notice, connectFallback, listedApps, appRank, toolsNote } from './hub-view.mjs';
import { TOKEN_ONLY_CONNECTORS, appLine, matchesWords } from './addons-view.mjs';
import { loadAddOns, onAddOns } from './addons-store.js';
import { alwaysSetting, localApps, onLocalApps, openLocalApp, setAppOpener, toolNamesSection } from './catalog-ui.js';
import { buttonNode, closeDetail, factNode, factsNode, openDetail, redraw, rowNode, sectionNode, switchNode } from './addons-rows.js';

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
  toolNames: {},
  toolsError: '',
  // id -> what is being done to that app ('connect', 'toggle', 'end').
  busy: new Map(),
  query: '',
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
  if (!state.loaded) render(app);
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
    state.toolNames = data.toolNames && typeof data.toolNames === 'object' ? data.toolNames : {};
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

// The key's list was never read and cannot be now (no internet, a server that is down): which apps are
// connected is not known, so none is called unconnected.
const unknown = () => Boolean(state.error) && !state.available && !['HUB_KEY_REFUSED', 'HUB_UNAVAILABLE'].includes(state.error.code);

function stale() {
  return !state.loaded || Date.now() - state.loadedAt > STALE_MS;
}

// ---- Drawing ---------------------------------------------------------------------------------

function renderNotice(app) {
  const box = byId('hub-notice');
  if (!box) return;
  const note = notice({ bridge: Boolean(hub()?.list), available: state.available, reason: state.reason, error: state.error, loaded: state.loaded });
  show(box, Boolean(note.text));
  box.dataset.tone = state.error ? 'warn' : '';
  const text = byId('hub-notice-text');
  if (text) text.textContent = note.text;
  const action = byId('hub-notice-action');
  if (!action) return;
  show(action, Boolean(note.action));
  action.textContent = note.action === 'retry' ? 'Try again' : 'Open Models and keys';
  action.dataset.action = note.action;
  action.onclick = () => {
    if (action.dataset.action === 'retry') void refresh(app, { force: true });
    else if (action.dataset.action === 'settings') app.showView?.('settings', 'models');
  };
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

const lineOf = (connector) => (connector.custom ? `Added by address${hostOf(connector.url) ? `: ${hostOf(connector.url)}` : ''}` : appLine(connector));
// A catalogue app with a token reconnects with a new token; everything else runs its sign-in again.
const byToken = (connector, cardIs) => cardIs === 'token' || (['attention', 'connected'].includes(cardIs) && connector.authKind === 'token' && !connector.custom);
const start = (app, connector, cardIs) => (byToken(connector, cardIs) ? openTokenDialog(app, connector) : void connect(app, connector));

/** The controls at the end of a row of the ScaleMax key. */
function controlsOf(app, connector, cardIs) {
  const busy = state.busy.get(connector.id);
  const button = (label, onClick, action = 'main') => buttonNode({
    label, onClick, key: `key:${connector.id}:${action}`, aria: `${label}: ${connector.name}`, busy: state.busy.has(connector.id),
  });
  if (cardIs === 'connected') {
    return [switchNode({
      label: `Chats may use ${connector.name}`, tip: `Chats may use ${connector.name}`, checked: connector.enabled, key: `key:${connector.id}:switch`,
      busy: state.busy.has(connector.id), onClick: () => void setEnabled(app, connector, !connector.enabled),
    })];
  }
  if (cardIs === 'pending') return [button('Cancel', () => void cancelSignIn(app, connector), 'cancel')];
  if (cardIs === 'attention') return [button(busy === 'connect' ? 'Opening…' : 'Sign in again', () => start(app, connector, cardIs))];
  return [button(busy === 'connect' ? 'Opening…' : 'Connect', () => start(app, connector, cardIs))];
}

/** A row of the ScaleMax key as the list takes it: { id, name, state, words, node() }. */
function keyApp(app, connector) {
  const cardIs = cardState(connector, state.pending);
  const status = statusLine(connector, cardIs);
  return {
    id: connector.id, name: connector.name, state: cardIs, words: [connector.name, connector.category, connector.description, appLine(connector)],
    node: () => rowNode({
      key: `key:${connector.id}`, badge: connectorBadge(connector.id, connector.name), name: connector.name,
      line: status.text || lineOf(connector), tone: status.tone, busy: state.busy.has(connector.id),
      end: controlsOf(app, connector, cardIs), onOpen: () => openKeyApp(app, connector.id),
    }),
  };
}

function localRow(app, item, { alone = true } = {}) {
  const entry = CONNECTORS.find((one) => one.id === item.id);
  return {
    id: item.id, name: item.name, state: item.state, words: [item.name, entry?.category, entry?.description, item.line],
    node: () => rowNode({
      key: `local:${item.id}`, badge: connectorBadge(item.id, item.name), name: item.name, tag: alone ? '' : 'this computer only',
      line: item.line, tone: item.tone, end: item.state === 'available' && unknown() ? [] : item.end, onOpen: () => openLocal(app, item.id),
    }),
  };
}

/** Both sources as one list: { connected, available }, each in the order it is shown. */
function appRows(app) {
  const local = localApps(app);
  const apps = listedApps(state.available ? state.connectors : [], state.pending);
  const twins = sameApps(local, apps);
  const isIn = (item) => !['available', 'token'].includes(item.state);
  // Signed in on this computer: the same app of the key waits in its dialog, not in a second row.
  const localIn = new Set(local.filter(isIn).map((item) => item.id));
  const keyIn = new Set(apps.filter((item) => item.connected).map((item) => item.id));
  const rows = [
    ...apps.filter((item) => item.connected || state.pending.includes(item.id) || !localIn.has(item.id)).map((item) => keyApp(app, item)),
    ...local.filter((item) => isIn(item) || item.state === 'token' || !twins.has(item.id)).map((item) => localRow(app, item, { alone: !keyIn.has(item.id) })),
  ];
  const connected = rows.filter((row) => ['attention', 'pending', 'connected'].includes(row.state));
  const rest = rows.filter((row) => !connected.includes(row));
  const order = { attention: 0, pending: 1, connected: 2 };
  return {
    connected: connected.sort((a, b) => order[a.state] - order[b.state] || appRank(a) - appRank(b) || a.name.localeCompare(b.name)),
    available: rest.sort((a, b) => appRank(a) - appRank(b) || a.name.localeCompare(b.name)),
  };
}

function render(app) {
  const mineList = byId('hub-mine');
  const allList = byId('hub-list');
  if (!mineList || !allList) return;
  renderNotice(app);
  const { connected, available } = appRows(app);
  const found = (rows) => rows.filter((row) => matchesWords(state.query, ...row.words));
  const mine = found(connected);
  // While the key's list is on its way the first time, the group says so: half of it would jump.
  const waiting = state.loading && !state.loaded && Boolean(hub()?.list);
  const rest = waiting && !state.query.trim() ? [] : found(available);
  // Connecting an app moves its row to the other list: the keyboard goes with it.
  const active = document.activeElement?.closest?.('#hub-mine, #hub-list') ? document.activeElement : null;
  const held = active && { key: active.dataset.key || '', row: active.closest('[data-row]')?.dataset.row || '' };
  redraw(mineList, mine.map((row) => row.node()));
  redraw(allList, rest.map((row) => row.node()));
  if (held && !document.activeElement?.closest?.('#hub-mine, #hub-list')) {
    const all = [...document.querySelectorAll('#hub-mine [data-key], #hub-list [data-key]')].filter((node) => !node.disabled);
    (all.find((node) => node.dataset.key === held.key) || all.find((node) => node.closest('[data-row]')?.dataset.row === held.row))?.focus();
  }

  show(byId('hub-mine-section'), mine.length > 0);
  show(byId('hub-loading'), waiting && !state.query.trim());
  const title = byId('hub-all-title');
  if (title) title.textContent = unknown() ? 'Apps' : 'Available';
  show(byId('hub-all-section'), rest.length > 0 || (waiting && !state.query.trim()));
  const none = Boolean(state.query.trim()) && !mine.length && !rest.length;
  show(byId('hub-empty'), none);
  const text = byId('hub-empty-text');
  if (text) text.textContent = `No app matches “${state.query.trim()}”.`;
  const tools = byId('hub-tools-note');
  if (tools) {
    tools.textContent = toolsNote(state.toolsError, state.connectors.filter((item) => item.connected && item.enabled));
    show(tools, Boolean(tools.textContent) && mine.length > 0);
  }
  show(byId('hub-more'), state.available);
}

// ---- The dialog of an app ---------------------------------------------------------------------------

const then = (run) => () => { closeDetail(); void run(); };
const twinOf = (id) => {
  const twin = CONNECTORS.find((entry) => entry.id === id && !TOKEN_ONLY_CONNECTORS.includes(entry.id));
  return twin || null;
};

/** An app of the ScaleMax key: who is signed in, its tools, and what can be done with it. */
function openKeyApp(app, id) {
  const connector = state.connectors.find((item) => item.id === id);
  if (!connector) return;
  const cardIs = cardState(connector, state.pending);
  const status = statusLine(connector, cardIs);
  const mine = connector.connected;
  const count = Number(state.toolCounts[id]) || 0;
  const facts = [];
  if (mine) facts.push(factNode('Account', connector.accountLabel || 'Signed in'));
  if (connector.custom && connector.url) facts.push(factNode('Address', connector.url));
  if (mine) facts.push(factNode('Also on', 'scalemax.pro, with the same switch'));
  if (mine && count && !state.toolNames[id]) facts.push(factNode('Tools', String(count)));
  const buttons = [];
  const twin = !mine && cardIs !== 'pending' ? twinOf(id) : null;
  if (twin) buttons.push(buttonNode({ label: 'Sign in on this computer only…', onClick: () => openLocal(app, id) }));
  if (mine || connector.custom) buttons.push(buttonNode({ label: connector.custom ? 'Remove' : 'Disconnect', kind: 'danger', onClick: then(() => endConnection(app, connector)) }));
  if (cardIs === 'pending') buttons.push(buttonNode({ label: 'Open the page again', onClick: then(() => connect(app, connector)) }));
  else if (connector.available || mine) {
    buttons.push(buttonNode({
      label: cardIs === 'connected' ? 'Change account' : cardIs === 'attention' ? 'Sign in again' : 'Connect',
      kind: mine ? 'secondary' : 'primary', onClick: then(() => start(app, connector, cardIs)),
    }));
  }
  openDetail({
    title: connector.name, line: lineOf(connector),
    parts: [
      cardIs === 'attention' ? sectionNode('Not working', status.text) : null,
      facts.length ? factsNode(facts) : null,
      mine ? null : sectionNode('Sign-in', cardIs === 'pending' ? `${status.text}.` : `${HOW[cardIs] || HOW.connect} It then works here and on scalemax.pro.`),
      cardIs === 'connected' ? alwaysSetting(app, `app:${id}`) : null,
      mine ? toolNamesSection(state.toolNames[id], count) : null,
    ],
    buttons,
  });
}
const HOW = Object.freeze({
  connect: 'Opens the app in your browser.', token: 'Uses a token you create in the app.', turn_on: 'Needs none.',
});

/** An app signed in on this computer; where the key has it too, its dialog offers that. */
function openLocal(app, id) {
  const entry = unknown() && CONNECTORS.find((one) => one.id === id);
  if (entry && localApps(app).find((item) => item.id === id)?.state === 'available') {
    openDetail({
      title: entry.name, line: appLine(entry, { local: true }),
      parts: [sectionNode('Sign-in', 'Whether it is connected could not be loaded.')],
      buttons: [buttonNode({ label: 'Try again', kind: 'primary', onClick: then(() => refresh(app, { force: true })) })],
    });
    return;
  }
  const connector = state.available ? listedApps(state.connectors).find((item) => item.id === id && !item.connected) : null;
  openLocalApp(app, id, connector ? [buttonNode({ label: 'Use on scalemax.pro too…', onClick: () => openKeyApp(app, id) })] : []);
}

/** The dialog of an app found by the search: as it is connected, else as the list offers it. */
function openAny(app, id) {
  const connected = localApps(app).some((item) => item.id === id && item.state === 'connected');
  if (!connected && state.available && listedApps(state.connectors, state.pending).some((item) => item.id === id)) openKeyApp(app, id);
  else openLocal(app, id);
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
    message: 'The server and its sign-in are removed from your ScaleMax key, here and on scalemax.pro.',
    confirmLabel: 'Remove',
    danger: true,
  } : {
    title: `Disconnect ${connector.name}?`,
    message: 'Chats stop using it, here and on scalemax.pro. ScaleMax deletes the sign-in it holds for your key.',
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
    || `Create a token in ${connector.name} and paste it here. The app then works here and on scalemax.pro.`;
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
  byId('hub-dialog-description').textContent = 'The address of the app\'s MCP server. It is added to your ScaleMax key, so it works on scalemax.pro too.';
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
  closeDialog();
  app.showToast(`${connector.name} is connected`);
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
  } else app.showToast(`${name} is connected`);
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
    render(app);
  });
  byId('hub-clear')?.addEventListener('click', () => {
    state.query = '';
    if (search) search.value = '';
    render(app);
    search?.focus();
  });
  byId('hub-add-custom')?.addEventListener('click', () => openCustomDialog(app));
  setAppOpener((id) => openAny(app, id));

  const dialog = byId('hub-dialog');
  if (dialog) {
    byId('hub-token-form')?.addEventListener('submit', (event) => { event.preventDefault(); void submitToken(app); });
    byId('hub-custom-form')?.addEventListener('submit', (event) => { event.preventDefault(); void submitCustom(app); });
    for (const id of ['hub-token-cancel', 'hub-custom-cancel']) byId(id)?.addEventListener('click', closeDialog);
    byId('hub-token-help-copy')?.addEventListener('click', () => copy(app, byId('hub-token-help-url')?.textContent, 'Link'));
    // The window never leaves the app: main opens web links in the browser (main.js window-open handler).
    byId('hub-token-help-open')?.addEventListener('click', () => {
      const link = byId('hub-token-help-url')?.textContent || '';
      if (/^https:\/\//.test(link)) window.open(link, '_blank', 'noopener,noreferrer');
    });
    // However it closes, nothing typed as a secret stays in the page.
    dialog.addEventListener('close', () => { clearSecrets(); state.tokenFor = null; });
  }

  // A sign-in on this computer, or a switch of an add-on: the same list shows it.
  onLocalApps(() => render(app));
  onAddOns(() => render(app));

  // Main says when a sign-in finished in the browser, when the key changed and when tools loaded.
  hub()?.onChanged?.(() => void refresh(app));
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail !== 'add-ons') return;
    void loadAddOns();
    void refresh(app, { force: stale() });
  });
  // Online again: what could not be loaded is asked for again.
  window.addEventListener('online', () => { if (viewActive() && state.error) void refresh(app, { force: true }); });
  // Back from the browser (a sign-in there, or a change made on the website).
  window.addEventListener('focus', () => {
    if (viewActive() && (state.pending.length > 0 || stale())) void refresh(app, { force: true });
  });

  // The list is asked for when the page is opened, not at start: nothing is sent for a page
  // nobody looks at.
  render(app);
  if (viewActive()) void refresh(app);
}
