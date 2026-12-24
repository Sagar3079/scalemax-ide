/**
 * Hooks in the window (lib/hooks.cjs runs them, in main):
 *   - before a message goes out in a folder whose own hooks (.scalemax/settings.json) have not been
 *     allowed in their current form, #hooks-dialog shows them and asks (reviewProjectHooks);
 *     "Not now" sends the message without them and does not ask again for those hooks this session;
 *   - Settings > Commands, Hooks lists the hooks of the folder on screen and the user's own, per scope,
 *     with a switch for each hook, and Allow / Take back for the project's.
 * The window shows what main says and sends the user's answers: main allows a project's hooks
 * only when the hash the window was shown is still the hash of the file.
 * DOM is built with createElement and textContent only (no HTML).
 */
import { normalizeWorktree } from './sessions.mjs';
import { redraw, rowNode, switchNode } from './addons-rows.js';

const $ = (selector) => document.querySelector(selector);

const SCOPE_TITLES = {
  project: 'Hooks of this folder',
  user: 'Your hooks, in every folder',
};

const state = { app: null, dismissed: new Map(), busy: false };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function bridge() {
  return window.scalemaxAPI?.hooks || null;
}
// The folder of the task on screen, or the open folder. A task whose worktree was removed shows
// the project the worktree came from: its own folder is gone.
function folderOf(app) {
  const task = app?.currentTask?.();
  const worktree = normalizeWorktree(task?.worktree);
  if (worktree?.removed && task.folder?.path === worktree.path) return worktree.mainRoot;
  return app?.taskFolderShown?.()?.path || app?.workspace?.root || '';
}

/** "PreToolUse · workspace_(write|edit)" (the matcher only for tool events that have one). */
export function hookLabel(hook) {
  const matcher = typeof hook?.matcher === 'string' && hook.matcher && hook.matcher !== '*' ? ` · ${hook.matcher}` : '';
  return `${hook?.event || 'Hook'}${matcher}`;
}

function hookRow(hook) {
  const row = element('li', 'hooks-item');
  const head = element('span', 'hooks-item-head', hookLabel(hook));
  const command = element('code', 'hooks-item-command', hook.command);
  const limit = element('span', 'hooks-item-limit', `${hook.timeout}s limit`);
  row.append(head, command, limit);
  return row;
}

// Asks about a project's hooks; resolves true when the user allows them.
function askAboutHooks(scope, folder) {
  const dialog = $('#hooks-dialog');
  if (!dialog || typeof dialog.showModal !== 'function') return Promise.resolve(false);
  $('#hooks-dialog-folder').textContent = folder?.name ? `In "${folder.name}"` : '';
  $('#hooks-dialog-list').replaceChildren(...scope.hooks.map(hookRow));
  return new Promise((resolve) => {
    const allow = $('#hooks-dialog-allow');
    const deny = $('#hooks-dialog-deny');
    let answered = false;
    const finish = (yes) => {
      if (answered) return;
      answered = true;
      allow?.removeEventListener('click', onYes);
      deny?.removeEventListener('click', onNo);
      dialog.removeEventListener('close', onNo);
      if (dialog.open) dialog.close();
      resolve(yes);
    };
    const onYes = () => finish(true);
    const onNo = () => finish(false);
    allow?.addEventListener('click', onYes);
    deny?.addEventListener('click', onNo);
    dialog.addEventListener('close', onNo);
    dialog.showModal();
    // Focus starts on "Not now": the safe choice.
    deny?.focus();
  });
}

/**
 * Before a message goes out in `folder` (src/app.js handleSend): asks about the folder's own
 * hooks when they have not been allowed in this form, unless the user said "Not now" to exactly
 * these hooks this session. Never blocks the message: hooks that are not allowed do not run.
 */
export async function reviewProjectHooks(app, folder) {
  const api = bridge();
  if (!api?.list || !api.approve || !folder || state.busy) return;
  let result;
  try {
    result = await api.list({ folder });
  } catch {
    return;
  }
  const scope = result?.ok && Array.isArray(result.data?.scopes) ? result.data.scopes.find((item) => item.scope === 'project') : null;
  if (!scope?.pending || state.dismissed.get(folder) === scope.hash) return;
  state.busy = true;
  try {
    if (await askAboutHooks(scope, result.data.folder)) {
      const answer = await api.approve({ folder, hash: scope.hash });
      app.showToast?.(answer?.ok ? 'This folder\'s hooks are allowed' : answer?.error?.message || 'The hooks were not allowed');
    } else {
      state.dismissed.set(folder, scope.hash);
      app.showToast?.('This folder\'s hooks will not run. You can allow them in Settings > Commands.');
    }
  } finally {
    state.busy = false;
  }
  void renderHooksPanel(app);
}

