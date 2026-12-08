/**
 * What can be done with a picture or video the app keeps (src/media-ui.js, src/viewer-ui.js and
 * src/context-ui.js share this): its address, Download, Download all, Copy picture and dragging
 * it out of the window. Files are named by id only; main reads, copies and saves them.
 * Also the icons and buttons of the pictures' own controls. DOM by createElement only.
 */

const MEDIA_ID = /^m-[a-f0-9]{16}$/;
const SVG = 'http://www.w3.org/2000/svg';

/** 24 px line icons (drawn by viewer.css .media-icon). */
const ICONS = {
  download: 'M12 4v11m0 0-4.2-4.2M12 15l4.2-4.2M5 19.5h14',
  copy: 'M9 9V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3M6 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  edit: 'm14.5 5.5 4 4M4.5 19.5l1-4.2L16 4.8a1.8 1.8 0 0 1 2.6 0l.6.6a1.8 1.8 0 0 1 0 2.6L8.7 18.5Z',
  animate: 'M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM10.2 9.2v5.6l4.8-2.8Z',
  again: 'M19.5 12a7.5 7.5 0 1 1-2.3-5.4M19.5 4.5v4.2h-4.2',
  close: 'M6 6l12 12M18 6 6 18',
  prev: 'm14.5 5.5-6.5 6.5 6.5 6.5',
  next: 'm9.5 5.5 6.5 6.5-6.5 6.5',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  expand: 'M9 4H4v5M15 4h5v5M20 15v5h-5M4 15v5h5',
  shrink: 'M4 9h5V4M20 9h-5V4M15 20v-5h5M9 20v-5H4',
  play: 'M8 5.5v13l10.5-6.5Z',
  pause: 'M8.5 5.5v13M15.5 5.5v13',
  sound: 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5ZM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11',
  muted: 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5ZM16 9.8l4.4 4.4M20.4 9.8 16 14.2',
  picture: 'M5.5 5h13a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9 11.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2ZM20.5 15.5 16 11l-8 8',
  broken: 'M5.5 5h13a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9.5 9.5l5 5M14.5 9.5l-5 5',
  wallet: 'M4 8a2 2 0 0 1 2-2h11v3M4 8v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2H5.2A1.2 1.2 0 0 1 4 8ZM16 14h.01',
};

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') node.type = 'button';
  return node;
}

export function mediaIcon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', `media-icon is-${name}`);
  const line = document.createElementNS(SVG, 'path');
  line.setAttribute('d', ICONS[name] || ICONS.picture);
  svg.append(line);
  return svg;
}

/** A button with an icon, and its words beside it unless `iconOnly` (then they are its hint). */
export function mediaButton(name, label, run, { className = 'media-act', iconOnly = false, hint = '' } = {}) {
  const button = element('button', className);
  button.append(mediaIcon(name));
  if (iconOnly) {
    button.setAttribute('aria-label', label);
    button.title = hint || label;
  } else {
    button.append(element('span', '', label));
    if (hint) button.title = hint;
  }
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    run(event, button);
  });
  return button;
}

/** The icon of a button changes for a moment ("copied"), then comes back. */
export function flashIcon(button, name, back) {
  const swap = (to) => button.querySelector('.media-icon')?.replaceWith(mediaIcon(to));
  swap(name);
  window.setTimeout(() => { if (button.isConnected) swap(back); }, 1600);
}

export function mediaBridge() {
  return window.scalemaxAPI?.media || null;
}

/** The address a kept picture or video is shown from ('' for anything that is no media id). */
export function mediaUrl(id) {
  if (typeof id !== 'string' || !MEDIA_ID.test(id)) return '';
  // The browser preview keeps its demo pictures elsewhere (src/web-shim.js); the app has no such method.
  return mediaBridge()?.previewUrl?.(id) || `scalemax-media://${id}/`;
}

async function ask(run) {
  try {
    return await run();
  } catch (error) {
    return { ok: false, error: { message: error?.message || '' } };
  }
}

function toastSaved(app, data, text) {
  const bridge = mediaBridge();
  const show = data?.savedId && bridge?.reveal ? { action: { label: 'Show in folder', run: () => void bridge.reveal({ id: data.savedId }) } } : undefined;
  app.showToast(text, show);
}

/** Saves one picture or video where the user chooses. Resolves true when it was saved. */
export async function downloadMedia(app, id) {
  const bridge = mediaBridge();
  if (!bridge?.save) {
    app.showToast('Saving files needs the desktop app');
    return false;
  }
  const result = await ask(() => bridge.save({ id }));
  if (!result?.ok) {
    app.showToast(result?.error?.message || 'It could not be saved. Try again, or choose another folder.');
    return false;
  }
  if (!result.data?.saved) return false;
  toastSaved(app, result.data, `Saved ${result.data.name}`);
  return true;
}

/** Saves several at once into a folder the user chooses. */
export async function downloadAllMedia(app, ids) {
  const bridge = mediaBridge();
  if (!bridge?.saveAll) {
    app.showToast('Saving files needs the desktop app');
    return false;
  }
  const result = await ask(() => bridge.saveAll({ ids }));
  if (!result?.ok) {
    app.showToast(result?.error?.message || 'They could not be saved. Try again, or choose another folder.');
    return false;
  }
  if (!result.data?.saved) return false;
  const { count, folder } = result.data;
  toastSaved(app, result.data, `Saved ${count} file${count === 1 ? '' : 's'} in ${folder}`);
  return true;
}

// Where `picture` (an <img>) can be pointed at on the screen, when nothing lies over it: main
// copies kinds it cannot read itself (WebP, GIF) the way the page shows them.
function spotOn(picture) {
  if (!picture?.isConnected || !picture.naturalWidth) return null;
  const box = picture.getBoundingClientRect();
  const x = Math.round((Math.max(box.left, 0) + Math.min(box.right, window.innerWidth)) / 2);
  const y = Math.round((Math.max(box.top, 0) + Math.min(box.bottom, window.innerHeight)) / 2);
  return document.elementFromPoint(x, y) === picture ? { x, y } : null;
}

/** Puts a kept picture on the clipboard. Resolves true when it is there. */
export async function copyMedia(app, id, picture = null) {
  const bridge = mediaBridge();
  if (!bridge?.copy) {
    app.showToast('Copying pictures needs the desktop app');
    return false;
  }
  const at = spotOn(picture);
  const result = await ask(() => bridge.copy({ id, ...(at ? { at } : {}) }));
  if (!result?.ok) {
    app.showToast(result?.error?.message || 'The picture could not be copied. Download it instead.');
    return false;
  }
  app.showToast('Picture copied. Paste it anywhere.');
  return true;
}

/** Lets `node` be dragged out of the window, to the desktop or another app, as the file itself. */
export function dragOut(node, id) {
  node.draggable = true;
  node.addEventListener('dragstart', (event) => {
    const bridge = mediaBridge();
    if (!bridge?.drag) return;
    // The system's own file drag takes over from the page's.
    event.preventDefault();
    void ask(() => bridge.drag({ id }));
  });
}
