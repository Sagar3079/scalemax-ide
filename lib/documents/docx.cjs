'use strict';

// A Word document (.docx) from the block model (lib/documents/blocks.cjs), with the docx library
// (lib/vendor/documents.cjs). Images come in as bytes the tool read from the folder.

const { vendor } = require('./vendor.cjs');
const { fitImage, DocumentError } = require('./common.cjs');
const { plain } = require('./blocks.cjs');

// Page sizes in twips (1/1440 inch), portrait; margins of one inch.
const PAGES = { A4: { width: 11906, height: 16838 }, Letter: { width: 12240, height: 15840 } };
const MARGIN = 1440;
const PX_PER_TWIP = 96 / 1440;
const HEADING_SIZES = [32, 26, 24, 22];

/** The text area of a page, in twips and in pixels (images are sized in pixels). */
function textArea(model) {
  const page = PAGES[model.pageSize];
  const landscape = model.orientation === 'landscape';
  const width = (landscape ? page.height : page.width) - 2 * MARGIN;
  const height = (landscape ? page.width : page.height) - 2 * MARGIN;
  return { width, height, widthPx: Math.floor(width * PX_PER_TWIP), heightPx: Math.floor(height * PX_PER_TWIP) };
}

/**
 * @param {object} model normalizeDocument()
 * @param {Map<string, {bytes: Buffer, info: {type: string, width: number, height: number}}>} images
 * @returns {Promise<Buffer>}
 */
