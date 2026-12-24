'use strict';
// What the window shows in a frame of its own: a PDF, Word, Excel or PowerPoint file (drawn by the
// app's viewer, src/frames/), and web pages (a page of the task's folder, or the HTML of a code
// block). Everything comes from scalemax-page://<token>/, a random address of this run:
//
//   - every token is an origin of its own, in a process of its own, with no bridge: nothing in a
//     frame can reach the app, another frame or a file it was not given;
//   - files of a folder are looked up again for every request by the folder's rules
//     (lib/file-actions.cjs openInFolder): inside it, no links, nothing private;
//   - a page has no internet. Its policy (PAGE_POLICY) only lets it load from its own address, and
//     main.js refuses whatever a frame asks for elsewhere: a request (`requestAllowed`), another
//     address (`navigationAllowed`), a permission, a connection (`connect`). The user can let one page load things from the
//     internet: it then gets an address of its own, with nothing it read or kept before, and of the
//     files next to it only what pages are made of (PARTS), so it has no data of theirs to send off;
//   - macros in an Office file are never looked at, let alone run.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { streamFile, plainError, safeName } = require('./file-actions.cjs');

const SCHEME = 'scalemax-page';
const TOKEN = /^[dw][a-f0-9]{32}$/;
const LIMITS = Object.freeze({
  tokens: 80,
  documentBytes: 100 * 1024 * 1024,
  htmlChars: 4 * 1024 * 1024,
  files: 40,
  fileChars: 2 * 1024 * 1024,
  // The files of a frame that are watched for changes.
  watched: 300,
});

const DOCUMENTS = {
  pdf: 'pdf', docx: 'word', docm: 'word', dotx: 'word', dotm: 'word', xlsx: 'sheet', xlsm: 'sheet', xltx: 'sheet', xltm: 'sheet',
  pptx: 'slides', pptm: 'slides', potx: 'slides', ppsx: 'slides', ppsm: 'slides',
};
const PAGES = new Set(['html', 'htm', 'xhtml']);
const TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', xhtml: 'application/xhtml+xml; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', xml: 'text/xml; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm', pdf: 'application/pdf',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/mp4', gltf: 'model/gltf+json', glb: 'model/gltf-binary',
};

// Scripts, styles, pictures, fonts, sounds and videos: what a page with the internet still gets.
const PARTS = new Set(Object.keys(TYPES).filter((ext) => /^(?:text\/(?:html|css|javascript)|application\/xhtml|image\/|font\/|audio\/|video\/)/.test(TYPES[ext])));

const policy = (parts) => Object.entries(parts).map(([name, value]) => (value ? `${name} ${value}` : name)).join('; ');
const OWN = "'self' 'unsafe-inline' 'unsafe-eval' data: blob:";
const DOCUMENT_POLICY = policy({
  'default-src': "'none'", 'script-src': "'self' 'wasm-unsafe-eval'", 'worker-src': "'self'", 'connect-src': "'self'", 'style-src': "'self' 'unsafe-inline'",
  'img-src': "'self' data: blob:", 'font-src': "'self' data: blob:", 'frame-src': "'none'", 'base-uri': "'none'", 'form-action': "'none'",
});
const PAGE_POLICY = policy({
  'default-src': OWN, 'worker-src': "'self' blob:", 'frame-src': "'self' blob:", 'object-src': "'none'", 'base-uri': "'self'", 'form-action': "'none'",
});
const INTERNET_POLICY = policy({
  'default-src': `${OWN} https:`,
  // No 'self': a page that may use the internet cannot read the files next to it.
  'connect-src': 'https: wss: data: blob:',
  'worker-src': 'blob:', 'frame-src': "'none'", 'object-src': "'none'", 'base-uri': "'none'", 'form-action': "'none'",
});

class PageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PageError';
    this.code = code;
  }
}
const refuse = (code, message) => { throw new PageError(code, message); };
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const extension = (name) => /\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1].toLowerCase() || '';

/** How the viewer draws a file, from its name: 'pdf', 'word', 'sheet', 'slides', or '' when it cannot. */
function documentKind(name) {
  const ext = extension(name);
  return Object.hasOwn(DOCUMENTS, ext) ? DOCUMENTS[ext] : '';
}

