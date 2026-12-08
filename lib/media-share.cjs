'use strict';

// Pictures and videos leaving the app: Download, Download all, Show in folder, Copy picture and
// dragging one out of the window (main.js media:* channels). The page names a file by its media id
// only, and a saved file by a token this module made; it never hands over a path.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileNameFor, imageSize, uniquePath, videoInfo, withExtension } = require('./media-files.cjs');

const MEDIA_ID = /^m-[a-f0-9]{16}$/;
const MAX_SAVED = 200;
const MAX_AT_ONCE = 60;
const DRAG_ICON = 160;
const KIND_NAMES = { png: 'PNG picture', jpg: 'JPEG picture', webp: 'WebP picture', gif: 'GIF picture', mp4: 'MP4 video', webm: 'WebM video' };

function shareError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** What went wrong while a file was written, in plain words. */
function writeError(error) {
  const code = error?.code;
  if (typeof code === 'string' && code === 'NOT_FOUND') return error;
  if (code === 'ENOSPC') return shareError('SAVE_FAILED', 'It could not be saved: the disk is full.');
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return shareError('SAVE_FAILED', 'It could not be saved in that folder. Choose another one, such as Downloads.');
  return shareError('SAVE_FAILED', 'It could not be saved. Try again, or choose another folder.');
}

/**
 * @param {{
 *   studio: { item: Function, filePath: Function },
 *   electron: { app: object, dialog: object, shell: object, clipboard: object, nativeImage: object, ClipboardItem?: Function },
 *   window?: () => object | null, iconPath?: string, dragDir: string, pickFolder: (options: object) => Promise<{ canceled: boolean, filePaths: string[] }>,
 *   randomId?: () => string,
 * }} options  pickFolder: main.js showOpenDialog; dragDir: a private folder for files on their way out.
 */
