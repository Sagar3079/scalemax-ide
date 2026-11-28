'use strict';
// Downloads one pinned file (lib/vm/pins.cjs) and keeps it only when its SHA-256 matches. The
// pattern lib/cli-auth.cjs uses for the GitHub CLI, made stricter: the checksum is pinned in this
// app (not read from the same server), every redirect is followed by hand and must stay on an
// allowed https host, the size is capped, and the file is written as <file>.partial and renamed
// into place only after the hash matched. A mismatch deletes what was written. Nothing here runs
// what it downloads.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { checkPin, DOWNLOAD_HOSTS } = require('./pins.cjs');

const MAX_REDIRECTS = 5;

class DownloadError extends Error {
  constructor(message, code = 'VM_DOWNLOAD_FAILED') {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
  }
}

function cancelled() {
  return new DownloadError('The download was cancelled.', 'CANCELLED');
}

/** Whether `url` is https on one of `hosts`. */
function allowedUrl(url, hosts = DOWNLOAD_HOSTS) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password && hosts.includes(parsed.hostname);
}

/** SHA-256 (hex) of a file on disk, streamed. */
function hashFile(file, { io = fs } = {}) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = io.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Downloads `url` to `file`, verified against `pin.sha256`.
 * @param {{ url: string, file: string, pin: {name: string, sha256: string}, maxBytes: number,
 *   fetchImpl?: typeof fetch, hosts?: string[], onProgress?: (p: {received: number, total: number}) => void,
 *   signal?: AbortSignal, io?: typeof fs }} options
 * @returns {Promise<{ bytes: number, sha256: string }>}
 */
async function downloadVerified({ url, file, pin, maxBytes, fetchImpl = fetch, hosts = DOWNLOAD_HOSTS, onProgress = null, signal = null, io = fs } = {}) {
  checkPin(pin, path.basename(String(file || 'the file')));
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError('An absolute destination is required.');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes is required.');
  let current = url;
  let response = null;
  for (let hop = 0; ; hop += 1) {
    if (!allowedUrl(current, hosts)) throw new DownloadError(`The download of ${pin.name} went to an address that is not allowed, so it was stopped.`, 'VM_DOWNLOAD_HOST');
    if (signal?.aborted) throw cancelled();
    try {
      response = await fetchImpl(current, {
        redirect: 'manual', credentials: 'omit', signal,
        headers: { 'User-Agent': 'ScaleMax', Accept: 'application/octet-stream' },
      });
    } catch {
      if (signal?.aborted) throw cancelled();
      throw new DownloadError(`Could not download ${pin.name}. Check the internet connection and try again.`);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      response.body?.cancel?.().catch?.(() => {});
      if (!location || hop >= MAX_REDIRECTS) throw new DownloadError(`The download of ${pin.name} was redirected too often.`);
      current = new URL(location, current).href;
      continue;
    }
    break;
  }
  if (response.status !== 200 || !response.body?.getReader) {
    response.body?.cancel?.().catch?.(() => {});
    throw new DownloadError(`The download of ${pin.name} failed (HTTP ${response.status}).`);
  }
  const declared = Number(response.headers?.get?.('content-length')) || 0;
  if (declared > maxBytes) {
    response.body.cancel?.().catch?.(() => {});
    throw new DownloadError(`${pin.name} is larger than expected, so it was not downloaded.`, 'VM_DOWNLOAD_SIZE');
  }
  const total = declared || Number(pin.bytes) || 0;
  io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.partial`;
  const hash = crypto.createHash('sha256');
  const reader = response.body.getReader();
  let received = 0;
  let out = null;
  let ok = false;
  try {
    out = io.openSync(partial, 'w', 0o600);
    for (;;) {
      let step;
      try {
        step = await reader.read();
      } catch {
        if (signal?.aborted) throw cancelled();
        throw new DownloadError(`The download of ${pin.name} was interrupted.`);
      }
      if (signal?.aborted) throw cancelled();
      if (step.done) break;
      const chunk = Buffer.from(step.value);
      received += chunk.length;
      if (received > maxBytes) throw new DownloadError(`${pin.name} is larger than expected, so it was not downloaded.`, 'VM_DOWNLOAD_SIZE');
      hash.update(chunk);
      io.writeSync(out, chunk);
      try { onProgress?.({ received, total }); } catch { /* observers never stop a download */ }
    }
    io.closeSync(out);
    out = null;
    const sha256 = hash.digest('hex');
    if (sha256 !== pin.sha256) {
      throw new DownloadError(`${pin.name} did not match its pinned checksum, so it was deleted and not used.`, 'VM_CHECKSUM_MISMATCH');
    }
    io.renameSync(partial, file);
    ok = true;
    return { bytes: received, sha256 };
  } finally {
    if (out !== null) { try { io.closeSync(out); } catch { /* closed */ } }
    try { reader.releaseLock(); } catch { /* released */ }
    if (!ok) { try { io.rmSync(partial, { force: true }); } catch { /* gone */ } }
  }
}

module.exports = { downloadVerified, hashFile, allowedUrl, DownloadError, MAX_REDIRECTS };
