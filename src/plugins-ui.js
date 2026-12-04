/**
 * Preferences > Plugins (lib/plugins.cjs installs and reads them, in main): each installed plugin
 * with what it holds (commands, skills, hooks, MCP servers), a switch, Update and Remove; install
 * from a folder (main opens the picker), a Git address or a marketplace; marketplaces by address.
 * A plugin's hooks are allowed, and its MCP servers added, only after the user saw exactly what
 * they run (askConfirm): main checks that the hash the window was shown is still the plugin's.
 * DOM is built with createElement and textContent only (no HTML).
 */
import { askConfirm } from './confirm-dialog.js';

const $ = (selector) => document.querySelector(selector);

const state = { app: null, busy: false };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function bridge() {
  return window.scalemaxAPI?.plugins || null;
}

// ---- Focus kept across a redraw (keyboard users keep their place after a switch or Update) ----
const FOCUS_KEYS = ['pluginAction', 'plugin', 'marketAction', 'market'];
/** An attribute value as a CSS string, whatever it holds (a plugin name with a quote or bracket). */
export function cssString(value) {
  return `"${String(value).replace(/[\\"]/g, '\\$&').replace(/[\n\r\f]/g, ' ')}"`;
}
/**
 * The selectors to give the focus back after a redraw, best first: the same control, then another
 * control of the same plugin or marketplace (Allow → Revoke, a removed plugin's neighbour).
 */
export function focusSelectors(dataset) {
  const data = dataset && typeof dataset === 'object' ? dataset : {};
  const attr = (key) => `[data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}=${cssString(data[key])}]`;
  const present = FOCUS_KEYS.filter((key) => typeof data[key] === 'string' && data[key]);
  if (!present.length) return [];
  const list = [present.map(attr).join('')];
  if (data.plugin) list.push(`[data-plugin-action]${attr('plugin')}`);
  if (data.market) list.push(`[data-market-action]${attr('market')}`);
  return [...new Set(list)];
}
function restoreFocus(dataset, fallback) {
  for (const selector of focusSelectors(dataset)) {
    let node = null;
    try { node = document.querySelector(selector); } catch { node = null; }
    if (node) {
      node.focus?.();
      return;
    }
  }
  fallback?.focus?.();
}
function toast(text) {
  state.app?.showToast?.(text);
}

/**
 * Everything an MCP server runs with, as text: its command and arguments, the folder it runs in
 * and every environment value (NODE_OPTIONS and the like change what runs), or its address.
 */
export function serverLine(server) {
  if (server?.transport === 'http') return `${server.name}: ${server.url}`;
  const args = Array.isArray(server?.args) ? server.args : [];
  const env = server?.env && typeof server.env === 'object' ? Object.entries(server.env).map(([key, value]) => `${key}=${value}`) : [];
  return [
    `${server?.name}: ${[server?.command, ...args].filter(Boolean).join(' ')}`,
    server?.cwd ? `in ${server.cwd}` : '',
    env.length ? `with ${env.join(' ')}` : '',
  ].filter(Boolean).join(' · ');
}

/** "PreToolUse · workspace_write: ./check.sh" for a plugin hook. */
export function hookLine(hook) {
  const matcher = hook?.matcher && hook.matcher !== '*' ? ` · ${hook.matcher}` : '';
  return `${hook?.event}${matcher}: ${hook?.command}`;
}

