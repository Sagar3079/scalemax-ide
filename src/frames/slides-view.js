/**
 * A PowerPoint file: every slide as it looks, with its master and layout behind it. Each is drawn
 * when it is scrolled to. Words are real words (they can be selected), shapes are SVG, pictures are
 * pictures; sounds, films, movement and macros are not looked at.
 */
import { el, ViewError } from './document.js';
import { attr, choices, colourOf, kid, kids, num, openPackage, readTheme, relation, under, yes } from './ooxml.js';
import { custom, preset, wordsInside } from './shapes.js';
import { drawChart } from './charts.js';

const SVG = 'http://www.w3.org/2000/svg';
const px = (emu) => emu / 9525;
const pt = (points) => (points * 96) / 72;

function svg(tag, parts = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(parts)) if (value !== undefined && value !== '') node.setAttribute(name, String(value));
  return node;
}
let ids = 0;
// What the nearest of some nodes says.
function first(nodes, read) {
  for (const node of nodes) {
    const value = node ? read(node) : null;
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return null;
}

const FALLBACK = { calibri: 'Carlito', 'calibri light': 'Carlito', cambria: 'Caladea', 'segoe ui': 'system-ui', aptos: 'system-ui', 'aptos display': 'system-ui' };
const SERIF = /times|georgia|garamond|cambria|palatino|book antiqua|baskerville|didot|serif|playfair|merriweather|lora/i;
const MONO = /courier|consolas|mono|menlo|monaco/i;
function family(name) {
  const clean = name.replace(/["\\]/g, '');
  const more = FALLBACK[clean.toLowerCase()];
  return [`"${clean}"`, more ? (more === 'system-ui' ? more : `"${more}"`) : '', MONO.test(clean) ? 'monospace' : SERIF.test(clean) && !/sans/i.test(clean) ? 'Georgia, serif' : '"Helvetica Neue", "Segoe UI", Arial, sans-serif'].filter(Boolean).join(', ');
}

// Bullets that are letters of a picture font.
const PICTURE_FONT = /wingdings|symbol|webdings/i;
const SIGNS = { '§': '▪', 'Ø': '➢', 'ü': '✓', q: '❑', v: '❖', l: '●', n: '■', 'à': '→', '·': '•', o: '○', u: '◆', w: '◆', '-': '–' };
// (Such a letter may be kept a whole page of letters higher.)
const signOf = (sign) => { const code = sign.charCodeAt(0); return SIGNS[code >= 0xf000 && code <= 0xf0ff ? String.fromCharCode(code - 0xf000) : sign] || '•'; };
const roman = (value) => [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']].reduce(([text, left], [size, sign]) => [text + sign.repeat(Math.floor(left / size)), left % size], ['', value])[0];
const letters = (value) => { let text = ''; for (let at = value; at > 0; at = Math.floor((at - 1) / 26)) text = String.fromCharCode(97 + ((at - 1) % 26)) + text; return text; };
function numbered(type, value) {
  const body = /^alpha/.test(type) ? letters(value) : /^roman/.test(type) ? roman(value) : String(value);
  const text = /Uc/.test(type) ? body.toUpperCase() : body;
  return /ParenBoth$/.test(type) ? `(${text})` : /ParenR$/.test(type) ? `${text})` : /Plain$/.test(type) ? text : `${text}.`;
}

const DASHES = { dash: [4, 3], sysDash: [3, 1], dot: [1, 3], sysDot: [1, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], sysDashDot: [3, 1, 1, 1], lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDashDotDot: [3, 1, 1, 1, 1, 1] };
const FILLS = new Set(['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill']);
const TITLES = new Set(['title', 'ctrTitle']);
const FOOT = new Set(['dt', 'ftr', 'sldNum', 'hdr']);
const familyOf = (type) => (TITLES.has(type) ? 'title' : FOOT.has(type) ? type : 'body');

// A slide's placeholder: what kind, and which.
function placeholder(shape) {
  const ph = under(kids(shape).find((node) => /^nv/.test(node.localName)), 'nvPr', 'ph');
  return ph ? { type: attr(ph, 'type') || 'obj', idx: attr(ph, 'idx') } : null;
}
function findPlaceholder(tree, wanted) {
  if (!tree || !wanted) return null;
  const all = choices(tree).filter((node) => node.localName === 'sp' || node.localName === 'pic').map((node) => ({ node, ph: placeholder(node) })).filter((item) => item.ph);
  return (wanted.idx !== null && all.find((item) => item.ph.idx === wanted.idx && (familyOf(item.ph.type) === familyOf(wanted.type))))
    || (wanted.idx !== null && all.find((item) => item.ph.idx === wanted.idx && !FOOT.has(wanted.type)))
    || all.find((item) => item.ph.type === wanted.type)
    || all.find((item) => familyOf(item.ph.type) === familyOf(wanted.type)) || null;
}
const treeOf = (root) => under(root, 'cSld', 'spTree');
const boxOf = (xfrm) => (xfrm && kid(xfrm, 'ext') ? { x: px(num(kid(xfrm, 'off'), 'x')), y: px(num(kid(xfrm, 'off'), 'y')), w: px(num(kid(xfrm, 'ext'), 'cx')), h: px(num(kid(xfrm, 'ext'), 'cy')), turn: num(xfrm, 'rot') / 60000, flipH: yes(attr(xfrm, 'flipH')), flipV: yes(attr(xfrm, 'flipV')) } : null);

export async function open({ bytes, stage, show }) {
  const book = await openPackage(bytes, 'This file');
  const deck = await book.xml(book.root);
  if (deck?.localName !== 'presentation') throw new ViewError('These slides could not be shown. Try opening them in their own app.');
  const links = await book.relations(book.root);
  const size = kid(deck, 'sldSz');
  const W = Math.round(px(num(size, 'cx', 12192000)));
  const H = Math.round(px(num(size, 'cy', 6858000)));
  const paths = kids(kid(deck, 'sldIdLst'), 'sldId').map((item) => links.get(relation(item))?.target).filter(Boolean);
  if (!paths.length) throw new ViewError('There are no slides in this file.');
  const usualText = kid(deck, 'defaultTextStyle');
  const tableStyles = new Map(kids(await book.xml(links.of('tableStyles')), 'tblStyle').map((style) => [attr(style, 'styleId'), style]));
  const themes = new Map();

  // ---- A slide and what is behind it ----------------------------------------------------------
  async function part(path) {
    const root = await book.xml(path);
    return root ? { path, root, links: await book.relations(path) } : null;
  }
  async function readSlide(path) {
    const slide = await part(path);
    if (!slide) return null;
    const layout = await part(slide.links.of('slideLayout'));
    const master = layout ? await part(layout.links.of('slideMaster')) : null;
    const themePath = master?.links.of('theme') || '';
    if (!themes.has(themePath)) themes.set(themePath, readTheme(await book.xml(themePath)));
    const theme = themes.get(themePath);
    const map = [slide, layout].map((item) => under(item?.root, 'clrMapOvr', 'overrideClrMapping')).find(Boolean) || kid(master?.root, 'clrMap');
    const scheme = (name) => theme.colours[(map && attr(map, name)) || { tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2' }[name] || name];
    return { slide, layout, master, theme, scheme };
  }

  // ---- Fills and lines ------------------------------------------------------------------------
  // undefined: not said; null: none; else { colour } | { stops, angle } | { picture, opacity }.
  async function fillOf(node, at, base = '') {
    if (!node) return undefined;
    const { scheme } = at;
    if (node.localName === 'noFill') return null;
    if (node.localName === 'grpFill') return at.groupFill;
    if (node.localName === 'solidFill') { const colour = colourOf(node, scheme, base); return colour ? { colour } : null; }
    if (node.localName === 'pattFill') { const colour = colourOf(kid(node, 'bgClr'), scheme, base) || colourOf(kid(node, 'fgClr'), scheme, base); return colour ? { colour } : null; }
    if (node.localName === 'gradFill') {
      const stops = kids(kid(node, 'gsLst'), 'gs').map((stop) => [num(stop, 'pos') / 1000, colourOf(stop, scheme, base) || 'transparent']).sort((one, two) => one[0] - two[0]);
      return stops.length ? { stops, angle: kid(node, 'path') ? null : num(kid(node, 'lin'), 'ang') / 60000 } : null;
    }
    if (node.localName === 'blipFill') {
      const blip = kid(node, 'blip');
      const url = await book.picture(at.links.get(relation(blip, 'embed'))?.target);
      return url ? { picture: url, opacity: num(kid(blip, 'alphaModFix'), 'amt', 100000) / 100000 } : undefined;
    }
    return undefined;
  }
  const fillIn = (holder, at, base) => fillOf(kids(holder).find((node) => FILLS.has(node.localName)), at, base);
  // A fill of the theme, by its number in a style.
  async function themeFill(ref, at, base) {
    const index = num(ref, 'idx');
    if (!index) return null;
    const list = index > 1000 ? kid(at.theme.format, 'bgFillStyleLst') : kid(at.theme.format, 'fillStyleLst');
    return fillOf(kids(list)[(index > 1000 ? index - 1000 : index) - 1], at, base ?? colourOf(ref, at.scheme));
  }
  const gradient = ({ stops, angle }) => (angle === null ? `radial-gradient(circle, ${stops.map(([pos, colour]) => `${colour} ${pos}%`).join(', ')})` : `linear-gradient(${angle + 90}deg, ${stops.map(([pos, colour]) => `${colour} ${pos}%`).join(', ')})`);
  function paintBox(node, fill) {
    if (!fill) return;
    if (fill.colour) node.style.backgroundColor = fill.colour;
    else if (fill.stops) node.style.backgroundImage = gradient(fill);
    else if (fill.picture) Object.assign(node.style, { backgroundImage: `url("${fill.picture}")`, backgroundSize: '100% 100%' });
  }
  async function lineOf(nodes, ref, at) {
    const themed = num(ref, 'idx') ? kids(kid(at.theme.format, 'lnStyleLst'))[num(ref, 'idx') - 1] : null;
    const base = colourOf(ref, at.scheme);
    const fill = await (async () => { for (const node of nodes) { const found = await fillIn(node, at, base); if (found !== undefined) return found; } return themed ? fillIn(themed, at, base) : null; })();
    if (!fill) return null;
    const all = [...nodes, themed];
    const ends = (name) => first(all, (node) => attr(kid(node, name), 'type'));
    return {
      colour: fill.colour || fill.stops?.[0][1] || '#000000', width: Math.max(0.5, px(Number(first(all, (node) => attr(node, 'w')) ?? 9525))), dash: DASHES[first(all, (node) => attr(kid(node, 'prstDash'), 'val'))],
      head: ends('headEnd'), tail: ends('tailEnd'),
    };
  }

  // The drawing of a shape.
  function drawing(box, outlines, fill, line) {
    const root = svg('svg', { class: 'geometry', width: Math.max(1, box.w), height: Math.max(1, box.h) });
    root.style.transform = box.flipH || box.flipV ? `scale(${box.flipH ? -1 : 1}, ${box.flipV ? -1 : 1})` : '';
    const defs = svg('defs');
    let paint = 'none';
    if (fill?.colour) paint = fill.colour;
    else if (fill?.stops) {
      const id = `fill-${ids += 1}`;
      const turn = ((fill.angle ?? 0) * Math.PI) / 180;
      const grad = fill.angle === null ? svg('radialGradient', { id }) : svg('linearGradient', { id, x1: 0.5 - Math.cos(turn) / 2, y1: 0.5 - Math.sin(turn) / 2, x2: 0.5 + Math.cos(turn) / 2, y2: 0.5 + Math.sin(turn) / 2 });
      for (const [pos, colour] of fill.stops) grad.append(svg('stop', { offset: `${pos}%`, 'stop-color': colour }));
      defs.append(grad);
      paint = `url(#${id})`;
    }
    const marker = (kind) => {
      if (!line || !kind || kind === 'none') return undefined;
      const id = `end-${ids += 1}`;
      const node = svg('marker', { id, viewBox: '0 0 10 10', refX: kind === 'oval' || kind === 'diamond' ? 5 : 8, refY: 5, markerWidth: 4, markerHeight: 4, orient: 'auto-start-reverse' });
      node.append(kind === 'oval' ? svg('circle', { cx: 5, cy: 5, r: 4, fill: line.colour }) : svg('path', { d: kind === 'diamond' ? 'M5 0L10 5L5 10L0 5Z' : kind === 'arrow' ? 'M1 1L9 5L1 9' : 'M0 0L10 5L0 10Z', fill: kind === 'arrow' ? 'none' : line.colour, ...(kind === 'arrow' ? { stroke: line.colour, 'stroke-width': 2 } : {}) }));
      defs.append(node);
      return `url(#${id})`;
    };
    for (const outline of outlines) {
      if (fill?.picture && outline.fill !== false && !outline.open) {
        const id = `clip-${ids += 1}`;
        const clip = svg('clipPath', { id });
        clip.append(svg('path', { d: outline.d }));
        defs.append(clip);
        root.append(svg('image', { href: fill.picture, width: box.w, height: box.h, preserveAspectRatio: 'none', 'clip-path': `url(#${id})`, opacity: fill.opacity }));
      }
      root.append(svg('path', {
        d: outline.d, fill: outline.open || outline.fill === false || fill?.picture ? 'none' : paint, 'fill-rule': 'evenodd',
        ...(line && outline.line !== false ? { stroke: line.colour, 'stroke-width': line.width, 'stroke-linejoin': 'round', 'stroke-dasharray': line.dash?.map((part) => part * line.width).join(' '), 'marker-start': outline.open ? marker(line.head) : undefined, 'marker-end': outline.open ? marker(line.tail) : undefined } : {}),
      }));
    }
    if (defs.childElementCount) root.prepend(defs);
    return root;
  }
  function outlinesOf(spPr, box) {
    const own = kid(spPr, 'custGeom');
    if (own) { const paths = custom(own, box.w, box.h); if (paths.length) return { name: 'custom', outlines: paths }; }
    const named = kid(spPr, 'prstGeom');
    const name = attr(named, 'prst') || 'rect';
    const changes = new Map(kids(kid(named, 'avLst'), 'gd').map((guide) => [attr(guide, 'name'), Number((attr(guide, 'fmla') || '').split(/\s+/)[1])]));
    return { name, outlines: [preset(name, box.w, box.h, (key, usual) => (Number.isFinite(changes.get(key)) ? changes.get(key) : usual))].flat() };
  }

  // ---- Words ----------------------------------------------------------------------------------
  /**
   * @param body a txBody. @param at where we are. @param look { bodies: the same of the placeholders behind,
   *   styles: lists of levels behind them (nearest first), colour, bold: what the shape or table says }
   */
  function words(body, at, look = {}) {
    const bodies = [body, ...(look.bodies || [])].filter(Boolean);
    const props = bodies.map((node) => kid(node, 'bodyPr'));
    const said = (name) => first(props, (node) => attr(node, name));
    const inset = (name, usual) => px(Number(said(name) ?? usual));
    const fit = props.map((node) => kids(node).find((child) => /Autofit$|AutoFit$/.test(child.localName))).find(Boolean);
    const shrink = fit?.localName === 'normAutofit' ? num(fit, 'fontScale', 100000) / 100000 : 1;
    const tight = fit?.localName === 'normAutofit' ? num(fit, 'lnSpcReduction', 0) / 100000 : 0;
    const lists = [...bodies.map((node) => kid(node, 'lstStyle')), ...(look.styles || []), usualText].filter(Boolean);
    // (Before this one: what the shape itself and its placeholders say.)
    const near = bodies.length;
    const box = el('div', 'words');
    const flow = el('div', 'flow');
    box.append(flow);
    Object.assign(box.style, { padding: `${inset('tIns', 45720)}px ${inset('rIns', 91440)}px ${inset('bIns', 45720)}px ${inset('lIns', 91440)}px`, justifyContent: { ctr: 'center', b: 'flex-end' }[said('anchor')] || 'flex-start' });
    box.style.setProperty('--fit', String(shrink));
    if (fit?.localName === 'normAutofit') box.dataset.fit = String(shrink);
    if (said('wrap') === 'none') box.classList.add('no-wrap');
    if (yes(said('anchorCtr'))) box.style.alignItems = 'center';
    const vert = said('vert');
    if (vert && vert !== 'horz') box.classList.add(vert === 'vert270' ? 'is-up' : 'is-down');
    if (Number(said('numCol')) > 1) flow.style.columnCount = said('numCol');
    const fontName = (name) => (/^\+mj/.test(name) ? at.theme.major : /^\+mn/.test(name) ? at.theme.minor : name);
    const counts = [];
    let any = false;
    for (const para of kids(body, 'p')) {
      const own = kid(para, 'pPr');
      const level = Math.min(8, num(own, 'lvl'));
      const levels = lists.map((list) => kid(list, `lvl${level + 1}pPr`) || (level ? null : kid(list, 'defPPr')));
      const chain = [own, ...levels].filter(Boolean);
      const runChain = (run) => [run, ...levels.map((node) => kid(node, 'defRPr'))].filter(Boolean);
      const sizeOf = (run) => Number(first(runChain(run), (node) => attr(node, 'sz')) ?? 1800) / 100;
      const inkOf = (run) => {
        const paint = (node) => colourOf(kid(node, 'solidFill'), at.scheme) || colourOf(under(node, 'gradFill', 'gsLst', 'gs'), at.scheme);
        const close = [run, ...levels.slice(0, near).map((node) => kid(node, 'defRPr'))];
        return first(close, paint) || look.colour || first(levels.slice(near).map((node) => kid(node, 'defRPr')), paint) || '';
      };
      const line = el('p', 'line');
      const spacing = (name) => first(chain, (node) => kid(node, name));
      const firstRun = kids(para).find((node) => node.localName === 'r' || node.localName === 'fld');
      const mainSize = sizeOf(kid(firstRun, 'rPr') || kid(para, 'endParaRPr'));
      const space = (node) => (kid(node, 'spcPts') ? `${pt(num(kid(node, 'spcPts'), 'val') / 100)}px` : kid(node, 'spcPct') ? `calc(var(--fit) * ${pt(mainSize) * 1.2 * (num(kid(node, 'spcPct'), 'val') / 100000)}px)` : '0');
      const gap = spacing('lnSpc');
      const height = kid(gap, 'spcPts') ? `${pt(num(kid(gap, 'spcPts'), 'val') / 100)}px` : String(Math.max(0.6, 1.2 * ((kid(gap, 'spcPct') ? num(kid(gap, 'spcPct'), 'val') / 100000 : 1) - tight)).toFixed(3));
      const left = px(Number(first(chain, (node) => attr(node, 'marL')) ?? 0));
      const indent = px(Number(first(chain, (node) => attr(node, 'indent')) ?? 0));
      Object.assign(line.style, {
        textAlign: { ctr: 'center', r: 'right', just: 'justify', dist: 'justify' }[first(chain, (node) => attr(node, 'algn'))] || 'left', lineHeight: height,
        marginTop: any ? space(spacing('spcBef')) : '0', marginBottom: space(spacing('spcAft')), paddingLeft: `${left}px`, textIndent: `${indent}px`, fontSize: `calc(var(--fit) * ${pt(mainSize)}px)`,
      });
      if (yes(first(chain, (node) => attr(node, 'rtl')))) line.dir = 'rtl';
      // The bullet.
      const bullet = first(chain, (node) => kids(node).find((child) => /^bu(?:None|Char|AutoNum|Blip)$/.test(child.localName)));
      counts.length = Math.min(counts.length, level + 1);
      if (bullet?.localName === 'buAutoNum') counts[level] = (counts[level] ?? num(bullet, 'startAt', 1) - 1) + 1;
      else counts.length = Math.min(counts.length, level);
      if (firstRun && bullet && bullet.localName !== 'buNone') {
        const font = first(chain, (node) => attr(kid(node, 'buFont'), 'typeface')) || '';
        const sign = bullet.localName === 'buAutoNum' ? numbered(attr(bullet, 'type') || '', counts[level]) : bullet.localName === 'buChar' ? attr(bullet, 'char') || '•' : '•';
        const mark = el('span', 'bullet', PICTURE_FONT.test(font) ? signOf(sign) : sign);
        mark.style.minWidth = `${Math.max(0, -indent)}px`;
        const colour = first(chain, (node) => colourOf(kid(node, 'buClr'), at.scheme)) || inkOf(kid(firstRun, 'rPr'));
        if (colour) mark.style.color = colour;
        const part = Number(first(chain, (node) => attr(kid(node, 'buSzPct'), 'val')) ?? 100000) / 100000;
        if (part !== 1) mark.style.fontSize = `${part}em`;
        line.append(mark);
      }
      for (const run of kids(para)) {
        if (run.localName === 'br') { line.append(el('br')); continue; }
        if (run.localName !== 'r' && run.localName !== 'fld') continue;
        const text = run.localName === 'fld' && attr(run, 'type') === 'slidenum' ? String(at.number) : kid(run, 't')?.textContent || '';
        if (!text) continue;
        any = true;
        const rPr = kid(run, 'rPr');
        const runs = runChain(rPr);
        const flag = (name) => first(runs, (node) => attr(node, name));
        const target = at.links.get(relation(kid(rPr, 'hlinkClick')));
        const linked = target?.outside && /^(?:https?:|mailto:)/i.test(target.target);
        const span = el(linked ? 'a' : 'span', '', text);
        if (linked) { span.href = target.target; span.title = target.target; }
        const css = span.style;
        const pointSize = sizeOf(rPr);
        if (pointSize !== mainSize) css.fontSize = `calc(var(--fit) * ${pt(pointSize)}px)`;
        const bold = flag('b');
        if (bold === null ? look.bold : yes(bold)) css.fontWeight = '700';
        if (yes(flag('i'))) css.fontStyle = 'italic';
        const strike = flag('strike');
        const decorate = [(flag('u') || 'none') !== 'none' || linked ? 'underline' : '', strike && strike !== 'noStrike' ? 'line-through' : ''].filter(Boolean).join(' ');
        if (decorate) css.textDecoration = decorate;
        const ink = linked && !colourOf(kid(rPr, 'solidFill'), at.scheme) && at.scheme('hlink') ? `#${at.scheme('hlink')}` : inkOf(rPr);
        if (ink) css.color = ink;
        const face = fontName(first(runs, (node) => attr(kid(node, 'latin'), 'typeface')) || look.font || '+mn-lt');
        if (face) css.fontFamily = family(face);
        const raise = num(rPr, 'baseline');
        if (raise) { css.verticalAlign = raise > 0 ? 'super' : 'sub'; css.fontSize = `calc(var(--fit) * ${pt(pointSize) * 0.66}px)`; css.lineHeight = '1'; }
        const caps = flag('cap');
        if (caps === 'all') css.textTransform = 'uppercase';
        else if (caps === 'small') css.fontVariant = 'small-caps';
        const spread = Number(flag('spc') || 0);
        if (spread) css.letterSpacing = `${pt(spread / 100)}px`;
        const behind = colourOf(kid(rPr, 'highlight'), at.scheme);
        if (behind) css.backgroundColor = behind;
        line.append(span);
      }
      if (!line.textContent && !line.querySelector('br')) line.append(el('br'));
      flow.append(line);
    }
    return any ? box : null;
  }

  // ---- Things on a slide ----------------------------------------------------------------------
  function frame(box, className) {
    const node = el('div', className);
    Object.assign(node.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
    if (box.turn) node.style.transform = `rotate(${box.turn}deg)`;
    return node;
  }
  function shadow(node, spPr, at) {
    const cast = under(spPr, 'effectLst', 'outerShdw');
    const colour = cast ? colourOf(cast, at.scheme) : '';
    if (!colour) return;
    const angle = (num(cast, 'dir') / 60000) * (Math.PI / 180);
    const far = px(num(cast, 'dist'));
    node.style.filter = `drop-shadow(${(Math.cos(angle) * far).toFixed(1)}px ${(Math.sin(angle) * far).toFixed(1)}px ${(px(num(cast, 'blurRad')) / 2).toFixed(1)}px ${colour})`;
  }
  // Where a thing in a group is, in the group's own box.
  const placed = (box, group) => (box && group ? { ...box, x: (box.x - group.x) * group.sx, y: (box.y - group.y) * group.sy, w: box.w * group.sx, h: box.h * group.sy } : box);

  async function shape(node, at, group) {
    const spPr = kid(node, 'spPr');
    const ph = placeholder(node);
    const behind = ph ? [at.layer === 'slide' ? findPlaceholder(treeOf(at.layout?.root), ph) : null].filter(Boolean) : [];
    if (ph) { const base = findPlaceholder(treeOf(at.master?.root), behind[0]?.ph || ph); if (base) behind.push(base); }
    const backs = behind.map((item) => kid(item.node, 'spPr'));
    const box = placed(boxOf(first([spPr, ...backs], (item) => (boxOf(kid(item, 'xfrm')) ? kid(item, 'xfrm') : null))), group);
    if (!box) return null;
    const style = kid(node, 'style');
    const { name, outlines } = outlinesOf(first([spPr, ...backs], (item) => (kid(item, 'prstGeom') || kid(item, 'custGeom') ? item : null)), box);
    let fill = await fillIn(spPr, at);
    for (const back of backs) if (fill === undefined) fill = await fillIn(back, at);
    if (fill === undefined) fill = kid(style, 'fillRef') ? await themeFill(kid(style, 'fillRef'), at) : null;
    const line = await lineOf([spPr, ...backs].map((item) => kid(item, 'ln')).filter(Boolean), kid(style, 'lnRef'), at);
    const out = frame(box, 'shape');
    if (fill || line) out.append(drawing(box, outlines, fill, line));
    shadow(out, spPr, at);
    const body = kid(node, 'txBody');
    if (body) {
      const texts = kid(at.master?.root, 'txStyles');
      const kind = ph ? familyOf(ph.type) : 'other';
      const fontRef = kid(style, 'fontRef');
      const text = words(body, at, {
        bodies: behind.map((item) => kid(item.node, 'txBody')), styles: [kid(texts, kind === 'title' ? 'titleStyle' : kind === 'body' ? 'bodyStyle' : 'otherStyle')].filter(Boolean),
        colour: colourOf(fontRef, at.scheme), font: attr(fontRef, 'idx') === 'major' ? '+mj-lt' : '+mn-lt',
      });
      if (text) {
        const own = placed(boxOf(kid(node, 'txXfrm')), group);
        const inside = wordsInside(name);
        Object.assign(text.style, own ? { left: `${own.x - box.x}px`, top: `${own.y - box.y}px`, width: `${own.w}px`, height: `${own.h}px` } : { left: `${box.w * inside[0]}px`, top: `${box.h * inside[1]}px`, width: `${box.w * (1 - inside[0] - inside[2])}px`, height: `${box.h * (1 - inside[1] - inside[3])}px` });
        out.append(text);
      }
    }
    return out.childElementCount ? out : null;
  }

  async function picture(node, at, group) {
    const spPr = kid(node, 'spPr');
    const ph = placeholder(node);
    const back = ph ? findPlaceholder(treeOf(at.layout?.root), ph) : null;
    const box = placed(boxOf(kid(spPr, 'xfrm')) || boxOf(under(back?.node, 'spPr', 'xfrm')), group);
    if (!box) return null;
    const out = frame(box, 'shape picture');
    const fill = kid(node, 'blipFill');
    const url = await book.picture(at.links.get(relation(kid(fill, 'blip'), 'embed'))?.target);
    const { name, outlines } = outlinesOf(spPr, box);
    const line = await lineOf([kid(spPr, 'ln')].filter(Boolean), under(node, 'style', 'lnRef'), at);
    if (url) {
      const hold = el('div', 'picture-hold');
      if (name !== 'rect') hold.style.clipPath = `path("${outlines[0].d}")`;
      const crop = kid(fill, 'srcRect');
      const cut = (side) => num(crop, side) / 100000;
      const across = Math.max(0.01, 1 - cut('l') - cut('r'));
      const down = Math.max(0.01, 1 - cut('t') - cut('b'));
      const image = el('img');
      image.alt = attr(kids(kids(node).find((child) => /^nv/.test(child.localName)), 'cNvPr')[0], 'descr') || '';
      image.src = url;
      image.draggable = false;
      Object.assign(image.style, { width: `${100 / across}%`, height: `${100 / down}%`, left: `${(-cut('l') / across) * 100}%`, top: `${(-cut('t') / down) * 100}%`, opacity: String(num(under(fill, 'blip', 'alphaModFix'), 'amt', 100000) / 100000) });
      if (box.flipH || box.flipV) hold.style.transform = `scale(${box.flipH ? -1 : 1}, ${box.flipV ? -1 : 1})`;
      hold.append(image);
      out.append(hold);
    } else out.classList.add('is-missing');
    if (line) out.append(drawing(box, outlines, null, line));
    shadow(out, spPr, at);
    return out;
  }

  // ---- Tables ---------------------------------------------------------------------------------
  const NO_STYLE = new Set(['{2D5ABB26-0587-4C30-8999-92F81FD0307C}', '{5940675A-B579-460E-94D1-54222C63F5DA}']);
  // How a table looks when the file does not say (PowerPoint's own usual one).
  const usualTable = (accent, light) => ({ header: { fill: { colour: accent }, colour: light, bold: true }, odd: { fill: { colour: `${accent}66` } }, even: { fill: { colour: `${accent}33` } }, line: `1px solid ${light}` });
  async function table(node, at, box) {
    const tblPr = kid(node, 'tblPr');
    const on = (name) => yes(attr(tblPr, name));
    const id = kid(tblPr, 'tableStyleId')?.textContent.trim() || '';
    const style = tableStyles.get(id);
    const usual = !style && id && !NO_STYLE.has(id) ? usualTable(`#${at.scheme('accent1') || '4472c4'}`, `#${at.scheme('bg1') || 'ffffff'}`) : null;
    const grid = id === '{5940675A-B579-460E-94D1-54222C63F5DA}' ? `1px solid #${at.scheme('tx1') || '000000'}` : '';
    const out = el('table', 'slide-table');
    const group = el('colgroup');
    for (const col of kids(kid(node, 'tblGrid'), 'gridCol')) { const item = el('col'); item.style.width = `${px(num(col, 'w'))}px`; group.append(item); }
    out.append(group);
    out.style.width = `${box.w}px`;
    const rows = kids(node, 'tr');
    const texts = [kid(kid(at.master?.root, 'txStyles'), 'otherStyle')].filter(Boolean);
    for (const [rowIndex, tr] of rows.entries()) {
      const row = el('tr');
      row.style.height = `${px(num(tr, 'h'))}px`;
      const cells = kids(tr, 'tc');
      for (const [colIndex, tc] of cells.entries()) {
        if (yes(attr(tc, 'hMerge')) || yes(attr(tc, 'vMerge'))) continue;
        const cell = el('td');
        if (num(tc, 'gridSpan') > 1) cell.colSpan = num(tc, 'gridSpan');
        if (num(tc, 'rowSpan') > 1) cell.rowSpan = num(tc, 'rowSpan');
        const header = on('firstRow') && rowIndex === 0;
        const band = (rowIndex - (on('firstRow') ? 1 : 0)) % 2 === 0;
        const parts = [
          header ? 'firstRow' : '', on('lastRow') && rowIndex === rows.length - 1 ? 'lastRow' : '', on('firstCol') && colIndex === 0 ? 'firstCol' : '', on('lastCol') && colIndex === cells.length - 1 ? 'lastCol' : '',
          on('bandRow') && !header ? (band ? 'band1H' : 'band2H') : '', 'wholeTbl',
        ].filter(Boolean).map((name) => kid(style, name)).filter(Boolean);
        const tcPr = kid(tc, 'tcPr');
        let fill = await fillIn(tcPr, at);
        for (const part of parts) if (fill === undefined) fill = await fillIn(under(part, 'tcStyle', 'fill'), at);
        if (fill === undefined && usual) fill = header ? usual.header.fill : on('bandRow') && band ? usual.odd.fill : usual.even.fill;
        paintBox(cell, fill);
        for (const [side, tag, edge, inner] of [['left', 'lnL', 'left', 'insideV'], ['right', 'lnR', 'right', 'insideV'], ['top', 'lnT', 'top', 'insideH'], ['bottom', 'lnB', 'bottom', 'insideH']]) {
          const own = kid(tcPr, tag);
          const atEdge = { left: colIndex === 0, right: colIndex === cells.length - 1, top: rowIndex === 0, bottom: rowIndex === rows.length - 1 }[side];
          const styled = first(parts, (part) => under(part, 'tcStyle', 'tcBdr', atEdge ? edge : inner, 'ln') || under(part, 'tcStyle', 'tcBdr', edge, 'ln'));
          const line = own || styled ? await lineOf([own, styled].filter(Boolean), null, at) : undefined;
          const css = line ? `${Math.max(1, Math.round(line.width))}px solid ${line.colour}` : line === undefined ? usual?.line || grid : '';
          if (css) cell.style.setProperty(`border-${side}`, css);
        }
        cell.style.verticalAlign = { ctr: 'middle', b: 'bottom' }[attr(tcPr, 'anchor')] || 'top';
        const margin = (name, value) => px(num(tcPr, name, value));
        cell.style.padding = `${margin('marT', 45720)}px ${margin('marR', 91440)}px ${margin('marB', 45720)}px ${margin('marL', 91440)}px`;
        const look = parts.map((part) => kid(part, 'tcTxStyle')).filter(Boolean);
        const text = words(kid(tc, 'txBody'), at, { styles: texts, colour: first(look, (item) => colourOf(item, at.scheme)) || (usual && header ? usual.header.colour : ''), bold: first(look, (item) => attr(item, 'b')) === 'on' || (usual && header) });
        if (text) cell.append(text.firstElementChild);
        row.append(cell);
      }
      out.append(row);
    }
    return out;
  }

  async function graphic(node, at, group) {
    const box = placed(boxOf(kid(node, 'xfrm')), group);
    if (!box) return null;
    const data = under(node, 'graphic', 'graphicData');
    const out = frame(box, 'shape');
    for (const thing of choices(data)) {
      if (thing.localName === 'tbl') out.append(await table(thing, at, box));
      else if (thing.localName === 'chart') {
        const chart = await book.xml(at.links.get(relation(thing))?.target);
        if (chart) out.append(drawChart(chart, at.scheme, Math.round(box.w), Math.round(box.h)));
      } else if (thing.localName === 'relIds') {
        // A diagram (SmartArt): PowerPoint keeps a drawing of it.
        const model = await book.xml(at.links.get(relation(thing, 'dm'))?.target);
        const extra = model ? [...model.getElementsByTagNameNS('*', 'dataModelExt')][0] : null;
        const drawn = await part(at.links.get(attr(extra, 'relId'))?.target || at.links.of('diagramDrawing'));
        if (drawn) out.append(...await things(kid(drawn.root, 'spTree'), { ...at, links: drawn.links }, null));
      } else if (thing.localName === 'oleObj') {
        const image = [...thing.getElementsByTagNameNS('*', 'pic')][0];
        const shown = image ? await picture(image, at, null) : null;
        if (shown) { Object.assign(shown.style, { left: '0', top: '0', width: '100%', height: '100%' }); out.append(shown); }
      }
    }
    return out.childElementCount ? out : null;
  }

  async function things(tree, at, group) {
    const result = [];
    for (const node of choices(tree)) {
      // What is on a master or a layout to be filled in is not part of the slide.
      if (at.layer !== 'slide' && placeholder(node)) continue;
      const props = kid(kids(node).find((child) => /^nv/.test(child.localName)), 'cNvPr');
      if (yes(attr(props, 'hidden'))) continue;
      let made = null;
      try {
        if (node.localName === 'sp' || node.localName === 'cxnSp') made = await shape(node, at, group);
        else if (node.localName === 'pic') made = await picture(node, at, group);
        else if (node.localName === 'graphicFrame') made = await graphic(node, at, group);
        else if (node.localName === 'grpSp') {
          const xfrm = under(node, 'grpSpPr', 'xfrm');
          const box = placed(boxOf(xfrm), group);
          const inner = kid(xfrm, 'chExt');
          if (box && inner) {
            const [w, h] = [px(num(inner, 'cx')), px(num(inner, 'cy'))];
            const fill = await fillIn(kid(node, 'grpSpPr'), at);
            made = frame(box, 'shape group');
            if (box.flipH || box.flipV) made.style.transform += ` scale(${box.flipH ? -1 : 1}, ${box.flipV ? -1 : 1})`;
            made.append(...await things(node, { ...at, groupFill: fill ?? at.groupFill }, { x: px(num(kid(xfrm, 'chOff'), 'x')), y: px(num(kid(xfrm, 'chOff'), 'y')), sx: w ? box.w / w : 1, sy: h ? box.h / h : 1 }));
          }
        }
      } catch (error) {
        // One thing that cannot be drawn does not take the slide with it.
        console.error(error);
      }
      if (made) result.push(made);
    }
    return result;
  }

  async function background(box, all) {
    for (const item of [all.slide, all.layout, all.master]) {
      const bg = under(item?.root, 'cSld', 'bg');
      if (!bg) continue;
      const at = { ...all, links: item.links };
      const ref = kid(bg, 'bgRef');
      const fill = ref ? await themeFill(ref, at) : await fillIn(kid(bg, 'bgPr'), at);
      if (ref && !fill) { const colour = colourOf(ref, all.scheme); if (colour) box.style.backgroundColor = colour; } else if (fill?.picture) Object.assign(box.style, { backgroundImage: `url("${fill.picture}")`, backgroundSize: 'cover', backgroundPosition: 'center' });
      else paintBox(box, fill);
      return;
    }
  }

  async function draw(box, path, number) {
    const all = await readSlide(path);
    if (!all) throw new Error('slide is missing');
    const { slide, layout, master, theme } = all;
    await background(box, all);
    const ink = all.scheme('tx1');
    if (ink) box.style.color = `#${ink}`;
    if (theme.minor) box.style.fontFamily = family(theme.minor);
    const made = [];
    const hides = (item) => ['0', 'false'].includes(attr(item?.root, 'showMasterSp'));
    if (master && !hides(slide) && !hides(layout)) made.push(...await things(treeOf(master.root), { ...all, links: master.links, layer: 'master', number }, null));
    if (layout && !hides(slide)) made.push(...await things(treeOf(layout.root), { ...all, links: layout.links, layer: 'layout', number }, null));
    made.push(...await things(treeOf(slide.root), { ...all, links: slide.links, layer: 'slide', number }, null));
    box.replaceChildren(...made);
    // Words the file shrinks to fit still fit when the font is another one here.
    for (const text of box.querySelectorAll('.words[data-fit]')) {
      let size = Number(text.dataset.fit);
      while (size > 0.4 && text.firstElementChild.offsetHeight > text.clientHeight + 2) {
        size -= 0.04;
        text.style.setProperty('--fit', size.toFixed(2));
      }
    }
  }

  const deckBox = el('div', 'slides');
  const boxes = paths.map((_, index) => {
    const box = el('section', 'page slide');
    box.setAttribute('aria-label', `Slide ${index + 1}`);
    Object.assign(box.style, { width: `${W}px`, height: `${H}px` });
    box.dataset.index = String(index);
    return box;
  });
  deckBox.append(...boxes);
  stage.replaceChildren(deckBox);
  const watcher = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      watcher.unobserve(entry.target);
      const index = Number(entry.target.dataset.index);
      draw(entry.target, paths[index], index + 1).catch((error) => {
        console.error(error);
        entry.target.replaceChildren(el('p', 'slide-note', 'This slide could not be shown.'));
      });
    }
  }, { root: stage, rootMargin: '100% 0px' });
  show({
    pages: boxes, width: W, largest: 1.1, unit: 'slide',
    layout(scale) { deckBox.style.zoom = String(scale); },
  });
  for (const box of boxes) watcher.observe(box);
}
