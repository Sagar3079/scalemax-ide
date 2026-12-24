import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canResume, failureText, isMediaMessage, jobAspect, jobCount, mediaCaption, mediaFailure, nearestShape,
  normalizeMediaItems, normalizeMediaJob, qualityLabel, sizeLabel, sizeParts, sourceKind,
} from '../src/media-job.mjs';

const ID = 'm-00000000000000a1';
const JOB = { kind: 'image', model: 'img-1', modelName: 'Image One', mode: 'generate', prompt: 'A lake', options: { size: '1536x1024', quality: 'low', n: 2 } };

test('the pictures of a message: only real ids, with their size when it makes sense', () => {
  assert.deepEqual(normalizeMediaItems([
    { id: ID, kind: 'image', mime: 'image/png', width: 800, height: 600, path: '/etc/passwd' },
    { id: ID, kind: 'video', mime: 'video/mp4', seconds: 6, width: -1, height: 5 },
    { id: '../x', kind: 'image' }, { id: ID, kind: 'audio' }, null, 'x',
  ]), [
    { id: ID, kind: 'image', mime: 'image/png', width: 800, height: 600 },
    { id: ID, kind: 'video', mime: 'video/mp4', seconds: 6 },
  ]);
  assert.equal(normalizeMediaItems(Array.from({ length: 30 }, () => ({ id: ID, kind: 'image' }))).length, 10);
  assert.deepEqual(normalizeMediaItems({ 0: { id: ID } }), []);
});

test('a stored job is read back whole, and nothing else with it', () => {
  assert.deepEqual(normalizeMediaJob(JSON.parse(JSON.stringify(JOB))), JOB);
  assert.deepEqual(normalizeMediaJob({ ...JOB, mode: 'hack', sourceId: '../../x', taskId: 'v1', options: { size: 7, n: 900, evil: 1 } }),
    { ...JOB, mode: 'generate', options: {} });
  assert.deepEqual(normalizeMediaJob({ ...JOB, kind: 'video', taskId: 'video-12', failed: true, code: 'TIMEOUT', error: 'x'.repeat(900) }).error.length, 400);
  assert.equal(normalizeMediaJob({ ...JOB, kind: 'video', taskId: 'a b/../c' }).taskId, undefined);
  for (const bad of [null, [], 'x', {}, { kind: 'image' }, { kind: 'audio', model: 'x' }]) assert.equal(normalizeMediaJob(bad), null);
  assert.equal(isMediaMessage({ role: 'user', mediaRequest: 'Image' }) && isMediaMessage({ mediaJob: JOB }) && isMediaMessage({ media: [1] }), true);
  assert.equal(isMediaMessage({ role: 'user', text: 'hi' }) || isMediaMessage(null), false);
});

test('what a job starts from', () => {
  assert.deepEqual(['generate', 'edit'].map((mode) => sourceKind('image', mode)), ['', 'image']);
  assert.deepEqual(['generate', 'animate', 'edit', 'extend'].map((mode) => sourceKind('video', mode)), ['', 'image', 'video', 'video']);
});

test('sizes and qualities in words', () => {
  assert.deepEqual(['1024x1024', '1536x1024', '9:16', 'auto', '4k', 'hd'].map(sizeLabel), ['Square · 1024 × 1024', 'Wide · 1536 × 1024', 'Tall · 9:16', 'Automatic', '4K', 'HD']);
  assert.deepEqual(['low', 'auto', '720p', '2k', 'ultra_high'].map(qualityLabel), ['Low', 'Automatic', '720p', '2K', 'Ultra high']);
  assert.deepEqual([sizeParts('16:9'), sizeParts('0x5'), sizeParts('wide'), sizeParts(null)], [[16, 9], null, null, null]);
});

test('a changed picture keeps its shape', () => {
  const sizes = ['auto', '1024x1024', '1536x1024', '1024x1536'];
  assert.equal(nearestShape(sizes, { width: 4000, height: 3000 }), '1536x1024');
  assert.equal(nearestShape(sizes, { width: 900, height: 1600 }), '1024x1536');
  assert.equal(nearestShape(['16:9', '9:16', '1:1'], { width: 500, height: 510 }), '1:1');
  assert.equal(nearestShape(['auto'], { width: 500, height: 500 }), '');
  assert.equal(nearestShape(sizes, {}), '');
});

test('the empty frames have the shape and the number of what will come', () => {
  assert.equal(jobAspect(JOB), 1.5);
  assert.equal(jobAspect({ kind: 'video', options: { aspectRatio: '9:16' } }), 9 / 16);
  assert.equal(jobAspect({ kind: 'video', options: {} }), 16 / 9);
  assert.equal(jobAspect({ kind: 'image', options: { size: 'auto' } }), 1);
  assert.equal(jobAspect({ kind: 'image', options: { size: '9000x10' } }), 4);
  assert.deepEqual([jobCount(JOB), jobCount({ kind: 'video', options: { n: 4 } }), jobCount(null)], [2, 1, 1]);
});

