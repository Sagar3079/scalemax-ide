'use strict';
// The release checks (final review F2 I1): a tag must name package.json's version, and the
// installer check must see the version change.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tagProblem } = require('../build/release-version.cjs');
const { versionProblem } = require('../build/ci-update-check.cjs');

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
