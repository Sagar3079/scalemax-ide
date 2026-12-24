'use strict';

/**
 * The main window's memory: where it was, how big, whether it filled the screen, and how far it
 * was zoomed. Kept in a small file of its own (window.json in the app's data folder), because it
 * changes with every move of the window and the state file holds every conversation.
 *
 * placeWindow, minimumSize, nextZoom and zoomKey are pure. createWindowKeeper reads and writes the
 * file and follows a window; attachZoom gives a window its zoom keys.
 */

const fsDefault = require('node:fs');
const path = require('node:path');

const DEFAULT_SIZE = Object.freeze({ width: 1200, height: 800 });
// The page is laid out down to this (src/shell.css). On a smaller screen the
// window may be as small as the screen: a 1366 × 768 laptop at 125% has about 1093 × 614 to give.
const MIN_SIZE = Object.freeze({ width: 900, height: 560 });
// How much of the top of the window must be on a screen, so it can be taken hold of.
const GRIP = Object.freeze({ width: 160, height: 40 });

const ZOOM_STEPS = Object.freeze([0.8, 0.9, 1, 1.1, 1.25, 1.5]);

// The ground of each theme (src/tokens.css --bg-deep): what shows before the page paints, and the
// colour behind the window's own buttons on Windows. SYMBOLS: those buttons (--text-muted).
const BACKGROUND = Object.freeze({ light: '#f4f4f6', dark: '#0b0c10' });
const SYMBOLS = Object.freeze({ light: '#5d606b', dark: '#9fa2ae' });

// The strip across the top of the page is the window's title bar (src/tokens.css --strip-h): 36px
// on a Mac, with the traffic lights in its middle, 40px on Windows, with the window's buttons.
const STRIP_HEIGHT = Object.freeze({ darwin: 36, win32: 40 });
const LIGHTS = Object.freeze({ x: 14, height: 14 });

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/** The step nearest to a zoom factor; 1 for anything that is not one. */
function normalizeZoom(value) {
  if (!finite(value) || value <= 0) return 1;
  return ZOOM_STEPS.reduce((best, step) => (Math.abs(step - value) < Math.abs(best - value) ? step : best), 1);
}

/** The zoom after 'in', 'out' or 'reset'. */
function nextZoom(current, direction) {
  const at = ZOOM_STEPS.indexOf(normalizeZoom(current));
  if (direction === 'in') return ZOOM_STEPS[Math.min(at + 1, ZOOM_STEPS.length - 1)];
  if (direction === 'out') return ZOOM_STEPS[Math.max(at - 1, 0)];
  return 1;
}

/** Which way a key press zooms ('in', 'out', 'reset'), or ''. `input` is Electron's before-input-event. */
function zoomKey(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown' || input.alt) return '';
  const command = platform === 'darwin' ? input.meta === true && !input.control : input.control === true && !input.meta;
  if (!command) return '';
  if (input.code === 'NumpadAdd' || input.key === '+' || input.key === '=') return 'in';
  if (input.code === 'NumpadSubtract' || input.key === '-' || input.key === '_') return 'out';
  // Shift+0 is ")" on many keyboards; only the plain digit resets.
  if ((input.key === '0' && !input.shift) || input.code === 'Numpad0') return 'reset';
  return '';
}

/** What was saved, or the parts of it that make sense. */
function normalizeWindowState(value) {
  const saved = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const box = saved.bounds && typeof saved.bounds === 'object' ? saved.bounds : {};
  const good = ['x', 'y', 'width', 'height'].every((key) => finite(box[key]) && Math.abs(box[key]) < 100_000) && box.width >= 200 && box.height >= 200;
  return {
    bounds: good ? { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) } : null,
    maximized: saved.maximized === true,
    fullScreen: saved.fullScreen === true,
    // null: never set here, so whatever Chromium remembers is taken over once.
    zoom: finite(saved.zoom) ? normalizeZoom(saved.zoom) : null,
  };
}

/** The smallest the window may get on a screen with this much room. */
function minimumSize(workArea) {
  return {
    width: Math.max(400, Math.min(MIN_SIZE.width, finite(workArea?.width) ? workArea.width : MIN_SIZE.width)),
    height: Math.max(320, Math.min(MIN_SIZE.height, finite(workArea?.height) ? workArea.height : MIN_SIZE.height)),
  };
}

