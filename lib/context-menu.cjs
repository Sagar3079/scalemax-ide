'use strict';

/**
 * The right-click menus (Electron's native menu, opened from a page's 'context-menu' event).
 *
 * contextMenuTemplate and browserMenuTemplate are pure: they take what Chromium says was clicked
 * and the actions to run, and return the items. Nothing on the page decides what an item does: a
 * link is only offered when it is a web or mail address, and a picture is only saved from the
 * app's own media folder by its id (checked again when it is saved) or from its own data: bytes.
 */

const MEDIA_URL = /^scalemax-media:\/\/(m-[a-f0-9]{16})(?:\/|$)/i;
const DATA_PICTURE = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i;
const MAX_DATA_PICTURE = 64 * 1024 * 1024;
const MAX_SUGGESTIONS = 4;
const MAX_SEARCH = 300;

const text = (value) => (typeof value === 'string' ? value : '');

/** A web or mail address worth offering, or ''. */
function linkOf(value) {
  const url = text(value);
  return url.length <= 8192 && /^(https?:\/\/|mailto:)/i.test(url) ? url : '';
}

/** The plain address of a mailto: link ("a@b.com"), or ''. */
function mailOf(url) {
  if (!/^mailto:/i.test(url)) return '';
  const raw = url.slice(7).split('?')[0];
  try { return decodeURIComponent(raw); } catch { return raw; }
}

/** Where a picture or video lives: { id } in the media folder, { data, ext } in its own address, or null. */
function pictureSource(src) {
  const url = text(src);
  const id = MEDIA_URL.exec(url)?.[1];
  if (id) return { id: id.toLowerCase() };
  if (url.length > MAX_DATA_PICTURE) return null;
  const data = DATA_PICTURE.exec(url);
  return data ? { data: data[2], ext: data[1].toLowerCase().replace('jpeg', 'jpg') } : null;
}

/** A selection as a menu label: one line, at most 28 characters. "&" is doubled: alone it marks a key on Windows. */
function shortSelection(value, max = 28) {
  const line = text(value).replace(/\s+/g, ' ').trim();
  const short = [...line].length > max ? `${[...line].slice(0, max - 1).join('').trimEnd()}…` : line;
  return short.replace(/&/g, '&&');
}

/** The web search for a selection. */
function searchUrl(selection) {
  const query = [...text(selection).replace(/\s+/g, ' ').trim()].slice(0, MAX_SEARCH).join('');
  return `https://www.google.com/search?q=${encodeURIComponent(query.isWellFormed?.() === false ? query.toWellFormed() : query)}`;
}

/** Joins groups of items with a line between the ones that have any. */
function joined(groups) {
  const out = [];
  for (const group of groups) {
    if (!group.length) continue;
    if (out.length) out.push({ type: 'separator' });
    out.push(...group);
  }
  return out;
}

function editItems(flags = {}) {
  const undo = [];
  if (flags.canUndo) undo.push({ label: 'Undo', role: 'undo' });
  if (flags.canRedo) undo.push({ label: 'Redo', role: 'redo' });
  return [
    undo,
    [
      { label: 'Cut', role: 'cut', enabled: flags.canCut === true },
      { label: 'Copy', role: 'copy', enabled: flags.canCopy === true },
      { label: 'Paste', role: 'paste', enabled: flags.canPaste === true },
      { label: 'Paste as plain text', role: 'pasteAndMatchStyle', enabled: flags.canPaste === true },
      { label: 'Select all', role: 'selectAll', enabled: flags.canSelectAll !== false },
    ],
  ];
}

/**
 * The menu of the app's own window.
 * @param {object} params what Chromium says was clicked (the 'context-menu' event's params)
 * @param {{ platform?: string, under?: string[], actions?: Record<string, Function> }} options
 *   under: what the page says is there when nothing is selected: 'code' (a code block) and/or
 *   'message' (a message);
 *   actions: suggest(word), learn(word), lookUp(), search(selection), open(url), copyText(text),
 *   copyPicture(), savePicture(source, kind), copyUnder('code'|'message').
 */
function contextMenuTemplate(params = {}, { platform = process.platform, under = [], actions = {} } = {}) {
  const run = (name, ...args) => () => actions[name]?.(...args);
  const flags = params.editFlags && typeof params.editFlags === 'object' ? params.editFlags : {};
  const selection = text(params.selectionText).trim();

  if (params.isEditable === true) {
    const secret = params.formControlType === 'input-password';
    const spelling = [];
    const word = secret ? '' : text(params.misspelledWord).trim();
    if (word) {
      const suggestions = (Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions : [])
        .filter((item) => typeof item === 'string' && item).slice(0, MAX_SUGGESTIONS);
      for (const item of suggestions) spelling.push({ label: item.replace(/&/g, '&&'), click: run('suggest', item) });
      if (!suggestions.length) spelling.push({ label: 'No spelling suggestions', enabled: false });
      spelling.push({ label: 'Add to dictionary', click: run('learn', word) });
    }
    return joined([spelling, ...editItems(flags)]);
  }

  const groups = [];
  const link = linkOf(params.linkURL);
  if (link) {
    const mail = mailOf(link);
    groups.push(mail
      ? [{ label: 'Write an email', click: run('open', link) }, { label: 'Copy email address', click: run('copyText', mail) }]
      : [{ label: 'Open link', click: run('open', link) }, { label: 'Copy link', click: run('copyText', link) }]);
  }

  if (params.mediaType === 'image' || params.mediaType === 'video') {
    const picture = params.mediaType === 'image';
    const source = pictureSource(params.srcURL);
    // Only what the app made or was given: not its own icons and logos.
    if (source) {
      const items = [];
      if (picture && params.hasImageContents !== false) items.push({ label: 'Copy picture', click: run('copyPicture') });
      items.push({ label: picture ? 'Save picture as…' : 'Save video as…', click: run('savePicture', source, picture ? 'picture' : 'video') });
      groups.push(items);
    }
  }

  if (selection) {
    const label = shortSelection(selection);
    groups.push([{ label: 'Copy', role: 'copy' }]);
    const more = [];
    if (platform === 'darwin') more.push({ label: `Look up “${label}”`, click: run('lookUp') });
    more.push({ label: `Search the web for “${label}”`, click: run('search', selection) });
    groups.push(more);
  } else if (!link) {
    const items = [];
    if (under.includes('code')) items.push({ label: 'Copy code', click: run('copyUnder', 'code') });
    if (under.includes('message')) items.push({ label: 'Copy message', click: run('copyUnder', 'message') });
    groups.push(items);
  }
  return joined(groups);
}

