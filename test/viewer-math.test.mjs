import test from 'node:test';
import assert from 'node:assert/strict';
import { approach, clampView, clickScale, clockText, fitScale, isZoomed, percentText, scaleLimits, stepScale, wheelFactor, zoomTo } from '../src/viewer-math.mjs';

const STAGE = { width: 1000, height: 600 };
const BIG = { width: 4000, height: 3000 };
const SMALL = { width: 200, height: 100 };

test('the whole picture: shrunk to fit, never blown up', () => {
  assert.equal(fitScale(STAGE, BIG), 0.2);
  assert.equal(fitScale(STAGE, { width: 4000, height: 100 }), 0.25);
  assert.equal(fitScale(STAGE, SMALL), 1);
  assert.equal(fitScale(STAGE, null), 1);
  assert.equal(fitScale({ width: 0, height: 0 }, BIG), 1);
});

test('zooming keeps what is under the pointer under the pointer', () => {
  const start = { scale: 0.5, x: 30, y: -20 };
  const point = { x: 120, y: 80 };
  const spot = (view) => [(point.x - view.x) / view.scale, (point.y - view.y) / view.scale].map((value) => Math.round(value * 1e6) / 1e6);
  const zoomed = zoomTo(start, 1.5, point, STAGE, BIG);
  assert.equal(zoomed.scale, 1.5);
  assert.deepEqual(spot(zoomed), spot(start));
  assert.deepEqual(spot(zoomTo(zoomed, 0.7, point, STAGE, BIG)), spot(start));
});

test('a zoom stops at the whole picture and at 8 times; the whole picture is in the middle', () => {
  assert.deepEqual(zoomTo({ scale: 1, x: 300, y: 200 }, 0.01, { x: 400, y: 200 }, STAGE, BIG), { scale: 0.2, x: 0, y: 0 });
  assert.equal(zoomTo({ scale: 1, x: 0, y: 0 }, 100, null, STAGE, BIG).scale, 8);
  assert.deepEqual(scaleLimits(1), { min: 1, max: 8 });
  assert.equal(zoomTo({ scale: 1, x: 0, y: 0 }, NaN, null, STAGE, BIG).scale, 1);
});

test('a picture is never dragged out of sight', () => {
  // 4000 x 3000 at 50% is 2000 x 1500: 500 and 450 to spare on each side.
  assert.deepEqual(clampView({ scale: 0.5, x: 9999, y: -9999 }, STAGE, BIG), { scale: 0.5, x: 500, y: -450 });
  assert.deepEqual(clampView({ scale: 1, x: 50, y: 50 }, STAGE, SMALL), { scale: 1, x: 0, y: 0 });
  // Wider than the stage, but not taller: only sideways.
  assert.deepEqual(clampView({ scale: 1, x: 70, y: 70 }, STAGE, { width: 1200, height: 100 }), { scale: 1, x: 70, y: 0 });
});

test('plus and minus go through round steps, the whole picture and 100% among them', () => {
  const up = [];
  for (let scale = 0.2; scale < 8;) up.push((scale = stepScale(scale, 1, 0.2)));
  assert.deepEqual(up, [0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4, 6, 8]);
  assert.equal(stepScale(8, 1, 0.2), 8);
  assert.equal(stepScale(0.25, -1, 0.2), 0.2);
  assert.equal(stepScale(0.2, -1, 0.2), 0.2);
  // From a pinch somewhere in between.
  assert.equal(stepScale(0.9, 1, 0.2), 1);
  assert.equal(stepScale(0.9, -1, 0.2), 0.8);
});

test('a click: the real size, then the whole picture again; small pictures twice as big', () => {
  assert.equal(clickScale({ scale: 0.2 }, 0.2), 1);
  assert.equal(clickScale({ scale: 1 }, 0.2), 0.2);
  assert.equal(clickScale({ scale: 1 }, 1), 2);
  assert.equal(clickScale({ scale: 2 }, 1), 1);
  assert.equal(isZoomed({ scale: 0.2005 }, 0.2), false);
  assert.equal(isZoomed({ scale: 0.25 }, 0.2), true);
});

test('wheel and pinch', () => {
  assert.ok(wheelFactor({ deltaY: -100 }) > 1.2 && wheelFactor({ deltaY: -100 }) < 1.3);
  assert.ok(Math.abs(wheelFactor({ deltaY: -100 }) * wheelFactor({ deltaY: 100 }) - 1) < 1e-9);
  // A pinch comes in small steps; a wheel that counts lines, in few.
  assert.ok(wheelFactor({ deltaY: -10, ctrlKey: true }) > 1.1);
  assert.ok(wheelFactor({ deltaY: -3, deltaMode: 1 }) > 1.1);
  // A wild one does not throw the picture away.
  assert.ok(wheelFactor({ deltaY: -1e6 }) < 1.4);
  assert.equal(wheelFactor({ deltaY: NaN }), 1);
});

test('it moves smoothly, gets there, and takes as long at 60 as at 120 frames a second', () => {
  const to = { scale: 2, x: 100, y: -50 };
  let view = { scale: 1, x: 0, y: 0 };
  let frames = 0;
  for (let done = false; !done && frames < 200; frames += 1) ({ view, done } = approach(view, to, 16));
  assert.deepEqual(view, to);
  assert.ok(frames > 5 && frames < 60, String(frames));
  const once = approach({ scale: 1, x: 0, y: 0 }, to, 16).view.scale;
  const twice = approach(approach({ scale: 1, x: 0, y: 0 }, to, 8).view, to, 8).view.scale;
  assert.ok(Math.abs(once - twice) < 1e-9);
});

test('words for a zoom and for a time', () => {
  assert.deepEqual([0.382, 1, 0.054, 0.001, 8].map(percentText), ['38%', '100%', '5.4%', '1%', '800%']);
  assert.deepEqual([0, 7.9, 65, 3729, NaN, -3].map(clockText), ['0:00', '0:07', '1:05', '1:02:09', '0:00', '0:00']);
});
