import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  avatarSpec, renderAvatar, AVATAR_STYLES, AVATAR_COLORS, AVATAR_ACCESSORY_PRESETS, ACCESSORY_IDS,
} from '../src/avatars.js';
import { SKIN_TONES, HAIR_COLORS, HAIR_STYLES, TORSO_STYLES, MOUTH_STYLES } from '../src/pixel-characters.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BUILT_INS = {
  'full-stack-developer': 'headphones',
  'ui-ux-designer': 'beret',
  'data-analyst': 'glasses',
  'growth-marketer': 'megaphone',
  'devops-engineer': 'hardhat',
  copywriter: 'pencil',
  'security-auditor': 'shield',
  'product-manager': 'clipboard',
};
const HEX = /^#[0-9a-f]{6}$/;
// A path is rows of squares and nothing else: "M<x> <y>h<length>v1h-<length>z", repeated.
const RUNS = /^(?:M\d+ \d+h\d+v1h-\d+z)+$/;
const LAYERS = ['back', 'bust', 'face', 'eyes', 'hair', 'wear'];

const layerNamed = (spec, name) => spec.layers.find((layer) => layer.name === name);
const fillsOf = (spec, name) => (layerNamed(spec, name)?.paths || []).map((path) => path.fill);
/** How many squares the thing an expert wears or holds is drawn with (0: nothing). */
const propSquares = (spec) => (layerNamed(spec, 'wear')?.paths || []).reduce((sum, path) => sum + path.squares, 0);

const BAD_INPUTS = [
  undefined, null, 0, 42, -1.5, NaN, Infinity, true, false, '', 'unknown-id', '__proto__', 'constructor',
  [], ['data-analyst'], {}, Object.create(null), () => 'x', Symbol('seed'), 10n,
  { seed: 42 }, { seed: null, base: null, accessory: null }, { seed: {}, base: 7, accessory: 3 },
  { seed: 'x', base: 'red' }, { seed: 'x', base: '#12345' }, { seed: 'x', base: '#ggg' },
  { seed: 'x', base: 'url(javascript:alert(1))' }, { seed: 'x', accessory: 'crown' },
  { seed: 'x', accessory: 'plain' }, { seed: '<script>alert(1)</script>', base: '"><svg onload=1>', accessory: '<b>' },
  { get seed() { throw new Error('boom'); } },
  new Proxy({}, { get() { throw new Error('trap'); } }),
];

test('exports the style, colour and accessory presets', async () => {
  assert.equal(AVATAR_STYLES.length, 9);
  assert.deepEqual(AVATAR_STYLES[0], { id: 'plain', label: 'Plain', accessory: null });
  for (const style of AVATAR_STYLES) {
    assert.equal(typeof style.id, 'string');
    assert.equal(typeof style.label, 'string');
  }
  assert.equal(AVATAR_ACCESSORY_PRESETS, AVATAR_STYLES);
  assert.equal(AVATAR_COLORS.length, 8);
  for (const color of AVATAR_COLORS) assert.match(color, HEX);
  assert.deepEqual([...ACCESSORY_IDS], [
    'headphones', 'beret', 'glasses', 'megaphone', 'hardhat', 'pencil', 'shield', 'clipboard', null,
  ]);
  // Imported here so a problem in the catalog module only fails this check.
  const { AVATAR_ACCESSORIES } = await import('../src/custom-catalog.js');
  assert.deepEqual([...ACCESSORY_IDS], AVATAR_ACCESSORIES, 'matches custom-catalog validation');
  assert.deepEqual(AVATAR_STYLES.map((style) => style.accessory).sort(), [...ACCESSORY_IDS].sort());
});

