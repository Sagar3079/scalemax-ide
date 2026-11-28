'use strict';

// electron-builder afterPack hook: ad-hoc signs the packaged macOS app, unless this build is
// Developer ID signed (build/build.cjs sets SCALEMAX_MAC_SIGNING=developer-id when a certificate
// is in the environment; electron-builder then signs and notarizes it itself, see
// docs/signing.md).
//
// Without it the bundle keeps only the Electron binary's linker signature, which seals neither
// Info.plist nor the resources, so a copy downloaded from the internet is reported as "damaged"
// and macOS offers no way to open it. An ad-hoc signature seals the whole bundle; macOS then
// treats a downloaded copy as an app from an unidentified developer, which the user can allow in
// System Settings → Privacy & Security (see README "Install the app").
//
// build/build.cjs passes -c.mac.identity=null for these builds, so electron-builder skips its own
// signing and keeps this signature.
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** Ad-hoc signing is for macOS builds without a Developer ID certificate. */
function adHocSigningWanted(context, env = process.env) {
  return context?.electronPlatformName === 'darwin' && env.SCALEMAX_MAC_SIGNING !== 'developer-id';
}

async function afterPack(context) {
  if (!adHocSigningWanted(context)) return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
}

module.exports = afterPack;
module.exports.adHocSigningWanted = adHocSigningWanted;
