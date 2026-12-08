/**
 * The charts inside Excel and PowerPoint files, drawn as SVG from the values saved with them: bars,
 * columns, lines, areas, pies, rings and dots. A chart of another kind is a tidy box with its title.
 */
import { attr, colourOf, kid, kids, num, under, yes } from './ooxml.js';
import { formatNumber } from './number-format.js';

const SVG = 'http://www.w3.org/2000/svg';
const KINDS = { barChart: 'bar', bar3DChart: 'bar', lineChart: 'line', line3DChart: 'line', areaChart: 'area', area3DChart: 'area', pieChart: 'pie', pie3DChart: 'pie', doughnutChart: 'ring', scatterChart: 'dots', ofPieChart: 'pie' };

function svg(tag, parts = {}, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(parts)) node.setAttribute(name, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}
const words = (node) => [...(node?.getElementsByTagNameNS('*', 't') || [])].map((item) => item.textContent).join('');

// `lookup`: reads cells of the workbook, for a chart saved without its values.
function points(holder, lookup) {
  const cache = kid(holder, 'numRef') || kid(holder, 'strRef') || kid(holder, 'multiLvlStrRef') || holder;
  const list = kid(cache, 'numCache') || kid(cache, 'strCache') || under(cache, 'multiLvlStrCache', 'lvl') || kid(holder, 'numLit') || kid(holder, 'strLit');
  const values = [];
  for (const point of kids(list, 'pt').slice(0, 2000)) values[num(point, 'idx')] = kid(point, 'v')?.textContent ?? '';
  if (!values.length && lookup && kid(cache, 'f')) return lookup(kid(cache, 'f').textContent);
  return { values, format: kid(list, 'formatCode')?.textContent || 'General' };
}

/** What a chart part says: { title, kind, across, stacked, series: [{ name, values, labels, colour }] }. */
export function readChart(root, scheme, lookup) {
  const chart = kid(root, 'chart');
  const plot = kid(chart, 'plotArea');
  const groups = kids(plot).filter((node) => KINDS[node.localName]);
  const title = yes(attr(kid(chart, 'autoTitleDeleted'), 'val')) ? '' : words(kid(chart, 'title'));
  if (!groups.length) return { title, kind: '', series: [] };
  const series = [];
  for (const group of groups) {
    for (const item of kids(group, 'ser')) {
      const kind = KINDS[group.localName];
      const { values, format } = points(kid(item, 'val') || kid(item, 'yVal'), lookup);
      const name = kid(item, 'tx') ? kid(kid(item, 'tx'), 'v')?.textContent || points(kid(item, 'tx'), lookup).values[0] || '' : '';
      const at = series.length;
      const paint = (shape) => colourOf(kid(shape, 'solidFill'), scheme) || colourOf(under(shape, 'ln', 'solidFill'), scheme);
      const pieces = new Map(kids(item, 'dPt').map((point) => [num(kid(point, 'idx'), 'val'), paint(kid(point, 'spPr'))]));
      series.push({
        kind, name, format, pieces, colour: paint(kid(item, 'spPr')) || `#${scheme(`accent${(at % 6) + 1}`) || '4472c4'}`,
        values: Array.from(values, (value) => (value === undefined || value === null || value === '' ? null : Number(value))),
        labels: points(kid(item, 'cat') || kid(item, 'xVal'), lookup).values,
        stacked: attr(kid(group, 'grouping'), 'val') || '',
        across: attr(kid(group, 'barDir'), 'val') === 'bar',
      });
    }
  }
  return { title, kind: series[0]?.kind || '', across: series[0]?.across === true, stacked: series[0]?.stacked || '', legend: Boolean(kid(chart, 'legend')), series };
}

// Round numbers for an axis from `least` to `most`.
export function ticks(least, most, wanted = 5) {
  if (!(most > least)) { most = least + 1; }
  const rough = (most - least) / wanted;
  const size = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((by) => by * size).find((value) => value >= rough - 1e-12);
  const result = [];
  for (let value = Math.floor(least / step + 1e-9) * step; value <= most + step * 0.999; value += step) result.push(Number(value.toPrecision(12)));
  return result;
}

const short = (text, size) => { const value = String(text ?? ''); return value.length > size ? `${value.slice(0, size - 1)}…` : value; };

