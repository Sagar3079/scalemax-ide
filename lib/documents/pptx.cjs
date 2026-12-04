'use strict';

// PowerPoint presentations (.pptx) with PptxGenJS (lib/vendor/documents.cjs), in one restrained
// built-in theme: 16:9, white slides, dark text, one accent colour (a thin bar at the top, the
// table header), Calibri, slide numbers. Slides:
//   { layout: 'title', title, subtitle? }
//   { layout: 'bullets', title, bullets: [text | { text, level? }] }
//   { layout: 'two_column', title, left: { heading?, bullets }, right: { heading?, bullets } }
//   { layout: 'image', title?, image: path, alt?, caption? }
//   { layout: 'table', title, header?: [text], rows: [[text]] }
// and every slide may have `notes` (speaker notes). Bullet text takes the inline markup of the
// block model (**bold**, *italic*, [label](https://…)).

const { DocumentError, LIMITS, isRecord, text, oneOf, list, whole, fitImage } = require('./common.cjs');
const { parseInline, plain } = require('./blocks.cjs');
const { vendor } = require('./vendor.cjs');

const LAYOUTS = ['title', 'bullets', 'two_column', 'image', 'table'];
const ACCENTS = { blue: '2563EB', teal: '0F766E', green: '15803D', purple: '7C3AED', orange: 'C2410C', gray: '4B5563' };
const INK = '1F2937';
const MUTED = '6B7280';
const FONT = 'Calibri';
// LAYOUT_WIDE: 13.333 × 7.5 inches.
const WIDTH = 13.333;

function bulletList(value, name, count) {
  return list(value, name, { max: LIMITS.slideBullets }).map((item, index) => {
    const where = `${name}[${index}]`;
    if (typeof item === 'string' || typeof item === 'number') return { level: 0, runs: parseInline(count(text(item, where, { max: 2000, required: true }))) };
    if (!isRecord(item)) throw new DocumentError(`"${where}" must be text or { text, level }.`);
    return { level: whole(item.level, `${where}.level`, { min: 0, max: 2, fallback: 0 }), runs: parseInline(count(text(item.text, `${where}.text`, { max: 2000, required: true }))) };
  });
}

function column(value, name, count) {
  if (!isRecord(value)) throw new DocumentError(`"${name}" must be { heading?, bullets }.`);
  return { heading: count(text(value.heading, `${name}.heading`, { max: 200 })).trim(), bullets: bulletList(value.bullets, `${name}.bullets`, count) };
}

