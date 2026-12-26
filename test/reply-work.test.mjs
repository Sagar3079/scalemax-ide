// The line for a stretch of thinking and tools (src/reply-work.mjs): what it counts and how it says it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callOf, cutReasoning, replyStretches, spanText, workLine } from '../src/reply-work.mjs';

const call = (tool, extra = {}) => ({ server: 'Workspace', tool, ok: true, ...extra });

test('how long something took, in words', () => {
  assert.deepEqual([40, 400, 9876, 12_345, 72_000, 7_500_000].map((ms) => spanText(ms)), ['under 0.1 s', '0.4 s', '9.8 s', '12 s', '1 min 12 s', '2 h 5 min']);
  assert.deepEqual([0, 999, 6000].map((ms) => spanText(ms, { whole: true })), ['0 s', '0 s', '6 s']);
  for (const odd of [-1, NaN, Infinity, '5', null, undefined]) assert.equal(spanText(odd), '');
});

test('the line says what was done, how often, and what did not work', () => {
  assert.equal(workLine({ ms: 6400, calls: [call('read_file'), call('read_file'), call('search'), call('read_file')] }), 'Thought 6 s, read 3 files, searched once');
  assert.equal(workLine({ ms: 300 }), 'Thought 1 s', 'never "0 s"');
  assert.equal(workLine({ calls: [call('search'), call('search')] }), 'Searched 2 times');
  assert.equal(workLine({ calls: [call('edit_file', { ok: false }), call('edit_file')] }), 'Made 2 edits (1 failed)');
  assert.equal(workLine({ calls: [call('run_command'), call('run_command', { ok: false }), call('run_command', { ok: false, outcome: 'denied' })] }), 'Ran 2 commands (1 failed, 1 not run)');
  assert.equal(workLine({ calls: [call('run_command', { ok: false })] }), 'Tried to run a command (failed)');
  assert.equal(workLine({ calls: [call('edit_file', { ok: false, outcome: 'denied' })] }), 'Did not edit a file');
  // Cut off is not failed.
  assert.equal(workLine({ calls: [call('run_command', { ok: false, stopped: true })] }), 'Ran a command, stopped');
  // Tools of connected apps count by app, whatever their names are.
  assert.equal(workLine({ calls: [{ server: 'GitHub', tool: 'list_issues', ok: true }, { server: 'GitHub', tool: 'get_issue', ok: true }, { server: 'Notes', tool: 'x', ok: true }] }), 'Used GitHub 2 times, used Notes');
  assert.equal(workLine({ calls: [{ server: 'Add-ons', tool: 'use_addon', ok: true }] }), 'Turned on an add-on');
  // An app of the ScaleMax key is called by its own name.
  const app = (title, tool) => callOf({ title, server: 'ScaleMax Connectors', tool, ok: true });
  assert.equal(workLine({ calls: [app('CoinGecko · get-coin-info', 'coingecko__get-coin-info'), app('CoinGecko · compare-coins', 'coingecko__compare-coins'), app('Kiwi.com · search-flight', 'kiwi__search-flight')] }), 'Used CoinGecko 2 times, used Kiwi.com');
  assert.equal(workLine({ calls: [app('Connected app', 'x__y')] }), 'Used a connected app');
  assert.equal(workLine({ calls: [{ server: '', tool: '', ok: true }, { server: '', tool: '', ok: true }] }), 'Did 2 steps');
  assert.equal(workLine(), '');
  assert.deepEqual(callOf({ title: 'Edited a.js', ok: false, server: 'Workspace', tool: 'edit_file', preview: 'Error: the user denied this tool call.' }), { server: 'Workspace', tool: 'edit_file', ok: false, outcome: 'denied' });
});

test('the thinking is cut to its thoughts only when the two fit', () => {
  assert.deepEqual(cutReasoning('One\n\nTwo two', [{ chars: 3 }, { chars: 0 }, { chars: 7 }]), ['One', '', 'Two two']);
  assert.equal(cutReasoning('Something else', [{ chars: 3 }]), null);
  const steps = [{ type: 'thought', durationMs: 1000, chars: 3 }, { type: 'note', text: 'n' }, { type: 'thought', durationMs: 2000, chars: 4 }];
  assert.deepEqual(replyStretches({ steps, reasoning: 'does not fit' }).map((item) => (item.type === 'note' ? item.text : item.parts.map((part) => part.text))), [['does not fit'], 'n', ['']]);
  assert.deepEqual(replyStretches({}), []);
});
