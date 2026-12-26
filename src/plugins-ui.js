/**
 * Add-ons > Advanced, Plugins (lib/plugins.cjs installs and reads them, in main): a row each installed
 * plugin with a switch; open, what it holds (commands, skills, hooks, MCP servers), Update and Remove; install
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

// The plugins whose row is open, by name.
const expanded = new Set();

function actionButton(label, action, name, extra = {}) {
  const button = element('button', `button ${action === 'remove' ? 'danger' : 'secondary'}`, label);
  button.dataset.pluginAction = action;
  button.dataset.plugin = name;
  if (extra.hash) button.dataset.hash = extra.hash;
  return button;
}

function listBlock(title, lines) {
  const block = element('section', 'detail-section');
  const list = element('ul', 'code-lines');
  for (const line of lines) {
    const item = element('li');
    item.append(element('code', '', line));
    list.append(item);
  }
  block.append(element('h4', 'group-head', title), list);
  return block;
}

/** The line of a plugin's row, and whether it asks for something: { text, warn }. */
export function pluginLine(plugin) {
  if (plugin?.broken) return { text: `This plugin cannot be read: ${plugin.broken}`, warn: true };
  if (plugin?.hooks?.list?.length && !plugin.hooks.approved) return { text: 'Its hooks wait for your approval', warn: true };
  if (plugin?.mcp?.servers?.length && !plugin.mcp.approved) return { text: 'Its MCP servers wait for your approval', warn: true };
  return { text: plugin?.description || contentsSummary(plugin), warn: false };
}

function pluginSection(plugin) {
  const section = element('div', 'plugins-plugin');
  const open = expanded.has(plugin.name);
  const row = element('div', 'addon-row');
  const name = element('button', 'addon-name', plugin.name);
  name.dataset.pluginAction = 'open';
  name.dataset.plugin = plugin.name;
  name.setAttribute('aria-expanded', String(open));
  const words = pluginLine(plugin);
  const line = element('span', 'addon-line', words.text);
  if (words.warn) line.dataset.tone = 'warn';
  const end = element('span', 'addon-end');
  const toggle = element('button', 'switch');
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(plugin.enabled !== false));
  toggle.setAttribute('aria-label', `Use the plugin ${plugin.name}`);
  toggle.dataset.pluginAction = 'toggle';
  toggle.dataset.plugin = plugin.name;
  toggle.append(element('span', 'switch-thumb'));
  end.append(toggle);
  row.append(name, line, end);
  section.append(row);
  if (!open) return section;
  const details = element('div', 'mcp-details');
  details.append(element('p', 'status-text', [plugin.version ? `Version ${plugin.version}` : '', `from ${plugin.source?.label || 'unknown'}`, contentsSummary(plugin)].filter(Boolean).join(' · ')));
  if (plugin.commands?.length) details.append(listBlock('Commands', plugin.commands.map((command) => `/${command.name}${command.description ? ` · ${command.description}` : ''}`)));
  if (plugin.skills?.length) details.append(listBlock('Skills', plugin.skills));
  const actions = element('div', 'button-row');
  if (plugin.hooks?.list?.length) {
    details.append(listBlock(plugin.hooks.approved ? 'Hooks, allowed as they are' : 'Hooks, not running until you allow them', plugin.hooks.list.map(hookLine)));
    actions.append(plugin.hooks.approved
      ? actionButton('Stop the hooks', 'revoke-hooks', plugin.name)
      : actionButton('Allow these hooks…', 'approve-hooks', plugin.name, { hash: plugin.hooks.hash }));
  }
  if (plugin.mcp?.servers?.length) {
    details.append(listBlock(plugin.mcp.approved ? 'MCP servers, added to yours' : 'MCP servers, not added yet', plugin.mcp.servers.map(serverLine)));
    if (!plugin.mcp.approved) actions.append(actionButton('Add these servers…', 'add-mcp', plugin.name, { hash: plugin.mcp.hash }));
  }
  for (const error of (plugin.errors || []).slice(0, 5)) details.append(element('p', 'status-text is-warn', error));
  actions.append(actionButton('Update', 'update', plugin.name), actionButton('Remove…', 'remove', plugin.name));
  details.append(actions);
  section.append(details);
  return section;
}