/**
 * The menu of a page in the ScaleMax Browser. A page there is not the app's: nothing it names is
 * written into the menu, and a link opens the way its own pop-ups do (checked, as a tab).
 * @param {{ canGoBack?: boolean, canGoForward?: boolean, actions?: Record<string, Function> }} options
 *   actions: back(), forward(), reload(), openTab(url), copyText(text).
 */
function browserMenuTemplate(params = {}, { canGoBack = false, canGoForward = false, actions = {} } = {}) {
  const run = (name, ...args) => () => actions[name]?.(...args);
  if (params.isEditable === true) return joined(editItems(params.editFlags || {}));
  const groups = [];
  const link = linkOf(params.linkURL);
  if (link) {
    const mail = mailOf(link);
    groups.push(mail
      ? [{ label: 'Copy email address', click: run('copyText', mail) }]
      : [{ label: 'Open link in new tab', click: run('openTab', link) }, { label: 'Copy link', click: run('copyText', link) }]);
  }
  if (text(params.selectionText).trim()) groups.push([{ label: 'Copy', role: 'copy' }]);
  groups.push([
    { label: 'Back', enabled: canGoBack, click: run('back') },
    { label: 'Forward', enabled: canGoForward, click: run('forward') },
    { label: 'Reload', click: run('reload') },
  ]);
  return joined(groups);
}

/** What the page wrote down about the last right-click (src/window-ui.js), read by a fixed script. */
const UNDER_SCRIPT = "String(document.documentElement.dataset.smUnder || '')";

/** Where a menu opened from the keyboard goes; a mouse's menu opens at the pointer. */
function popupPlace(params = {}) {
  if (params.menuSourceType !== 'keyboard') return {};
  return Number.isFinite(params.x) && Number.isFinite(params.y) ? { x: Math.round(params.x), y: Math.round(params.y) } : {};
}

/**
 * Gives a window's page its right-click menu.
 * @param {object} options
 * @param {object} options.window a BrowserWindow
 * @param {object} options.Menu Electron's Menu
 * @param {object} options.clipboard Electron's clipboard
 * @param {(url: string) => void} options.openExternal opens a web or mail address in the user's browser
 * @param {(source: object, kind: string) => void} options.savePicture asks where, and saves (main.js)
 * @param {(what: string) => void} options.copyUnder the page copies the block or message that was clicked
 */
function attachContextMenu({ window, Menu, clipboard, openExternal, savePicture, copyUnder, platform = process.platform }) {
  const contents = window.webContents;
  contents.on('context-menu', (_event, params) => {
    void (async () => {
      let under = [];
      if (!params.isEditable && !text(params.selectionText).trim()) {
        try {
          under = String(await contents.executeJavaScript(UNDER_SCRIPT)).split(' ').filter((item) => item === 'code' || item === 'message');
        } catch { under = []; }
      }
      if (contents.isDestroyed?.() || window.isDestroyed?.()) return;
      const template = contextMenuTemplate(params, {
        platform, under,
        actions: {
          suggest: (word) => contents.replaceMisspelling(word),
          learn: (word) => contents.session.addWordToSpellCheckerDictionary(word),
          lookUp: () => contents.showDefinitionForSelection(),
          search: (selection) => openExternal(searchUrl(selection)),
          open: (url) => openExternal(url),
          copyText: (value) => clipboard.writeText(value),
          copyPicture: () => contents.copyImageAt(params.x, params.y),
          savePicture,
          copyUnder,
        },
      });
      if (template.length) Menu.buildFromTemplate(template).popup({ window, ...popupPlace(params) });
    })();
  });
}

/** The languages to check spelling in: the system's, of the ones Chromium has (Windows and Linux; macOS picks its own). */
function spellingLanguages(wanted, available) {
  const have = new Map((Array.isArray(available) ? available : []).map((code) => [String(code).toLowerCase(), code]));
  const out = [];
  for (const code of Array.isArray(wanted) ? wanted : []) {
    const full = String(code).replace('_', '-').toLowerCase();
    const parts = full.split('-');
    // "hi-Latn-IN" → hi-in → hi; "en-IN" has no dictionary of its own → any English.
    const match = have.get(full) || (parts.length > 2 ? have.get(`${parts[0]}-${parts.at(-1)}`) : '') || have.get(parts[0])
      || (parts[0] === 'en' ? have.get(/^en-(in|au|nz|za|ie)$/.test(full) ? 'en-gb' : 'en-us') : '')
      || [...have].find(([key]) => key.startsWith(`${parts[0]}-`))?.[1];
    if (match && !out.includes(match)) out.push(match);
  }
  return out.slice(0, 4);
}

module.exports = {
  contextMenuTemplate, browserMenuTemplate, attachContextMenu, spellingLanguages, pictureSource, searchUrl, linkOf, mailOf,
  shortSelection, popupPlace, UNDER_SCRIPT,
};
