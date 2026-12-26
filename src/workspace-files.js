/**
 * The Workspace tab's file tree as a place to keep files: a menu on every row ("…", a right-click,
 * Shift+F10) with Open, Show in folder, Download a copy, Copy path, Rename, Move to Trash, New
 * file and New folder; F2 renames and Delete bins; a file dragged out of the tree goes along, and
 * files dropped onto it are copied in. Main does the work, in the folder of the chat on screen only
 * (lib/file-actions.cjs). DOM by createElement only.
 */
import { baseName, folderOf, showsInWindow } from './file-kinds.mjs';
import { canView } from './page-viewer.js';
import { bridge, copyWords, fullPath, inTask, openOutside, revealFile } from './file-bridge.js';
import { placeOf } from './chat-folder.mjs';
import { askName, iconButton, openMenu } from './file-menu.js';
import { askConfirm } from './confirm-dialog.js';
import { fileMenuItems, previewsOnly } from './workspace-preview.js';
import { collapseTree, focusTreeRow, moveTabs, openFileInTab, setRowButton, unsavedIn } from './workspace-ui.js';

const $ = (selector) => document.querySelector(selector);

const trashName = () => (window.scalemaxAPI?.getPlatform?.() === 'win32' ? 'Recycle Bin' : 'Trash');
const join = (folder, name) => (folder ? `${folder}/${name}` : name);

