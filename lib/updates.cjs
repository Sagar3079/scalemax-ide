'use strict';
// "Update now" (Preferences & about, and a notice in the status bar): finds a newer release of
// ScaleMax IDE on GitHub, downloads this computer's file and installs it.
//   - Windows: the installer runs silently over the installed copy and starts the new version.
//   - macOS, Developer ID signed build (build/build.cjs records it): the -mac.zip is installed
//     in place by Squirrel.Mac from a loopback feed that serves only the checked file
//     (lib/mac-updates.cjs), and the app restarts. If that fails the release's .dmg is opened.
//   - macOS, ad-hoc signed build: the .dmg opens, and the user drags the new app over the old
//     one. Apple's own updater only accepts apps signed with a Developer ID.
//   - Linux: the AppImage for this processor is saved in Downloads and shown in the file manager;
//     the user makes it executable (a .deb install is updated by the user's package tools).
// A file is used only if its size and SHA-256 match what GitHub publishes for it, and only
// github.com and GitHub's download hosts are contacted. A beta offers newer betas; a stable
// version offers only stable releases.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPOSITORY = 'Sagar3079/scalemax-ide';
const RELEASES_URL = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=20`;
const DOWNLOAD_PREFIX = `https://github.com/${REPOSITORY}/releases/download/`;
const PAGE_PREFIX = `https://github.com/${REPOSITORY}/releases/`;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 15_000;

class UpdateError extends Error {}

/** 1.2.3 or 1.2.3-beta.4 → { core: [1, 2, 3], pre: ['beta', 4] }; null for anything else. */
function parseVersion(text) {
  const match = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,64}))?$/.exec(String(text || ''));
  if (!match) return null;
  const pre = match[4] ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [];
  if (pre.some((part) => part === '')) return null;
  return { core: match.slice(1, 4).map(Number), pre };
}

/** Semantic-version order: negative when a < b. A prerelease comes before its release. */
function compareVersions(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a;
  const right = typeof b === 'string' ? parseVersion(b) : b;
  if (!left || !right) throw new UpdateError('Not a version number.');
  for (let i = 0; i < 3; i += 1) if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  if (!left.pre.length || !right.pre.length) return right.pre.length - left.pre.length;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * The release file for this computer, as electron-builder names it (package.json build). On macOS
 * `inPlace` asks for the -mac.zip Squirrel.Mac installs instead of the .dmg.
 */
function assetName(version, { platform, arch, inPlace = false }) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return inPlace ? `ScaleMax-IDE-${version}-${arch}-mac.zip` : `ScaleMax-IDE-${version}-${arch}.dmg`;
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) return `ScaleMax-IDE-Setup-${version}-${arch}.exe`;
  // electron-builder calls x64 x86_64 in an AppImage's name.
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) return `ScaleMax-IDE-${version}-${arch === 'x64' ? 'x86_64' : 'arm64'}.AppImage`;
  return null;
}

/**
 * How Update now installs here: 'installer' (Windows: the NSIS installer runs silently),
 * 'in-place' (a Developer ID signed Mac: Squirrel.Mac installs the -mac.zip and the app
 * restarts), 'save' (Linux: the AppImage is saved in Downloads and shown; the app keeps running)
 * or 'open' (the downloaded file is opened, e.g. the .dmg of an ad-hoc signed Mac).
 */
function installMethod({ platform, signed = false }) {
  if (platform === 'win32') return 'installer';
  if (platform === 'darwin' && signed) return 'in-place';
  if (platform === 'linux') return 'save';
  return 'open';
}

/**
 * The macOS a release says it needs, from its notes ("Requires macOS 13.0 or later.", the line
 * build/release-version.cjs --notes gives the release job), as [major, minor, patch], or null.
 */
function requiredMacos(body) {
  const match = /^\s*Requires macOS (\d{1,3}(?:\.\d{1,3}){0,2}) or later\b/im.exec(typeof body === 'string' ? body.slice(0, 65536) : '');
  return match ? versionParts(match[1]) : null;
}
/** '13.4.1' → [13, 4, 1]; null for anything else. */
function versionParts(text) {
  if (typeof text !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(text.trim())) return null;
  const parts = text.trim().split('.').map(Number);
  while (parts.length < 3) parts.push(0);
  return parts;
}
/** Whether macOS `running` ('11.7.10') is older than `needed` ([13, 0, 0]). Unknown: not older. */
function olderThan(running, needed) {
  const have = versionParts(running);
  if (!have || !needed) return false;
  for (let i = 0; i < 3; i += 1) if (have[i] !== needed[i]) return have[i] < needed[i];
  return false;
}

/**
 * The newest release after `current` from GitHub's release list, with this computer's file:
 * { version, page, publishedAt, asset: { name, size, url, sha256 } | null }, or null when there
 * is none. A release without a usable file still counts (its page is offered instead). On a
 * signed Mac whose asset is the -mac.zip, `fallback` is the release's .dmg (or null): what Update
 * now opens when the in-place install fails.
 */
