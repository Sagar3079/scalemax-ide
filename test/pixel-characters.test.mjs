import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  blankGrid, gridFromRows, gridPaths, companionHead,
  productMark, pathNodes, pixelSvg, renderProductMark,
} from '../src/pixel-characters.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const OUTLINE = '#1B1830';
const HEX = /^#[0-9a-f]{6}$/i;
// A path is rows of squares and nothing else: "M<x> <y>h<length>v1h-<length>z", repeated.
const RUNS = /^(?:M\d+ \d+h\d+v1h-\d+z)+$/;

/** Every square a path covers, as "x,y". */
function squaresOf(d) {
  const out = [];
  for (const [, x, y, length, back] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    assert.equal(length, back, 'a run closes on itself');
    for (let i = 0; i < Number(length); i += 1) out.push(`${Number(x) + i},${y}`);
  }
  return out;
}

function assertPaths(paths, size, label) {
  assert.ok(Array.isArray(paths), label);
  for (const path of paths) {
    assert.match(path.fill, HEX, `${label} fill`);
    assert.match(path.d, RUNS, `${label} d`);
    for (const square of squaresOf(path.d)) {
      const [x, y] = square.split(',').map(Number);
      assert.ok(x >= 0 && x < size && y >= 0 && y < size, `${label} stays on its ${size}x${size} grid (${square})`);
    }
  }
}

class FakeNode {
  constructor(namespace, tag, created) {
    this.namespace = namespace;
    this.tag = tag;
    this.attributes = new Map();
    this.children = [];
    created.push(this);
  }