/** Words for a name that cannot be used ('' when it can); main checks again (lib/file-actions.cjs). */
export function nameProblem(name) {
  if (/[<>:"|?*\\/\u0000-\u001f]/.test(name)) return 'A name cannot have any of these: / \\ : * ? " < > |';
  if (/\.$/.test(name)) return 'A name cannot end with a dot.';
  if (name === '.' || name === '..' || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) return 'That name is kept for the system. Try another one.';
  return '';
}

/** How much of a file's name is selected when it is renamed: the part before its extension. */
export function nameSelection(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? dot : name.length;
}

/** The open folders of the tree after a rename: their paths follow. */
export function renamedPaths(paths, from, to) {
  return new Set([...(paths || [])].map((path) => (path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : path)));
}

// Asks main, in the folder the question was asked for; the words why it could not, or '' when it worked.
async function tryIt(method, input, place) {
  try {
    const result = await bridge()[method](input, place);
    return result?.ok ? '' : result?.error?.message || 'That did not work. Try again.';
  } catch (error) {
    return error?.message || 'That did not work. Try again.';
  }
}

// The tree as the disk is now, with `path` (and the folders above it) in view.
async function refresh(app, path = '') {
  if (!app.workspace.expanded) app.workspace.expanded = new Set();
  for (let folder = folderOf(path); folder; folder = folderOf(folder)) app.workspace.expanded.add(folder);
  await app.refreshWorkspace();
  if (path) focusTreeRow(path);
}

async function newFile(app, folder) {
  const root = app.workspace.root;
  const place = placeOf(app);
  const name = await askName({
    title: folder ? `New file in ${baseName(folder)}` : 'New file', label: 'File name, like notes.md', confirmLabel: 'Create', problem: nameProblem,
    submit: (value) => tryIt('newFile', { path: join(folder, value) }, place),
  });
  if (!name || app.workspace.root !== root) return;
  await refresh(app, join(folder, name));
  await openFileInTab(app, join(folder, name));
}

async function newFolder(app, folder) {
  const root = app.workspace.root;
  const place = placeOf(app);
  const name = await askName({
    title: folder ? `New folder in ${baseName(folder)}` : 'New folder', label: 'Folder name', confirmLabel: 'Create', problem: nameProblem,
    submit: (value) => tryIt('newFolder', { path: join(folder, value) }, place),
  });
  if (name && app.workspace.root === root) await refresh(app, join(folder, name));
}

async function rename(app, path, directory) {
  const root = app.workspace.root;
  const place = placeOf(app);
  const name = baseName(path);
  const folder = folderOf(path);
  const wanted = await askName({
    title: `Rename ${name}`, label: 'New name', value: name, confirmLabel: 'Rename', select: directory ? name.length : nameSelection(name), problem: nameProblem,
    submit: async (value) => (value === name ? '' : tryIt('rename', { from: path, to: join(folder, value) }, place)),
    returnFocus: rowOf(path),
  });
  if (!wanted || wanted === name || app.workspace.root !== root) return;
  const to = join(folder, wanted);
  app.workspace.expanded = renamedPaths(app.workspace.expanded, path, to);
  moveTabs(app, path, to);
  await refresh(app, to);
}

async function trash(app, path, directory) {
  const root = app.workspace.root;
  const place = placeOf(app);
  const name = baseName(path);
  const unsaved = unsavedIn(path);
  const sure = await askConfirm({
    title: `Move ${name} to the ${trashName()}?`,
    message: `${directory ? 'Everything in the folder goes with it. ' : ''}You can get it back from the ${trashName()}.`,
    note: unsaved.length ? 'It has changes you have not saved. Those are lost.' : '',
    confirmLabel: `Move to ${trashName()}`,
    danger: true,
    returnFocus: () => rowOf(path),
  });
  if (!sure || app.workspace.root !== root) return;
  const failed = await tryIt('trash', { path }, place);
  if (failed) { app.showToast(failed); return; }
  if (app.workspace.root !== root) return;
  moveTabs(app, path, null);
  await refresh(app);
  app.showToast(`${name} is in the ${trashName()}`);
}

const rowOf = (path) => [...document.querySelectorAll('#file-tree .tree-row[data-file-path]')].find((row) => row.dataset.filePath === path) || null;

/** The menu of a row of the tree, or of the whole folder (`path` ''). */
function treeMenu(app, path, directory, where) {
  const inside = directory ? path : folderOf(path);
  const make = [
    { label: 'New file…', icon: 'newfile', run: () => void newFile(app, inside) },
    { label: 'New folder…', icon: 'newfolder', run: () => void newFolder(app, inside) },
  ];
  const change = path ? [
    null,
    { label: 'Rename…', icon: 'rename', run: () => void rename(app, path, directory) },
    { label: `Move to ${trashName()}…`, icon: 'trash', danger: true, run: () => void trash(app, path, directory) },
  ] : [];
  const items = !path || directory ? [
    ...make,
    null,
    { label: 'Show in folder', icon: 'folder', run: () => void revealFile(app, null, path || '.') },
    { label: 'Copy path', icon: 'copy', run: () => void copyWords(app, fullPath(app.workspace.root, path), 'Path copied') },
    ...(path ? [{ label: 'Copy relative path', icon: 'copy', run: () => void copyWords(app, path, 'Path copied') }] : []),
    ...change,
  ] : [
    // A file with nothing to show here opens in its own app.
    ...(previewsOnly(path) && !showsInWindow(path) && !canView(path)
      ? [{ label: 'Open', icon: 'open', run: () => void openOutside(app, null, path) }, ...fileMenuItems(app, path, { opens: false })]
      : [{ label: 'Open', icon: previewsOnly(path) ? 'eye' : 'edit', run: () => void openFileInTab(app, path) }, ...fileMenuItems(app, path)]),
    null,
    ...make,
    ...change,
  ];
  openMenu({ ...where, items, label: baseName(path) || 'Project files', returnFocus: () => rowOf(path) || $('#file-tree') });
}

// ---- Files and folders dropped onto the tree -------------------------------------------------------------

const SKIPPED = {
  PRIVATE: 'ScaleMax keeps that name for private files, so it was left out.',
  HOLDS_PROJECT: 'That folder holds this one, so it cannot go inside it.',
  TOO_BIG: 'That folder is too big to copy here: it has more than 5,000 files or 1 GB in it.',
  FOLDER_CHANGED: 'Another folder was opened, so copying stopped.',
  DISK_FULL: 'Your disk is full. Make some room and try again.',
  NO_PERMISSION: 'Your computer did not let ScaleMax open it.',
};
const many = (count, one) => `${count.toLocaleString()} ${one}${count === 1 ? '' : 's'}`;
/** What a drop onto the tree comes to, in words ('' when there is nothing to say). */
export function dropWords({ added, skipped, files, left }) {
  // Dragged around inside the tree: nothing to say.
  const out = skipped.filter((item) => item.reason !== 'inside');
  const why = out.length ? SKIPPED[out[0].reason] || `${out[0].name} could not be copied.` : '';
  if (!added.length) return why;
  if (why) return `Copied ${many(files, 'file')}. ${out[0].name} was left out: ${SKIPPED[out[0].reason] || 'it could not be copied.'}`;
  const what = added.length === 1 ? `${baseName(added[0])} is in the folder` : `${many(files, 'file')} are in the folder`;
  return left ? `${what}. ${left === 1 ? 'One private file or link was' : `${left.toLocaleString()} private files or links were`} left out.` : what;
}

async function dropFiles(app, folder, files) {
  const root = app.workspace.root;
  let result;
  // A folder may take a moment.
  const busy = window.setTimeout(() => app.showToast('Copying…'), 800);
  try {
    result = await bridge().drop(folder, placeOf(app), ...files);
  } catch (error) {
    result = { ok: false, error };
  }
  window.clearTimeout(busy);
  if (!result?.ok) { app.showToast(result?.error?.message || 'Those files could not be copied.'); return; }
  if (app.workspace.root !== root) return;
  if (result.data.added.length) await refresh(app, result.data.added[0]);
  const words = dropWords(result.data);
  if (words) app.showToast(words);
}

function bindDrop(app, tree) {
  let target = null;
  const mark = (row) => {
    if (target === row) return;
    target?.classList.remove('is-drop');
    target = row;
    target?.classList.add('is-drop');
  };
  const carriesFiles = (event) => Boolean(bridge()?.drop && app.workspace.root && [...(event.dataTransfer?.types || [])].includes('Files'));
  // The folder under the pointer: a folder's row, a file's own folder, or the project.
  const folderAt = (event) => {
    const row = event.target.closest?.('.tree-row[data-file-path]');
    if (!row) return '';
    return row.dataset.fileKind === 'directory' ? row.dataset.filePath : folderOf(row.dataset.filePath);
  };
  for (const type of ['dragenter', 'dragover']) {
    tree.addEventListener(type, (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
      mark(rowOf(folderAt(event)) || tree);
    });
  }
  tree.addEventListener('dragleave', (event) => { if (!tree.contains(event.relatedTarget)) mark(null); });
  tree.addEventListener('drop', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    mark(null);
    const files = [...event.dataTransfer.files];
    if (files.length) void dropFiles(app, folderAt(event), files);
  });
}

export function bindFileTree(app) {
  const tree = $('#file-tree');
  if (!tree || !bridge()) return;
  setRowButton((entry, row) => {
    if (bridge().drag && entry.type === 'file') row.draggable = true;
    const more = iconButton('more', 'More', 'tree-more', (_event, button) => treeMenu(app, entry.path, entry.type === 'directory', { anchor: button }), { iconOnly: true, hint: `More for ${entry.name}` });
    more.tabIndex = -1;
    more.setAttribute('aria-haspopup', 'menu');
    return more;
  });
  tree.addEventListener('contextmenu', (event) => {
    if (!app.workspace.root) return;
    event.preventDefault();
    const row = event.target.closest('.tree-row[data-file-path]');
    const box = row?.getBoundingClientRect();
    // The menu key has no pointer: the menu opens by the row.
    const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: (box?.left || 0) + 24, y: box?.bottom || 0 };
    if (row) focusTreeRow(row.dataset.filePath);
    treeMenu(app, row?.dataset.filePath || '', !row || row.dataset.fileKind === 'directory', { point });
  });
  tree.addEventListener('keydown', (event) => {
    const row = event.target.closest('.tree-row[data-file-path]');
    if (!row) return;
    const path = row.dataset.filePath;
    const directory = row.dataset.fileKind === 'directory';
    const mac = document.documentElement.dataset.platform === 'mac';
    if (event.key === 'F10' && event.shiftKey) {
      const box = row.getBoundingClientRect();
      treeMenu(app, path, directory, { point: { x: box.left + 24, y: box.bottom } });
    } else if (event.key === 'F2') void rename(app, path, directory);
    else if (event.key === 'Delete' || (mac && event.metaKey && event.key === 'Backspace')) void trash(app, path, directory);
    else return;
    event.preventDefault();
  });
  tree.addEventListener('dragstart', (event) => {
    const row = event.target.closest?.('.tree-row[data-file-path]');
    if (!row || row.dataset.fileKind !== 'file') return;
    event.preventDefault();
    void bridge()?.drag?.({ ...inTask(app, null), path: row.dataset.filePath });
  });
  bindDrop(app, tree);
  // Beside the search field: something new, and what can be done with the whole folder.
  const bar = $('.ws-filter');
  if (bar) {
    const make = iconButton('newfile', 'New', 'icon-button', (_event, button) => {
      if (!app.workspace.root) { app.showToast('Choose a folder for this chat first.'); return; }
      const inside = placeAt(tree);
      openMenu({ anchor: button, label: 'New', items: [
        { label: 'New file…', run: () => void newFile(app, inside) },
        { label: 'New folder…', run: () => void newFolder(app, inside) },
      ] });
    }, { iconOnly: true, hint: 'New file or folder' });
    const more = iconButton('more', 'More', 'icon-button', (_event, button) => openMenu({ anchor: button, label: 'This folder', items: folderMenu(app) }), { iconOnly: true, hint: 'More' });
    for (const button of [make, more]) button.setAttribute('aria-haspopup', 'menu');
    make.id = 'files-new';
    more.id = 'files-more';
    // Pressing it must not take the row the new file goes beside.
    make.addEventListener('pointerdown', () => { placed.path = placeAt(tree); placed.at = Date.now(); });
    bar.append(make, more);
  }
  app.renderFileTree?.();
}

// The folder of the row the keyboard is on, or was on as the button went down.
const placed = { path: '', at: 0 };
function placeAt(tree) {
  if (Date.now() - placed.at < 1000) return placed.path;
  const row = tree.contains(document.activeElement) ? document.activeElement.closest('.tree-row[data-file-path]') : null;
  if (!row) return '';
  return row.dataset.fileKind === 'directory' ? row.dataset.filePath : folderOf(row.dataset.filePath);
}

function folderMenu(app) {
  const { root } = app.workspace;
  return [
    ...(root ? [
      { label: 'Read the files again', run: () => void app.refreshWorkspace() },
      { label: 'Close all folders', disabled: !app.workspace.expanded?.size, run: () => collapseTree(app) },
      null,
      { label: 'Show in folder', run: () => void revealFile(app, null, '.') },
      { label: 'Copy path', run: () => void copyWords(app, fullPath(root, ''), 'Path copied') },
      null,
    ] : []),
    { label: root ? 'Open another folder…' : 'Open a folder…', run: () => void app.openWorkspace() },
  ];
}