function pickRelease(releases, { current, platform, arch, signed = false, systemVersion = '' }) {
  const mine = parseVersion(current);
  if (!mine || !Array.isArray(releases)) return null;
  let best = null;
  for (const release of releases.slice(0, 50)) {
    if (!release || typeof release !== 'object' || release.draft === true) continue;
    const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
    const version = tag.startsWith('v') ? tag.slice(1) : '';
    const parsed = parseVersion(version);
    if (!parsed || compareVersions(parsed, mine) <= 0) continue;
    // Betas are offered only to betas.
    if ((parsed.pre.length || release.prerelease === true) && !mine.pre.length) continue;
    if (best && compareVersions(parsed, best.parsed) <= 0) continue;
    const page = typeof release.html_url === 'string' && release.html_url.startsWith(PAGE_PREFIX)
      ? release.html_url : `${PAGE_PREFIX}tag/${encodeURIComponent(tag)}`;
    best = { parsed, version, page, publishedAt: typeof release.published_at === 'string' ? release.published_at : '', asset: null };
    const usable = (wanted) => {
      const file = wanted && Array.isArray(release.assets) ? release.assets.find((item) => item && item.name === wanted) : null;
      const digest = file && typeof file.digest === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(file.digest) : null;
      return file && digest && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= MAX_FILE_BYTES
        && file.browser_download_url === `${DOWNLOAD_PREFIX}${encodeURIComponent(tag)}/${encodeURIComponent(wanted)}`
        ? { name: wanted, size: file.size, url: file.browser_download_url, sha256: digest[1] } : null;
    };
    const plain = usable(assetName(version, { platform, arch }));
    if (installMethod({ platform, signed }) === 'in-place') {
      // A signed Mac installs the -mac.zip in place and keeps the .dmg to fall back on; a release
      // without a zip offers its .dmg.
      const zip = usable(assetName(version, { platform, arch, inPlace: true }));
      best.asset = zip || plain;
      best.fallback = zip ? plain : null;
    } else {
      best.asset = plain;
    }
    // A Mac older than the release says it needs gets no file (final review F2 I2): the new app
    // would not start there, and the old one would be gone.
    const needed = platform === 'darwin' ? requiredMacos(release.body) : null;
    if (needed && olderThan(systemVersion, needed)) {
      best.asset = null;
      best.fallback = null;
      best.unsupported = `Version ${version} needs macOS ${needed.join('.').replace(/\.0$/, '')} or later, and this Mac has macOS ${systemVersion}. Keep using this version; update macOS first to get the new one.`;
    }
  }
  if (!best) return null;
  const { parsed, ...release } = best;
  return release;
}

/** github.com itself and the hosts its release downloads redirect to. */
function trustedHost(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && (hostname === 'github.com' || hostname === 'api.github.com' || hostname.endsWith('.githubusercontent.com'));
  } catch {
    return false;
  }
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader?.();
  if (!reader) throw new UpdateError('GitHub sent an empty answer.');
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new UpdateError('GitHub sent more than expected.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {{
 *   current: string, platform?: string, arch?: string, dir: string,
 *   fetchImpl?: typeof fetch, feedUrl?: string, io?: typeof fs,
 *   openPath: (file: string) => Promise<string>, spawnImpl: Function, quit: () => void,
 *   onChange?: (state: object) => void, now?: () => number,
 *   signed?: boolean, installInPlace?: (file: string, asset: object, version: string) => Promise<void>,
 *   restart?: () => void, downloadsDir?: string | (() => string), showItem?: (file: string) => void,
 * }} options `signed`: this build is Developer ID signed (macOS); then `installInPlace` hands
 *   the checked -mac.zip to Squirrel.Mac and `restart` quits into the installed update.
 *   `downloadsDir` and `showItem` are Linux's: where the AppImage is saved, and how it is shown.
 */
