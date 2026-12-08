/**
 * The picture viewer's arithmetic (src/viewer-ui.js): how big a picture is shown and where, with
 * no DOM, so it can be tested.
 *
 * A view is { scale, x, y }: scale 1 shows one picture pixel as one screen pixel (100%), and x, y
 * is how far the picture's middle is from the stage's middle, in screen pixels. Sizes are
 * { width, height }. A point is measured from the stage's middle too.
 */

export const MAX_SCALE = 8;
/** What + and − step through. */
const STEPS = [0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16];
const NEAR = 0.01;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const usable = (size) => Number.isFinite(size?.width) && Number.isFinite(size?.height) && size.width > 0 && size.height > 0;

/** The scale that shows the whole picture; a picture smaller than the stage stays at 100%. */
export function fitScale(stage, picture) {
  if (!usable(stage) || !usable(picture)) return 1;
  return Math.min(1, stage.width / picture.width, stage.height / picture.height);
}

/** How far the zoom goes: from the whole picture to 8 times (or 4 times a picture shown whole). */
export function scaleLimits(fit) {
  return { min: fit, max: Math.max(MAX_SCALE, fit * 4) };
}

/** The view with its picture kept in reach: never dragged away further than its own edges. */
export function clampView(view, stage, picture) {
  if (!usable(stage) || !usable(picture)) return { ...view, x: 0, y: 0 };
  const roomX = Math.max(0, (picture.width * view.scale - stage.width) / 2);
  const roomY = Math.max(0, (picture.height * view.scale - stage.height) / 2);
  // + 0 turns -0 into 0.
  return { scale: view.scale, x: clamp(view.x, -roomX, roomX) + 0, y: clamp(view.y, -roomY, roomY) + 0 };
}

/** The view at `scale`, with the spot of the picture under `point` staying under it. */
export function zoomTo(view, scale, point, stage, picture) {
  const fit = fitScale(stage, picture);
  const { min, max } = scaleLimits(fit);
  const next = clamp(Number.isFinite(scale) ? scale : view.scale, min, max);
  const at = point || { x: 0, y: 0 };
  const ratio = view.scale > 0 ? next / view.scale : 1;
  return clampView({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, stage, picture);
}

/** The next step up (direction 1) or down (-1) from `scale`; the whole picture and 100% are steps too. */
export function stepScale(scale, direction, fit) {
  const { min, max } = scaleLimits(fit);
  const steps = [...new Set([...STEPS, min, max])].filter((step) => step >= min && step <= max).sort((a, b) => a - b);
  const next = direction > 0
    ? steps.find((step) => step > scale * (1 + NEAR))
    : steps.reverse().find((step) => step < scale * (1 - NEAR));
  return next ?? (direction > 0 ? max : min);
}

/** True while the picture is larger than "all of it on screen". */
export function isZoomed(view, fit) {
  return view.scale > fit * (1 + NEAR);
}

/**
 * Where a click on the picture goes: zoomed in, back to the whole picture; otherwise its real
 * size, or twice as big when the real size is (nearly) what is on screen already.
 */
export function clickScale(view, fit) {
  if (isZoomed(view, fit)) return fit;
  return fit < 0.8 ? 1 : fit * 2;
}

/**
 * How much one wheel event zooms, as a factor. A pinch on a trackpad arrives as a wheel with Ctrl
 * held and small deltas; a wheel or two fingers come with large ones.
 */
export function wheelFactor({ deltaY = 0, deltaMode = 0, ctrlKey = false } = {}) {
  const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const bounded = clamp(Number.isFinite(pixels) ? pixels : 0, -120, 120);
  return Math.exp(-bounded * (ctrlKey ? 0.01 : 0.0022));
}

/** "38%", "100%". */
export function percentText(scale) {
  const value = scale * 100;
  return `${value < 10 ? Math.max(1, Math.round(value * 10) / 10) : Math.round(value)}%`;
}

/** One animation step from `from` towards `to`, `ms` after the last one. Done when it is there. */
export function approach(from, to, ms, halfLife = 48) {
  const part = 1 - 2 ** (-Math.max(0, ms) / halfLife);
  const mix = (a, b) => a + (b - a) * part;
  const view = { scale: mix(from.scale, to.scale), x: mix(from.x, to.x), y: mix(from.y, to.y) };
  const there = Math.abs(view.scale - to.scale) <= to.scale * 0.0015
    && Math.abs(view.x - to.x) < 0.4 && Math.abs(view.y - to.y) < 0.4;
  return there ? { view: { ...to }, done: true } : { view, done: false };
}

/** "0:07", "1:02:09". */
export function clockText(seconds) {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const two = (value) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}
