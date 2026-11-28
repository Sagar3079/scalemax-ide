'use strict';
// npm run build (macOS .dmg and .zip), build:win (Windows installer .exe), build:linux (AppImage
// and .deb for x64 and arm64) and build:dir: electron-builder with the build number taken from
// the commit count. On macOS it is CFBundleVersion (About shows it); on Windows the fourth part of
// the file version (1.0.0.87); on Linux the AppImage's X-AppImage-Version.
// A script rather than "$(git …)" in package.json, which only a Unix shell understands.
//
// Signing (docs/signing.md) is chosen from the environment, never from files in the repository:
//   - macOS: with a Developer ID certificate (CSC_LINK, or CSC_NAME for one in the keychain)
//     electron-builder signs with the hardened runtime and build/entitlements.mac.plist, then
//     notarizes with an App Store Connect API key (APPLE_API_KEY, APPLE_API_KEY_ID,
//     APPLE_API_ISSUER). The packaged package.json records `scalemaxSigning: "developer-id"`, so
//     Update now installs in place (lib/mac-updates.cjs). Without a certificate the build is the
//     ad-hoc one from before (build.mac.identity null, build/after-pack.cjs signs it ad hoc).
//   - Windows: Azure Trusted Signing when all its variables are set, else a certificate file
//     (WIN_CSC_LINK), else unsigned.
//   - Linux: never signed; no signing variable is read and no signing option is passed.
// Only variable names are printed, never their values.
//
//   node build/build.cjs --mac | --win | --linux [more electron-builder options]
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const NOTARY_VARIABLES = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];
// Azure Trusted Signing: the service principal (read by Azure's EnvironmentCredential) and the
// account electron-builder's win.azureSignOptions names.
const AZURE_CREDENTIALS = ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'];
const AZURE_OPTIONS = {
  AZURE_TRUSTED_SIGNING_ENDPOINT: 'endpoint',
  AZURE_TRUSTED_SIGNING_ACCOUNT: 'codeSigningAccountName',
  AZURE_TRUSTED_SIGNING_PROFILE: 'certificateProfileName',
  AZURE_TRUSTED_SIGNING_PUBLISHER: 'publisherName',
};
const AZURE_VARIABLES = [...AZURE_CREDENTIALS, ...Object.keys(AZURE_OPTIONS)];
const SIGNED_MARK = 'developer-id';

function buildNumber() {
  try {
    const count = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^\d+$/.test(count) ? count : '0';
  } catch {
    return '0';
  }
}

const present = (env, name) => typeof env[name] === 'string' && env[name].trim() !== '';

/** electron-builder skips macOS signing on pull-request builds (builder-util isPullRequest). */
function isPullRequest(env) {
  const set = (value) => Boolean(value) && value !== 'false';
  const pr = ['TRAVIS_PULL_REQUEST', 'CIRCLE_PULL_REQUEST', 'BITRISE_PULL_REQUEST', 'APPVEYOR_PULL_REQUEST_NUMBER', 'GITHUB_BASE_REF'].some((name) => set(env[name]));
  const allowed = typeof env.CSC_FOR_PULL_REQUEST === 'string' && ['true', '', '1'].includes(env.CSC_FOR_PULL_REQUEST.trim());
  return pr && !allowed;
}

/**
 * How this build signs, from the environment alone (a pure function: no files, no processes).
 * Returns { mac: 'developer-id' | 'ad-hoc', win: 'azure' | 'certificate' | 'unsigned',
 * args: electron-builder options, notes: lines to print (names only) }. For target 'linux' it
 * reads nothing and returns no options (the AppImage and .deb are not signed). Throws when a set of
 * variables is only partly there, so a release is never quietly built half signed.
 */
