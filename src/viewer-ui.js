/**
 * The picture viewer: every picture and video of the app, large, over the whole window.
 *
 *   openViewer(app, items, index, { from })
 *     items: [{
 *       src,                     what the page may show: scalemax-media:, data:image/… or a file of the app
 *       kind: 'image' | 'video', 'image' when left out
 *       name?, detail?,          the words at the top (the prompt or the file's name) and under them
 *       mediaId?,                a file the app keeps: Copy (pictures) and Download are there by themselves
 *       at?, autoplay?,          a video: where it starts, and whether it plays at once
 *       actions?: [{ label, icon?, hint?, disabled?, stays?, run(item) }]  more buttons; pressing one
 *                                closes the viewer first unless it `stays`
 *     }]
 *     index: the one to start with; from: the thumbnail it opens from (it grows out of it, and the
 *     focus goes back to it). Resolves to the open viewer ({ close() }), or null for no items.
 *
 * Zoom: a click on the picture, + and − (buttons and keys), the wheel and a trackpad pinch towards
 * the pointer, two fingers on a touch screen, 0 for the whole picture and 1 for its real size.
 * Drag to move. The arrow keys (or a sideways swipe) go through the items. Escape, the close
 * button or a click beside the picture closes. ⌘/Ctrl+C copies, ⌘/Ctrl+S saves.
 *
 * The arithmetic is src/viewer-math.mjs, the look src/viewer.css. DOM by createElement only;
 * positions through the style object, never a style attribute (CSP).
 */
import { copyMedia, downloadMedia, element, flashIcon, mediaButton, mediaIcon } from './media-actions.js';
import { createPlayer } from './player-ui.js';
import { approach, clampView, clickScale, fitScale, isZoomed, percentText, scaleLimits, stepScale, wheelFactor, zoomTo } from './viewer-math.mjs';

// The room a whole picture leaves for the bars above and below it and the arrows beside it.
const EDGE_X = 24;
const EDGE_X_ARROWS = 76;
const EDGE_Y = 72;
// A press that moved further than this is a drag, not a click.
const DRAG_PX = 4;
const DOUBLE_CLICK_MS = 320;
const PAN_STEP = 90;
// A sideways swipe this long goes to the next picture, once per swipe.
const SWIPE_PX = 90;
const SWIPE_REST_MS = 260;
const CLOSE_MS = 130;

let current = null;

const calm = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/** The items that can be shown (a source, and an image or a video). */
export function viewerItems(items) {
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item.src === 'string' && item.src)
    .map((item) => ({ ...item, kind: item.kind === 'video' ? 'video' : 'image' }));
}

class Viewer {
  constructor(app, items, index, from) {
    this.app = app;
    this.items = items;
    this.index = Math.min(items.length - 1, Math.max(0, Number.isInteger(index) ? index : 0));
    this.from = from || null;
    this.picture = null;
    this.player = null;
    this.size = null;
    this.view = { scale: 1, x: 0, y: 0 };
    this.target = this.view;
    this.frame = 0;
    this.lastFrame = 0;
    this.pointers = new Map();
    this.press = null;
    this.lastTap = 0;
    this.swipe = { sum: 0, at: 0, used: false };
    this.closed = false;
    this.build();
  }

  // ---- The window ----------------------------------------------------------------------

