'use strict';
// Update now on a Developer ID signed Mac: installs the verified -mac.zip in place through
// Electron's autoUpdater (Squirrel.Mac), then restarts.
//
// Squirrel.Mac only downloads from a feed URL. lib/updates.cjs has already downloaded the zip and
// checked its size and SHA-256 against GitHub's listing, so the feed is a loopback server that
// serves that one file and nothing else:
//   - it listens on 127.0.0.1 only, on a port the system picks, for this one install;
//   - both paths carry a 32-byte random token, and the Host header must be the server's own;
//   - the file is copied into a private folder (mkdtemp, 0700) as a 0600 file, the copy is checked
//     again (size and SHA-256) and only the copy is served, so neither a file swapped in nor the
//     original rewritten in place afterwards is what Squirrel receives;
//   - GET and HEAD only; everything else is 404 or 405; the server closes when the install ends.
// Squirrel.Mac itself then refuses an app whose code signature does not satisfy the running
// app's designated requirement (same Developer ID team), and installs it when the app quits.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { UpdateError } = require('./updates.cjs');

const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Its message is shown to the user (lib/updates.cjs shows only UpdateError messages). */
class MacUpdateError extends UpdateError {}

/** Size and SHA-256 of an open file, read through its descriptor. */
function hashDescriptor(fd, io = fs) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  for (;;) {
    const read = io.readSync(fd, buffer, 0, buffer.length, size);
    if (read === 0) break;
    hash.update(buffer.subarray(0, read));
    size += read;
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * A loopback feed for one verified file: start() → { feedUrl, fileUrl }, close().
 * @param {{ file: string, size: number, sha256: string, version: string, io?: typeof fs,
 *   createServer?: typeof http.createServer, randomBytes?: (n: number) => Buffer,
 *   tmpDir?: string }} options
 */
function createUpdateFeed({ file, size, sha256, version, io = fs, createServer = http.createServer, randomBytes = crypto.randomBytes, tmpDir = os.tmpdir() }) {
  const token = randomBytes(32).toString('hex');
  const fileName = path.basename(file);
  if (!/^[A-Za-z0-9._-]+\.zip$/.test(fileName)) throw new MacUpdateError('The update is not a .zip file.');
  const feedPath = `/${token}/feed.json`;
  const filePath = `/${token}/${encodeURIComponent(fileName)}`;
  let fd = null;
  let copyDir = null;
  let server = null;
  let host = '';
  const log = [];

  function answer(response, status, headers = {}, body = '') {
    response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...headers });
    response.end(body);
  }

  function handle(request, response) {
    const url = typeof request.url === 'string' ? request.url.split('?')[0] : '';
    log.push({ method: request.method, url });
    if (request.headers.host !== host) return answer(response, 404);
    if (url !== feedPath && url !== filePath) return answer(response, 404);
    if (request.method !== 'GET' && request.method !== 'HEAD') return answer(response, 405, { Allow: 'GET, HEAD' });
    if (url === feedPath) {
      // Squirrel.Mac's own format: 200 with the zip's address means "an update is available".
      const body = JSON.stringify({ url: `http://${host}${filePath}`, name: version });
      return answer(response, 200, { 'Content-Type': 'application/json' }, request.method === 'HEAD' ? '' : body);
    }
    response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/zip', 'Content-Length': String(size) });
    if (request.method === 'HEAD') return response.end();
    const stream = io.createReadStream(null, { fd, start: 0, end: size - 1, autoClose: false });
    stream.on('error', () => response.destroy());
    stream.pipe(response);
    return undefined;
  }

  async function start() {
    if (server) throw new MacUpdateError('The update feed is already running.');
    try {
      // A private copy: what is checked below is exactly what is served, whatever happens to the
      // original afterwards.
      copyDir = io.mkdtempSync(path.join(tmpDir, 'scalemax-update-'));
      io.chmodSync(copyDir, 0o700);
      const copy = path.join(copyDir, fileName);
      io.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      io.chmodSync(copy, 0o600);
      fd = io.openSync(copy, 'r');
      const actual = hashDescriptor(fd, io);
      if (actual.size !== size || actual.sha256 !== sha256) throw new MacUpdateError('The update changed after it was checked, so it was not installed.');
      server = createServer(handle);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      host = `127.0.0.1:${server.address().port}`;
    } catch (error) {
      close();
      throw error;
    }
    return { feedUrl: `http://${host}${feedPath}`, fileUrl: `http://${host}${filePath}` };
  }

  function close() {
    if (server) {
      server.close();
      server.closeAllConnections?.();
      server = null;
    }
    if (fd !== null) {
      try { io.closeSync(fd); } catch { /* already closed */ }
      fd = null;
    }
    if (copyDir) {
      try { io.rmSync(copyDir, { recursive: true, force: true }); } catch { /* best effort */ }
      copyDir = null;
    }
  }

  return { start, close, requests: () => log.slice() };
}

/**
 * Hands the verified zip to Squirrel.Mac and waits until it is ready to install (resolves) or
 * fails (rejects with MacUpdateError). The caller then restarts with autoUpdater.quitAndInstall().
 * @param {{ autoUpdater: import('electron').AutoUpdater, file: string, size: number,
 *   sha256: string, version: string, timeoutMs?: number, createFeed?: typeof createUpdateFeed,
 *   log?: (message: string) => void }} options
 */
async function installWithSquirrel({ autoUpdater, file, size, sha256, version, timeoutMs = INSTALL_TIMEOUT_MS, createFeed = createUpdateFeed, log = () => {} }) {
  const feed = createFeed({ file, size, sha256, version });
  let feedUrl;
  try {
    ({ feedUrl } = await feed.start());
  } catch (error) {
    if (error instanceof MacUpdateError) throw error;
    log(`Update feed: ${error?.message || error}`);
    throw new MacUpdateError('macOS could not install the update in place.');
  }
  let timer = null;
  const listeners = {};
  try {
    await new Promise((resolve, reject) => {
      listeners['update-downloaded'] = () => resolve();
      listeners['update-not-available'] = () => reject(new MacUpdateError('macOS did not accept the update.'));
      listeners.error = (error) => {
        // Squirrel's text can name files and code-signing details: logged, not shown.
        log(`Squirrel.Mac: ${error?.message || error}`);
        reject(new MacUpdateError('macOS could not install the update in place.'));
      };
      for (const [name, listener] of Object.entries(listeners)) autoUpdater.on(name, listener);
      timer = setTimeout(() => reject(new MacUpdateError('Installing the update took too long. Try again.')), timeoutMs);
      try {
        // Throws at once on an app Squirrel.Mac cannot update (no code signature).
        autoUpdater.setFeedURL({ url: feedUrl, headers: { 'Cache-Control': 'no-cache' }, serverType: 'default' });
        autoUpdater.checkForUpdates();
      } catch (error) {
        log(`Squirrel.Mac: ${error?.message || error}`);
        reject(new MacUpdateError('macOS could not install the update in place.'));
      }
    });
  } finally {
    clearTimeout(timer);
    for (const [name, listener] of Object.entries(listeners)) autoUpdater.removeListener(name, listener);
    feed.close();
  }
}

module.exports = { createUpdateFeed, installWithSquirrel, hashDescriptor, MacUpdateError };