test('the eight built-in experts are distinct characters with their role prop', () => {
  const specs = Object.entries(BUILT_INS).map(([id, accessory]) => {
    const spec = avatarSpec(id);
    assert.equal(spec.key, id);
    assert.equal(spec.accessory, accessory, id);
    assert.ok(propSquares(spec) > 0, `${id} draws its prop`);
    assert.ok(fillsOf(spec, 'bust').includes(spec.base), `${id} wears its colour`);
    // Headphones, a beret, a megaphone and a shield come in the expert's accent colour; the
    // other tools (glasses, a hard hat, a pencil, a clipboard) have colours of their own.
    if (['headphones', 'beret', 'megaphone', 'shield'].includes(accessory)) {
      assert.ok(fillsOf(spec, 'wear').includes(spec.accent), `${id}: ${accessory} in the accent colour`);
    }
    return spec;
  });
  assert.equal(new Set(specs.map((spec) => JSON.stringify(spec.layers))).size, 8);
  assert.equal(new Set(specs.map((spec) => spec.base)).size, 8);
  assert.ok(new Set(specs.map((spec) => spec.skin)).size >= 6, 'varied skin tones');
  assert.equal(new Set(specs.map((spec) => spec.hairStyle)).size, 8, 'a different hair style each');
  assert.equal(new Set(specs.map((spec) => spec.blinkDelay)).size, 8, 'blinks are staggered');
  // The security auditor: hood up, a visor for eyes.
  const auditor = avatarSpec('security-auditor');
  assert.equal(auditor.hood, true);
  assert.equal(auditor.visor, true);
  assert.deepEqual(auditor.layers.map((layer) => layer.name), ['bust', 'face', 'wear']);
  assert.equal(specs.filter((spec) => spec.hood || spec.visor).length, 1, 'only the auditor');
});

test('every character is a 16x16 portrait in layers, back to front', () => {
  for (const input of [...Object.keys(BUILT_INS), { seed: 'custom-a', base: '#64748b', accessory: null }, 'some-seed']) {
    const spec = avatarSpec(input);
    assert.equal(spec.size, 16);
    const names = spec.layers.map((layer) => layer.name);
    assert.deepEqual(names, LAYERS.filter((name) => names.includes(name)), `${spec.key} is layered back to front`);
    assert.ok(names.includes('bust') && names.includes('face'), `${spec.key} has a head and a face`);
    if (!spec.visor) assert.ok(names.includes('eyes'), `${spec.key} has eyes that can blink`);
    if (!spec.hood) assert.ok(names.includes('hair'), `${spec.key} has hair`);
    assert.ok(fillsOf(spec, 'bust').includes(spec.skin), 'skin-toned head');
    assert.ok(fillsOf(spec, 'bust').includes(spec.base), 'clothes in the expert colour');
    if (!spec.hood) assert.ok(fillsOf(spec, 'hair').includes(spec.hair), 'hair in its colour');
    assert.ok(SKIN_TONES.includes(spec.skin) && HAIR_COLORS.includes(spec.hair));
    assert.ok(HAIR_STYLES.includes(spec.hairStyle) && TORSO_STYLES.includes(spec.torso) && MOUTH_STYLES.includes(spec.mouth));
    assert.match(spec.tile, HEX);
    assert.ok(spec.blinkDelay >= 0 && spec.blinkDelay < 5.2, 'the blink starts inside its 5.2s cycle');
  }
});

test('a custom config honours its base colour and accessory', () => {
  const spec = avatarSpec({ seed: 'custom-expert-1', base: '#10b981', accessory: 'shield' });
  assert.equal(spec.base, '#10b981');
  assert.equal(spec.tile, '#10b981');
  assert.equal(spec.accessory, 'shield');
  assert.ok(fillsOf(spec, 'bust').includes('#10b981'));
  assert.ok(propSquares(spec) > 0);
  assert.ok(fillsOf(spec, 'wear').includes(spec.accent), 'the shield is in the accent colour');
  assert.match(spec.accent, HEX);
  assert.notEqual(spec.accent, spec.base, 'which stands out from the clothes');

  const plain = avatarSpec({ seed: 'custom-expert-1', base: '#10b981', accessory: null });
  assert.equal(plain.accessory, null);
  assert.equal(propSquares(plain), 0);
  assert.equal(layerNamed(plain, 'wear'), undefined);
  assert.equal(plain.skin, spec.skin, 'seed, not accessory, picks the skin tone');
  assert.equal(plain.hairStyle, spec.hairStyle);
  assert.notEqual(plain.key, spec.key);

  assert.equal(avatarSpec({ seed: 'a', base: '#ABC' }).base, '#aabbcc');
  assert.equal(avatarSpec({ seed: 'a', base: '#10B981cc' }).base, '#10b981');
  const fallback = avatarSpec({ seed: 'custom-expert-1', base: null });
  assert.match(fallback.base, HEX);
  assert.equal(fallback.base, avatarSpec({ seed: 'custom-expert-1' }).base, 'hash colour fallback is stable');
});

