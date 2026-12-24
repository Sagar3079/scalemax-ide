'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  createWindowKeeper, attachZoom, placeWindow, minimumSize, normalizeWindowState, normalizeZoom, nextZoom, zoomKey,
  windowBackground, windowFrame, overlayFor, themeSource, lightsAt,
} = require('../lib/window-state.cjs');
const { badgeCount, dotPixels, createWindowSetup } = require('../lib/window-setup.cjs');

const screenOf = (x, y, width, height) => ({ workArea: { x, y, width, height } });
const LAPTOP = screenOf(0, 25, 1440, 815);
const SECOND = screenOf(1440, 0, 1920, 1040);
const saved = (bounds, extra = {}) => normalizeWindowState({ bounds, ...extra });

test('a first start: the usual size in the middle, never bigger than the screen', () => {
  assert.deepEqual(placeWindow(saved(null), [LAPTOP], LAPTOP), { width: 1200, height: 800, minWidth: 900, minHeight: 560 });
  // A 1366 × 768 laptop at 125%: the window fits, and so does its message box.
  const small = screenOf(0, 0, 1093, 574);
  assert.deepEqual(placeWindow(saved(null), [small], small), { width: 1093, height: 574, minWidth: 900, minHeight: 560 });
  const tiny = screenOf(0, 0, 800, 480);
  assert.deepEqual(placeWindow(saved(null), [tiny], tiny), { width: 800, height: 480, minWidth: 800, minHeight: 480 });
  assert.deepEqual(minimumSize(undefined), { width: 900, height: 560 });
});

test('it comes back where it was, on the screen it was on', () => {
  const there = { x: 1600, y: 100, width: 1300, height: 900 };
  assert.deepEqual(placeWindow(saved(there), [LAPTOP, SECOND], LAPTOP), { ...there, minWidth: 900, minHeight: 560 });
});

test('a screen that is gone brings it back to the main one, at its size if that fits', () => {
  assert.deepEqual(placeWindow(saved({ x: 1600, y: 100, width: 1300, height: 900 }), [LAPTOP], LAPTOP),
    { width: 1300, height: 815, minWidth: 900, minHeight: 560 });
  // Only a corner of it would show: the same.
  assert.equal('x' in placeWindow(saved({ x: 1400, y: 60, width: 1000, height: 700 }), [LAPTOP], LAPTOP), false);
  // Its title bar above the screen could not be taken hold of.
  assert.equal('x' in placeWindow(saved({ x: 100, y: -300, width: 1000, height: 700 }), [LAPTOP], LAPTOP), false);
});

test('a window hanging off its screen is moved in, so the message box can be reached', () => {
  assert.deepEqual(placeWindow(saved({ x: 900, y: 400, width: 1000, height: 700 }), [LAPTOP], LAPTOP),
    { x: 440, y: 140, width: 1000, height: 700, minWidth: 900, minHeight: 560 });
});

test('a broken file is a first start', () => {
  for (const value of [null, 7, 'x', [], {}, { bounds: { x: 0, y: 0, width: 'wide', height: 5 } }, { bounds: { x: 1e9, y: 0, width: 900, height: 700 } }, { bounds: { x: 0, y: 0, width: 3, height: 3 }, zoom: 'big' }]) {
    assert.deepEqual(normalizeWindowState(value), { bounds: null, maximized: false, fullScreen: false, zoom: null });
  }
});

test('zoom goes 80, 90, 100, 110, 125, 150 and stops at the ends', () => {
  let zoom = 1;
  const seen = [];
  for (let i = 0; i < 5; i += 1) { zoom = nextZoom(zoom, 'in'); seen.push(zoom); }
  for (let i = 0; i < 7; i += 1) { zoom = nextZoom(zoom, 'out'); seen.push(zoom); }
  assert.deepEqual(seen, [1.1, 1.25, 1.5, 1.5, 1.5, 1.25, 1.1, 1, 0.9, 0.8, 0.8, 0.8]);
  assert.equal(nextZoom(1.5, 'reset'), 1);
  assert.equal(normalizeZoom(1.2), 1.25, 'what an older version left is taken to the nearest step');
  assert.equal(normalizeZoom(NaN), 1);
});

