/**
 * The shapes PowerPoint knows by name, and the ones a file draws itself, as SVG paths. A name that is
 * not here is a rectangle, so its words and colours are still where they belong.
 */
import { attr, kid, kids, num } from './ooxml.js';

const n = (value) => Number(value.toFixed(2));
const poly = (points) => `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}Z`;

// A box whose corners (top left, then clockwise) are rounded (> 0) or cut (< 0).
function corners(w, h, sizes) {
  const [a, b, c, d] = sizes.map((size) => Math.sign(size) * Math.min(Math.abs(size), w / 2, h / 2));
  const corner = (size, x, y) => (size > 0 ? `A${n(size)} ${n(size)} 0 0 1 ${n(x)} ${n(y)}` : `L${n(x)} ${n(y)}`);
  const [p, q, r, s] = [a, b, c, d].map(Math.abs);
  return `M${n(p)} 0L${n(w - q)} 0${corner(b, w, q)}L${n(w)} ${n(h - r)}${corner(c, w - r, h)}L${n(s)} ${n(h)}${corner(d, 0, h - s)}L0 ${n(p)}${corner(a, p, 0)}Z`;
}
const ellipse = (w, h, x = 0, y = 0, back = 0) => `M${n(x)} ${n(y + h / 2)}A${n(w / 2)} ${n(h / 2)} 0 1 ${1 - back} ${n(x + w)} ${n(y + h / 2)}A${n(w / 2)} ${n(h / 2)} 0 1 ${1 - back} ${n(x)} ${n(y + h / 2)}Z`;
// Points around the middle: outer and inner by turns.
function star(w, h, count, inner) {
  return poly(Array.from({ length: count * 2 }, (_, index) => {
    const turn = (index * Math.PI) / count - Math.PI / 2;
    const size = index % 2 ? inner : 1;
    return [w / 2 + (Math.cos(turn) * w * size) / 2, h / 2 + (Math.sin(turn) * h * size) / 2];
  }));
}
function regular(w, h, count, from = -Math.PI / 2) {
  return poly(Array.from({ length: count }, (_, index) => [w / 2 + (Math.cos(from + (index * 2 * Math.PI) / count) * w) / 2, h / 2 + (Math.sin(from + (index * 2 * Math.PI) / count) * h) / 2]));
}
// From one angle to another along an ellipse (angles as the file has them: 60000 to a degree, clockwise).
function sweep(w, h, from, to, scale = 1) {
  const [a, b] = [from, to].map((value) => (value / 60000) * (Math.PI / 180));
  const turn = ((b - a) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) || 2 * Math.PI - 0.0001;
  const at = (angle) => [w / 2 + (Math.cos(angle) * w * scale) / 2, h / 2 + (Math.sin(angle) * h * scale) / 2];
  return { start: at(a), end: at(a + turn), big: turn > Math.PI ? 1 : 0, rx: (w * scale) / 2, ry: (h * scale) / 2 };
}
const spot = ([x, y]) => `${n(x)} ${n(y)}`;

/**
 * The path of a named shape `w` × `h` big. `adjust(name, usual)`: a number the file changes it by.
 * @returns {{ d: string, open?: boolean } | object[]} `open`: a line, never filled.
 */
