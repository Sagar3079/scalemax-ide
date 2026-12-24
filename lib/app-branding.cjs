'use strict';

// Everything the operating system shows about the app says "ScaleMax IDE", so it never reads
// like ScaleMax Studio (a separate app from the same company, also in /Applications).
//
// app.name deliberately stays "scalemax-ide" (the package name): Electron names
// the userData folder after it, which holds the settings and the key that
// encrypts saved secrets (secrets.key), so renaming it would orphan existing
// keys and settings. Instead, every label that Electron would otherwise derive
// from app.name (About / Hide / Quit, the About panel) is set explicitly here.
const path = require('node:path');

const APP_NAME = 'ScaleMax IDE';
// The company: the website and the copyright line.
const COMPANY = 'ScaleMax';
const WEBSITE = 'https://scalemax.pro';
const ICON_PATH = path.join(__dirname, '..', 'assets', 'icons', 'icon.png');

// The window's own commands (src/shortcuts.mjs runs them; the window handles the keys itself and
// stops the event, so a menu item acts only when it is clicked or the page did not take the key).
// [command, label, accelerator]; the side panel's tabs and two pages have no key of their own.
const VIEW_ITEMS = [
  ['view:home', 'Home', 'CmdOrCtrl+B'],
  ['view:automation', 'Schedule'],
  ['view:add-ons', 'Add-ons'],
  null,
  ['toggle-side', 'Side Panel', 'CmdOrCtrl+J'],
  ['side:files', 'Files'],
  ['side:changes', 'Changes'],
  ['side:terminal', 'Terminal'],
  ['side:usage', 'Usage'],
];
const MENU_COMMANDS = new Set([
  'new-task', 'close-tab', 'reopen-tab', 'preferences', 'search', 'recent-sessions', 'focus-composer', 'toggle-plan', 'find', 'next-task', 'previous-task', 'shortcuts',
  ...VIEW_ITEMS.filter(Boolean).map(([command]) => command),
]);

/**
 * Runs a window command in the page: a DOM event src/app.js listens for. The name is one of
 * MENU_COMMANDS (never text from elsewhere), so the script is fixed. Close Tab in another window
 * than the app's (`mainWindow`: it has no tabs of ours) closes that window.
 */
function sendCommand(browserWindow, command, mainWindow = null) {
  if (!MENU_COMMANDS.has(command)) return;
  if (command === 'close-tab' && mainWindow && browserWindow && browserWindow !== mainWindow) {
    if (!browserWindow.isDestroyed?.()) browserWindow.close();
    return;
  }
  const contents = browserWindow && !browserWindow.isDestroyed?.() ? browserWindow.webContents : null;
  if (!contents || contents.isDestroyed?.()) return;
  const script = `document.dispatchEvent(new CustomEvent('scalemax:command', { detail: ${JSON.stringify(command)} }))`;
  void Promise.resolve(contents.executeJavaScript(script)).catch(() => {});
}

/**
 * Application menu template. Edit/View/Window use Electron's roles, so copy, paste and undo keep working.
 * `zoom(browserWindow, 'in' | 'out' | 'reset')` is the app's own zoom (lib/window-state.cjs), which is
 * remembered; its keys are taken before the menu sees them.
 */
