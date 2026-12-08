'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { signingPlan, notaryKeyKind, NOTARY_VARIABLES, AZURE_VARIABLES } = require('../build/build.cjs');
const afterPack = require('../build/after-pack.cjs');

const MAC = { platform: 'darwin', target: 'mac' };
const WIN = { platform: 'win32', target: 'win' };
const NOTARY = { APPLE_API_KEY: '/keys/AuthKey_ABC.p8', APPLE_API_KEY_ID: 'ABC', APPLE_API_ISSUER: 'issuer-id' };
const AZURE = Object.fromEntries(AZURE_VARIABLES.map((name) => [name, `value-of-${name}`]));

test('without a certificate the macOS build is today\'s ad-hoc one', () => {
  const plan = signingPlan({}, MAC);
  assert.equal(plan.mac, 'ad-hoc');
  assert.deepEqual(plan.args, ['-c.mac.identity=null']);
  assert.equal(afterPack.adHocSigningWanted({ electronPlatformName: 'darwin' }, { SCALEMAX_MAC_SIGNING: plan.mac }), true);
  // A notarization key alone changes nothing.
  assert.deepEqual(signingPlan({ ...NOTARY }, MAC).args, ['-c.mac.identity=null']);
});

test('a Developer ID certificate with an API key signs, notarizes, records it and skips the ad-hoc step', () => {
  for (const certificate of [{ CSC_LINK: 'base64-p12', CSC_KEY_PASSWORD: 'pw' }, { CSC_NAME: 'Developer ID Application: Example (TEAM123)' }]) {
    const plan = signingPlan({ ...certificate, ...NOTARY }, MAC);
    assert.equal(plan.mac, 'developer-id');
    assert.deepEqual(plan.args, ['-c.extraMetadata.scalemaxSigning=developer-id']);
    assert.equal(afterPack.adHocSigningWanted({ electronPlatformName: 'darwin' }, { SCALEMAX_MAC_SIGNING: plan.mac }), false);
    assert.equal(plan.args.some((arg) => arg.includes('pw') || arg.includes('base64-p12') || arg.includes('issuer-id')), false, 'no secret in the arguments');
  }
});

test('a certificate without the whole notarization key is refused, naming only what is missing', () => {
  for (const missing of NOTARY_VARIABLES) {
    const env = { CSC_LINK: 'base64-p12', ...NOTARY };
    delete env[missing];
    assert.throws(() => signingPlan(env, MAC), (error) => error.message.includes(missing) && !error.message.includes('base64-p12'));
  }
});

test('pull-request builds and other systems stay ad hoc, as electron-builder would not sign them', () => {
  const env = { CSC_LINK: 'base64-p12', ...NOTARY };
  assert.equal(signingPlan({ ...env, GITHUB_BASE_REF: 'main' }, MAC).mac, 'ad-hoc');
  assert.equal(signingPlan({ ...env, GITHUB_BASE_REF: 'main', CSC_FOR_PULL_REQUEST: 'true' }, MAC).mac, 'developer-id');
  assert.equal(signingPlan({ ...env, GITHUB_BASE_REF: '' }, MAC).mac, 'developer-id');
  assert.equal(signingPlan(env, { platform: 'linux', target: 'mac' }).mac, 'ad-hoc');
});

test('a Linux build reads no signing variable and passes no signing option', () => {
  const env = { CSC_LINK: 'base64-p12', ...NOTARY, ...AZURE, WIN_CSC_LINK: 'win.p12' };
  for (const platform of ['linux', 'darwin']) {
    const plan = signingPlan(env, { platform, target: 'linux' });
    assert.deepEqual(plan.args, []);
    assert.equal(plan.mac, 'ad-hoc');
    assert.equal(plan.win, 'unsigned');
  }
  // A partly set Developer ID or Azure set does not stop a Linux build.
  assert.doesNotThrow(() => signingPlan({ CSC_LINK: 'base64-p12', AZURE_TENANT_ID: 'x' }, { platform: 'linux', target: 'linux' }));
});

test('Windows signs with Azure Trusted Signing, else a certificate file, else not at all', () => {
  const azure = signingPlan(AZURE, WIN);
  assert.equal(azure.win, 'azure');
  assert.deepEqual(azure.args.sort(), [
    '-c.win.azureSignOptions.certificateProfileName=value-of-AZURE_TRUSTED_SIGNING_PROFILE',
    '-c.win.azureSignOptions.codeSigningAccountName=value-of-AZURE_TRUSTED_SIGNING_ACCOUNT',
    '-c.win.azureSignOptions.endpoint=value-of-AZURE_TRUSTED_SIGNING_ENDPOINT',
    '-c.win.azureSignOptions.publisherName=value-of-AZURE_TRUSTED_SIGNING_PUBLISHER',
  ]);
  assert.equal(azure.args.some((arg) => arg.includes('AZURE_CLIENT_SECRET')), false, 'the client secret stays in the environment');
  const partial = { ...AZURE };
  delete partial.AZURE_CLIENT_SECRET;
  assert.throws(() => signingPlan(partial, WIN), /AZURE_CLIENT_SECRET/);
  assert.equal(signingPlan({ WIN_CSC_LINK: 'base64-pfx' }, WIN).win, 'certificate');
  assert.deepEqual(signingPlan({ WIN_CSC_LINK: 'base64-pfx' }, WIN).args, []);
  assert.equal(signingPlan({}, WIN).win, 'unsigned');
  // A Windows build never touches the macOS options.
  assert.equal(signingPlan({ CSC_LINK: 'x', ...NOTARY }, WIN).args.some((arg) => arg.startsWith('-c.mac')), false);
});