function signingPlan(env = process.env, { platform = process.platform, target = 'mac' } = {}) {
  const args = [];
  const notes = [];
  let mac = 'ad-hoc';
  let win = 'unsigned';

  if (target === 'mac') {
    const certificate = present(env, 'CSC_LINK') || present(env, 'CSC_NAME');
    const notary = NOTARY_VARIABLES.filter((name) => present(env, name));
    if (certificate && platform !== 'darwin') {
      notes.push('macOS: a Developer ID certificate is set, but only macOS can sign; building ad hoc.');
    } else if (certificate && isPullRequest(env)) {
      notes.push('macOS: pull-request build; electron-builder does not sign these, so building ad hoc.');
    } else if (certificate) {
      if (notary.length !== NOTARY_VARIABLES.length) {
        const missing = NOTARY_VARIABLES.filter((name) => !notary.includes(name));
        throw new Error(`A Developer ID certificate is set but notarization is not: set ${missing.join(', ')} (see docs/signing.md).`);
      }
      mac = SIGNED_MARK;
      args.push(`-c.extraMetadata.scalemaxSigning=${SIGNED_MARK}`);
      notes.push('macOS: Developer ID signing with the hardened runtime, then notarization (App Store Connect API key).');
    } else if (notary.length) {
      notes.push(`macOS: ${notary.join(', ')} set without a certificate (CSC_LINK); building ad hoc.`);
    }
    if (mac !== SIGNED_MARK) {
      // No signing by electron-builder at all; build/after-pack.cjs signs ad hoc.
      args.push('-c.mac.identity=null');
      if (!notes.length) notes.push('macOS: no Developer ID certificate; signing ad hoc.');
    }
  }

  if (target === 'win') {
    const azure = AZURE_VARIABLES.filter((name) => present(env, name));
    if (azure.length === AZURE_VARIABLES.length) {
      win = 'azure';
      for (const [name, option] of Object.entries(AZURE_OPTIONS)) args.push(`-c.win.azureSignOptions.${option}=${env[name].trim()}`);
      notes.push('Windows: Azure Trusted Signing.');
    } else if (azure.length) {
      const missing = AZURE_VARIABLES.filter((name) => !azure.includes(name));
      throw new Error(`Azure Trusted Signing is partly set: also set ${missing.join(', ')} (see docs/signing.md).`);
    } else if (present(env, 'WIN_CSC_LINK')) {
      win = 'certificate';
      notes.push('Windows: signing with the certificate file in WIN_CSC_LINK.');
    } else {
      notes.push('Windows: unsigned (no Azure Trusted Signing or certificate variables).');
    }
  }

  if (target === 'linux') notes.push('Linux: AppImage and .deb, not signed.');
  return { mac, win, args, notes };
}

/**
 * APPLE_API_KEY must be the path of the .p8 file for notarytool; CI secrets hold its text. Returns
 * 'path' when it names a file, 'contents' when it is the key itself, null otherwise.
 */
function notaryKeyKind(value, exists = fs.existsSync) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (/-----BEGIN PRIVATE KEY-----/.test(value)) return 'contents';
  return exists(value) ? 'path' : null;
}

/** Writes a key given as text to a private temporary file; returns { path, remove }. */
function writeNotaryKey(contents, keyId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalemax-notary-'));
  const safeId = /^[A-Za-z0-9]{1,32}$/.test(keyId || '') ? keyId : crypto.randomBytes(6).toString('hex');
  const file = path.join(dir, `AuthKey_${safeId}.p8`);
  fs.writeFileSync(file, contents.endsWith('\n') ? contents : `${contents}\n`, { mode: 0o600 });
  return { path: file, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const target = args.includes('--win') ? 'win' : args.includes('--linux') ? 'linux' : 'mac';
  let plan;
  try {
    plan = signingPlan(process.env, { target });
  } catch (error) {
    console.error(`[ScaleMax] ${error.message}`);
    process.exit(1);
  }
  for (const line of plan.notes) console.log(`[ScaleMax] ${line}`);
  const number = buildNumber();
  const cli = require.resolve('electron-builder/cli.js', { paths: [ROOT] });
  const env = { ...process.env, BUILD_NUMBER: number, SCALEMAX_MAC_SIGNING: plan.mac };
  let key = null;
  if (plan.mac === SIGNED_MARK) {
    const kind = notaryKeyKind(env.APPLE_API_KEY);
    if (!kind) {
      console.error('[ScaleMax] APPLE_API_KEY must be the path of the .p8 key file, or the key itself (see docs/signing.md).');
      process.exit(1);
    }
    if (kind === 'contents') {
      key = writeNotaryKey(env.APPLE_API_KEY, env.APPLE_API_KEY_ID);
      env.APPLE_API_KEY = key.path;
    }
  }
  // Windows takes the number from BUILD_NUMBER; a buildVersion would become its file version.
  const extra = target === 'win' ? [] : [`-c.buildVersion=${number}`];
  let result;
  try {
    result = spawnSync(process.execPath, [cli, ...args, ...extra, ...plan.args, '--publish', 'never'], { cwd: ROOT, stdio: 'inherit', env });
  } finally {
    key?.remove();
  }
  process.exit(result.status === null ? 1 : result.status);
}

module.exports = { buildNumber, signingPlan, notaryKeyKind, isPullRequest, NOTARY_VARIABLES, AZURE_VARIABLES, SIGNED_MARK };
