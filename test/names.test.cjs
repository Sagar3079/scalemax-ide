'use strict';
// One other app is never named in this repository, in any spelling: not in what the user reads, not
// in code, comments, styles, file names, tests or documents. Say what a thing does instead.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
// From pieces, so this file does not hold the name either. Together, apart, with a dash, a dot or an
// underscore, on two lines, in any case.
const NAME = new RegExp(['open', 'code'].join('[\\s\\u00a0_.\\-\\u2010-\\u2015]{0,8}'), 'i');
// Libraries as their makers wrote them, and what is never part of the repository.
const VENDORED = /^(?:lib|src|assets)\/vendor\/|^package-lock\.json$/;
const NOT_OURS = new Set(['.git', 'node_modules', 'dist', '.cache']);

/** Tracked files and new ones that are not ignored; without Git, every file. */
function files() {
  try {
    const list = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const names = [...new Set(list.split('\0').filter(Boolean))];
    if (names.length) return names.filter((name) => fs.existsSync(path.join(ROOT, name)));
  } catch { /* no Git here */ }
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (!dir && NOT_OURS.has(entry.name)) continue;
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) found.push(name);
    }
  };
  walk('');
  return found;
}

/** Where `text` names it: line numbers. */
function hits(text) {
  const lines = [];
  for (const match of text.matchAll(new RegExp(NAME.source, 'gi'))) lines.push(text.slice(0, match.index).split('\n').length);
  return lines;
}

test('the other app is named nowhere: no file name, no text', () => {
  const names = files().filter((name) => !VENDORED.test(name) && !NOT_OURS.has(name.split('/')[0]));
  assert.ok(names.length > 200 && names.includes('main.js') && names.includes('test/names.test.cjs'), `only ${names.length} files were found`);
  const found = [];
  for (const name of names) {
    if (NAME.test(name)) found.push(name);
    const stat = fs.lstatSync(path.join(ROOT, name));
    if (!stat.isFile()) continue;
    const bytes = fs.readFileSync(path.join(ROOT, name));
    // A picture, a font, a program: no text.
    if (bytes.subarray(0, 8192).includes(0)) continue;
    for (const line of hits(bytes.toString('utf8'))) found.push(`${name}:${line}`);
  }
  assert.deepEqual(found, []);
});

test('the search finds every spelling, and not words that only look alike', () => {
  const [one, two] = ['open', 'code'];
  for (const text of [`${one}${two}`, `${one[0].toUpperCase()}${one.slice(1)}${two[0].toUpperCase()}${two.slice(1)}`, `${one.toUpperCase()}-${two.toUpperCase()}`,
    `${one} ${two}`, `${one}_${two}.json`, `an ${one}\n// ${two}`.replace('// ', ''), `${one}.${two}`]) assert.deepEqual(hits(`x ${text}`).length, 1, text);
  for (const text of ['open the code', 'opened code', 'openSnippet', 'open source code', 'vscode']) assert.deepEqual(hits(text), [], text);
});