function createMediaShare({ studio, electron, window = () => null, iconPath = '', dragDir, pickFolder, randomId = () => crypto.randomBytes(9).toString('hex') }) {
  const { app, dialog, shell, clipboard, nativeImage } = electron;
  // token -> the file it was saved as, for Show in folder (this run only).
  const saved = new Map();
  let lastFolder = '';
  let dragCleared = false;

  function kept(input) {
    const id = typeof input?.id === 'string' && MEDIA_ID.test(input.id) ? input.id : '';
    const file = id ? studio.filePath(id) : null;
    const meta = file ? studio.item(id) : null;
    if (!meta) throw shareError('NOT_FOUND', 'That file is no longer on this computer.');
    return { id, file, meta };
  }

  function remember(file) {
    const token = randomId();
    saved.set(token, file);
    while (saved.size > MAX_SAVED) saved.delete(saved.keys().next().value);
    return token;
  }

  function folder() {
    return lastFolder && fs.existsSync(lastFolder) ? lastFolder : app.getPath('downloads');
  }

  async function save(input) {
    const { file, meta } = kept(input);
    const options = {
      title: meta.kind === 'video' ? 'Save video' : 'Save picture',
      defaultPath: uniquePath(path.join(folder(), fileNameFor(meta))),
      filters: [{ name: KIND_NAMES[meta.ext] || 'File', extensions: meta.ext === 'jpg' ? ['jpg', 'jpeg'] : [meta.ext] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    };
    const over = window();
    const { canceled, filePath } = over ? await dialog.showSaveDialog(over, options) : await dialog.showSaveDialog(options);
    if (canceled || !filePath) return { saved: false };
    // A name the system did not ask about (its ending was added here) never replaces a file.
    const ended = withExtension(filePath, meta.ext);
    const target = ended === filePath ? filePath : uniquePath(ended);
    try {
      fs.copyFileSync(file, target);
    } catch (error) {
      throw writeError(error);
    }
    lastFolder = path.dirname(target);
    return { saved: true, name: path.basename(target), savedId: remember(target) };
  }

  async function saveAll(input) {
    const ids = Array.isArray(input?.ids) ? [...new Set(input.ids)].slice(0, MAX_AT_ONCE) : [];
    const files = ids.flatMap((id) => {
      try { return [kept({ id })]; } catch { return []; }
    });
    if (!files.length) throw shareError('NOT_FOUND', 'Those files are no longer on this computer.');
    const { canceled, filePaths } = await pickFolder({
      title: 'Choose a folder to save them in', buttonLabel: 'Save here', defaultPath: folder(), properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths?.length) return { saved: false };
    const target = filePaths[0];
    let first = '';
    try {
      for (const { file, meta } of files) {
        const name = uniquePath(path.join(target, fileNameFor(meta)));
        fs.copyFileSync(file, name, fs.constants.COPYFILE_EXCL);
        first = first || name;
      }
    } catch (error) {
      throw writeError(error);
    }
    lastFolder = target;
    return { saved: true, count: files.length, folder: path.basename(target) || target, savedId: remember(first) };
  }

  /** Shows a file that was saved here in its folder. It is never opened. */
  function reveal(input) {
    const file = typeof input?.id === 'string' ? saved.get(input.id) : null;
    if (!file) throw shareError('NOT_FOUND', 'That file cannot be shown any more.');
    if (!fs.existsSync(file)) throw shareError('NOT_FOUND', 'That file was moved or deleted.');
    shell.showItemInFolder(file);
    return { shown: true };
  }

  async function writePicture(image) {
    if (typeof electron.ClipboardItem === 'function' && typeof clipboard.write === 'function') {
      const blob = new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' });
      await clipboard.write([new electron.ClipboardItem({ 'image/png': blob })]);
    } else await clipboard.writeImage(image);
  }

  /** Copies a picture. `at` ({ x, y } in the page): where it is shown, for kinds only the page can read. */
  async function copy(event, input) {
    const { file, meta } = kept(input);
    if (meta.kind !== 'image') throw shareError('UNSUPPORTED', 'Only pictures can be copied. Download the video instead.');
    const image = nativeImage.createFromBuffer(fs.readFileSync(file));
    if (!image.isEmpty()) {
      await writePicture(image);
      return { copied: true };
    }
    const { x, y } = input.at && typeof input.at === 'object' ? input.at : {};
    if (![x, y].every((value) => Number.isFinite(value) && value >= 0 && value < 20_000)) {
      throw shareError('UNSUPPORTED', 'This kind of picture cannot be copied from here. Open it large and copy it there, or download it.');
    }
    const zoom = event.sender.getZoomFactor?.() || 1;
    event.sender.copyImageAt(Math.round(x * zoom), Math.round(y * zoom));
    return { copied: true };
  }

  // The picture itself, small, under the pointer; the app's icon for what Electron cannot read.
  function dragIcon({ file, meta }) {
    const image = meta.kind === 'image' ? nativeImage.createFromBuffer(fs.readFileSync(file)) : nativeImage.createEmpty();
    if (!image.isEmpty()) {
      const { width, height } = image.getSize();
      return width >= height ? image.resize({ width: Math.min(width, DRAG_ICON) }) : image.resize({ height: Math.min(height, DRAG_ICON) });
    }
    const icon = nativeImage.createFromPath(iconPath);
    return icon.isEmpty() ? icon : icon.resize({ width: 64 });
  }

  /** Starts the system's own drag of a copy with a good name: whoever gets it can move or change it. */
  function drag(event, input) {
    const source = kept(input);
    const icon = dragIcon(source);
    if (icon.isEmpty()) throw shareError('UNSUPPORTED', 'This file cannot be dragged out. Download it instead.');
    if (!dragCleared) {
      dragCleared = true;
      fs.rmSync(dragDir, { recursive: true, force: true });
    }
    const home = path.join(dragDir, source.id);
    const copyPath = path.join(home, fileNameFor(source.meta));
    try {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      // Made anew each time: the copy of the last drag may have been moved or changed.
      fs.copyFileSync(source.file, copyPath, fs.constants.COPYFILE_FICLONE);
    } catch (error) {
      throw writeError(error);
    }
    event.sender.startDrag({ file: copyPath, icon });
    return { dragging: true };
  }

  /** What is known about a kept picture or video, or null. `exists`: its file is still there. */
  function info(input) {
    const meta = studio.item(input?.id);
    if (!meta) return null;
    const file = studio.filePath(meta.id);
    let measured = meta.width ? { width: meta.width, height: meta.height } : null;
    // One kept before sizes were written down.
    if (!measured && file) {
      const buffer = fs.readFileSync(file);
      measured = meta.kind === 'image' ? imageSize(buffer) : videoInfo(buffer);
    }
    return {
      id: meta.id, kind: meta.kind, mime: meta.mime, model: meta.model || null, source: meta.source,
      name: meta.name || null, ...(measured || {}), exists: Boolean(file),
    };
  }

  return { save, saveAll, reveal, copy, drag, info };
}

module.exports = { createMediaShare };
