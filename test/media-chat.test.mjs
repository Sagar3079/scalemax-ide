import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installDom } from './picture-dom.mjs';

const body = installDom();
const calls = [];
let answer = null;
let progress = null;
window.scalemaxAPI = {
  media: {
    generate: async (input) => { calls.push(['generate', input]); return answer(input); },
    cancel: async (id) => { calls.push(['cancel', id]); return { ok: true, data: true }; },
    info: async () => ({ ok: true, data: { exists: false } }),
    save: async (input) => { calls.push(['save', input.id]); return { ok: true, data: { saved: false } }; },
    saveAll: async (input) => { calls.push(['saveAll', ...input.ids]); return { ok: true, data: { saved: true, count: 2, folder: 'Pictures', savedId: 't1' } }; },
    copy: async (input) => { calls.push(['copy', input.id]); return { ok: true, data: {} }; },
    drag: async (input) => { calls.push(['drag', input.id]); return { ok: true, data: {} }; },
    reveal: async () => ({ ok: true }),
    onProgress: (listener) => { progress = listener; },
  },
};
globalThis.Event ||= class { constructor(type) { this.type = type; } };
const { appendMessageMedia } = await import('../src/media-chat.js');
const {
  bindMediaUi, effectiveOptions, forgetMaking, generateFromComposer, mediaMode, mediaPlaceholder, renderMediaBar, renderWaiting, startFrom, startFromPicture, unfinishedJob,
} = await import('../src/media-ui.js');
const { promptLimit, tooLong } = await import('../src/media-ui.js');
const { conversationItems } = await import('../src/media-view.js');

const id = (letter) => `m-${letter.repeat(16)}`;
const IMAGE = {
  id: 'img-1', displayName: 'Image One', output: 'image',
  media: { kind: 'image', sizes: ['1024x1024', '1536x1024', '1024x1536'], qualities: ['low', 'high'], maxImages: 4, edit: true, pricing: { min: 0.01, max: 0.02 } },
};
const VIDEO = {
  id: 'vid-1', displayName: 'Clip One', output: 'video',
  media: { kind: 'video', aspectRatios: ['16:9', '9:16'], resolutions: ['720p'], durationMin: 1, durationMax: 10, defaultDuration: 6, textToVideo: true, imageToVideo: true, edit: false, extend: false, pricing: {} },
};

// An app with one task whose box makes pictures, as much of it as the pictures use.
function makeApp(messages = [], catalog = [IMAGE, VIDEO]) {
  body.replaceChildren();
  for (const [tag, name] of [['div', 'media-bar'], ['textarea', 'chat-input'], ['button', 'send-btn'], ['span', 'send-label']]) {
    const node = new FakeElement(tag);
    node.id = name;
    node.dispatchEvent = () => true;
    body.append(node);
  }
  const task = { id: 'task-1', messages, making: 'image' };
  return {
    provider: { kind: 'scalemax', configured: true },
    settings: { composerMode: 'chat', imageModel: 'img-1', videoModel: 'vid-1' }, providerCatalog: catalog,
    tasks: [task], task, currentTaskId: 'task-1', replies: new Map(), toasts: [], topUps: 0,
    currentTask() { return this.tasks.find((item) => item.id === this.currentTaskId) || null; }, currentReply() { return this.replies.get('task-1'); },
    replyFor(requestId) { return [...this.replies.values()].find((reply) => reply.requestId === requestId); },
    beginReply(taskId, requestId, extra) { this.replies.set(taskId, { taskId, requestId, ...extra }); },
    endReply(taskId) { this.replies.delete(taskId); },
    appendMessage(role, text, taskId, extra = {}) { const message = { role, text, ...extra }; this.task.messages.push(message); return message; },
    updateTask() {}, persist: async () => {}, topUp() { this.topUps += 1; },
    showToast(text) { this.toasts.push(text); }, updateSendEnabled() {},
  };
}
const draw = (app, message) => { const bubble = new FakeElement('div'); appendMessageMedia(app, bubble, message); return bubble; };
const labels = (node) => node.querySelectorAll('button').map((button) => button.getAttribute('aria-label') || button.textContent);
const press = (node, label) => {
  const button = node.querySelectorAll('button').find((each) => (each.getAttribute('aria-label') || each.textContent) === label);
  assert.ok(button, `${label} is not there: ${labels(node).join(', ')}`);
  button.click();
  return button;
};
const settled = () => new Promise(setImmediate);

const JOB = { kind: 'image', model: 'img-1', modelName: 'Image One', mode: 'generate', prompt: 'A lake at dawn', options: { size: '1536x1024', quality: 'low', n: 1 } };
const one = () => ({ role: 'assistant', text: '1 image · Image One', media: [{ id: id('a'), kind: 'image', mime: 'image/png', width: 1536, height: 1024 }], mediaJob: JOB });

