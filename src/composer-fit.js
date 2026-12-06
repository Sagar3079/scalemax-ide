/*
 * Which words the message box's one row shows.
 *
 * The toolbar under the message is one row (styles.css .sm-home-composer__toolbar). CSS alone
 * keeps it one row by squeezing the words that can give way, but CSS cannot make a word "all or
 * nothing" against the room that happens to be left: a chip whose word does not quite fit would
 * sit there as a wide, empty pill. So each time the row or what is in it changes, this picks the
 * words that show. The names always come first (the model, the folder, an expert or skill): no
 * word is put back if a name would lose a letter for it. Then each word, in order of importance,
 * is put back if it fits whole. A word that is left out keeps its place for a screen reader and
 * for the chip's own name (the .is-off rule in styles.css); the chip's tooltip still says it.
 *
 * Without this file the row still works: the CSS squeeze is the fallback.
 */

/* The words that give way, most important first: [what takes "is-off", the words inside it]. */
const PARTS = [
  ['#model-button > .chip-fit', '#model-button-reasoning'], // "Thinking · High", "Image"
  ['#context-meter-label', '.context-meter-words'], //         " of context" after the figure
  [':scope > .chip-fit', '#active-settings-indicator'], //     "Active: custom prompt"
  ['#mode-chip > .chip-fit', '#mode-chip-label'], //           the product
  ['#worktree-chip > .chip-fit', '#worktree-chip-label'], //   "Separate worktree"
  ['#specs-open > .chip-fit', '#specs-open-label'], //         "Specs"
];

/* What is never cut to make room for a word. */
const NAMES = '#model-button-name, #folder-chip-label, .context-chip-label';

/**
 * Goes through `count` words in order and keeps each one that fits with those kept before it.
 * `fits(index)` is asked right after word `index` was switched on; `set(index, on)` switches it.
 * Returns which words stay on.
 */
export function pickShown(count, set, fits) {
  const shown = [];
  for (let index = 0; index < count; index += 1) set(index, false);
  for (let index = 0; index < count; index += 1) {
    set(index, true);
    shown[index] = Boolean(fits(index));
    if (!shown[index]) set(index, false);
  }
  return shown;
}

/* True when the words are all there: on the first line of their wrapper and not cut. Words that
   are not in the row at all (hidden, or their chip is) have nothing to fit. */
function whole(words) {
  if (!words || !words.getClientRects().length) return true;
  const own = words.getBoundingClientRect();
  const box = words.parentElement.getBoundingClientRect();
  return own.top - box.top < own.height / 2 && words.scrollWidth <= words.clientWidth + 1;
}

/* How many pixels the names are short of their full width. */
function namesCut(toolbar) {
  let cut = 0;
  for (const name of toolbar.querySelectorAll(NAMES)) {
    if (name.getClientRects().length) cut += Math.max(0, name.scrollWidth - name.clientWidth);
  }
  return cut;
}

/** Picks the words `toolbar` shows now. Does nothing while the toolbar is not on screen. */
export function fitRow(toolbar) {
  if (!toolbar || !toolbar.clientWidth) return [];
  const parts = PARTS.map(([host, words]) => {
    const element = toolbar.querySelector(host);
    return { element, words: element?.querySelector(words) || null };
  });
  const set = (index, on) => parts[index].element?.classList.toggle('is-off', !on);
  // With every word out: how short the names are anyway, and how tall the row is.
  parts.forEach((part, index) => set(index, false));
  const base = { cut: namesCut(toolbar), height: toolbar.offsetHeight };
  return pickShown(parts.length, set, (index) => whole(parts[index].words)
    && namesCut(toolbar) <= base.cut + 0.5
    && toolbar.offsetHeight <= base.height + 1);
}

/* What the row's layout depends on, as one string: when it has not changed, neither has the fit. */
function signature(toolbar, page) {
  let text = `${toolbar.clientWidth}|${page?.className || ''}|${toolbar.textContent}`;
  for (const node of toolbar.querySelectorAll('*')) {
    text += `|${node.hidden ? 0 : 1}${String(node.className?.baseVal ?? node.className).replace(/\bis-off\b/g, '')}`;
  }
  return text;
}

/**
 * Keeps the row fitted: now, when the box changes width, when anything in the row changes, and
 * once the fonts have loaded. Returns a function that stops it.
 */
export function bindComposerFit(toolbar = globalThis.document?.querySelector?.('#chat-toolbar')) {
  if (!toolbar || typeof ResizeObserver !== 'function' || typeof MutationObserver !== 'function') return () => {};
  // An empty task and a running one differ in what the row holds (styles.css, theme.css).
  const page = toolbar.closest('.sm-home-page');
  const inRow = { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class', 'data-mode', 'aria-pressed'] };
  let last = '';
  let changes = null;
  const watch = () => {
    changes.observe(toolbar, inRow);
    if (page) changes.observe(page, { attributes: true, attributeFilter: ['class'] });
  };
  const run = () => {
    const now = signature(toolbar, page);
    if (now === last) return;
    last = now;
    // Our own switching of "is-off" is not a change to react to.
    changes.disconnect();
    fitRow(toolbar);
    watch();
  };
  changes = new MutationObserver(run);
  const sizes = new ResizeObserver(run);
  sizes.observe(toolbar);
  watch();
  run();
  document.fonts?.ready?.then(() => { last = ''; run(); });
  return () => { changes.disconnect(); sizes.disconnect(); };
}