function overlap(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? { width, height, area: width * height } : { width: 0, height: 0, area: 0 };
}

/**
 * Where to open the window: where it was, if that is still on a screen the user can see; else in
 * the middle of the main screen. Never bigger than the screen it opens on.
 * @param {object} saved normalizeWindowState's answer
 * @param {Array<{workArea: {x:number,y:number,width:number,height:number}}>} displays
 * @param {{workArea: object}} primary
 * @returns {{ x?: number, y?: number, width: number, height: number, minWidth: number, minHeight: number }}
 */
function placeWindow(saved, displays, primary) {
  const areas = (Array.isArray(displays) ? displays : []).map((display) => display?.workArea).filter(Boolean);
  const home = primary?.workArea || areas[0] || { x: 0, y: 0, ...DEFAULT_SIZE };
  const bounds = saved?.bounds;
  let area = home;
  let place = null;
  if (bounds) {
    const grip = { x: bounds.x, y: bounds.y, width: bounds.width, height: GRIP.height };
    const best = areas.map((item) => ({ item, seen: overlap(bounds, item), grip: overlap(grip, item) }))
      .filter((entry) => entry.grip.width >= GRIP.width && entry.grip.height >= GRIP.height / 2)
      .sort((a, b) => b.seen.area - a.seen.area)[0];
    if (best) {
      area = best.item;
      place = { x: bounds.x, y: bounds.y };
    }
  }
  const min = minimumSize(area);
  const want = bounds || DEFAULT_SIZE;
  const width = Math.round(Math.max(min.width, Math.min(want.width, area.width)));
  const height = Math.round(Math.max(min.height, Math.min(want.height, area.height)));
  if (place) {
    // A window cut down to its screen, or one hanging off it, is moved back in: the bottom edge
    // (the message box) and the right edge stay reachable.
    place.x = Math.min(Math.max(place.x, area.x), area.x + area.width - width);
    place.y = Math.min(Math.max(place.y, area.y), area.y + area.height - height);
  }
  return { ...(place || {}), width, height, minWidth: min.width, minHeight: min.height };
}

/** The colour behind the page for the theme the user chose ('light', 'dark' or 'system'). */
function windowBackground(theme, systemDark) {
  return isDark(theme, systemDark) ? BACKGROUND.dark : BACKGROUND.light;
}

function isDark(theme, systemDark) {
  return theme === 'dark' || (theme === 'system' && systemDark === true);
}

/** Windows: the strip's right end, where the system draws the window's buttons, for a theme and a zoom. */
function overlayFor(theme, systemDark, zoom) {
  const dark = isDark(theme, systemDark);
  return {
    color: dark ? BACKGROUND.dark : BACKGROUND.light,
    symbolColor: dark ? SYMBOLS.dark : SYMBOLS.light,
    height: Math.round(STRIP_HEIGHT.win32 * normalizeZoom(zoom)),
  };
}

/**
 * The window's frame, as BrowserWindow options. macOS: the traffic lights over the strip. Windows:
 * no title bar of the system's, its three buttons at the strip's right end. Linux keeps the
 * system's frame, and its menu bar shows when Alt is pressed.
 */
function windowFrame(platform, { theme, systemDark, zoom } = {}) {
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: lightsAt(zoom) };
  if (platform === 'win32') return { titleBarStyle: 'hidden', titleBarOverlay: overlayFor(theme, systemDark, zoom), autoHideMenuBar: true };
  return { autoHideMenuBar: true };
}

/** Electron's nativeTheme.themeSource for the theme the user chose: menus, dialogs and frames follow the app. */
function themeSource(theme) {
  return theme === 'dark' || theme === 'system' ? theme : 'light';
}

/** Where the traffic lights sit at a zoom: in the middle of the strip, which grows with the page. */
function lightsAt(zoom) {
  return { x: LIGHTS.x, y: Math.max(0, Math.round((STRIP_HEIGHT.darwin * normalizeZoom(zoom) - LIGHTS.height) / 2)) };
}

