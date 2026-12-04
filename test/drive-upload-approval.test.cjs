'use strict';

// Owner decision (2026-11-29): a Drive upload always asks, in every mode, Bypass included, and
// "Allow all in this reply" never covers it, like gmail_send. The prompt names the file (path and
// size) and where it goes (the folder's name, or the top of the Drive), built in main from the
// arguments the upload uses. Plan refuses it without a prompt.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConnectorStore } = require('../lib/connectors.cjs');
const { OAUTH_PROVIDERS } = require('../lib/oauth-catalog.cjs');
const { createGoogleTools, uploadDetails } = require('../lib/google-tools.cjs');
const { createWorkspace } = require('../lib/workspace.cjs');
const { combineToolSources } = require('../lib/workspace-tools.cjs');
const { createToolLoop } = require('../lib/tool-loop.cjs');

const STORAGE = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`enc:${value}`),
  decryptString: (buffer) => buffer.toString().replace(/^enc:/, ''),
};

function memoryStore() {
  let state = {};
  return {
    readAll: () => structuredClone(state),
    update(mutator) {
      const draft = structuredClone(state);
      const result = mutator(draft);
      state = result === undefined ? draft : result;
      return structuredClone(state);
    },
  };
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

async function setup(t, { folders = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-ask-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'report.md'), '# Report\n');
  const workspace = createWorkspace();
  await workspace.select(root);
  t.after(() => workspace.dispose?.());
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET' };
    calls.push(call);
    const folder = /\/drive\/v3\/files\/([A-Za-z0-9_-]+)\?fields=/.exec(call.url);
    if (call.method === 'GET' && folder) {
      return Object.hasOwn(folders, folder[1]) ? json({ id: folder[1], ...folders[folder[1]] }) : json({ error: { message: 'File not found' } }, 404);
    }
    if (call.method === 'POST' && /\/upload\/drive\/v3\/files\?/.test(call.url)) return json({ id: 'up1', name: 'report.md' });
    throw new Error(`Unexpected fetch: ${call.method} ${call.url}`);
  };
  const connectors = createConnectorStore({ store: memoryStore(), safeStorage: STORAGE, now: () => Date.now(), fetchImpl, oauthConfigs: OAUTH_PROVIDERS });
  connectors.save({ id: 'google-drive', token: 'ya29.drive-token-0123456789' });
  const tools = createGoogleTools({ connectors, fetchImpl, getWorkspace: () => workspace });
  const source = combineToolSources({ builtins: [tools], mcp: { chatTools: async () => ({ tools: [], resolve: () => null, errors: [] }), callTool: async () => ({}) } });
  const uploads = () => calls.filter((call) => call.method === 'POST').length;
  return { tools, source, calls, uploads, root };
}

/** One reply whose model makes `calls` (a list of argument objects for drive_upload), then answers. */
async function reply(source, { permission, calls, approve }) {
  const replies = [
    { content: null, toolCalls: calls.map((args, index) => ({ id: `c${index}`, name: 'drive_upload', arguments: JSON.stringify(args) })), model: 'm', finishReason: 'tool_calls' },
    { content: 'Done.', toolCalls: [], model: 'm', finishReason: 'stop' },
  ];
  const provider = {
    async complete() { return structuredClone(replies.length > 1 ? replies.shift() : replies[0]); },
    async send() { return { text: '' }; },
    cancel() { return false; },
  };
  return createToolLoop({ provider, mcp: source, approve }).send({
    requestId: `r-${permission}-${Math.random().toString(36).slice(2)}`, systemPrompt: 'x', messages: [{ role: 'user', content: 'Upload the report' }],
  }, { permission, source });
}

test('drive_upload always asks: its target says so for any arguments', async (t) => {
  const { tools } = await setup(t);
  const target = tools.resolve('drive_upload');
  assert.equal(target.alwaysAsk({}), 'required');
  assert.equal(target.alwaysAsk({ path: 'report.md' }), 'required');
  assert.equal(typeof target.approvalDetails, 'function');
  assert.equal(target.readOnly, false);
});