test('one picture: the prompt is its name, with what it is and what can be done', async () => {
  calls.length = 0;
  const message = one();
  const app = makeApp([{ role: 'user', text: 'A lake at dawn' }, message]);
  const bubble = draw(app, message);
  assert.equal(bubble.classList.contains('has-media'), true);
  const image = bubble.querySelector('img');
  assert.equal(image.alt, 'A lake at dawn');
  assert.equal(image.src, `scalemax-media://${id('a')}/`);
  assert.equal(bubble.querySelector('.made-item').style.getPropertyValue('--ratio'), '1.5');
  assert.equal(bubble.querySelector('.made-caption').textContent, 'Image One  ·  1536 × 1024  ·  Low quality');
  assert.deepEqual(labels(bubble), ['Open large: A lake at dawn', 'Download', 'Copy', 'Edit', 'Animate', 'Make again']);
  press(bubble, 'Download');
  press(bubble, 'Copy');
  await settled();
  assert.deepEqual(calls.splice(0), [['save', id('a')], ['copy', id('a')]]);
  // Dragged out of the window, as the file itself.
  assert.equal(bubble.querySelector('.picture-open').fire('dragstart').defaultPrevented, true);
  await settled();
  assert.deepEqual(calls.splice(0), [['drag', id('a')]]);
});

test('drawn again, it is the same element: nothing flickers', () => {
  const message = one();
  const app = makeApp([message]);
  const first = draw(app, message).querySelector('.made');
  assert.equal(draw(app, message).querySelector('.made'), first);
  // Other models can do other things with it.
  app.providerCatalog = [IMAGE];
  const other = draw(app, message).querySelector('.made');
  assert.notEqual(other, first);
  assert.equal(other.querySelectorAll('button').find((button) => button.textContent === 'Animate').disabled, true);
});

test('several pictures: a grid, each with its own buttons, and Download all', async () => {
  calls.length = 0;
  const message = { ...one(), media: ['a', 'b'].map((letter) => ({ id: id(letter), kind: 'image', mime: 'image/png', width: 1024, height: 1024 })) };
  const app = makeApp([message]);
  const bubble = draw(app, message);
  assert.equal(bubble.querySelector('.made-grid').classList.contains('is-many'), true);
  assert.deepEqual(bubble.querySelectorAll('img').map((image) => image.alt), ['A lake at dawn (1 of 2)', 'A lake at dawn (2 of 2)']);
  assert.match(bubble.querySelector('.made-caption').textContent, /^2 pictures {2}· {2}Image One/);
  press(bubble, 'Download all');
  await settled();
  assert.deepEqual(calls.splice(0), [['saveAll', id('a'), id('b')]]);
  assert.deepEqual(app.toasts, ['Saved 2 files in Pictures']);
});

test('a picture deleted from the computer says so; making it again is still there', () => {
  const message = one();
  const app = makeApp([message]);
  const bubble = draw(app, message);
  bubble.querySelector('img').fire('error');
  assert.equal(bubble.querySelector('.picture-missing').textContent, 'No longer on this computer');
  assert.equal(bubble.querySelector('.picture-open').disabled, true);
  assert.equal(bubble.querySelector('.made').classList.contains('is-missing'), true);
  assert.equal(bubble.querySelectorAll('.media-act').filter((button) => !button.classList.contains('needs-file')).map((button) => button.textContent).join(), 'Make again');
});

test('the viewer gets every picture of the conversation, in order', () => {
  const app = makeApp([
    { role: 'user', text: 'Look', images: [{ id: id('c'), name: 'cat.png' }, { id: '../x', name: 'no' }] },
    { role: 'user', text: 'An old one' },
    { role: 'assistant', text: '1 image', media: [{ id: id('d'), kind: 'image', mime: 'image/png' }] },
    one(),
  ]);
  bindMediaUi(app);
  const items = conversationItems(app);
  assert.deepEqual(items.map((item) => [item.name, item.mediaId]), [['cat.png', id('c')], ['An old one', id('d')], ['A lake at dawn', id('a')]]);
  assert.deepEqual(items[2].actions.map((action) => action.label), ['Edit', 'Animate']);
  assert.equal(items[0].actions, undefined);
});

test('not made: why, and what to do', () => {
  const failed = (fields) => ({ role: 'assistant', text: 'x', mediaJob: { ...JOB, failed: true, ...fields } });
  const message = failed({ code: 'INSUFFICIENT_CREDIT', error: 'Not enough credit on this key.' });
  const app = makeApp([message]);
  let bubble = draw(app, message);
  assert.equal(bubble.querySelector('strong').textContent, 'There is not enough credit for this picture.');
  assert.deepEqual(labels(bubble), ['Add credit', 'Try again', 'Change the words']);
  assert.equal(press(bubble, 'Add credit').classList.contains('is-main'), true);
  assert.equal(app.topUps, 1);
  // A video that did not arrive in time can be fetched; one that failed cannot.
  bubble = draw(app, failed({ kind: 'video', code: 'TIMEOUT', taskId: 'video-9' }));
  assert.deepEqual(labels(bubble), ['Get the video', 'Make it now', 'Change the words']);
  bubble = draw(app, failed({ kind: 'video', code: 'GENERATION_FAILED', taskId: 'video-9' }));
  assert.deepEqual(labels(bubble), ['Make it now', 'Change the words']);
  // One the user stopped is no accident.
  assert.equal(draw(app, failed({ code: 'CANCELLED' })).querySelector('.made-failed').classList.contains('is-quiet'), true);
});

