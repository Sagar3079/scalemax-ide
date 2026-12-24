'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { contextLimits, compactTokensOf, COMPACT_TOKENS } = require('../lib/compaction.cjs');

// window, longest answer, hard, and the limit with the setting at 200k, 400k and 1M.
const TABLE = [
  [128_000, 16_000, 108_800, [108_800, 108_800, 108_800]],
  [200_000, 64_000, 160_000, [160_000, 160_000, 160_000]],
  [272_000, 128_000, 217_600, [200_000, 217_600, 217_600]],
  [400_000, 128_000, 320_000, [200_000, 320_000, 320_000]],
  [1_000_000, 65_000, 850_000, [200_000, 400_000, 850_000]],
  [1_000_000, 384_000, 800_000, [200_000, 400_000, 800_000]],
  [1_050_000, 128_000, 892_500, [200_000, 400_000, 892_500]],
  [undefined, undefined, null, [200_000, 400_000, 1_000_000]],
];
const SETTINGS = [200_000, 400_000, 1_000_000];

test('where a chat is shortened: the setting, or the model\'s window less room for the answer', () => {
  for (const [contextWindow, maxOutputTokens, hard, limits] of TABLE) {
    SETTINGS.forEach((compactTokens, index) => {
      assert.deepEqual(contextLimits({ contextWindow, maxOutputTokens, compactTokens }), { window: contextWindow ?? null, hard, limit: limits[index] },
        `${contextWindow} (${maxOutputTokens}) at ${compactTokens}`);
    });
  }
  assert.deepEqual(contextLimits({ contextWindow: 1_000_000 }), { window: 1_000_000, hard: 850_000, limit: 400_000 }, 'nothing chosen: 400k');
  assert.deepEqual(contextLimits(), { window: null, hard: null, limit: 400_000 });
});

test('the setting is a whole number from 100,000 to 1,000,000, else the default', () => {
  assert.equal(compactTokensOf({}), 400_000);
  assert.equal(compactTokensOf({ compactTokens: 100_000 }), 100_000);
  assert.equal(compactTokensOf({ compactTokens: 1_000_000 }), 1_000_000);
  for (const compactTokens of [99_999, 1_000_001, 0, -1, 250_000.5, '200000', NaN, Infinity, null, {}]) assert.equal(compactTokensOf({ compactTokens }), COMPACT_TOKENS.default, String(compactTokens));
  for (const settings of [null, undefined, 'x', 3]) assert.equal(compactTokensOf(settings), 400_000);
});

test('the window works it out exactly like main', async () => {
  const domain = await import('../src/domain.mjs');
  const windows = [undefined, null, 0, -5, 1, 7, 4096, 32_768, 128_000, 131_072, 200_000, 262_144, 272_000, 1_000_000, 1_048_576, 2_000_000, '200000', 1.5];
  const outputs = [undefined, 0, 1, 4096, 8192, 65_536, 128_000, 384_000, -1, 'x'];
  for (const contextWindow of windows) {
    for (const maxOutputTokens of outputs) {
      for (const compactTokens of [undefined, 1, 100_000, 333_333, 400_000, 1_000_000, '400000']) {
        const input = { contextWindow, maxOutputTokens, compactTokens };
        const limits = contextLimits(input);
        assert.deepEqual(domain.contextLimits(input), limits, JSON.stringify(input));
        if (limits.hard !== null) assert.ok(limits.hard >= 0 && limits.hard < limits.window && limits.limit <= limits.hard && Number.isInteger(limits.hard), JSON.stringify({ input, limits }));
        assert.equal(domain.compactTokensOf({ compactTokens }), compactTokensOf({ compactTokens }));
      }
    }
  }
  assert.equal(domain.normalizeSettings({}).compactTokens, 400_000);
  assert.equal(domain.normalizeSettings({ compactTokens: 200_000 }).compactTokens, 200_000);
  assert.equal(domain.normalizeSettings({ compactTokens: 5 }).compactTokens, 400_000);
});