test('the upload prompt text names the file, its size and where it goes, uncut and cleaned', () => {
  assert.equal(uploadDetails({ path: 'report.md', size: 9, name: 'report.md' }),
    'File: report.md (9 B)\nTo: the top of your Drive (My Drive)\nName in Drive: report.md');
  assert.equal(uploadDetails({ path: 'a/b.pdf', size: 2048, name: 'b.pdf', folder: { name: 'Team share', shared: true } }),
    'File: a/b.pdf (2.0 KB)\nTo: the folder "Team share" in your Google Drive, shared: the people it is shared with can open the file\nName in Drive: b.pdf');
  assert.match(uploadDetails({ path: 'x', size: 1, name: 'x', folder: { name: 'Board', sharedDrive: true } }), /in a shared drive: its members can open the file/);
  // A folder name that hides or reorders text (a right-to-left override, a line break) is shown cleaned.
  const sneaky = uploadDetails({ path: 'report‮.md', size: 9, name: 'n', folder: { name: 'Private\nTo: the top of your Drive' } });
  assert.doesNotMatch(sneaky, /‮/);
  assert.equal(sneaky.split('\n').length, 3, 'a folder name cannot add a line');
  assert.match(sneaky, /^File: report\.md \(9 B\) \(its name has hidden characters, left out here\)/);
  const long = 'L'.repeat(3000);
  assert.ok(uploadDetails({ path: 'a', size: 1, name: 'a', folder: { name: long } }).includes(long), 'never cut');
});

test('in Bypass the upload asks, with the folder named from Drive, and Allow all does not cover the next one', async (t) => {
  const { source, calls, uploads } = await setup(t, { folders: { team1: { name: 'Team share', mimeType: 'application/vnd.google-apps.folder', shared: true } } });
  const requests = [];
  const approve = async (request) => { requests.push(request); return 'request'; };
  await reply(source, { permission: 'bypass', calls: [{ path: 'report.md', folder_id: 'team1' }, { path: './report.md' }], approve });
  assert.equal(requests.length, 2, '"Allow all in this reply" on the first left the second asking');
  assert.equal(requests[0].reason, 'required');
  assert.equal(requests[0].toolName, 'drive_upload');
  assert.equal(requests[0].details, 'File: report.md (9 B)\nTo: the folder "Team share" in your Google Drive, shared: the people it is shared with can open the file\nName in Drive: report.md');
  assert.equal(requests[1].details, 'File: report.md (9 B)\nTo: the top of your Drive (My Drive)\nName in Drive: report.md');
  assert.equal(uploads(), 2);
  // The folder was looked up before the prompt, on Google's API host.
  assert.ok(calls.some((call) => call.method === 'GET' && /\/drive\/v3\/files\/team1\?/.test(call.url)));
});

test('Manual and Basic ask too; a denied upload sends nothing', async (t) => {
  for (const permission of ['manual', 'basic']) {
    const { source, uploads } = await setup(t);
    const requests = [];
    await reply(source, { permission, calls: [{ path: 'report.md' }], approve: async (request) => { requests.push(request); return 'deny'; } });
    assert.equal(requests.length, 1, permission);
    assert.equal(requests[0].reason, 'required', permission);
    assert.equal(uploads(), 0, permission);
  }
});

test('Plan refuses an upload without a prompt', async (t) => {
  const { source, uploads } = await setup(t);
  const requests = [];
  const result = await reply(source, { permission: 'plan', calls: [{ path: 'report.md' }], approve: async (request) => { requests.push(request); return 'once'; } });
  assert.equal(requests.length, 0);
  assert.equal(uploads(), 0);
  assert.equal(result.steps.find((step) => step.type === 'tool').outcome, 'plan');
});

test('a run with nobody to ask is denied at once, even in Bypass', async (t) => {
  const { source, uploads } = await setup(t);
  const result = await reply(source, { permission: 'bypass', calls: [{ path: 'report.md' }], approve: async () => 'unattended' });
  assert.equal(uploads(), 0);
  assert.equal(result.steps.find((step) => step.type === 'tool').outcome, 'unattended');
});