test('credit is added to the key a picture was asked of, never to another one', () => {
  const message = { role: 'assistant', text: 'x', mediaJob: { ...JOB, profileId: 'first', apart: true, failed: true, code: 'INSUFFICIENT_CREDIT', error: 'Not enough credit on this key.' } };
  const app = makeApp([message]);
  app.provider = { kind: 'scalemax', configured: true, profileId: 'second' };
  app.providerProfiles = [{ id: 'second', name: 'Work', kind: 'scalemax', configured: true, models: [] }, { id: 'first', name: 'Home', kind: 'scalemax', configured: true, models: [IMAGE] }];
  const words = () => draw(app, message).querySelector('.made-failed-words').textContent;
  assert.deepEqual(labels(draw(app, message)), ['Try again', 'Change the words'], 'the page it opens would be that of “Work”');
  assert.match(words(), /It is made with “Home”\. Use that provider in Settings first, then add credit to it here\./);
  // An own endpoint in use: the same. Another provider's bill is paid elsewhere.
  app.provider = { kind: 'custom', configured: true, profileId: 'second' };
  assert.deepEqual([labels(draw(app, message))[0], /“Home”/.test(words())], ['Try again', true]);
  app.providerProfiles[1].kind = 'custom';
  assert.equal(/“Home”/.test(words()), false);
  // In use, it is the right page.
  app.provider = { kind: 'scalemax', configured: true, profileId: 'first' };
  assert.equal(labels(draw(app, message))[0], 'Add credit');
});

test('Try again takes the place of the failure; the prompt is not written twice', async () => {
  calls.length = 0;
  const message = { role: 'assistant', text: 'x', mediaJob: { ...JOB, failed: true, code: 'NETWORK_ERROR' } };
  const app = makeApp([{ role: 'user', text: 'A lake at dawn' }, message]);
  answer = () => ({ ok: true, data: { items: [{ id: id('e'), kind: 'image', mime: 'image/png' }] } });
  press(draw(app, message), 'Try again');
  await settled();
  const [[, input]] = calls.splice(0);
  assert.deepEqual([input.kind, input.model, input.prompt, input.mode, input.options], ['image', 'img-1', 'A lake at dawn', 'generate', JOB.options]);
  assert.deepEqual(app.task.messages.map((each) => [each.role, each.media?.length || 0]), [['user', 0], ['assistant', 1]]);
  assert.equal(app.task.messages[1].mediaJob.failed, undefined);
});

test('Get the video asks after the one already paid for', async () => {
  calls.length = 0;
  const message = { role: 'assistant', text: 'x', mediaJob: { ...JOB, kind: 'video', model: 'gone-model', failed: true, code: 'TIMEOUT', taskId: 'video-9' } };
  const app = makeApp([{ role: 'user', text: 'p' }, message]);
  answer = () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'gone' } });
  press(draw(app, message), 'Get the video');
  await settled();
  assert.equal(calls.splice(0)[0][1].resume, 'video-9');
  assert.equal(app.task.messages.length, 2);
  assert.equal(app.task.messages[1].mediaJob.code, 'NOT_FOUND');
  assert.equal(app.task.messages[1].text, 'This video is no longer there to get. Make it again.');
});

test('Make again asks the same as a new message, once at a time, with a model that is still here', async () => {
  calls.length = 0;
  const message = one();
  const app = makeApp([{ role: 'user', text: 'A lake at dawn' }, message]);
  answer = () => ({ ok: true, data: { items: [{ id: id('e'), kind: 'image', mime: 'image/png' }] } });
  const bubble = draw(app, message);
  press(bubble, 'Make again');
  // Pressed twice: the second one waits.
  press(bubble, 'Make again');
  await settled();
  assert.equal(calls.splice(0).length, 1);
  assert.deepEqual(app.toasts.splice(0), ['Wait until this one is finished']);
  assert.deepEqual(app.task.messages.slice(2).map((each) => [each.role, each.text, each.mediaRequest || '']), [
    ['user', 'A lake at dawn', 'Picture · Image One · 1536 × 1024 · Low'], ['assistant', '1 picture · Image One', ''],
  ]);
  app.providerCatalog = [VIDEO];
  press(draw(app, message), 'Make again');
  assert.equal(calls.length, 0);
  assert.deepEqual(app.toasts.splice(0), ['No model of this provider makes pictures. Another provider can be added in Settings.']);
  app.providerCatalog = [{ ...IMAGE, id: 'img-2', displayName: 'Image Two' }];
  press(draw(app, message), 'Make again');
  assert.deepEqual([calls.length, app.toasts], [0, ['Image One is not here any more. Press +, then Make a picture, to use another one.']]);
});

