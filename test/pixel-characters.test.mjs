import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PORTRAIT_SIZE, SKIN_TONES, HAIR_COLORS, HAIR_STYLES, TORSO_STYLES, MOUTH_STYLES, PORTRAIT_ACCESSORIES,
  COMPANION_LIGHTS, MARK_OUTLINE_ON_DARK,
  blankGrid, gridFromRows, gridPaths, shade, portraitLayers, companionSprite,
  productMark, productMarkCssUrl, pathNodes, pixelSvg, renderProductMark,
} from '../src/pixel-characters.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const OUTLINE = '#1B1830';
const HEX = /^#[0-9a-f]{6}$/i;
const STATES = ['idle', 'thinking', 'working', 'waiting', 'done', 'error', 'queued', 'stopped'];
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
  assert.equal(blankGrid().length, PORTRAIT_SIZE);
  assert.ok(blankGrid(8).every((line) => line.length === 8 && line.every((key) => key === '.')));
  assert.deepEqual(gridFromRows(['ab', 'c'], 3), [['a', 'b', '.'], ['c', '.', '.'], ['.', '.', '.']], 'short rows are padded');
});

test('shade moves a colour toward black or white', () => {
  assert.equal(shade('#808080', 0), '#808080');
  assert.equal(shade('#808080', 1), '#000000');
  assert.equal(shade('#808080', -1), '#FFFFFF');
  assert.equal(shade('#ff0000', 0.5), '#800000');
  assert.equal(shade('804020', -0.5), '#C0A090', 'the # is optional');
  for (const odd of [undefined, null, '', 'red', '#12', 7]) assert.match(shade(odd, 0.2), HEX, 'anything else is still a colour');
});

/* ---------------------------------------------------------------- */
/* Portraits                                                         */
/* ---------------------------------------------------------------- */

const person = (extra = {}) => ({
  skin: SKIN_TONES[1], hair: HAIR_COLORS[1], hairStyle: 'short', torso: 'crew', mouth: 'smile', base: '#3b82f6', accessory: null, ...extra,
});
const layerNamed = (layers, name) => layers.find((layer) => layer.name === name);

test('the lists a portrait is made from', () => {
  assert.equal(SKIN_TONES.length, 7);
  assert.equal(HAIR_COLORS.length, 7);
  for (const color of [...SKIN_TONES, ...HAIR_COLORS, ...Object.values(COMPANION_LIGHTS), MARK_OUTLINE_ON_DARK]) assert.match(color, HEX);
  assert.deepEqual([...HAIR_STYLES], ['short', 'spiky', 'curly', 'long', 'bob', 'bun', 'ponytail', 'buzz']);
  assert.deepEqual([...TORSO_STYLES], ['crew', 'vneck', 'collar', 'hoodie', 'turtleneck']);
  assert.deepEqual([...MOUTH_STYLES], ['smile', 'grin']);
  assert.deepEqual([...PORTRAIT_ACCESSORIES], ['headphones', 'beret', 'glasses', 'megaphone', 'hardhat', 'pencil', 'shield', 'clipboard']);
  for (const list of [SKIN_TONES, HAIR_COLORS, HAIR_STYLES, TORSO_STYLES, MOUTH_STYLES, PORTRAIT_ACCESSORIES, COMPANION_LIGHTS]) assert.ok(Object.isFrozen(list));
});

