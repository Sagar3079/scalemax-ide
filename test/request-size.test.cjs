'use strict';
// How much ScaleMax sends to a model before the user has said much, and how much of a chat it sends
// again unchanged. Measured on the real request bodies (test/fixtures/measure-requests.cjs), so a
// longer tool text, another tool in the base set or something that changes at the start shows here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { firstRequest, longChat, partsOf, sizeOf, repeated, asRead, tokens, TURNS } = require('./fixtures/measure-requests.cjs');

const MAX_FIRST_REQUEST = 2_800;
// The window has the browser too, which a run without a window has not: one more line in use_addon.
const BROWSER_LINE = 120;

test('the first request of a new chat is at most 2,800 tokens (characters / 4)', async () => {
  for (const product of ['code', 'cowork']) {
    const body = await firstRequest({ product });
    const parts = partsOf(body);
    const total = tokens(sizeOf(body) + BROWSER_LINE);
    const detail = `${total} tokens: ${parts.instructions} characters of instructions, ${parts.tools} of ${parts.toolCount} tools (${JSON.stringify(parts.sizes)}), ${parts.messages} of messages`;
    assert.ok(total <= MAX_FIRST_REQUEST, detail);
    // …and it is the whole request: the everyday tools, the instructions, the folder and the message.
    assert.equal(parts.toolCount, 18, detail);
    for (const name of ['workspace_read', 'workspace_edit', 'workspace_run', 'document_read', 'web_search', 'agent_task', 'skill', 'use_addon']) assert.ok(parts.sizes[name], name);
    assert.match(parts.system, /^You are ScaleMax Code[\s\S]*# Skills/);
    assert.match(parts.newest, /^<scalemax>\nDate: [\s\S]*Files in it: src\/, check\.js[\s\S]*Git: branch [\s\S]*<\/scalemax>\n\nPlease make a cup cost 5 instead of 4$/);
  }
});

test('a chat of ten messages with three tool rounds each sends what it sent before again, byte for byte', async () => {
  const { requests, events, code } = await longChat();
  assert.equal(code, 0);
  assert.equal(requests.length, TURNS * 4);
  assert.deepEqual(events.filter((event) => event.type === 'step' && event.phase === 'done').map((event) => event.ok), Array(TURNS * 3).fill(true), 'every tool call worked');
  const starts = new Set(requests.map(({ body }) => JSON.stringify([body.tools, body.messages[0]])));
  assert.equal(starts.size, 1, 'the tools and the instructions are the same in all of them');
  const at = (message, round) => asRead(requests.find((request) => request.message === message && request.round === round).body);
  for (let message = 0; message < TURNS; message += 1) {
    for (let round = 1; round < 4; round += 1) assert.ok(at(message, round).startsWith(at(message, round - 1)), `message ${message + 1}, request ${round + 1}`);
    // The next message leaves out what the tools of the last one said, nothing before that.
    if (message) assert.ok(at(message, 0).startsWith(at(message - 1, 0)), `the start of message ${message + 1}`);
  }
  const { same, fresh } = repeated(requests);
  assert.ok(tokens(fresh) <= 10_500, `${tokens(fresh)} tokens sent new`);
  assert.ok(same / (same + fresh) > 0.9, `${Math.round((same / (same + fresh)) * 100)}% repeated`);
});