async function writeDocx(model, images = new Map()) {
  const d = vendor().docx;
  const area = textArea(model);
  const inline = (runs, extra = {}) => runs.map((run) => {
    const options = { text: run.text, bold: run.bold || extra.bold || undefined, italics: run.italic || extra.italic || undefined, ...(run.code ? { font: 'Consolas' } : {}), ...(extra.size ? { size: extra.size } : {}), ...(extra.color ? { color: extra.color } : {}) };
    if (!run.link) return new d.TextRun(options);
    return new d.ExternalHyperlink({ link: run.link, children: [new d.TextRun({ ...options, style: 'Hyperlink' })] });
  });
  const children = [];
  if (model.title) children.push(new d.Paragraph({ heading: d.HeadingLevel.TITLE, children: [new d.TextRun(model.title)] }));
  let orderedLists = 0;
  for (const item of model.blocks) {
    if (item.type === 'heading') {
      children.push(new d.Paragraph({ heading: d.HeadingLevel[`HEADING_${item.level}`], children: inline(item.runs) }));
    } else if (item.type === 'paragraph') {
      const alignment = item.align ? { left: d.AlignmentType.LEFT, center: d.AlignmentType.CENTER, right: d.AlignmentType.RIGHT, justify: d.AlignmentType.JUSTIFIED }[item.align] : undefined;
      children.push(new d.Paragraph({ children: inline(item.runs), ...(alignment ? { alignment } : {}) }));
    } else if (item.type === 'list') {
      orderedLists += item.ordered ? 1 : 0;
      for (const entry of item.items) {
        children.push(new d.Paragraph({
          children: inline(entry.runs),
          ...(item.ordered ? { numbering: { reference: 'scalemax-ordered', level: entry.level, instance: orderedLists } } : { bullet: { level: entry.level } }),
        }));
      }
    } else if (item.type === 'table') {
      const columnWidth = Math.floor(area.width / item.columns);
      const row = (cells, header) => new d.TableRow({
        tableHeader: header || undefined,
        cantSplit: true,
        children: cells.map((runs) => new d.TableCell({
          children: [new d.Paragraph({ children: inline(runs, header ? { bold: true } : {}) })],
          ...(header ? { shading: { type: d.ShadingType.CLEAR, fill: 'F2F2F2', color: 'auto' } } : {}),
          margins: { top: 60, bottom: 60, left: 100, right: 100 },
        })),
      });
      children.push(new d.Table({
        width: { size: 100, type: d.WidthType.PERCENTAGE },
        columnWidths: Array.from({ length: item.columns }, () => columnWidth),
        rows: [...(item.header ? [row(item.header, true)] : []), ...item.rows.map((cells) => row(cells, false))],
      }));
      // Word joins two tables in a row into one: a paragraph keeps them apart.
      children.push(new d.Paragraph({ children: [] }));
    } else if (item.type === 'image') {
      const image = images.get(item.path);
      if (!image) throw new DocumentError(`The image ${item.path} was not loaded.`);
      const size = fitImage(image.info, { maxWidth: area.widthPx, maxHeight: area.heightPx, percent: item.width });
      children.push(new d.Paragraph({
        alignment: d.AlignmentType.CENTER,
        keepNext: item.caption.length > 0 || undefined,
        children: [new d.ImageRun({
          type: image.info.type,
          data: image.bytes,
          transformation: size,
          altText: { name: item.path.split('/').pop(), title: item.alt || plain(item.caption) || item.path, description: item.alt || plain(item.caption) || '' },
        })],
      }));
      if (item.caption.length) children.push(new d.Paragraph({ alignment: d.AlignmentType.CENTER, children: inline(item.caption, { italic: true, size: 18, color: '555555' }) }));
    } else if (item.type === 'page_break') {
      children.push(new d.Paragraph({ children: [new d.PageBreak()] }));
    }
  }
  const headers = model.header ? {
    default: new d.Header({ children: [new d.Paragraph({ alignment: d.AlignmentType.RIGHT, children: [new d.TextRun({ text: model.header, size: 18, color: '666666' })] })] }),
  } : undefined;
  const footerRuns = [];
  if (model.footer) footerRuns.push(new d.TextRun({ text: model.footer, size: 18, color: '666666' }));
  if (model.pageNumbers) {
    if (model.footer) footerRuns.push(new d.TextRun({ text: '   ·   ', size: 18, color: '666666' }));
    footerRuns.push(new d.TextRun({ children: ['Page ', d.PageNumber.CURRENT, ' of ', d.PageNumber.TOTAL_PAGES], size: 18, color: '666666' }));
  }
  const footers = footerRuns.length ? { default: new d.Footer({ children: [new d.Paragraph({ alignment: d.AlignmentType.CENTER, children: footerRuns })] }) } : undefined;
  const page = PAGES[model.pageSize];
  const document = new d.Document({
    creator: 'ScaleMax',
    title: model.title || undefined,
    styles: {
      default: {
        document: { run: { font: 'Calibri', size: 22 }, paragraph: { spacing: { after: 120, line: 276 } } },
        ...Object.fromEntries(HEADING_SIZES.map((size, index) => [`heading${index + 1}`, { run: { font: 'Calibri', size, bold: true, color: '1F2937' }, paragraph: { spacing: { before: 240, after: 120 } } }])),
        title: { run: { font: 'Calibri', size: 44, bold: true, color: '111827' }, paragraph: { spacing: { after: 240 } } },
      },
    },
    numbering: {
      config: [{
        reference: 'scalemax-ordered',
        levels: [['DECIMAL', '%1.'], ['LOWER_LETTER', '%2.'], ['LOWER_ROMAN', '%3.']].map(([format, label], level) => ({
          level,
          format: d.LevelFormat[format],
          text: label,
          alignment: d.AlignmentType.START,
          style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
        })),
      }],
    },
    sections: [{
      properties: {
        page: {
          size: { width: page.width, height: page.height, orientation: model.orientation === 'landscape' ? d.PageOrientation.LANDSCAPE : d.PageOrientation.PORTRAIT },
          margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN, header: 708, footer: 708 },
        },
      },
      ...(headers ? { headers } : {}),
      ...(footers ? { footers } : {}),
      children,
    }],
  });
  return d.Packer.toBuffer(document);
}

module.exports = { writeDocx, textArea };
