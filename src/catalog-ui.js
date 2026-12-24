import { COMMUNITY_SKILLS, CONNECTORS } from './data.js';
import { OAUTH_SUPPORT } from './oauth-catalog.js';
import { MCP_SIGN_IN, MCP_LISTING_NAMES } from './mcp-directory.js';
import { askConfirm } from './confirm-dialog.js';
import { TOKEN_ONLY_CONNECTORS, appLine, matchesWords } from './addons-view.mjs';
import { addOnFor, addOnsThere, loadAddOns, setAddOn } from './addons-store.js';
import { buttonNode, closeDetail, factNode, factsNode, openDetail, sectionNode, settingNode, switchNode } from './addons-rows.js';
import { setServerEnabled } from './mcp-ui.js';
import { deleteTask } from './task-menu-ui.js';
import { fullTaskTitle, slugify } from './sessions.mjs';
import { saveTextFile } from './file-bridge.js';

// Entries are read through the app so user-created experts and skills are included.
const CATALOGS = [
  { selector: '#experts-grid', trigger: '.expert-use', idKey: 'expertId', entries: (app) => app.allExperts() },
  { selector: '#skills-list', trigger: '.skill-toggle', idKey: 'id', entries: (app) => app.allSkills() },
  { selector: '#community-list', trigger: '[data-detail-id]', idKey: 'detailId', entries: () => COMMUNITY_SKILLS },
];
const THEMES = ['light', 'dark', 'system'];
const boundApps = new WeakSet();

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

