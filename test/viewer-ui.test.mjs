import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
const calls = [];
window.scalemaxAPI = {
  media: {
    copy: async (input) => { calls.push(['copy', input.id]); return { ok: true, data: { copied: true } }; },
    save: async (input) => { calls.push(['save', input.id]); return { ok: true, data: { saved: true, name: 'a.png', savedId: 't1' } }; },
    reveal: async (input) => { calls.push(['reveal', input.id]); return { ok: true, data: {} }; },
  },
};
const { openViewer, viewerItems, viewerOpen } = await import('../src/viewer-ui.js');

const toasts = [];
const app = { showToast: (text, options) => toasts.push([text, options?.action?.label, options?.action?.run]) };
const ONE = { src: 'data:image/png;base64,AA', name: 'A lake', mediaId: 'm-00000000000000a1' };
const TWO = { src: 'scalemax-media://m-00000000000000b2/', kind: 'image', name: 'A hill', mediaId: 'm-00000000000000b2', detail: 'Demo' };
const THREE = { src: 'data:image/png;base64,BB', name: 'Not kept' };

const dialog = () => body.querySelector('dialog.viewer');
const picture = () => dialog().querySelector('.viewer-picture');
const percent = () => dialog().querySelector('.viewer-percent').textContent;
const name = () => dialog().querySelector('.viewer-name').textContent;
const labels = () => dialog().querySelectorAll('.viewer-actions button').map((button) => button.getAttribute('aria-label') || button.textContent);

// Opens it, and lets its picture arrive (2000 x 1000 unless told otherwise) in an 800 x 600 window.
function open(items, index = 0, options = {}) {
  const viewer = openViewer(app, items, index, options);
  arrive();
  return viewer;
}
function arrive(width = 2000, height = 1000) {
  const stage = dialog().querySelector('.viewer-stage');
  Object.assign(stage, { clientWidth: 848, clientHeight: 744, rect: { left: 0, top: 0, width: 848, height: 744 } });
  Object.assign(picture(), { naturalWidth: width, naturalHeight: height });
  picture().fire('load');
}
const key = (value, fields = {}) => dialog().fire('keydown', { key: value, ...fields });
function press(target, from, to = from) {
  target.fire('pointerdown', { clientX: from[0], clientY: from[1] });
  if (to !== from) target.fire('pointermove', { clientX: to[0], clientY: to[1] });
  target.fire('pointerup', { clientX: to[0], clientY: to[1] });
}

test('only what has an address is shown, and the one asked for comes first', () => {
  assert.deepEqual(viewerItems([null, {}, { src: '' }, { src: 'a' }, { src: 'b', kind: 'video' }, 'x']).map((item) => item.kind), ['image', 'video']);
  assert.deepEqual(viewerItems('no'), []);
  assert.equal(openViewer(app, []), null);
  const viewer = open([{}, ONE, null, TWO], 3);
  assert.equal(name(), 'A hill');
  assert.equal(dialog().querySelector('.viewer-detail').textContent, '2 of 2  ·  Demo  ·  2000 × 1000');
  assert.equal(picture().alt, 'A hill');
  viewer.close();
  assert.equal(viewerOpen(), false);
});

test('it opens whole; keys, buttons, a click and the wheel zoom', () => {
  open([ONE]);
  assert.equal(percent(), '40%');
  // A click goes to the real size and back.
  press(picture(), [424, 372]);
  assert.equal(percent(), '100%');
  press(picture(), [424, 372]);
  assert.equal(percent(), '40%');
  key('+');
  assert.equal(percent(), '50%');
  key('-');
  assert.equal(percent(), '40%');
  key('1');
  assert.equal(percent(), '100%');
  key('0');
  assert.equal(percent(), '40%');
  const [out, into] = [dialog().querySelector('.viewer-zoom').children[0], dialog().querySelector('.viewer-zoom').children[2]];
  assert.equal(out.getAttribute('aria-disabled'), 'true');
  into.click();
  assert.equal(percent(), '50%');
  assert.equal(out.getAttribute('aria-disabled'), 'false');
  out.click();
  const wheel = dialog().fire('wheel', { deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: false, clientX: 424, clientY: 372 });
  assert.equal(wheel.defaultPrevented, true);
  assert.equal(percent(), '50%');
  dialog().fire('wheel', { deltaX: 0, deltaY: -10, deltaMode: 0, ctrlKey: true, clientX: 424, clientY: 372 });
  assert.equal(percent(), '55%');
  key('Escape');
  dialog().fire('cancel');
});

test('the second press of a double click does not undo the first', () => {
  open([ONE]);
  const at = { clientX: 424, clientY: 372 };
  for (const timeStamp of [10_000, 10_150]) {
    picture().fire('pointerdown', { ...at, timeStamp });
    picture().fire('pointerup', { ...at, timeStamp });
  }
  assert.equal(percent(), '100%');
  dialog().fire('cancel');
});