/** Whether a page loads something from the internet (a script, a style, a picture; links do not count). */
function usesInternet(html) {
  const text = String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<a\b[^>]*>/gi, '').replace(/<link\b[^>]*rel=["']?(?:canonical|alternate|author|license|preconnect|dns-prefetch)\b[^>]*>/gi, '').replace(/xmlns(?::\w+)?\s*=\s*["'][^"']*["']/gi, '');
  return /\b(?:src|srcset|href|poster|data)\s*=\s*["']?\s*(?:https?:)?\/\/\w/i.test(text)
    || /url\(\s*["']?\s*(?:https?:)?\/\/\w/i.test(text)
    || /@import\s+["'](?:https?:)?\/\/\w/i.test(text)
    || /\bfrom\s*["']https?:\/\/|\bimport\s*\(?\s*["']https?:\/\/|\b(?:fetch|WebSocket|EventSource|importScripts)\s*\(\s*["'`](?:https?|wss?):\/\//i.test(text)
    || /["']imports["']\s*:\s*\{[^}]*https?:\/\//i.test(text);
}

// The HTML of a code block is often only a piece of a page.
function wholePage(html) {
  if (/<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i.test(html)) return html;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>:where(body){margin:20px;font:16px/1.5 system-ui,sans-serif}</style>\n${html}`;
}

const encodePath = (relative) => relative.split('/').map(encodeURIComponent).join('/');

/**
 * @param {{
 *   files: { withEntry: Function, openInFolder: Function },
 *   attachments?: { original(id: string): { path: string, name: string, bytes: number } | null },
 *   frames?: string, forget?: (origin: string) => unknown, connect?: (on: boolean) => unknown, io?: typeof fs,
 * }} options `files` is lib/file-actions.cjs, `frames` the folder of the viewer (src/frames),
 *   `forget` throws away what a closed page stored, `connect` puts the window on the network, and
 *   off it again once no page may use it.
 */
function createPageFrames({ files, attachments = null, frames = path.join(__dirname, '..', 'src', 'frames'), forget = () => {}, connect = () => {}, io = fs }) {
  const fsp = io.promises;
  const tokens = new Map();

  function add(item) {
    const token = `${item.kind === 'document' ? 'd' : 'w'}${randomBytes(16).toString('hex')}`;
    tokens.set(token, item);
    if (tokens.size > LIMITS.tokens) drop(tokens.keys().next().value);
    return token;
  }
  function drop(token) {
    const item = tokens.get(token);
    if (!item || !tokens.delete(token)) return false;
    if (item.kind === 'page') {
      try { Promise.resolve(forget(`${SCHEME}://${token}`)).catch(() => {}); } catch { /* only leftovers */ }
    }
    if (item.internet) void network().catch(() => {});
    return true;
  }
  // One change at a time, each to how things are when its turn comes.
  let online = false;
  let turn = Promise.resolve();
  function network() {
    turn = turn.catch(() => {}).then(async () => {
      const wanted = [...tokens.values()].some((item) => item.internet);
      if (wanted === online) return;
      await connect(wanted);
      online = wanted;
    });
    return turn;
  }
  function known(input) {
    const token = isRecord(input) && typeof input.token === 'string' && TOKEN.test(input.token) ? input.token : '';
    const item = token ? tokens.get(token) : null;
    if (!item) refuse('CLOSED', 'That preview was closed. Open it again.');
    return { token, item };
  }

  // ---- documents ------------------------------------------------------------------------------
  function documentAnswer(item, size, stat = null) {
    const kind = documentKind(item.name);
    if (!kind) refuse('NOT_SHOWN', `${item.name} opens in its own app.`);
    if (size > LIMITS.documentBytes) refuse('TOO_LARGE', `${item.name} is too big to show here. Open it in its own app.`);
    if (!size) refuse('EMPTY', `${item.name} is empty.`);
    const watched = new Map();
    const token = add({ ...item, kind: 'document', changes: 0, watched });
    if (stat) watched.set(item.seen, stampOf(stat));
    return { token, kind, name: item.name, size, url: `${SCHEME}://${token}/viewer/document.html?${new URLSearchParams({ kind, name: item.name })}` };
  }
  /** A file of a task's folder ({ taskId, path }) or an attached one ({ attachment }), for the viewer. */
  async function openDocument(input) {
    if (isRecord(input) && typeof input.attachment === 'string') {
      const file = attachments?.original(input.attachment) || null;
      if (!file) refuse('MISSING', 'This file is no longer on this computer. Attach it again to see it.');
      return documentAnswer({ name: file.name, file: file.path }, file.bytes);
    }
    return files.withEntry(input, (entry, _session, root) => {
      const name = path.basename(entry.path);
      if (entry.type !== 'file') refuse('NOT_FILE', `${name} is not a file.`);
      return documentAnswer({ name, root, relative: entry.relative, seen: entry.path }, entry.stat.size, entry.stat);
    });
  }

  // ---- web pages ------------------------------------------------------------------------------
  const pageUrl = (token, relative) => `${SCHEME}://${token}/${encodePath(relative)}`;
  async function readText(opened) {
    try {
      if (opened.stat.size > LIMITS.htmlChars) refuse('TOO_LARGE', 'That page is too big to show here. Open it in your browser.');
      return await opened.handle.readFile('utf8');
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }
  const htmlOf = (value) => {
    if (typeof value !== 'string' || value.length > LIMITS.htmlChars) refuse('TOO_LARGE', 'That page is too big to show here.');
    return value;
  };
  /** A page of a task's folder: { taskId, path, text? } (`text`: what is in the editor, not saved yet). */
  function openPage(input) {
    return files.withEntry(input, async (entry, _session, root) => {
      const name = path.basename(entry.path);
      if (entry.type !== 'file' || !PAGES.has(extension(name))) refuse('NOT_PAGE', `${name} is not a web page.`);
      const text = typeof input.text === 'string' ? htmlOf(input.text) : null;
      const remote = usesInternet(text ?? await readText(await files.openInFolder(root, entry.relative)));
      const token = add({ kind: 'page', name, root, entry: entry.relative, text, changes: 0, internet: false, watched: new Map([[entry.path, stampOf(entry.stat)]]) });
      return { token, name, remote, url: pageUrl(token, entry.relative) };
    });
  }
  /** The HTML of a code block: { html, files? } (`files`: the reply's other blocks, by name: style.css, app.js). */
  function openSnippet(input) {
    const html = htmlOf(isRecord(input) ? input.html : undefined);
    if (!html.trim()) refuse('EMPTY', 'There is nothing to show yet.');
    const beside = new Map();
    for (const [name, text] of Object.entries(isRecord(input.files) ? input.files : {}).slice(0, LIMITS.files)) {
      if (typeof text === 'string' && text.length <= LIMITS.fileChars && name.length <= 300 && !name.split('/').includes('..')) beside.set(name.replace(/^(?:\.?\/)+/, ''), text);
    }
    const token = add({ kind: 'page', name: 'Preview', html: wholePage(html), beside, changes: 0, internet: false, watched: new Map() });
    return { token, name: 'Preview', remote: usesInternet(html) || [...beside.values()].some((text) => /@import\s+(?:url\()?["']?https?:/i.test(text)), url: pageUrl(token, 'index.html') };
  }
  /** What is in the editor now; null is the file as it is saved. */
  function setText(input) {
    const { item } = known(input);
    if (item.kind !== 'page' || !item.root) refuse('NOT_PAGE', 'That is not a page.');
    const text = input.text === null ? null : htmlOf(input.text);
    const changed = text !== item.text;
    if (changed) {
      item.text = text;
      item.changes += 1;
    }
    return { changed, ...(text === null ? {} : { remote: usesInternet(text) }) };
  }
  /** Lets a page use the internet, or no longer: it has another token and address then. */
  async function setInternet(input) {
    const { token: before, item } = known(input);
    if (item.kind !== 'page') refuse('NOT_PAGE', 'That is not a page.');
    const internet = input.on === true;
    // Another address: what it kept at the old one (files it could read) is out of its reach.
    drop(before);
    const token = add({ ...item, internet, watched: new Map(item.watched) });
    await network();
    return { token, internet, url: pageUrl(token, item.root ? item.entry : 'index.html') };
  }
  // What a file looked like when a frame last got it.
  const stampOf = (stat) => (stat ? `${stat.size}-${Math.round(stat.mtimeMs)}` : 'gone');
  function watch(item, file, stat) {
    if (item.watched.has(file) || item.watched.size < LIMITS.watched) item.watched.set(file, stampOf(stat));
  }
  /** A number that grows when anything the frame shows changes on the disk (or in the editor). */
  async function version(input) {
    const { item } = known(input);
    for (const [file, before] of item.watched) {
      let stat = null;
      try { stat = await fsp.stat(file); } catch { /* gone */ }
      if (stampOf(stat) === before) continue;
      item.watched.set(file, stampOf(stat));
      item.changes += 1;
    }
    return { version: item.changes };
  }

  // ---- answering the frames -------------------------------------------------------------------
  const answer = (status, text) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" } });
  const notFound = () => answer(404, 'Not found');

  async function serveDocument(item, pathname, request) {
    const asset = /^\/viewer\/([a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)*)$/i.exec(pathname)?.[1];
    if (asset) {
      let body;
      // (Read whole: inside the packaged app they are parts of one file.)
      try { body = await fsp.readFile(path.join(frames, ...asset.split('/'))); } catch { return notFound(); }
      return new Response(body, { status: 200, headers: {
        'Content-Type': TYPES[extension(asset)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': DOCUMENT_POLICY, 'X-DNS-Prefetch-Control': 'off',
      } });
    }
    if (pathname !== '/file') return notFound();
    let opened;
    try {
      if (item.file) {
        const handle = await fsp.open(item.file, 'r');
        opened = { handle, stat: await handle.stat() };
      } else {
        opened = await files.openInFolder(item.root, item.relative);
        watch(item, item.seen, opened.stat);
      }
    } catch { return notFound(); }
    return streamFile(opened, request, { 'Content-Type': 'application/octet-stream', 'Content-Security-Policy': "default-src 'none'" });
  }

  const pageHeaders = (item, name) => ({
    'Content-Type': TYPES[extension(name)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': item.internet ? INTERNET_POLICY : PAGE_POLICY, 'X-DNS-Prefetch-Control': 'off', 'Referrer-Policy': 'no-referrer',
  });
  async function servePage(item, pathname, request) {
    let relative;
    try { relative = decodeURIComponent(pathname).replace(/^\/+/, ''); } catch { return notFound(); }
    if (!relative || relative.endsWith('/')) relative += 'index.html';
    const said = (text, name) => new Response(text, { status: 200, headers: pageHeaders(item, name) });
    if (!item.root) {
      if (relative === 'index.html' && !item.beside.has('index.html')) return said(item.html, 'index.html');
      return item.beside.has(relative) ? said(item.beside.get(relative), relative) : notFound();
    }
    if (relative === item.entry && item.text !== null) return said(item.text, relative);
    // "/style.css" usually means the folder the page is in, on a site of its own.
    const home = item.entry.includes('/') ? item.entry.slice(0, item.entry.lastIndexOf('/')) : '';
    for (const place of [...new Set([relative, home ? `${home}/${relative}` : relative])]) {
      if (place.split('/').includes('..') || (item.internet && !PARTS.has(extension(place)))) continue;
      const file = path.join(item.root, ...place.split('/'));
      let opened;
      try { opened = await files.openInFolder(item.root, place); } catch { watch(item, file, null); continue; }
      watch(item, file, opened.stat);
      return streamFile(opened, request, pageHeaders(item, place));
    }
    return notFound();
  }

  /** The answer to a scalemax-page: request. */
  async function serve(request) {
    let url;
    try { url = new URL(request.url); } catch { return notFound(); }
    const item = tokens.get(url.hostname);
    if (!item || (request.method !== 'GET' && request.method !== 'HEAD')) return notFound();
    try {
      return item.kind === 'document' ? await serveDocument(item, url.pathname, request) : await servePage(item, url.pathname, request);
    } catch {
      return answer(500, 'That could not be read');
    }
  }

  // ---- what a frame may do --------------------------------------------------------------------
  function itemAt(address) {
    try {
      const url = new URL(address);
      return url.protocol === `${SCHEME}:` ? tokens.get(url.hostname) || null : null;
    } catch {
      return null;
    }
  }
  /** Whether a frame inside the window may go to this address: only ever to one of these. */
  function navigationAllowed(address) {
    const value = String(address || '');
    if (value === 'about:blank' || value === 'about:srcdoc') return true;
    return Boolean(itemAt(value.startsWith('blob:') ? value.slice(5) : value));
  }
  /** Whether a frame at `origin` may ask the internet for something: only a page the user allowed to. */
  function requestAllowed(origin, address) {
    return Boolean(itemAt(origin)?.internet) && /^(?:https|wss):/i.test(String(address));
  }

  const wrapped = (run) => async (_event, input) => {
    try {
      return await run(input);
    } catch (error) {
      throw error instanceof PageError ? error : plainError(error, isRecord(input) && typeof input.path === 'string' ? safeName(input.path, 'That file') : 'That file');
    }
  };
  const channels = {
    'pages:document': wrapped(openDocument),
    'pages:web': wrapped(openPage),
    'pages:code': wrapped(openSnippet),
    'pages:text': wrapped(setText),
    'pages:internet': wrapped(setInternet),
    'pages:version': wrapped(version),
    'pages:close': wrapped((input) => ({ closed: isRecord(input) && typeof input.token === 'string' && drop(input.token) })),
  };
  return { channels, serve, navigationAllowed, requestAllowed };
}

module.exports = { createPageFrames, documentKind, usesInternet, wholePage, SCHEME, LIMITS, DOCUMENT_POLICY, PAGE_POLICY, INTERNET_POLICY };
