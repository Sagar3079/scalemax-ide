import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MASCOT_STATES, MASCOT_VARIANTS, MASCOT_LABELS, mascotSpec, renderMascot, setMascotState, mascotStateOf,
  companionStateFor, taskMascotState, taskStateTag, mascotCaption,
} from '../src/mascot.js';
import { createReply, applyProgress } from '../src/reply-ui.js';
import { companionSprite, COMPANION_LIGHTS } from '../src/pixel-characters.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const OUTLINE = '#1B1830';
// A path is rows of squares and nothing else: "M<x> <y>h<length>v1h-<length>z", repeated.
const RUNS = /^(?:M\d+ \d+h\d+v1h-\d+z)+$/;
const group = (spec, className) => spec.groups.find((item) => item.className === className);

/* ---------------------------------------------------------------- */
/* A fake DOM: just enough for renderMascot and setMascotState       */
/* ---------------------------------------------------------------- */

class FakeElement {
  constructor(namespace, tag, created) {
    this.namespace = namespace;
    this.tag = tag;
    this.attributes = new Map();
    this.children = [];
    created?.push(this);
  }

  setAttribute(name, value) {
    assert.equal(typeof value, 'string', `${name} is set as a string`);
    this.attributes.set(name, value);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes) {
    this.replaced = (this.replaced || 0) + 1;
    this.children = nodes;
  }

  get classes() {
    return (this.getAttribute('class') || '').split(' ').filter(Boolean);
  }

  // Class selectors only (".a" or ".a .b" descendants).
  querySelectorAll(selector) {
    const wanted = selector.trim().split(/\s+/).map((part) => part.replace(/^\./, ''));
    const found = [];
    const walk = (node, depth) => {
      for (const child of node.children) {
        const level = child.classes.includes(wanted[depth]) ? depth + 1 : depth;
        if (level === wanted.length) found.push(child);
        else walk(child, level);
      }
    };
    walk(this, 0);
    return found;
  }

  set innerHTML(value) { throw new Error('markup assignment'); }

  set outerHTML(value) { throw new Error('markup assignment'); }

  insertAdjacentHTML() { throw new Error('markup insertion'); }
}

function withFakeDocument(run) {
  const created = [];
  const fakeDocument = {
    createElementNS: (namespace, tag) => new FakeElement(namespace, tag, created),
    createElement() { throw new Error('use createElementNS'); },
  };
  const hadDocument = 'document' in globalThis;
  const previous = globalThis.document;
  globalThis.document = fakeDocument;
  try {
    return run(created);
  } finally {
    if (hadDocument) globalThis.document = previous;
    else delete globalThis.document;
  }
}

const allFakes = (node, out = []) => {
  out.push(node);
  for (const child of node.children) allFakes(child, out);
  return out;
};

/* ---------------------------------------------------------------- */
/* Specs                                                             */
/* ---------------------------------------------------------------- */

test('exports the states, variants and their words', () => {
  assert.deepEqual([...MASCOT_STATES], ['idle', 'thinking', 'working', 'waiting', 'done', 'error', 'queued', 'stopped']);
  assert.deepEqual([...MASCOT_VARIANTS], ['companion', 'teammate', 'mini']);
  for (const state of MASCOT_STATES) assert.equal(typeof MASCOT_LABELS[state], 'string', state);
  assert.equal(MASCOT_LABELS.waiting, 'waiting for you');
  assert.equal(MASCOT_LABELS.error, 'failed');
  assert.ok(Object.isFrozen(MASCOT_STATES) && Object.isFrozen(MASCOT_LABELS));
});