  build() {
    const dialog = element('dialog', 'viewer');
    dialog.setAttribute('aria-label', 'Picture viewer');
    this.dialog = dialog;

    this.stage = element('div', 'viewer-stage');
    this.note = element('div', 'viewer-note');
    this.note.setAttribute('role', 'status');

    const bar = element('div', 'viewer-bar');
    this.title = element('div', 'viewer-title');
    this.title.setAttribute('aria-live', 'polite');
    this.name = element('span', 'viewer-name');
    this.detail = element('span', 'viewer-detail');
    this.title.append(this.name, this.detail);
    this.actions = element('div', 'viewer-actions');
    this.closeButton = mediaButton('close', 'Close', () => this.close(), { className: 'viewer-btn', iconOnly: true, hint: 'Close (Esc)' });
    bar.append(this.title, this.actions, this.closeButton);

    this.prev = mediaButton('prev', 'Previous', () => this.go(-1), { className: 'viewer-nav is-prev', iconOnly: true });
    this.next = mediaButton('next', 'Next', () => this.go(1), { className: 'viewer-nav is-next', iconOnly: true });

    this.zoomBar = element('div', 'viewer-zoom');
    this.zoomBar.setAttribute('role', 'group');
    this.zoomBar.setAttribute('aria-label', 'Zoom');
    this.zoomOut = mediaButton('minus', 'Zoom out', () => this.step(-1), { className: 'viewer-btn', iconOnly: true, hint: 'Zoom out (−)' });
    this.percent = element('button', 'viewer-percent', '100%');
    this.percent.addEventListener('click', () => this.toggleSize());
    this.zoomIn = mediaButton('plus', 'Zoom in', () => this.step(1), { className: 'viewer-btn', iconOnly: true, hint: 'Zoom in (+)' });
    this.zoomBar.append(this.zoomOut, this.percent, this.zoomIn);

    dialog.append(this.stage, this.note, bar, this.prev, this.next, this.zoomBar);

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });
    dialog.addEventListener('close', () => this.gone());
    dialog.addEventListener('keydown', (event) => this.onKey(event));
    dialog.addEventListener('wheel', (event) => this.onWheel(event), { passive: false });
    this.stage.addEventListener('pointerdown', (event) => this.onDown(event));
    this.stage.addEventListener('pointermove', (event) => this.onMove(event));
    for (const name of ['pointerup', 'pointercancel']) this.stage.addEventListener(name, (event) => this.onUp(event));
    this.onResize = () => this.refit();
    window.addEventListener('resize', this.onResize);
  }

  open() {
    this.opener = this.from || document.activeElement;
    document.body.append(this.dialog);
    this.dialog.showModal();
    // The keys work at once and no button is ringed: the focus is on the sheet itself.
    this.dialog.tabIndex = -1;
    this.dialog.focus({ preventScroll: true });
    this.show();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (document.fullscreenElement && this.dialog.contains(document.fullscreenElement)) void document.exitFullscreen?.();
    this.player?.pause();
    if (calm()) {
      this.finish();
      return;
    }
    this.dialog.classList.add('is-closing');
    window.setTimeout(() => this.finish(), CLOSE_MS);
  }

  finish() {
    if (this.dialog.open) this.dialog.close();
    this.gone();
  }

  // Closed, by whatever way (the dialog's own "close" comes a moment after finish()).
  gone() {
    if (this.removed) return;
    this.removed = true;
    this.closed = true;
    if (current === this) current = null;
    this.clear();
    if (this.frame) window.cancelAnimationFrame(this.frame);
    window.removeEventListener('resize', this.onResize);
    // A toast that was shown over the viewer lives in it until it fades (app.showToast).
    const toast = this.dialog.querySelector('#toast');
    if (toast) document.body.append(toast);
    this.dialog.remove();
    this.giveFocusBack();
  }

  giveFocusBack() {
    let target = this.opener;
    // The chat may have been drawn again meanwhile: the same picture's button in it.
    if (!target?.isConnected) {
      const id = this.items[this.index]?.mediaId;
      target = id ? document.querySelector(`[data-media-id="${CSS.escape(id)}"]`) : null;
    }
    (target || document.querySelector('#chat-input'))?.focus?.({ preventScroll: true });
  }

  // ---- One item ------------------------------------------------------------------------

  clear() {
    this.player?.destroy();
    this.player = null;
    this.picture = null;
    this.size = null;
    this.pointers.clear();
    this.press = null;
    this.stage.replaceChildren();
  }

  say(words, icon = '') {
    this.note.replaceChildren(...(icon ? [mediaIcon(icon)] : []), ...(words ? [element('span', '', words)] : []));
    this.note.hidden = !words;
  }

  get item() {
    return this.items[this.index];
  }

  show() {
    this.clear();
    this.say('');
    const item = this.item;
    const video = item.kind === 'video';
    this.dialog.dataset.kind = item.kind;
    this.dialog.classList.toggle('has-more', this.items.length > 1);
    this.prev.hidden = this.index === 0;
    this.next.hidden = this.index === this.items.length - 1;
    this.zoomBar.hidden = true;
    this.showTitle();
    this.showActions();
    if (video) this.showVideo(item);
    else this.showPicture(item);
    // The neighbours load ahead, so the arrows answer at once.
    for (const near of [this.items[this.index + 1], this.items[this.index - 1]]) {
      if (near?.kind === 'image') new Image().src = near.src;
    }
  }

  showTitle() {
    const item = this.item;
    const words = item.name || (item.kind === 'video' ? 'Video' : 'Picture');
    this.name.textContent = words;
    const size = this.size ? `${this.size.width} × ${this.size.height}` : '';
    const place = this.items.length > 1 ? `${this.index + 1} of ${this.items.length}` : '';
    this.detail.textContent = [place, item.detail || '', size].filter(Boolean).join('  ·  ');
  }

  showActions() {
    const item = this.item;
    const buttons = [];
    for (const action of Array.isArray(item.actions) ? item.actions : []) {
      if (typeof action?.run !== 'function' || !action.label) continue;
      const button = mediaButton(action.icon || 'picture', action.label, () => {
        if (!action.stays) this.close();
        action.run(item);
      }, { className: 'viewer-btn has-words', hint: action.hint || '' });
      button.disabled = action.disabled === true;
      buttons.push(button);
    }
    if (item.mediaId && item.kind === 'image') {
      this.copyButton = mediaButton('copy', 'Copy picture', () => void this.copy(), { className: 'viewer-btn', iconOnly: true });
      buttons.push(this.copyButton);
    }
    if (item.mediaId) buttons.push(mediaButton('download', 'Download', () => void this.download(), { className: 'viewer-btn', iconOnly: true }));
    this.actions.replaceChildren(...buttons);
  }

  async copy() {
    const item = this.item;
    if (!item.mediaId || item.kind !== 'image') return;
    if (await copyMedia(this.app, item.mediaId, this.picture) && this.copyButton?.isConnected) flashIcon(this.copyButton, 'check', 'copy');
  }

  async download() {
    if (this.item.mediaId) await downloadMedia(this.app, this.item.mediaId);
  }

  showVideo(item) {
    const player = createPlayer({
      src: item.src, label: item.name || 'Video', large: true, autoplay: item.autoplay === true, at: item.at || 0,
      onSize: (size) => {
        if (this.player !== player) return;
        this.size = size;
        this.showTitle();
      },
      onFail: () => {
        if (this.player !== player) return;
        player.node.hidden = true;
        this.say(item.mediaId ? 'This video cannot play here. Download it to watch it in another app.' : 'This video cannot play here.', 'broken');
      },
    });
    this.player = player;
    this.stage.append(player.node);
  }

  showPicture(item) {
    const picture = element('img', 'viewer-picture');
    picture.alt = item.name || 'Picture';
    picture.draggable = false;
    this.picture = picture;
    const waiting = window.setTimeout(() => { if (this.picture === picture && !this.size) this.say('Loading the picture…'); }, 400);
    picture.addEventListener('load', () => {
      window.clearTimeout(waiting);
      if (this.picture !== picture) return;
      this.say('');
      this.ready(picture);
    }, { once: true });
    picture.addEventListener('error', () => {
      window.clearTimeout(waiting);
      if (this.picture !== picture) return;
      picture.remove();
      this.picture = null;
      this.say('This picture is no longer on this computer.', 'broken');
    }, { once: true });
    this.stage.append(picture);
    picture.src = item.src;
  }

  ready(picture) {
    // A drawing without a size of its own (SVG) gets a sensible one.
    this.size = { width: picture.naturalWidth || 1024, height: picture.naturalHeight || 768 };
    picture.style.width = `${this.size.width}px`;
    picture.style.height = `${this.size.height}px`;
    const fit = { scale: fitScale(this.room(), this.size), x: 0, y: 0 };
    // The first one grows out of the thumbnail it was opened from.
    const start = this.startView(fit);
    this.view = start || fit;
    this.target = fit;
    this.lastFit = fit.scale;
    picture.classList.add('is-ready');
    this.zoomBar.hidden = false;
    this.showTitle();
    this.draw();
    if (start) this.run();
  }

  startView(fit) {
    const box = this.from?.getBoundingClientRect?.();
    this.from = null;
    if (!box?.width || !box.height || calm()) return null;
    // Scrolled (partly) out of sight: it simply appears.
    if (box.bottom < 0 || box.top > window.innerHeight) return null;
    const scale = Math.min(fit.scale, Math.max(box.width / this.size.width, box.height / this.size.height));
    const stage = this.stage?.getBoundingClientRect?.();
    const middle = stage?.height ? { x: stage.left + stage.width / 2, y: stage.top + stage.height / 2 } : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    return { scale, x: box.left + box.width / 2 - middle.x, y: box.top + box.height / 2 - middle.y };
  }

  go(direction) {
    const next = this.index + direction;
    if (this.closed || next < 0 || next >= this.items.length) return;
    const focused = document.activeElement;
    this.index = next;
    this.show();
    // The button pressed may be gone now (the last picture), or a button of the old item.
    if (!focused?.isConnected || focused.hidden || !this.dialog.contains(focused)) this.dialog.focus({ preventScroll: true });
  }

  // ---- Zoom and place --------------------------------------------------------------------

  /** The room a whole picture may take. */
  room() {
    const edge = this.items.length > 1 ? EDGE_X_ARROWS : EDGE_X;
    return {
      width: Math.max(120, this.stage.clientWidth - edge * 2),
      height: Math.max(120, this.stage.clientHeight - EDGE_Y * 2),
    };
  }

  fit() {
    return fitScale(this.room(), this.size);
  }

  draw() {
    const { picture, view } = this;
    if (!picture || !this.size) return;
    picture.style.transform = `translate(-50%, -50%) translate(${view.x.toFixed(2)}px, ${view.y.toFixed(2)}px) scale(${view.scale.toFixed(5)})`;
    // The squares behind a see-through picture keep their size on screen.
    picture.style.setProperty('--cell', `${(9 / view.scale).toFixed(2)}px`);
    const fit = this.fit();
    const { max } = scaleLimits(fit);
    const zoomed = isZoomed(this.target, fit);
    this.stage.classList.toggle('is-zoomed', zoomed);
    const words = percentText(view.scale);
    if (this.percent.textContent !== words) {
      this.percent.textContent = words;
      this.percent.setAttribute('aria-label', `Zoom ${words}. ${zoomed ? 'Show the whole picture' : 'Show the real size'}`);
      this.percent.title = zoomed ? 'Show the whole picture (0)' : 'Show the real size (1)';
    }
    // A disabled button would drop the keyboard focus: the ends of the zoom are only said.
    this.zoomOut.setAttribute('aria-disabled', String(!zoomed));
    this.zoomIn.setAttribute('aria-disabled', String(this.target.scale >= max * 0.999));
  }

  /** Moves the picture to `view`: smoothly, or at once while a finger is on it. */
  move(view, smooth = true) {
    this.target = view;
    if (smooth && !calm()) {
      this.run();
      return;
    }
    this.view = view;
    this.draw();
  }

  run() {
    if (this.frame) return;
    this.lastFrame = 0;
    const step = (now) => {
      this.frame = 0;
      if (!this.picture || !this.size) return;
      const { view, done } = approach(this.view, this.target, this.lastFrame ? Math.min(64, now - this.lastFrame) : 16);
      this.lastFrame = now;
      this.view = view;
      this.draw();
      if (!done) this.frame = window.requestAnimationFrame(step);
    };
    this.frame = window.requestAnimationFrame(step);
  }

  zoom(scale, point, smooth = true) {
    if (!this.size) return;
    this.move(zoomTo(this.target, scale, point, this.room(), this.size), smooth);
  }

  step(direction) {
    if (this.size) this.zoom(stepScale(this.target.scale, direction, this.fit()), null);
  }

  toggleSize(point = null) {
    if (this.size) this.zoom(clickScale(this.target, this.fit()), point);
  }

  pan(x, y, smooth = true) {
    if (!this.size) return;
    this.move(clampView({ scale: this.target.scale, x: this.target.x + x, y: this.target.y + y }, this.room(), this.size), smooth);
  }

  // The window changed size: a whole picture stays whole, a zoomed one keeps its zoom.
  refit() {
    if (!this.size || !this.picture) return;
    const fit = this.fit();
    const whole = this.target.scale <= (this.lastFit || fit) * 1.01;
    this.move(whole ? { scale: fit, x: 0, y: 0 } : clampView({ ...this.target, scale: Math.max(fit, this.target.scale) }, this.room(), this.size), false);
    this.lastFit = fit;
  }

  /** A pointer's place, measured from the middle of the stage. */
  point(event) {
    const box = this.stage.getBoundingClientRect();
    return { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 };
  }

  // ---- Wheel, fingers and mouse ------------------------------------------------------------

  onWheel(event) {
    // Never the page behind, never the window's own zoom.
    event.preventDefault();
    event.stopPropagation();
    const sideways = !event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY) * 1.4;
    const zoomed = Boolean(this.size) && isZoomed(this.target, this.fit());
    if (sideways && !zoomed) {
      this.onSwipe(event);
      return;
    }
    if (!this.size) return;
    if (sideways) this.pan(-event.deltaX, 0);
    else if (event.deltaY) this.zoom(this.target.scale * wheelFactor(event), this.point(event));
  }

  onSwipe(event) {
    const swipe = this.swipe;
    if (event.timeStamp - swipe.at > SWIPE_REST_MS) {
      swipe.sum = 0;
      swipe.used = false;
    }
    swipe.at = event.timeStamp;
    if (swipe.used) return;
    swipe.sum += event.deltaX;
    if (Math.abs(swipe.sum) < SWIPE_PX) return;
    swipe.used = true;
    this.go(swipe.sum > 0 ? 1 : -1);
  }

  onDown(event) {
    if (event.button !== 0 || this.player?.node.contains(event.target)) return;
    this.pointers.set(event.pointerId, this.point(event));
    try { this.stage.setPointerCapture(event.pointerId); } catch { /* the pointer is gone already */ }
    if (this.pointers.size === 1) {
      this.press = { onPicture: event.target === this.picture, start: this.point(event), from: this.target, moved: false, speed: { x: 0, y: 0 }, at: event.timeStamp };
    } else if (this.press) {
      // A second finger: a pinch from here on.
      this.press.moved = true;
      this.press.pinch = { gap: this.gap(), scale: this.target.scale };
    }
  }

  gap() {
    const [a, b] = [...this.pointers.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }

  onMove(event) {
    const press = this.press;
    if (!press || !this.pointers.has(event.pointerId)) return;
    const before = this.pointers.get(event.pointerId);
    const now = this.point(event);
    this.pointers.set(event.pointerId, now);
    if (press.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const gap = this.gap();
      if (press.pinch.gap > 0 && gap > 0) this.zoom(press.pinch.scale * (gap / press.pinch.gap), { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, false);
      return;
    }
    if (!press.moved && Math.hypot(now.x - press.start.x, now.y - press.start.y) <= DRAG_PX) return;
    press.moved = true;
    if (!this.size || !isZoomed(this.target, this.fit())) return;
    this.stage.classList.add('is-dragging');
    const ms = Math.max(1, event.timeStamp - press.at);
    press.at = event.timeStamp;
    press.speed = { x: press.speed.x * 0.6 + ((now.x - before.x) / ms) * 0.4, y: press.speed.y * 0.6 + ((now.y - before.y) / ms) * 0.4 };
    this.pan(now.x - before.x, now.y - before.y, false);
  }

  onUp(event) {
    if (!this.pointers.delete(event.pointerId)) return;
    const press = this.press;
    if (this.pointers.size || !press) return;
    this.press = null;
    this.stage.classList.remove('is-dragging');
    if (event.type === 'pointercancel') return;
    if (press.moved) {
      // Let go while moving: it glides a little further.
      const still = event.timeStamp - press.at > 60 || press.pinch;
      if (!still && Math.hypot(press.speed.x, press.speed.y) > 0.25) this.pan(press.speed.x * 110, press.speed.y * 110);
      return;
    }
    if (!press.onPicture) {
      this.close();
      return;
    }
    // The second press of a double click is part of the first.
    if (event.timeStamp - this.lastTap < DOUBLE_CLICK_MS) return;
    this.lastTap = event.timeStamp;
    this.toggleSize(press.start);
  }

  // ---- Keys --------------------------------------------------------------------------------

  onKey(event) {
    if (event.isComposing) return;
    const done = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const zoomKey = { '+': 'in', '=': 'in', '-': 'out', '_': 'out', '−': 'out', 0: 'fit' }[key];
    if (mod && !zoomKey) {
      if (key === 'c' && !String(window.getSelection?.() || '')) { done(); void this.copy(); }
      else if (key === 's') { done(); void this.download(); }
      return;
    }
    if (event.altKey) return;
    if (this.player && this.player.onKey(event)) { done(); return; }
    // The seek bar keeps its own arrows.
    const onSlider = event.target?.matches?.('input[type="range"]');
    const zoomed = Boolean(this.size) && isZoomed(this.target, this.fit());
    if (zoomKey === 'in') { done(); this.step(1); }
    else if (zoomKey === 'out') { done(); this.step(-1); }
    else if (zoomKey === 'fit') { done(); this.zoom(0, null); }
    else if (key === '1') { done(); this.zoom(1, null); }
    else if (onSlider) return;
    else if (key === 'ArrowRight') { done(); if (event.shiftKey && zoomed) this.pan(-PAN_STEP, 0); else this.go(1); }
    else if (key === 'ArrowLeft') { done(); if (event.shiftKey && zoomed) this.pan(PAN_STEP, 0); else this.go(-1); }
    else if (key === 'ArrowUp' || key === 'ArrowDown') { done(); if (zoomed) this.pan(0, key === 'ArrowUp' ? PAN_STEP : -PAN_STEP); }
    else if (key === 'Home') { done(); this.go(-this.index); }
    else if (key === 'End') { done(); this.go(this.items.length - 1 - this.index); }
    else if (key === ' ' && event.target === this.dialog) { done(); this.toggleSize(); }
  }
}

/** Opens the viewer (see the top of this file). One at a time: an open one gives way. */
export function openViewer(app, items, index = 0, { from = null } = {}) {
  const shown = viewerItems(items);
  if (!shown.length) return null;
  // Items that cannot be shown are left out: the same one is started with all the same.
  const before = viewerItems((Array.isArray(items) ? items : []).slice(0, Math.max(0, index))).length;
  current?.finish();
  const viewer = new Viewer(app, shown, before, from);
  current = viewer;
  viewer.open();
  return { close: () => viewer.close() };
}

/** True while the viewer is open. */
export function viewerOpen() {
  return Boolean(current);
}