function createUpdater({
  current, platform = process.platform, arch = process.arch, dir, fetchImpl = fetch, feedUrl = RELEASES_URL,
  io = fs, openPath, spawnImpl, quit, onChange = () => {}, now = Date.now,
  signed = false, installInPlace = null, restart = quit, downloadsDir = '', showItem = () => {}, systemVersion = '',
}) {
  // Without the in-place installer a signed Mac falls back to opening the .dmg.
  const inPlace = Boolean(signed && typeof installInPlace === 'function');
  // status: idle → checking → current | available → downloading → installing (Windows, and a
  // signed Mac; on Windows back to ready when the quit is cancelled) | opened (an ad-hoc signed Mac, or a signed one whose in-place install failed)
  // | saved (Linux); error keeps the last release found, so Update now can be tried again.
  let state = { status: 'idle', current, checkedAt: 0, release: null, progress: null, error: '', savedAs: '' };
  let busy = null;
  let installing = false;
  // Once Squirrel.Mac has failed (a read-only or translocated copy, an /Applications folder the
  // user cannot write to, no usable signature), this run uses the .dmg path instead.
  let inPlaceFailed = false;
  // Windows: the checked installer waiting for ScaleMax to quit ({ file, version }). It starts
  // only from will-quit (installOnQuit), once every window agreed to close (final review F4 M6):
  // never against a copy that is still running because its quit was cancelled.
  let pending = null;

  /** The file Update now uses for a release: its .dmg once installing in place has failed. */
  function chosenAsset(release) {
    if (!release) return null;
    return inPlaceFailed && release.fallback ? release.fallback : release.asset;
  }

  function set(patch) {
    state = { ...state, ...patch };
    onChange(view());
  }

  function view() {
    const release = state.release && {
      version: state.release.version,
      page: state.release.page,
      publishedAt: state.release.publishedAt,
      downloadable: Boolean(chosenAsset(state.release)),
      size: chosenAsset(state.release)?.size || 0,
    };
    // method: how Update now installs the release found (installMethod), null without a file.
    // note: why the .dmg was opened instead of installing in place. savedAs: the AppImage's file
    // name in Downloads (Linux).
    return {
      status: state.status, current, checkedAt: state.checkedAt, release, progress: state.progress, error: state.error, platform,
      method: assetMethod(chosenAsset(state.release)), note: state.note || '',
      ...(state.savedAs ? { savedAs: state.savedAs } : {}),
    };
  }

  /** How this release's file is installed (the -mac.zip only ever comes from a signed Mac). */
  function assetMethod(asset) {
    if (!asset) return null;
    if (inPlace && asset.name.endsWith('-mac.zip')) return 'in-place';
    return installMethod({ platform });
  }

  async function fetchReleases() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
    try {
      const response = await fetchImpl(feedUrl, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': `ScaleMax-IDE/${current}` },
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new UpdateError(response.status === 403 || response.status === 429
          ? 'GitHub is limiting checks from this network. Try again in an hour.'
          : `GitHub answered with status ${response.status}.`);
      }
      const body = await readLimited(response, MAX_LIST_BYTES);
      try {
        return JSON.parse(body.toString('utf8'));
      } catch {
        throw new UpdateError('GitHub sent a release list that could not be read.');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function runCheck() {
    set({ status: 'checking', error: '', note: '' });
    try {
      const release = pickRelease(await fetchReleases(), { current, platform, arch, signed: inPlace, systemVersion });
      // A release this Mac is too old for is said so, never offered.
      if (release?.unsupported) set({ status: 'error', release, error: release.unsupported, checkedAt: now(), progress: null });
      else set({ status: release ? 'available' : 'current', release, checkedAt: now(), progress: null });
    } catch (error) {
      set({ status: 'error', checkedAt: now(), progress: null, error: error instanceof UpdateError ? error.message
        : error?.name === 'AbortError' ? 'GitHub did not answer in time. Check your connection and try again.'
          : 'Could not reach GitHub. Check your connection and try again.' });
    }
  }

  /** Asks GitHub for a newer release; a check already running is joined, not repeated. */
  async function check() {
    if (installing || state.status === 'installing') return view();
    if (!busy) busy = runCheck().finally(() => { busy = null; });
    await busy;
    return view();
  }

  /** Downloads the release file into dir and checks it; returns its path. */
  async function download(asset) {
    io.mkdirSync(dir, { recursive: true });
    for (const name of io.readdirSync(dir)) io.rmSync(path.join(dir, name), { force: true, recursive: true });
    const file = path.join(dir, asset.name);
    const partial = `${file}.part`;
    set({ status: 'downloading', progress: { received: 0, total: asset.size }, error: '', note: '' });
    const response = await fetchImpl(asset.url, { headers: { 'user-agent': `ScaleMax-IDE/${current}` }, redirect: 'follow' });
    if (!trustedHost(response.url || asset.url)) throw new UpdateError('The download was sent somewhere other than GitHub, so it was stopped.');
    if (!response.ok) throw new UpdateError(`GitHub answered the download with status ${response.status}.`);
    const reader = response.body?.getReader?.();
    if (!reader) throw new UpdateError('GitHub sent an empty download.');
    const hash = crypto.createHash('sha256');
    const fd = io.openSync(partial, 'w', 0o600);
    let received = 0;
    let shown = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > asset.size) {
          await reader.cancel().catch(() => {});
          throw new UpdateError('The download is larger than GitHub said, so it was stopped.');
        }
        hash.update(value);
        io.writeSync(fd, value);
        if (received - shown >= 1024 * 1024 || received === asset.size) {
          shown = received;
          set({ progress: { received, total: asset.size } });
        }
      }
    } finally {
      io.closeSync(fd);
    }
    if (received !== asset.size || hash.digest('hex') !== asset.sha256) {
      io.rmSync(partial, { force: true });
      throw new UpdateError('The download does not match the file GitHub published, so it was not used.');
    }
    io.renameSync(partial, file);
    return file;
  }

  /** download(), or null after showing why it failed. */
  async function downloadOrFail(asset) {
    try {
      return await download(asset);
    } catch (error) {
      set({ status: 'error', progress: null, error: error instanceof UpdateError ? error.message : 'The download failed. Try again.' });
      return null;
    }
  }

  /** Update now: download, check, then install (Windows, a signed Mac), open the .dmg or save the AppImage (Linux). */
  async function install() {
    if (installing || state.status === 'installing') return view();
    installing = true;
    try {
      return await installOnce();
    } finally {
      installing = false;
    }
  }

  async function installOnce() {
    if (!busy && !state.release) busy = runCheck().finally(() => { busy = null; });
    if (busy) await busy;
    const release = state.release;
    if (!release) throw new UpdateError('ScaleMax IDE is up to date.');
    if (release.unsupported) throw new UpdateError(release.unsupported);
    const asset = chosenAsset(release);
    if (!asset) throw new UpdateError(`Version ${release.version} has no download for this computer. Open its release page instead.`);
    // Downloaded and checked already (a quit was cancelled): quit again, nothing is fetched.
    if (platform === 'win32' && pending && pending.version === release.version && io.existsSync(pending.file)) {
      set({ status: 'installing', progress: null });
      quit();
      return view();
    }
    let file = await downloadOrFail(asset);
    if (!file) return view();
    if (platform === 'win32') {
      // The installer replaces this copy once it has quit, then starts the new version; it is
      // started from will-quit, when the quit is certain.
      pending = { file, version: release.version };
      set({ status: 'installing', progress: null });
      quit();
      return view();
    }
    if (platform === 'linux') return saveAppImage(file);
    if (assetMethod(asset) === 'in-place') {
      set({ status: 'installing', progress: null });
      try {
        await installInPlace(file, asset, release.version);
        // Squirrel.Mac replaces the app when it quits, then starts the new version.
        restart();
        return view();
      } catch (error) {
        // Today's path from here on: download the .dmg (checked like every download) and open it.
        inPlaceFailed = true;
        const reason = error instanceof UpdateError ? error.message : 'The update could not be installed in place.';
        if (!release.fallback) {
          set({ status: 'error', progress: null, error: `${reason} Version ${release.version} has no .dmg for this computer; open its release page instead.` });
          return view();
        }
        file = await downloadOrFail(release.fallback);
        if (!file) return view();
        set({ note: `${reason} The .dmg was opened instead.` });
      }
    }
    const failure = await openPath(file);
    if (failure) {
      set({ status: 'error', progress: null, error: `The download is ready but could not be opened: ${failure}` });
      return view();
    }
    set({ status: 'opened', progress: null });
    return view();
  }

  /**
   * Linux: the checked AppImage goes to Downloads (or stays where it is without one) and is
   * shown. Nothing is made executable: the user does that. Only its file name reaches the window.
   */
  function saveAppImage(file) {
    let target = file;
    try {
      const folder = typeof downloadsDir === 'function' ? downloadsDir() : downloadsDir;
      if (typeof folder === 'string' && path.isAbsolute(folder)) {
        io.mkdirSync(folder, { recursive: true });
        target = path.join(folder, path.basename(file));
        // Copied (Downloads may be on another disk), through a partial file, then moved into place.
        const partial = `${target}.part`;
        io.copyFileSync(file, partial);
        io.renameSync(partial, target);
        io.rmSync(file, { force: true });
      }
    } catch {
      set({ status: 'error', progress: null, error: 'The download is ready but could not be saved in Downloads.' });
      return view();
    }
    try { showItem(target); } catch { /* the file is saved all the same */ }
    set({ status: 'saved', progress: null, savedAs: path.basename(target) });
    return view();
  }

  /**
   * Windows, from will-quit (every window agreed to close): starts the checked installer, once.
   * Returns whether it was started.
   */
  function installOnQuit() {
    if (platform !== 'win32' || !pending) return false;
    const { file } = pending;
    pending = null;
    const child = spawnImpl(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref?.();
    return true;
  }

  /** The quit Update now asked for was cancelled: the installer stays, ready for the next quit. */
  function quitCancelled() {
    if (pending && state.status === 'installing') set({ status: 'ready', progress: null });
  }

  return { check, install, get: view, installOnQuit, quitCancelled };
}

module.exports = { createUpdater, pickRelease, compareVersions, parseVersion, assetName, installMethod, trustedHost, requiredMacos, olderThan, RELEASES_URL, UpdateError };
