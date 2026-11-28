// Linux: what a sandboxed command may have made that runs code outside the sandbox (main's
// lib/sandbox-guard.cjs through the bridge's `sandboxGuard`). Each item is shown at once above the
// message box, with the two choices: Trust it, or Set aside. When the folder could not be checked
// (or its record was lost), the choices are Search again and Trust this folder as it is. Until
// then ScaleMax runs no Git and no hooks in that folder.

const $ = (selector) => document.querySelector(selector);
const state = { list: [], busy: false, message: '' };

function bridge() {
  return window.scalemaxAPI?.sandboxGuard || null;
}

function folderName(root) {
  return String(root || '').split(/[\\/]/).filter(Boolean).pop() || root;
}

/** The sentence for one item of the guard's list. */
export function guardItemText(item) {
  const where = `"${folderName(item?.root)}"`;
  if (item?.kind === 'incomplete') return `ScaleMax could not finish checking ${where} for Git folders a sandboxed command may have made (too many folders, or too slow), so it runs no Git or hooks there until you choose. Search again, for example after removing folders the commands made, or trust this folder as it is.`;
  if (item?.kind === 'decide') return `ScaleMax lost its record of the Git folders in ${where} from before sandboxed commands ran there, so it runs no Git or hooks there until you choose. Trust this folder as it is if nothing in it is unexpected.`;
  if (item?.kind === 'pending') return `${item.relative} in ${where} is new or changed, with Git work in progress. ScaleMax looks again shortly and runs no Git or hooks there meanwhile.`;
  return `${item?.relative} in ${where} appeared or changed while ${item?.source || 'a sandboxed command'} ran. It could run code outside the sandbox, so ScaleMax runs no Git or hooks there until you choose.`;
}

function button(label, disabled, onClick, title = '') {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'button secondary compact';
  element.textContent = label;
  element.disabled = disabled;
  if (title) element.title = title;
  element.addEventListener('click', onClick);
  return element;
}

function render() {
  const box = $('#guard-notice');
  if (!box) return;
  box.replaceChildren();
  box.hidden = state.list.length === 0;
  for (const item of state.list.slice(0, 6)) {
    const row = document.createElement('div');
    row.className = 'guard-notice-row';
    const text = document.createElement('span');
    text.className = 'guard-notice-text';
    text.textContent = guardItemText(item);
    row.append(text);
    if (item.kind === 'untrusted') {
      const trust = document.createElement('button');
      trust.type = 'button';
      trust.className = 'button secondary compact';
      trust.textContent = 'Trust it';
      trust.disabled = state.busy;
      trust.addEventListener('click', () => void act('trust', item));
      const aside = document.createElement('button');
      aside.type = 'button';
      aside.className = 'button secondary compact';
      aside.textContent = 'Set aside';
      aside.disabled = state.busy || !item.canSetAside;
      if (!item.canSetAside) aside.title = 'Stop the sandboxed commands of this folder first.';
      aside.addEventListener('click', () => void act('setAside', item));
      row.append(trust, aside);
    } else if (item.kind === 'incomplete' || item.kind === 'decide') {
      const running = item.canTrustFolder === false ? 'Stop the sandboxed commands of this folder first.' : '';
      if (item.kind === 'incomplete') row.append(button('Search again', state.busy, () => void act('searchAgain', item)));
      row.append(button('Trust this folder as it is', state.busy || Boolean(running), () => void act('trustFolder', item), running));
    }
    box.append(row);
  }
  if (state.message) {
    const note = document.createElement('p');
    note.className = 'guard-notice-text';
    note.textContent = state.message;
    box.append(note);
    box.hidden = false;
  }
}

function show(list) {
  state.list = Array.isArray(list) ? list.filter((item) => item && typeof item === 'object') : [];
  render();
}

async function act(name, item) {
  const api = bridge();
  if (!api?.[name] || state.busy) return;
  state.busy = true;
  state.message = '';
  render();
  try {
    const result = await api[name](name === 'trust' || name === 'setAside' ? { root: item.root, path: item.path } : { root: item.root });
    if (result?.ok) {
      const data = result.data;
      state.message = name === 'setAside' && data?.renamed ? `Set aside as ${data.renamed}.` : '';
      show(Array.isArray(data) ? data : data?.list);
    } else {
      state.message = result?.error?.message || 'That could not be done.';
    }
  } catch {
    state.message = 'That could not be done.';
  } finally {
    state.busy = false;
    render();
  }
}

export function bindSandboxGuardUi() {
  const api = bridge();
  if (!api) return;
  api.onChanged?.((list) => show(list));
  void Promise.resolve(api.list?.()).then((result) => { if (result?.ok) show(result.data); }).catch(() => {});
}
