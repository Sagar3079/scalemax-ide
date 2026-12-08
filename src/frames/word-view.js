/** A Word document, laid out as pages by docx-preview: its styles, tables, pictures, headers and notes. */
import { ViewError } from './document.js';
import { JSZip, renderWord } from './vendor/office.js';
import { checkSizes } from './ooxml.js';

export async function open({ bytes, stage, show }) {
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new ViewError('This document is damaged or locked with a password, so it cannot be shown here.');
  }
  checkSizes(zip);
  const paper = document.createElement('div');
  paper.className = 'word';
  await renderWord(bytes, paper, paper, {
    className: 'docx', inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: false, experimental: true,
    renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true, renderComments: false, renderChanges: false,
    // Pieces of other files inside it (HTML) are not shown.
    renderAltChunks: false,
  });
  const pages = [...paper.querySelectorAll('section.docx')];
  if (!pages.length) throw new ViewError('There is nothing in this document.');
  stage.replaceChildren(paper);
  for (const page of pages) page.classList.add('page');
  const width = Math.max(...pages.map((page) => page.offsetWidth), 300);
  show({
    pages, width, largest: 1.1,
    layout(scale) { paper.style.zoom = String(scale); },
  });
}