export function preset(name, w, h, adjust) {
  const s = Math.min(w, h);
  const a = (key, usual) => adjust(key, usual) / 100000;
  const arrow = (length, thick) => {
    const shaft = (thick * (1 - Math.min(1, a('adj1', 50000)))) / 2;
    const head = Math.min(length, Math.min(length, thick) * a('adj2', 50000));
    return [[0, shaft], [length - head, shaft], [length - head, 0], [length, thick / 2], [length - head, thick], [length - head, thick - shaft], [0, thick - shaft]];
  };
  const callout = (box) => {
    const x = w * (0.5 + a('adj1', -20833));
    const y = h * (0.5 + a('adj2', 62500));
    const upright = Math.abs(y - h / 2) / h >= Math.abs(x - w / 2) / w;
    const edge = upright ? [[w * (x < w / 2 ? 0.17 : 0.58), y > h / 2 ? h : 0], [w * (x < w / 2 ? 0.42 : 0.83), y > h / 2 ? h : 0]] : [[x > w / 2 ? w : 0, h * (y < h / 2 ? 0.17 : 0.58)], [x > w / 2 ? w : 0, h * (y < h / 2 ? 0.42 : 0.83)]];
    return `${box}${poly([edge[0], [x, y], edge[1]])}`;
  };
  switch (name) {
    case 'line': case 'straightConnector1': return { d: `M0 0L${n(w)} ${n(h)}`, open: true };
    case 'bentConnector2': return { d: `M0 0H${n(w)}V${n(h)}`, open: true };
    case 'bentConnector3': case 'bentConnector4': case 'bentConnector5': return { d: `M0 0H${n(w * a('adj1', 50000))}V${n(h)}H${n(w)}`, open: true };
    case 'curvedConnector2': return { d: `M0 0C${n(w / 2)} 0 ${n(w)} ${n(h / 2)} ${n(w)} ${n(h)}`, open: true };
    case 'curvedConnector3': case 'curvedConnector4': case 'curvedConnector5': { const m = n(w * a('adj1', 50000)); return { d: `M0 0C${m} 0 ${m} ${n(h)} ${n(w)} ${n(h)}`, open: true }; }
    case 'ellipse': case 'flowChartConnector': return { d: ellipse(w, h) };
    case 'roundRect': case 'flowChartAlternateProcess': { const r = s * Math.min(0.5, a('adj', 16667)); return { d: corners(w, h, [r, r, r, r]) }; }
    case 'flowChartTerminator': return { d: corners(w, h, [s / 2, s / 2, s / 2, s / 2]) };
    case 'round1Rect': return { d: corners(w, h, [0, s * a('adj', 16667), 0, 0]) };
    case 'round2SameRect': { const top = s * a('adj1', 16667); const low = s * a('adj2', 0); return { d: corners(w, h, [top, top, low, low]) }; }
    case 'round2DiagRect': { const one = s * a('adj1', 16667); const two = s * a('adj2', 0); return { d: corners(w, h, [one, two, one, two]) }; }
    case 'snip1Rect': return { d: corners(w, h, [0, -s * a('adj', 16667), 0, 0]) };
    case 'snip2SameRect': { const top = -s * a('adj1', 16667); const low = -s * a('adj2', 0); return { d: corners(w, h, [top, top, low, low]) }; }
    case 'snip2DiagRect': { const one = -s * a('adj1', 0); const two = -s * a('adj2', 16667); return { d: corners(w, h, [one, two, one, two]) }; }
    case 'snipRoundRect': return { d: corners(w, h, [s * a('adj1', 16667), -s * a('adj2', 16667), 0, 0]) };
    case 'triangle': case 'flowChartExtract': { const top = w * a('adj', 50000); return { d: poly([[top, 0], [w, h], [0, h]]) }; }
    case 'flowChartMerge': return { d: poly([[0, 0], [w, 0], [w / 2, h]]) };
    case 'rtTriangle': return { d: poly([[0, 0], [w, h], [0, h]]) };
    case 'diamond': case 'flowChartDecision': return { d: poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]) };
    case 'parallelogram': { const x = Math.min(w, s * a('adj', 25000)); return { d: poly([[x, 0], [w, 0], [w - x, h], [0, h]]) }; }
    case 'flowChartInputOutput': return { d: poly([[w / 5, 0], [w, 0], [w * 0.8, h], [0, h]]) };
    case 'trapezoid': { const x = Math.min(w / 2, s * a('adj', 25000)); return { d: poly([[x, 0], [w - x, 0], [w, h], [0, h]]) }; }
    case 'flowChartManualOperation': return { d: poly([[0, 0], [w, 0], [w * 0.8, h], [w * 0.2, h]]) };
    case 'hexagon': { const x = Math.min(w / 2, s * a('adj', 25000)); return { d: poly([[x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h], [0, h / 2]]) }; }
    case 'flowChartPreparation': return { d: poly([[w / 5, 0], [w * 0.8, 0], [w, h / 2], [w * 0.8, h], [w / 5, h], [0, h / 2]]) };
    case 'pentagon': return { d: regular(w, h, 5) };
    case 'heptagon': return { d: regular(w, h, 7) };
    case 'octagon': { const r = -s * a('adj', 29289); return { d: corners(w, h, [r, r, r, r]) }; }
    case 'decagon': return { d: regular(w, h, 10, 0) };
    case 'dodecagon': return { d: regular(w, h, 12, Math.PI / 12) };
    case 'homePlate': { const x = Math.min(w, s * a('adj', 50000)); return { d: poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h]]) }; }
    case 'chevron': { const x = Math.min(w, s * a('adj', 50000)); return { d: poly([[0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h], [x, h / 2]]) }; }
    case 'rightArrow': case 'notchedRightArrow': case 'stripedRightArrow': return { d: poly(arrow(w, h)) };
    case 'leftArrow': return { d: poly(arrow(w, h).map(([x, y]) => [w - x, y])) };
    case 'downArrow': return { d: poly(arrow(h, w).map(([x, y]) => [y, x])) };
    case 'upArrow': return { d: poly(arrow(h, w).map(([x, y]) => [y, h - x])) };
    case 'leftRightArrow': case 'upDownArrow': {
      const [length, thick] = name === 'leftRightArrow' ? [w, h] : [h, w];
      const shaft = (thick * (1 - a('adj1', 50000))) / 2;
      const head = Math.min(length / 2, Math.min(w, h) * a('adj2', 50000));
      const points = [[0, thick / 2], [head, 0], [head, shaft], [length - head, shaft], [length - head, 0], [length, thick / 2], [length - head, thick], [length - head, thick - shaft], [head, thick - shaft], [head, thick]];
      return { d: poly(name === 'leftRightArrow' ? points : points.map(([x, y]) => [y, x])) };
    }
    case 'star4': return { d: star(w, h, 4, a('adj', 12500) * 2) };
    case 'star5': return { d: star(w, h, 5, a('adj', 19098) * 2) };
    case 'star6': return { d: star(w, h, 6, a('adj', 28868) * 2) };
    case 'star7': return { d: star(w, h, 7, a('adj', 34601) * 2) };
    case 'star8': case 'star10': case 'star12': case 'star16': case 'star24': case 'star32': return { d: star(w, h, Number(name.slice(4)), a('adj', 37500) * 2) };
    case 'irregularSeal1': case 'irregularSeal2': return { d: star(w, h, 12, 0.65) };
    case 'sun': return { d: star(w, h, 8, 0.6) };
    case 'plus': case 'mathPlus': { const x = s * (name === 'plus' ? a('adj', 25000) : 0.38); const y = x; return { d: poly([[x, 0], [w - x, 0], [w - x, y], [w, y], [w, h - y], [w - x, h - y], [w - x, h], [x, h], [x, h - y], [0, h - y], [0, y], [x, y]]) }; }
    case 'mathMinus': return { d: poly([[w * 0.13, h * 0.38], [w * 0.87, h * 0.38], [w * 0.87, h * 0.62], [w * 0.13, h * 0.62]]) };
    case 'mathEqual': return { d: `${poly([[w * 0.13, h * 0.2], [w * 0.87, h * 0.2], [w * 0.87, h * 0.43], [w * 0.13, h * 0.43]])}${poly([[w * 0.13, h * 0.57], [w * 0.87, h * 0.57], [w * 0.87, h * 0.8], [w * 0.13, h * 0.8]])}` };
    case 'mathMultiply': { const t = s * 0.16; return { d: poly([[w * 0.2, h * 0.2 + t], [w * 0.2 + t, h * 0.2], [w / 2, h / 2 - t], [w * 0.8 - t, h * 0.2], [w * 0.8, h * 0.2 + t], [w / 2 + t, h / 2], [w * 0.8, h * 0.8 - t], [w * 0.8 - t, h * 0.8], [w / 2, h / 2 + t], [w * 0.2 + t, h * 0.8], [w * 0.2, h * 0.8 - t], [w / 2 - t, h / 2]]) }; }
    case 'corner': { const x = s * a('adj2', 50000); const y = s * a('adj1', 50000); return { d: poly([[0, 0], [x, 0], [x, h - y], [w, h - y], [w, h], [0, h]]) }; }
    case 'halfFrame': { const t = s * a('adj1', 33333); return { d: poly([[0, 0], [w, 0], [w - t, t], [t, t], [t, h - t], [0, h]]) }; }
    case 'frame': { const t = s * a('adj1', 12500); return { d: `M0 0H${n(w)}V${n(h)}H0ZM${n(t)} ${n(t)}V${n(h - t)}H${n(w - t)}V${n(t)}Z` }; }
    case 'donut': { const t = s * a('adj', 25000); return { d: `${ellipse(w, h)}${ellipse(w - 2 * t, h - 2 * t, t, t, 1)}` }; }
    case 'arc': { const p = sweep(w, h, adjust('adj1', 16200000), adjust('adj2', 0)); return { d: `M${spot(p.start)}A${n(p.rx)} ${n(p.ry)} 0 ${p.big} 1 ${spot(p.end)}`, open: true }; }
    case 'pie': case 'pieWedge': case 'chord': { const wedge = name === 'pieWedge'; const p = wedge ? { start: [0, h], end: [w, 0], big: 0, rx: w, ry: h } : sweep(w, h, adjust('adj1', name === 'pie' ? 0 : 2700000), adjust('adj2', 16200000)); return { d: `M${spot(p.start)}A${n(p.rx)} ${n(p.ry)} 0 ${p.big} 1 ${spot(p.end)}${wedge ? `L${n(w)} ${n(h)}` : name === 'pie' ? `L${n(w / 2)} ${n(h / 2)}` : ''}Z` }; }
    case 'blockArc': {
      const [from, to] = [adjust('adj1', 10800000), adjust('adj2', 0)];
      const out = sweep(w, h, from, to);
      const inner = sweep(w, h, from, to, Math.max(0.02, 1 - 2 * a('adj3', 25000)));
      return { d: `M${spot(out.start)}A${n(out.rx)} ${n(out.ry)} 0 ${out.big} 1 ${spot(out.end)}L${spot(inner.end)}A${n(inner.rx)} ${n(inner.ry)} 0 ${inner.big} 0 ${spot(inner.start)}Z` };
    }
    case 'teardrop': return { d: `M0 ${n(h / 2)}A${n(w / 2)} ${n(h / 2)} 0 0 1 ${n(w / 2)} 0L${n(w)} 0L${n(w)} ${n(h / 2)}A${n(w / 2)} ${n(h / 2)} 0 0 1 0 ${n(h / 2)}Z` };
    case 'heart': return { d: `M${n(w / 2)} ${n(h / 4)}C${n(w * 0.71)} ${n(-h / 3)} ${n(w * 1.5)} ${n(h / 4)} ${n(w / 2)} ${n(h)}C${n(-w / 2)} ${n(h / 4)} ${n(w * 0.29)} ${n(-h / 3)} ${n(w / 2)} ${n(h / 4)}Z` };
    case 'cloud': case 'cloudCallout': return { d: `M${n(w * 0.1)} ${n(h * 0.62)}A${n(w * 0.16)} ${n(h * 0.2)} 0 0 1 ${n(w * 0.14)} ${n(h * 0.28)}A${n(w * 0.2)} ${n(h * 0.24)} 0 0 1 ${n(w * 0.48)} ${n(h * 0.12)}A${n(w * 0.17)} ${n(h * 0.2)} 0 0 1 ${n(w * 0.8)} ${n(h * 0.16)}A${n(w * 0.17)} ${n(h * 0.2)} 0 0 1 ${n(w * 0.93)} ${n(h * 0.52)}A${n(w * 0.17)} ${n(h * 0.22)} 0 0 1 ${n(w * 0.75)} ${n(h * 0.86)}A${n(w * 0.22)} ${n(h * 0.22)} 0 0 1 ${n(w * 0.36)} ${n(h * 0.92)}A${n(w * 0.18)} ${n(h * 0.2)} 0 0 1 ${n(w * 0.1)} ${n(h * 0.62)}Z` };
    case 'can': case 'flowChartMagneticDisk': { const e = Math.min(h / 2, (s * a('adj', 25000)) / 2); return [{ d: `M0 ${n(e)}A${n(w / 2)} ${n(e)} 0 0 1 ${n(w)} ${n(e)}V${n(h - e)}A${n(w / 2)} ${n(e)} 0 0 1 0 ${n(h - e)}Z` }, { d: `M0 ${n(e)}A${n(w / 2)} ${n(e)} 0 0 0 ${n(w)} ${n(e)}`, open: true }]; }
    case 'leftBracket': return { d: `M${n(w)} 0Q0 0 0 ${n(Math.min(h / 2, w))}V${n(h - Math.min(h / 2, w))}Q0 ${n(h)} ${n(w)} ${n(h)}`, open: true };
    case 'rightBracket': return { d: `M0 0Q${n(w)} 0 ${n(w)} ${n(Math.min(h / 2, w))}V${n(h - Math.min(h / 2, w))}Q${n(w)} ${n(h)} 0 ${n(h)}`, open: true };
    case 'leftBrace': case 'rightBrace': {
      const x = (value) => n(name === 'leftBrace' ? value : w - value);
      const r = Math.min(h / 4, w / 2);
      const m = h * a('adj2', 50000);
      return { d: `M${x(w)} 0Q${x(w / 2)} 0 ${x(w / 2)} ${n(r)}V${n(m - r)}Q${x(w / 2)} ${n(m)} ${x(0)} ${n(m)}Q${x(w / 2)} ${n(m)} ${x(w / 2)} ${n(m + r)}V${n(h - r)}Q${x(w / 2)} ${n(h)} ${x(w)} ${n(h)}`, open: true };
    }
    case 'wedgeRectCallout': return { d: callout(corners(w, h, [0, 0, 0, 0])) };
    case 'wedgeRoundRectCallout': { const r = s * 0.16667; return { d: callout(corners(w, h, [r, r, r, r])) }; }
    case 'wedgeEllipseCallout': return { d: callout(ellipse(w, h)) };
    case 'flowChartDocument': return { d: `M0 0H${n(w)}V${n(h * 0.83)}C${n(w * 0.6)} ${n(h * 0.75)} ${n(w * 0.5)} ${n(h * 1.1)} 0 ${n(h * 0.93)}Z` };
    case 'flowChartDelay': return { d: `M0 0H${n(w / 2)}A${n(w / 2)} ${n(h / 2)} 0 0 1 ${n(w / 2)} ${n(h)}H0Z` };
    case 'flowChartManualInput': return { d: poly([[0, h / 5], [w, 0], [w, h], [0, h]]) };
    case 'foldedCorner': return { d: poly([[0, 0], [w, 0], [w, h - s / 6], [w - s / 6, h], [0, h]]) };
    default: return { d: `M0 0H${n(w)}V${n(h)}H0Z` };
  }
}