function preferredDark() {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function applyTheme(theme) {
  const choice = THEMES.includes(theme) ? theme : 'light';
  const resolved = choice === 'system' ? (preferredDark() ? 'dark' : 'light') : choice;
  document.documentElement.dataset.theme = resolved;
}

// Saves where the user says; the toast says where it went, with Open and Show in folder.
function downloadJson(app, filename, data) {
  return saveTextFile(app, filename, JSON.stringify(data, null, 2));
}

// The search field of Skills filters every list of that tab: the skills found (src/skills-ui.js),
// the templates, the experts and the collections.
function bindFilter(app) {
  const search = document.getElementById('catalog-search');
  const count = document.getElementById('catalog-count');
  const lists = [...CATALOGS.map((catalog) => ({ ...catalog, node: document.querySelector(catalog.selector) })), { node: document.getElementById('skills-prefs-panel') }].filter((catalog) => catalog.node);

  const apply = () => {
    const query = search?.value || '';
    let found = 0;
    for (const catalog of lists) {
      const rows = catalog.entries ? [...catalog.node.children] : [...catalog.node.querySelectorAll('.addon-row')];
      let here = 0;
      for (const node of rows) {
        // A collection has its id on the row itself.
        const trigger = catalog.trigger && (node.matches(catalog.trigger) ? node : node.querySelector(catalog.trigger));
        const entry = catalog.entries?.(app).find((item) => item.id === trigger?.dataset[catalog.idKey]);
        const visible = entry ? matchesWords(query, entry.name, entry.description, entry.category) : matchesWords(query, node.textContent);
        node.hidden = !visible;
        if (visible) here += 1;
      }
      found += here;
      // A group in which nothing is found goes with its head while one searches.
      for (const group of catalog.node.matches('#skills-prefs-panel') ? catalog.node.querySelectorAll('.addon-group') : [catalog.node.closest('.addon-group')]) {
        if (group) group.classList.toggle('is-unfound', Boolean(query.trim()) && !group.querySelector('.addon-row:not([hidden]), .skill-card:not([hidden]), .expert-card:not([hidden])'));
      }
    }
    const none = document.getElementById('catalog-empty');
    if (none) none.hidden = !query.trim() || found > 0;
    if (count) count.textContent = query.trim() ? `${found} result${found === 1 ? '' : 's'}` : '';
  };

  search?.addEventListener('input', apply);
  // The lists are drawn again with replaceChildren, so the search is applied after each time.
  for (const { node } of lists) new MutationObserver(apply).observe(node, { childList: true });
  apply();
}

function renderCommunity(app) {
  const list = document.getElementById('community-list');
  if (!list) return;
  list.replaceChildren(...COMMUNITY_SKILLS.map((entry) => {
    const card = element('div', 'expert-card');
    card.dataset.detailId = entry.id;
    const name = element('button', 'expert-name', entry.name);
    name.setAttribute('aria-haspopup', 'dialog');
    card.append(name, element('p', 'expert-desc', entry.description.replace(/\.$/, '')));
    // Reference repos publish the link as sourceUrl; accept url as well.
    const url = entry.url || entry.sourceUrl || '';
    if (url) {
      const copy = copyButton(app, url, 'Copy link');
      copy.classList.add('community-copy');
      copy.setAttribute('aria-label', `Copy the link of ${entry.name}`);
      card.append(copy);
    }
    return card;
  }));
}

function bindTheme(app) {
  const select = document.getElementById('theme-select');
  const darkQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const stored = THEMES.includes(app.settings?.theme) ? app.settings.theme : 'light';
  applyTheme(stored);
  if (select) {
    select.value = stored;
    select.addEventListener('change', () => {
      const choice = THEMES.includes(select.value) ? select.value : 'light';
      select.value = choice;
      app.settings.theme = choice;
      applyTheme(choice);
      void app.persist('settings');
    });
  }
  darkQuery?.addEventListener?.('change', () => {
    if (app.settings?.theme === 'system') applyTheme('system');
  });
}

function bindTaskActions(app) {
  document.getElementById('export-task-btn')?.addEventListener('click', () => {
    const task = app.tasks.find((item) => item.id === app.currentTaskId);
    if (!task) { app.showToast('No chat selected'); return; }
    void downloadJson(app, `${slugify(fullTaskTitle(task), 60)}.json`, task);
  });
  document.getElementById('delete-task-btn')?.addEventListener('click', async () => {
    const task = app.tasks.find((item) => item.id === app.currentTaskId);
    if (!task) { app.showToast('No chat selected'); return; }
    await deleteTask(app, task);
  });
}

function bindDataExport(app) {
  document.getElementById('export-data-btn')?.addEventListener('click', () => {
    const date = new Date().toISOString().slice(0, 10);
    void downloadJson(app, `scalemax-data-${date}.json`, {
      tasks: app.tasks,
      settings: app.settings,
      automations: app.automations,
      skillStates: app.skillStates,
      customExperts: app.customExperts,
      customSkills: app.customSkills,
    });
  });
}

// Catalog entries carry full records (a skill's instructions, a connector's setup steps, an
// expert's prompt context) that the list rows only summarise. Clicking a row opens the full record.
const DETAIL_SOURCES = [
  { selector: '#experts-grid', row: '.expert-card', kind: 'expert', entries: (app) => app.allExperts(), idFrom: (node) => node.querySelector('.expert-use')?.dataset.expertId },
  { selector: '#skills-list', row: '.skill-card', kind: 'skill', entries: (app) => app.allSkills(), idFrom: (node) => node.querySelector('.skill-toggle')?.dataset.id },
  { selector: '#community-list', row: '.expert-card', kind: 'community', entries: () => COMMUNITY_SKILLS, idFrom: (node) => node.dataset.detailId },
];

const RESOURCE_KINDS = {
  expert: { entries: (app) => app.allExperts() },
  skill: { entries: (app) => app.allSkills() },
  community: { entries: () => COMMUNITY_SKILLS },
};

function copyButton(app, value, label) {
  return buttonNode({ label, onClick: () => copyText(app, value, label.replace(/^Copy /, '').replace(/^./, (letter) => letter.toUpperCase())) });
}

const codeNode = (text) => {
  const node = element('pre', 'code-output detail-code', text);
  node.tabIndex = 0;
  return node;
};

// `kind`: 'expert', 'skill' or 'community'. The dialog is named by its title (aria-labelledby) and
// described by the entry's description (aria-describedby).
function openDetailDialog(app, kind, entry) {
  const facts = [];
  const parts = [];
  const buttons = [];
  if (kind === 'expert') {
    if (entry.role) facts.push(factNode('Role', entry.role));
    if (entry.prompt) parts.push(sectionNode('Added to your chats', codeNode(entry.prompt)));
  } else if (kind === 'skill') {
    if (entry.inputs?.length) facts.push(factNode('Works with', entry.inputs.join(', ')));
    if (entry.prompt) parts.push(sectionNode('What it tells the model', codeNode(entry.prompt)));
  } else {
    if (entry.publisher) facts.push(factNode('Publisher', entry.publisher));
    if (entry.licenseNote) facts.push(factNode('Licence', entry.licenseNote));
    const url = entry.sourceUrl || entry.url || '';
    if (url) {
      facts.push(factNode('Source', url));
      buttons.push(copyButton(app, url, 'Copy link'));
    }
  }
  openDetail({ title: entry.name, line: entry.description || '', parts: [facts.length ? factsNode(facts) : null, ...parts], buttons });
}

function bindDetails(app) {
  for (const source of DETAIL_SOURCES) {
    document.querySelector(source.selector)?.addEventListener('click', (event) => {
      if (event.target.closest('.skill-toggle, .skill-run, .expert-use, .custom-edit, .custom-delete, .community-copy')) return;
      const row = event.target.closest(source.row);
      if (!row) return;
      const id = source.idFrom(row);
      const entry = source.entries(app).find((item) => item.id === id);
      if (entry) openDetailDialog(app, source.kind, entry);
    });
  }

  document.getElementById('detail-close')?.addEventListener('click', closeDetail);
}

// ---- Connectors ----------------------------------------------------------
// Credentials live in the main process (encrypted at rest); the
// renderer only ever sees sanitized metadata, never a token or client secret.
// OAuth provider URLs and rules are owned by main (lib/oauth-catalog.cjs); the
// renderer passes a connector id and reads display details via getOAuthConfig.

let connectorCredentials = {};
let activeConnector = null;
let activeOAuthConfig = null;
// The connector whose browser sign-in is in progress; it keeps running if the dialog closes.
let oauthPendingId = null;
// MCP servers (sanitized list entries); one-click sign-ins are the ones with auth.directoryId.
let mcpServers = [];
// The connector whose one-click sign-in is in progress, and the consent page it opened (to copy
// when the browser did not come up; known shortly after the sign-in starts).
let mcpPendingId = null;
let mcpConsentUrl = null;
const CONSENT_POLL_MS = 400;
const MCP_CHANGED = 'scalemax:mcp-changed';
const NEEDS_APP = 'Connecting an app needs the desktop app';
// Connectors that can sign in through an installed CLI ({ github: { installed } }), and the
// CLI sign-in in progress ({ id, code }; code is set once the device page is open).
let cliSupport = {};
let cliPending = null;
// Gmail, Drive and Calendar: their tools are offered in chats once connected
// (lib/google-tools.cjs). `hosted`: ScaleMax's own Google app is set up, so Connect goes straight
// to Google's consent page (lib/hosted-oauth.cjs).
let googleStatus = { hosted: false, toolCounts: {} };

function googleToolCount(connectorId) {
  const counts = googleStatus.toolCounts;
  return counts && Object.hasOwn(counts, connectorId) && Number.isInteger(counts[connectorId]) ? counts[connectorId] : 0;
}

function hostedSignIn(connectorId) {
  return googleStatus.hosted && googleToolCount(connectorId) > 0 && Boolean(connectorBridge()?.startOAuth);
}

function mcpBridge() {
  return window.scalemaxAPI?.mcp || null;
}

function mcpListing(connectorId) {
  return Object.hasOwn(MCP_SIGN_IN, connectorId) ? MCP_SIGN_IN[connectorId] : null;
}

/** The signed-in MCP server that serves this connector, or null. */
function mcpServerFor(connectorId) {
  const listing = mcpListing(connectorId);
  return mcpServers.find((server) => (listing && server.auth?.directoryId === listing)
    || server.connector === connectorId) || null;
}

// Installed, or downloadable on the first Connect.
function cliAvailableFor(connectorId) {
  const support = Object.hasOwn(cliSupport, connectorId) ? cliSupport[connectorId] : null;
  return Boolean(support && (support.installed || support.installable) && connectorBridge()?.cliConnect);
}

const CLI_PHASES = {
  starting: 'Connecting…',
  downloading: 'Downloading GitHub CLI…',
  verifying: 'Verifying GitHub CLI…',
  installing: 'Installing GitHub CLI…',
  checking: 'Checking GitHub CLI login…',
  login: 'Starting GitHub CLI login…',
};

function cliPendingText(pendingState) {
  if (pendingState.code) return `Code ${pendingState.code}`;
  const base = CLI_PHASES[pendingState.phase] || 'Connecting…';
  return pendingState.phase === 'downloading' && Number.isFinite(pendingState.percent)
    ? base.replace('…', ` ${pendingState.percent}%…`) : base;
}

function toolCountText(count) {
  return `${count} tool${count === 1 ? '' : 's'}`;
}

function mcpConnectedLabel(server) {
  if (server.lastStatus === 'error') return 'Signed in, but the connection failed';
  if (server.lastStatus === 'ok') return `Connected, with ${toolCountText(server.toolCount)}`;
  return 'Signed in';
}

const LOOPBACK_LABELS = {
  yes: '',
  'localhost-only': 'Needs a localhost address',
  unknown: 'Not confirmed for desktop apps',
};

function connectorBridge() {
  return window.scalemaxAPI?.connectors || null;
}

function byId(id) {
  return document.getElementById(id);
}

function setText(id, text) {
  const node = byId(id);
  if (node) node.textContent = text;
}

function setConnectorStatus(message) {
  setText('connector-status', message);
}

function setOAuthStatus(message) {
  setText('connector-oauth-status', message);
}

function copyText(app, value, label) {
  if (!value) return;
  if (!navigator.clipboard?.writeText) { app.showToast('Clipboard is unavailable'); return; }
  navigator.clipboard.writeText(value)
    .then(() => app.showToast(`${label} copied`))
    .catch(() => app.showToast('Could not copy'));
}

/** Who is signed in, or that a token is kept. */
function connectedLabel(record) {
  if (record.identity) return record.oauth ? `Signed in as ${record.identity}` : record.identity;
  return record.oauth ? 'Signed in' : 'A token is saved';
}

// ---- The apps of this computer, as rows (src/hub-ui.js puts them beside those of the ScaleMax key) ------

// Google's three, and the add-on (lib/add-ons.cjs) that holds each one's tools.
const GOOGLE_PACKS = Object.freeze({ gmail: 'gmail', 'google-drive': 'drive', 'google-calendar': 'calendar' });
const changes = new Set();
/** Runs `listener` whenever a sign-in on this computer starts, ends or changes. */
export function onLocalApps(listener) {
  changes.add(listener);
}
/** Tells them. */
function changed() {
  for (const listener of changes) listener();
}

/** The add-on id under which chats know a local app, or ''. */
function packOf(entry, server) {
  if (server) return `mcp:${server.id}`;
  return Object.hasOwn(GOOGLE_PACKS, entry.id) ? GOOGLE_PACKS[entry.id] : '';
}

async function switchLocal(app, entry, on) {
  const server = mcpServerFor(entry.id);
  let problem = '';
  if (server) {
    const result = await setServerEnabled(server, on);
    if (!result?.ok) problem = result?.error?.message || `${entry.name} could not be switched`;
    announceMcpChange();
  } else problem = await setAddOn({ id: packOf(entry), on });
  if (problem) app.showToast(problem);
  await refreshConnectors();
}

function startLocal(app, entry) {
  if (cliAvailableFor(entry.id)) return startCliConnect(app, entry);
  if (hostedSignIn(entry.id)) return startHostedSignIn(app, entry);
  if (mcpListing(entry.id) && mcpBridge()?.signIn) return startMcpSignIn(app, entry);
  return openConnectorDialog(app, entry);
}

/**
 * One app of this computer: { id, name, state, line, tone, end, pack }.
 * state: 'pending' (a sign-in waits), 'attention', 'connected', 'token' (a token no chat uses) or
 * 'available'; `end`: the controls of its row.
 */
function localApp(app, entry) {
  const record = connectorCredentials[entry.id];
  const server = mcpServerFor(entry.id);
  const base = { id: entry.id, name: entry.name, pack: packOf(entry, server), line: appLine(entry, { local: true }), tone: '' };
  const button = (label, onClick, options = {}) => buttonNode({ label, onClick, key: `local:${entry.id}:${options.action || 'main'}`, aria: `${label}: ${entry.name}`, ...options });
  if (cliPending?.id === entry.id) {
    const code = cliPending.code;
    return {
      ...base, state: 'pending', line: code ? `Enter the code ${code} on the GitHub page in your browser` : cliPendingText(cliPending),
      end: [...(code ? [button('Copy code', () => copyText(app, code, 'Code'), { action: 'copy' })] : []),
        button('Cancel', () => void connectorBridge()?.cliCancel?.({ id: entry.id }), { action: 'cancel' })],
    };
  }
  if (oauthPendingId === entry.id) {
    return { ...base, state: 'pending', line: 'Finish signing in in your browser', end: [button('Cancel', () => void connectorBridge()?.disconnectOAuth?.({ id: entry.id, pendingOnly: true }), { action: 'cancel' })] };
  }
  if (mcpPendingId === entry.id) {
    const url = mcpConsentUrl;
    return {
      ...base, state: 'pending', line: 'Finish signing in in your browser',
      end: [...(url ? [button('Copy link', () => copyText(app, url, 'Sign-in link'), { action: 'copy', tip: 'For a browser that did not open' })] : []),
        button('Cancel', () => void cancelMcpSignIn(), { action: 'cancel' })],
    };
  }
  const toggle = (on, disabled = false) => switchNode({
    label: `Chats may use ${entry.name}`, tip: `Chats may use ${entry.name}`, checked: on, disabled, key: `local:${entry.id}:switch`,
    onClick: (event) => { event.currentTarget.setAttribute('aria-disabled', 'true'); void switchLocal(app, entry, !on); },
  });
  if (server) {
    if (server.lastStatus === 'error') {
      return { ...base, state: 'attention', line: server.lastError || 'It could not be reached', tone: 'warn', end: [button('Sign in again', () => void startMcpSignIn(app, entry))] };
    }
    return { ...base, state: 'connected', end: [toggle(server.enabled)] };
  }
  if (record?.connected && googleToolCount(entry.id) > 0) {
    if (record.lastStatus === 'error') {
      return { ...base, state: 'attention', line: record.lastError || 'The sign-in no longer works', tone: 'warn', end: [button('Sign in again', () => void startLocal(app, entry))] };
    }
    const item = addOnFor(base.pack);
    return { ...base, state: 'connected', end: [toggle(item ? item.on : true, !addOnsThere())] };
  }
  if (record?.connected) {
    const only = TOKEN_ONLY_CONNECTORS.includes(entry.id);
    return {
      ...base, state: 'token', line: only ? 'A token is saved. Chats do not use it.' : 'A token is saved. Connect to use it in chats.',
      end: [only ? button('Remove', () => void disconnectConnector(app, entry), { action: 'end' }) : button('Connect', () => void startLocal(app, entry))],
    };
  }
  // Google wants an access of the user's own first, where ScaleMax has none (the dialog says how).
  const setup = googleToolCount(entry.id) > 0 && !hostedSignIn(entry.id);
  return { ...base, line: setup ? `${base.line}. Needs setup` : base.line, state: 'available', end: [button('Connect', () => void startLocal(app, entry), { disabled: Boolean(oauthPendingId && hostedSignIn(entry.id)) })] };
}

/** The apps of this computer that offer tools to a chat, and those that still keep a token. */
export function localApps(app) {
  return CONNECTORS.filter((entry) => !TOKEN_ONLY_CONNECTORS.includes(entry.id) || connectorCredentials[entry.id]?.connected).map((entry) => localApp(app, entry));
}

/** "Ready from a chat's first message", for the dialog of an add-on; null when main does not know it. */
export function alwaysSetting(app, pack) {
  const item = pack ? addOnFor(pack) : null;
  if (!item || !addOnsThere()) return null;
  const control = switchNode({
    label: 'Ready from the first message', checked: item.always, disabled: item.on === false,
    onClick: async () => {
      control.disabled = true;
      const wanted = control.getAttribute('aria-checked') !== 'true';
      const problem = await setAddOn({ id: pack, always: wanted });
      if (problem) app.showToast(problem);
      else control.setAttribute('aria-checked', String(wanted));
      control.disabled = false;
      control.focus();
    },
  });
  return settingNode({ label: 'Ready from the first message', line: 'Costs its tokens in every new chat. Off, it comes when a chat needs it.', control });
}

/** The tools of an app by their names, as the app wrote them; null when they are not known. */
export function toolNamesSection(names, count = 0) {
  if (!names?.length) return null;
  const more = Math.max(0, count - names.length);
  return sectionNode(`Tools · ${count || names.length}`, `${names.join(', ')}${more ? ` and ${more} more` : ''}`);
}

/** The dialog of an app of this computer. `extra`: buttons of the page (src/hub-ui.js). */
export function openLocalApp(app, id, extra = []) {
  const entry = CONNECTORS.find((item) => item.id === id);
  if (!entry) return;
  const row = localApp(app, entry);
  const server = mcpServerFor(id);
  const record = connectorCredentials[id];
  const saved = Boolean(server || record?.connected);
  const facts = [];
  if (record?.connected) facts.push(factNode('Account', connectedLabel(record)));
  else if (server) facts.push(factNode('Account', 'Signed in'));
  if (saved) facts.push(factNode('Kept', 'Encrypted, on this computer only'));
  const problem = row.tone === 'warn' ? row.line : '';
  const count = server ? server.toolCount : googleToolCount(id);
  const then = (run) => () => { closeDetail(); void run(); };
  const buttons = [...extra];
  // GitHub and Google can also be reached with a token or an app registration of one's own.
  if (!mcpListing(id) && !TOKEN_ONLY_CONNECTORS.includes(id)) buttons.push(buttonNode({ label: 'More ways to sign in…', onClick: then(() => openConnectorDialog(app, entry)) }));
  if (saved && row.state !== 'token') buttons.push(buttonNode({ label: 'Test', onClick: then(() => testConnector(app, entry)) }));
  if (saved) buttons.unshift(buttonNode({ label: row.state === 'token' ? 'Remove the token' : 'Disconnect', kind: 'danger', onClick: then(() => disconnectConnector(app, entry)) }));
  if (!TOKEN_ONLY_CONNECTORS.includes(id) && row.state !== 'pending') {
    buttons.push(buttonNode({ label: row.state === 'connected' ? 'Change account' : row.state === 'attention' ? 'Sign in again' : 'Connect', kind: saved ? 'secondary' : 'primary', onClick: then(() => startLocal(app, entry)) }));
  }
  openDetail({
    title: entry.name, line: appLine(entry, { local: true }),
    parts: [
      problem ? sectionNode('Not working', problem) : null,
      facts.length ? factsNode(facts) : sectionNode('Sign-in', 'It is kept encrypted, on this computer only.'),
      row.state === 'connected' ? alwaysSetting(app, row.pack) : null,
      row.state === 'connected' ? toolNamesSection(server?.toolNames, count) : null,
    ],
    buttons,
  });
}

async function refreshConnectors() {
  const bridge = connectorBridge();
  if (bridge?.list) {
    const result = await bridge.list();
    connectorCredentials = result?.ok && result.data ? result.data : {};
  }
  const mcp = mcpBridge();
  if (mcp?.list) {
    const result = await mcp.list();
    mcpServers = result?.ok && Array.isArray(result.data) ? result.data : [];
  }
  if (bridge?.cliAvailable) {
    const result = await bridge.cliAvailable();
    cliSupport = result?.ok && result.data ? result.data : {};
  }
  const google = window.scalemaxAPI?.google;
  if (google?.status) {
    const result = await google.status();
    const data = result?.ok && result.data ? result.data : null;
    googleStatus = {
      hosted: data?.hosted === true,
      toolCounts: data?.toolCounts && typeof data.toolCounts === 'object' ? data.toolCounts : {},
    };
  }
  await loadAddOns();
  changed();
  renderConnectorCurrent();
  if (activeConnector) renderMcpSection(activeConnector);
}

// Tells the MCP view (and this one) that the server list changed.
function announceMcpChange() {
  window.dispatchEvent(new CustomEvent(MCP_CHANGED, { detail: { source: 'connectors' } }));
}

// The "currently connected" line at the top of the dialog.
function renderConnectorCurrent() {
  const node = byId('connector-current');
  if (!node) return;
  const record = activeConnector ? connectorCredentials[activeConnector.id] : null;
  const server = activeConnector ? mcpServerFor(activeConnector.id) : null;
  const parts = [];
  if (server) parts.push(`${mcpConnectedLabel(server)}${server.lastStatus === 'error' && server.lastError ? ` · ${server.lastError}` : ''}`);
  if (record?.connected) {
    parts.push(`${server ? 'Token' : 'Connected'} · ${connectedLabel(record)}${record.lastStatus === 'error' && record.lastError ? ` · ${record.lastError}` : ''}`);
  }
  node.hidden = !parts.length;
  node.textContent = parts.join('\n');
}

function setMcpStatus(message) {
  setText('connector-mcp-status', message);
}

// One-click sign-in section; the advanced options collapse underneath when it is available.
function renderMcpSection(entry) {
  const section = byId('connector-mcp-section');
  const advanced = byId('connector-advanced');
  const listing = mcpListing(entry.id);
  const available = Boolean(listing && mcpBridge()?.signIn);
  if (section) section.hidden = !available;
  setText('connector-advanced-summary', available
    ? 'Other ways to sign in'
    : 'Ways to sign in');
  // The only way there is needs no fold around it.
  const summary = byId('connector-advanced-summary');
  if (summary) summary.hidden = !available;
  if (!available) {
    if (advanced) advanced.open = true;
    return;
  }
  const server = mcpServerFor(entry.id);
  const pending = mcpPendingId === entry.id;
  const name = MCP_LISTING_NAMES[listing] || entry.name;
  setText('connector-mcp-copy', server
    ? `Signed in through ${name}'s own server. Chats can use its tools.`
    : `Opens ${name} in your browser. Once you allow access, chats can use its tools.`);
  setText('connector-mcp-start', server ? 'Sign in again' : `Sign in with ${entry.name}`);
  const start = byId('connector-mcp-start');
  if (start) start.disabled = pending;
  const cancel = byId('connector-mcp-cancel');
  if (cancel) cancel.hidden = !pending;
  const disconnect = byId('connector-mcp-disconnect');
  if (disconnect) disconnect.hidden = !server || pending;
  // While it waits: the consent page's link, for a browser that did not open.
  const link = byId('connector-mcp-link');
  if (link) link.hidden = !(pending && mcpConsentUrl);
  setText('connector-mcp-url', pending && mcpConsentUrl ? mcpConsentUrl : '');
}

/** Reads the consent page the sign-in opened (main knows it a moment after the start). */
async function pollConsentUrl(app, entry) {
  const mcp = mcpBridge();
  if (!mcp?.signInStatus || mcpPendingId !== entry.id || mcpConsentUrl) return;
  const status = await mcp.signInStatus();
  const data = status?.ok ? status.data : null;
  if (mcpPendingId !== entry.id || mcpConsentUrl || !data?.pending || data.directoryId !== mcpListing(entry.id)
    || typeof data.url !== 'string' || !data.url.startsWith('https://')) return;
  mcpConsentUrl = data.url;
  changed();
  if (activeConnector === entry) renderMcpSection(entry);
}

// Starts the browser sign-in from the card (Connect) or from the dialog.
async function startMcpSignIn(app, entry = activeConnector) {
  const mcp = mcpBridge();
  if (!mcp?.signIn || !entry || mcpPendingId === entry.id) return;
  // Starting a sign-in cancels any other one in main, so only one card waits at a time.
  mcpPendingId = entry.id;
  mcpConsentUrl = null;
  changed();
  const poll = setInterval(() => { void pollConsentUrl(app, entry); }, CONSENT_POLL_MS);
  if (activeConnector === entry) renderMcpSection(entry);
  const report = (message, toast) => {
    if (activeConnector === entry) setMcpStatus(message);
    else if (toast) app.showToast(`${entry.name}: ${message}`);
  };
  if (activeConnector === entry) {
    report('Allow access in your browser. The sign-in waits up to 5 minutes.', false);
  } else {
    app.showToast(`Finish signing in to ${entry.name} in your browser`);
  }
  try {
    const result = await mcp.signIn({ connectorId: entry.id });
    if (!result?.ok) {
      const cancelled = result?.error?.code === 'CANCELLED';
      report(cancelled ? 'Sign-in cancelled.' : (result?.error?.message || 'Sign-in failed.'), !cancelled);
      return;
    }
    const server = result.data;
    if (server.lastStatus === 'ok') {
      report(`Connected, with ${toolCountText(server.toolCount)}.`, false);
      app.showToast(`${entry.name} is connected, with ${toolCountText(server.toolCount)}`);
    } else {
      report(`Signed in, but connecting failed: ${server.lastError || 'unknown error'}`, true);
    }
  } catch (error) {
    report(error?.message || 'Sign-in failed.', true);
  } finally {
    clearInterval(poll);
    if (mcpPendingId === entry.id) {
      mcpPendingId = null;
      mcpConsentUrl = null;
    }
    await refreshConnectors();
    announceMcpChange();
  }
}

function cliConnectedMessage(entry, data) {
  const via = data.source === 'existing' ? ' with your GitHub CLI login' : '';
  if (data.mcpError) return `${entry.name} is connected${via}, but its tools could not be loaded: ${data.mcpError}`;
  return `${entry.name} is connected${via}, with ${toolCountText(data.toolCount || 0)}`;
}

// Connect through the provider's CLI: an existing login finishes at once; otherwise the device
// page opens and the card shows the one-time code until the user approves.
async function startCliConnect(app, entry) {
  const bridge = connectorBridge();
  if (!bridge?.cliConnect || cliPending) return;
  const mine = { id: entry.id, code: null, phase: 'starting', percent: null };
  cliPending = mine;
  changed();
  const fail = (result) => {
    if (result?.error?.code !== 'CANCELLED') app.showToast(`${entry.name}: ${result?.error?.message || 'sign-in failed'}`);
  };
  if (!cliSupport[entry.id]?.installed) app.showToast('Downloading the GitHub CLI from github.com…');
  // Download and login progress until the one-time code (or the connection) arrives.
  let shown = cliPendingText(mine);
  const poll = setInterval(async () => {
    if (cliPending !== mine || mine.code || !bridge.cliStatus) return;
    const progress = await bridge.cliStatus({ id: entry.id });
    if (cliPending !== mine || mine.code || !progress?.ok || progress.data.phase === 'idle') return;
    mine.phase = progress.data.phase;
    mine.percent = Number.isFinite(progress.data.percent) ? progress.data.percent : null;
    const text = cliPendingText(mine);
    if (text !== shown) {
      shown = text;
      changed();
    }
  }, 400);
  try {
    const started = await bridge.cliConnect({ id: entry.id });
    clearInterval(poll);
    if (!started?.ok) { fail(started); return; }
    if (started.data.installed) cliSupport[entry.id] = { ...cliSupport[entry.id], installed: true };
    if (started.data.status === 'connected') {
      app.showToast(cliConnectedMessage(entry, started.data));
      return;
    }
    mine.code = started.data.code;
    changed();
    app.showToast(`${started.data.installed ? 'GitHub CLI installed. ' : ''}Log in to the GitHub CLI: enter code ${mine.code} `
      + `on the GitHub page in your browser${started.data.copied ? ' (copied)' : ''}`);
    const done = await bridge.cliWait({ id: entry.id });
    if (!done?.ok) { fail(done); return; }
    app.showToast(cliConnectedMessage(entry, done.data));
  } catch (error) {
    app.showToast(`${entry.name}: ${error?.message || 'sign-in failed'}`);
  } finally {
    clearInterval(poll);
    if (cliPending === mine) cliPending = null;
    await refreshConnectors();
    announceMcpChange();
  }
}

async function cancelMcpSignIn() {
  await mcpBridge()?.cancelSignIn?.();
}

/** Removes the one-click sign-in (server entry and tokens). Returns false if it failed. */
async function removeMcpServer(app, entry) {
  const server = mcpServerFor(entry.id);
  if (!server) return true;
  const result = await mcpBridge().remove({ id: server.id });
  if (!result?.ok) { app.showToast(result?.error?.message || 'Could not disconnect'); return false; }
  return true;
}

async function disconnectMcp(app) {
  const entry = activeConnector;
  if (!entry) return;
  if (!(await removeMcpServer(app, entry))) return;
  setMcpStatus('Disconnected. The sign-in was removed from this computer.');
  await refreshConnectors();
  announceMcpChange();
}

function setOAuthPending(pending) {
  const start = byId('connector-oauth-start');
  const cancel = byId('connector-oauth-cancel');
  if (start) start.disabled = pending;
  if (cancel) cancel.hidden = !pending;
  for (const id of ['connector-client-id', 'connector-client-secret', 'connector-shop']) {
    const input = byId(id);
    if (input) input.disabled = pending;
  }
}

function renderOAuthSection(entry, config) {
  const section = byId('connector-oauth-section');
  const unavailable = byId('connector-oauth-unavailable');
  activeOAuthConfig = config?.supported ? config : null;
  if (section) section.hidden = !activeOAuthConfig || activeOAuthConfig.loopback === 'no';
  if (unavailable) {
    const blocked = Boolean(activeOAuthConfig && activeOAuthConfig.loopback === 'no');
    unavailable.hidden = !blocked;
    unavailable.textContent = blocked
      ? `${entry.name} does not allow this sign-in in a desktop app: ${activeOAuthConfig.redirectNote || 'it needs an HTTPS address to come back to.'} Use an access token below.`
      : '';
  }
  if (!activeOAuthConfig || activeOAuthConfig.loopback === 'no') return;
  const current = activeOAuthConfig;
  // Beside a one-click sign-in this one is named by its method, so the two never read the same.
  const ownApp = Boolean(mcpListing(entry.id) && mcpBridge()?.signIn) || hostedSignIn(entry.id);
  setText('connector-oauth-title', ownApp ? 'Use my own OAuth app' : `Sign in with ${entry.name}`);
  setText('connector-oauth-badge', LOOPBACK_LABELS[current.loopback] || '');
  const badge = byId('connector-oauth-badge');
  if (badge) badge.hidden = !badge.textContent;
  setText('connector-register-url', current.registerUrl || 'See the provider documentation');
  setText('connector-redirect-uri', current.redirectUri || '');
  // Google: a "Desktop app" client comes back to any port, so there is no address to add.
  const google = googleToolCount(entry.id) > 0;
  setText('connector-oauth-intro', google ? 'Google asks you to create your own access first. It takes about ten minutes and some technical steps.'
    : 'It needs an app registration of your own at the provider.');
  setText('connector-register-words', google ? 'Create an OAuth client of the type “Desktop app”:' : 'Register an OAuth app:');
  const step = byId('connector-redirect-step');
  if (step) step.hidden = google;
  const note = byId('connector-redirect-note');
  if (note) {
    note.hidden = !current.redirectNote || google;
    note.textContent = current.redirectNote || '';
  }
  const clientId = byId('connector-client-id');
  if (clientId) clientId.value = current.clientId || '';
  const secretGroup = byId('connector-client-secret-group');
  const secretNone = byId('connector-secret-none');
  const secret = byId('connector-client-secret');
  if (secretGroup) secretGroup.hidden = current.secret === 'none';
  if (secretNone) secretNone.hidden = current.secret !== 'none';
  setText('connector-secret-mode', current.secret === 'required' ? '' : 'optional');
  if (secret) {
    secret.value = '';
    secret.placeholder = current.hasSecret
      ? `Saved${current.secretStorage === 'session' ? ' until ScaleMax closes' : ''}. Leave empty to keep it.`
      : "The app's client secret";
  }
  const shopGroup = byId('connector-shop-group');
  const shop = byId('connector-shop');
  if (shopGroup) shopGroup.hidden = !current.needsShop;
  if (shop) shop.value = current.shop || '';
  const forget = byId('connector-oauth-forget');
  if (forget) forget.hidden = !current.configured;
  const record = connectorCredentials[entry.id];
  const again = record?.oauth && record.connected;
  setText('connector-oauth-start', ownApp ? (again ? 'Sign in again with my own OAuth app' : 'Sign in with my own OAuth app')
    : (again ? 'Sign in again' : `Sign in with ${entry.name}`));
}

async function openConnectorDialog(app, entry) {
  const bridge = connectorBridge();
  if (!bridge) { app.showToast(NEEDS_APP); return; }
  const dialog = byId('connector-dialog');
  if (!dialog) return;
  activeConnector = entry;
  activeOAuthConfig = null;
  setText('connector-dialog-title', `Connect ${entry.name}`);
  setText('connector-dialog-description', appLine(entry, { local: true }));
  setText('connector-token-hint', entry.auth || '');
  const token = byId('connector-token');
  if (token) token.value = '';
  setConnectorStatus('');
  const pending = oauthPendingId === entry.id;
  setOAuthStatus(pending ? 'Finish signing in in your browser.' : '');
  setOAuthPending(pending);
  renderOAuthSection(entry, null);
  renderConnectorCurrent();
  const advanced = byId('connector-advanced');
  // With one-click sign-in available the other options start collapsed, unless one is in use.
  if (advanced) advanced.open = !(mcpListing(entry.id) && mcpBridge()?.signIn) || Boolean(connectorCredentials[entry.id]?.connected) || pending;
  // For Google the token is the rarer way: folded away.
  const tokenPart = byId('connector-token-section');
  if (tokenPart) tokenPart.open = !googleToolCount(entry.id);
  setMcpStatus(mcpPendingId === entry.id ? 'Finish signing in in your browser.' : '');
  renderMcpSection(entry);
  if (!dialog.open) dialog.showModal();
  if (Object.hasOwn(OAUTH_SUPPORT, entry.id) && bridge.getOAuthConfig) {
    const result = await bridge.getOAuthConfig({ id: entry.id });
    // The user may have switched connectors while this was loading.
    if (activeConnector !== entry) return;
    if (result?.ok) renderOAuthSection(entry, result.data);
    else setOAuthStatus(result?.error?.message || 'The sign-in settings could not be loaded.');
  }
}

async function saveOAuthSettings(bridge) {
  const input = { id: activeConnector.id, clientId: byId('connector-client-id')?.value.trim() || '' };
  const secret = byId('connector-client-secret')?.value.trim() || '';
  // A blank secret keeps the stored one; clearing happens through "Forget app settings".
  if (secret && activeOAuthConfig?.secret !== 'none') input.clientSecret = secret;
  if (activeOAuthConfig?.needsShop) input.shop = byId('connector-shop')?.value.trim() || '';
  const saved = await bridge.saveOAuthConfig(input);
  if (!saved?.ok) throw new Error(saved?.error?.message || 'The sign-in settings could not be saved.');
  const secretInput = byId('connector-client-secret');
  if (secretInput) secretInput.value = '';
  renderOAuthSection(activeConnector, saved.data);
  return saved.data;
}

async function startConnectorOAuth(app, event) {
  event.preventDefault();
  const bridge = connectorBridge();
  if (!bridge?.startOAuth || !activeConnector || oauthPendingId === activeConnector.id) return;
  const entry = activeConnector;
  if (!byId('connector-client-id')?.value.trim()) { setOAuthStatus('Enter the client ID of your OAuth app.'); return; }
  oauthPendingId = entry.id;
  setOAuthPending(true);
  setOAuthStatus('Saving app settings…');
  // The dialog may be closed while the browser flow runs; results then arrive as toasts.
  const report = (message, toast) => {
    if (activeConnector === entry) setOAuthStatus(message);
    else if (toast) app.showToast(`${entry.name}: ${message}`);
  };
  try {
    await saveOAuthSettings(bridge);
    report('Finish signing in in your browser. It waits up to 5 minutes.', false);
    const result = await bridge.startOAuth({ id: entry.id });
    if (!result?.ok) {
      const cancelled = result?.error?.code === 'CANCELLED';
      report(cancelled ? 'Sign-in cancelled.' : (result?.error?.message || 'The sign-in failed.'), !cancelled);
      return;
    }
    const identity = result.data?.identity;
    report(identity ? `Signed in as ${identity}.` : 'Signed in.', false);
    app.showToast(`${entry.name} is connected`);
  } catch (error) {
    report(error?.message || 'The sign-in failed.', true);
  } finally {
    if (oauthPendingId === entry.id) oauthPendingId = null;
    if (activeConnector === entry) setOAuthPending(false);
    await refreshConnectors();
    if (activeConnector === entry) renderOAuthSection(entry, activeOAuthConfig);
  }
}

// One-click Google sign-in with ScaleMax's own app (no client ID): Google's consent page opens in
// the browser and the card shows "Waiting for browser…" until it comes back.
async function startHostedSignIn(app, entry) {
  const bridge = connectorBridge();
  if (!bridge?.startOAuth || oauthPendingId) return;
  oauthPendingId = entry.id;
  changed();
  try {
    const result = await bridge.startOAuth({ id: entry.id, hosted: true });
    if (result?.ok) app.showToast(`${entry.name} is connected`);
    else if (result?.error?.code !== 'CANCELLED') app.showToast(`${entry.name}: ${result?.error?.message || 'sign-in failed'}`);
  } catch (error) {
    app.showToast(`${entry.name}: ${error?.message || 'sign-in failed'}`);
  } finally {
    if (oauthPendingId === entry.id) oauthPendingId = null;
    await refreshConnectors();
  }
}

async function cancelConnectorOAuth() {
  const bridge = connectorBridge();
  if (!bridge?.disconnectOAuth || !activeConnector) return;
  await bridge.disconnectOAuth({ id: activeConnector.id, pendingOnly: true });
}

async function forgetConnectorOAuth(app) {
  const bridge = connectorBridge();
  const entry = activeConnector;
  if (!bridge?.disconnectOAuth || !entry) return;
  const sure = await askConfirm({
    title: `Remove the app settings for ${entry.name}?`,
    message: `The saved OAuth app settings are removed and ${entry.name} is disconnected.`,
    confirmLabel: 'Remove and disconnect',
    danger: true,
  });
  if (!sure) return;
  const result = await bridge.disconnectOAuth({ id: entry.id, forgetClient: true });
  if (!result?.ok) { setOAuthStatus(result?.error?.message || 'Could not remove the app settings.'); return; }
  setOAuthStatus('App settings removed.');
  await refreshConnectors();
  const config = await bridge.getOAuthConfig({ id: entry.id });
  if (activeConnector === entry && config?.ok) renderOAuthSection(entry, config.data);
}

async function submitConnector(app, event) {
  event.preventDefault();
  const bridge = connectorBridge();
  if (!bridge) {
    setConnectorStatus(NEEDS_APP);
    return;
  }
  if (!activeConnector) return;
  const entry = activeConnector;
  const token = byId('connector-token')?.value.trim() || '';
  if (!token) { setConnectorStatus('Enter the access token.'); return; }
  const button = byId('connector-save');
  if (button) button.disabled = true;
  setConnectorStatus('Saving…');
  try {
    const saved = await bridge.save({ id: entry.id, token });
    if (!saved?.ok) {
      setConnectorStatus(saved?.error?.message || 'Could not save the token.');
      return;
    }
    const input = byId('connector-token');
    if (input) input.value = '';
    await refreshConnectors();
    setConnectorStatus('Checking the token…');
    const result = await bridge.test({ id: entry.id });
    await refreshConnectors();
    const data = result?.data;
    if (data?.supported === false) setConnectorStatus(data.message || 'Saved. It could not be checked.');
    else if (data?.ok) setConnectorStatus('The token works.');
    else setConnectorStatus(data?.message || result?.error?.message || 'Saved, but the provider refused it.');
  } finally {
    if (button) button.disabled = false;
  }
}

async function testConnector(app, entry) {
  const bridge = connectorBridge();
  if (!bridge) { app.showToast(NEEDS_APP); return; }
  app.showToast(`Testing ${entry.name}…`);
  const server = mcpServerFor(entry.id);
  if (server) {
    const tested = await mcpBridge().test({ id: server.id });
    await refreshConnectors();
    announceMcpChange();
    app.showToast(tested?.ok
      ? `${entry.name} works, with ${toolCountText(tested.data.tools.length)}`
      : `${entry.name}: ${tested?.error?.message || 'check failed'}`);
    return;
  }
  const result = await bridge.test({ id: entry.id });
  await refreshConnectors();
  const data = result?.data;
  app.showToast(data?.ok ? `${entry.name} works`
    : data?.supported === false ? `${entry.name} could not be tested`
      : `${entry.name}: ${data?.message || result?.error?.message || 'check failed'}`);
}

// Removes every credential of the connector: the one-click sign-in and any stored token.
async function disconnectConnector(app, entry) {
  const bridge = connectorBridge();
  if (!bridge) { app.showToast(NEEDS_APP); return; }
  const hadServer = Boolean(mcpServerFor(entry.id));
  if (!(await removeMcpServer(app, entry))) return;
  if (connectorCredentials[entry.id]?.connected || !hadServer) {
    const result = await bridge.remove({ id: entry.id });
    if (!result?.ok) { app.showToast(result?.error?.message || 'Could not disconnect'); return; }
  }
  await refreshConnectors();
  if (hadServer) announceMcpChange();
  app.showToast(`${entry.name} is disconnected`);
}

function bindConnectors(app) {
  const dialog = byId('connector-dialog');
  if (dialog) {
    byId('connector-form')?.addEventListener('submit', (event) => void submitConnector(app, event));
    byId('connector-oauth-form')?.addEventListener('submit', (event) => void startConnectorOAuth(app, event));
    byId('connector-oauth-cancel')?.addEventListener('click', () => void cancelConnectorOAuth());
    byId('connector-oauth-forget')?.addEventListener('click', () => void forgetConnectorOAuth(app));
    byId('connector-mcp-start')?.addEventListener('click', () => void startMcpSignIn(app, activeConnector));
    byId('connector-mcp-cancel')?.addEventListener('click', () => void cancelMcpSignIn());
    byId('connector-mcp-disconnect')?.addEventListener('click', () => void disconnectMcp(app));
    byId('connector-mcp-url-copy')?.addEventListener('click', () => copyText(app, mcpConsentUrl, 'Sign-in link'));
    byId('connector-register-copy')?.addEventListener('click', () => copyText(app, activeOAuthConfig?.registerUrl, 'Link'));
    byId('connector-redirect-copy')?.addEventListener('click', () => copyText(app, activeOAuthConfig?.redirectUri, 'Redirect URI'));
    // Closing the dialog leaves a browser sign-in running; "Cancel sign-in" stops it.
    const close = () => { if (dialog.open) dialog.close(); };
    byId('connector-dialog-close')?.addEventListener('click', close);
    dialog.addEventListener('close', () => { activeConnector = null; });
  }
  // Servers added or removed in the MCP view change what the connector cards show.
  window.addEventListener(MCP_CHANGED, (event) => {
    if (event.detail?.source !== 'connectors') void refreshConnectors();
  });
  void refreshConnectors();
}


let openApp = null;
/** Who opens an app found by the search (src/hub-ui.js: it may be one of the ScaleMax key). */
export function setAppOpener(opener) {
  openApp = opener;
}

export function openResourceDetail(app, kind, id) {
  if (kind === 'connector' && CONNECTORS.some((item) => item.id === id)) {
    if (openApp) openApp(id);
    else openLocalApp(app, id);
    return;
  }
  const source = Object.hasOwn(RESOURCE_KINDS, kind) ? RESOURCE_KINDS[kind] : null;
  const entry = source?.entries(app).find((item) => item.id === id);
  if (!source || !entry) { app.showToast('No details available'); return; }
  openDetailDialog(app, kind, entry);
}

export function bindCatalogUi(app) {
  if (!app || typeof app !== 'object' || boundApps.has(app)) return;
  boundApps.add(app);
  bindFilter(app);
  renderCommunity(app);
  bindTheme(app);
  bindTaskActions(app);
  bindDataExport(app);
  bindDetails(app);
  bindConnectors(app);
}