test('Change the words puts them back in the message box, never over others', () => {
  const message = { role: 'assistant', text: 'x', mediaJob: { ...JOB, failed: true, code: 'PROVIDER_ERROR', error: 'no' } };
  const app = makeApp([message]);
  const input = body.querySelector('#chat-input');
  input.value = 'something else';
  press(draw(app, message), 'Change the words');
  assert.equal(input.value, 'something else');
  assert.equal(app.toasts.length, 1);
  input.value = '';
  delete app.task.making;
  press(draw(app, message), 'Change the words');
  assert.equal(input.value, 'A lake at dawn');
  assert.equal(mediaMode(app), 'image');
  assert.equal(app.settings.imageOptions.size, '1536x1024');
  assert.equal(document.activeElement, input);
});

test('Change the words takes a model that is there; without one it says so and leaves the box alone', () => {
  const message = { role: 'assistant', text: 'x', mediaJob: { ...JOB, model: 'gone', modelName: 'Old Painter', failed: true, code: 'PROVIDER_ERROR', error: 'no' } };
  const app = makeApp([message]);
  delete app.task.making;
  const input = body.querySelector('#chat-input');
  press(draw(app, message), 'Try again');
  assert.deepEqual(app.toasts.splice(0), ['Old Painter is not here any more. Press Change the words to use another one.']);
  press(draw(app, message), 'Change the words');
  assert.deepEqual([mediaMode(app), app.settings.imageModel, input.value], ['image', 'img-1', 'A lake at dawn']);
  assert.deepEqual(app.toasts, ['Old Painter is not here any more. Using Image One.']);
  const none = makeApp([message], [VIDEO]);
  delete none.task.making;
  press(draw(none, message), 'Change the words');
  assert.deepEqual([none.task.making, body.querySelector('#chat-input').value], [undefined, '']);
  assert.deepEqual(none.toasts.splice(0), ['No model of this provider makes pictures. Another provider can be added in Settings.']);
  // No key at all is another reason.
  none.provider = { kind: 'scalemax', configured: false };
  none.providerCatalog = [IMAGE];
  press(draw(none, message), 'Change the words');
  assert.deepEqual([none.task.making, none.toasts], [undefined, ['Connect a model first: open Settings.']]);
});

test('making pictures belongs to one chat, and ends with the model that makes them', () => {
  const app = makeApp([one()]);
  delete app.task.making;
  app.tasks.push({ id: 'task-2', title: 'Other', messages: [], plan: true });
  press(draw(app, app.task.messages[0]), 'Edit');
  assert.equal(app.task.making, 'image');
  const bar = body.querySelector('#media-bar');
  assert.equal(bar.hidden, false);
  // The next chat is what it was: a chat, in Plan.
  app.currentTaskId = 'task-2';
  renderMediaBar(app);
  assert.deepEqual([mediaMode(app), bar.hidden, app.tasks[1]], [null, true, { id: 'task-2', title: 'Other', messages: [], plan: true }]);
  assert.equal(mediaMode(app, app.task), 'image');
  app.currentTaskId = 'task-1';
  // Another provider, no provider, a model that is gone or not usable now: the box is a chat.
  for (const change of [{ providerCatalog: [VIDEO] }, { provider: { configured: false } }, { settings: { ...app.settings, imageModel: 'gone' } },
    { providerCatalog: [{ ...IMAGE, available: false }] }]) assert.equal(mediaMode({ ...app, ...change, currentTask: () => app.task }), null);
  // The empty chat that is used again starts as a chat, with nothing left to change.
  assert.equal(app.mediaState.image.source.id, id('a'));
  forgetMaking(app, app.task);
  assert.deepEqual([app.task.making, app.mediaState.image], [undefined, { mode: 'generate', source: null }]);
});

test('while something works in the chat, the box says that the picture is made after it', () => {
  const app = makeApp();
  assert.equal(mediaPlaceholder(app), 'Describe the picture');
  app.waitReason = () => 'Wait until this reply ends.';
  assert.equal(mediaPlaceholder(app), 'Describe the picture. It can be made when this reply ends.');
  app.replies.set('task-1', { kind: 'media', mediaKind: 'image' });
  assert.equal(mediaPlaceholder(app), 'Describe the picture. It can be made when this one is finished.');
});

test('Edit under a picture: the composer starts from it, in its shape, and says what to change', async () => {
  calls.length = 0;
  const app = makeApp([one()]);
  delete app.task.making;
  press(draw(app, app.task.messages[0]), 'Edit');
  assert.equal(mediaMode(app), 'image');
  assert.equal(body.querySelector('#chat-input').placeholder, 'Say what to change in the picture');
  const bar = body.querySelector('#media-bar');
  assert.equal(bar.querySelector('.media-source img').src, `scalemax-media://${id('a')}/`);
  answer = () => ({ ok: true, data: { items: [{ id: id('f'), kind: 'image', mime: 'image/png' }] } });
  await generateFromComposer(app, 'Add a boat', 'task-1');
  const [, input] = calls.splice(0)[0];
  assert.deepEqual([input.mode, input.sourceId, input.options.size], ['edit', id('a'), '1536x1024']);
  // One change after another: the next starts from the new one.
  assert.equal(app.mediaState.image.source.id, id('f'));
  // Taken away: a new picture again.
  press(body.querySelector('#media-bar'), 'Remove the picture');
  assert.equal(app.mediaState.image.mode, 'generate');
  assert.equal(body.querySelector('.media-source'), null);
});