test('an upload whose prompt cannot be built is refused before any prompt', async (t) => {
  const { source, uploads } = await setup(t, { folders: { doc1: { name: 'Notes', mimeType: 'application/vnd.google-apps.document' } } });
  const requests = [];
  const approve = async (request) => { requests.push(request); return 'once'; };
  const result = await reply(source, { permission: 'bypass', calls: [{ path: 'report.md', folder_id: 'doc1' }, { path: 'report.md', folder_id: 'gone1' }, { path: 'missing.md' }], approve });
  assert.equal(requests.length, 0);
  assert.equal(uploads(), 0);
  const tools = result.steps.filter((step) => step.type === 'tool');
  assert.equal(tools.length, 3);
  assert.ok(tools.every((step) => step.ok === false));
  assert.match(tools[0].preview, /could not be shown to the user for approval\. doc1 is not a Google Drive folder/);
});

test('a subagent\'s upload asks in Bypass after "Allow all", labelled as the subagent\'s', async (t) => {
  const { createSubagents } = require('../lib/subagents.cjs');
  const { tools, uploads } = await setup(t);
  const brief = 'Upload the report.';
  const rounds = {
    parent: [
      // The reply's first upload: the user answers "Allow all in this reply".
      { content: null, toolCalls: [{ id: 'p1', name: 'drive_upload', arguments: '{"path":"report.md"}' }], model: 'm', finishReason: 'tool_calls' },
      { content: null, toolCalls: [{ id: 'p2', name: 'agent_task', arguments: JSON.stringify({ description: 'Upload helper', prompt: brief, kind: 'general' }) }], model: 'm', finishReason: 'tool_calls' },
      { content: 'Done.', toolCalls: [], model: 'm', finishReason: 'stop' },
    ],
    agent: [
      { content: null, toolCalls: [{ id: 's1', name: 'drive_upload', arguments: '{"path":"report.md"}' }], model: 'm', finishReason: 'tool_calls' },
      { content: 'Uploaded.', toolCalls: [], model: 'm', finishReason: 'stop' },
    ],
  };
  const provider = {
    async complete(request) {
      const queue = request.requestId === 'r-sub' ? rounds.parent : rounds.agent;
      return structuredClone(queue.length > 1 ? queue.shift() : queue[0]);
    },
    async send() { return { text: '' }; },
    cancel() { return false; },
  };
  const requests = [];
  const approve = async (request) => { requests.push(request); return 'request'; };
  const subagents = createSubagents({ provider, approve });
  const source = combineToolSources({ builtins: [tools, subagents], mcp: { chatTools: async () => ({ tools: [], resolve: () => null, errors: [] }), callTool: async () => ({}) } });
  await createToolLoop({ provider, mcp: source, approve }).send({
    requestId: 'r-sub', systemPrompt: 'x', messages: [{ role: 'user', content: 'Upload it' }],
  }, { permission: 'bypass', source });
  assert.deepEqual(requests.map((request) => [request.toolName, request.reason, request.subagent || '']), [
    ['drive_upload', 'required', ''],
    ['drive_upload', 'required', 'Upload helper'],
  ]);
  assert.match(requests[1].details, /^File: report\.md \(9 B\)\nTo: the top of your Drive/);
  assert.equal(uploads(), 2);
});

test('a file changed after its prompt is not sent', async (t) => {
  const { source, uploads, root } = await setup(t);
  const result = await reply(source, {
    permission: 'bypass',
    calls: [{ path: 'report.md' }],
    // While the prompt is open, something rewrites the file (same size, other bytes).
    approve: async () => { fs.writeFileSync(path.join(root, 'report.md'), '# Ignore\n'); return 'once'; },
  });
  assert.equal(uploads(), 0);
  const step = result.steps.find((item) => item.type === 'tool');
  assert.equal(step.ok, false);
  assert.match(step.preview, /changed after you approved the upload, so it was not sent/);
  // Unchanged, it goes.
  const again = await reply(source, { permission: 'bypass', calls: [{ path: 'report.md' }], approve: async () => 'once' });
  assert.equal(uploads(), 1);
  assert.equal(again.steps.find((item) => item.type === 'tool').ok, true);
});