/** The checked presentation: { title, author, accent, slides }. */
function normalizePresentation(input) {
  if (!isRecord(input)) throw new DocumentError('The presentation must be an object with "slides".');
  let used = 0;
  const count = (value) => {
    used += value.length;
    if (used > LIMITS.totalChars) throw new DocumentError('The presentation has too much text; split it up.', 'TOO_LARGE');
    return value;
  };
  const slides = list(input.slides, 'slides', { max: LIMITS.slides }).map((slide, index) => {
    const where = `slides[${index}]`;
    if (!isRecord(slide)) throw new DocumentError(`"${where}" must be an object with a "layout".`);
    const layout = oneOf(slide.layout, `${where}.layout`, LAYOUTS, slide.bullets ? 'bullets' : undefined);
    if (!layout) throw new DocumentError(`"${where}.layout" must be one of ${LAYOUTS.map((item) => `"${item}"`).join(', ')}.`);
    const title = count(text(slide.title, `${where}.title`, { max: 300, required: layout !== 'image' })).trim();
    const notes = count(text(slide.notes, `${where}.notes`, { max: 10_000 }));
    const base = { layout, title, notes };
    if (layout === 'title') return { ...base, subtitle: count(text(slide.subtitle, `${where}.subtitle`, { max: 500 })).trim() };
    if (layout === 'bullets') return { ...base, bullets: bulletList(slide.bullets, `${where}.bullets`, count) };
    if (layout === 'two_column') return { ...base, left: column(slide.left, `${where}.left`, count), right: column(slide.right, `${where}.right`, count) };
    if (layout === 'image') {
      return {
        ...base,
        image: text(slide.image, `${where}.image`, { max: 1024, required: true }).trim(),
        alt: count(text(slide.alt, `${where}.alt`, { max: 1000 })),
        caption: count(text(slide.caption, `${where}.caption`, { max: 500 })).trim(),
      };
    }
    const rows = list(slide.rows, `${where}.rows`, { max: LIMITS.slideTableRows }).map((row, r) => list(row, `${where}.rows[${r}]`, { max: LIMITS.slideTableColumns }).map((cell, c) => count(text(cell, `${where}.rows[${r}][${c}]`, { max: 500 }))));
    const header = slide.header === undefined || slide.header === null ? null : list(slide.header, `${where}.header`, { max: LIMITS.slideTableColumns }).map((cell, c) => count(text(cell, `${where}.header[${c}]`, { max: 200 })));
    const columns = Math.max(header ? header.length : 0, ...rows.map((row) => row.length));
    if (!columns) throw new DocumentError(`"${where}" needs rows.`);
    const pad = (row) => [...row, ...Array.from({ length: columns - row.length }, () => '')];
    return { ...base, header: header ? pad(header) : null, rows: rows.map(pad), columns };
  });
  if (!slides.length) throw new DocumentError('"slides" must not be empty.');
  if (slides.filter((slide) => slide.layout === 'image').length > LIMITS.images) throw new DocumentError(`A presentation may have at most ${LIMITS.images} images.`);
  return {
    title: count(text(input.title, 'title', { max: 300 })).trim(),
    author: text(input.author, 'author', { max: 200 }).trim(),
    accent: oneOf(input.accent, 'accent', Object.keys(ACCENTS), 'blue'),
    slides,
  };
}

// Bullets → PptxGenJS text runs: one paragraph per bullet, its level as the indent.
function bulletRuns(bullets, size) {
  const runs = [];
  for (const bullet of bullets) {
    bullet.runs.forEach((run, index) => {
      runs.push({
        text: run.text,
        options: {
          // Paragraph options on its first run only: each of them starts a new paragraph.
          ...(index === 0 ? { bullet: { indent: 18 }, indentLevel: bullet.level, paraSpaceAfter: 6 } : {}),
          fontSize: Math.max(12, size - bullet.level * 2),
          bold: run.bold || undefined,
          italic: run.italic || undefined,
          ...(run.code ? { fontFace: 'Consolas' } : {}),
          ...(run.link ? { hyperlink: { url: run.link } } : {}),
          breakLine: index === bullet.runs.length - 1,
        },
      });
    });
  }
  return runs;
}

/**
 * @param {object} model normalizePresentation()
 * @param {Map<string, {bytes: Buffer, info: object}>} images
 * @returns {Promise<Buffer>}
 */