test('what is changed belongs to its chat: another chat makes a new picture, and the first one finds its own again', async () => {
  calls.length = 0;
  const app = makeApp([one()]);
  press(draw(app, app.task.messages[0]), 'Edit');
  const second = { id: 'task-2', title: 'New chat', messages: [], making: 'image' };
  app.tasks.push(second);
  let finish = null;
  answer = () => new Promise((resolve) => { finish = () => resolve({ ok: true, data: { items: [{ id: id('f'), kind: 'image', mime: 'image/png' }] } }); });
  const changing = generateFromComposer(app, 'Add a boat', 'task-1');
  await new Promise((resolve) => setImmediate(resolve));
  app.currentTaskId = 'task-2';
  renderMediaBar(app);
  assert.equal(body.querySelector('.media-source'), null, 'nothing to change in the new chat');
  // The first chat's result comes while the second is on screen: it is the first one's to go on from.
  finish();
  await changing;
  answer = () => ({ ok: true, data: { items: [{ id: id('e'), kind: 'image', mime: 'image/png' }] } });
  calls.length = 0;
  await generateFromComposer(app, 'A green teapot', 'task-2');
  assert.deepEqual([calls[0][1].mode, calls[0][1].sourceId], ['generate', undefined]);
  app.currentTaskId = 'task-1';
  renderMediaBar(app);
  assert.equal(app.mediaState.image.mode, 'edit');
  assert.equal(app.mediaState.image.source.id, id('f'));
});

test('a change that was sent goes with the picture of its own chat, whichever chat is on screen by then', async () => {
  calls.length = 0;
  const app = makeApp([one()]);
  press(draw(app, app.task.messages[0]), 'Edit');
  app.tasks.push({ id: 'task-2', title: 'New chat', messages: [] });
  // Its folder was still opening while the user went to look at another chat.
  app.currentTaskId = 'task-2';
  renderMediaBar(app);
  answer = () => ({ ok: true, data: { items: [{ id: id('f'), kind: 'image', mime: 'image/png' }] } });
  await generateFromComposer(app, 'Add a boat', 'task-1');
  assert.deepEqual([calls[0][1].mode, calls[0][1].sourceId, calls[0][1].options.size], ['edit', id('a'), '1536x1024']);
  assert.equal(body.querySelector('.media-source'), null, 'nothing of it in the chat on screen');
  app.currentTaskId = 'task-1';
  renderMediaBar(app);
  assert.equal(app.mediaState.image.source.id, id('f'), 'and the next change starts from the new picture');
  // The state of a chat that no bar was drawn after (a chat model was picked meanwhile).
  app.currentTaskId = 'task-3';
  answer = () => ({ ok: true, data: { items: [{ id: id('e'), kind: 'image', mime: 'image/png' }] } });
  await generateFromComposer(app, 'Add a bird', 'task-1');
  app.currentTaskId = 'task-1';
  renderMediaBar(app);
  assert.equal(app.mediaState.image.source.id, id('e'));
});

test('Animate makes it the first picture of a video, in its shape', () => {
  const app = makeApp([{ ...one(), media: [{ id: id('a'), kind: 'image', mime: 'image/png', width: 600, height: 1000 }] }]);
  press(draw(app, app.task.messages[0]), 'Animate');
  assert.equal(mediaMode(app), 'video');
  assert.deepEqual([app.mediaState.video.mode, app.mediaState.video.source.id, app.mediaState.video.shape], ['animate', id('a'), { aspectRatio: '9:16' }]);
});

test('a picture added to the message box is the one to start from, when a model here can', () => {
  const app = makeApp();
  assert.equal(startFromPicture(app, { id: id('a'), name: 'cat.png', width: 10, height: 20 }), true);
  assert.deepEqual(app.mediaState.image.source, { id: id('a'), kind: 'image', label: 'cat.png', width: 10, height: 20 });
  delete app.task.making;
  assert.equal(startFromPicture(app, { id: id('a') }), false);
  const other = makeApp([], [{ ...IMAGE, media: { ...IMAGE.media, edit: false } }]);
  assert.equal(startFromPicture(other, { id: id('a') }), false);
  assert.deepEqual(other.toasts, ['No model of this provider can change pictures. Another provider can be added in Settings.']);
  assert.equal(startFrom(other, { id: id('a'), kind: 'image' }, 'video', 'animate'), false);
});

