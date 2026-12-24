// An element that moved or went leaves scripts and styles that still look for it: they fail without
// a word. Every id they name is in the page, or made by a script.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const folder = new URL('../src/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, folder), 'utf8');
const html = read('index.html');
const inPage = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
const names = fs.readdirSync(folder);
const scripts = names.filter((name) => /\.m?js$/.test(name)).map((name) => [name, read(name)]);
const made = scripts.flatMap(([, source]) => [...source.matchAll(/(?:\.id = |\bid: |'id', )[`']([A-Za-z][\w-]+)[`']/g)].map((match) => match[1]));
const known = new Set([...inPage, ...made]);

test('no id is in the page twice, and every one that is pointed at is there', () => {
  assert.deepEqual(inPage.filter((id, index) => inPage.indexOf(id) !== index), []);
  const pointed = [...html.matchAll(/\s(?:for|aria-controls|aria-labelledby|aria-describedby)="([^"]+)"/g)].flatMap((match) => match[1].split(' '));
  assert.deepEqual(pointed.filter((id) => !known.has(id)), []);
});

test('scripts look only for ids that exist', () => {
  for (const [name, source] of scripts) {
    const wanted = [
      ...source.matchAll(/(?:\$\$?|querySelector(?:All)?|bindPopover|openPopover)\(\s*'#([A-Za-z][\w-]*)/g),
      ...source.matchAll(/(?:getElementById|byId)\('([^']+)'\)/g),
    ].map((match) => match[1]);
    assert.deepEqual([...new Set(wanted)].filter((id) => !known.has(id)), [], name);
  }
});

test('style sheets name only ids that exist', () => {
  for (const name of names.filter((file) => file.endsWith('.css') && file !== 'browser-empty.css')) {
    const rules = read(name).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{[^{}]*\}/g, '{}');
    const wanted = [...rules.matchAll(/#([A-Za-z][\w-]*)/g)].map((match) => match[1]);
    assert.deepEqual([...new Set(wanted)].filter((id) => !known.has(id)), [], name);
  }
});
