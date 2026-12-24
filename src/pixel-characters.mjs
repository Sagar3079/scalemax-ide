/**
 * ScaleMax pixel art: the companion's head and the mark of ScaleMax Code.
 *
 * Everything here is original, drawn for this app on small grids (8x8 and 12x12), and pure: grids of one-letter colour keys in, plain data out. Nothing is
 * downloaded and no image file is used, so it stays inside the window's content policy. A grid
 * becomes one SVG path per colour (runs of squares on each row), which stays crisp at any size
 * (base.css .pixel-art).
 */

/** An empty grid: rows of '.', where '.' means nothing is drawn. */
export function blankGrid(size = 16) {
  return Array.from({ length: size }, () => Array.from({ length: size }, () => '.'));
}

/** A grid from rows of text (one letter per square). Short rows are padded with '.'. */
export function gridFromRows(rows, size = rows.length) {
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => rows[y]?.[x] || '.'));
}

function put(grid, x, y, key) {
  if (y >= 0 && y < grid.length && x >= 0 && x < grid[y].length) grid[y][x] = key;
}

function dots(grid, key, points) {
  for (const [x, y] of points) put(grid, x, y, key);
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

const OUTLINE = '#1B1830';

/* ---------------------------------------------------------------- */
/* The companion                                                     */
/* ---------------------------------------------------------------- */

// The companion is a small violet robot with a screen for a face. Only its head is drawn, on 8x8.
const HEAD = [
  '........',
  '.kkkkkk.',
  'kbbbbbbk',
  'kbffffbk',
  'kbffffbk',
  'kbbbbbbk',
  '.kkkkkk.',
  '........',
];
const HEAD_PALETTE = Object.freeze({ k: OUTLINE, b: '#5B21B6', f: '#F4F2FA' });

/** The companion's head: { size, body, face, light }, each a list of paths. */
export function companionHead() {
  const face = blankGrid(8);
  dots(face, 'e', [[2, 3], [5, 3]]);
  const light = blankGrid(8);
  dots(light, 'a', [[3, 0], [4, 0]]);
  return {
    size: 8,
    body: gridPaths(gridFromRows(HEAD), HEAD_PALETTE),
    face: gridPaths(face, { e: OUTLINE }),
    light: gridPaths(light, { a: '#A78BFA' }),
  };
}

/* ---------------------------------------------------------------- */
/* The mark                                                          */
/* ---------------------------------------------------------------- */

// ScaleMax Code: a little terminal with a prompt.
const MARK = Object.freeze({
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
  palette: { k: OUTLINE, v: '#5B21B6', w: '#FFFFFF', d: '#2A2542', g: '#5AD6A6' },
});

/** The mark as { size, paths }. */
export function productMark() {
  return { size: MARK.rows.length, paths: gridPaths(gridFromRows(MARK.rows), MARK.palette) };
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

/** The mark as an <svg>. */
export function renderProductMark({ size = 0 } = {}, doc = globalThis.document) {
  const mark = productMark();
  return pixelSvg({ view: mark.size, size, className: 'product-mark', groups: [{ className: '', paths: mark.paths }] }, doc);
}
