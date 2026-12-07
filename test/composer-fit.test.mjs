import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The message box's one row (src/composer-fit.js picks which words it shows; styles.css keeps it
// one row without it), and what the row says while no model is connected (src/composer-ui.js).

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// --- A stand-in page for src/composer-ui.js ----------------------------------------------------

function fakeNode(tag = 'div') {
  const attributes = new Map();
  const classes = new Set();
  const node = {
    tag, className: '', textContent: '', title: '', hidden: false, disabled: false, dataset: {}, children: [], value: '',
    classList: {
      toggle(name, on) { if (on === undefined ? !classes.has(name) : on) classes.add(name); else classes.delete(name); },
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    hasAttribute(name) { return attributes.has(name); },
    removeAttribute(name) { attributes.delete(name); },
    append(...items) { node.children.push(...items); },
    replaceChildren(...items) { node.children = items; },
    contains() { return false; },
    querySelector() { return null; },
    matches() { return false; },
    addEventListener() {},
    focus() {},
  };
  return node;
}

const nodes = {};
for (const id of ['#model-button', '#model-button-name', '#model-button-reasoning']) nodes[id] = fakeNode();
globalThis.window = globalThis.window || globalThis;
globalThis.document = {
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: () => [],
  createElement: (tag) => fakeNode(tag),
  activeElement: null,
};

const { pickShown, fitRow, bindComposerFit } = await import('../src/composer-fit.js');
const { renderModelButton, needsProvider } = await import('../src/composer-ui.js');

// --- Which words show --------------------------------------------------------------------------

test('each word is tried in order and kept only when it fits with those kept before it', () => {
  const on = [];
  const widths = [40, 90, 30, 50];
  const room = 125;
  const used = () => widths.reduce((sum, width, index) => sum + (on[index] ? width : 0), 0);
  const shown = pickShown(widths.length, (index, state) => { on[index] = state; }, () => used() <= room);
  assert.deepEqual(shown, [true, false, true, true], 'the wide second word is left out; the ones after it are still tried');
  assert.deepEqual(on, [true, false, true, true], 'and the row is left as the answer says');
});

test('every word starts switched off, so one that no longer fits does not stay from last time', () => {
  const on = [true, true, true];
  const calls = [];
  const shown = pickShown(3, (index, state) => { on[index] = state; calls.push([index, state]); }, () => false);
  assert.deepEqual(shown, [false, false, false]);
  assert.deepEqual(on, [false, false, false]);
  assert.deepEqual(calls.slice(0, 3), [[0, false], [1, false], [2, false]]);
  assert.deepEqual(pickShown(0, () => assert.fail('nothing to switch'), () => true), []);
});

// A stand-in row: `names` px of names that are never to be cut, `room` px in all, and one entry
// per word in the order composer-fit.js tries them ({ width } | { width, wraps } | null when the
// word is not in the row). A word that is on takes its width; what does not fit is cut from the
// word switched on last, then from the names; a word with `fromNames` keeps its own width and
// takes it all from the names. A word with `wraps` sends the row to a second line.
function fakeRow({ room, names, words }) {
  const HOSTS = ['#model-button > .chip-fit', '#context-meter-label', ':scope > .chip-fit', '#mode-chip > .chip-fit', '#worktree-chip > .chip-fit', '#specs-open > .chip-fit'];
  const on = words.map(() => true);
  let newest = -1;
  const over = () => Math.max(0, names + words.reduce((sum, word, index) => sum + (word && on[index] ? word.width : 0), 0) - room);
  const gives = (index) => (words[index] && on[index] && !words[index].fromNames ? words[index].width : 0);
  const cutOf = (index) => (index === newest ? Math.min(over(), gives(index)) : 0);
  const hosts = words.map((word, index) => {
    if (!word) return null;
    const wrapper = { getBoundingClientRect: () => ({ top: 0, height: 16 }) };
    const inner = {
      parentElement: wrapper,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ top: 0, height: 16 }),
      get scrollWidth() { return word.width; },
      get clientWidth() { return word.width - cutOf(index); },
    };
    return {
      classList: { toggle(name, off) { assert.equal(name, 'is-off'); on[index] = !off; if (!off) newest = index; } },
      querySelector: () => inner,
    };
  });
  const name = {
    getClientRects: () => [{}],
    get scrollWidth() { return names; },
    get clientWidth() { return names - Math.max(0, over() - gives(newest)); },
  };
  return {
    clientWidth: room,
    get offsetHeight() { return words.some((word, index) => word?.wraps && on[index]) ? 96 : 56; },
    querySelector: (selector) => hosts[HOSTS.indexOf(selector)] ?? null,
    querySelectorAll: () => [name],
    shown: () => on.map((state, index) => (words[index] ? state : null)),
  };
}