test('the same seed always gives the same spec', () => {
  for (const input of ['data-analyst', 'some-seed', { seed: 'custom-expert-9', base: '#ec4899', accessory: 'pencil' }]) {
    assert.deepEqual(avatarSpec(input), avatarSpec(input));
  }
});

test('different seeds vary skin tone and hair', () => {
  const specs = Array.from({ length: 24 }, (_, i) => avatarSpec({ seed: `custom-expert-${i}` }));
  assert.ok(new Set(specs.map((spec) => spec.skin)).size >= 4, 'skin tones vary');
  assert.ok(new Set(specs.map((spec) => spec.hairStyle)).size >= 4, 'hair styles vary');
  assert.ok(new Set(specs.map((spec) => spec.hair)).size >= 4, 'hair colours vary');
  assert.ok(new Set(specs.map((spec) => spec.torso)).size >= 3, 'clothes vary');
  assert.ok(new Set(specs.map((spec) => spec.base)).size >= 12, 'fallback colours vary');
  assert.equal(new Set(specs.map((spec) => spec.key)).size, 24, 'keys differ per seed');
  assert.ok(new Set(specs.map((spec) => JSON.stringify(spec.layers))).size >= 16, 'so do the drawings');
});

test('bad input falls back to a valid character without throwing', () => {
  for (const input of BAD_INPUTS) {
    const spec = avatarSpec(input);
    assert.match(spec.base, HEX);
    assert.ok(spec.accessory === null || ACCESSORY_IDS.includes(spec.accessory));
    assert.ok(layerNamed(spec, 'bust'));
    assert.ok(layerNamed(spec, 'face'));
  }
  assert.equal(avatarSpec({ seed: 'x', base: 'red' }).base, avatarSpec({ seed: 'x' }).base);
  assert.equal(avatarSpec({ seed: 'x', accessory: 'crown' }).accessory, null);
  assert.equal(avatarSpec('unknown-id').accessory, null);
  assert.deepEqual(avatarSpec(undefined), avatarSpec(null));
});

test('every accessory in AVATAR_STYLES draws its prop with every colour', () => {
  for (const style of AVATAR_STYLES) {
    for (const base of AVATAR_COLORS) {
      const spec = avatarSpec({ seed: `custom-${style.id}-${base}`, base, accessory: style.accessory });
      assert.equal(spec.accessory, style.accessory);
      assert.equal(spec.base, base);
      if (style.accessory) assert.ok(propSquares(spec) >= 6, `${style.id} prop`);
      else assert.equal(propSquares(spec), 0);
    }
  }
  // Each accessory is its own drawing on the same person.
  const worn = AVATAR_STYLES.map((style) => JSON.stringify(layerNamed(avatarSpec({ seed: 'same', base: '#3b82f6', accessory: style.accessory }), 'wear') || null));
  assert.equal(new Set(worn).size, AVATAR_STYLES.length);
});