test('a portrait is layers back to front, drawn on its 16x16 grid', () => {
  const order = ['back', 'bust', 'face', 'eyes', 'hair', 'wear'];
  for (const hairStyle of HAIR_STYLES) {
    for (const torso of TORSO_STYLES) {
      for (const accessory of [null, ...PORTRAIT_ACCESSORIES]) {
        const layers = portraitLayers(person({ hairStyle, torso, accessory, mouth: accessory ? 'grin' : 'smile' }));
        const names = layers.map((layer) => layer.name);
        assert.deepEqual(names, order.filter((name) => names.includes(name)), 'back to front');
        for (const layer of layers) {
          assert.equal(layer.className, `avatar-${layer.name}`);
          assert.ok(layer.paths.length > 0, 'an empty layer is left out');
          assertPaths(layer.paths, PORTRAIT_SIZE, `${hairStyle} ${torso} ${accessory} ${layer.name}`);
        }
        for (const name of ['bust', 'face', 'eyes', 'hair']) assert.ok(names.includes(name), `${hairStyle} has ${name}`);
        assert.equal(names.includes('wear'), accessory !== null, `${accessory} is worn or held`);
      }
    }
  }
});

test('a portrait wears its colours: skin, hair, clothes and the tool', () => {
  const layers = portraitLayers(person({ accessory: 'headphones', accent: '#22d3ee' }));
  const fills = (name) => layerNamed(layers, name).paths.map((path) => path.fill);
  assert.ok(fills('bust').includes(SKIN_TONES[1]), 'skin');
  assert.ok(fills('bust').includes('#3b82f6'), 'clothes in the base colour');
  assert.ok(fills('bust').includes(OUTLINE), 'a dark outline');
  assert.ok(fills('hair').includes(HAIR_COLORS[1]), 'hair');
  assert.ok(fills('wear').includes('#22d3ee'), 'the tool in the accent colour');
  assert.deepEqual(fills('eyes'), [OUTLINE]);
  // Every hair style and every torso is its own drawing.
  const drawn = (extra) => JSON.stringify(portraitLayers(person(extra)));
  assert.equal(new Set(HAIR_STYLES.map((hairStyle) => drawn({ hairStyle }))).size, HAIR_STYLES.length);
  assert.equal(new Set(TORSO_STYLES.map((torso) => drawn({ torso }))).size, TORSO_STYLES.length);
  assert.equal(new Set([null, ...PORTRAIT_ACCESSORIES].map((accessory) => drawn({ accessory }))).size, PORTRAIT_ACCESSORIES.length + 1);
  assert.notEqual(drawn({ mouth: 'smile' }), drawn({ mouth: 'grin' }));
  // Glasses are dark on light skin and gold on dark skin, so they always show.
  const frames = (skin) => layerNamed(portraitLayers(person({ skin, accessory: 'glasses' })), 'wear').paths.map((path) => path.fill);
  assert.deepEqual(frames(SKIN_TONES[0]), ['#2B2740']);
  assert.deepEqual(frames(SKIN_TONES[6]), ['#FFC531']);
});

test('a hood covers the hair, and a visor stands in for the eyes', () => {
  const hooded = portraitLayers(person({ hood: true, visor: true, hairStyle: 'long', accessory: 'shield' }));
  const names = hooded.map((layer) => layer.name);
  assert.deepEqual(names, ['bust', 'face', 'wear']);
  assert.ok(layerNamed(hooded, 'wear').paths.some((path) => path.fill === '#3DE0FF'), 'the visor glows');
  // A hat sits where the top of the hair would be.
  const top = (accessory) => layerNamed(portraitLayers(person({ hairStyle: 'curly', accessory })), 'hair').paths
    .flatMap((path) => squaresOf(path.d)).filter((square) => Number(square.split(',')[1]) <= 2).length;
  assert.ok(top(null) > 0);
  assert.equal(top('beret'), 0);
  assert.equal(top('hardhat'), 0);
});

/* ---------------------------------------------------------------- */
/* The companion                                                     */
/* ---------------------------------------------------------------- */

