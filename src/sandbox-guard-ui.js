// Linux: what a sandboxed command may have made that runs code outside the sandbox (main's
// lib/sandbox-guard.cjs through the bridge's `sandboxGuard`). Each item is shown at once above the
// message box, with the two choices: Trust it, or Set aside. Until then ScaleMax runs no Git and
// no hooks in that folder.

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
  if (item?.kind === 'incomplete') return `ScaleMax could not finish checking ${where} for Git folders a sandboxed command may have made, so it runs no Git or hooks there for now. Remove folders the commands made, or open a smaller folder.`;
  if (item?.kind === 'pending') return `${item.relative} in ${where} is new or changed, with Git work in progress. ScaleMax looks again shortly and runs no Git or hooks there meanwhile.`;
  return `${item?.relative} in ${where} appeared or changed while ${item?.source || 'a sandboxed command'} ran. It could run code outside the sandbox, so ScaleMax runs no Git or hooks there until you choose.`;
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
    const result = await api[name]({ root: item.root, path: item.path });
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