/** What a plugin holds, in one line: "2 commands · 1 skill · 3 hooks · 1 MCP server". */
export function contentsSummary(plugin) {
  const count = (n, one, many) => (n ? `${n} ${n === 1 ? one : many}` : '');
  const parts = [
    count(plugin?.commands?.length || 0, 'command', 'commands'),
    count(plugin?.skills?.length || 0, 'skill', 'skills'),
    count(plugin?.hooks?.list?.length || 0, 'hook', 'hooks'),
    count(plugin?.mcp?.servers?.length || 0, 'MCP server', 'MCP servers'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Nothing to offer yet';
}

function actionButton(label, action, name, extra = {}) {
  const button = element('button', 'button secondary compact', label);
  button.dataset.pluginAction = action;
  button.dataset.plugin = name;
  if (extra.hash) button.dataset.hash = extra.hash;
  return button;
}

function listBlock(title, lines) {
  const block = element('div', 'plugins-block');
  block.append(element('span', 'hooks-item-head', title));
  const list = element('ul', 'hooks-rows');
  for (const line of lines) {
    const item = element('li', 'hooks-item');
    item.append(element('code', 'hooks-item-command', line));
    list.append(item);
  }
  block.append(list);
  return block;
}

function pluginSection(plugin) {
  const section = element('section', 'hooks-scope plugins-plugin');
  const head = element('div', 'hooks-row');
  const text = element('div', 'hooks-row-text');
  text.append(element('h3', 'hooks-scope-title', plugin.version ? `${plugin.name} ${plugin.version}` : plugin.name));
  if (plugin.description) text.append(element('span', 'status-text', plugin.description));
  text.append(element('span', 'hooks-item-limit', `${contentsSummary(plugin)} · from ${plugin.source?.label || 'unknown'}`));
  const toggle = element('button', 'switch hooks-switch');
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(plugin.enabled !== false));
  toggle.setAttribute('aria-label', `Plugin ${plugin.name}`);
  toggle.dataset.pluginAction = 'toggle';
  toggle.dataset.plugin = plugin.name;
  toggle.append(element('span', 'switch-thumb'));
  head.append(text, toggle);
  section.append(head);
  if (plugin.broken) section.append(element('p', 'status-text hooks-error', `This plugin cannot be read: ${plugin.broken}`));
  if (plugin.commands?.length) section.append(listBlock('Commands', plugin.commands.map((command) => `/${command.name}${command.description ? ` · ${command.description}` : ''}`)));
  if (plugin.skills?.length) section.append(listBlock('Skills', plugin.skills));
  const actions = element('div', 'button-row');
  if (plugin.hooks?.list?.length) {
    section.append(listBlock(plugin.hooks.approved ? 'Hooks (allowed in this form)' : 'Hooks (waiting for your approval: they do not run)', plugin.hooks.list.map(hookLine)));
    actions.append(plugin.hooks.approved
      ? actionButton('Take back the hooks', 'revoke-hooks', plugin.name)
      : actionButton('Allow these hooks…', 'approve-hooks', plugin.name, { hash: plugin.hooks.hash }));
  }
  if (plugin.mcp?.servers?.length) {
    section.append(listBlock(plugin.mcp.approved ? 'MCP servers (added to your servers)' : 'MCP servers (not added yet)', plugin.mcp.servers.map(serverLine)));
    if (!plugin.mcp.approved) actions.append(actionButton('Add these servers…', 'add-mcp', plugin.name, { hash: plugin.mcp.hash }));
  }
  for (const error of (plugin.errors || []).slice(0, 5)) section.append(element('p', 'status-text hooks-error', error));
  actions.append(actionButton('Update', 'update', plugin.name), actionButton('Remove…', 'remove', plugin.name));
  section.append(actions);
  return section;
}

function marketSection(market) {
  const section = element('section', 'hooks-scope');
  const head = element('div', 'hooks-row');
  const text = element('div', 'hooks-row-text');
  text.append(element('span', 'hooks-item-head', market.name || 'Marketplace'), element('code', 'hooks-item-command', market.url));
  const remove = element('button', 'button secondary compact', 'Remove');
  remove.dataset.marketAction = 'remove';
  remove.dataset.market = market.id;
  remove.setAttribute('aria-label', `Remove the marketplace ${market.name || market.url}`);
  head.append(text, remove);
  section.append(head);
  if (market.error) section.append(element('p', 'status-text hooks-error', market.error));
  if (Array.isArray(market.plugins) && market.plugins.length) {
    const list = element('ul', 'hooks-rows');
    for (const entry of market.plugins) {
      const row = element('li', 'hooks-row');
      const info = element('div', 'hooks-row-text');
      info.append(element('span', 'hooks-item-head', entry.version ? `${entry.name} ${entry.version}` : entry.name));
      if (entry.description) info.append(element('span', 'status-text', entry.description));
      row.append(info);
      if (entry.installed) {
        row.append(element('span', 'hooks-item-limit', 'Installed'));
      } else {
        const install = element('button', 'button secondary compact', 'Install');
        install.dataset.marketAction = 'install';
        install.dataset.market = market.id;
        install.dataset.plugin = entry.name;
        install.setAttribute('aria-label', `Install ${entry.name}`);
        row.append(install);
      }
      list.append(row);
    }
    section.append(list);
  } else if (!market.error) {
    section.append(element('p', 'status-text', 'This marketplace lists no plugins.'));
  }
  return section;
}

/** Preferences > Plugins: the installed plugins and the marketplaces. */
export async function renderPluginsPanel({ refresh = false } = {}) {
  const panel = $('#plugins-panel');
  const markets = $('#plugins-market');
  const api = bridge();
  if (!panel) return;
  if (!api?.list) {
    panel.replaceChildren(element('p', 'status-text', 'Plugins need the desktop app.'));
    markets?.replaceChildren();
    return;
  }
  let result;
  try { result = await api.list(); } catch { result = null; }
  if (!result?.ok) {
    panel.replaceChildren(element('p', 'status-text', result?.error?.message || 'The plugins could not be read.'));
  } else {
    const installed = Array.isArray(result.data?.plugins) ? result.data.plugins : [];
    panel.replaceChildren(...(installed.length ? installed.map(pluginSection) : [element('p', 'status-text', 'No plugins installed.')]));
  }
  if (!markets) return;
  const added = result?.ok && Array.isArray(result.data?.marketplaces) ? result.data.marketplaces : [];
  if (!added.length) {
    markets.replaceChildren(element('p', 'status-text', 'No marketplaces added.'));
    return;
  }
  let browse;
  try { browse = await api.browse({ refresh }); } catch { browse = null; }
  const list = browse?.ok && Array.isArray(browse.data?.marketplaces) ? browse.data.marketplaces : added.map((market) => ({ ...market, plugins: [], error: browse?.error?.message || 'This marketplace could not be read.' }));
  markets.replaceChildren(...list.map(marketSection));
}

// One action at a time: buttons wait while one runs.
async function busy(run) {
  if (state.busy) return;
  state.busy = true;
  const card = $('#plugins-card');
  card?.setAttribute('aria-busy', 'true');
  try {
    await run();
  } finally {
    state.busy = false;
    card?.removeAttribute('aria-busy');
  }
}

async function findPlugin(name) {
  const result = await bridge()?.list?.();
  return result?.ok ? (result.data?.plugins || []).find((plugin) => plugin.name === name) || null : null;
}

async function onPluginAction(button) {
  const api = bridge();
  const name = button.dataset.plugin;
  const action = button.dataset.pluginAction;
  let result = null;
  if (action === 'toggle') {
    result = await api.setEnabled({ name, enabled: button.getAttribute('aria-checked') !== 'true' });
  } else if (action === 'update') {
    toast(`Updating ${name}…`);
    result = await api.update({ name });
    if (result?.ok) toast(result.data?.mcpRemoved ? `${name} is up to date. Its MCP servers changed: add them again to use them.` : `${name} is up to date`);
  } else if (action === 'remove') {
    const yes = await askConfirm({
      title: `Remove the plugin “${name}”?`,
      message: 'Its files, its commands and skills, its hooks and the MCP servers it added are removed from ScaleMax.',
      confirmLabel: 'Remove', danger: true,
    });
    if (!yes) return;
    result = await api.remove({ name });
    if (result?.ok) toast(`${name} was removed`);
  } else if (action === 'approve-hooks') {
    const plugin = await findPlugin(name);
    if (!plugin?.hooks?.list?.length) return;
    const yes = await askConfirm({
      title: `Allow the hooks of “${name}”?`,
      message: 'These commands will run on this computer, outside the sandbox, with your permissions, at the points named. Allow them only if you trust this plugin.',
      // Every hook, in a list that scrolls: what is allowed is exactly what was shown.
      details: plugin.hooks.list.map(hookLine),
      note: 'A change to these hooks asks again.',
      confirmLabel: 'Allow these hooks', danger: true,
    });
    if (!yes) return;
    result = await api.approveHooks({ name, hash: plugin.hooks.hash });
    if (result?.ok) toast(`The hooks of ${name} are allowed`);
  } else if (action === 'revoke-hooks') {
    result = await api.approveHooks({ name, revoke: true });
    if (result?.ok) toast(`The hooks of ${name} will not run`);
  } else if (action === 'add-mcp') {
    const plugin = await findPlugin(name);
    if (!plugin?.mcp?.servers?.length) return;
    const yes = await askConfirm({
      title: `Add the MCP servers of “${name}”?`,
      message: 'A local server runs its command on this computer with your permissions, outside the sandbox; its tools are then offered to the assistant. Add them only if you trust this plugin.',
      details: plugin.mcp.servers.map(serverLine),
      note: 'They appear with your other MCP servers. A change to them in an update asks again.',
      confirmLabel: 'Add these servers', danger: true,
    });
    if (!yes) return;
    result = await api.addMcp({ name, hash: plugin.mcp.hash });
    if (result?.ok) toast(`Added ${result.data?.added || 0} MCP server${result.data?.added === 1 ? '' : 's'} from ${name}`);
  }
  if (result && !result.ok) toast(result.error?.message || 'That did not work');
}

async function onMarketAction(button) {
  const api = bridge();
  let result = null;
  if (button.dataset.marketAction === 'remove') {
    result = await api.removeMarketplace({ id: button.dataset.market });
  } else if (button.dataset.marketAction === 'install') {
    toast(`Installing ${button.dataset.plugin}…`);
    result = await api.install({ type: 'marketplace', marketplace: button.dataset.market, plugin: button.dataset.plugin });
    if (result?.ok) toast(`${button.dataset.plugin} is installed`);
  }
  if (result && !result.ok) toast(result.error?.message || 'That did not work');
}

function installResult(result) {
  if (!result) return;
  if (!result.ok) toast(result.error?.message || 'The plugin could not be installed');
  else if (!result.data?.cancelled) toast(`${result.data?.plugin?.name || 'The plugin'} is installed`);
}

export function bindPluginsUi(app) {
  state.app = app;
  const api = () => bridge();
  $('#plugins-panel')?.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-plugin-action]');
    if (button && api()) {
      const where = { ...button.dataset };
      void busy(async () => { await onPluginAction(button); await renderPluginsPanel(); restoreFocus(where, $('#plugins-refresh')); });
    }
  });
  $('#plugins-market')?.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-market-action]');
    if (button && api()) {
      const where = { ...button.dataset };
      void busy(async () => { await onMarketAction(button); await renderPluginsPanel(); restoreFocus(where, $('#plugins-market-url')); });
    }
  });
  $('#plugins-add-folder')?.addEventListener('click', () => {
    if (!api()) return;
    void busy(async () => { installResult(await api().install({ type: 'folder' })); await renderPluginsPanel(); });
  });
  $('#plugins-git-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#plugins-git-url');
    const url = input?.value.trim();
    if (!url || !api()) return;
    void busy(async () => {
      toast('Fetching the plugin…');
      const result = await api().install({ type: 'git', url });
      installResult(result);
      if (result?.ok && input) input.value = '';
      await renderPluginsPanel();
    });
  });
  $('#plugins-market-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#plugins-market-url');
    const url = input?.value.trim();
    if (!url || !api()) return;
    void busy(async () => {
      const result = await api().addMarketplace({ url });
      if (!result?.ok) toast(result?.error?.message || 'The marketplace could not be added');
      else {
        toast(`Added ${result.data?.name || 'the marketplace'} (${result.data?.plugins || 0} plugins)`);
        if (input) input.value = '';
      }
      await renderPluginsPanel();
    });
  });
  $('#plugins-refresh')?.addEventListener('click', () => void busy(() => renderPluginsPanel({ refresh: true })));
  // Drawn again whenever Preferences opens (src/app.js switchView), by the sidebar or a shortcut.
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail === 'more') void renderPluginsPanel();
  });
  void renderPluginsPanel();
}