test('a wide row shows every word', () => {
  const row = fakeRow({ room: 800, names: 300, words: [{ width: 93 }, { width: 60 }, { width: 120 }, { width: 46 }, { width: 110 }, { width: 43 }] });
  assert.deepEqual(fitRow(row), [true, true, true, true, true, true]);
});

test('a narrow row keeps the words that matter most and drops a word rather than cut it', () => {
  // Room for the note (93) and the meter words (60) but not the 120 px "Active:" note; the
  // product (46) still fits after it, the worktree words (110) do not, "Specs" (43) does not.
  const row = fakeRow({ room: 300 + 93 + 60 + 46 + 20, names: 300, words: [{ width: 93 }, { width: 60 }, { width: 120 }, { width: 46 }, { width: 110 }, { width: 43 }] });
  assert.deepEqual(fitRow(row), [true, true, false, true, false, false]);
  assert.deepEqual(row.shown(), [true, true, false, true, false, false]);
});

test('no word is shown at the cost of a name, and names that are short anyway do not block the rest', () => {
  // The names alone are 40 px too wide for the row: nothing else fits.
  assert.deepEqual(fitRow(fakeRow({ room: 260, names: 300, words: [{ width: 93 }, null, null, { width: 46 }, null, { width: 43 }] })), [false, true, true, false, true, false]);
  // The meter's words would fit whole, but only by taking 53 px from the names: left out.
  assert.deepEqual(fitRow(fakeRow({ room: 400, names: 300, words: [{ width: 93 }, { width: 60, fromNames: true }, null, null, null, null] })), [true, false, true, true, true, true]);
  // A word that is not in the row (hidden, or its chip is) counts as shown: nothing to fit.
  assert.deepEqual(fitRow(fakeRow({ room: 400, names: 300, words: [null, null, null, { width: 46 }, null, { width: 43 }] })), [true, true, true, true, true, true]);
});

test('a word that would send the row to a second line is left out', () => {
  const row = fakeRow({ room: 800, names: 300, words: [{ width: 93 }, { width: 60 }, { width: 120, wraps: true }, { width: 46 }, null, { width: 43 }] });
  assert.deepEqual(fitRow(row), [true, true, false, true, true, true]);
});

test('nothing is measured while the row is not on screen, and without observers nothing is bound', () => {
  assert.deepEqual(fitRow(null), []);
  assert.deepEqual(fitRow({ clientWidth: 0, querySelector: () => assert.fail('not measured') }), []);
  // node has no ResizeObserver: the CSS squeeze is then the whole behaviour.
  assert.equal(typeof ResizeObserver, 'undefined');
  const stop = bindComposerFit({ clientWidth: 780, querySelector: () => assert.fail('not measured') });
  assert.equal(typeof stop, 'function');
  stop();
  assert.equal(typeof bindComposerFit(null), 'function');
});

// --- The page, the styles and the script agree --------------------------------------------------

test('each word that gives way sits in its own cut-or-drop wrapper', () => {
  const html = read('src/index.html');
  for (const id of ['specs-open-label', 'worktree-chip-label', 'mode-chip-label', 'active-settings-indicator', 'model-button-reasoning']) {
    assert.match(html, new RegExp(`<span class="chip-fit"><span id="${id}"[^>]*>[^<]*</span></span>`), id);
  }
  // The names composer-fit.js switches are the ones in the page.
  const script = read('src/composer-fit.js');
  for (const id of script.match(/#[a-z-]+/g).filter((found) => found !== '#chat-toolbar')) {
    assert.ok(html.includes(`id="${id.slice(1)}"`), `${id} is in the page`);
  }
  assert.match(read('src/app.js'), /element\('span', 'context-meter-figure', figure\)[\s\S]{0,80}element\('span', 'context-meter-words', words\)/,
    'the meter prints its figure and its words apart');
});

test('the send group holds Compact, the meter, the model and Send, in that order', () => {
  const html = read('src/index.html');
  const group = html.slice(html.indexOf('class="button-row send-actions"'));
  const order = ['id="compact-btn"', 'id="context-meter"', 'id="model-button"', 'id="send-btn"'].map((mark) => group.indexOf(mark));
  assert.ok(order.every((at) => at > 0), 'all four are inside the group');
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order[3] < group.indexOf('</div>'), 'Send closes the group');
  assert.match(html, /<button id="compact-btn"[^>]* hidden>/, 'Compact is out of the row until there is something to compact');
  assert.match(html, /<span id="context-meter"[^>]* hidden>/);
});

