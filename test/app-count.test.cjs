'use strict';
// The once-a-day count of copies in use (lib/app-count.cjs): what is sent, how often, and the switch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAppCounter, dayOf, COUNT_URL } = require('../lib/app-count.cjs');

const DAY = 24 * 60 * 60 * 1000;
function setup({ data = {}, status = 204, on = true, ...options } = {}) {
  const state = { data, status, on, time: Date.parse('2026-12-14T10:00:00Z'), sent: [] };
  const counter = createAppCounter({
    version: '1.0.0-beta.12', platform: 'win32', arch: 'x64', enabled: () => state.on, now: () => state.time,
    store: { readAll: () => structuredClone(state.data), update: (change) => { change(state.data); return state.data; } },
    fetchImpl: async (url, init) => {
      if (state.status === 0) throw new Error('offline');
      state.sent.push({ url, init });
      return new Response(null, { status: state.status });
    },
    ...options,
  });
  return { state, counter };
}

test('once a day it sends a random number, the version, the system and the chip, and nothing else', async () => {
  const { state, counter } = setup();
  assert.equal(await counter.tick(), true);
  assert.equal(await counter.tick(), false, 'once');
  const [{ url, init }] = state.sent;
  assert.equal(url, COUNT_URL);
  assert.deepEqual(Object.keys(init.headers), ['content-type']);
  const body = JSON.parse(init.body);
  assert.deepEqual(body, { id: state.data.appCount.id, version: '1.0.0-beta.12', system: 'windows', arch: 'x64' });
  state.time += DAY;
  assert.equal(await counter.tick(), true);
  assert.equal(JSON.parse(state.sent[1].init.body).id, body.id, 'the same copy');
});

test('switched off, nothing is sent or made', async () => {
  const { state, counter } = setup({ on: false });
  assert.equal(await counter.tick(), false);
  assert.deepEqual([state.sent, state.data], [[], {}]);
  state.on = true;
  assert.equal(await counter.tick(), true);
});

test('offline or refused, it tries again later and stays the same copy', async () => {
  const { state, counter } = setup({ status: 0 });
  assert.equal(await counter.tick(), false);
  const { id } = state.data.appCount;
  state.status = 503;
  assert.equal(await counter.tick(), false);
  state.status = 204;
  assert.equal(await counter.tick(), true);
  assert.equal(state.data.appCount.id, id);
});

test('a damaged number is replaced, two at once send one, an unknown system sends none', async () => {
  const damaged = setup({ data: { appCount: { id: 'x', day: 3 } } });
  assert.deepEqual(await Promise.all([damaged.counter.tick(), damaged.counter.tick()]), [true, false]);
  assert.match(damaged.state.data.appCount.id, /^[0-9a-f-]{36}$/);
  for (const options of [{ platform: 'freebsd' }, { platform: 'constructor' }, { arch: 'ia32' }]) assert.equal(await setup(options).counter.tick(), false);
});

test('days change at midnight in India', () => {
  assert.equal(dayOf(Date.parse('2026-12-14T18:29:59Z')), '2026-12-14');
  assert.equal(dayOf(Date.parse('2026-12-14T18:30:00Z')), '2026-12-15');
});

test('only a released copy on a person\'s computer is counted, and Settings has the switch', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /if \(!app\.isPackaged \|\| process\.env\.SCALEMAX_SMOKE === '1' \|\| process\.env\.CI\) return;\n\s+setTimeout\(count/);
  const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
  assert.match(page, /id="count-toggle" class="switch"/);
});

test('the switches about going online are kept after a restart', async () => {
  const { normalizeSettings } = await import('../src/domain.mjs');
  const kept = normalizeSettings({ countMe: false, checkUpdates: false });
  assert.deepEqual([kept.countMe, kept.checkUpdates], [false, false]);
  assert.equal(normalizeSettings({}).countMe, undefined, 'on unless switched off');
});
