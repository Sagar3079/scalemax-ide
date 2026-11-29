#!/usr/bin/env node
'use strict';
// CI, on a release tag (final review F2 I1): the tag must be "v" plus package.json's version.
// electron-builder names every file after package.json's version, and lib/updates.cjs looks for
// files named after the tag, so a tag pushed before the version was raised would publish a
// release no installed copy can download.
//
//   node build/release-version.cjs <tag>          exits 1, with the reason, when they differ
//   node build/release-version.cjs --notes        prints the release's requirement lines
//
// Choosing the version is the owner's decision: this only checks it.
const fs = require('node:fs');
const path = require('node:path');

/** Why `tag` cannot be released from a package.json at `version` ('' when it can). */
function tagProblem(tag, version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return `package.json has no usable version ("${version}").`;
  if (typeof tag !== 'string' || !tag) return 'No tag was given.';
  if (tag !== `v${version}`) return `The tag ${tag} does not match package.json's version ${version}: the files would be named ScaleMax-IDE-${version}-…, and installed copies would find no download for ${tag}. Raise "version" in package.json (and package-lock.json) to ${tag.replace(/^v/, '')} in a commit, then tag that commit.`;
  return '';
}

/**
 * The lines every release's notes must keep, as lib/updates.cjs reads them: the macOS this build
 * needs (package.json build.mac.minimumSystemVersion).
 */
function requirementLines(pkg) {
  const minimum = pkg?.build?.mac?.minimumSystemVersion;
  return typeof minimum === 'string' && /^\d+(?:\.\d+){0,2}$/.test(minimum) ? [`Requires macOS ${minimum} or later.`] : [];
}

if (require.main === module) {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  if (process.argv[2] === '--notes') {
    console.log(requirementLines(pkg).join('\n'));
  } else {
    const problem = tagProblem(process.argv[2], pkg.version);
    if (problem) {
      console.error(`::error::${problem}`);
      process.exitCode = 1;
    } else {
      console.log(`[release-version] ${process.argv[2]} matches package.json`);
    }
  }
}

module.exports = { tagProblem, requirementLines };