test('pictures made with another key are made again, changed and asked after with the same', async () => {
  calls.length = 0;
  const app = makeApp([], [{ id: 'a', displayName: 'Astra' }]);
  Object.assign(app, { provider: { kind: 'scalemax', configured: true, profileId: 'luna', model: 'a' }, providerProfiles: [{ id: 'luna', name: 'Small', configured: true, models: [] }, { id: 'main', name: 'ScaleMax', configured: true, models: [IMAGE, VIDEO] }] });
  app.task.makingBy = { profileId: 'main', model: 'img-1' };
  assert.equal(mediaMode(app), 'image');
  answer = () => ({ ok: true, data: { items: [{ id: id('d'), kind: 'image', mime: 'image/png' }] } });
  await generateFromComposer(app, 'A lake', 'task-1');
  const paid = () => calls.splice(0).filter(([name]) => name === 'generate').map(([, input]) => [input.model, input.profileId]);
  assert.deepEqual(paid(), [['img-1', 'main']]);
  const message = app.task.messages.at(-1);
  assert.deepEqual([message.mediaJob.profileId, message.mediaJob.apart], ['main', true]);
  // Back to a chat: what is done with that picture goes on with its key, and the chats keep theirs.
  delete app.task.making;
  delete app.task.makingBy;
  press(draw(app, message), 'Make again');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([paid(), app.task.making], [[['img-1', 'main']], undefined]);
  press(draw(app, message), 'Edit');
  assert.deepEqual([app.task.making, app.task.makingBy, app.provider.profileId], ['image', { profileId: 'main', model: 'img-1' }, 'luna']);
  assert.equal(app.toasts.at(-1), 'Pictures in this chat are made with “ScaleMax”. Your chats stay with Astra.');
  // A picture the provider in use made, and chats went to another one since: that one is asked, as ever.
  const own = { role: 'assistant', text: 'x', media: [{ id: id('e'), kind: 'image', mime: 'image/png' }], mediaJob: { ...JOB, profileId: 'main' } };
  app.task.messages.push(own);
  delete app.task.making;
  delete app.task.makingBy;
  press(draw(app, own), 'Make again');
  assert.deepEqual([paid(), app.toasts.at(-1)], [[], 'No model of this provider makes pictures. Another provider can be added in Settings.']);
  // A video that was started is asked after with the key it was started with.
  const late = { role: 'assistant', text: 'x', mediaJob: { kind: 'video', model: 'vid-1', modelName: 'Clip One', mode: 'generate', prompt: 'waves', options: {}, profileId: 'main', taskId: 'v1', failed: true, code: 'TIMEOUT', error: '' } };
  app.task.messages.push(late);
  press(draw(app, late), 'Get the video');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(paid(), [['vid-1', 'main']]);
});

test('with two keys that both make them, a picture or video is changed with the one it was made with', () => {
  const EDITOR = { ...VIDEO, media: { ...VIDEO.media, edit: true } };
  const app = makeApp([], [IMAGE, EDITOR]);
  Object.assign(app, {
    provider: { kind: 'scalemax', configured: true, profileId: 'second', model: 'a' },
    providerProfiles: [{ id: 'second', name: 'Work', configured: true, models: [] }, { id: 'first', name: 'Home', configured: true, models: [IMAGE, EDITOR] }],
  });
  const made = (kind, extra) => ({ role: 'assistant', text: 'x', media: [{ id: id(kind[0] === 'i' ? 'a' : 'b'), kind, mime: 'x/y' }], mediaJob: { ...JOB, kind, model: kind === 'image' ? 'img-1' : 'vid-1', profileId: 'first', apart: true, ...extra } });
  const by = (message, label) => {
    app.task.messages = [message];
    delete app.task.making;
    delete app.task.makingBy;
    press(draw(app, message), label);
    return [app.task.making, app.task.makingBy?.profileId || app.provider.profileId];
  };
  assert.deepEqual(by(made('image'), 'Edit'), ['image', 'first']);
  assert.equal(app.toasts.at(-1), 'Pictures in this chat are made with “Home”. Your chats stay with their own model.');
  assert.deepEqual(by(made('image'), 'Animate'), ['video', 'first']);
  assert.deepEqual(by(made('video'), 'Edit'), ['video', 'first']);
  // Made with the key in use then, and chats went to another one: a video is only known to its own key; a
  // picture goes along as a file.
  assert.deepEqual(by(made('video', { apart: undefined }), 'Edit'), ['video', 'first']);
  assert.deepEqual(by(made('image', { apart: undefined }), 'Edit'), ['image', 'second']);
  const ours = made('video', { profileId: 'second', apart: undefined });
  assert.deepEqual(by(ours, 'Edit'), ['video', 'second']);
  // The chat makes new ones with the other key by now: that one does not know this video either.
  Object.assign(app.task, { messages: [ours], making: 'video', makingBy: { profileId: 'first', model: 'vid-1' } });
  press(draw(app, ours), 'Edit');
  assert.deepEqual([app.task.making, app.task.makingBy], ['video', undefined]);
});