// ---- Shapes a file draws itself -------------------------------------------------------------

// The little formulas such a shape names its measures with.
function guides(node, w, h) {
  const values = new Map(Object.entries({ w, h, l: 0, t: 0, r: w, b: h, hc: w / 2, vc: h / 2, wd2: w / 2, hd2: h / 2, wd4: w / 4, hd4: h / 4, ss: Math.min(w, h), ls: Math.max(w, h), cd2: 10800000, cd4: 5400000, cd8: 2700000, '3cd4': 16200000 }));
  const value = (name) => (values.has(name) ? values.get(name) : Number(name) || 0);
  const angle = (amount) => (amount / 60000) * (Math.PI / 180);
  for (const guide of [...kids(kid(node, 'avLst'), 'gd'), ...kids(kid(node, 'gdLst'), 'gd')].slice(0, 2000)) {
    const [op, ...names] = (attr(guide, 'fmla') || '').trim().split(/\s+/);
    const [x, y, z] = names.map(value);
    const result = {
      val: () => x, '*/': () => (x * y) / (z || 1), '+-': () => x + y - z, '+/': () => (x + y) / (z || 1), '?:': () => (x > 0 ? y : z), abs: () => Math.abs(x), sqrt: () => Math.sqrt(x),
      max: () => Math.max(x, y), min: () => Math.min(x, y), pin: () => Math.min(z, Math.max(x, y)), mod: () => Math.hypot(x, y, z), sin: () => x * Math.sin(angle(y)), cos: () => x * Math.cos(angle(y)), tan: () => x * Math.tan(angle(y)),
      at2: () => (Math.atan2(y, x) * 180 * 60000) / Math.PI, cat2: () => x * Math.cos(Math.atan2(z, y)), sat2: () => x * Math.sin(Math.atan2(z, y)),
    }[op]?.();
    values.set(attr(guide, 'name'), Number.isFinite(result) ? result : 0);
  }
  return value;
}

