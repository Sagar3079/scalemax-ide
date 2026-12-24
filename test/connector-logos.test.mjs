// The brands' logos on the connector cards (src/connector-logos.mjs and the files beside it).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { CONNECTOR_LOGO_IDS, DARK_LOGO_IDS, connectorLogo } from '../src/connector-logos.mjs';
import { CONNECTOR_CATALOG } from '../src/connector-catalog.js';

const folder = new URL('../src/connector-logos/', import.meta.url);

test('a connector with a file gets its address, any other gets none', () => {
  assert.equal(connectorLogo('notion'), 'connector-logos/notion.png');
  assert.equal(connectorLogo('custom-abcdefgh23'), '', 'a server added by address shows its initials');
  assert.equal(connectorLogo('../main'), '');
  assert.equal(connectorLogo(undefined), '');
});

test('the list and the folder agree, and every file is a small square PNG', () => {
  const files = readdirSync(folder).filter((name) => name.endsWith('.png')).map((name) => name.slice(0, -'.png'.length)).sort();
  assert.deepEqual(files, [...CONNECTOR_LOGO_IDS].sort(), 'one file per listed id, and no file that is not listed');
  assert.deepEqual(readdirSync(folder).filter((name) => !name.endsWith('.png')), [], 'nothing else is in the folder');
  for (const id of CONNECTOR_LOGO_IDS) {
    assert.match(id, /^[a-z0-9][a-z0-9-]*$/, `${id}: safe in an address`);
    const bytes = readFileSync(new URL(`${id}.png`, folder));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${id}: a PNG`);
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    assert.ok(width === height && width >= 24 && width <= 128, `${id}: square, 24 to 128 px (is ${width}x${height})`);
    assert.ok(bytes.length <= 40_000, `${id}: under 40 KB (is ${bytes.length})`);
  }
});

test('every connector of this computer has its logo', () => {
  assert.equal(CONNECTOR_CATALOG.length, 40);
  assert.deepEqual(CONNECTOR_CATALOG.filter((entry) => !CONNECTOR_LOGO_IDS.has(entry.id)).map((entry) => entry.id), []);
});

test('the card code draws the logo and keeps the initials for the rest', () => {
  const badge = readFileSync(new URL('../src/connector-badge.js', import.meta.url), 'utf8');
  assert.match(badge, /connectorLogo\(id\)/);
  assert.match(badge, /addEventListener\('error', letters/, 'a file that cannot be read falls back to the initials');
  assert.doesNotMatch(badge, /innerHTML|https?:/, 'no markup strings, and nothing from the network');
  assert.match(readFileSync(new URL('../src/hub-ui.js', import.meta.url), 'utf8'), /connectorBadge\(/, 'the rows draw it');
  const css = readFileSync(new URL('../src/hub.css', import.meta.url), 'utf8');
  assert.match(css, /\[data-theme="dark"\] \.hub-avatar\.is-dark\s*\{[^}]*background:/, 'only a dark mark gets a light ground, and only in the dark');
  assert.match(badge, /DARK_LOGO_IDS\.has\(id\)/);
  for (const id of DARK_LOGO_IDS) assert.ok(CONNECTOR_LOGO_IDS.has(id), id);
});