test('every state and variant is the same robot: a body, a face on its screen and a light', () => {
  for (const variant of MASCOT_VARIANTS) {
    const idle = mascotSpec({ variant });
    for (const state of MASCOT_STATES) {
      const spec = mascotSpec({ state, variant });
      assert.equal(spec.state, state);
      assert.equal(spec.variant, variant);
      assert.deepEqual(spec.classes, ['mascot', `mascot--${state}`, `mascot--${variant}`]);
      assert.equal(spec.className, `mascot mascot--${state} mascot--${variant}`);
      assert.equal(spec.label, MASCOT_LABELS[state]);
      assert.equal(spec.view, variant === 'companion' ? 16 : 8);
      assert.equal(spec.viewBox, variant === 'companion' ? '0 0 16 16' : '0 0 8 8');
      // Back to front: the body, the face on the screen, the antenna light on top.
      assert.deepEqual(spec.groups.map((item) => item.className), ['mascot-body', 'mascot-face', 'mascot-light']);
      assert.equal(group(spec, 'mascot-body').paths, spec.body);
      assert.equal(group(spec, 'mascot-face').paths, spec.face);
      assert.deepEqual(group(spec, 'mascot-light').paths, [spec.light]);
      // The drawing is the sprite from pixel-characters.mjs, nothing added.
      const sprite = companionSprite(variant, state);
      assert.deepEqual({ body: spec.body, face: spec.face, light: spec.light }, { body: sprite.body, face: sprite.face, light: sprite.light });
      assert.deepEqual(spec.body, idle.body, `${variant}: the body is the same in every state`);
    }
  }
});

test('the companion has a body, arms and feet; the small ones are its head', () => {
  const squares = (spec) => spec.body.reduce((sum, path) => sum + path.squares, 0);
  const companion = mascotSpec({ variant: 'companion' });
  const rows = (spec) => new Set(spec.body.flatMap((path) => [...path.d.matchAll(/M\d+ (\d+)h/g)].map((match) => Number(match[1]))));
  assert.ok(rows(companion).has(15), 'feet on the bottom row');
  assert.ok(rows(companion).size >= 13, 'a head and a body');
  for (const variant of ['teammate', 'mini']) {
    const small = mascotSpec({ variant });
    assert.ok(squares(companion) > squares(small) * 3, `${variant} is head only`);
    assert.ok(rows(small).size <= 6);
  }
  assert.deepEqual(mascotSpec({ variant: 'teammate', state: 'working' }).groups, mascotSpec({ variant: 'mini', state: 'working' }).groups);
  // Violet with a dark outline and a light screen.
  assert.deepEqual(companion.body.map((path) => path.fill), [OUTLINE, '#7C3AED', '#5B21B6', '#C4B5FD', '#F4F2FA']);
});

test('the face and the light follow the state', () => {
  for (const variant of MASCOT_VARIANTS) {
    const faces = MASCOT_STATES.map((state) => JSON.stringify(mascotSpec({ state, variant }).face));
    assert.equal(new Set(faces).size, MASCOT_STATES.length, `${variant}: every state has its own face`);
    for (const state of MASCOT_STATES) {
      const spec = mascotSpec({ state, variant });
      assert.deepEqual(spec.face.map((path) => path.fill), [OUTLINE], 'the face is drawn dark on the light screen');
      assert.equal(spec.light.fill, COMPANION_LIGHTS[state]);
    }
  }
  // The light uses the state colours: blue working, amber waiting for you, green done, red failed.
  const light = (state) => mascotSpec({ state }).light.fill;
  assert.equal(light('working'), '#2563EB');
  assert.equal(light('waiting'), '#F5B83D');
  assert.equal(light('done'), '#12A676');
  assert.equal(light('error'), '#E5484D');
  assert.equal(light('queued'), light('stopped'), 'both rest');
  assert.equal(new Set(['idle', 'thinking', 'working', 'waiting', 'done', 'error', 'queued'].map(light)).size, 7);
});

test('sizes default per variant, settle on request, and bad input falls back to an idle companion', () => {
  assert.equal(mascotSpec({ variant: 'companion' }).size, 48);
  assert.equal(mascotSpec({ variant: 'teammate' }).size, 16);
  assert.equal(mascotSpec({ variant: 'mini' }).size, 16);
  assert.equal(mascotSpec({ size: 40 }).size, 40);
  assert.equal(mascotSpec({ size: '24' }).size, 24);
  assert.equal(mascotSpec({ size: 2 }).size, 8);
  assert.equal(mascotSpec({ size: 9000 }).size, 512);
  assert.equal(mascotSpec({ variant: 'mini', size: -3 }).size, 16);
  assert.equal(mascotSpec({ variant: 'mini', size: 'big' }).size, 16);
  const settled = mascotSpec({ state: 'done', settled: true });
  assert.equal(settled.settled, true);
  assert.match(settled.className, /\bmascot--settled\b/);
  assert.doesNotMatch(mascotSpec({ state: 'done' }).className, /settled/);
  const bad = [undefined, null, 0, 'working', [], {}, { state: 'exploded', variant: 'giant' }, { state: 42 },
    { get state() { throw new Error('boom'); } }, new Proxy({}, { get() { throw new Error('trap'); } })];
  for (const input of bad) {
    const spec = mascotSpec(input);
    assert.equal(spec.state, 'idle');
    assert.equal(spec.variant, 'companion');
    assert.equal(spec.size, 48);
  }
  assert.deepEqual(mascotSpec({ state: 'working', variant: 'teammate' }), mascotSpec({ state: 'working', variant: 'teammate' }));
});

