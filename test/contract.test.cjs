'use strict';
// The names the parts of the window and of main agreed on. Each module's own tests say what the
// functions do; this one only fails when a name another module calls is gone.
const test = require('node:test');
const assert = require('node:assert/strict');

test('the shared modules offer the agreed names', () => {
  const names = {
    'official-prices': ['baseModelId', 'priceFor', 'officialNano'],
    'live-meter': ['createLiveMeter', 'estimateTokens'],
    'add-ons': ['createAddOnSource'],
    'output-shape': ['shapeOutput'],
    compaction: ['contextLimits', 'compactTokensOf'],
    permissions: ['savedPermission', 'requestPermission'],
    'reply-fields': ['replyFields', 'questionFields'],
  };
  for (const [name, exported] of Object.entries(names)) {
    const module = require(`../lib/${name}.cjs`);
    for (const key of exported) assert.equal(typeof module[key], 'function', `lib/${name}.cjs ${key}`);
  }
  const meter = require('../lib/live-meter.cjs').createLiveMeter({});
  for (const key of ['start', 'piece', 'retry', 'end', 'add', 'snapshot']) assert.equal(typeof meter[key], 'function', `meter.${key}`);
  const source = require('../lib/add-ons.cjs').createAddOnSource({ base: { chatTools: async () => ({ tools: [] }), callTool: async () => ({}), describeCall: () => null } });
  for (const key of ['chatTools', 'callTool', 'describeCall', 'resolve', 'missingTool', 'fork', 'inUse']) assert.equal(typeof source[key], 'function', `source.${key}`);
});

test('what a meter remembers of a reply is what the window keeps of it', async () => {
  const { normalizeMetrics } = await import('../src/domain.mjs');
  const kept = Object.keys(normalizeMetrics({ tps: 60, contextTokens: 5, contextStart: 4, officialNanoUsd: 3, officialStatus: 'priced', officialEstimated: true })).sort();
  assert.deepEqual(kept, ['contextStart', 'contextTokens', 'officialEstimated', 'officialNanoUsd', 'officialStatus', 'tps']);
});