test('a zoomed picture is dragged, and dragging it never closes or zooms', () => {
  open([ONE]);
  key('1');
  press(picture(), [400, 300], [460, 340]);
  assert.match(picture().style.transform, /translate\(60\.00px, 40\.00px\)/);
  assert.equal(percent(), '100%');
  // Only as far as its own edge.
  press(picture(), [400, 300], [4000, 300]);
  assert.match(picture().style.transform, /translate\(600\.00px/);
  assert.ok(dialog());
  // A drag that starts beside it closes nothing either.
  press(dialog().querySelector('.viewer-stage'), [10, 10], [90, 90]);
  assert.ok(dialog());
  dialog().fire('cancel');
});

test('a click beside the picture, Escape and the close button all close it, and the focus goes back', () => {
  const thumb = new FakeElement('button');
  body.append(thumb);
  const ways = [
    () => press(dialog().querySelector('.viewer-stage'), [5, 5]),
    () => assert.equal(dialog().fire('cancel').defaultPrevented, true),
    () => dialog().querySelector('.viewer-bar').children.at(-1).click(),
  ];
  for (const close of ways) {
    thumb.focus();
    open([ONE], 0, { from: thumb });
    assert.notEqual(document.activeElement, thumb);
    close();
    assert.equal(dialog(), null);
    assert.equal(document.activeElement, thumb);
  }
  // The chat was drawn again meanwhile: the same picture's button in it.
  open([ONE], 0, { from: thumb });
  thumb.remove();
  const fresh = new FakeElement('button');
  fresh.dataset.mediaId = ONE.mediaId;
  body.append(fresh);
  dialog().fire('cancel');
  assert.equal(document.activeElement, fresh);
  fresh.remove();
});

test('the arrows go through all of them, and stop at the ends', () => {
  open([ONE, TWO, THREE]);
  const prev = dialog().querySelector('.viewer-nav.is-prev');
  const next = dialog().querySelector('.viewer-nav.is-next');
  assert.deepEqual([prev.hidden, next.hidden], [true, false]);
  key('ArrowLeft');
  assert.equal(name(), 'A lake');
  key('ArrowRight');
  assert.equal(name(), 'A hill');
  next.click();
  assert.equal(name(), 'Not kept');
  assert.deepEqual([prev.hidden, next.hidden], [false, true]);
  key('ArrowRight');
  assert.equal(name(), 'Not kept');
  key('Home');
  assert.equal(name(), 'A lake');
  key('End');
  assert.equal(name(), 'Not kept');
  // A swipe is one picture, however long it is.
  for (const timeStamp of [5_000_000, 5_000_016, 5_000_032, 5_000_048]) dialog().fire('wheel', { deltaX: -80, deltaY: 0, deltaMode: 0, ctrlKey: false, timeStamp });
  assert.equal(name(), 'A hill');
  dialog().fire('cancel');
});

test('what can be done: Copy and Download for what the app keeps, and the item\'s own actions', async () => {
  const ran = [];
  const actions = [
    { label: 'Edit', run: (item) => ran.push(['edit', item.name, Boolean(dialog()?.open)]) },
    { label: 'Info', stays: true, run: () => ran.push(['info', Boolean(dialog()?.open)]) },
    { label: 'Animate', disabled: true, run: () => ran.push(['never']) },
    { label: 'Broken' },
  ];
  open([{ ...ONE, actions }]);
  assert.deepEqual(labels(), ['Edit', 'Info', 'Animate', 'Copy picture', 'Download']);
  const button = (label) => dialog().querySelectorAll('.viewer-actions button').find((each) => (each.getAttribute('aria-label') || each.textContent) === label);
  button('Info').click();
  button('Animate').click();
  button('Download').click();
  await new Promise(setImmediate);
  assert.deepEqual(calls.splice(0), [['save', ONE.mediaId]]);
  assert.deepEqual(toasts[0].slice(0, 2), ['Saved a.png', 'Show in folder']);
  toasts.splice(0)[0][2]();
  assert.deepEqual(calls.splice(0), [['reveal', 't1']]);
  assert.equal(key('c', { metaKey: true }).defaultPrevented, true);
  key('s', { ctrlKey: true });
  await new Promise(setImmediate);
  assert.deepEqual(calls.splice(0), [['copy', ONE.mediaId], ['save', ONE.mediaId]]);
  button('Edit').click();
  assert.deepEqual(ran, [['info', true], ['edit', 'A lake', false]]);
  // Not kept by the app: nothing to copy or save by.
  open([THREE]);
  assert.deepEqual(labels(), []);
  key('s', { ctrlKey: true });
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
  dialog().fire('cancel');
});

test('a picture that is gone says so, and the others still show', () => {
  open([ONE, TWO]);
  key('ArrowRight');
  picture().fire('error');
  assert.equal(picture(), null);
  assert.match(dialog().querySelector('.viewer-note').textContent, /no longer on this computer/);
  assert.equal(dialog().querySelector('.viewer-zoom').hidden, true);
  key('+');
  key('ArrowLeft');
  arrive();
  assert.equal(dialog().querySelector('.viewer-note').hidden, true);
  assert.equal(percent(), '35%');
  dialog().fire('cancel');
});

test('one viewer at a time', () => {
  open([ONE]);
  open([TWO]);
  assert.equal(body.querySelectorAll('dialog.viewer').length, 1);
  assert.equal(name(), 'A hill');
  dialog().fire('cancel');
  assert.equal(body.querySelectorAll('dialog.viewer').length, 0);
});

test('a toast shown over it stays when it closes', () => {
  const viewer = open([ONE]);
  const toast = new FakeElement('div');
  toast.id = 'toast';
  dialog().append(toast);
  viewer.close();
  assert.equal(toast.parentElement, body);
});
