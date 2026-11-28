'use strict';

// Prints a document page (lib/documents/pdf.cjs pdfHtml) to PDF in a hidden Electron window
// that can do nothing else: JavaScript off, no preload, the sandbox on, a session of its own that
// lives in memory only, every request refused except the page itself (a private temporary file)
// and data: URLs, no permissions, no new windows and no navigation away. Electron is handed in,
// so this file has no Electron import and its decisions (window options, which requests pass)
// are plain functions the tests check.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { DocumentError } = require('./common.cjs');

// In memory: a partition name without "persist:".
const PARTITION = 'scalemax-documents-pdf';
const TIMEOUT_MS = 60_000;

/** The hidden window's options: nothing but layout and printing. */
function pdfWindowOptions(session) {
  return {
    show: false,
    width: 900,
    height: 1200,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      session,
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      plugins: false,
      experimentalFeatures: false,
      spellcheck: false,
      images: true,
      navigateOnDragDrop: false,
      autoplayPolicy: 'document-user-activation-required',
      disableDialogs: true,
      safeDialogs: true,
      devTools: false,
    },
  };
}

/** True for the only requests the window may make: the page itself and data: URLs. */
function allowedRequest(url, pages) {
  if (typeof url !== 'string') return false;
  if (url.startsWith('data:')) return true;
  return pages.has(url);
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new DocumentError(`Making the PDF took too long (${what}).`, 'PDF_TIMEOUT')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {{ BrowserWindow: Function, session: { fromPartition: Function }, tmpdir?: string, timeoutMs?: number }} electron
 * @returns {(html: string, options: object) => Promise<Buffer>}
 */
function createPdfRenderer({ BrowserWindow, session, tmpdir = os.tmpdir(), timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof BrowserWindow !== 'function' || typeof session?.fromPartition !== 'function') throw new TypeError('Electron\'s BrowserWindow and session are required.');
  // The pages being printed right now (file: URLs); everything else is refused.
  const pages = new Set();
  let shared = null;
  function pdfSession() {
    if (shared) return shared;
    const value = session.fromPartition(PARTITION, { cache: false });
    value.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowedRequest(details.url, pages) }));
    value.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    value.setPermissionCheckHandler(() => false);
    value.on?.('will-download', (event) => event.preventDefault());
    shared = value;
    return value;
  }
  return async function renderPdf(html, options) {
    if (typeof html !== 'string') throw new TypeError('The page must be text.');
    const ses = pdfSession();
    const dir = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir, 'scalemax-pdf-')));
    const file = path.join(dir, `${crypto.randomUUID()}.html`);
    let window = null;
    let url = null;
    try {
      await fsp.writeFile(file, html, { mode: 0o600, flag: 'wx' });
      url = pathToFileURL(file).href;
      pages.add(url);
      window = new BrowserWindow(pdfWindowOptions(ses));
      const contents = window.webContents;
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event, target) => { if (target !== url) event.preventDefault(); });
      contents.on('will-redirect', (event) => event.preventDefault());
      await withTimeout(window.loadURL(url), timeoutMs, 'loading the page');
      const data = await withTimeout(contents.printToPDF(options), timeoutMs, 'printing');
      return Buffer.from(data);
    } finally {
      if (url) pages.delete(url);
      try { if (window && !window.isDestroyed()) window.destroy(); } catch { /* already gone */ }
      try { await ses.clearStorageData(); } catch { /* nothing kept */ }
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

module.exports = { createPdfRenderer, pdfWindowOptions, allowedRequest, PARTITION };
