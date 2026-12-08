/**
 * Maths in a reply: TeX drawn as MathML, which Chromium lays out itself (no maths fonts or styles
 * to load). KaTeX (src/vendor/katex.js) does the reading and is only loaded when a reply first has
 * a formula; until then, and for TeX it does not understand, the source text stays.
 */

const MAX_TEX_CHARS = 5000;
const MAX_KEPT = 300;
const OPTIONS = { output: 'mathml', throwOnError: true, trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500 };

// Chromium knows mathvariant="normal" only: the other alphabets are characters of their own.
// [first capital, first small letter, first digit, first capital Greek, first small Greek]
const ALPHABETS = {
  bold: [0x1d400, 0x1d41a, 0x1d7ce, 0x1d6a8, 0x1d6c2],
  italic: [0x1d434, 0x1d44e, 0, 0x1d6e2, 0x1d6fc],
  'bold-italic': [0x1d468, 0x1d482, 0, 0x1d71c, 0x1d736],
  script: [0x1d49c, 0x1d4b6],
  'bold-script': [0x1d4d0, 0x1d4ea],
  fraktur: [0x1d504, 0x1d51e],
  'bold-fraktur': [0x1d56c, 0x1d586],
  'double-struck': [0x1d538, 0x1d552, 0x1d7d8],
  'sans-serif': [0x1d5a0, 0x1d5ba, 0x1d7e2],
  'bold-sans-serif': [0x1d5d4, 0x1d5ee, 0x1d7ec],
  'sans-serif-italic': [0x1d608, 0x1d622],
  'sans-serif-bold-italic': [0x1d63c, 0x1d656],
  monospace: [0x1d670, 0x1d68a, 0x1d7f6],
};
// Letters that were in Unicode before those alphabets were.
const OLDER = {
  italic: { h: 0x210e },
  script: { B: 0x212c, E: 0x2130, F: 0x2131, H: 0x210b, I: 0x2110, L: 0x2112, M: 0x2133, R: 0x211b, e: 0x212f, g: 0x210a, o: 0x2134 },
  fraktur: { C: 0x212d, H: 0x210c, I: 0x2111, R: 0x211c, Z: 0x2128 },
  'double-struck': { C: 0x2102, H: 0x210d, N: 0x2115, P: 0x2119, Q: 0x211a, R: 0x211d, Z: 0x2124 },
};
const RANGES = [['A', 'Z'], ['a', 'z'], ['0', '9'], ['\u0391', '\u03a9'], ['\u03b1', '\u03c9']];

/** `text` in one of the mathematical alphabets (a character it does not have stays as it is). */
export function mathLetters(text, variant) {
  const bases = ALPHABETS[variant];
  if (!bases) return text;
  return [...text].map((char) => {
    const older = OLDER[variant]?.[char];
    if (older) return String.fromCodePoint(older);
    const at = RANGES.findIndex(([first, last]) => char >= first && char <= last);
    return at >= 0 && bases[at] ? String.fromCodePoint(bases[at] + char.codePointAt(0) - RANGES[at][0].codePointAt(0)) : char;
  }).join('');
}