function buildMenuTemplate({ platform = process.platform, openExternal = () => {}, runCommand = sendCommand, zoom = () => {} } = {}) {
  const mac = platform === 'darwin';
  const command = (id, label, accelerator) => ({
    id: `command:${id}`, label, ...(accelerator ? { accelerator } : {}), click: (_item, browserWindow) => runCommand(browserWindow, id),
  });
  const zoomItem = (direction, label, accelerator) => ({
    id: `zoom:${direction}`, label, accelerator, click: (_item, browserWindow) => zoom(browserWindow, direction),
  });
  const help = {
    role: 'help',
    submenu: [
      { label: `${COMPANY} Website`, click: () => openExternal(WEBSITE) },
      command('shortcuts', 'Keyboard Shortcuts', 'CmdOrCtrl+/'),
    ],
  };
  const edit = {
    role: 'editMenu',
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'pasteAndMatchStyle', label: 'Paste as Plain Text' },
      { role: 'delete' },
      { role: 'selectAll' },
      { type: 'separator' },
      command('find', 'Find…', 'CmdOrCtrl+F'),
      ...(mac ? [{ type: 'separator' }, { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] }] : []),
    ],
  };
  const preferences = command('preferences', 'Settings…', 'CmdOrCtrl+,');
  const file = {
    role: 'fileMenu',
    label: 'File',
    submenu: [
      command('new-task', 'New Chat', 'CmdOrCtrl+N'),
      command('reopen-tab', 'Reopen Closed Tab', 'CmdOrCtrl+Shift+T'),
      { type: 'separator' },
      command('search', 'Search…', 'CmdOrCtrl+K'),
      command('recent-sessions', 'Recent Chats…', 'CmdOrCtrl+Shift+O'),
      ...(mac ? [] : [{ type: 'separator' }, preferences]),
      { type: 'separator' },
      // The key people close a tab with never closes the window (or, off a Mac, the app).
      command('close-tab', 'Close Tab', 'CmdOrCtrl+W'),
      { role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' },
      ...(mac ? [] : [{ role: 'quit' }]),
    ],
  };
  const view = {
    role: 'viewMenu',
    label: 'View',
    submenu: [
      ...VIEW_ITEMS.map((item) => (item ? command(...item) : { type: 'separator' })),
      { type: 'separator' },
      command('next-task', 'Next Tab', 'CmdOrCtrl+Shift+]'),
      command('previous-task', 'Previous Tab', 'CmdOrCtrl+Shift+['),
      command('focus-composer', 'Focus Message Box', 'CmdOrCtrl+L'),
      command('toggle-plan', 'Build or Plan', 'CmdOrCtrl+.'),
      { type: 'separator' },
      { role: 'reload' },
      { role: 'forceReload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      zoomItem('reset', 'Actual Size', 'CmdOrCtrl+0'),
      zoomItem('in', 'Zoom In', 'CmdOrCtrl+Plus'),
      zoomItem('out', 'Zoom Out', 'CmdOrCtrl+-'),
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
  // Off a Mac the system's own Window menu closes the window with Ctrl+W, which closes a tab here.
  const windowMenu = mac ? { role: 'windowMenu' } : { role: 'windowMenu', label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] };
  const common = [file, edit, view, windowMenu, help];
  if (!mac) return common;
  return [
    {
      // macOS always titles this menu with the bundle name (CFBundleName): "ScaleMax IDE" in the
      // packaged app and in `npm start` (build/dev-app.cjs).
      label: APP_NAME,
      submenu: [
        { role: 'about', label: `About ${APP_NAME}` },
        { type: 'separator' },
        preferences,
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: `Hide ${APP_NAME}` },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: `Quit ${APP_NAME}` },
      ],
    },
    ...common,
  ];
}

/**
 * Options for app.setAboutPanelOptions. The packaged app leaves out `version`, so macOS shows the
 * bundle's build number (CFBundleVersion, set per build by `npm run build`) after the version.
 */
function aboutPanelOptions({ version, packaged = false, year = new Date().getFullYear() }) {
  return {
    applicationName: APP_NAME,
    applicationVersion: version,
    ...(packaged ? {} : { version }),
    copyright: `Copyright © ${year} ${COMPANY}`,
    website: WEBSITE,
    iconPath: ICON_PATH,
  };
}

/**
 * Applies the name and icon at startup. The Dock icon is set only for unpackaged runs; the
 * packaged app already carries the icon in its bundle (assets/icons/icon.icns).
 */
function applyBranding({ app, Menu, shell, platform = process.platform, zoom, mainWindow = () => null }) {
  app.setAboutPanelOptions(aboutPanelOptions({ version: app.getVersion(), packaged: app.isPackaged }));
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate({ platform, openExternal: (url) => shell.openExternal(url), zoom,
    runCommand: (browserWindow, command) => sendCommand(browserWindow, command, mainWindow()) })));
  if (platform === 'darwin' && app.dock && !app.isPackaged) app.dock.setIcon(ICON_PATH);
}

module.exports = { APP_NAME, COMPANY, WEBSITE, ICON_PATH, MENU_COMMANDS, buildMenuTemplate, sendCommand, aboutPanelOptions, applyBranding };