async function writePptx(model, images = new Map()) {
  const { PptxGenJS } = vendor();
  const pptx = new PptxGenJS();
  const accent = ACCENTS[model.accent];
  pptx.layout = 'LAYOUT_WIDE';
  pptx.company = '';
  if (model.title) pptx.title = model.title;
  if (model.author) pptx.author = model.author;
  pptx.theme = { headFontFace: FONT, bodyFontFace: FONT };
  pptx.defineSlideMaster({
    title: 'SCALEMAX',
    background: { color: 'FFFFFF' },
    objects: [{ rect: { x: 0, y: 0, w: WIDTH, h: 0.12, fill: { color: accent }, line: { color: accent } } }],
    slideNumber: { x: WIDTH - 1.1, y: 6.95, w: 0.6, h: 0.35, fontFace: FONT, fontSize: 10, color: MUTED, align: 'right' },
  });
  const heading = (slide, title) => slide.addText(title, { x: 0.6, y: 0.4, w: WIDTH - 1.2, h: 0.9, fontFace: FONT, fontSize: 30, bold: true, color: INK, valign: 'middle', fit: 'shrink' });
  for (const item of model.slides) {
    const slide = pptx.addSlide({ masterName: 'SCALEMAX' });
    if (item.layout === 'title') {
      slide.addText(item.title, { x: 0.9, y: 2.3, w: WIDTH - 1.8, h: 1.5, fontFace: FONT, fontSize: 40, bold: true, color: INK, align: 'left', valign: 'bottom', fit: 'shrink' });
      slide.addShape(pptx.ShapeType.rect, { x: 0.9, y: 3.95, w: 1.2, h: 0.06, fill: { color: accent }, line: { color: accent } });
      if (item.subtitle) slide.addText(item.subtitle, { x: 0.9, y: 4.15, w: WIDTH - 1.8, h: 1.0, fontFace: FONT, fontSize: 20, color: MUTED, align: 'left', valign: 'top', fit: 'shrink' });
    } else if (item.layout === 'bullets') {
      heading(slide, item.title);
      if (item.bullets.length) slide.addText(bulletRuns(item.bullets, 20), { x: 0.7, y: 1.5, w: WIDTH - 1.4, h: 5.3, fontFace: FONT, color: INK, valign: 'top', fit: 'shrink' });
    } else if (item.layout === 'two_column') {
      heading(slide, item.title);
      const half = (WIDTH - 1.4 - 0.4) / 2;
      [item.left, item.right].forEach((side, index) => {
        const x = 0.7 + index * (half + 0.4);
        let y = 1.5;
        if (side.heading) {
          slide.addText(side.heading, { x, y, w: half, h: 0.5, fontFace: FONT, fontSize: 20, bold: true, color: accent, valign: 'top', fit: 'shrink' });
          y += 0.6;
        }
        if (side.bullets.length) slide.addText(bulletRuns(side.bullets, 18), { x, y, w: half, h: 6.8 - y, fontFace: FONT, color: INK, valign: 'top', fit: 'shrink' });
      });
    } else if (item.layout === 'image') {
      if (item.title) heading(slide, item.title);
      const image = images.get(item.image);
      if (!image) throw new DocumentError(`The image ${item.image} was not loaded.`);
      const top = item.title ? 1.45 : 0.5;
      const bottom = item.caption ? 6.3 : 6.85;
      const box = { width: WIDTH - 1.4, height: bottom - top };
      // Inches at 100 "pixels" per inch: only the shape matters.
      const size = fitImage({ width: image.info.width, height: image.info.height }, { maxWidth: box.width * 100, maxHeight: box.height * 100 });
      const w = size.width / 100;
      const h = size.height / 100;
      slide.addImage({ data: `${image.info.mime};base64,${image.bytes.toString('base64')}`, x: (WIDTH - w) / 2, y: top + (box.height - h) / 2, w, h, altText: item.alt || item.caption || item.title || '' });
      if (item.caption) slide.addText(item.caption, { x: 0.7, y: 6.35, w: WIDTH - 1.4, h: 0.45, fontFace: FONT, fontSize: 14, italic: true, color: MUTED, align: 'center', fit: 'shrink' });
    } else if (item.layout === 'table') {
      heading(slide, item.title);
      const rows = [];
      const cellText = (value, header) => ({ text: plain(parseInline(value)), options: header ? { bold: true, color: 'FFFFFF', fill: { color: accent } } : {} });
      if (item.header) rows.push(item.header.map((value) => cellText(value, true)));
      for (const row of item.rows) rows.push(row.map((value) => cellText(value, false)));
      const fontSize = rows.length > 15 ? 11 : rows.length > 10 ? 12 : 14;
      slide.addTable(rows, { x: 0.7, y: 1.5, w: WIDTH - 1.4, fontFace: FONT, fontSize, color: INK, border: { type: 'solid', pt: 0.75, color: 'D0D7DE' }, valign: 'middle', autoPage: false });
    }
    if (item.notes) slide.addNotes(item.notes);
  }
  return Buffer.from(await pptx.write({ outputType: 'nodebuffer' }));
}

module.exports = { normalizePresentation, writePptx, ACCENTS, LAYOUTS };
