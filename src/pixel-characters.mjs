/**
 * ScaleMax pixel art: the experts' portraits, the companion's sprites and the two product marks.
 *
 * Everything here is original, drawn for this app on small grids (16x16 portraits, 16x16 and
 * 8x8 companion sprites, 12x12 marks), and pure: grids of one-letter colour keys in, plain data
 * out. Nothing is downloaded and no image file is used, so it stays inside the window's content
 * policy. A grid becomes one SVG path per colour (runs of squares on each row), which keeps a
 * portrait to about a dozen nodes and stays crisp at any size (theme.css .pixel-art).
 *
 * A portrait is layered like a paper doll, back to front:
 *   back hair, the bust (head, ears, neck, shoulders), clothes detail, face, hair, hat or
 *   headwear, glasses, and a small prop in the lower right corner.
 * The eyes are their own layer so they can blink (experts.css .avatar-eyes).
 */

export const PORTRAIT_SIZE = 16;

/** An empty grid: rows of '.', where '.' means nothing is drawn. */
export function blankGrid(size = PORTRAIT_SIZE) {
  return Array.from({ length: size }, () => Array.from({ length: size }, () => '.'));
}

/** A grid from rows of text (one letter per square). Short rows are padded with '.'. */
export function gridFromRows(rows, size = rows.length) {
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => rows[y]?.[x] || '.'));
}

function put(grid, x, y, key) {
  if (y >= 0 && y < grid.length && x >= 0 && x < grid[y].length) grid[y][x] = key;
}

function row(grid, y, from, to, key) {
  for (let x = from; x <= to; x += 1) put(grid, x, y, key);
}

function column(grid, x, from, to, key) {
  for (let y = from; y <= to; y += 1) put(grid, x, y, key);
}

function dots(grid, key, points) {
  for (const [x, y] of points) put(grid, x, y, key);
}

/** Stamps rows of text onto a grid at (left, top); '.' leaves what is under it. */
function stamp(grid, left, top, rows) {
  rows.forEach((line, dy) => [...line].forEach((key, dx) => {
    if (key !== '.') put(grid, left + dx, top + dy, key);
  }));
}

/**
 * One path per colour: every run of same-coloured squares on a row is a 1-high rectangle.
 * @param {string[][]} grid
 * @param {Record<string, string>} palette key → colour ('#rrggbb')
 * @returns {Array<{key: string, fill: string, d: string, squares: number}>} in palette order
 */
export function gridPaths(grid, palette) {
  const runs = new Map();
  grid.forEach((line, y) => {
    let x = 0;
    while (x < line.length) {
      const key = line[x];
      let end = x;
      while (end + 1 < line.length && line[end + 1] === key) end += 1;
      if (key !== '.' && palette[key]) {
        const entry = runs.get(key) || { d: '', squares: 0 };
        const length = end - x + 1;
        entry.d += `M${x} ${y}h${length}v1h-${length}z`;
        entry.squares += length;
        runs.set(key, entry);
      }
      x = end + 1;
    }
  });
  return Object.keys(palette).filter((key) => runs.has(key))
    .map((key) => ({ key, fill: palette[key], d: runs.get(key).d, squares: runs.get(key).squares }));
}

/* ---------------------------------------------------------------- */
/* Portraits                                                         */
/* ---------------------------------------------------------------- */

export const SKIN_TONES = Object.freeze(['#FFE0C4', '#F5C9A0', '#E6AC82', '#CF9264', '#B3774B', '#93603D', '#6E4530']);
export const HAIR_COLORS = Object.freeze(['#2A2330', '#4A2F25', '#7A4B2A', '#B4733A', '#E0B85C', '#B0452F', '#9AA0AE']);
export const HAIR_STYLES = Object.freeze(['short', 'spiky', 'curly', 'long', 'bob', 'bun', 'ponytail', 'buzz']);
export const TORSO_STYLES = Object.freeze(['crew', 'vneck', 'collar', 'hoodie', 'turtleneck']);
export const MOUTH_STYLES = Object.freeze(['smile', 'grin']);
export const PORTRAIT_ACCESSORIES = Object.freeze(['headphones', 'beret', 'glasses', 'megaphone', 'hardhat', 'pencil', 'shield', 'clipboard']);

const OUTLINE = '#1B1830';
const WHITE = '#FFFFFF';