test('the notarization key may be a file path or the key text from a CI secret', () => {
  assert.equal(notaryKeyKind('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'), 'contents');
  assert.equal(notaryKeyKind('/keys/AuthKey.p8', (file) => file === '/keys/AuthKey.p8'), 'path');
  assert.equal(notaryKeyKind('/missing.p8', () => false), null);
  assert.equal(notaryKeyKind(''), null);
});

test('the entitlements file exists and package.json points the hardened runtime at it', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.build.mac.hardenedRuntime, true);
  assert.equal(pkg.build.mac.entitlements, 'build/entitlements.mac.plist');
  assert.equal(pkg.build.mac.entitlementsInherit, 'build/entitlements.mac.plist');
  assert.equal('identity' in pkg.build.mac, false, 'build/build.cjs decides; identity null would stop Developer ID signing');
  const plist = fs.readFileSync(path.join(root, pkg.build.mac.entitlements), 'utf8');
  assert.match(plist, /com\.apple\.security\.cs\.allow-jit/);
  // Dictation: the hardened runtime blocks the microphone without the entitlement, and macOS ends
  // an app that asks for it without saying why.
  assert.match(plist, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
  assert.match(pkg.build.mac.extendInfo.NSMicrophoneUsageDescription, /dictate/);
  assert.doesNotMatch(plist, /com\.apple\.security\.device\.camera/);
  assert.doesNotMatch(plist, /disable-library-validation<\/key>/);
  assert.doesNotMatch(plist, /allow-unsigned-executable-memory<\/key>/, 'allow-jit is enough for current Electron');
  assert.ok(pkg.build.mac.target.includes('zip'), 'the -mac.zip is what Update now installs in place');
});

test('the Mac app is built for Apple silicon and for Intel, and the Intel one is started on an Intel Mac', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.build, 'node build/build.cjs --mac --arm64 --x64');
  // The names Update now asks a release for (lib/updates.cjs) are the names the build writes.
  const { assetName } = require('../lib/updates.cjs');
  const written = (arch, ext) => (ext === 'dmg' ? pkg.build.dmg.artifactName : pkg.build.mac.artifactName)
    .replace('${version}', '1.2.3').replace('${arch}', arch).replace('${ext}', ext);
  for (const arch of ['arm64', 'x64']) {
    assert.equal(written(arch, 'dmg'), assetName('1.2.3', { platform: 'darwin', arch }));
    assert.equal(written(arch, 'zip'), assetName('1.2.3', { platform: 'darwin', arch, inPlace: true }));
  }
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const build = workflow.slice(workflow.indexOf('\n  build:'), workflow.indexOf('\n  mac-intel:'));
  const intel = workflow.slice(workflow.indexOf('\n  mac-intel:'), workflow.indexOf('\n  release:'));
  const release = workflow.slice(workflow.indexOf('\n  release:'));
  assert.match(build, /- os: macos-latest\n\s+target: --mac\n\s+arches: --arm64 --x64\n/);
  assert.match(build, /run: node build\/build\.cjs \$\{\{ matrix\.target \}\} \$\{\{ matrix\.arches \}\}\n/);
  // `target` stays the bare system: the lines that hand the signing secrets to the build compare it.
  assert.equal((build.match(/matrix\.target == '--mac' && github\.event_name != 'pull_request' && secrets\./g) || []).length, 5);
  for (const file of ['arm64.dmg', 'arm64-mac.zip', 'x64.dmg', 'x64-mac.zip']) assert.ok(build.includes(`"ScaleMax-IDE-$version-${file}"`), file);
  assert.match(intel, /needs: build\n\s+runs-on: macos-26-intel\n/);
  assert.match(intel, /test "\$\(uname -m\)" = x86_64/);
  assert.match(intel, /ditto -x -k "files\/ScaleMax-IDE-\$version-x64-mac\.zip" app/);
  assert.match(intel, /node build\/ci-launch\.cjs "\$binary"\n\s+node build\/ci-launch\.cjs --packaged "\$binary"/);
  assert.match(release, /needs: \[test, build, mac-intel\]/, 'no release without the Intel app having started');
});
