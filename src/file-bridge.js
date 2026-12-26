/**
 * What the window asks main to do with files (lib/file-actions.cjs checks every path and does it):
 * open, show in folder, download, save, copy a path, show a picture large. Every answer ends in
 * words: a toast that says what happened and what to do next. Used by the cards under a reply
 * (src/files-ui.js), the Workspace tab (src/workspace-preview.js, src/workspace-files.js) and
 * every export.
 */
import { baseName } from './file-kinds.mjs';

export const bridge = () => globalThis.window?.scalemaxAPI?.files || null;
export const taskOf = (app, taskId) => app?.tasks?.find((item) => item.id === taskId) || null;

/** A changed table or page is a source file, unless the chat is an old one for everyday work (file-kinds.mjs wantedFile). */
export function isCoding(app, taskId) {
  return taskOf(app, taskId)?.mode !== 'working';
}
/**
 * Whose file it is: a chat (without `taskId` the one on screen, for the side panel's files) and the
 * folder it works in. Main looks the path up there, and refuses another folder than the chat's own.
 */
export function inTask(app, taskId) {
  const id = taskId || app.currentTaskId || '';
  const folder = (taskId ? taskOf(app, taskId)?.folder?.path : '') || app.workspace?.root || '';
  return { ...(id ? { taskId: id } : {}), ...(folder ? { folder } : {}) };
}

/** Asks main for something about files: its answer, or null after a toast that says why not. */
export async function ask(app, method, input, words = 'That did not work. Try again.') {
  const api = bridge();
  if (!api?.[method]) {
    app.showToast('This works in the desktop app');
    return null;
  }
  let result;
  try {
    result = await api[method](input);
  } catch (error) {
    result = { ok: false, error: { message: error?.message } };
  }
  if (result?.ok) return result.data;
  app.showToast(result?.error?.message || words);
  return null;
}

// ---------------------------------------------------------------------------
// Saving and downloading
// ---------------------------------------------------------------------------

/** The toast after a save: "Saved report.docx to Downloads", with Open and Show in folder. */
export function showSaved(app, saved, text = '') {
  const folder = baseName(String(saved.path || '').replace(/[/\\][^/\\]*$/, ''));
  const words = text || `Saved ${saved.name}${folder ? ` to ${folder}` : ''}`;
  if (!saved.id || !bridge()?.revealSaved) {
    app.showToast(words);
    return;
  }
  app.showToast(words, {
    actions: [
      // Several files: only their folder.
      ...(text ? [] : [{ label: 'Open', run: () => void openSaved(app, saved) }]),
      { label: 'Show in folder', run: () => void ask(app, 'revealSaved', { id: saved.id }) },
    ],
  });
}
async function openSaved(app, saved) {
  const data = await ask(app, 'openSaved', { id: saved.id });
  if (data) sayShown(app, data);
}
// Main only showed the file: it is a program, and programs are the user's to start.
function sayShown(app, data) {
  if (data.reason === 'program') app.showToast(`${data.name} can run on your computer, so ScaleMax only shows you where it is.`);
}

/** Saves text the user asked for where they choose. Resolves to { saved, name, path }, or null. */
export async function saveTextFile(app, name, text) {
  const data = await ask(app, 'saveText', { name, text: String(text ?? '') }, 'That could not be saved. Try again.');
  if (data?.saved) showSaved(app, data);
  return data;
}

/** The same for bytes (base64). */
export async function saveBytesFile(app, name, data) {
  const saved = await ask(app, 'saveBytes', { name, data }, 'That could not be saved. Try again.');
  if (saved?.saved) showSaved(app, saved);
  return saved;
}

/** Copies files of a task's folder into Downloads (one file with `ask`: where the user says). */
export async function downloadFiles(app, taskId, paths, { ask: where = false } = {}) {
  const done = [];
  for (const path of paths) {
    const saved = await ask(app, 'saveCopy', { ...inTask(app, taskId), path, ...(where ? { ask: true } : {}) }, 'That could not be downloaded. Try again.');
    if (saved?.saved) done.push(saved);
  }
  if (done.length && paths.length === 1) showSaved(app, done[0]);
  else if (done.length) {
    const count = done.length === paths.length ? done.length : `${done.length} of ${paths.length}`;
    showSaved(app, done[0], `Saved ${count} files to ${baseName(done[0].path.replace(/[/\\][^/\\]*$/, '')) || 'Downloads'}`);
  }
  return done;
}

/** Opens a file in its own app (a program is only shown in its folder). */
export async function openOutside(app, taskId, path) {
  const data = await ask(app, 'open', { ...inTask(app, taskId), path }, 'That file could not be opened.');
  if (data) sayShown(app, data);
  return Boolean(data);
}

export async function revealFile(app, taskId, path) {
  return Boolean(await ask(app, 'reveal', { ...inTask(app, taskId), path }, 'That file could not be shown.'));
}

/** Puts words on the clipboard and says so. */
export async function copyWords(app, text, said) {
  try {
    await navigator.clipboard.writeText(text);
    app.showToast(said);
  } catch {
    app.showToast('That could not be copied. Try again.');
  }
}

/** A file's full path as this computer writes it. */
export function fullPath(root, relative) {
  const separator = root.includes('\\') ? '\\' : '/';
  return relative ? `${root.replace(/[/\\]$/, '')}${separator}${relative.split('/').join(separator)}` : root;
}

/** Opens a picture large (the picture viewer, when this window has one); false when it cannot. */
export async function viewPictures(app, items, index = 0, from = null) {
  try {
    const { openViewer } = await import('./viewer-ui.js');
    return Boolean(await openViewer(app, items, index, { from }));
  } catch {
    return false;
  }
}

/** A picture or video of the folder for the big viewer. */
export function viewerItem(app, taskId, path, preview) {
  return {
    src: preview.url,
    kind: preview.kind === 'video' ? 'video' : 'image',
    name: baseName(path),
    actions: [
      { label: 'Download', icon: 'download', stays: true, run: () => void downloadFiles(app, taskId, [path]) },
      { label: 'Show in folder', icon: 'folder', stays: true, run: () => void revealFile(app, taskId, path) },
    ],
  };
}

