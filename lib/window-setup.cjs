'use strict';

/**
 * What the main window has beyond its page (wired up by main.js): its place and zoom (remembered,
 * lib/window-state.cjs), its right-click menu (lib/context-menu.cjs), the theme of everything the
 * system draws for it, spell-check languages, and the badge for replies not yet seen.
 *
 * The page hears about it on 'window:event' (src/window-ui.js): { type: 'zoom', zoom, shown } ·
 * { type: 'full-screen', on } · { type: 'note', message } · { type: 'copy-under', what }.
 */

const path = require('node:path');
const fs = require('node:fs');
const { createWindowKeeper, attachZoom, windowBackground, windowFrame, overlayFor, themeSource } = require('./window-state.cjs');
const { attachContextMenu, browserMenuTemplate, popupPlace, spellingLanguages } = require('./context-menu.cjs');

const MAX_BADGE = 99;

/** How many unseen replies a badge shows: 0 for anything that is not a number. */
function badgeCount(input) {
  const count = Number(input && typeof input === 'object' ? input.count : undefined);
  return Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), MAX_BADGE) : 0;
}

/** A small round dot for the Windows taskbar button, as raw BGRA pixels. */
function dotPixels(size = 16, [red, green, blue] = [124, 58, 237]) {
  const pixels = Buffer.alloc(size * size * 4);
  const middle = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const alpha = Math.max(0, Math.min(1, size / 2 - 1 - Math.hypot(x - middle, y - middle) + 0.5));
      // Premultiplied, as Electron's bitmaps are.
      pixels.writeUInt8(Math.round(blue * alpha), (y * size + x) * 4);
      pixels.writeUInt8(Math.round(green * alpha), (y * size + x) * 4 + 1);
      pixels.writeUInt8(Math.round(red * alpha), (y * size + x) * 4 + 2);
      pixels.writeUInt8(Math.round(255 * alpha), (y * size + x) * 4 + 3);
    }
  }
  return pixels;
}

/**
 * @param {object} options
 * @param {object} options.electron app, Menu, clipboard, dialog, screen, nativeTheme, nativeImage, shell, webContents
 * @param {() => object|null} options.mainWindow
 * @param {() => string} options.theme the theme the user chose: 'light', 'dark' or 'system'
 * @param {() => object} options.media the media studio (filePath, suggestedName, saveAs)
 */