test('the row stays one row without the script: the styles it relies on are there', () => {
  const css = read('src/styles.css');
  // The rule that starts a line with exactly this selector (not one that only ends in it).
  const rule = (selector) => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, `${selector} has a rule`);
    return css.slice(at, css.indexOf('}', at));
  };
  // The send group may shrink below its words: this was what sent it to a row of its own.
  assert.match(rule('#chat-toolbar > .send-actions'), /min-width: 0;/);
  assert.match(rule('#chat-toolbar > .send-actions'), /max-width: max-content;/);
  assert.match(rule('.chip-fit'), /flex-wrap: wrap;[\s\S]*block-size: 1lh;[\s\S]*overflow: hidden;/);
  assert.match(rule('.chip-fit::before'), /block-size: 1lh;/);
  assert.match(css, /\.chip-fit\.is-off,\s*\.context-meter-label\.is-off \.context-meter-words \{[^}]*clip-path: inset\(50%\);/,
    'a word left out stays readable to a screen reader');
  assert.match(rule('.composer-chip > svg'), /flex: none;/);
  const ui = read('src/composer-ui.js');
  assert.match(ui, /import \{ bindComposerFit \} from '\.\/composer-fit\.js';/);
  assert.match(ui, /\n {2}bindComposerFit\(\);/);
});

// --- No model connected ------------------------------------------------------------------------

function fakeApp(overrides = {}) {
  return { settings: { composerMode: 'chat', thinking: true, reasoningEffort: 'high' }, providerCatalog: [], provider: { configured: false }, ...overrides };
}

test('without a model the button beside Send says "Connect a model" and is no menu button', () => {
  const app = fakeApp();
  assert.equal(needsProvider(app), true);
  assert.equal(needsProvider({}), true);
  assert.equal(needsProvider({ provider: { configured: true } }), false);
  renderModelButton(app);
  const button = nodes['#model-button'];
  assert.equal(nodes['#model-button-name'].textContent, 'Connect a model');
  assert.equal(button.classList.contains('needs-provider'), true);
  assert.equal(button.classList.contains('empty'), false);
  assert.equal(button.hasAttribute('aria-haspopup'), false);
  assert.equal(button.title, 'Open Assistant to connect a model');
  assert.equal(button.getAttribute('aria-label'), 'Connect a model. Opens Assistant');
  assert.equal(nodes['#model-button-reasoning'].hidden, true, 'no reasoning note for a model that is not there');
});

test('with a model it names the model, and the note says how it thinks or what it makes', () => {
  const model = { id: 'model-a', displayName: 'Model A', reasoning: true };
  const app = fakeApp({ provider: { configured: true, model: 'model-a' }, providerCatalog: [model] });
  renderModelButton(app);
  const button = nodes['#model-button'];
  const note = nodes['#model-button-reasoning'];
  assert.equal(nodes['#model-button-name'].textContent, 'Model A');
  assert.equal(button.classList.contains('needs-provider'), false);
  assert.equal(button.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(note.textContent, 'Thinking · High');
  assert.equal(note.hidden, false);
  assert.equal(note.classList.contains('is-kind'), false, 'an empty task leaves the reasoning note out');
  // Image and Video say what the button picks: that word stays on an empty task too.
  app.settings.composerMode = 'image';
  renderModelButton(app);
  assert.equal(note.textContent, 'Image');
  assert.equal(note.classList.contains('is-kind'), true);
  assert.equal(button.classList.contains('needs-provider'), false);
  app.settings.composerMode = 'chat';
  renderModelButton(app);
  assert.equal(note.classList.contains('is-kind'), false);
});

test('the app says "No model connected" and "Connect a model", in those words everywhere', () => {
  const html = read('src/index.html');
  assert.match(html, /<span id="app-status" class="status-label sr-only"[^>]*>No model connected<\/span>/, 'the title bar no longer prints it');
  assert.match(html, /<span id="statusbar-provider"[^>]*>No model connected<\/span>/);
  assert.match(html, /<span id="statusbar-model" class="statusbar-item" hidden><\/span>/, 'no empty model slot in the status bar');
  assert.match(html, /<p id="provider-status"[^>]*>No model connected\.<\/p>/);
  assert.match(html, /<span id="model-button-name"[^>]*>Connect a model<\/span>/);
  const old = /Provider not configured|No provider connected|Connect a provider|[Cc]onfigure a provider (before|in)|Test and save a provider/;
  for (const path of ['src/index.html', 'src/app.js', 'src/composer-ui.js', 'src/scheduler.js', 'src/slash-ui.js', 'lib/automations.cjs', 'lib/media.cjs', 'main.js']) {
    const found = read(path).split('\n').filter((line) => old.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line));
    assert.deepEqual(found, [], path);
  }
});
