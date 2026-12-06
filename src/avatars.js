/**
 * ScaleMax expert avatars: pixel-art portraits.
 *
 * Every expert is a little 16x16 character: a face, hair, clothes in the expert's colour and
 * the tool of their trade (headphones, a beret, a hard hat, a shield...). The drawing itself
 * lives in pixel-characters.mjs; this module picks who each expert is (the eight built-in ones
 * are fixed characters, a custom expert is made up from its seed, colour and accessory) and
 * turns that into an inline <svg> with createElementNS and setAttribute only.
 *
 * avatarSpec() returns plain data so the look can be tested without a DOM. Layers, back to
 * front: .avatar-tile (soft tile in the expert's colour), .avatar-back, .avatar-bust,
 * .avatar-face, .avatar-eyes (blinks; experts.css), .avatar-hair, .avatar-wear.
 */

import {
  PORTRAIT_SIZE, SKIN_TONES, HAIR_COLORS, HAIR_STYLES, TORSO_STYLES, MOUTH_STYLES, portraitLayers, pixelSvg,
} from './pixel-characters.mjs';

const BLINK_SECONDS = 5.2; // avatar-blink duration in experts.css

/** Avatar style presets for the custom-expert form: { id, label, accessory }. */
export const AVATAR_STYLES = Object.freeze([
  { id: 'plain', label: 'Plain', accessory: null },
  { id: 'headphones', label: 'Headphones', accessory: 'headphones' },
  { id: 'beret', label: 'Beret', accessory: 'beret' },
  { id: 'glasses', label: 'Glasses', accessory: 'glasses' },
  { id: 'megaphone', label: 'Megaphone', accessory: 'megaphone' },
  { id: 'hardhat', label: 'Hard hat', accessory: 'hardhat' },
  { id: 'pencil', label: 'Pencil', accessory: 'pencil' },
  { id: 'shield', label: 'Shield', accessory: 'shield' },
  { id: 'clipboard', label: 'Clipboard', accessory: 'clipboard' },
].map(Object.freeze));

export { AVATAR_STYLES as AVATAR_ACCESSORY_PRESETS };

/** Clothes colour presets for custom experts. */
export const AVATAR_COLORS = Object.freeze([
  '#3b82f6', '#8b5cf6', '#06b6d4', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#64748b',
]);

/** Accepted avatarAccessory values, same list and order as custom-catalog.js. */
export const ACCESSORY_IDS = Object.freeze([
  ...AVATAR_STYLES.filter((style) => style.accessory).map((style) => style.accessory), null,
]);

const ACCESSORIES = new Set(ACCESSORY_IDS.filter(Boolean));

// The eight built-in experts. skin and hair are indexes into SKIN_TONES and HAIR_COLORS; `base`
// is the clothes colour, `accent` the colour of their tool, `tile` the tile behind them.
const BUILT_IN = new Map([
  ['full-stack-developer', {
    base: '#6d28d9', accent: '#22d3ee', tile: '#7c3aed', skin: 1, hair: 1, hairStyle: 'spiky', torso: 'hoodie', mouth: 'grin', accessory: 'headphones',
  }],
  ['ui-ux-designer', {
    base: '#1f2937', accent: '#f43f5e', tile: '#f43f5e', skin: 0, hair: 5, hairStyle: 'bob', torso: 'turtleneck', mouth: 'smile', accessory: 'beret',
  }],
  ['data-analyst', {
    base: '#0ea5e9', accent: '#0369a1', tile: '#0ea5e9', skin: 6, hair: 0, hairStyle: 'curly', torso: 'collar', mouth: 'grin', accessory: 'glasses',
  }],
  ['growth-marketer', {
    base: '#f59e0b', accent: '#ef4444', tile: '#f59e0b', skin: 2, hair: 2, hairStyle: 'ponytail', torso: 'vneck', mouth: 'grin', accessory: 'megaphone',
  }],
  ['devops-engineer', {
    base: '#10b981', accent: '#facc15', tile: '#10b981', skin: 5, hair: 0, hairStyle: 'buzz', torso: 'crew', mouth: 'smile', accessory: 'hardhat',
  }],
  ['copywriter', {
    base: '#14b8a6', accent: '#facc15', tile: '#14b8a6', skin: 3, hair: 6, hairStyle: 'bun', torso: 'turtleneck', mouth: 'smile', accessory: 'pencil',
  }],
  ['security-auditor', {
    base: '#334155', accent: '#22d3ee', tile: '#22d3ee', skin: 4, hair: 0, hairStyle: 'short', torso: 'hoodie', mouth: 'smile', accessory: 'shield', hood: true, visor: true,
  }],
  ['product-manager', {
    base: '#e11d8f', accent: '#facc15', tile: '#e11d8f', skin: 1, hair: 4, hairStyle: 'long', torso: 'collar', mouth: 'grin', accessory: 'clipboard',
  }],
]);
const BUILT_IN_IDS = [...BUILT_IN.keys()];

/* ---------------------------------------------------------------- */
/* Seeds and colours                                                 */
/* ---------------------------------------------------------------- */

