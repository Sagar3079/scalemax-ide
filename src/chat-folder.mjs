/**
 * The folder of the chat on screen, as Files, Changes and Terminal need it: app.workspace.root is that
 * chat's own folder or '', never another chat's (src/app.js), and while it is '' one line says why and
 * offers the way out. Main checks the same again for every request (lib/chat-folders.cjs), which is
 * why each one names its place (placeOf). No DOM here.
 */
import { normalizeWorktree } from './task-fields.mjs';

/** Where the window's requests about files go: the folder on screen, and the chat it belongs to. */
export function placeOf(app) {
  return { folder: app.workspace?.root || '', chat: app.currentTaskId || '' };
}

/**
 * 'open'; 'opening' (it is about to be, nothing is said); 'missing' (moved or deleted); 'removed'
 * (the chat's separate copy, which the user removed); 'closed' (it is there, but could not be
 * opened); 'none' (the chat has no folder).
 */
export function folderState(app) {
  const task = app.currentTask?.() || null;
  const path = task?.folder?.path || '';
  if (app.switchingTo && app.switchingTo === path) return 'opening';
  // Before the last run's folder is back nobody knows yet (settleStartFolder).
  if (app.startFolderSettled === false) return app.workspace?.root ? 'open' : 'opening';
  if (path && app.missingFolders?.has(path)) {
    const worktree = normalizeWorktree(task.worktree);
    return worktree?.removed && worktree.path === path ? 'removed' : 'missing';
  }
  if (app.workspace?.root) return 'open';
  return path ? 'closed' : 'none';
}

/** The line for a panel that has no folder to show, and its way out: { text, action, label }. */
export function folderWords(app) {
  switch (folderState(app)) {
    case 'missing': return { text: 'The folder of this chat is no longer available.', action: 'other', label: 'New chat in another folder…' };
    case 'removed': return { text: 'The separate copy of this chat was removed.', action: 'other', label: 'New chat in another folder…' };
    case 'closed': return { text: 'The folder of this chat is not open.', action: 'open', label: 'Open it' };
    case 'none': return { text: 'This chat has no folder yet.', action: 'choose', label: 'Choose a folder…' };
    default: return { text: '', action: '', label: '' };
  }
}

/** What the button of that line does. */
export function takeWayOut(app, action) {
  if (action === 'other') return app.newTaskInAnotherFolder();
  if (action === 'open') return app.openTaskFolder();
  if (action === 'choose') return app.openWorkspace();
  return undefined;
}