test('the zoom keys: + = − 0, the number pad too, with ⌘ on a Mac and Ctrl elsewhere', () => {
  const key = (name, extra = {}) => ({ type: 'keyDown', key: name, code: '', control: false, meta: false, alt: false, shift: false, ...extra });
  const mac = (name, extra) => zoomKey(key(name, { meta: true, ...extra }), 'darwin');
  const pc = (name, extra) => zoomKey(key(name, { control: true, ...extra }), 'win32');
  for (const press of [mac, pc]) {
    assert.equal(press('='), 'in');
    assert.equal(press('+', { shift: true }), 'in');
    assert.equal(press('+', { code: 'NumpadAdd' }), 'in');
    assert.equal(press('-'), 'out');
    assert.equal(press('-', { code: 'NumpadSubtract' }), 'out');
    assert.equal(press('0'), 'reset');
    assert.equal(press('0', { code: 'Numpad0' }), 'reset');
    assert.equal(press('k'), '');
    assert.equal(press('-', { alt: true }), '');
  }
  assert.equal(zoomKey(key('=', { control: true }), 'darwin'), '');
  assert.equal(zoomKey(key('='), 'linux'), '');
  assert.equal(zoomKey({ ...key('=', { meta: true }), type: 'keyUp' }, 'darwin'), '');
});

test('the dark theme starts dark, and the lights stay in the middle of the strip at any zoom', () => {
  assert.equal(windowBackground('dark', false), '#0b0c10');
  assert.equal(windowBackground('system', true), '#0b0c10');
  assert.equal(windowBackground('system', false), '#f4f4f6');
  assert.equal(windowBackground('light', true), '#f4f4f6');
  assert.equal(windowBackground(undefined, true), '#f4f4f6');
  assert.deepEqual(['light', 'dark', 'system', 'nonsense', undefined].map(themeSource), ['light', 'dark', 'system', 'light', 'light']);
  assert.deepEqual(lightsAt(1), { x: 14, y: 11 });
  assert.deepEqual(lightsAt(1.5), { x: 14, y: 20 });
  assert.deepEqual(lightsAt(0.8), { x: 14, y: 7 });
  // The page's own colours (src/tokens.css) are the ones behind it, and so are the strip's heights.
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'tokens.css'), 'utf8');
  const [light, dark] = [css.slice(css.indexOf(':root {'), css.indexOf('[data-theme="dark"]')), css.slice(css.indexOf('[data-theme="dark"]'))];
  assert.match(light, /--bg-deep: #f4f4f6;/);
  assert.match(dark, /--bg-deep: #0b0c10;/);
  assert.match(light, /--strip-h: 36px;/);
  assert.match(light, /\[data-platform="win"\] \{\n  --strip-h: 40px;/);
  // The window's buttons on Windows have the muted words' colour.
  assert.match(light, new RegExp(`--text-muted: ${overlayFor('light', true, 1).symbolColor};`));
  assert.match(dark, new RegExp(`--text-muted: ${overlayFor('dark', false, 1).symbolColor};`));
});

test('the frame: one bar with the page\'s strip on a Mac and on Windows, the system\'s own on Linux', () => {
  assert.deepEqual(windowFrame('darwin', { theme: 'light', zoom: 1.5 }), { titleBarStyle: 'hiddenInset', trafficLightPosition: lightsAt(1.5) });
  const windows = windowFrame('win32', { theme: 'system', systemDark: true, zoom: 1 });
  assert.equal(windows.titleBarStyle, 'hidden');
  assert.deepEqual(windows.titleBarOverlay, { color: '#0b0c10', symbolColor: '#9fa2ae', height: 40 });
  assert.equal(windows.autoHideMenuBar, true);
  assert.deepEqual(windowFrame('linux', { theme: 'dark', zoom: 1 }), { autoHideMenuBar: true });
  assert.equal(overlayFor('light', true, 1.25).height, 50, 'as high as the strip at that zoom');
});

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.bounds = { x: 10, y: 40, width: 1000, height: 700 };
    this.calls = [];
    this.webContents = Object.assign(new EventEmitter(), {
      factor: 1.2, sent: [], isDestroyed: () => false, getZoomFactor() { return this.factor; }, setZoomFactor(value) { this.factor = value; },
      send(...args) { this.sent.push(args); }, session: { availableSpellCheckerLanguages: ['en-US'], setSpellCheckerLanguages() {} },
    });
  }
  isDestroyed() { return false; }
  isMinimized() { return this.minimized === true; }
  isMaximized() { return this.maximized === true; }
  isFullScreen() { return this.full === true; }
  isFocused() { return this.focused === true; }
  getNormalBounds() { return this.bounds; }
  maximize() { this.calls.push('maximize'); }
  setFullScreen(on) { this.calls.push(`full ${on}`); }
  show() { this.calls.push('show'); }
  flashFrame(on) { this.calls.push(`flash ${on}`); }
  setOverlayIcon(icon, text) { this.calls.push(`overlay ${icon ? 'dot' : 'none'} ${text}`.trim()); }
  setBackgroundColor(colour) { this.calls.push(`colour ${colour}`); }
  setTitleBarOverlay(look) { this.calls.push(`overlay ${look.color} ${look.symbolColor} ${look.height}`); }
  setWindowButtonPosition(place) { this.calls.push(`lights ${place.x},${place.y}`); }
}

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-window-'));
  return { dir, file: path.join(dir, 'window.json') };
}

