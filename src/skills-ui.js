/**
 * Add-ons > Skills (lib/skills.cjs finds and reads them, in main): the skills of the folder on
 * screen, the user's own, those of enabled plugins and those built into ScaleMax, a group each, with
 * an on/off switch. A skill another one of the same name overrides says so. The window only
 * gets names, descriptions and switches, never a skill's text.
 * DOM is built with createElement and textContent only (no HTML).
 */
import { normalizeWorktree } from './sessions.mjs';
import { el, focusIn, redraw, rowNode, switchNode } from './addons-rows.js';

const $ = (selector) => document.querySelector(selector);

export const SCOPE_TITLES = Object.freeze({
  project: 'In this folder',
  user: 'Yours, in every folder',
  plugin: 'From plugins',
  builtin: 'Built in',
});
const SCOPE_ORDER = ['project', 'user', 'plugin', 'builtin'];

const state = { app: null };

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

/** The scopes in the order the page shows them, those without a skill left out. */
export function orderedScopes(scopes) {
  const list = Array.isArray(scopes) ? scopes : [];
  return SCOPE_ORDER.map((name) => list.find((scope) => scope?.scope === name)).filter((scope) => scope?.skills?.length);
}

// The ones built in are named by the file ending they are for, which stays the typed command (/docx).
const BUILTIN_NAMES = Object.freeze({ docx: 'Word', pdf: 'PDF', pptx: 'PowerPoint', xlsx: 'Excel' });

/** What a skill is called in the list. */
export function skillTitle(skill, scope = '') {
  return (scope === 'builtin' && Object.hasOwn(BUILTIN_NAMES, skill.name) && BUILTIN_NAMES[skill.name]) || skill.name;
}

function skillRow(skill, scope) {
  const name = skillTitle(skill, scope);
  const toggle = switchNode({ label: `Chats may use ${name}`, tip: `Chats may use ${name}`, checked: skill.enabled !== false, key: `skill:${skill.id}` });
  toggle.dataset.skillId = skill.id;
  return rowNode({
    key: `skill:${skill.id}`, name, end: [toggle],
    line: skill.shadowed ? 'Not used: another skill has the same name' : (skill.description || '').replace(/([^.])\.$/, '$1'),
  });
}

function scopeSection(scope) {
  const section = el('section', 'addon-group');
  const rows = el('div', 'addon-rows');
  rows.append(...scope.skills.map((skill) => skillRow(skill, scope.scope)));
  section.append(el('h2', 'group-head', SCOPE_TITLES[scope.scope] || scope.scope), rows);
  return section;
}

/** Draws the skills found. */
export async function renderSkillsPanel(app = state.app) {
  const panel = $('#skills-prefs-panel');
  const api = bridge();
  if (!panel) return;
  if (!api?.list) {
    panel.replaceChildren(el('p', 'status-text', 'Skills need the desktop app.'));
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
    panel.replaceChildren(el('p', 'status-text', result?.error?.message || 'The skills could not be read.'));
    return;
  }
  const nodes = orderedScopes(result.data?.scopes).map(scopeSection);
  for (const error of (Array.isArray(result.data?.errors) ? result.data.errors : []).slice(0, 10)) nodes.push(el('p', 'status-text is-warn', error));
  redraw(panel, nodes);
}

async function onPanelClick(event) {
  const api = bridge();
  const toggle = event.target.closest?.('[data-skill-id]');
  if (!api || !toggle) return;
  const enabled = toggle.getAttribute('aria-checked') !== 'true';
  toggle.disabled = true;
  const result = await api.setEnabled({ id: toggle.dataset.skillId, enabled });
  if (!result?.ok) state.app?.showToast?.(result?.error?.message || 'That skill could not be switched');
  await renderSkillsPanel(state.app);
  // The switch waited disabled, so the redraw could not give it the focus back.
  focusIn($('#skills-prefs-panel'), toggle.dataset.key);
}

export function bindSkillsUi(app) {
  state.app = app;
  $('#skills-prefs-panel')?.addEventListener('click', (event) => void onPanelClick(event));
  // Drawn again whenever Add-ons opens (src/app.js switchView).
  document.addEventListener('scalemax:view', (event) => {
    if (event.detail === 'add-ons') void renderSkillsPanel(app);
  });
  // A skill put into its folder meanwhile is there when the window comes back.
  window.addEventListener?.('focus', () => {
    if ($('#view-connectors')?.classList.contains('active')) void renderSkillsPanel(app);
  });
  void renderSkillsPanel(app);
}