test('what a picture is changed from is kept with the chat, and without it nothing is made and paid for', async () => {
  calls.length = 0;
  const saves = [];
  const app = makeApp([one()]);
  app.persist = async (key) => { saves.push(key); };
  // Closed and opened again: only what is saved with the chat is left, checked as it is read.
  const again = async (task) => {
    const { readTasks } = await import('../src/task-fields.mjs');
    const next = makeApp();
    [next.task] = next.tasks = readTasks(JSON.parse(JSON.stringify([{ title: 'x', ...task }])));
    renderMediaBar(next);
    return next;
  };
  press(draw(app, app.task.messages[0]), 'Edit');
  assert.deepEqual(app.task.makingFrom, { mode: 'edit', source: { id: id('a'), kind: 'image', label: 'From this chat', width: 1536, height: 1024 }, shape: { size: '1536x1024' } });
  assert.ok(saves.includes('tasks'));
  let next = await again(app.task);
  assert.equal(body.querySelector('.media-source img').src, `scalemax-media://${id('a')}/`);
  answer = () => ({ ok: true, data: { items: [{ id: id('f'), kind: 'image', mime: 'image/png' }] } });
  await generateFromComposer(next, 'now make it blue', 'task-1');
  assert.deepEqual([calls[0][1].mode, calls[0][1].sourceId, calls[0][1].options.size], ['edit', id('a'), '1536x1024']);
  assert.equal(next.task.makingFrom.source.id, id('f'), 'the next change starts from the new one, also after a restart');
  // A source that cannot be read: it is still a change, and Send asks for the picture.
  calls.length = 0;
  next = await again({ ...app.task, makingFrom: { mode: 'edit', source: { id: '../x', kind: 'image' } } });
  assert.equal(await generateFromComposer(next, 'now make it blue', 'task-1'), false);
  assert.deepEqual([calls.length, next.toasts], [0, ['Choose a picture first']]);
  // The first picture of a video, too.
  press(draw(app, app.task.messages[0]), 'Animate');
  next = await again(app.task);
  await generateFromComposer(next, 'The camera goes around it', 'task-1');
  assert.deepEqual([calls[0][1].kind, calls[0][1].mode, calls[0][1].sourceId], ['video', 'animate', id('a')]);
  // Taken away, or a chat again: nothing is left of it.
  press(body.querySelector('#media-bar'), 'Remove the picture');
  assert.equal(next.task.makingFrom, undefined);
  forgetMaking(app, app.task);
  assert.equal('makingFrom' in app.task, false);
});

test('a video that is being made is kept with the message that asked for it, with its number', async () => {
  const app = makeApp([{ role: 'user', text: 'before' }]);
  const saves = [];
  app.persist = async (key) => { saves.push([key, structuredClone(app.task.messages.at(-1).mediaJob)]); };
  bindMediaUi(app);
  let finish;
  answer = () => new Promise((resolve) => { finish = resolve; });
  app.task.making = 'video';
  const done = generateFromComposer(app, 'waves at the beach', 'task-1');
  const { requestId } = app.replies.get('task-1');
  assert.equal(app.task.messages.at(-1).mediaJob.taskId, undefined);
  for (const phase of ['queued', 'generating']) try { progress({ requestId, phase, taskId: 'v1' }); } catch { /* its card is not here */ }
  assert.deepEqual(saves.filter(([key, job]) => key === 'tasks' && job?.taskId === 'v1').length, 1, 'saved once, as soon as it is known');
  // The app goes down now. What is read again says that it broke off, and offers the video.
  const { cutOffJob } = await import('../src/media-job.mjs');
  const job = cutOffJob(app.task.messages.at(-1));
  assert.deepEqual([job.failed, job.code, job.taskId, job.prompt], [true, 'CLOSED', 'v1', 'waves at the beach']);
  assert.equal(labels(draw(app, { role: 'assistant', text: 'x', mediaJob: job }))[0], 'Get the video');
  assert.equal(cutOffJob(app.task.messages[0]), null);
  finish({ ok: true, data: { items: [{ id: id('b'), kind: 'video', mime: 'video/mp4' }] } });
  await done;
  assert.equal(cutOffJob(app.task.messages.at(-1)), null);
});

test('nothing is sent that cannot work, and the words stay', async () => {
  calls.length = 0;
  const app = makeApp();
  assert.equal(await generateFromComposer(app, 'x'.repeat(4001), 'task-1'), false);
  app.mediaState = { image: { mode: 'edit', source: null }, video: { mode: 'generate', source: null } };
  assert.equal(await generateFromComposer(app, 'Add a boat', 'task-1'), false);
  // The model went away while the chat's folder opened; and a chat never makes one.
  app.settings.imageModel = 'none';
  assert.equal(await generateFromComposer(app, 'A lake', 'task-1', 'image'), false);
  assert.equal(app.toasts.length, 3);
  delete app.task.making;
  assert.equal(await generateFromComposer(app, 'A lake', 'task-1'), false);
  assert.match(app.toasts[0], /^Too long for this model: 4,001 of 4,000 characters\.$/);
  assert.deepEqual([calls.length, app.task.messages.length], [0, 0]);
});

