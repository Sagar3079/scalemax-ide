'use strict';
// Every download the Cowork virtual machine needs, pinned to one exact file and its SHA-256.
// Nothing here is looked up at run time ("latest"): a new release is used only after someone
// changes this file. A pin whose checksum is not a real SHA-256 (PLACEHOLDER, a typo) refuses to
// download at all (checkPin), so a wrong pin fails closed instead of running unverified code.
//
// How to refresh (do all of one block together, then run test/vm-pins.test.cjs):
//   Lima: pick a release on https://github.com/lima-vm/lima/releases, set LIMA.version, open its
//     SHA256SUMS asset, check that file's own hash against the one the release page shows, and
//     copy the four lima-<version>-<OS>-<arch>.tar.gz lines (not the "additional-guestagents"
//     ones) into LIMA.files.
//   Ubuntu cloud image (Lima): pick a dated folder on
//     https://cloud-images.ubuntu.com/releases/noble/ (release-YYYYMMDD; never "current", whose
//     files change), and copy the ubuntu-24.04-server-cloudimg-{amd64,arm64}.img lines of its
//     SHA256SUMS. Ubuntu keeps old dated folders for years, but not forever.
//   Ubuntu WSL image (Windows): https://releases.ubuntu.com/noble/ lists ubuntu-24.04.N-wsl-amd64.wsl
//     with its SHA256SUMS. Point releases are removed some time after the next one ships, so this
//     pin goes stale sooner than the others: refresh it with each Ubuntu point release.
// Checked by hand on 2026-11-29 (see the Task 8 report for what was and was not verified).

const PLACEHOLDER = 'PLACEHOLDER-SHA256-NOT-VERIFIED';

const MB = 1024 * 1024;

const LIMA = Object.freeze({
  version: '2.3.0',
  base: 'https://github.com/lima-vm/lima/releases/download/v2.3.0/',
  // Keyed by `${process.platform}-${process.arch}`.
  files: Object.freeze({
    'darwin-arm64': Object.freeze({ name: 'lima-2.3.0-Darwin-arm64.tar.gz', sha256: 'b7af444bd8f91d3c307477e562f2cf3bd7595d62b9429185e4fa841563578cfc', bytes: 48 * MB }),
    'darwin-x64': Object.freeze({ name: 'lima-2.3.0-Darwin-x86_64.tar.gz', sha256: 'd58bc7d6b8158d638720d8c8fdb17eb58527dfead6a29a5b60f48a35ee4a65a6', bytes: 36 * MB }),
    'linux-arm64': Object.freeze({ name: 'lima-2.3.0-Linux-aarch64.tar.gz', sha256: '7e295d243d9b9439fa05628500daff4371a6861cc7e995ac4af4a0781f736cc6', bytes: 33 * MB }),
    'linux-x64': Object.freeze({ name: 'lima-2.3.0-Linux-x86_64.tar.gz', sha256: 'cc8ba97f1c801b899f7c9eda9919dfc4ce4fa2c140c53e5add15aa2d0a1936f9', bytes: 36 * MB }),
  }),
  maxBytes: 200 * MB,
});

const UBUNTU_IMAGE = Object.freeze({
  release: '24.04 LTS',
  serial: '20261017',
  base: 'https://cloud-images.ubuntu.com/releases/noble/release-20261017/',
  // Keyed by process.arch; `limaArch` is what the Lima configuration calls it.
  files: Object.freeze({
    x64: Object.freeze({ name: 'ubuntu-24.04-server-cloudimg-amd64.img', sha256: '04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94', bytes: 593 * MB, limaArch: 'x86_64' }),
    arm64: Object.freeze({ name: 'ubuntu-24.04-server-cloudimg-arm64.img', sha256: '50e24e1fb79e89116e939d90aa7738f7af48c442fa1bc2510131e0b39c50348e', bytes: 588 * MB, limaArch: 'aarch64' }),
  }),
  maxBytes: 2048 * MB,
});

const WSL_IMAGE = Object.freeze({
  release: '24.04.5 LTS',
  base: 'https://releases.ubuntu.com/noble/',
  files: Object.freeze({
    x64: Object.freeze({ name: 'ubuntu-24.04.5-wsl-amd64.wsl', sha256: 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e', bytes: 371 * MB }),
  }),
  maxBytes: 2048 * MB,
});

// Where downloads may come from (every redirect is checked against it). GitHub release assets
// redirect from github.com to its asset storage.
const DOWNLOAD_HOSTS = Object.freeze([
  'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
  'cloud-images.ubuntu.com', 'releases.ubuntu.com',
]);

const SHA256 = /^[0-9a-f]{64}$/;

class PinError extends Error {
  constructor(message, code = 'VM_PIN_UNVERIFIED') {
    super(message);
    this.name = 'PinError';
    this.code = code;
  }
}

/** Whether `value` is a real SHA-256 (not the placeholder, not all zeros, lowercase hex). */
function isRealChecksum(value) {
  return typeof value === 'string' && SHA256.test(value) && !/^0+$/.test(value);
}

/**
 * Throws unless `pin` ({ name, sha256 }) is safe to download: a file name without folders and a
 * real checksum. Says so plainly, because only a changed pins file can fix it.
 */
function checkPin(pin, what = 'this download') {
  if (!pin || typeof pin.name !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(pin.name)) {
    throw new PinError(`ScaleMax has no pinned file for ${what} on this computer, so it will not download one.`, 'VM_UNSUPPORTED');
  }
  if (!isRealChecksum(pin.sha256)) {
    throw new PinError(`The checksum pinned for ${pin.name} is still a placeholder (or not a SHA-256), so ScaleMax will not download or run it. Someone has to verify the file and put its real checksum in lib/vm/pins.cjs first.`);
  }
  return pin;
}

/** The download URL of a pinned file (https only, under its block's base). */
function pinUrl(block, pin) {
  const url = new URL(pin.name, block.base);
  if (url.protocol !== 'https:' || !DOWNLOAD_HOSTS.includes(url.hostname)) throw new PinError(`The pinned address for ${pin.name} is not an allowed download host.`, 'VM_PIN_UNVERIFIED');
  return url.href;
}

function limaPin(platform = process.platform, arch = process.arch) {
  return LIMA.files[`${platform}-${arch}`] || null;
}
function imagePin(arch = process.arch) {
  return UBUNTU_IMAGE.files[arch] || null;
}
function wslPin(arch = process.arch) {
  return WSL_IMAGE.files[arch] || null;
}

module.exports = {
  LIMA, UBUNTU_IMAGE, WSL_IMAGE, DOWNLOAD_HOSTS, PLACEHOLDER, PinError,
  isRealChecksum, checkPin, pinUrl, limaPin, imagePin, wslPin,
};