/** Draws a chart `width` × `height` pixels big. */
export function drawChart(root, scheme, width, height, lookup) {
  const chart = readChart(root, scheme, lookup);
  const out = svg('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height: '100%', class: 'chart', role: 'img', 'aria-label': chart.title || 'Chart' });
  const font = Math.max(9, Math.min(14, Math.sqrt(width * height) / 34));
  const label = (x, y, text, parts = {}) => out.append(svg('text', { x, y, 'font-size': font, fill: '#595959', ...parts }, text));
  let top = font;
  if (chart.title) {
    label(width / 2, font * 1.6, short(chart.title, Math.floor(width / font)), { 'text-anchor': 'middle', 'font-size': font * 1.3, 'font-weight': 600, fill: '#404040' });
    top = font * 2.8;
  }
  const series = chart.series.filter((item) => item.values.some((value) => Number.isFinite(value)));
  if (!series.length) {
    label(width / 2, height / 2, 'Chart', { 'text-anchor': 'middle' });
    return out;
  }
  const round = ['pie', 'ring'].includes(chart.kind);
  const keys = round ? series[0].values.map((_, index) => ({ name: series[0].labels[index] ?? `${index + 1}`, colour: series[0].pieces.get(index) || `#${scheme(`accent${(index % 6) + 1}`) || '4472c4'}` }))
    : series.map((item) => ({ name: item.name, colour: item.colour }));
  let bottom = height - font * 0.8;
  if (chart.legend && keys.some((key) => key.name) && keys.length <= 14) {
    const sizes = keys.map((key) => short(key.name, 22).length * font * 0.56 + font * 2.2);
    let x = Math.max(font, (width - sizes.reduce((sum, size) => sum + size, 0)) / 2);
    keys.forEach((key, index) => {
      if (x + sizes[index] > width + font && x > font * 2) { x = font; bottom -= font * 1.5; }
      out.append(svg('rect', { x, y: bottom - font * 0.8, width: font * 0.8, height: font * 0.8, rx: 2, fill: key.colour }));
      label(x + font * 1.2, bottom, short(key.name, 22));
      x += sizes[index];
    });
    bottom -= font * 1.8;
  }
  if (round) {
    const values = series[0].values.map((value) => Math.max(0, value || 0));
    const total = values.reduce((sum, value) => sum + value, 0) || 1;
    const radius = Math.max(4, Math.min(width - font * 4, bottom - top) / 2);
    const middle = [width / 2, (top + bottom) / 2];
    const at = (turn, size) => [middle[0] + Math.sin(turn) * size, middle[1] - Math.cos(turn) * size];
    let turn = 0;
    values.forEach((value, index) => {
      if (!value) return;
      const next = turn + Math.min((value / total) * Math.PI * 2, Math.PI * 1.99999);
      const inner = chart.kind === 'ring' ? radius * 0.55 : 0;
      const [a, b, c, d] = [at(turn, radius), at(next, radius), at(next, inner), at(turn, inner)];
      const big = next - turn > Math.PI ? 1 : 0;
      out.append(svg('path', { d: `M${a}A${radius} ${radius} 0 ${big} 1 ${b}L${c}${inner ? `A${inner} ${inner} 0 ${big} 0 ${d}` : ''}Z`, fill: keys[index].colour, stroke: '#fff', 'stroke-width': 1 }));
      if (value / total > 0.05) {
        const [x, y] = at((turn + next) / 2, inner ? (inner + radius) / 2 : radius * 0.65);
        label(x, y + font * 0.35, `${Math.round((value / total) * 100)}%`, { 'text-anchor': 'middle', fill: '#fff', 'font-weight': 600 });
      }
      turn = next;
    });
    return out;
  }
  const bars = series.filter((item) => item.kind === 'bar');
  const count = Math.max(...series.map((item) => item.values.length));
  const full = chart.stacked === 'percentStacked';
  const stacked = full || chart.stacked === 'stacked';
  const sums = (sign) => Array.from({ length: count }, (_, index) => series.reduce((sum, item) => sum + (Math.sign(item.values[index] || 0) === sign ? item.values[index] : 0), 0));
  const all = full ? [0, 1] : stacked ? [...sums(1), ...sums(-1)] : series.flatMap((item) => item.values.filter(Number.isFinite));
  const least = Math.min(0, ...all);
  const marks = ticks(least, Math.max(...all, least + 1e-9));
  const [low, high] = [marks[0], marks.at(-1)];
  const format = full ? '0%' : series[0].format;
  const tickText = marks.map((value) => formatNumber(value, format));
  const names = Array.from({ length: count }, (_, index) => series.map((item) => item.labels[index]).find((value) => value !== undefined) ?? String(index + 1));
  const across = chart.across;
  const longest = Math.max(...(across ? names.map((name) => Math.min(18, String(name).length)) : tickText.map((text) => text.length)));
  const left = font * 1.4 + longest * font * 0.56;
  const right = width - font;
  const floor = bottom - font * 1.8;
  const along = (value) => (value - low) / (high - low);
  const px = (value) => (across ? left + along(value) * (right - left) : floor - along(value) * (floor - top));
  marks.forEach((value, index) => {
    const at = px(value);
    out.append(svg('line', across ? { x1: at, x2: at, y1: top, y2: floor, stroke: '#e0e0e0' } : { x1: left, x2: right, y1: at, y2: at, stroke: '#e0e0e0' }));
    if (across) label(at, floor + font * 1.4, tickText[index], { 'text-anchor': 'middle' });
    else label(left - font * 0.6, at + font * 0.35, tickText[index], { 'text-anchor': 'end' });
  });
  const length = across ? floor - top : right - left;
  const slot = length / Math.max(1, count);
  const start = (index) => (across ? floor - (index + 1) * slot : left + index * slot);
  const fits = Math.max(1, Math.ceil((across ? font * 1.5 : Math.min(12, Math.max(...names.map((name) => String(name).length))) * font * 0.6) / slot));
  names.forEach((name, index) => {
    if (index % fits) return;
    const at = start(index) + slot / 2;
    if (across) label(left - font * 0.6, at + font * 0.35, short(name, 18), { 'text-anchor': 'end' });
    else label(at, floor + font * 1.4, short(name, 14), { 'text-anchor': 'middle' });
  });
  const reach = { up: new Array(count).fill(0), down: new Array(count).fill(0) };
  const totals = full ? Array.from({ length: count }, (_, index) => series.reduce((sum, item) => sum + Math.abs(item.values[index] || 0), 0) || 1) : null;
  // From where to where a value of a stack reaches.
  const span = (value, index) => {
    const share = totals ? value / totals[index] : value;
    if (!stacked) return [0, share];
    const side = share >= 0 ? 'up' : 'down';
    const from = reach[side][index];
    reach[side][index] += share;
    return [from, reach[side][index]];
  };
  for (const item of [...bars, ...series.filter((one) => one.kind !== 'bar')]) {
    if (item.kind === 'bar') {
      const lanes = stacked ? 1 : bars.length;
      const thick = (slot * 0.7) / lanes;
      const lane = stacked ? 0 : bars.indexOf(item);
      item.values.forEach((value, index) => {
        if (!Number.isFinite(value)) return;
        const [from, to] = span(value, index).map(px);
        const at = start(index) + slot * 0.15 + (across ? lanes - 1 - lane : lane) * thick;
        const size = Math.max(0.5, Math.abs(to - from));
        out.append(svg('rect', { ...(across ? { x: Math.min(from, to), y: at, width: size, height: thick } : { x: at, y: Math.min(from, to), width: thick, height: size }), fill: item.pieces.get(index) || item.colour }));
      });
      continue;
    }
    const numbers = item.labels.map(Number);
    const spread = item.kind === 'dots' && numbers.length && numbers.every(Number.isFinite) ? [Math.min(...numbers), Math.max(...numbers)] : null;
    const line = item.values.map((value, index) => {
      if (!Number.isFinite(value)) return null;
      const [from, to] = span(value, index);
      const x = spread ? left + ((numbers[index] - spread[0]) / (spread[1] - spread[0] || 1)) * (right - left) : start(index) + slot / 2;
      return [x, px(to), px(from)];
    }).filter(Boolean);
    const path = line.map(([x, y], index) => `${index ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
    if (item.kind === 'area' && line.length) out.append(svg('path', { d: `${path}${[...line].reverse().map(([x, , y]) => `L${x.toFixed(1)} ${y.toFixed(1)}`).join('')}Z`, fill: item.colour, 'fill-opacity': 0.75 }));
    else if (item.kind === 'line') out.append(svg('path', { d: path, fill: 'none', stroke: item.colour, 'stroke-width': Math.max(1.5, font / 6), 'stroke-linejoin': 'round' }));
    if (item.kind !== 'area' && line.length <= 200) for (const [x, y] of line) out.append(svg('circle', { cx: x, cy: y, r: font / 4, fill: item.colour }));
  }
  out.append(svg('line', across ? { x1: px(0), x2: px(0), y1: top, y2: floor, stroke: '#bfbfbf' } : { x1: left, x2: right, y1: px(0), y2: px(0), stroke: '#bfbfbf' }));
  return out;
}