  setAttribute(name, value) {
    assert.equal(typeof value, 'string', `${name} is set as a string`);
    this.attributes.set(name, value);
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  set innerHTML(value) { throw new Error('markup assignment'); }
}

function fakeDocument() {
  const created = [];
  return { created, createElementNS: (namespace, tag) => new FakeNode(namespace, tag, created) };
}

/* ---------------------------------------------------------------- */
/* Grids                                                             */
/* ---------------------------------------------------------------- */

test('a grid becomes one path per colour, each row run one rectangle', () => {
  const grid = gridFromRows(['aab.', '.bb.', 'a..a', 'zzzz']);
  const paths = gridPaths(grid, { b: '#000002', a: '#000001' });
  assert.deepEqual(paths, [
    { key: 'b', fill: '#000002', d: 'M2 0h1v1h-1zM1 1h2v1h-2z', squares: 3 },
    { key: 'a', fill: '#000001', d: 'M0 0h2v1h-2zM0 2h1v1h-1zM3 2h1v1h-1z', squares: 4 },
  ], 'palette order; "." and letters without a colour draw nothing');
  assert.deepEqual(gridPaths(blankGrid(), { a: '#000001' }), []);
  assert.equal(blankGrid().length, 16);
  assert.ok(blankGrid(8).every((line) => line.length === 8 && line.every((key) => key === '.')));
  assert.deepEqual(gridFromRows(['ab', 'c'], 3), [['a', 'b', '.'], ['c', '.', '.'], ['.', '.', '.']], 'short rows are padded');
});

test('the companion is an 8x8 head with open eyes on its screen', () => {
  const head = companionHead();
  assert.equal(head.size, 8);
  assertPaths([...head.body, ...head.face, ...head.light], 8, 'head');
  assert.deepEqual(head.body.map((path) => path.fill), [OUTLINE, '#5B21B6', '#F4F2FA'], 'one violet, no shade');
  assert.deepEqual(squaresOf(head.face[0].d), ['2,3', '5,3'], 'the eyes, no mouth');
  assert.equal(head.light[0].fill, '#A78BFA');
});

/* ---------------------------------------------------------------- */
/* Product marks                                                     */
/* ---------------------------------------------------------------- */

test('the mark is a 12x12 drawing', () => {
  const mark = productMark();
  assert.equal(mark.size, 12);
  assertPaths(mark.paths, 12, 'mark');
  assert.equal(mark.paths[0].fill, OUTLINE, 'outlined');
  assert.ok(mark.paths.length >= 3);
});

test('pixel art is never smoothed, and its dark outline is lighter on the dark theme', () => {
  const css = readFileSync(new URL('../src/base.css', import.meta.url), 'utf8');
  assert.match(css, /\.pixel-art \{[^}]*image-rendering: pixelated;[^}]*shape-rendering: crispEdges;/);
  // The mark of the name and the companion's body, but never its face, which sits on its own light screen.
  assert.match(css, new RegExp(`\\[data-theme="dark"\\] :is\\(\\.product-mark, \\.mascot-body\\) path\\[fill="${OUTLINE}" i\\] \\{\\n  fill: #6A6399;`));
  assert.doesNotMatch(css, /\.mascot-face path\[fill/);
});

/* ---------------------------------------------------------------- */
/* Drawing                                                           */
/* ---------------------------------------------------------------- */

test('pixel art is drawn as decorative SVG nodes, never from markup', () => {
  const doc = fakeDocument();
  const svg = pixelSvg({
    view: 16,
    size: 48,
    className: 'thing thing--a',
    background: { class: 'tile', x: 0, y: 0, width: 16, height: 16, rx: 3, fill: '#112233' },
    groups: [{ className: 'one', paths: [{ fill: '#000001', d: 'M0 0h1v1h-1z' }, { fill: '#000002', d: 'M1 0h1v1h-1z' }] }, { className: '', paths: [] }],
  }, doc);
  assert.equal(svg.tag, 'svg');
  assert.deepEqual(Object.fromEntries(svg.attributes), {
    viewBox: '0 0 16 16', width: '48', height: '48', class: 'pixel-art thing thing--a', 'aria-hidden': 'true', focusable: 'false', 'shape-rendering': 'crispEdges',
  });
  assert.deepEqual(svg.children.map((node) => node.tag), ['rect', 'g', 'g']);
  assert.deepEqual(Object.fromEntries(svg.children[0].attributes), { class: 'tile', x: '0', y: '0', width: '16', height: '16', rx: '3', fill: '#112233' });
  assert.equal(svg.children[1].attributes.get('class'), 'one');
  assert.deepEqual(svg.children[1].children.map((node) => [node.tag, node.attributes.get('fill'), node.attributes.get('d')]),
    [['path', '#000001', 'M0 0h1v1h-1z'], ['path', '#000002', 'M1 0h1v1h-1z']]);
  assert.equal(svg.children[2].attributes.has('class'), false, 'a group without a name has no class');
  assert.ok(doc.created.every((node) => node.namespace === SVG_NS && !node.attributes.has('id') && !node.attributes.has('style')));
  assert.equal(doc.created.length, 6);

  // No size: the style sheet sizes it. No class: just "pixel-art".
  const bare = pixelSvg({ view: 8 }, fakeDocument());
  assert.equal(bare.attributes.has('width'), false);
  assert.equal(bare.attributes.get('class'), 'pixel-art');
  assert.equal(bare.children.length, 0);

  assert.deepEqual(pathNodes([], fakeDocument()), []);
});

test('the mark is drawn from its paths', () => {
  const svg = renderProductMark({ size: 20 }, fakeDocument());
  assert.equal(svg.attributes.get('viewBox'), '0 0 12 12');
  assert.equal(svg.attributes.get('width'), '20');
  assert.equal(svg.attributes.get('class'), 'pixel-art product-mark');
  assert.deepEqual(svg.children[0].children.map((node) => [node.attributes.get('fill'), node.attributes.get('d')]),
    productMark().paths.map((path) => [path.fill, path.d]));
  assert.equal(renderProductMark(undefined, fakeDocument()).attributes.has('width'), false);
});

test('pixel-characters.mjs draws from its own grids: no markup strings, nothing fetched', () => {
  const source = readFileSync(new URL('../src/pixel-characters.mjs', import.meta.url), 'utf8');
  for (const banned of ['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML', 'DOM' + 'Parser', 'createContextual' + 'Fragment', 'document.' + 'write', 'fetch(', 'import(', 'new Image', '.src']) {
    assert.ok(!source.includes(banned), `pixel-characters.mjs must not use ${banned}`);
  }
  assert.match(source, /createElementNS\(SVG_NS, 'svg'\)/);
  assert.deepEqual([...source.matchAll(/https?:\/\/[^\s'"`]+/g)].map((match) => match[0]), [SVG_NS], 'the SVG namespace is the only address');
});
