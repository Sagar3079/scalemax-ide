// A text that names a place ("Settings > Permissions", "Add-ons, Advanced") sends the reader there: the
// place exists. And what the look of the window hangs on: the platforms a style sheet names are the
// ones the page is marked with, and what lies over the strip can be pressed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SETTINGS_SECTIONS } from '../src/settings-ui.js';

const root = new URL('../', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, root), 'utf8');
const files = (folder, kind) => fs.readdirSync(new URL(folder, root)).filter((name) => kind.test(name)).map((name) => `${folder}${name}`);
// Without the lines that are a comment: they are for us.
const spoken = (name) => read(name).split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*|<!--)/.test(line)).join('\n');
const html = read('src/index.html');

test('a text that names a page of Settings or a tab of Add-ons names one that exists', () => {
  const sections = SETTINGS_SECTIONS.map((section) => section.label);
  const tabs = [...html.matchAll(/data-addons-tab="\w+"[^>]*>([^<]+)</g)].map((match) => match[1].trim());
  assert.deepEqual(tabs, ['Apps', 'Tools', 'Skills', 'Advanced']);
  const wrong = [];
  let found = 0;
  for (const name of ['main.js', 'src/index.html', ...files('src/', /\.m?js$/), ...files('lib/', /\.cjs$/)]) {
    // (Where an app is registered at its maker is on their pages.)
    if (name === 'lib/oauth-catalog.cjs') continue;
    const text = spoken(name);
    for (const [all, place] of text.matchAll(/Settings (?:>|→) ([A-Z][A-Za-z ]*)/g)) {
      found += 1;
      if (!sections.some((label) => place.startsWith(label))) wrong.push(`${name}: ${all}`);
    }
    for (const [all, place] of text.matchAll(/Add-ons(?: >| →|,) ([A-Z][A-Za-z]*)/g)) {
      found += 1;
      if (!tabs.includes(place)) wrong.push(`${name}: ${all}`);
    }
  }
  assert.ok(found >= 5, `${found} places named`);
  assert.deepEqual(wrong, []);
});

test('one word for one thing: no word of an earlier version in what the window says', () => {
  const said = [];
  for (const name of files('src/', /\.m?js$/)) {
    for (const [line] of spoken(name).matchAll(/(['`])(?:Forked|Rewound|Top up)\b[^'`]*\1/g)) said.push(`${name}: ${line}`);
  }
  assert.deepEqual(said, []);
});

test('nobody is sent to a place that has no such name: what Git put aside is found in Changes', () => {
  const said = [...files('src/', /\.m?js$/), ...files('lib/', /\.cjs$/), 'src/index.html', 'main.js'].filter((name) => /Git panel|Workspace (?:tab|view)/.test(spoken(name)));
  assert.deepEqual(said, []);
});

test('style sheets name only platforms the page is marked with', () => {
  const marks = [.../dataset\.platform = ([^;]+);/.exec(read('src/app.js'))[1].matchAll(/'(\w+)'/g)].map((match) => match[1]);
  assert.deepEqual(marks.sort(), ['linux', 'mac', 'win']);
  for (const name of files('src/', /\.css$/)) {
    for (const [, platform] of read(name).matchAll(/data-platform="?(\w+)"?/g)) assert.ok(marks.includes(platform), `${name}: ${platform}`);
  }
});

test('what lies over the strip takes the mouse; on Windows nothing dims it, and no Close stands under its buttons', () => {
  assert.match(read('src/base.css'), /\n\[popover\] \{\s*-webkit-app-region: no-drag;/);
  assert.match(read('src/base.css'), /data-platform="win"\] dialog::backdrop \{\s*inset: var\(--strip-h\) 0 0;/);
  const viewer = read('src/viewer.css');
  assert.match(viewer, /data-platform="win"\] dialog\.viewer \{\s*inset: var\(--strip-h\) 0 0;/);
  assert.match(viewer, /data-platform="win"\] \.viewer-bar \{\s*padding-right: calc\(152px \/ var\(--sm-zoom, 1\)\);/);
});
