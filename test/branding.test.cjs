'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { APP_NAME, ICON_PATH, buildMenuTemplate, sendCommand, aboutPanelOptions, applyBranding } = require('../lib/app-branding.cjs');
const { devAppPaths } = require('../build/dev-app.cjs');

const ROOT = path.join(__dirname, '..');
const labels = (template) => JSON.stringify(template, (key, value) => (typeof value === 'function' ? undefined : value));

test('macOS menu names ScaleMax IDE and keeps the standard edit roles', () => {
  const template = buildMenuTemplate({ platform: 'darwin' });
  const [appMenu, ...rest] = template;
  assert.equal(appMenu.label, 'ScaleMax IDE');
  const byRole = Object.fromEntries(appMenu.submenu.filter((item) => item.role).map((item) => [item.role, item.label]));
  assert.equal(byRole.about, 'About ScaleMax IDE');
  assert.equal(byRole.hide, 'Hide ScaleMax IDE');
  assert.equal(byRole.quit, 'Quit ScaleMax IDE');
  assert.deepEqual(rest.map((menu) => menu.role), ['fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
  assert.doesNotMatch(labels(template), /Electron|scalemax-ide/);
});

test('other platforms get the same menus without the macOS app menu', () => {
  const template = buildMenuTemplate({ platform: 'win32' });
  assert.deepEqual(template.map((menu) => menu.role), ['fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
});

test('the menus list the window\'s commands with their shortcuts, and a click sends the command to that window', () => {
  const sent = [];
  const template = buildMenuTemplate({ platform: 'darwin', runCommand: (win, command) => sent.push([win, command]) });
  const find = (id) => {
    for (const menu of template) {
      const item = (menu.submenu || []).find((entry) => entry.id === id);
      if (item) return { menu: menu.label || menu.role, item };
    }
    return null;
  };
  const preferences = find('command:preferences');
  assert.equal(preferences.menu, 'ScaleMax IDE', 'Settings sit in the app menu on a Mac');
  assert.equal(preferences.item.accelerator, 'CmdOrCtrl+,');
  assert.equal(find('command:new-task').menu, 'File');
  assert.equal(find('command:new-task').item.accelerator, 'CmdOrCtrl+N');
  assert.equal(find('command:search').item.accelerator, 'CmdOrCtrl+K');
  assert.equal(find('command:recent-sessions').item.accelerator, 'CmdOrCtrl+Shift+O');
  assert.equal(find('command:focus-composer').menu, 'View');
  // The digits are the open chats' (in the window only); the places and the side panel's tabs have no key.
  assert.equal(find('command:view:home').item.accelerator, 'CmdOrCtrl+B');
  assert.equal(find('command:toggle-side').item.accelerator, 'CmdOrCtrl+J');
  for (const id of ['view:automation', 'view:add-ons', 'side:files', 'side:changes', 'side:terminal', 'side:usage']) {
    assert.equal(find(`command:${id}`).menu, 'View', id);
    assert.equal('accelerator' in find(`command:${id}`).item, false, id);
  }
  // The View menu keeps Electron's own items (reload, zoom, full screen).
  const view = template.find((menu) => menu.role === 'viewMenu');
  for (const role of ['reload', 'toggleDevTools', 'togglefullscreen']) assert.ok(view.submenu.some((item) => item.role === role), role);
  assert.equal(find('command:find').menu, 'Edit');
  assert.equal(find('command:shortcuts').menu, 'help');
  assert.ok(template.find((menu) => menu.role === 'fileMenu').submenu.some((item) => item.role === 'close'));
  const win = { id: 1 };
  find('command:new-task').item.click({}, win);
  assert.deepEqual(sent, [[win, 'new-task']]);
  // Elsewhere Settings are in the File menu, before Quit.
  const other = buildMenuTemplate({ platform: 'linux' });
  const file = other.find((menu) => menu.role === 'fileMenu').submenu;
  assert.ok(file.some((item) => item.id === 'command:preferences'));
  assert.equal(file.at(-1).role, 'quit');
});

test('the key that closes a tab never closes the window, nor another window than the one it is pressed in', () => {
  const ctrlW = (item) => /^CmdOrCtrl\+W$/.test(item.accelerator || '');
  for (const platform of ['darwin', 'win32', 'linux']) {
    const template = buildMenuTemplate({ platform });
    const items = template.flatMap((menu) => (Array.isArray(menu.submenu) ? menu.submenu : []));
    assert.deepEqual(items.filter(ctrlW).map((item) => item.id), ['command:close-tab'], platform);
    // Electron gives a "close" item without a key of its own Ctrl+W, and so does its whole Window menu off a Mac.
    for (const item of items.filter((entry) => entry.role === 'close')) assert.equal(item.accelerator, 'CmdOrCtrl+Shift+W', platform);
    const window = template.find((menu) => menu.role === 'windowMenu');
    if (platform !== 'darwin') assert.deepEqual(window.submenu.map((item) => item.role), ['minimize', 'zoom'], platform);
  }
  const scripts = [];
  const win = (name) => ({ name, closed: 0, isDestroyed: () => false, close() { this.closed += 1; }, webContents: { isDestroyed: () => false, executeJavaScript: async (script) => { scripts.push([name, script]); } } });
  const main = win('main');
  const browser = win('browser');
  sendCommand(browser, 'close-tab', main);
  assert.equal(browser.closed, 1, 'a window without tabs of ours closes, as its menu says');
  sendCommand(main, 'close-tab', main);
  assert.equal(main.closed, 0);
  assert.deepEqual(scripts.map(([name]) => name), ['main']);
});

test('zoom is the app\'s own, so it is remembered; the Edit menu keeps every editing role', () => {
  const zoomed = [];
  for (const platform of ['darwin', 'win32', 'linux']) {
    const template = buildMenuTemplate({ platform, zoom: (_win, direction) => zoomed.push(direction) });
    const view = template.find((menu) => menu.role === 'viewMenu').submenu;
    for (const direction of ['in', 'out', 'reset']) view.find((item) => item.id === `zoom:${direction}`).click({}, {});
    assert.ok(!view.some((item) => ['zoomIn', 'zoomOut', 'resetZoom'].includes(item.role)));
    const edit = template.find((menu) => menu.role === 'editMenu').submenu;
    for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'selectAll']) assert.ok(edit.some((item) => item.role === role), role);
  }
  assert.deepEqual(zoomed, ['in', 'out', 'reset', 'in', 'out', 'reset', 'in', 'out', 'reset']);
});

test('a menu command reaches the page as a fixed DOM event, and only a known command', async () => {
  const scripts = [];
  const contents = { isDestroyed: () => false, executeJavaScript: async (script) => { scripts.push(script); } };
  const template = buildMenuTemplate({ platform: 'darwin' });
  const item = template.flatMap((menu) => menu.submenu || []).find((entry) => entry.id === 'command:side:files');
  item.click({}, { isDestroyed: () => false, webContents: contents });
  assert.deepEqual(scripts, [`document.dispatchEvent(new CustomEvent('scalemax:command', { detail: "side:files" }))`]);
  // No window (the app is in the Dock without one), or a closed one: nothing happens.
  item.click({}, undefined);
  item.click({}, { isDestroyed: () => true, webContents: contents });
  assert.equal(scripts.length, 1);
});

test('help opens the ScaleMax website', () => {
  const opened = [];
  const help = buildMenuTemplate({ platform: 'darwin', openExternal: (url) => opened.push(url) }).at(-1);
  assert.equal(help.submenu[0].label, 'ScaleMax Website');
  help.submenu[0].click();
  assert.deepEqual(opened, ['https://scalemax.pro']);
});

test('About panel shows ScaleMax IDE and the app version', () => {
  assert.deepEqual(aboutPanelOptions({ version: '1.2.3', year: 2026 }), {
    applicationName: 'ScaleMax IDE',
    applicationVersion: '1.2.3',
    version: '1.2.3',
    copyright: 'Copyright © 2026 ScaleMax',
    website: 'https://scalemax.pro',
    iconPath: ICON_PATH,
  });
  // The packaged app leaves the build number to macOS (CFBundleVersion, set per build).
  const packaged = aboutPanelOptions({ version: '1.0.0-beta.4', packaged: true, year: 2026 });
  assert.equal(packaged.applicationVersion, '1.0.0-beta.4');
  assert.equal('version' in packaged, false);
});

function fakeElectron({ isPackaged }) {
  const calls = { about: null, menu: null, dockIcon: null };
  const app = {
    isPackaged,
    getVersion: () => '1.0.0',
    setAboutPanelOptions: (options) => { calls.about = options; },
    dock: { setIcon: (icon) => { calls.dockIcon = icon; } },
  };
  const Menu = { buildFromTemplate: (template) => ({ template }), setApplicationMenu: (menu) => { calls.menu = menu; } };
  return { app, Menu, shell: { openExternal: () => {} }, calls };
}

test('applyBranding sets the menu, About panel and (unpackaged macOS only) the Dock icon', () => {
  const dev = fakeElectron({ isPackaged: false });
  applyBranding({ ...dev, platform: 'darwin' });
  assert.equal(dev.calls.about.applicationName, APP_NAME);
  assert.equal(dev.calls.menu.template[0].label, APP_NAME);
  assert.equal(dev.calls.dockIcon, ICON_PATH);

  const packaged = fakeElectron({ isPackaged: true });
  applyBranding({ ...packaged, platform: 'darwin' });
  assert.equal(packaged.calls.dockIcon, null);
  assert.equal(dev.calls.about.version, '1.0.0');
  assert.equal('version' in packaged.calls.about, false);

  const linux = fakeElectron({ isPackaged: false });
  applyBranding({ ...linux, platform: 'linux' });
  assert.equal(linux.calls.dockIcon, null);
  assert.equal(linux.calls.menu.template[0].role, 'fileMenu');
});

test('icon files are the rendered agent icon', () => {
  const png = fs.readFileSync(ICON_PATH);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);
  const icns = fs.readFileSync(path.join(ROOT, 'assets/icons/icon.icns'));
  assert.equal(icns.subarray(0, 4).toString(), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  for (const svg of ['scalemax-icon.svg', 'scalemax-icon-small.svg', 'scalemax-mark.svg']) {
    assert.match(fs.readFileSync(path.join(ROOT, 'assets/icons', svg), 'utf8'), /^<svg /, svg);
  }
});

test('the empty chat and About show the ScaleMax Code mark, drawn by the app at 24px', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  for (const id of ['home-mark', 'about-mark']) assert.match(html, new RegExp(`<span id="${id}"[^>]* aria-hidden="true"></span>`), id);
  assert.match(html, /<h1 id="welcome-title"[^>]*>ScaleMax Code<\/h1>/);
  assert.match(html, /<h2 id="about-title">ScaleMax Code<\/h2>/);
  const app = fs.readFileSync(path.join(ROOT, 'src/app.js'), 'utf8');
  assert.match(app, /\[\$\('#home-mark'\), \$\('#about-mark'\)\][\s\S]{0,120}renderProductMark\(\{ size: 24 \}\)/);
  // The app keeps its own mark as an icon file.
  assert.ok(fs.readFileSync(path.join(ROOT, 'assets/icons/scalemax-mark.svg'), 'utf8').match(/<(path|rect) [^>]+\/>/g).length >= 5);
});

test('the branded development runtime stays inside node_modules', () => {
  const paths = devAppPaths(ROOT);
  assert.equal(path.relative(ROOT, paths.app), path.join('node_modules', '.scalemax-dev', 'ScaleMax IDE.app'));
  assert.equal(path.relative(paths.app, paths.executable), path.join('Contents', 'MacOS', 'Electron'));
});
