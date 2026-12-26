/** ScaleMax IDE: create, edit and delete custom experts and skills. */
import { validateCustomExpert, validateCustomSkill } from './custom-catalog.js';
import { askConfirm } from './confirm-dialog.js';

const KINDS = {
  expert: {
    listKey: 'customExperts',
    validate: validateCustomExpert,
    promptLabel: 'Instructions',
    promptHint: 'Added to every message while the expert is in use.',
    placeholder: 'Act as a …',
  },
  skill: {
    listKey: 'customSkills',
    validate: validateCustomSkill,
    promptLabel: 'Instructions',
    promptHint: '{{input}} stands for the text or file it works on.',
    placeholder: 'Review {{input}} and produce …',
  },
};

const byId = (id) => document.getElementById(id);

// What was typed and not saved as the dialog closed (Escape, Cancel), by what it was for: it is there
// again when the same one is opened.
const FIELDS = ['custom-name', 'custom-role', 'custom-category', 'custom-description', 'custom-prompt'];
const unsaved = new Map();
const form = { key: '', filled: '' };
const typed = () => FIELDS.map((id) => byId(id)?.value ?? '');
function keepTyped() {
  const now = typed();
  if (form.key && JSON.stringify(now) !== form.filled) unsaved.set(form.key, now);
  else unsaved.delete(form.key);
}

function kindOf(value) {
  return value === 'skill' ? 'skill' : 'expert';
}

function setStatus(message) {
  const node = byId('custom-status');
  if (node) node.textContent = message;
}

function fillForm(kind, record) {
  const set = (id, value) => { const node = byId(id); if (node) node.value = value; };
  const config = KINDS[kind];
  set('custom-kind', kind);
  set('custom-edit-id', record?.id || '');
  set('custom-name', record?.name || '');
  set('custom-role', kind === 'expert' ? (record?.role && record.role !== 'Custom' ? record.role : '') : '');
  set('custom-category', record?.category && record.category !== 'Custom' ? record.category : '');
  set('custom-description', record?.description || '');
  set('custom-prompt', record?.prompt || '');
  const prompt = byId('custom-prompt');
  if (prompt) prompt.placeholder = config.placeholder;
  const label = byId('custom-prompt-label');
  if (label) label.textContent = config.promptLabel;
  const hint = byId('custom-prompt-hint');
  if (hint) hint.textContent = config.promptHint;
  const title = byId('custom-dialog-title');
  if (title) title.textContent = record ? `Edit ${record.name}` : (kind === 'expert' ? 'New expert' : 'New skill');
  const remove = byId('custom-delete');
  if (remove) remove.hidden = !record;
  for (const node of document.querySelectorAll('#custom-form [data-custom-field]')) {
    node.hidden = node.dataset.customField !== kind;
  }
  setStatus('');
}

export function openCustomDialog(app, kind, id = null) {
  const resolved = kindOf(kind);
  const list = app[KINDS[resolved].listKey] || [];
  const record = id ? list.find((item) => item.id === id) : null;
  if (id && !record) { app.showToast('That item no longer exists'); return; }
  const dialog = byId('custom-dialog');
  if (!dialog) return;
  fillForm(resolved, record);
  Object.assign(form, { key: `${resolved}:${id || 'new'}`, filled: JSON.stringify(typed()) });
  const before = unsaved.get(form.key);
  if (before) {
    FIELDS.forEach((field, index) => { if (byId(field)) byId(field).value = before[index]; });
    setStatus('Not saved yet.');
  }
  if (!dialog.open) dialog.showModal();
  byId('custom-name')?.focus();
}

/** What the form says. A face chosen in an earlier version stays with its expert. */
function readForm(kind, existing = null) {
  const value = (id) => byId(id)?.value ?? '';
  const input = {
    name: value('custom-name'),
    category: value('custom-category').trim() || 'Custom',
    description: value('custom-description'),
    prompt: value('custom-prompt'),
  };
  if (kind === 'expert') {
    input.role = value('custom-role').trim() || 'Custom';
    input.avatarColor = existing?.avatarColor || null;
    input.avatarAccessory = existing?.avatarAccessory || null;
  }
  return input;
}

function saveCustom(app, event) {
  event.preventDefault();
  const kind = kindOf(byId('custom-kind')?.value);
  const config = KINDS[kind];
  const editId = byId('custom-edit-id')?.value || '';
  const list = app[config.listKey] || [];
  const existing = editId ? list.find((item) => item.id === editId) : null;
  if (editId && !existing) { setStatus('That item no longer exists.'); return; }
  const validated = config.validate(readForm(kind, existing), existing ? { existingId: existing.id } : {});
  if (!validated.ok) {
    setStatus(validated.error);
    (validated.error.startsWith('Name') ? byId('custom-name') : byId('custom-prompt'))?.focus();
    return;
  }
  const record = validated.value;
  if (!existing && list.length >= 200) { setStatus('At most 200 custom items can be saved.'); return; }
  app[config.listKey] = existing
    ? list.map((item) => (item.id === existing.id ? record : item))
    : [...list, record];
  void app.persist(config.listKey);
  app.renderCustomCatalogs();
  unsaved.delete(form.key);
  form.key = '';
  byId('custom-dialog')?.close();
  app.showToast(existing ? `${record.name} updated` : `${record.name} created`);
}

/** Asks, then deletes a custom expert or skill. Resolves true when it was deleted. */
export async function deleteCustom(app, kind, id) {
  const resolved = kindOf(kind);
  const config = KINDS[resolved];
  const record = (app[config.listKey] || []).find((item) => item.id === id);
  if (!record) return false;
  const sure = await askConfirm({
    title: `Delete “${record.name}”?`,
    message: `Your custom ${resolved} is deleted from this computer.`,
    confirmLabel: `Delete ${resolved}`,
    danger: true,
  });
  if (!sure) return false;
  unsaved.delete(`${resolved}:${id}`);
  if (form.key === `${resolved}:${id}`) form.key = '';
  // Read the list again: it may have changed while the question was open.
  app[config.listKey] = (app[config.listKey] || []).filter((item) => item.id !== id);
  void app.persist(config.listKey);
  // A deleted entry must not keep shaping chat requests.
  if (resolved === 'expert' && app.settings.expertId === id) app.settings.expertId = null;
  if (resolved === 'skill' && app.settings.skillId === id) app.settings.skillId = null;
  void app.persist('settings');
  app.renderCustomCatalogs();
  app.showToast(`${record.name} deleted`);
  return true;
}

export function bindCustomCatalogUi(app) {
  const dialog = byId('custom-dialog');
  if (!dialog) return;
  byId('custom-form')?.addEventListener('submit', (event) => saveCustom(app, event));
  dialog.addEventListener('close', keepTyped);
  const close = () => { if (dialog.open) dialog.close(); };
  byId('custom-cancel')?.addEventListener('click', close);
  byId('custom-delete')?.addEventListener('click', async () => {
    const kind = kindOf(byId('custom-kind')?.value);
    const id = byId('custom-edit-id')?.value;
    if (id && await deleteCustom(app, kind, id)) close();
  });
  byId('add-expert-btn')?.addEventListener('click', () => openCustomDialog(app, 'expert'));
  byId('add-skill-btn')?.addEventListener('click', () => openCustomDialog(app, 'skill'));
}