test('the companion is a 16x16 robot, and its small form an 8x8 head', () => {
  for (const [variant, size, screen] of [['companion', 16, [4, 11, 5, 9]], ['teammate', 8, [2, 5, 3, 4]], ['mini', 8, [2, 5, 3, 4]]]) {
    const idle = companionSprite(variant, 'idle');
    for (const state of STATES) {
      const sprite = companionSprite(variant, state);
      assert.equal(sprite.size, size);
      assertPaths([...sprite.body, ...sprite.face, sprite.light], size, `${variant} ${state}`);
      assert.deepEqual(sprite.body, idle.body, 'the body never changes; the face and the light do');
      assert.equal(sprite.light.fill, COMPANION_LIGHTS[state], 'the light says the state');
      assert.deepEqual(Object.keys(sprite.light), ['fill', 'd']);
      // The face is drawn in the outline colour, on the screen.
      assert.deepEqual(sprite.face.map((path) => path.fill), [OUTLINE]);
      for (const square of squaresOf(sprite.face[0].d)) {
        const [x, y] = square.split(',').map(Number);
        assert.ok(x >= screen[0] && x <= screen[1] && y >= screen[2] && y <= screen[3], `${variant} ${state} face on the screen (${square})`);
      }
    }
    const faces = STATES.map((state) => companionSprite(variant, state).face[0].d);
    assert.equal(new Set(faces).size, STATES.length, `${variant}: every state has its own face`);
    for (const odd of ['exploded', 'constructor', '__proto__', '', undefined, null, 7]) assert.deepEqual(companionSprite(variant, odd), idle, 'an unknown state rests');
  }
  const squares = (sprite) => sprite.body.reduce((sum, path) => sum + path.squares, 0);
  assert.ok(squares(companionSprite('companion', 'idle')) > squares(companionSprite('mini', 'idle')) * 3, 'the big one has a body, arms and feet');
  assert.deepEqual(companionSprite('teammate', 'working'), companionSprite('mini', 'working'));
  assert.deepEqual(companionSprite('anything', 'idle'), companionSprite('mini', 'idle'), 'only "companion" is the big one');
  assert.equal(new Set(['working', 'waiting', 'done', 'error'].map((state) => COMPANION_LIGHTS[state])).size, 4);
});

/* ---------------------------------------------------------------- */
/* Product marks                                                     */
/* ---------------------------------------------------------------- */

test('the two products each have a 12x12 mark', () => {
  for (const id of ['coding', 'working']) {
    const mark = productMark(id);
    assert.equal(mark.size, 12);
    assertPaths(mark.paths, 12, id);
    assert.equal(mark.paths[0].fill, OUTLINE, 'outlined');
    assert.ok(mark.paths.length >= 3);
  }
  assert.notDeepEqual(productMark('coding'), productMark('working'));
  for (const odd of [undefined, null, '', 'chat', 'constructor', '__proto__', 7]) {
    assert.equal(productMark(odd), null);
    assert.equal(productMarkCssUrl(odd), '');
  }
});