// What KaTeX writes that Chromium does not lay out, put another way.
function tidy(root) {
  // The TeX itself comes along as an annotation: it would be copied and found with the formula.
  for (const node of root.querySelectorAll('semantics')) node.replaceWith(node.firstElementChild || '');
  for (const node of root.querySelectorAll('[mathvariant]')) {
    const variant = node.getAttribute('mathvariant');
    if (variant === 'normal') continue;
    node.removeAttribute('mathvariant');
    if (node.localName === 'mtext') {
      node.classList.add(...variant.split('-').map((word) => `md-math-${word}`));
      continue;
    }
    const letters = mathLetters(node.textContent, variant);
    if (letters !== node.textContent) node.textContent = letters;
    else if (node.localName === 'mi') node.setAttribute('mathvariant', 'normal');
  }
  for (const table of root.querySelectorAll('mtable')) {
    const list = (name) => (table.getAttribute(name) || '').split(/\s+/).filter(Boolean);
    const aligns = list('columnalign');
    const gaps = list('columnspacing');
    const lines = list('columnlines');
    const rules = list('rowlines');
    const at = (values, index) => values[index] ?? values[values.length - 1];
    [...table.children].forEach((row, rowIndex) => [...row.children].forEach((cell, index) => {
      const align = at(aligns, index);
      if (align === 'left' || align === 'right') cell.style.textAlign = align;
      if (index + 1 < row.children.length) {
        if (/^0[a-z]*$/.test(at(gaps, index) || '')) cell.style.paddingRight = '0';
        if (/^(?:solid|dashed)$/.test(at(lines, index) || '')) cell.style.borderRight = `1px ${at(lines, index)} currentcolor`;
      }
      if (index > 0 && /^0[a-z]*$/.test(at(gaps, index - 1) || '')) cell.style.paddingLeft = '0';
      if (rowIndex + 1 < table.children.length && /^(?:solid|dashed)$/.test(at(rules, rowIndex) || '')) cell.style.borderBottom = `1px ${at(rules, rowIndex)} currentcolor`;
    }));
  }
  // "\\" outside a table: lines under each other.
  for (const gap of root.querySelectorAll('mspace[linebreak="newline"]')) {
    const row = gap.parentNode;
    if (!row || !gap.isConnected && !root.contains(gap)) continue;
    const make = (name) => root.ownerDocument.createElementNS('http://www.w3.org/1998/Math/MathML', name);
    const table = make('mtable');
    let cell = null;
    for (const child of [...row.childNodes]) {
      if (child.localName === 'mspace' && child.getAttribute('linebreak') === 'newline') { cell = null; continue; }
      if (!cell) {
        cell = make('mtd');
        const line = make('mtr');
        line.append(cell);
        table.append(line);
      }
      cell.append(child);
    }
    row.replaceChildren(table);
  }
}

// Formulas already drawn, so that one inside a reply being written is not worked out every frame.
const drawn = new Map();
let katex = null;
let loading = null;
const waiting = new Set();

function formula(tex, display) {
  const key = `${display ? 'd' : 'i'}${tex}`;
  if (!drawn.has(key)) {
    let content = null;
    if (tex.length <= MAX_TEX_CHARS) {
      try {
        const holder = document.createElement('span');
        katex.render(tex, holder, { ...OPTIONS, displayMode: display });
        tidy(holder);
        content = holder.querySelector('math');
      } catch { /* not TeX it understands: the source stays */ }
    }
    if (drawn.size >= MAX_KEPT) drawn.delete(drawn.keys().next().value);
    drawn.set(key, content);
  }
  return drawn.get(key)?.cloneNode(true) || null;
}

function draw(node, tex, display) {
  const content = formula(tex, display);
  if (!content) {
    node.classList.add('is-source');
    return;
  }
  node.classList.remove('is-source');
  node.replaceChildren(content);
}

/**
 * One formula. `source` is what it says in the reply (shown until it is drawn, and for good when it
 * cannot be); `inline`: inside a line; `open`: still being written, so not worth trying yet.
 */
export function mathNode(doc, tex, { display = false, source = tex, inline = false, open = false } = {}) {
  const node = doc.createElement(inline ? 'span' : 'div');
  node.className = display ? 'md-math md-math-block' : 'md-math';
  node.setAttribute('data-tex', tex);
  node.textContent = source;
  if (open || typeof document === 'undefined' || doc !== document) {
    node.className += ' is-source';
    return node;
  }
  if (katex) {
    draw(node, tex, display);
    return node;
  }
  node.className += ' is-source';
  waiting.add([node, tex, display]);
  loading ||= import('./vendor/katex.js').then((module) => {
    katex = module;
    for (const entry of waiting) draw(...entry);
    waiting.clear();
  }, () => waiting.clear());
  return node;
}