test('the window is remembered from one start to the next', () => {
  const { dir, file } = tempFile();
  const screen = { getAllDisplays: () => [LAPTOP], getPrimaryDisplay: () => LAPTOP };
  const first = createWindowKeeper({ file, screen, delay: 1 });
  assert.deepEqual(first.placement(), { width: 1200, height: 800, minWidth: 900, minHeight: 560 });
  const window = new FakeWindow();
  first.attach(window);
  window.emit('move');
  first.setZoom(1.1);
  window.maximized = true;
  window.emit('close');
  assert.deepEqual(fs.readdirSync(dir), ['window.json'], 'written whole, nothing left beside it');
  const second = createWindowKeeper({ file, screen });
  assert.deepEqual(second.placement(), { x: 10, y: 40, width: 1000, height: 700, minWidth: 900, minHeight: 560 });
  assert.equal(second.zoom(), 1.1);
  const again = new FakeWindow();
  second.restore(again);
  assert.deepEqual(again.calls, ['maximize']);
  // Minimised: the place it had stays.
  second.attach(again);
  again.minimized = true;
  again.bounds = { x: -32000, y: -32000, width: 1000, height: 700 };
  again.emit('close');
  assert.deepEqual(createWindowKeeper({ file, screen }).placement().x, 10);
  // A full screen window comes back full screen.
  const full = new FakeWindow();
  full.full = true;
  second.attach(full);
  full.emit('enter-full-screen');
  second.flush();
  const third = new FakeWindow();
  createWindowKeeper({ file, screen }).restore(third);
  assert.deepEqual(third.calls, ['full true']);
  fs.writeFileSync(file, '{"bounds":');
  assert.equal('x' in createWindowKeeper({ file, screen }).placement(), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('zoom: the keys change it once, the menu too, and it is there again after a load', () => {
  let kept = null;
  const keeper = { zoom: () => kept, setZoom: (value) => { kept = normalizeZoom(value); return kept; } };
  const window = new FakeWindow();
  const told = [];
  const step = attachZoom({ window, keeper, platform: 'darwin', onChange: (zoom, shown) => told.push([zoom, shown]) });
  // What an older version left in Chromium is taken over, quietly.
  window.webContents.emit('did-finish-load');
  assert.deepEqual(told, [[1.25, false]]);
  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  window.webContents.emit('before-input-event', event, { type: 'keyDown', key: '0', meta: true });
  window.webContents.emit('before-input-event', event, { type: 'keyDown', key: 'a', meta: true });
  step('in');
  assert.equal(prevented, 1, 'the menu\'s accelerator does not zoom a second time');
  assert.deepEqual(told.slice(1), [[1, true], [1.1, true]]);
  assert.equal(window.webContents.factor, 1.1);
  assert.equal(window.calls.at(-1), 'lights 14,13');
  // A fast wheel is one step.
  window.webContents.emit('zoom-changed', {}, 'in');
  window.webContents.emit('zoom-changed', {}, 'in');
  assert.equal(kept, 1.25);
});

test('the badge: the Dock on a Mac, a dot and a blink on Windows; nonsense counts as none', () => {
  assert.deepEqual([{ count: 3 }, { count: 1e6 }, { count: -1 }, { count: 'x' }, null, 4].map(badgeCount), [3, 99, 0, 0, 0, 0]);
  assert.equal(dotPixels(16).length, 16 * 16 * 4);
  const window = new FakeWindow();
  const dock = [];
  const electron = {
    app: { getPath: () => os.tmpdir(), dock: { setBadge: (text) => dock.push(text) }, setBadgeCount: (count) => dock.push(count) },
    nativeImage: { createFromBitmap: () => ({}) }, nativeTheme: { shouldUseDarkColors: true, themeSource: 'system' }, screen: {},
  };
  const setup = (platform, theme = 'light') => createWindowSetup({ electron, mainWindow: () => window, theme: () => theme, media: () => ({}), platform });
  setup('darwin').badge({ count: 2 });
  setup('darwin').badge({ count: 0 });
  setup('linux').badge({ count: 1 });
  assert.deepEqual(dock, ['2', '', 1]);
  window.calls = [];
  setup('win32').badge({ count: 1 });
  window.focused = true;
  setup('win32').badge({ count: 0 });
  assert.deepEqual(window.calls, ['overlay dot 1 new reply', 'flash true', 'overlay none', 'flash false']);
  // The theme reaches what the system draws.
  window.calls = [];
  setup('darwin', 'dark').applyTheme();
  assert.equal(electron.nativeTheme.themeSource, 'dark');
  assert.deepEqual(window.calls, ['colour #0b0c10']);
  // Windows: the colours behind the window's buttons follow too.
  window.calls = [];
  setup('win32', 'dark').applyTheme();
  assert.deepEqual(window.calls, ['colour #0b0c10', 'overlay #0b0c10 #9fa2ae 40']);
});

test('Windows: the strip\'s menu button opens the app\'s menu under itself, also on a zoomed page', () => {
  const { dir } = tempFile();
  const shown = [];
  const window = new FakeWindow();
  const electron = {
    app: { getPath: () => dir }, nativeTheme: {}, screen: {},
    Menu: { getApplicationMenu: () => ({ popup: (options) => shown.push(options) }) },
  };
  fs.writeFileSync(path.join(dir, 'window.json'), JSON.stringify({ zoom: 1.5 }));
  const setup = createWindowSetup({ electron, mainWindow: () => window, theme: () => 'light', media: () => ({}), platform: 'win32' });
  assert.deepEqual(setup.menu({ x: 8, y: 34 }), { shown: true });
  assert.deepEqual(shown, [{ window, x: 12, y: 51 }]);
  setup.menu({ x: 'a', y: -4 });
  assert.deepEqual([shown[1].x, shown[1].y], [0, 0]);
  electron.Menu.getApplicationMenu = () => null;
  assert.deepEqual(setup.menu({ x: 1, y: 1 }), { shown: false });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a picture is saved from the media folder by its id, and only if it is there', async () => {
  const window = new FakeWindow();
  const { dir } = tempFile();
  const target = path.join(dir, 'out.png');
  const built = [];
  const electron = {
    app: { getPath: () => dir, getPreferredSystemLanguages: () => ['en-US'] }, clipboard: {}, shell: {}, nativeTheme: {},
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => null },
    Menu: { buildFromTemplate: (template) => { built.push(template); return { popup() {} }; } },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: target }) },
  };
  const have = new Set(['m-0123456789abcdef']);
  const studio = { filePath: (id) => (have.has(id) ? 'x' : null), suggestedName: () => 'a.png', saveAs: (id, file) => fs.writeFileSync(file, id) };
  const setup = createWindowSetup({ electron, mainWindow: () => window, theme: () => 'light', media: () => studio, platform: 'linux' });
  setup.attach(window);
  const click = async (srcURL) => {
    window.webContents.emit('context-menu', {}, { mediaType: 'image', hasImageContents: true, srcURL, selectionText: '', editFlags: {} });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    built.at(-1).find((item) => item.label === 'Save picture as…').click();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  window.webContents.executeJavaScript = async () => '';
  await click('scalemax-media://m-0123456789abcdef/');
  assert.equal(fs.readFileSync(target, 'utf8'), 'm-0123456789abcdef');
  await click('data:image/png;base64,aGVsbG8=');
  assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
  await click('scalemax-media://m-ffffffffffffffff/');
  assert.deepEqual(window.webContents.sent.map(([, event]) => event.message), ['Saved out.png.', 'Saved out.png.', 'That picture is no longer on this computer.']);
  fs.rmSync(dir, { recursive: true, force: true });
});