/** FNV-1a with a final avalanche so every bit slice is well mixed. */
function hashSeed(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Parses #rgb, #rgba, #rrggbb or #rrggbbaa (alpha ignored) into [r, g, b]. */
function parseHex(value) {
  if (typeof value !== 'string') return null;
  const match = /^#([0-9a-f]{3,8})$/i.exec(value.trim());
  if (!match || match[1].length === 5 || match[1].length === 7) return null;
  const digits = match[1].length <= 4 ? match[1].slice(0, 3).replace(/./g, '$&$&') : match[1].slice(0, 6);
  const n = Number.parseInt(digits, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex(rgb) {
  return `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;
}

function hslToHex(hue, saturation, lightness) {
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n) => {
    const k = (n + hue / 30) % 12;
    return 255 * (lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return toHex([channel(0), channel(8), channel(4)]);
}

function hueOf(hex) {
  const [r, g, b] = parseHex(hex);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

/** The colour of a made-up expert's tool: across the wheel from the clothes, so it stands out. */
function popOf(base) {
  return hslToHex((hueOf(base) + 150) % 360, 0.78, 0.58);
}

/* ---------------------------------------------------------------- */
/* Traits                                                            */
/* ---------------------------------------------------------------- */

const round1 = (n) => Math.round(n * 10) / 10;

function builtInTraits(id) {
  const preset = BUILT_IN.get(id);
  const index = BUILT_IN_IDS.indexOf(id);
  return {
    ...preset,
    key: id,
    skin: SKIN_TONES[preset.skin],
    hair: HAIR_COLORS[preset.hair],
    hood: Boolean(preset.hood),
    visor: Boolean(preset.visor),
    blinkDelay: round1((index * 2.3) % BLINK_SECONDS),
  };
}

/** Custom configs and unknown seeds: every trait comes from the seed hash. */
function seededTraits(seedOrConfig) {
  const isConfig = seedOrConfig !== null && typeof seedOrConfig === 'object' && !Array.isArray(seedOrConfig);
  const raw = isConfig ? seedOrConfig.seed : seedOrConfig;
  let seed = 'expert';
  if (typeof raw === 'string' && raw) seed = raw.slice(0, 256);
  else if (typeof raw === 'number' && Number.isFinite(raw)) seed = String(raw);
  const h = hashSeed(seed);
  const parsed = isConfig ? parseHex(seedOrConfig.base) : null;
  const base = parsed ? toHex(parsed) : hslToHex(h % 360, 0.62, 0.55);
  const accessory = isConfig && ACCESSORIES.has(seedOrConfig.accessory) ? seedOrConfig.accessory : null;
  return {
    key: isConfig ? `custom-${h.toString(36)}-${base.slice(1)}-${accessory || 'plain'}` : `seed-${h.toString(36)}`,
    base,
    accent: popOf(base),
    tile: base,
    skin: SKIN_TONES[(h >>> 8) % SKIN_TONES.length],
    hair: HAIR_COLORS[(h >>> 11) % HAIR_COLORS.length],
    hairStyle: HAIR_STYLES[(h >>> 14) % HAIR_STYLES.length],
    torso: TORSO_STYLES[(h >>> 17) % TORSO_STYLES.length],
    mouth: MOUTH_STYLES[(h >>> 20) & 1],
    accessory,
    hood: false,
    visor: false,
    blinkDelay: ((h >>> 21) % 52) / 10,
  };
}

function resolveTraits(seedOrConfig) {
  try {
    if (typeof seedOrConfig === 'string' && BUILT_IN.has(seedOrConfig)) return builtInTraits(seedOrConfig);
    return seededTraits(seedOrConfig);
  } catch {
    // Hostile input such as throwing getters or revoked proxies.
    return seededTraits(undefined);
  }
}

/* ---------------------------------------------------------------- */
/* Public API                                                        */
/* ---------------------------------------------------------------- */

/**
 * Describes an avatar as plain data; no DOM needed.
 * @param {string|{seed?: string, base?: string|null, accessory?: string|null}} seedOrConfig
 *   A built-in expert id, any seed string, or a custom-expert config. Anything
 *   else falls back to a default character.
 * @returns {{key: string, base: string, accent: string, tile: string, skin: string,
 *   hair: string, hairStyle: string, torso: string, mouth: string, accessory: string|null,
 *   hood: boolean, visor: boolean, blinkDelay: number, size: number,
 *   layers: Array<{name: string, className: string, paths: Array<{key: string, fill: string, d: string, squares: number}>}>}}
 */
export function avatarSpec(seedOrConfig) {
  const traits = resolveTraits(seedOrConfig);
  return {
    key: traits.key,
    base: traits.base,
    accent: traits.accent,
    tile: traits.tile,
    skin: traits.skin,
    hair: traits.hair,
    hairStyle: traits.hairStyle,
    torso: traits.torso,
    mouth: traits.mouth,
    accessory: traits.accessory,
    hood: traits.hood,
    visor: traits.visor,
    blinkDelay: traits.blinkDelay,
    size: PORTRAIT_SIZE,
    layers: portraitLayers(traits),
  };
}

function pixelSize(options) {
  let raw;
  try {
    raw = options?.size;
  } catch {
    raw = undefined;
  }
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : 32;
  return Number.isFinite(n) && n > 0 ? Math.min(512, Math.max(8, Math.round(n))) : 32;
}

/**
 * Renders an expert avatar as a decorative inline SVG element.
 * Signature: renderAvatar(seedOrConfig, { size = 32 } = {}); a null or odd
 * options value also falls back to 32px instead of throwing.
 * @param {string|{seed?: string, base?: string|null, accessory?: string|null}} seedOrConfig
 * @param {{size?: number}} [options] Rendered width and height in px.
 * @returns {SVGSVGElement}
 */
export function renderAvatar(seedOrConfig, options = {}) {
  const spec = avatarSpec(seedOrConfig);
  const svg = pixelSvg({
    view: spec.size,
    size: pixelSize(options),
    className: 'expert-avatar-svg',
    background: { class: 'avatar-tile', x: 0, y: 0, width: spec.size, height: spec.size, rx: 3, fill: spec.tile },
    groups: spec.layers,
  });
  // A negative delay starts each character mid-cycle, so a wall of experts does not blink as one.
  svg.style.setProperty('--blink-delay', `${-spec.blinkDelay}s`);
  return svg;
}