function marketSection(market) {
  const section = element('div', 'plugins-market');
  const row = element('div', 'addon-row');
  const line = element('span', 'addon-line', market.error || market.url);
  if (market.error) line.dataset.tone = 'warn';
  const end = element('span', 'addon-end');
  const remove = element('button', 'button secondary', 'Remove');
  remove.dataset.marketAction = 'remove';
  remove.dataset.market = market.id;
  remove.setAttribute('aria-label', `Remove the marketplace ${market.name || market.url}`);
  end.append(remove);
  row.append(element('span', 'addon-name', market.name || 'Marketplace'), line, end);
  section.append(row);
  for (const entry of Array.isArray(market.plugins) ? market.plugins : []) {
    const item = element('div', 'addon-row is-inner');
    const last = element('span', 'addon-end');
    if (entry.installed) last.append(element('span', 'addon-state', 'Installed'));
    else {
      const install = element('button', 'button secondary', 'Install');
      install.dataset.marketAction = 'install';
      install.dataset.market = market.id;
      install.dataset.plugin = entry.name;
      install.setAttribute('aria-label', `Install ${entry.name}`);
      last.append(install);
    }
    item.append(element('span', 'addon-name', entry.name), element('span', 'addon-line', entry.description || (entry.version ? `Version ${entry.version}` : '')), last);
    section.append(item);
  }
  if (!market.error && !market.plugins?.length) section.append(element('p', 'status-text empty-state', 'It lists no plugins.'));
  return section;
}

/** Draws the installed plugins and the marketplaces. */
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
    // (Not known is not "none".)
    markets?.replaceChildren(element('p', 'status-text', 'The marketplaces could not be read.'));
    return;
  }
  const installed = Array.isArray(result.data?.plugins) ? result.data.plugins : [];
  panel.replaceChildren(...(installed.length ? installed.map(pluginSection) : [element('p', 'empty-state', 'None installed.')]));
  if (!markets) return;
  const added = Array.isArray(result.data?.marketplaces) ? result.data.marketplaces : [];
  if (!added.length) {
    markets.replaceChildren(element('p', 'empty-state', 'None added.'));
    return;
  }
  let browse;
  try { browse = await api.browse({ refresh }); } catch { browse = null; }
  const list = browse?.ok && Array.isArray(browse.data?.marketplaces) ? browse.data.marketplaces : added.map((market) => ({ ...market, plugins: [], error: browse?.error?.message || 'This marketplace could not be read.' }));
  markets.replaceChildren(...list.map(marketSection));
}

/** The address typed in a field; an empty one is said, with the cursor in it. */
function addressIn(input) {
  const url = input?.value.trim() || '';
  if (!url) {
    toast('Paste the address first');
    input?.focus();
  }
  return url;
}

// One action at a time: buttons wait while one runs.
async function busy(run) {
  if (state.busy) {
    toast('One moment. The last change is still being made.');
    return;
  }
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
      message: 'A local server runs its command on this computer with your permissions, outside the sandbox; chats can then use its tools. Add them only if you trust this plugin.',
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
  else if (!result.data?.cancelled) {
    const name = result.data?.plugin?.name;
    // Open, so what it brings, and what still waits for a yes, is seen at once.
    if (name) expanded.add(name);
    toast(`${name || 'The plugin'} is installed`);
  }
}

export function bindPluginsUi(app) {
  state.app = app;
  const api = () => bridge();
  $('#plugins-panel')?.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-plugin-action]');
    if (button?.dataset.pluginAction === 'open') {
      const name = button.dataset.plugin;
      if (!expanded.delete(name)) expanded.add(name);
      void renderPluginsPanel().then(() => restoreFocus({ pluginAction: 'open', plugin: name }));
      return;
    }
    if (button && api()) {
      const where = { ...button.dataset };
      void busy(async () => { await onPluginAction(button); await renderPluginsPanel(); restoreFocus(where, $('#plugins-git-url')); });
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
    const url = addressIn(input);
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
    const url = addressIn(input);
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
  // Drawn again whenever Add-ons opens (src/app.js switchView).
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail === 'add-ons') void renderPluginsPanel();
  });
  void renderPluginsPanel();
}