/**
 * Reads, keeps and writes the window's state.
 * @param {{ file: string, screen: object, fs?: object, delay?: number }} options `screen`: Electron's, used once the app is ready.
 */
function createWindowKeeper({ file, screen, fs = fsDefault, delay = 400 }) {
  let state;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    state = normalizeWindowState(raw.length < 64 * 1024 ? JSON.parse(raw) : null);
  } catch {
    state = normalizeWindowState(null);
  }
  let timer = null;
  let written = JSON.stringify(state);

  function flush() {
    clearTimeout(timer);
    timer = null;
    const next = JSON.stringify(state);
    if (next === written) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, next, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      written = next;
    } catch { /* the window opens in its usual place next time */ }
  }

  function later() {
    clearTimeout(timer);
    timer = setTimeout(flush, delay);
    timer.unref?.();
  }

  function note(window) {
    if (window.isDestroyed()) return;
    // A minimised window has no place of its own worth keeping.
    if (window.isMinimized()) return;
    // The size to go back to, also while the window fills the screen.
    const next = normalizeWindowState({ bounds: window.getNormalBounds(), maximized: window.isMaximized(), fullScreen: window.isFullScreen() });
    state = { ...next, bounds: next.bounds || state.bounds, zoom: state.zoom };
  }

  return {
    /** The size and place for a new BrowserWindow. */
    placement() {
      let displays = [];
      let primary = null;
      try {
        displays = screen.getAllDisplays();
        primary = screen.getPrimaryDisplay();
      } catch { /* no screen yet: the usual size */ }
      return placeWindow(state, displays, primary);
    },
    /** Follows a window: every move and resize is kept, and written a moment later. */
    attach(window) {
      const changed = () => { note(window); later(); };
      for (const event of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) window.on(event, changed);
      window.on('close', () => { note(window); flush(); });
    },
    /** Fills the screen again if it did when it was last closed. Called as the window is shown. */
    restore(window) {
      if (state.fullScreen) window.setFullScreen(true);
      else if (state.maximized) window.maximize();
    },
    zoom: () => state.zoom,
    setZoom(value) {
      state = { ...state, zoom: normalizeZoom(value) };
      later();
      return state.zoom;
    },
    flush,
  };
}

/**
 * Zoom for a window: ⌘/Ctrl with + − 0 (also = and the number pad) and Ctrl+wheel, remembered.
 * @param {{ window: object, keeper: object, platform?: string, onChange?: (zoom: number, shown: boolean) => void }} options
 *   onChange: the zoom now; `shown` is true when the user just changed it (a note says so).
 * @returns {(direction: 'in'|'out'|'reset') => void} what the View menu runs
 */
function attachZoom({ window, keeper, platform = process.platform, onChange = () => {} }) {
  const contents = window.webContents;
  let wheelAt = 0;

  function set(zoom, shown) {
    if (window.isDestroyed() || contents.isDestroyed()) return;
    contents.setZoomFactor(zoom);
    if (platform === 'darwin' && typeof window.setWindowButtonPosition === 'function') window.setWindowButtonPosition(lightsAt(zoom));
    onChange(zoom, shown);
  }

  function step(direction) {
    set(keeper.setZoom(nextZoom(keeper.zoom() ?? 1, direction)), true);
  }

  contents.on('before-input-event', (event, input) => {
    const direction = zoomKey(input, platform);
    if (!direction) return;
    // Also keeps the menu's own accelerator from zooming a second time.
    event.preventDefault();
    step(direction);
  });
  contents.on('zoom-changed', (_event, direction) => {
    // One step for a turn of the wheel, however many notches it reports.
    if (Date.now() - wheelAt < 120) return;
    wheelAt = Date.now();
    step(direction);
  });
  contents.on('did-finish-load', () => {
    const zoom = keeper.zoom() ?? keeper.setZoom(contents.getZoomFactor());
    set(zoom, false);
  });
  return step;
}

module.exports = {
  createWindowKeeper, attachZoom, placeWindow, minimumSize, normalizeWindowState, normalizeZoom, nextZoom, zoomKey,
  windowBackground, windowFrame, overlayFor, themeSource, lightsAt, DEFAULT_SIZE, MIN_SIZE, ZOOM_STEPS, BACKGROUND,
};