/** The paths of an a:custGeom: [{ d, open, plain }] (`plain`: filled but not outlined, or the reverse). */
export function custom(node, w, h) {
  return kids(kid(node, 'pathLst'), 'path').map((path) => {
    const [width, height] = [num(path, 'w', 0), num(path, 'h', 0)];
    // Coordinates are in the path's own measure, or (with formulas) in the shape's, in EMU.
    const value = guides(node, w * 9525, h * 9525);
    const [sx, sy] = [width ? w / width : 1 / 9525, height ? h / height : 1 / 9525];
    let last = [0, 0];
    const at = (point) => [value(attr(point, 'x')) * sx, value(attr(point, 'y')) * sy];
    const d = kids(path).map((step) => {
      const points = kids(step, 'pt').map(at);
      if (points.length) last = points.at(-1);
      const text = points.map(spot).join(' ');
      if (step.localName === 'moveTo') return `M${text}`;
      if (step.localName === 'lnTo') return `L${text}`;
      if (step.localName === 'cubicBezTo' && points.length === 3) return `C${text}`;
      if (step.localName === 'quadBezTo' && points.length === 2) return `Q${text}`;
      if (step.localName === 'close') return 'Z';
      if (step.localName !== 'arcTo') return '';
      const [rx, ry] = [value(attr(step, 'wR')) * sx, value(attr(step, 'hR')) * sy];
      const from = (value(attr(step, 'stAng')) / 60000) * (Math.PI / 180);
      const turn = (Math.max(-21599999, Math.min(21599999, value(attr(step, 'swAng')))) / 60000) * (Math.PI / 180);
      const middle = [last[0] - Math.cos(from) * rx, last[1] - Math.sin(from) * ry];
      last = [middle[0] + Math.cos(from + turn) * rx, middle[1] + Math.sin(from + turn) * ry];
      return `A${n(Math.abs(rx))} ${n(Math.abs(ry))} 0 ${Math.abs(turn) > Math.PI ? 1 : 0} ${turn > 0 ? 1 : 0} ${spot(last)}`;
    }).join('');
    return { d, fill: attr(path, 'fill') !== 'none', line: !['0', 'false'].includes(attr(path, 'stroke')) };
  }).filter((path) => path.d);
}

