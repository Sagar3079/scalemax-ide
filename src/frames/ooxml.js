/**
 * What Excel and PowerPoint files have in common: a ZIP of XML parts that point at each other, and
 * the colours of a theme. Parts are read with the browser's own XML parser and only ever looked at;
 * nothing in a file becomes markup or code here.
 */
import { ViewError } from './document.js';
import { JSZip } from './vendor/office.js';

const MAX_UNPACKED = 400 * 1024 * 1024;
const MAX_PART = 120 * 1024 * 1024;

/** A file that unpacks to far more than it is (made to fill the memory) is not opened. */
export function checkSizes(zip) {
  let total = 0;
  for (const entry of Object.values(zip.files)) {
    const size = entry._data?.uncompressedSize || 0;
    total += size;
    if (size > MAX_PART || total > MAX_UNPACKED) throw new ViewError('This file is too big to show here. Open it in its own app.');
  }
}

// ---- XML ------------------------------------------------------------------------------------
export const kids = (node, name) => (node ? [...node.children].filter((child) => !name || child.localName === name) : []);
export const kid = (node, name) => { for (const child of node?.children || []) if (child.localName === name) return child; return null; };
/** kid(kid(node, 'a'), 'b') … */
export const under = (node, ...names) => names.reduce((at, name) => kid(at, name), node);
export const attr = (node, name) => node?.getAttribute?.(name) ?? null;
export const num = (node, name, fallback = 0) => { const value = Number.parseFloat(attr(node, name)); return Number.isFinite(value) ? value : fallback; };
export const yes = (value) => value === '1' || value === 'true' || value === 'on';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const relation = (node, name = 'id') => node?.getAttributeNS(RELATIONS, name) || node?.getAttribute(`r:${name}`) || '';
/** Children, with "use this one if you know how, else that one" already decided. */
export function choices(node) {
  return kids(node).flatMap((child) => {
    if (child.localName !== 'AlternateContent') return [child];
    const picked = kid(child, 'Fallback') || kid(child, 'Choice');
    return picked && picked.children.length ? choices(picked) : choices(kid(child, 'Choice'));
  });
}

// ---- The package ----------------------------------------------------------------------------
const PICTURES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' };

export async function openPackage(bytes, what) {
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new ViewError(`${what} is damaged or locked with a password, so it cannot be shown here.`);
  }
  checkSizes(zip);
  const parts = new Map();
  const pictures = new Map();
  const names = new Map(Object.keys(zip.files).map((name) => [name.toLowerCase(), name]));
  const find = (path) => zip.file(names.get(String(path).toLowerCase()) || path);

  /** The XML of a part (its root element), or null. */
  async function xml(path) {
    if (!path) return null;
    if (!parts.has(path)) {
      parts.set(path, (async () => {
        const entry = find(path);
        if (!entry) return null;
        const parsed = new DOMParser().parseFromString(await entry.async('text'), 'application/xml');
        return parsed.querySelector('parsererror') ? null : parsed.documentElement;
      })());
    }
    return parts.get(path);
  }
  /** What a part points at: id → { target, type, outside }. (Not "x://…" below: on Windows that is drive X.) */
  async function relations(path) {
    const at = path.lastIndexOf('/');
    const root = await xml(`${path.slice(0, at + 1)}_rels/${path.slice(at + 1)}.rels`);
    const result = new Map();
    for (const item of kids(root, 'Relationship')) {
      const target = attr(item, 'Target') || '';
      const outside = attr(item, 'TargetMode') === 'External';
      const full = outside ? target : decodeURI(new URL(target, `https://package.invalid/${path}`).pathname.slice(1));
      result.set(attr(item, 'Id'), { target: full, type: (attr(item, 'Type') || '').split('/').pop(), outside });
    }
    result.of = (type) => [...result.values()].find((item) => item.type === type)?.target || '';
    result.all = (type) => [...result.values()].filter((item) => item.type === type).map((item) => item.target);
    return result;
  }
  /** A picture as an address an <img> can show, or '' for a kind the browser cannot. */
  async function picture(path) {
    if (!pictures.has(path)) {
      pictures.set(path, (async () => {
        const type = PICTURES[/\.(\w+)$/.exec(path || '')?.[1].toLowerCase()];
        const entry = type ? find(path) : null;
        return entry ? URL.createObjectURL(new Blob([await entry.async('arraybuffer')], { type })) : '';
      })());
    }
    return pictures.get(path);
  }
  const root = (await relations('')).of('officeDocument');
  return { xml, relations, picture, root };
}