function parseHex(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || ''));
  if (!match) return [109, 40, 217];
  const number = Number.parseInt(match[1], 16);
  return [(number >> 16) & 255, (number >> 8) & 255, number & 255];
}

function toHex(rgb) {
  return `#${rgb.map((part) => Math.max(0, Math.min(255, Math.round(part))).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

/** A colour moved toward black (amount > 0) or white (amount < 0), 0..1. */
export function shade(hex, amount) {
  const target = amount >= 0 ? 0 : 255;
  const weight = Math.min(1, Math.abs(amount));
  return toHex(parseHex(hex).map((part) => part + (target - part) * weight));
}

function hairGrid(style) {
  const back = blankGrid();
  const front = blankGrid();
  // Every style but the shaved one covers the top of the head with a fringe.
  const cap = () => {
    row(front, 1, 5, 10, 'h');
    row(front, 2, 4, 11, 'h');
    row(front, 3, 4, 11, 'h');
    dots(front, 'h', [[3, 2], [12, 2], [3, 3], [12, 3], [3, 4], [12, 4], [4, 4], [11, 4]]);
    dots(front, 'H', [[5, 3], [8, 3], [10, 3]]);
  };
  if (style === 'buzz') {
    row(front, 2, 4, 11, 'h');
    row(front, 3, 4, 11, 'H');
    dots(front, 'h', [[3, 3], [12, 3]]);
  } else if (style === 'spiky') {
    cap();
    dots(front, 'h', [[4, 1], [6, 0], [7, 0], [9, 0], [11, 1], [5, 0]]);
    dots(front, 'H', [[6, 1], [9, 1]]);
  } else if (style === 'curly') {
    cap();
    row(front, 0, 5, 10, 'h');
    dots(front, 'h', [[4, 1], [11, 1], [2, 3], [13, 3], [2, 4], [13, 4], [3, 5], [12, 5], [2, 5], [13, 5], [3, 1], [12, 1]]);
    dots(front, 'H', [[6, 1], [9, 1], [4, 3], [11, 3], [7, 2]]);
  } else if (style === 'long') {
    cap();
    // Hair falls past the shoulders and over the ears.
    column(front, 2, 4, 12, 'h');
    column(front, 13, 4, 12, 'h');
    column(front, 3, 4, 10, 'h');
    column(front, 12, 4, 10, 'h');
    dots(back, 'H', [[3, 11], [12, 11], [4, 11], [11, 11], [4, 10], [11, 10]]);
    dots(front, 'H', [[2, 12], [13, 12]]);
  } else if (style === 'bob') {
    cap();
    column(front, 2, 4, 8, 'h');
    column(front, 13, 4, 8, 'h');
    column(front, 3, 4, 9, 'h');
    column(front, 12, 4, 9, 'h');
    dots(front, 'H', [[4, 9], [11, 9], [2, 8], [13, 8]]);
  } else if (style === 'bun') {
    cap();
    stamp(front, 6, -1, ['.hh.', 'hHhh', 'hhhh']);
  } else if (style === 'ponytail') {
    cap();
    dots(back, 'h', [[13, 4], [13, 5], [14, 5], [14, 6], [14, 7], [13, 8], [14, 8], [13, 9]]);
    dots(back, 'H', [[13, 3]]);
  } else {
    cap();
  }
  return { back, front };
}

function bustGrid(traits) {
  const grid = blankGrid();
  // Head: a rounded box, ears, jaw.
  row(grid, 2, 4, 11, 'k');
  for (let y = 3; y <= 8; y += 1) {
    put(grid, 3, y, 'k');
    put(grid, 12, y, 'k');
    row(grid, y, 4, 11, 's');
  }
  dots(grid, 'S', [[2, 6], [2, 7], [13, 6], [13, 7]]);
  put(grid, 4, 9, 'k');
  put(grid, 11, 9, 'k');
  row(grid, 9, 5, 10, 's');
  row(grid, 10, 5, 10, 'k');
  // A soft shadow under the fringe and along one cheek gives the face some volume.
  dots(grid, 'S', [[11, 5], [11, 6], [11, 7], [11, 8], [10, 9]]);
  // Neck and shoulders.
  row(grid, 11, 6, 9, 'S');
  dots(grid, 'k', [[3, 11], [4, 11], [5, 11], [10, 11], [11, 11], [12, 11], [2, 12], [13, 12], [1, 13], [14, 13], [1, 14], [14, 14], [1, 15], [14, 15]]);
  row(grid, 12, 3, 12, 'c');
  for (let y = 13; y <= 15; y += 1) row(grid, y, 2, 13, 'c');
  column(grid, 13, 13, 15, 'C');
  column(grid, 12, 14, 15, 'C');
  if (traits.torso === 'vneck') {
    dots(grid, 'S', [[7, 12], [8, 12]]);
    dots(grid, 's', [[7, 13], [8, 13]]);
    dots(grid, 'C', [[6, 12], [9, 12], [6, 13], [9, 13]]);
  } else if (traits.torso === 'collar') {
    dots(grid, 'w', [[5, 12], [6, 12], [9, 12], [10, 12], [6, 13], [9, 13]]);
    dots(grid, 'C', [[7, 13], [8, 13], [7, 14], [8, 14], [7, 15], [8, 15]]);
    dots(grid, 'S', [[7, 12], [8, 12]]);
  } else if (traits.torso === 'hoodie') {
    dots(grid, 'C', [[4, 12], [5, 12], [10, 12], [11, 12], [5, 13], [10, 13], [6, 13], [9, 13]]);
    dots(grid, 'w', [[6, 14], [9, 14], [6, 15], [9, 15]]);
    dots(grid, 'S', [[7, 12], [8, 12]]);
  } else if (traits.torso === 'turtleneck') {
    row(grid, 11, 6, 9, 'c');
    row(grid, 10, 6, 9, 'C');
    dots(grid, 'k', [[5, 10], [10, 10]]);
  } else {
    dots(grid, 'C', [[6, 12], [7, 12], [8, 12], [9, 12]]);
  }
  return grid;
}

function faceGrid(traits) {
  const grid = blankGrid();
  // Cheeks, the mouth, and the closed-eye line the open eyes sit on (seen when they blink).
  dots(grid, 'p', [[5, 8], [10, 8]]);
  dots(grid, 'k', [[6, 7], [9, 7]]);
  if (traits.mouth === 'grin') {
    row(grid, 8, 6, 9, 'm');
    dots(grid, 'w', [[7, 8], [8, 8]]);
  } else {
    dots(grid, 'm', [[7, 8], [8, 8]]);
  }
  return grid;
}

function eyesGrid() {
  const grid = blankGrid();
  // Two tall dark squares; a light square above each would read as a forehead mark.
  dots(grid, 'k', [[6, 6], [6, 7], [9, 6], [9, 7]]);
  return grid;
}

function wearGrid(traits) {
  const grid = blankGrid();
  const accessory = traits.accessory;
  if (traits.hood) {
    // A hood up over the hair, and a glowing visor: the security auditor.
    row(grid, 1, 4, 11, 'c');
    row(grid, 2, 3, 12, 'c');
    row(grid, 3, 3, 12, 'c');
    dots(grid, 'C', [[4, 3], [5, 3], [10, 3], [11, 3], [6, 3], [9, 3]]);
    column(grid, 2, 2, 11, 'c');
    column(grid, 13, 2, 11, 'c');
    column(grid, 3, 4, 10, 'C');
    column(grid, 12, 4, 10, 'C');
    dots(grid, 'k', [[1, 3], [1, 4], [1, 5], [1, 6], [1, 7], [1, 8], [1, 9], [1, 10], [14, 3], [14, 4], [14, 5], [14, 6], [14, 7], [14, 8], [14, 9], [14, 10], [2, 1], [3, 1], [12, 1], [13, 1]]);
    row(grid, 0, 4, 11, 'k');
  }
  if (traits.visor) {
    row(grid, 6, 4, 11, 'v');
    dots(grid, 'V', [[5, 6], [8, 6]]);
    row(grid, 5, 4, 11, 'k');
    row(grid, 7, 4, 11, 'k');
  }
  if (accessory === 'beret') {
    stamp(grid, 3, 0, ['.....aa...', '..aaaaaaa.', 'aaaaaaaaaa', 'AaaaaaaaaA']);
    dots(grid, 'A', [[5, 2], [9, 1]]);
  } else if (accessory === 'hardhat') {
    stamp(grid, 2, 0, ['....yyyy....', '..yyyyyyyy..', '.yyyYyyyyyy.', 'YYYYYYYYYYYY']);
    dots(grid, 'w', [[5, 1], [6, 1]]);
  } else if (accessory === 'headphones') {
    row(grid, 1, 4, 11, 'a');
    dots(grid, 'a', [[3, 2], [12, 2], [3, 3], [12, 3]]);
    stamp(grid, 1, 5, ['aa', 'aA', 'aA', 'aa']);
    stamp(grid, 13, 5, ['aa', 'Aa', 'Aa', 'aa']);
  } else if (accessory === 'glasses') {
    // Half-rim glasses: a brow bar out to the ears, the outer rims and a bridge.
    row(grid, 5, 4, 11, 'g');
    dots(grid, 'g', [[5, 6], [5, 7], [10, 6], [10, 7], [7, 6], [8, 6]]);
  } else if (accessory === 'pencil') {
    stamp(grid, 13, 1, ['p', 'y', 'y', 'y', 'o', 'k']);
  } else if (accessory === 'megaphone') {
    stamp(grid, 8, 9, ['.....kk.', '...kkawk', 'kkkaaawk', 'kwwaaawk', 'kkkAAAwk', '...kkAwk', '.....kk.']);
  } else if (accessory === 'shield') {
    stamp(grid, 10, 10, ['kkkkkk', 'kaawak', 'kawwwk', 'kaawak', '.kaak.', '..kk..']);
  } else if (accessory === 'clipboard') {
    stamp(grid, 10, 9, ['.kkkk.', 'owwwwo', 'owkkwo', 'owwwwo', 'owkwwo', 'owwwwo', 'oooooo']);
  }
  return grid;
}

/**
 * A portrait as layers of paths.
 * @param {{skin: string, hair: string, hairStyle: string, torso: string, mouth: string,
 *   base: string, accessory: string|null, hood?: boolean, visor?: boolean}} traits
 */
export function portraitLayers(traits) {
  const clothes = traits.base;
  const palette = {
    k: OUTLINE,
    s: traits.skin,
    S: shade(traits.skin, 0.16),
    h: traits.hair,
    H: shade(traits.hair, -0.22),
    c: clothes,
    C: shade(clothes, 0.24),
    a: traits.accent || shade(clothes, -0.1),
    A: shade(traits.accent || clothes, 0.28),
    w: WHITE,
    m: '#7A2437',
    p: shade(traits.skin === SKIN_TONES[6] || traits.skin === SKIN_TONES[5] ? '#C0605A' : '#FF8FA3', 0),
    y: '#FFC531',
    Y: '#E09A12',
    o: '#C98B55',
    // Glasses frames: dark on light skin, gold on dark skin, so they always read.
    g: SKIN_TONES.indexOf(traits.skin) >= 4 ? '#FFC531' : '#2B2740',
    v: '#3DE0FF',
    V: '#FFFFFF',
  };
  const hair = traits.hood ? { back: blankGrid(), front: blankGrid() } : hairGrid(traits.hairStyle);
  // A hat sits where the top of the hair would be; a headphone band flattens the very top.
  if (traits.accessory === 'beret' || traits.accessory === 'hardhat') {
    for (let y = 0; y <= 2; y += 1) row(hair.front, y, 0, PORTRAIT_SIZE - 1, '.');
  } else if (traits.accessory === 'headphones') {
    row(hair.front, 0, 0, PORTRAIT_SIZE - 1, '.');
  }
  return [
    { name: 'back', className: 'avatar-back', paths: gridPaths(hair.back, palette) },
    { name: 'bust', className: 'avatar-bust', paths: gridPaths(bustGrid(traits), palette) },
    { name: 'face', className: 'avatar-face', paths: gridPaths(faceGrid(traits), palette) },
    { name: 'eyes', className: 'avatar-eyes', paths: traits.visor ? [] : gridPaths(eyesGrid(), palette) },
    { name: 'hair', className: 'avatar-hair', paths: gridPaths(hair.front, palette) },
    { name: 'wear', className: 'avatar-wear', paths: gridPaths(wearGrid(traits), palette) },
  ].filter((layer) => layer.paths.length);
}

/* ---------------------------------------------------------------- */
/* The companion                                                     */
/* ---------------------------------------------------------------- */

// The companion is a small violet robot with a screen for a face. The big one (16x16) has a
// body, arms and feet; the head-only one (8x8) is what a 16 to 20px slot can show crisply.
const COMPANION_BODY = [
  '................',
  '................',
  '.......kk.......',
  '...kkkkkkkkkk...',
  '..kbbbbbbbbbbk..',
  '..kbffffffffbk..',
  '.kkbffffffffbkk.',
  '.kBbffffffffbBk.',
  '.kkbffffffffbkk.',
  '..kbffffffffbk..',
  '..kBbbbbbbbbBk..',
  '...kkkkkkkkkk...',
  '...kkbbbbbbkk...',
  '..kBkblbbbbkBk..',
  '...kkBbbbbBkk...',
  '....kkk..kkk....',
];
const COMPANION_HEAD = [
  '........',
  '.kkkkkk.',
  'kbbbbbbk',
  'kbffffbk',
  'kbffffbk',
  'kBbbbbBk',
  '.kkkkkk.',
  '........',
];

// The face on the big sprite's screen: 8 squares wide, 5 tall (columns 4..11, rows 5..9).
const COMPANION_FACES = Object.freeze({
  idle: ['.##..##.', '.##..##.', '........', '.#....#.', '..####..'],
  thinking: ['..##..##', '..##..##', '........', '........', '.#.#.#..'],
  working: ['.#....#.', '..#..#..', '.#....#.', '........', '...##...'],
  waiting: ['.##..##.', '.##..##.', '........', '...##...', '...##...'],
  done: ['.#....#.', '#.#..#.#', '........', '.#....#.', '..####..'],
  error: ['#.#..#.#', '.#....#.', '#.#..#.#', '........', '..####..'],
  queued: ['........', '.##..##.', '........', '........', '...##...'],
  stopped: ['........', '.##..##.', '........', '..####..', '........'],
});
// The head-only sprite has room for a face 4 wide and 2 tall (columns 2..5, rows 3..4).
const HEAD_FACES = Object.freeze({
  idle: ['#..#', '....'],
  thinking: ['.#.#', '....'],
  working: ['....', '#..#'],
  waiting: ['#..#', '#..#'],
  done: ['#..#', '.##.'],
  error: ['.##.', '#..#'],
  queued: ['....', '.##.'],
  stopped: ['....', '####'],
});

function faceDots(rows, left, top) {
  const points = [];
  rows.forEach((line, dy) => [...line].forEach((mark, dx) => {
    if (mark === '#') points.push([left + dx, top + dy]);
  }));
  return points;
}

/** The light on the antenna says the state at a glance; the same colours as the state chips. */
export const COMPANION_LIGHTS = Object.freeze({
  idle: '#C4B5FD', thinking: '#6C9BFF', working: '#2563EB', waiting: '#F5B83D',
  done: '#12A676', error: '#E5484D', queued: '#A9A4BD', stopped: '#A9A4BD',
});

const COMPANION_PALETTE = Object.freeze({ k: OUTLINE, b: '#7C3AED', B: '#5B21B6', l: '#C4B5FD', f: '#F4F2FA', e: OUTLINE });

/**
 * The companion's sprite for a state.
 * @param {'companion'|'teammate'|'mini'} variant
 * @returns {{size: number, body: Array, face: Array, light: {fill: string, d: string}}}
 */
export function companionSprite(variant, state) {
  const big = variant === 'companion';
  const size = big ? 16 : 8;
  const body = gridFromRows(big ? COMPANION_BODY : COMPANION_HEAD, size);
  const face = blankGrid(size);
  const faces = big ? COMPANION_FACES : HEAD_FACES;
  // Own names only, so an odd state ("constructor") rests like any unknown one.
  const known = typeof state === 'string' && Object.hasOwn(faces, state) ? state : 'idle';
  dots(face, 'e', faceDots(faces[known], big ? 4 : 2, big ? 5 : 3));
  const lightGrid = blankGrid(size);
  if (big) dots(lightGrid, 'a', [[7, 0], [8, 0], [7, 1], [8, 1]]);
  else dots(lightGrid, 'a', [[3, 0], [4, 0]]);
  const light = gridPaths(lightGrid, { a: COMPANION_LIGHTS[known] })[0];
  return {
    size,
    body: gridPaths(body, COMPANION_PALETTE),
    face: gridPaths(face, COMPANION_PALETTE),
    light: { fill: light.fill, d: light.d },
  };
}

/* ---------------------------------------------------------------- */
/* Product marks                                                     */
/* ---------------------------------------------------------------- */

const MARKS = Object.freeze({
  // ScaleMax Code: a little terminal with a prompt.
  coding: {
    rows: [
      '............',
      '.kkkkkkkkkk.',
      'kvvvvvvvvvvk',
      'kvwvwvvvvvvk',
      'kkkkkkkkkkkk',
      'kddddddddddk',
      'kdgddddddddk',
      'kddgdddddddk',
      'kdgddwwwdddk',
      'kddddddddddk',
      '.kkkkkkkkkk.',
      '............',
    ],
    palette: { k: OUTLINE, v: '#7C3AED', w: '#FFFFFF', d: '#2A2542', g: '#5AD6A6' },
  },
  // ScaleMax Cowork: a briefcase.
  working: {
    rows: [
      '............',
      '....kkkk....',
      '...kk..kk...',
      '.kkkkkkkkkk.',
      'kttttttttttk',
      'kttttttttTTk',
      'kkkkkyykkkkk',
      'kttttyytttTk',
      'kttttttttTTk',
      'kTTTTTTTTTTk',
      '.kkkkkkkkkk.',
      '............',
    ],
    palette: { k: OUTLINE, t: '#14B8A6', T: '#0D8F84', y: '#FFC531' },
  },
});

/** The marks' outline on a dark surface, where the ink outline would not show (src/theme.css). */
export const MARK_OUTLINE_ON_DARK = '#6A6399';

/** A product's mark ('coding' or 'working') as { size, paths }, or null for another id. */
export function productMark(id) {
  // Own names only: an id read from saved task data could be "constructor".
  const mark = typeof id === 'string' && Object.hasOwn(MARKS, id) ? MARKS[id] : null;
  if (!mark) return null;
  return { size: mark.rows.length, paths: gridPaths(gridFromRows(mark.rows), mark.palette) };
}

/**
 * A product's mark as a CSS `url("data:image/svg+xml,...")` value, for places a style sheet draws
 * it (the task rows of the rail, src/theme.css --mark-working / --mark-coding; the dark theme
 * passes MARK_OUTLINE_ON_DARK as `outline`). The style sheet holds the text this returns;
 * test/pixel-characters.test.mjs keeps the two the same.
 */
export function productMarkCssUrl(id, { outline = OUTLINE } = {}) {
  const mark = productMark(id);
  if (!mark) return '';
  const paths = mark.paths.map((item) => `<path fill='${item.fill === OUTLINE ? outline : item.fill}' d='${item.d}'/>`).join('');
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${mark.size} ${mark.size}' shape-rendering='crispEdges'>${paths}</svg>`;
  return `url("data:image/svg+xml,${svg.replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E')}")`;
}