function createWindowSetup({ electron, mainWindow, theme, media, platform = process.platform }) {
  const { app, Menu, clipboard, dialog, screen, nativeTheme, nativeImage, shell, webContents } = electron;
  let keeper = null;
  let zoomStep = null;
  let dot = null;
  const kept = () => {
    keeper = keeper || createWindowKeeper({ file: path.join(app.getPath('userData'), 'window.json'), screen });
    return keeper;
  };

  function tell(event) {
    const window = mainWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('window:event', event);
  }

  function background() {
    return windowBackground(theme(), nativeTheme.shouldUseDarkColors);
  }

  /** Windows: the colours and height behind the window's buttons (the theme, or the zoom, changed). */
  function drawOverlay(window, zoom = kept().zoom()) {
    if (platform !== 'win32' || typeof window.setTitleBarOverlay !== 'function') return;
    try {
      window.setTitleBarOverlay(overlayFor(theme(), nativeTheme.shouldUseDarkColors, zoom));
    } catch { /* a window without an overlay keeps its frame */ }
  }

  /** Menus, dialogs, the window's frame and its background follow the theme the app is in. */
  function applyTheme() {
    const source = themeSource(theme());
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
    const window = mainWindow();
    if (!window || window.isDestroyed()) return;
    window.setBackgroundColor(background());
    drawOverlay(window);
  }

  /** A web or mail address, in the user's own browser. */
  function openExternal(url) {
    if (/^(https?:\/\/|mailto:)/i.test(url)) void Promise.resolve(shell.openExternal(url)).catch(() => {});
  }

  /** "Save picture as…": by its id from the app's media folder, or the bytes the page holds. */
  async function savePicture(source, kind) {
    const window = mainWindow();
    if (!window || window.isDestroyed()) return;
    const studio = media();
    const what = kind === 'video' ? 'video' : 'picture';
    if (source.id && !studio.filePath(source.id)) {
      tell({ type: 'note', message: `That ${what} is no longer on this computer.` });
      return;
    }
    const name = source.id ? studio.suggestedName(source.id) : `picture.${source.ext}`;
    try {
      const { canceled, filePath } = await dialog.showSaveDialog(window, { title: `Save ${what}`, defaultPath: path.join(app.getPath('downloads'), name) });
      if (canceled || !filePath) return;
      if (source.id) studio.saveAs(source.id, filePath);
      else fs.writeFileSync(filePath, Buffer.from(source.data, 'base64'));
      tell({ type: 'note', message: `Saved ${path.basename(filePath)}.` });
    } catch {
      tell({ type: 'note', message: `The ${what} could not be saved there. Try another folder.` });
    }
  }

  return {
    /** The part of BrowserWindow's options this file knows: size, place, colour and frame. */
    options() {
      applyTheme();
      const { minWidth, minHeight, ...bounds } = kept().placement();
      const frame = windowFrame(platform, { theme: theme(), systemDark: nativeTheme.shouldUseDarkColors, zoom: kept().zoom() ?? 1 });
      return { ...bounds, minWidth, minHeight, backgroundColor: background(), ...frame };
    },

    attach(window) {
      const contents = window.webContents;
      kept().attach(window);
      zoomStep = attachZoom({ window, keeper: kept(), platform, onChange: (zoom, shown) => {
        drawOverlay(window, zoom);
        tell({ type: 'zoom', zoom, shown });
      } });
      attachContextMenu({
        window, Menu, clipboard, openExternal, platform,
        savePicture: (source, kind) => { void savePicture(source, kind); },
        copyUnder: (what) => tell({ type: 'copy-under', what }),
      });
      window.on('enter-full-screen', () => tell({ type: 'full-screen', on: true }));
      window.on('leave-full-screen', () => tell({ type: 'full-screen', on: false }));
      // "System": the overlay follows the system's theme as it changes.
      if (platform === 'win32') nativeTheme.on?.('updated', () => { if (!window.isDestroyed()) drawOverlay(window); });
      window.on('focus', () => { if (platform !== 'darwin') window.flashFrame(false); });
      if (platform !== 'darwin') {
        // macOS finds the language itself; elsewhere spelling follows the system's languages.
        try {
          const languages = spellingLanguages(app.getPreferredSystemLanguages(), contents.session.availableSpellCheckerLanguages);
          if (languages.length) contents.session.setSpellCheckerLanguages(languages);
        } catch { /* Chromium's own choice */ }
      }
    },

    /** Shows the window as it was last left: filling the screen, or in its place. */
    show(window) {
      kept().restore(window);
      window.show();
    },

    applyTheme,

    /** What the page asks for as it starts. */
    state() {
      const window = mainWindow();
      return { zoom: kept().zoom() ?? 1, fullScreen: Boolean(window && !window.isDestroyed() && window.isFullScreen()) };
    },

    /** The app's menu under the strip's menu button: a hidden title bar has no menu bar (Windows). */
    menu(input) {
      const window = mainWindow();
      const menu = Menu.getApplicationMenu?.();
      if (!window || window.isDestroyed() || !menu) return { shown: false };
      const zoom = kept().zoom() ?? 1;
      const at = (value) => Math.max(0, Math.round((Number.isFinite(value) ? value : 0) * zoom));
      menu.popup({ window, x: at(input?.x), y: at(input?.y) });
      return { shown: true };
    },

    /** Unseen replies: the Dock's badge on a Mac, the launcher's on Linux, a dot and a blink on Windows. */
    badge(input) {
      const count = badgeCount(input);
      const window = mainWindow();
      if (platform === 'darwin') app.dock?.setBadge(count ? String(count) : '');
      else if (platform === 'linux') app.setBadgeCount(count);
      else if (window && !window.isDestroyed()) {
        dot = dot || nativeImage.createFromBitmap(dotPixels(), { width: 16, height: 16 });
        window.setOverlayIcon(count ? dot : null, count ? `${count} new ${count === 1 ? 'reply' : 'replies'}` : '');
      }
      if (platform !== 'darwin' && window && !window.isDestroyed()) window.flashFrame(count > 0 && !window.isFocused());
      return { count };
    },

    /** The View menu's zoom: the app's own window is remembered; a page of the ScaleMax Browser is not. */
    zoom(window, direction) {
      if (window && window === mainWindow()) {
        zoomStep?.(direction);
        return;
      }
      const contents = window ? webContents.getFocusedWebContents() : null;
      if (!contents || contents.isDestroyed()) return;
      contents.setZoomLevel(direction === 'reset' ? 0 : contents.getZoomLevel() + (direction === 'in' ? 0.5 : -0.5));
    },

    /** The right-click menu of a page in the ScaleMax Browser (lib/browser.cjs). */
    browserMenu({ params, window, canGoBack, canGoForward, back, forward, reload, openTab }) {
      const template = browserMenuTemplate(params, {
        canGoBack, canGoForward,
        actions: { back, forward, reload, openTab, copyText: (value) => clipboard.writeText(value) },
      });
      if (window && !window.isDestroyed()) Menu.buildFromTemplate(template).popup({ window, ...popupPlace(params) });
    },
  };
}

module.exports = { createWindowSetup, badgeCount, dotPixels };
