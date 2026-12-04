'use strict';
// The release checks (final review F2 I1): a tag must name package.json's version, and the
// installer check must see the version change.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tagProblem } = require('../build/release-version.cjs');
const { versionProblem, versionCheckRequired, parseArgs, SKIPPED } = require('../build/ci-update-check.cjs');

test('F2 I1: a tag that is not v plus package.json\'s version fails the release build', () => {
  assert.equal(tagProblem('v1.0.0-beta.8', '1.0.0-beta.8'), '');
  assert.match(tagProblem('v1.0.0-beta.8', '1.0.0-beta.7'), /does not match package\.json's version 1\.0\.0-beta\.7/);
  assert.match(tagProblem('1.0.0-beta.8', '1.0.0-beta.8'), /does not match/);
  assert.match(tagProblem('', '1.0.0'), /No tag/);
  assert.match(tagProblem('v1', 'nonsense'), /no usable version/);
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  const build = workflow.slice(workflow.indexOf('\n  build:'), workflow.indexOf('\n  release:'));
  const release = workflow.slice(workflow.indexOf('\n  release:'));
  for (const job of [build, release]) {
    assert.match(job, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)\n\s+run: node build\/release-version\.cjs "\$GITHUB_REF_NAME"/);
  }
  // The build job also runs on Windows, where the default shell (PowerShell) leaves "$GITHUB_REF_NAME"
  // empty: the first beta 8 tag build stopped there with "No tag was given."
  assert.match(build, /run: node build\/release-version\.cjs "\$GITHUB_REF_NAME"\n\s+shell: bash/, 'bash on every system');
  assert.ok(build.indexOf('release-version.cjs') < build.indexOf('node build/build.cjs'), 'before anything is built');
  assert.ok(release.indexOf('release-version.cjs') < release.indexOf('gh release upload'), 'before anything is uploaded');
});

test('F2 I1: the installer check fails when the update does not change the version', () => {
  assert.equal(versionProblem('1.0.0-beta.7', '1.0.0-beta.8'), '');
  assert.match(versionProblem('1.0.0-beta.7', '1.0.0-beta.7'), /already 1\.0\.0-beta\.7, so this check cannot show that the version changed/);
  assert.match(versionProblem(null, '1.0.0'), /not installed/);
  const source = fs.readFileSync(path.join(__dirname, '..', 'build', 'ci-update-check.cjs'), 'utf8');
  assert.ok(source.indexOf('versionProblem(before.version, expect)') < source.indexOf('fs.writeFileSync(MARKER'), 'checked before anything is updated');
});

test('final follow-up 2: the version-change check applies only on a tag or when the pull request changes the version', () => {
  assert.equal(versionCheckRequired({ event: 'push', ref: 'refs/tags/v1.0.0-beta.8', version: '1.0.0-beta.8' }), true, 'a tag build');
  assert.equal(versionCheckRequired({ event: 'workflow_dispatch', ref: 'refs/tags/v1.0.0-beta.8', version: '1.0.0-beta.8' }), true, 'by hand, on a tag');
  assert.equal(versionCheckRequired({ event: 'pull_request', ref: 'refs/pull/9/merge', baseVersion: '1.0.0-beta.7', version: '1.0.0-beta.8' }), true, 'the pull request raises it');
  assert.equal(versionCheckRequired({ event: 'pull_request', ref: 'refs/pull/9/merge', baseVersion: '1.0.0-beta.7', version: '1.0.0-beta.7' }), false, 'a packaging change that leaves it');
  assert.equal(versionCheckRequired({ event: 'pull_request', ref: 'refs/pull/9/merge', baseVersion: '', version: '1.0.0-beta.7' }), true, 'a base that could not be read never skips it');
  assert.equal(versionCheckRequired({ event: 'workflow_dispatch', ref: 'refs/heads/main', version: '1.0.0-beta.7' }), false, 'by hand on a branch');
  // Skipped: the same version is no failure, and a notice says so.
  assert.equal(versionProblem('1.0.0-beta.7', '1.0.0-beta.7', { required: false }), '');
  assert.match(versionProblem(null, '1.0.0-beta.7', { required: false }), /not installed/, 'still installed first');
  assert.equal(SKIPPED, 'version unchanged: the version-change check is skipped');
  assert.deepEqual(parseArgs(['--from', 'a.exe', '--expect', '1.0.0', '--base-version', '0.9.0']), { from: 'a.exe', expect: '1.0.0', baseVersion: '0.9.0' });
  const source = fs.readFileSync(path.join(__dirname, '..', 'build', 'ci-update-check.cjs'), 'utf8');
  assert.match(source, /versionProblem\(before\.version, expect, \{ required \}\)/);
  assert.match(source, /::notice::\$\{SKIPPED\}/);
  // The workflow hands on the pull request's base version, read from the base branch.
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'installer-check.yml'), 'utf8');
  const job = workflow.slice(workflow.indexOf('\n  update-build:'));
  assert.match(job, /fetch-depth: 0/);
  assert.match(job, /git show "origin\/\$\(\$env:GITHUB_BASE_REF\):package\.json"/);
  assert.match(job, /'--base-version', \$base/);
});