function hookSwitchRow(hook) {
  const toggle = switchNode({ label: `${hookLabel(hook)}: ${hook.command}`, checked: hook.enabled !== false, key: `hook:${hook.id}` });
  toggle.dataset.hookId = hook.id;
  const row = rowNode({ key: `hook:${hook.id}`, name: hookLabel(hook), line: hook.command, end: [toggle] });
  row.querySelector('.addon-line').classList.add('is-code');
  return row;
}

/** One scope: its hooks as rows; a folder's own hooks with the button that allows them or stops them. */
function scopeSection(scope, folder) {
  const section = element('section', 'addon-group');
  const head = element('div', 'addon-head');
  head.append(element('h3', 'group-head', SCOPE_TITLES[scope.scope] || scope.scope));
  if (scope.scope === 'project' && scope.hooks.length && folder) {
    const action = element('button', 'button secondary', scope.approved ? 'Stop these hooks' : 'Allow these hooks');
    action.dataset.hooksAction = scope.approved ? 'revoke' : 'approve';
    action.dataset.hash = scope.hash;
    action.dataset.key = 'hooks:project';
    head.append(action);
  }
  section.append(head);
  if (scope.scope === 'project' && scope.hooks.length && !scope.approved) section.append(element('p', 'status-text is-warn', 'They do not run until you allow them.'));
  for (const error of Array.isArray(scope.errors) ? scope.errors : []) section.append(element('p', 'status-text is-warn', error));
  const rows = element('div', 'addon-rows');
  rows.append(...(scope.hooks.length ? scope.hooks.map(hookSwitchRow) : [element('p', 'empty-state', 'None.')]));
  section.append(rows);
  return section;
}

/** Settings > Commands, Hooks: the hooks of the folder on screen and the user's own. */
export async function renderHooksPanel(app = state.app) {
  const panel = $('#hooks-panel');
  const api = bridge();
  if (!panel) return;
  if (!api?.list) {
    panel.replaceChildren(element('p', 'status-text', 'Hooks need the desktop app.'));
    return;
  }
  const folder = folderOf(app);
  let result;
  try {
    result = await api.list({ folder: folder || undefined });
  } catch {
    result = null;
  }
  if (!result?.ok) {
    panel.replaceChildren(element('p', 'status-text', result?.error?.message || 'The hooks could not be read.'));
    return;
  }
  const scopes = Array.isArray(result.data?.scopes) ? result.data.scopes : [];
  const nodes = [];
  for (const scope of scopes) if (scope.scope !== 'project' || folder) nodes.push(scopeSection(scope, folder));
  redraw(panel, nodes);
}

async function onPanelClick(event) {
  const app = state.app;
  const api = bridge();
  if (!api) return;
  const toggle = event.target.closest('[data-hook-id]');
  if (toggle) {
    const enabled = toggle.getAttribute('aria-checked') !== 'true';
    const result = await api.setEnabled({ id: toggle.dataset.hookId, enabled });
    if (!result?.ok) app?.showToast?.(result?.error?.message || 'That hook could not be switched');
    await renderHooksPanel(app);
    return;
  }
  const action = event.target.closest('[data-hooks-action]');
  if (!action) return;
  const folder = folderOf(app);
  const result = action.dataset.hooksAction === 'revoke'
    ? await api.approve({ folder, revoke: true })
    : await api.approve({ folder, hash: action.dataset.hash });
  if (!result?.ok) app?.showToast?.(result?.error?.message || 'The hooks could not be changed');
  else {
    state.dismissed.delete(folder);
    app?.showToast?.(action.dataset.hooksAction === 'revoke' ? 'This folder\'s hooks will not run' : 'This folder\'s hooks are allowed');
  }
  await renderHooksPanel(app);
}

export function bindHooksUi(app) {
  state.app = app;
  $('#hooks-panel')?.addEventListener('click', (event) => void onPanelClick(event));
  // Settings shows the hooks as they are when it is opened.
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail === 'settings') void renderHooksPanel(app);
  });
  window.addEventListener?.('focus', () => {
    if ($('#view-more')?.classList.contains('active')) void renderHooksPanel(app);
  });
  void renderHooksPanel(app);
}