test('shapes are plain, safe SVG data', () => {
  for (const variant of MASCOT_VARIANTS) {
    for (const state of MASCOT_STATES) {
      const spec = mascotSpec({ state, variant });
      for (const item of spec.groups) {
        assert.match(item.className, /^mascot-[a-z]+$/);
        assert.ok(item.paths.length > 0, `${variant} ${state} ${item.className} draws something`);
        for (const path of item.paths) {
          assert.match(path.fill, /^#[0-9A-F]{6}$/i, `${item.className} fill`);
          assert.match(path.d, RUNS, `${item.className} d`);
          for (const [, x, y, length] of path.d.matchAll(/M(\d+) (\d+)h(\d+)v1/g)) {
            assert.ok(Number(x) + Number(length) <= spec.view && Number(y) < spec.view, `${variant} ${state} stays on its grid`);
          }
        }
      }
    }
  }
});

/* ---------------------------------------------------------------- */
/* Rendering and changing state                                      */
/* ---------------------------------------------------------------- */

test('mascot.js builds nodes without markup strings', () => {
  const source = readFileSync(new URL('../src/mascot.js', import.meta.url), 'utf8');
  for (const banned of ['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML', 'DOM' + 'Parser', 'createContextual' + 'Fragment', 'document.' + 'write', '.style']) {
    assert.ok(!source.includes(banned), `mascot.js must not use ${banned}`);
  }
  // The nodes come from pixel-characters.mjs (pixelSvg, pathNodes), which test/pixel-characters.test.mjs covers.
  assert.match(source, /import \{ companionSprite, pathNodes, pixelSvg \} from '\.\/pixel-characters\.mjs';/);
  assert.match(source, /return pixelSvg\(/);
  assert.doesNotMatch(source, /document\./, 'it never reaches for the page itself');
});

test('renderMascot creates namespaced, decorative SVG with setAttribute only', () => {
  withFakeDocument((created) => {
    const spec = mascotSpec({ state: 'working', variant: 'teammate', size: 22 });
    const svg = renderMascot(spec);
    assert.equal(svg.tag, 'svg');
    assert.equal(svg.getAttribute('viewBox'), '0 0 8 8');
    assert.equal(svg.getAttribute('width'), '22');
    assert.equal(svg.getAttribute('height'), '22');
    assert.equal(svg.getAttribute('aria-hidden'), 'true');
    assert.equal(svg.getAttribute('focusable'), 'false');
    assert.equal(svg.getAttribute('shape-rendering'), 'crispEdges');
    assert.equal(svg.getAttribute('class'), 'pixel-art mascot mascot--working mascot--teammate');
    assert.ok(created.every((node) => node.namespace === SVG_NS));
    assert.ok(created.every((node) => !node.attributes.has('id') && !node.attributes.has('style')));
    const paths = spec.groups.reduce((sum, item) => sum + item.paths.length, 0);
    assert.equal(created.length, 1 + spec.groups.length + paths, 'the svg, a group per layer, a node per path');
    assert.deepEqual(svg.children.map((node) => [node.tag, node.getAttribute('class')]), [['g', 'mascot-body'], ['g', 'mascot-face'], ['g', 'mascot-light']]);
    assert.deepEqual(svg.querySelectorAll('.mascot-light')[0].children.map((node) => [node.tag, node.getAttribute('fill'), node.getAttribute('d')]),
      [['path', spec.light.fill, spec.light.d]]);
    // Options work in place of a spec.
    const companion = renderMascot({ state: 'waiting' });
    assert.equal(companion.getAttribute('class'), 'pixel-art mascot mascot--waiting mascot--companion');
    assert.equal(companion.getAttribute('viewBox'), '0 0 16 16');
    assert.equal(companion.getAttribute('width'), '48');
    assert.equal(renderMascot(null).getAttribute('class'), 'pixel-art mascot mascot--idle mascot--companion');
    assert.equal(mascotStateOf(companion), 'waiting');
  });
});

test('setMascotState swaps the state class and redraws the face and the light in place', () => {
  withFakeDocument(() => {
    const svg = renderMascot(mascotSpec({ state: 'working', variant: 'companion', settled: true }));
    const [body] = svg.querySelectorAll('.mascot-body');
    const [face] = svg.querySelectorAll('.mascot-face');
    const [light] = svg.querySelectorAll('.mascot-light');
    const bodyNodes = [...body.children];
    assert.equal(mascotStateOf(svg), 'working');
    assert.match(svg.getAttribute('class'), /\bmascot--settled\b/);

    assert.equal(setMascotState(svg, 'done'), true);
    assert.equal(svg.getAttribute('class'), 'pixel-art mascot mascot--companion mascot--done', 'settled is dropped so the jump plays');
    assert.equal(mascotStateOf(svg), 'done');
    // The body is the same nodes (CSS animates the sprite); only the face and the light were redrawn.
    assert.deepEqual(svg.children, [body, face, light]);
    assert.deepEqual(body.children, bodyNodes);
    assert.equal(body.replaced, undefined);
    assert.equal(face.replaced, 1);
    assert.equal(light.replaced, 1);
    const drawn = mascotSpec({ state: 'done' });
    assert.deepEqual(face.children.map((node) => [node.getAttribute('fill'), node.getAttribute('d')]), drawn.face.map((path) => [path.fill, path.d]), 'the happy face');
    assert.deepEqual(light.children.map((node) => [node.getAttribute('fill'), node.getAttribute('d')]), [[drawn.light.fill, drawn.light.d]], 'the green light');
    assert.ok(allFakes(svg).every((node) => node.namespace === SVG_NS));

    // Already there: nothing changes (no restarted animation).
    assert.equal(setMascotState(svg, 'done'), true);
    assert.equal(face.replaced, 1);
    // An unknown state rests.
    setMascotState(svg, 'exploded');
    assert.equal(mascotStateOf(svg), 'idle');
    assert.equal(face.replaced, 2);
    // The variant decides the drawing: a mini keeps its 8x8 head.
    const mini = renderMascot(mascotSpec({ state: 'working', variant: 'mini' }));
    setMascotState(mini, 'error');
    assert.equal(mini.getAttribute('class'), 'pixel-art mascot mascot--mini mascot--error');
    const small = mascotSpec({ state: 'error', variant: 'mini' });
    assert.deepEqual(mini.querySelectorAll('.mascot-face')[0].children.map((node) => node.getAttribute('d')), small.face.map((path) => path.d));
    assert.equal(mini.querySelectorAll('.mascot-light')[0].children[0].getAttribute('fill'), COMPANION_LIGHTS.error);
  });
  // Not a mascot: refused, untouched.
  const other = new FakeElement(SVG_NS, 'svg');
  other.setAttribute('class', 'pixel-art expert-avatar-svg');
  assert.equal(setMascotState(other, 'done'), false);
  assert.equal(other.getAttribute('class'), 'pixel-art expert-avatar-svg');
  assert.equal(setMascotState(null, 'done'), false);
  assert.equal(setMascotState({}, 'done'), false);
  assert.equal(mascotStateOf(other), null);
});

/* ---------------------------------------------------------------- */
/* What the app is doing → how the mascot looks                      */
/* ---------------------------------------------------------------- */

test('a live reply maps to thinking, working and waiting as it goes', () => {
  const R = 'chat-t1-1';
  const reply = createReply({ taskId: 't1', requestId: R, thinking: true });
  const step = (event) => applyProgress(reply, { requestId: R, ...event });
  assert.equal(companionStateFor(reply), 'thinking', 'nothing written yet');
  step({ phase: 'thinking', round: 0 });
  step({ phase: 'delta', kind: 'reasoning', text: 'Hmm.' });
  assert.equal(companionStateFor(reply), 'thinking', 'its thinking is still thinking');
  step({ phase: 'delta', kind: 'text', text: 'Let me look.' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'preparing', serverId: 'Workspace', toolName: 'write_file' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'approval', callId: 'step-1', title: 'Wrote a.md', serverId: 'Workspace', toolName: 'write_file' });
  assert.equal(companionStateFor(reply), 'waiting');
  step({ phase: 'tool', callId: 'step-1', title: 'Wrote a.md', serverId: 'Workspace', toolName: 'write_file' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'tool-done', callId: 'step-1', ok: true });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'thinking', round: 1 });
  assert.equal(companionStateFor(reply), 'thinking', 'waiting for the model again');
  step({ phase: 'retry', attempt: 1 });
  assert.equal(companionStateFor(reply), 'thinking');
  // A subagent asking for approval makes the whole reply wait for the user.
  step({ phase: 'tool', callId: 'step-2', title: 'Subagent: Look', serverId: 'Agents', toolName: 'agent_task' });
  step({ phase: 'subagent', callId: 'step-2', status: 'running', description: 'Look', kind: 'explore' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'subagent', callId: 'step-2', event: { phase: 'approval', callId: 'step-1', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' } });
  assert.equal(companionStateFor(reply), 'waiting');
  assert.equal(companionStateFor(reply.items.find((item) => item.agent).agent), 'waiting', 'and its teammate');
  step({ phase: 'subagent', callId: 'step-2', event: { phase: 'tool', callId: 'step-1', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' } });
  assert.equal(companionStateFor(reply), 'working');
  // Image and video generation.
  const media = createReply({ taskId: 't1', requestId: 'media-1', kind: 'media', mediaKind: 'video' });
  assert.equal(companionStateFor(media), 'working');
  media.mediaPhase = 'queued';
  assert.equal(companionStateFor(media), 'thinking');
});

test('outcomes, subagent statuses and sidebar tasks map to their states', () => {
  assert.equal(companionStateFor({ outcome: 'done' }), 'done');
  for (const outcome of ['failed', 'stopped', 'closed']) assert.equal(companionStateFor({ outcome }), 'error', outcome);
  assert.equal(companionStateFor({ outcome: 'weird' }), 'idle');
  assert.deepEqual(['queued', 'running', 'done', 'failed', 'stopped'].map((status) => companionStateFor({ status })),
    ['queued', 'working', 'done', 'error', 'stopped']);
  assert.equal(companionStateFor({ status: 'running', phase: 'approval' }), 'waiting');
  assert.equal(companionStateFor({ status: 'exploded' }), 'idle');
  for (const input of [undefined, null, 'working', 42, [], {}, { phase: 7 }, new Proxy({}, { get() { throw new Error('trap'); } })]) {
    assert.equal(companionStateFor(input), 'idle');
  }

  const reply = createReply({ taskId: 't', requestId: 'r' });
  applyProgress(reply, { phase: 'approval', callId: 'c', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' });
  assert.equal(taskMascotState({ reply }), 'waiting', 'a task whose approval is pending waits for you');
  assert.equal(taskMascotState({ unread: true }), 'done', 'finished while away');
  assert.equal(taskMascotState({ unread: true, failed: true }), 'error');
  assert.equal(taskMascotState({}), null, 'idle tasks show nothing');
  assert.equal(taskMascotState(), null);
});

test('captions say the state and the time', () => {
  assert.equal(mascotCaption('working', '1m 12s'), 'working · 1m 12s');
  assert.equal(mascotCaption('waiting', '4s'), 'waiting for you · 4s');
  assert.equal(mascotCaption('error'), 'failed');
  assert.equal(mascotCaption('nonsense', 3), 'idle');
});

/* ---------------------------------------------------------------- */
/* mascot.css                                                        */
/* ---------------------------------------------------------------- */

test('mascot.css moves the sprite in whole steps, animates only transform and opacity, and goes still when asked', () => {
  const css = readFileSync(new URL('../src/mascot.css', import.meta.url), 'utf8');
  const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
  assert.deepEqual(keyframes.map(([, name]) => name).sort(), ['mascot-blink', 'mascot-bob', 'mascot-hop', 'mascot-jump', 'mascot-shake']);
  for (const [, name, body] of keyframes) {
    for (const [, property] of body.matchAll(/([a-z-]+)\s*:/g)) {
      assert.ok(['transform', 'opacity'].includes(property), `${name} animates ${property}`);
    }
    assert.match(css, new RegExp(`animation:\\s*${name}\\b`), `${name} is used`);
  }
  // A game sprite: every loop jumps from frame to frame, none slides.
  const running = [...css.matchAll(/animation:\s*(mascot-[a-z-]+)([^;]*);/g)];
  assert.ok(running.length >= 8);
  for (const [, name, rest] of running) assert.match(rest, /\bsteps\(1, end\)/, `${name} moves in whole steps`);
  // Steps land on the sprite's own pixel grid.
  assert.match(css, /\.mascot \{[^}]*--px: 3px;/);
  assert.match(css, /\.mascot--teammate,\s*\.mascot--mini \{\s*--px: 2px;/);
  for (const [, , body] of keyframes) {
    for (const [, amount] of body.matchAll(/translate[XY]\(([^;]+)\);/g)) {
      assert.match(amount, /^(?:0|var\(--px\)|calc\(var\(--px\) \* -?\d+\))$/, `a step is a whole number of squares (${amount})`);
    }
  }
  for (const [, property] of css.matchAll(/transition:\s*([a-z-]+)/g)) {
    assert.ok(['transform', 'opacity', 'none'].includes(property), `transition on ${property}`);
  }
  // Reduced motion stops everything; each state still reads from its face and its light.
  const reducedAt = css.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(reducedAt >= 0);
  assert.match(css.slice(reducedAt), /\.mascot,\s*\.mascot \*\s*\{\s*animation:\s*none !important;\s*transition:\s*none !important;/);
  // Off, a hidden window, and the moves that play once (not again on a redraw).
  assert.match(css, /body\.companion-off \.mascot,/);
  assert.match(css, /body\.mascots-paused \.mascot,\s*body\.mascots-paused \.mascot \*\s*\{\s*animation-play-state: paused !important;/);
  assert.match(css, /\.mascot--done:not\(\.mascot--settled\) \{\s*animation: mascot-jump [^;]* 1;/);
  assert.match(css, /\.mascot--error:not\(\.mascot--settled\) \{\s*animation: mascot-shake [^;]* 1;/);
  assert.match(css, /\.mascot--waiting \.mascot-light \{\s*animation: mascot-blink/);
  // The brand mark is the companion standing still, and stays when the companion is off.
  assert.match(css, /\.brand-mascot \.mascot,\s*\.brand-mascot \.mascot \* \{\s*animation: none !important;/);
  assert.match(css, /body\.companion-off \.brand-mascot \.mascot \{\s*display: block !important;/);
  // The old two-ink print is gone.
  assert.doesNotMatch(css, /mascot-ink|mix-blend-mode|mascot-highlight|mascot-alert/);
  assert.match(css, /\.reply-companion-caption \{[^}]*font-size: 11px;/);
});

test('an active task row prints its state as a tag; idle rows get none', () => {
  assert.deepEqual(taskStateTag('thinking'), { state: 'working', label: 'Working' });
  assert.deepEqual(taskStateTag('working'), { state: 'working', label: 'Working' });
  assert.deepEqual(taskStateTag('waiting'), { state: 'waiting', label: 'Waiting for you' });
  assert.deepEqual(taskStateTag('done'), { state: 'done', label: 'Done' });
  assert.deepEqual(taskStateTag('error'), { state: 'failed', label: 'Failed' });
  assert.deepEqual(taskStateTag('stopped'), { state: 'stopped', label: 'Stopped' });
  // Every mini mascot state a row can show has a tag.
  for (const mood of [taskMascotState({ unread: true }), taskMascotState({ unread: true, failed: true })]) {
    assert.ok(taskStateTag(mood));
  }
  for (const odd of [null, undefined, 'idle', '', 'constructor', '__proto__', 7, {}]) assert.equal(taskStateTag(odd), null);
});