test('shapes are plain, safe SVG data', () => {
  const inputs = [
    ...Object.keys(BUILT_INS),
    ...AVATAR_STYLES.map((style) => ({ seed: `safe-${style.id}`, base: '#8b5cf6', accessory: style.accessory })),
    ...BAD_INPUTS,
  ];
  for (const input of inputs) {
    const spec = avatarSpec(input);
    for (const layer of spec.layers) {
      assert.ok(LAYERS.includes(layer.name), layer.name);
      assert.equal(layer.className, `avatar-${layer.name}`);
      assert.deepEqual(Object.keys(layer), ['name', 'className', 'paths'], 'no ids, no handlers, nothing else');
      assert.ok(layer.paths.length > 0);
      for (const path of layer.paths) {
        assert.deepEqual(Object.keys(path), ['key', 'fill', 'd', 'squares']);
        assert.match(path.key, /^[a-zA-Z]$/);
        assert.match(path.fill, /^#[0-9a-f]{6}$/i, `fill ${path.fill}`);
        assert.match(path.d, RUNS, `d ${path.d}`);
        assert.ok(Number.isInteger(path.squares) && path.squares > 0);
        for (const [, x, y, length] of path.d.matchAll(/M(\d+) (\d+)h(\d+)v1/g)) {
          assert.ok(Number(x) + Number(length) <= spec.size && Number(y) < spec.size, 'stays on the 16x16 grid');
        }
      }
    }
  }
});

test('avatars.js builds nodes without markup strings', () => {
  const source = readFileSync(new URL('../src/avatars.js', import.meta.url), 'utf8');
  for (const banned of ['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML', 'DOM' + 'Parser', 'createContextual' + 'Fragment', 'document.' + 'write', 'createElement(']) {
    assert.ok(!source.includes(banned), `avatars.js must not use ${banned}`);
  }
  // The nodes come from pixel-characters.mjs (pixelSvg), which test/pixel-characters.test.mjs covers.
  assert.match(source, /portraitLayers, pixelSvg,\n\} from '\.\/pixel-characters\.mjs';/);
  assert.match(source, /const svg = pixelSvg\(\{/);
});

test('renderAvatar creates namespaced nodes with setAttribute only', () => {
  const created = [];
  class FakeElement {
    constructor(namespace, tag) {
      this.namespace = namespace;
      this.tag = tag;
      this.attributes = new Map();
      this.children = [];
      this.styles = new Map();
      this.style = { setProperty: (name, value) => this.styles.set(name, value) };
      created.push(this);
    }

    setAttribute(name, value) {
      assert.equal(typeof value, 'string');
      this.attributes.set(name, value);
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    append(...nodes) { this.children.push(...nodes); }

    set innerHTML(value) { throw new Error('markup assignment'); }

    set outerHTML(value) { throw new Error('markup assignment'); }

    set textContent(value) { throw new Error('text assignment'); }

    insertAdjacentHTML() { throw new Error('markup insertion'); }
  }
  const fakeDocument = {
    createElementNS: (namespace, tag) => new FakeElement(namespace, tag),
    createElement() { throw new Error('use createElementNS'); },
  };
  const hadDocument = 'document' in globalThis;
  const previous = globalThis.document;
  globalThis.document = fakeDocument;
  try {
    const config = { seed: 'custom-expert-7', base: '#ec4899', accessory: 'clipboard' };
    const svg = renderAvatar(config, { size: 56 });
    assert.equal(svg.tag, 'svg');
    assert.equal(svg.attributes.get('viewBox'), '0 0 16 16');
    assert.equal(svg.attributes.get('width'), '56');
    assert.equal(svg.attributes.get('height'), '56');
    assert.equal(svg.attributes.get('aria-hidden'), 'true');
    assert.equal(svg.attributes.get('focusable'), 'false');
    assert.equal(svg.attributes.get('shape-rendering'), 'crispEdges');
    assert.equal(svg.attributes.get('class'), 'pixel-art expert-avatar-svg');
    assert.match(svg.styles.get('--blink-delay'), /^-?\d+(\.\d+)?s$/);
    assert.ok(created.every((node) => node.namespace === SVG_NS));
    assert.ok(created.every((node) => !node.attributes.has('id') && !node.attributes.has('style')));

    const spec = avatarSpec(config);
    const paths = spec.layers.reduce((sum, layer) => sum + layer.paths.length, 0);
    assert.equal(created.length, 2 + spec.layers.length + paths, 'the svg, its tile, a group per layer, a node per path');
    // The soft tile in the expert's colour sits behind the character.
    const [tile, ...groups] = svg.children;
    assert.equal(tile.tag, 'rect');
    assert.deepEqual(Object.fromEntries(tile.attributes), { class: 'avatar-tile', x: '0', y: '0', width: '16', height: '16', rx: '3', fill: '#ec4899' });
    assert.deepEqual(groups.map((node) => [node.tag, node.attributes.get('class')]), spec.layers.map((layer) => ['g', layer.className]));
    groups.forEach((node, index) => {
      assert.deepEqual(node.children.map((child) => [child.tag, child.attributes.get('fill'), child.attributes.get('d')]),
        spec.layers[index].paths.map((path) => ['path', path.fill, path.d]));
    });
    // Only the svg carries a style property (when its eyes blink); the drawing keeps its own colours.
    assert.deepEqual(created.filter((node) => node.styles.size).map((node) => node.tag), ['svg']);
    assert.deepEqual([...svg.styles.keys()], ['--blink-delay']);

    assert.equal(renderAvatar('data-analyst').attributes.get('width'), '32', 'default size');
    assert.equal(renderAvatar('data-analyst', { size: 42 }).attributes.get('width'), '42');
    assert.equal(renderAvatar('data-analyst', { size: 2 }).attributes.get('width'), '8');
    assert.equal(renderAvatar('data-analyst', { size: 9000 }).attributes.get('width'), '512');
    for (const input of BAD_INPUTS) assert.equal(renderAvatar(input).tag, 'svg');
    for (const options of [null, undefined, {}, { size: -4 }, { size: 'big' }, { size: Symbol('s') }, 7]) {
      assert.equal(renderAvatar('copywriter', options).attributes.get('width'), '32');
    }
  } finally {
    if (hadDocument) globalThis.document = previous;
    else delete globalThis.document;
  }
});

test('experts.css moves the portraits in whole steps and honours reduced motion', () => {
  const css = readFileSync(new URL('../src/experts.css', import.meta.url), 'utf8');
  const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
  assert.deepEqual(keyframes.map(([, name]) => name).sort(), ['avatar-blink', 'avatar-hop', 'avatar-shake']);
  for (const [, name, body] of keyframes) {
    for (const [, property] of body.matchAll(/([a-z-]+)\s*:/g)) {
      assert.ok(['transform', 'opacity'].includes(property), `${name} animates ${property}`);
    }
    // Pixel characters jump from frame to frame.
    assert.match(css, new RegExp(`animation: ${name} [\\d.]+s steps\\(\\d, end\\)`), `${name} is used, in steps`);
  }
  const reducedAt = css.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(reducedAt >= 0, 'has a reduced-motion block');
  assert.match(css.slice(reducedAt), /\.expert-avatar-svg \*[^{]*\{\s*animation:\s*none !important;/);
  assert.match(css, /transform-box:\s*fill-box;\s*transform-origin:\s*center;/);
  // The eyes blink out of step with the next card; on hover the character hops and its tool shakes.
  assert.match(css, /\.avatar-eyes \{\s*animation: avatar-blink 5\.2s steps\(1, end\) infinite;\s*animation-delay: var\(--blink-delay, 0s\);/);
  assert.match(css, /\.expert-card:hover \.expert-avatar-svg,\s*\.expert-card:focus-within \.expert-avatar-svg \{\s*animation: avatar-hop/);
  assert.match(css, /\.expert-card:hover \.avatar-wear,\s*\.expert-card:focus-within \.avatar-wear \{\s*animation: avatar-shake/);
  // The tile is a wash of the expert's colour, stronger on the dark cards.
  assert.match(css, /\.avatar-tile \{\s*fill-opacity: 0\.2;/);
  assert.match(css, /\[data-theme="dark"\] \.avatar-tile \{\s*fill-opacity: 0\.34;/);
  // The old two-ink reprint is gone.
  assert.doesNotMatch(css, /--riso-fill|avatar-prop|avatar-bob/);
});
