/**
 * A PDF, drawn page by page with pdf.js: only the pages near the window are drawn, sharp at every
 * zoom, with their words over them to select and copy, and links that work.
 */
import { el, goTo, ViewError } from './document.js';
import * as pdfjs from './vendor/pdfjs/pdf.mjs';

const here = (path) => new URL(`./vendor/pdfjs/${path}`, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = here('pdf.worker.mjs');

// CSS pixels per point.
const PX = 96 / 72;
// Pages kept drawn around the one on screen; a canvas holds at most this many pixels.
const KEPT = 8;
const MAX_PIXELS = 16_000_000;

// A locked PDF asks for its password here; it stays in this frame.
function askPassword(message, wrong) {
  return new Promise((resolve) => {
    const form = el('form', 'password');
    const label = el('label', '', wrong ? 'That password did not open it. Try again.' : 'This PDF is locked. Type its password to see it.');
    const input = el('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.id = 'password';
    label.htmlFor = 'password';
    const go = el('button', 'password-open', 'Open');
    go.type = 'submit';
    form.append(label, input, go);
    message.replaceChildren(form);
    message.hidden = false;
    input.focus();
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      form.remove();
      resolve(input.value);
    });
  });
}

export async function open({ bytes, stage, show, message }) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), cMapUrl: here('cmaps/'), cMapPacked: true, standardFontDataUrl: here('fonts/'), wasmUrl: here('wasm/'), iccUrl: here('iccs/'),
    useWorkerFetch: false, enableXfa: false,
  });
  task.onPassword = async (answer, reason) => answer(await askPassword(message, reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD));
  let pdf;
  try {
    pdf = await task.promise;
  } catch (error) {
    if (error?.name === 'InvalidPDFException') throw new ViewError('This PDF is damaged, so it cannot be shown.');
    throw error;
  }
  const first = await pdf.getPage(1);
  const size = (page) => { const { width, height } = page.getViewport({ scale: PX }); return { width, height }; };
  const usual = size(first);
  const pages = Array.from({ length: pdf.numPages }, (_, index) => {
    const box = el('section', 'page pdf-page');
    box.setAttribute('aria-label', `Page ${index + 1}`);
    return { box, index, size: usual, page: null, canvas: null, drawn: 0, task: null, words: null };
  });
  stage.replaceChildren(...pages.map((item) => item.box));
  let scale = 1;
  const measure = (item) => {
    item.box.style.width = `${Math.floor(item.size.width * scale)}px`;
    item.box.style.height = `${Math.floor(item.size.height * scale)}px`;
    item.box.style.setProperty('--total-scale-factor', String(scale * PX));
  };

  async function draw(item) {
    if (Math.abs(item.drawn - scale) < 0.001) return;
    item.drawn = scale;
    item.task?.cancel();
    const wanted = scale;
    if (!item.page) {
      item.page = await pdf.getPage(item.index + 1);
      const real = size(item.page);
      if (Math.abs(real.width - item.size.width) > 1 || Math.abs(real.height - item.size.height) > 1) {
        item.size = real;
        measure(item);
      }
      if (wanted !== scale) return;
    }
    const viewport = item.page.getViewport({ scale: wanted * PX });
    const sharp = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)));
    const canvas = el('canvas', 'pdf-canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width * sharp));
    canvas.height = Math.max(1, Math.floor(viewport.height * sharp));
    item.task = item.page.render({ canvas, viewport, transform: sharp === 1 ? null : [sharp, 0, 0, sharp, 0, 0] });
    try {
      await item.task.promise;
    } catch (error) {
      if (error?.name !== 'RenderingCancelledException') {
        console.error(error);
        item.box.classList.add('is-drawn');
      }
      return;
    }
    if (item.drawn !== wanted) return;
    item.canvas?.remove();
    item.canvas = canvas;
    item.box.prepend(canvas);
    item.box.classList.add('is-drawn');
    if (!item.words) await words(item, viewport);
  }

  // The words, invisible over the picture of the page, and the links.
  async function words(item, viewport) {
    const layer = el('div', 'textLayer');
    item.words = layer;
    item.box.append(layer);
    try {
      await new pdfjs.TextLayer({ textContentSource: item.page.streamTextContent(), container: layer, viewport }).render();
      const natural = item.page.getViewport({ scale: 1 });
      for (const note of await item.page.getAnnotations()) {
        if (note.subtype !== 'Link' || (!note.url && !note.dest)) continue;
        const [x1, y1] = natural.convertToViewportPoint(note.rect[0], note.rect[1]);
        const [x2, y2] = natural.convertToViewportPoint(note.rect[2], note.rect[3]);
        const link = el('a', 'pdf-link');
        link.style.left = `${(Math.min(x1, x2) / natural.width) * 100}%`;
        link.style.top = `${(Math.min(y1, y2) / natural.height) * 100}%`;
        link.style.width = `${(Math.abs(x2 - x1) / natural.width) * 100}%`;
        link.style.height = `${(Math.abs(y2 - y1) / natural.height) * 100}%`;
        link.href = note.url || '#';
        link.title = note.url || '';
        if (!note.url) {
          link.addEventListener('click', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const dest = typeof note.dest === 'string' ? await pdf.getDestination(note.dest) : note.dest;
            if (Array.isArray(dest) && dest[0]) goTo(typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]));
          });
        }
        item.box.append(link);
      }
    } catch (error) {
      console.error(error);
    }
  }

  const near = new Set();
  let timer = 0;
  function refresh(delay = 0) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const wanted = [...near].sort((one, two) => one.index - two.index);
      for (const item of wanted) if (near.has(item)) await draw(item).catch((error) => console.error(error));
      // Far from the window: the picture goes, the words (which are light) stay.
      const at = wanted[Math.floor(wanted.length / 2)]?.index ?? 0;
      for (const item of pages) {
        if (near.has(item) || !item.canvas || Math.abs(item.index - at) <= KEPT) continue;
        item.canvas.remove();
        item.canvas.width = 0;
        item.canvas = null;
        item.drawn = 0;
        item.box.classList.remove('is-drawn');
        item.page?.cleanup();
      }
    }, delay);
  }
  const watcher = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const item = pages[Number(entry.target.dataset.index)];
      if (entry.isIntersecting) near.add(item);
      else near.delete(item);
    }
    refresh(30);
  }, { root: stage, rootMargin: '60% 0px' });
  for (const item of pages) {
    item.box.dataset.index = String(item.index);
    watcher.observe(item.box);
  }

  show({
    pages: pages.map((item) => item.box),
    width: usual.width,
    largest: 1.15,
    layout(next) {
      scale = next;
      for (const item of pages) measure(item);
      refresh(120);
    },
  });
}