test('a mark as a style sheet picture is a self-contained data address', () => {
  for (const id of ['coding', 'working']) {
    const value = productMarkCssUrl(id);
    assert.match(value, /^url\("data:image\/svg\+xml,%3Csvg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 12 12' shape-rendering='crispEdges'%3E.*%3C\/svg%3E"\)$/);
    const inside = value.slice('url("'.length, -'")'.length);
    assert.doesNotMatch(inside, /[#<>"\\]|url\(/i, 'nothing that would end the address or load something else');
    assert.doesNotMatch(inside.replace(/http:\/\/www\.w3\.org\/2000\/svg/, ''), /https?:|\/\//, 'no other address');
    const paths = [...inside.matchAll(/%3Cpath fill='(%23[0-9A-Fa-f]{6})' d='([^']+)'\/%3E/g)];
    assert.deepEqual(paths.map((match) => [match[1].replace('%23', '#'), match[2]]), productMark(id).paths.map((path) => [path.fill, path.d]));
    // The dark theme's outline: only the outline changes.
    const dark = productMarkCssUrl(id, { outline: MARK_OUTLINE_ON_DARK });
    assert.notEqual(dark, value);
    assert.equal(dark, value.replaceAll('%231B1830', `%23${MARK_OUTLINE_ON_DARK.slice(1)}`));
    assert.equal(productMarkCssUrl(id, {}), value);
  }
});

test('theme.css holds exactly the pictures productMarkCssUrl makes', () => {
  const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
  const declared = [...css.matchAll(/^(:root|\[data-theme="dark"\]) \{\n((?:  --mark-(?:working|coding): url\("[^"\n]+"\);\n)+)\}/gm)];
  assert.deepEqual(declared.map((match) => match[1]), [':root', '[data-theme="dark"]'], 'declared once for each theme');
  const values = (block) => Object.fromEntries([...block.matchAll(/--mark-(working|coding): (url\("[^"\n]+"\));/g)].map((match) => [match[1], match[2]]));
  assert.deepEqual(values(declared[0][2]), { working: productMarkCssUrl('working'), coding: productMarkCssUrl('coding') });
  assert.deepEqual(values(declared[1][2]), {
    working: productMarkCssUrl('working', { outline: MARK_OUTLINE_ON_DARK }),
    coding: productMarkCssUrl('coding', { outline: MARK_OUTLINE_ON_DARK }),
  });
  assert.equal([...css.matchAll(/--mark-(?:working|coding):/g)].length, 4, 'and nowhere else');
  // The same lighter outline for the marks drawn as nodes on dark surfaces.
  assert.match(css, new RegExp(`\\[data-theme="dark"\\] \\.product-btn-art path\\[fill="${OUTLINE}" i\\],\\n\\[data-theme="dark"\\] \\.composer-chip \\.pixel-art path\\[fill="${OUTLINE}" i\\] \\{\\n  fill: ${MARK_OUTLINE_ON_DARK};`));
  // The companion's body outline too, but never its face, which sits on its own light screen.
  assert.match(css, new RegExp(`\\[data-theme="dark"\\] \\.mascot-body path\\[fill="${OUTLINE}" i\\] \\{\\n  fill: ${MARK_OUTLINE_ON_DARK};`));
  assert.doesNotMatch(css, /\.mascot-face path\[fill/);
  // Pixel art is never smoothed.
  assert.match(css, /\.pixel-art \{[^}]*shape-rendering: crispEdges;/);
  assert.match(css, /\.task-item > \.task-product-tag \{[^}]*background: var\(--mark-working\)[^}]*image-rendering: pixelated;/);
  assert.match(css, /\.task-item > \.task-product-tag\[data-mode="coding"\] \{\s*background-image: var\(--mark-coding\);/);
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

test('a product mark is drawn from its paths', () => {
  const doc = fakeDocument();
  const svg = renderProductMark('working', { size: 20 }, doc);
  assert.equal(svg.attributes.get('viewBox'), '0 0 12 12');
  assert.equal(svg.attributes.get('width'), '20');
  assert.equal(svg.attributes.get('class'), 'pixel-art product-mark product-mark--working');
  assert.deepEqual(svg.children[0].children.map((node) => [node.attributes.get('fill'), node.attributes.get('d')]),
    productMark('working').paths.map((path) => [path.fill, path.d]));
  assert.equal(renderProductMark('coding', undefined, fakeDocument()).attributes.has('width'), false);
  assert.equal(renderProductMark('other', {}, fakeDocument()), null);
});

test('pixel-characters.mjs draws from its own grids: no markup strings, nothing fetched', () => {
  const source = readFileSync(new URL('../src/pixel-characters.mjs', import.meta.url), 'utf8');
  for (const banned of ['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML', 'DOM' + 'Parser', 'createContextual' + 'Fragment', 'document.' + 'write', 'fetch(', 'import(', 'new Image', '.src']) {
    assert.ok(!source.includes(banned), `pixel-characters.mjs must not use ${banned}`);
  }
  assert.match(source, /createElementNS\(SVG_NS, 'svg'\)/);
  assert.deepEqual([...source.matchAll(/https?:\/\/[^\s'"`]+/g)].map((match) => match[0]), [SVG_NS, SVG_NS], 'the SVG namespace is the only address');
});