test('the line under a picture: the model, its real size, the quality', () => {
  assert.equal(mediaCaption({ kind: 'image', width: 1254, height: 836 }, JOB), 'Image One  ·  1254 × 836  ·  Low quality');
  assert.equal(mediaCaption({ kind: 'image' }, { ...JOB, options: { size: '1024x1024', quality: '4k' } }), 'Image One  ·  1024 × 1024  ·  4K');
  assert.equal(mediaCaption({ kind: 'image' }, { ...JOB, options: { size: 'auto', quality: 'auto' } }), 'Image One');
  assert.equal(mediaCaption({ kind: 'video' }, { kind: 'video', modelName: 'Clip', options: { resolution: '720p', duration: 6 } }), 'Clip  ·  720p  ·  6 s');
  assert.equal(mediaCaption({ kind: 'video', seconds: 5.04, width: 1280, height: 720 }, { kind: 'video', modelName: 'Clip', options: { resolution: '720p', duration: 6 } }), 'Clip  ·  1280 × 720  ·  5 s');
  assert.equal(mediaCaption({ kind: 'image' }, null), '');
});

test('what went wrong, in plain words', () => {
  const said = (kind, code, message) => { const { title, detail, topUp } = mediaFailure(kind, { code, message }); return [title, detail, topUp]; };
  assert.deepEqual(said('image', 'INSUFFICIENT_CREDIT', 'Not enough credit on this key: you have $0.01 left'), ['There is not enough credit for this picture.', 'You have $0.01 left', true]);
  assert.deepEqual(said('image', 'PROVIDER_ERROR', 'The provider refused the request (HTTP 502): no capacity right now'), ['The picture could not be made.', 'No capacity right now', false]);
  assert.deepEqual(said('image', 'PROVIDER_ERROR', 'The provider refused the request (HTTP 400): rejected by our safety system'), ['This picture was refused because of what it would show.', 'Change the description.', false]);
  const refused = (kind, words) => said(kind, 'PROVIDER_ERROR', `The provider refused the request (HTTP 400): ${words}`)[1];
  assert.equal(refused('video', "'duration' must be an integer between 4 and 15."), 'This model makes videos of 4 to 15 seconds. Choose a length between them.');
  assert.equal(refused('image', "'prompt' must be at most 31900 characters."), 'The description is too long: this model takes 31,900 characters at most.');
  assert.equal(refused('video', "'aspect_ratio' must be one of 16:9, 9:16."), 'This model does not take that shape. Choose another one.');
  assert.deepEqual(said('video', 'CANCELLED', 'x'), ['You stopped this one.', 'If it had started, it may still be charged.', false]);
  assert.deepEqual(said('image', 'CANCELLED', 'x'), ['You stopped this one.', '', false]);
  assert.deepEqual(said('video', 'TIMEOUT', 'Check the provider dashboard.'), ['The video took too long.', 'Try again in a moment.', false]);
  assert.deepEqual(said('video', '', ''), ['The video could not be made.', 'Try again in a moment.', false]);
  assert.equal(failureText('image', { code: 'NETWORK_ERROR', message: 'ECONNRESET' }), 'ScaleMax could not be reached. Check your internet connection, then try again.');
  // The key is what is wrong, not the model that was picked.
  assert.deepEqual(said('image', 'UNAUTHORIZED', 'Your ScaleMax key expired on 24 Dec 2026. Renew it, then try again.'), ['The picture could not be made.', 'Your ScaleMax key expired on 24 Dec 2026. Renew it, then try again.', true]);
  assert.deepEqual(said('video', 'UNAUTHORIZED', 'This ScaleMax key is switched off. Use another key in Settings.'), ['The video could not be made.', 'This ScaleMax key is switched off. Use another key in Settings.', false]);
  assert.deepEqual(said('image', 'UNAUTHORIZED', 'Your plan does not include this model. Pick another one.'), ['Your key cannot use this model.', 'Your plan does not include this model. Pick another one.', false]);
  // Nothing a customer reads speaks of "the provider".
  for (const code of ['', 'PROVIDER_ERROR', 'UNAUTHORIZED', 'RATE_LIMITED', 'TIMEOUT', 'NOT_FOUND', 'CLOSED']) {
    assert.doesNotMatch(failureText('video', { code, message: 'The provider refused the request (HTTP 500).' }), /provider|HTTP/i, code);
  }
});

test('a video that may still be there can be asked after', () => {
  const job = { kind: 'video', model: 'v', failed: true, taskId: 'video-1', code: 'TIMEOUT' };
  assert.equal(canResume(job), true);
  assert.equal(canResume({ ...job, code: 'CLOSED' }), true);
  for (const other of [{ code: 'GENERATION_FAILED' }, { code: 'NOT_FOUND' }, { taskId: '' }, { failed: false }, { kind: 'image' }]) assert.equal(canResume({ ...job, ...other }), false);
});