/* ---------------------------------------------------------------- */
/* Drawing                                                           */
/* ---------------------------------------------------------------- */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** <path> nodes for a list of { fill, d }, in order. */
export function pathNodes(paths, doc = globalThis.document) {
  return paths.map((item) => {
    const node = doc.createElementNS(SVG_NS, 'path');
    node.setAttribute('d', item.d);
    node.setAttribute('fill', item.fill);
    return node;
  });
}

/**
 * A decorative pixel-art <svg>: `groups` are { className, paths } drawn back to front.
 * @returns {SVGSVGElement}
 */
export function pixelSvg({ view, size, className = '', groups = [], background = null }, doc = globalThis.document) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${view} ${view}`);
  if (size) {
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
  }
  svg.setAttribute('class', `pixel-art ${className}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('shape-rendering', 'crispEdges');
  if (background) {
    const tile = doc.createElementNS(SVG_NS, 'rect');
    for (const [name, value] of Object.entries(background)) tile.setAttribute(name, String(value));
    svg.appendChild(tile);
  }
  for (const group of groups) {
    const node = doc.createElementNS(SVG_NS, 'g');
    if (group.className) node.setAttribute('class', group.className);
    for (const path of pathNodes(group.paths, doc)) node.appendChild(path);
    svg.appendChild(node);
  }
  return svg;
}

/** A product's mark as an <svg>, or null. */
export function renderProductMark(id, { size = 0 } = {}, doc = globalThis.document) {
  const mark = productMark(id);
  if (!mark) return null;
  return pixelSvg({ view: mark.size, size, className: `product-mark product-mark--${id}`, groups: [{ className: '', paths: mark.paths }] }, doc);
}