test('while it is made: a frame for each, how far it is, and what is kept if the window closes', async () => {
  calls.length = 0;
  const app = makeApp();
  bindMediaUi(app);
  let finish;
  answer = () => new Promise((resolve) => { finish = resolve; });
  app.task.making = 'video';
  const done = generateFromComposer(app, 'Waves', 'task-1');
  const reply = app.replies.get('task-1');
  const card = renderWaiting(reply);
  const bar = card.querySelector('.media-wait-bar');
  assert.equal(card.querySelectorAll('.media-wait-frame').length, 1);
  assert.equal(bar.classList.contains('is-unknown'), true);
  reply.view = { bubble: new FakeElement('div') };
  reply.view.bubble.append(card);
  // (The status line itself is src/reply-ui.js's.)
  reply.view.status = null;
  try { progress({ requestId: reply.requestId, phase: 'rendering', progress: 60, taskId: 'video-7' }); } catch { /* its own parts are not here */ }
  assert.equal(reply.progress, 60);
  assert.equal(renderWaiting(reply).querySelector('.media-wait-bar').getAttribute('aria-valuenow'), '60');
  assert.deepEqual([unfinishedJob(reply.requestId).code, unfinishedJob(reply.requestId).taskId, unfinishedJob('other')], ['CLOSED', 'video-7', null]);
  finish({ ok: false, error: { code: 'TIMEOUT', message: 'slow' } });
  await done;
  assert.deepEqual([app.task.messages.at(-1).mediaJob.code, app.task.messages.at(-1).mediaJob.taskId], ['TIMEOUT', 'video-7']);
  assert.equal(unfinishedJob(reply.requestId), null);
});

test('a task deleted meanwhile gets no message', async () => {
  const app = makeApp();
  answer = () => { app.tasks = []; return { ok: true, data: { items: [] } }; };
  await generateFromComposer(app, 'A lake', 'task-1');
  assert.deepEqual(app.task.messages.map((message) => message.role), ['user']);
});

test('the choices above the message box are in words, and a model\'s own', () => {
  const app = makeApp();
  renderMediaBar(app);
  const bar = body.querySelector('#media-bar');
  assert.deepEqual(bar.querySelectorAll('option').slice(0, 5).map((option) => option.textContent), ['Square · 1024 × 1024', 'Wide · 1536 × 1024', 'Tall · 1024 × 1536', 'Low', 'High']);
  assert.equal(bar.querySelector('.media-cost').textContent, '≈ $0.01–$0.02');
  assert.deepEqual(effectiveOptions(IMAGE, { size: 'gone', quality: 'high', n: 9 }), { size: '1024x1024', quality: 'high', n: 1 });
  delete app.task.making;
  renderMediaBar(app);
  assert.equal(bar.hidden, true);
});

test('each model has its own limits, as its entry names them', () => {
  const model = (media) => ({ id: 'v', output: 'video', media: { kind: 'video', durationMin: 4, durationMax: 8, defaultDuration: 8, aspectRatios: [], resolutions: [], ...media } });
  assert.deepEqual([promptLimit(model({ maxPrompt: 15_000 })), promptLimit(model()), promptLimit(null)], [15_000, 4000, 4000]);
  assert.equal(tooLong(model({ maxPrompt: 15_000 }), ` ${'x'.repeat(15_000)} `), '');
  assert.equal(tooLong(model({ maxPrompt: 15_000 }), 'x'.repeat(15_001)), 'Too long for this model: 15,001 of 15,000 characters.');
  // A length chosen for another model is not sent to one that does not take it.
  assert.equal(effectiveOptions(model(), { duration: 12 }).duration, 8);
  assert.equal(effectiveOptions(model({ durationMax: 15 }), { duration: 12 }).duration, 12);
});

test('the length of a long description shows before it is sent, and the seconds a clip may have', () => {
  const app = makeApp();
  app.task.making = 'video';
  renderMediaBar(app);
  const bar = body.querySelector('#media-bar');
  const input = body.querySelector('#chat-input');
  assert.equal(bar.querySelector('.media-length').hidden, true, 'nothing to say about a short one');
  input.value = 'x'.repeat(3900);
  renderMediaBar(app);
  assert.equal(bar.querySelector('.media-length').textContent, '3,900 of 4,000 characters');
  assert.equal(bar.querySelector('.media-length').classList.contains('is-over'), false);
  input.value = 'x'.repeat(4001);
  renderMediaBar(app);
  assert.equal(bar.querySelector('.media-length').classList.contains('is-over'), true);
  input.value = '';
  const { durationMin, durationMax } = app.providerCatalog.find((model) => model.id === 'vid-1').media;
  assert.ok(bar.querySelectorAll('.media-field-label').some((label) => label.textContent === `${durationMin} to ${durationMax}`));
});
