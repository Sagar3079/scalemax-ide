'use strict';

// Pictures a tool takes (browser_screenshot) reach the model as a message after the round's
// results, only when the model reads pictures, labelled as untrusted, and only the newest few stay.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createToolLoop, addToolPictures, toolPictures, readsPictures } = require('../lib/tool-loop.cjs');

const PICTURE = 'data:image/jpeg;base64,AAAA';

function setup({ vision }) {
  const requests = [];
  const replies = [
    { content: null, toolCalls: [{ id: 'c1', name: 'browser_screenshot', arguments: '{}' }], model: 'm' },
    { content: null, toolCalls: [{ id: 'c2', name: 'browser_screenshot', arguments: '{}' }], model: 'm' },
    { content: 'Looks fine.', toolCalls: [], model: 'm' },
  ];
  const provider = {
    snapshot: () => ({ model: 'm', models: [{ id: 'm', vision }] }),
    async send() { return { text: '' }; },
    async complete(request) {
      requests.push(structuredClone(request));
      return structuredClone(replies.shift());
    },
    cancel: () => false,
  };
  const source = {
    async chatTools() {
      return {
        tools: [{ type: 'function', function: { name: 'browser_screenshot', description: 'x', parameters: { type: 'object', properties: {} } } }],
        resolve: (name) => (name === 'browser_screenshot' ? { serverId: 'Browser', toolName: 'screenshot', readOnly: true, exclusive: true } : null),
        errors: [],
      };
    },
    async callTool() { return { text: 'Took a screenshot.', images: [PICTURE, 'https://example.com/not-a-data-url.png'] }; },
  };
  const loop = createToolLoop({ provider, mcp: source, maxRounds: 5 });
  return { loop, requests };
}

test('a model that reads pictures gets the screenshot after the results, labelled', async () => {
  const { loop, requests } = setup({ vision: true });
  const result = await loop.send({ requestId: 'r1', messages: [{ role: 'user', content: 'Check the page' }] }, { permission: 'bypass' });
  assert.equal(result.text, 'Looks fine.');
  const second = requests[1].messages;
  const tool = second.findIndex((message) => message.role === 'tool');
  assert.match(second[tool].content, /^Took a screenshot\.\n\[The picture this tool took follows in the next message\.\]$/);
  const pictures = second[tool + 1];
  assert.equal(pictures.role, 'user');
  assert.match(pictures.content[0].text, /taken by a tool[\s\S]*not from the user[\s\S]*untrusted/);
  assert.deepEqual(pictures.content.slice(1), [{ type: 'image_url', image_url: { url: PICTURE } }]);
  // Two screenshots: both are kept (the limit is two).
  const third = requests[2].messages;
  assert.equal(third.filter((message) => Array.isArray(message.content)).length, 2);
});

test('a model that does not read pictures gets a note instead', async () => {
  const { loop, requests } = setup({ vision: false });
  await loop.send({ requestId: 'r2', messages: [{ role: 'user', content: 'Check the page' }] }, { permission: 'bypass' });
  const second = requests[1].messages;
  assert.ok(second.every((message) => typeof message.content === 'string' || message.content === null));
  assert.match(second.find((message) => message.role === 'tool').content, /does not read pictures/);
});

test('only the newest pictures stay; only data URLs of pictures are used', () => {
  const chat = [];
  addToolPictures(chat, [PICTURE]);
  addToolPictures(chat, [PICTURE]);
  addToolPictures(chat, [PICTURE]);
  assert.match(chat[0].content, /earlier screenshot was here/);
  assert.equal(chat.filter((message) => Array.isArray(message.content)).length, 2);
  assert.deepEqual(toolPictures([PICTURE, 'data:text/html;base64,AAAA', 'https://x/y.png', 42, `data:image/png;base64,${'A'.repeat(2 * 1024 * 1024)}`]), [PICTURE]);
  assert.equal(readsPictures({ model: 'm', models: [{ id: 'm', vision: true }] }), true);
  assert.equal(readsPictures({ model: 'm', models: [{ id: 'm' }] }), false);
  assert.equal(readsPictures(null), false);
});

test('a request over the size limit drops tool pictures before any tool result', () => {
  const { pruneToolResults } = require('../lib/tool-loop.cjs');
  const big = `data:image/jpeg;base64,${'A'.repeat(900 * 1024)}`;
  const chat = [{ role: 'user', content: 'go' }];
  for (let round = 0; round < 4; round += 1) {
    chat.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${round}`, type: 'function', function: { name: 'browser_screenshot', arguments: '{}' } }] });
    chat.push({ role: 'tool', tool_call_id: `c${round}`, content: `result ${round} ${'x'.repeat(3000)}` });
    chat.push({ role: 'user', toolPictures: true, content: [{ type: 'text', text: 'note' }, { type: 'image_url', image_url: { url: big } }] });
  }
  // Four pictures of 0.9 MB each are over the 3.5 MB a request may be; the context budget is not.
  const pruned = pruneToolResults(chat, 10 * 1024 * 1024);
  assert.equal(pruned, 0, 'no tool result was shortened');
  assert.ok(chat.filter((message) => message.role === 'tool').every((message) => !message.pruned));
  const gone = chat.filter((message) => message.toolPictures && typeof message.content === 'string');
  assert.ok(gone.length >= 1);
  assert.ok(Array.isArray(chat[chat.length - 1].content), 'the newest picture stays');
  // An unknown context window still keeps the request size.
  const unknown = chat.map((message) => (message.toolPictures ? { ...message, content: [{ type: 'text', text: 'n' }, { type: 'image_url', image_url: { url: big } }] } : message));
  pruneToolResults(unknown, Infinity, { picturesOnly: true });
  assert.ok(unknown.some((message) => message.toolPictures && typeof message.content === 'string'));
});