/** Where words go inside a shape, as parts of its size: [left, top, right, bottom]. */
export function wordsInside(name) {
  return {
    ellipse: [0.146, 0.146, 0.146, 0.146], flowChartConnector: [0.146, 0.146, 0.146, 0.146], diamond: [0.25, 0.25, 0.25, 0.25], flowChartDecision: [0.25, 0.25, 0.25, 0.25], triangle: [0.25, 0.5, 0.25, 0],
    rtTriangle: [0.08, 0.58, 0.42, 0.08], hexagon: [0.12, 0.12, 0.12, 0.12], star5: [0.31, 0.38, 0.31, 0.23], heart: [0.17, 0.25, 0.17, 0.33], homePlate: [0, 0, 0.1, 0], chevron: [0.15, 0, 0.15, 0], parallelogram: [0.1, 0.1, 0.1, 0.1],
    rightArrow: [0, 0.25, 0.12, 0.25], leftArrow: [0.12, 0.25, 0, 0.25], downArrow: [0.25, 0, 0.25, 0.12], upArrow: [0.25, 0.12, 0.25, 0], cloud: [0.14, 0.15, 0.17, 0.2], can: [0, 0.25, 0, 0], donut: [0.146, 0.146, 0.146, 0.146],
  }[name] || [0, 0, 0, 0];
}
