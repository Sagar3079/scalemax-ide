/**
 * Preferences > Skills (lib/skills.cjs finds and reads them, in main): the skills of the folder on
 * screen, the user's own, those built into ScaleMax and those of enabled plugins, per scope, each
 * with an on/off switch. A skill another one of the same name overrides says so. The window only
 * gets names, descriptions and switches, never a skill's text.
 * DOM is built with createElement and textContent only (no HTML).
 */
import { normalizeWorktree } from './sessions.mjs';

const $ = (selector) => document.querySelector(selector);

export const SCOPE_TITLES = Object.freeze({
  project: 'This project (.scalemax/skills, .claude/skills)',
  user: 'Yours, in every project (~/.scalemax/skills, ~/.claude/skills)',
  builtin: 'Built into ScaleMax',
  plugin: 'From plugins',
});
const SCOPE_ORDER = ['project', 'user', 'plugin', 'builtin'];

const state = { app: null };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}
function bridge() {
  return window.scalemaxAPI?.skills || null;
}
// The folder of the task on screen, or the open folder (a removed worktree: its project).
function folderOf(app) {
  const task = app?.currentTask?.();
  const worktree = normalizeWorktree(task?.worktree);
  if (worktree?.removed && task.folder?.path === worktree.path) return worktree.mainRoot;
  return app?.taskFolderShown?.()?.path || app?.workspace?.root || '';
}

/** "Coding only" / "Working only" for a skill offered in one mode, else ''. */
export function modeNote(skill) {
  if (skill?.mode === 'coding') return 'ScaleMax Code only';
  if (skill?.mode === 'working') return 'ScaleMax Cowork only';
  return '';
}

/** The scopes in the order the panel shows them, empty ones kept so the user sees where skills go. */
export function orderedScopes(scopes, { hasFolder = true } = {}) {
  const list = Array.isArray(scopes) ? scopes : [];
  return SCOPE_ORDER
    .map((name) => list.find((scope) => scope?.scope === name) || { scope: name, skills: [] })
    .filter((scope) => (scope.scope !== 'project' || hasFolder) && (scope.skills.length || scope.scope === 'project' || scope.scope === 'user'));
}

function switchFor(skill) {
  const button = element('button', 'switch hooks-switch');
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', String(skill.enabled !== false));
  button.setAttribute('aria-label', `Skill ${skill.name}`);
  button.dataset.skillId = skill.id;
  button.append(element('span', 'switch-thumb'));
  return button;
}

function skillRow(skill) {
  const row = element('li', 'hooks-row');
  const text = element('div', 'hooks-row-text');
  const notes = [modeNote(skill), skill.shadowed ? 'Overridden by a skill of the same name' : ''].filter(Boolean).join(' · ');
  text.append(element('span', 'hooks-item-head', `/${skill.name}`), element('span', 'status-text skills-description', skill.description || ''));
  if (notes) text.append(element('span', 'hooks-item-limit', notes));
  row.append(text, switchFor(skill));
  return row;
}

function scopeSection(scope) {
  const section = element('section', 'hooks-scope');
  section.append(element('h3', 'hooks-scope-title', SCOPE_TITLES[scope.scope] || scope.scope));
  if (!scope.skills.length) {
    section.append(element('p', 'status-text hooks-scope-status', 'No skills here yet.'));
    return section;
  }
  const list = element('ul', 'hooks-rows');
  for (const skill of scope.skills) list.append(skillRow(skill));
  section.append(list);
  return section;
}

/** Preferences > Skills. */
export async function renderSkillsPanel(app = state.app) {
  const panel = $('#skills-prefs-panel');
  const api = bridge();
  if (!panel) return;
  if (!api?.list) {
    panel.replaceChildren(element('p', 'status-text', 'Skills need the desktop app.'));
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
    panel.replaceChildren(element('p', 'status-text', result?.error?.message || 'The skills could not be read.'));
    return;
  }
  const nodes = [];
  if (!folder) nodes.push(element('p', 'status-text', 'Open a folder to see its own skills.'));
  for (const scope of orderedScopes(result.data?.scopes, { hasFolder: Boolean(folder) })) nodes.push(scopeSection(scope));
  for (const error of (Array.isArray(result.data?.errors) ? result.data.errors : []).slice(0, 10)) nodes.push(element('p', 'status-text hooks-error', error));
  panel.replaceChildren(...nodes);
}

async function onPanelClick(event) {
  const api = bridge();
  const toggle = event.target.closest?.('[data-skill-id]');
  if (!api || !toggle) return;
  const enabled = toggle.getAttribute('aria-checked') !== 'true';
  const result = await api.setEnabled({ id: toggle.dataset.skillId, enabled });
  if (!result?.ok) state.app?.showToast?.(result?.error?.message || 'That skill could not be switched');
  await renderSkillsPanel(state.app);
  // Focus stays on the same switch after the panel is drawn again.
  // (The id as a CSS string: one with a quote or bracket would otherwise throw, F3 M8.)
  document.querySelector(`[data-skill-id="${String(toggle.dataset.skillId).replace(/[\\"]/g, '\\$&').replace(/[\n\r\f]/g, ' ')}"]`)?.focus?.();
}

export function bindSkillsUi(app) {
  state.app = app;
  $('#skills-prefs-panel')?.addEventListener('click', (event) => void onPanelClick(event));
  $('#skills-prefs-refresh')?.addEventListener('click', () => void renderSkillsPanel(app));
  // Drawn again whenever Preferences opens (src/app.js switchView), by the sidebar or a shortcut.
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail === 'more') void renderSkillsPanel(app);
  });
  void renderSkillsPanel(app);
}