// ---- Colours --------------------------------------------------------------------------------
const PRESETS = { black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00', gray: '808080', grey: '808080', orange: 'ffa500', purple: '800080', cyan: '00ffff', magenta: 'ff00ff', navy: '000080', teal: '008080', silver: 'c0c0c0', maroon: '800000', lightgray: 'd3d3d3', darkgray: 'a9a9a9' };

export const parseHex = (hex) => [0, 2, 4].map((at) => Number.parseInt(String(hex).slice(at, at + 2), 16) || 0);
export const toHex = (rgb) => `#${rgb.map((value) => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, '0')).join('')}`;
export function toHsl([r, g, b]) {
  const [red, green, blue] = [r / 255, g / 255, b / 255];
  const most = Math.max(red, green, blue);
  const least = Math.min(red, green, blue);
  const light = (most + least) / 2;
  const spread = most - least;
  if (!spread) return [0, 0, light];
  const sat = spread / (1 - Math.abs(2 * light - 1));
  const hue = most === red ? ((green - blue) / spread + 6) % 6 : most === green ? (blue - red) / spread + 2 : (red - green) / spread + 4;
  return [hue / 6, sat, light];
}
export function fromHsl([hue, sat, light]) {
  const clear = (value) => Math.min(1, Math.max(0, value));
  const s = clear(sat);
  const l = clear(light);
  const part = (n) => {
    const k = (n + hue * 12) % 12;
    return (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return [part(0), part(8), part(4)];
}

/** The colours and fonts of a theme part: { colours: { accent1: 'hex' … }, major, minor, root }. */
export function readTheme(root) {
  const elements = kid(root, 'themeElements');
  const colours = {};
  for (const item of kids(kid(elements, 'clrScheme'))) {
    const value = item.firstElementChild;
    colours[item.localName] = attr(value, 'lastClr') || attr(value, 'val') || '000000';
  }
  const font = (which) => attr(under(elements, 'fontScheme', which, 'latin'), 'typeface') || '';
  return { colours, major: font('majorFont'), minor: font('minorFont'), format: kid(elements, 'fmtScheme') };
}

/**
 * A DrawingML colour (a:solidFill's child and the like) as CSS, or ''. `scheme(name)`: the hex of a
 * theme colour; `placeholder`: what "phClr" stands for.
 */
export function colourOf(holder, scheme, placeholder = '') {
  const node = holder && /Clr$/.test(holder.localName) ? holder : kids(holder).find((child) => /Clr$/.test(child.localName));
  if (!node) return '';
  let rgb;
  let alpha = 1;
  const value = attr(node, 'val') || '';
  if (node.localName === 'srgbClr') rgb = parseHex(value);
  else if (node.localName === 'sysClr') rgb = parseHex(attr(node, 'lastClr') || (value === 'window' ? 'ffffff' : '000000'));
  else if (node.localName === 'prstClr') rgb = parseHex(PRESETS[value.toLowerCase()] || '808080');
  else if (node.localName === 'hslClr') rgb = fromHsl([num(node, 'hue') / 21600000, num(node, 'sat') / 100000, num(node, 'lum') / 100000]);
  else if (node.localName === 'scrgbClr') rgb = ['r', 'g', 'b'].map((name) => (num(node, name) / 100000) * 255);
  else if (node.localName === 'schemeClr') {
    if (value === 'phClr') {
      const match = /^#([0-9a-f]{6})/i.exec(placeholder);
      rgb = match ? parseHex(match[1]) : null;
    } else rgb = scheme(value) ? parseHex(scheme(value)) : null;
  }
  if (!rgb) return '';
  for (const change of kids(node)) {
    const by = num(change, 'val') / 100000;
    const hsl = () => toHsl(rgb);
    if (change.localName === 'lumMod') { const [h, s, l] = hsl(); rgb = fromHsl([h, s, l * by]); }
    else if (change.localName === 'lumOff') { const [h, s, l] = hsl(); rgb = fromHsl([h, s, l + by]); }
    else if (change.localName === 'satMod') { const [h, s, l] = hsl(); rgb = fromHsl([h, s * by, l]); }
    else if (change.localName === 'shade') rgb = rgb.map((part) => part * by);
    else if (change.localName === 'tint') rgb = rgb.map((part) => part * by + 255 * (1 - by));
    else if (change.localName === 'alpha') alpha = by;
    else if (change.localName === 'gray') { const grey = rgb[0] * 0.3 + rgb[1] * 0.59 + rgb[2] * 0.11; rgb = [grey, grey, grey]; }
    else if (change.localName === 'inv') rgb = rgb.map((part) => 255 - part);
  }
  return toHex(rgb) + (alpha < 1 ? Math.round(alpha * 255).toString(16).padStart(2, '0') : '');
}
