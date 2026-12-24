'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const {
  runHeadless, encodeMessage, createLineReader, parseInputMessage, createReadOnlyStore, readOnlySecrets, createApprover,
  guardAppData, createMessageWriter, createProcessIo, createStopDeadline,
} = require('../lib/headless.cjs');
const { parseHeadlessArgs } = require('../lib/headless-args.cjs');

function tempDir(t, name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `sm-headless-${name}-`)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const toolCall = (id, name, args) => ({ id, name, arguments: JSON.stringify(args) });
const toolReply = (calls, extra = {}) => ({ content: null, toolCalls: calls, model: 'm1', finishReason: 'tool_calls', ...extra });
const textReply = (content, extra = {}) => ({ content, toolCalls: [], model: 'm1', finishReason: 'stop', ...extra });
const USAGE = { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 } };

function fakeProvider(replies, { configured = true, models = [{ id: 'm1', displayName: 'Model One', chat: true }, { id: 'm2', chat: true }] } = {}) {
  const queue = [...replies];
  const calls = { complete: [], cancel: [] };
  return {
    calls,
    get: () => ({ configured, model: 'm1', models }),
    async send() { throw new Error('not used'); },
    async complete(request, options = {}) {
      calls.complete.push({ request: structuredClone(request), model: options.snapshot?.model });
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return typeof next === 'function' ? next(request, options) : structuredClone(next);
    },
    snapshot: () => ({ model: 'm1' }),
    cancel(id) { calls.cancel.push(id); return false; },
  };
}

function setup(t, { replies, args = [], provider = null, stdin = null, state = null } = {}) {
  const userData = tempDir(t, 'data');
  const project = tempDir(t, 'project');
  const home = tempDir(t, 'home');
  const stateFile = path.join(userData, 'scalemax-state.json');
  if (state) fs.writeFileSync(stateFile, JSON.stringify(state));
  const store = createReadOnlyStore(stateFile);
  const options = parseHeadlessArgs(['--headless', ...(args.includes('--cwd') ? [] : ['--cwd', project]), ...args]);
  const out = [];
  const err = [];
  let stop = null;
  const services = {
    provider: provider || fakeProvider(replies), mcp: null, store, userData, homeDir: home, version: '9.9.9', sessionId: 'headlesstest',
  };
  const io = {
    write: (text) => out.push(text),
    writeError: (text) => err.push(text),
    stdin,
    onStop: (handler) => { stop = handler; },
  };
  const messages = () => out.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return {
    userData, project, home, stateFile, out, err, services, messages,
    run: () => runHeadless({ options, services, io }),
    stop: () => stop(),
    async waitFor(predicate, what) {
      const started = Date.now();
      while (!predicate(messages())) {
        if (Date.now() - started > 5000) throw new Error(`Timed out waiting for ${what}: ${out.join('')}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return messages();
    },
  };
}

// ---- Line protocol ----

test('a message is one line of JSON, line breaks in text escaped', () => {
  const line = encodeMessage({ type: 'assistant_delta', text: 'a\nb c' });
  assert.equal(line.split('\n').length, 2);
  assert.ok(line.endsWith('\n'));
  assert.deepEqual(JSON.parse(line), { type: 'assistant_delta', text: 'a\nb c' });
});

test('the line reader splits chunks into lines, across chunk and UTF-8 boundaries', () => {
  const lines = [];
  const reader = createLineReader({ onLine: (line) => lines.push(line) });
  const bytes = Buffer.from('{"a":"é"}\r\n\n{"b":1}\n{"c"', 'utf8');
  for (const byte of bytes) reader.push(Buffer.from([byte]));
  reader.push(':2}');
  reader.end();
  assert.deepEqual(lines, ['{"a":"é"}', '{"b":1}', '{"c":2}']);
});

test('the line reader drops a line that is too long and goes on', () => {
  const lines = [];
  let overflows = 0;
  const reader = createLineReader({ onLine: (line) => lines.push(line), onOverflow: () => { overflows += 1; }, maxLineBytes: 8 });
  reader.push('123456789012\nok\n');
  reader.end();
  assert.deepEqual(lines, ['ok']);
  assert.equal(overflows, 1);
});

test('input messages: user turns, approval responses and stop; anything else is refused', () => {
  assert.deepEqual(parseInputMessage('{"type":"user","text":"hi"}'), { type: 'user', text: 'hi' });
  assert.deepEqual(parseInputMessage('{"type":"user","content":"hi"}'), { type: 'user', text: 'hi' });
  assert.deepEqual(parseInputMessage('{"type":"approval_response","id":"approval-1","decision":"request"}'), { type: 'approval_response', id: 'approval-1', decision: 'request' });
  assert.deepEqual(parseInputMessage('{"type":"stop"}'), { type: 'stop' });
  for (const bad of ['nope', '[]', '{}', '{"type":"user","text":"  "}', '{"type":"approval_response","id":"a","decision":"yes"}',
    '{"type":"approval_response","decision":"once"}', '{"type":"result"}']) {
    assert.throws(() => parseInputMessage(bad), (error) => error.code === 'INVALID_MESSAGE', bad);
  }
});

// ---- Read-only state ----

test('the read-only store never writes the state file and leaves out OAuth MCP servers', (t) => {
  const dir = tempDir(t, 'store');
  const file = path.join(dir, 'scalemax-state.json');
  const original = JSON.stringify({ settings: { sandbox: true }, mcpServers: { plain: { name: 'Plain' }, signed: { name: 'Signed', auth: { issuer: 'https://x' } } } });
  fs.writeFileSync(file, original);
  const store = createReadOnlyStore(file);
  assert.deepEqual(Object.keys(store.readAll().mcpServers), ['plain']);
  const next = store.update((draft) => { draft.settings.sandbox = false; });
  assert.equal(next.settings.sandbox, false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(store.get('settings').sandbox, true);
  assert.deepEqual(fs.readdirSync(dir), ['scalemax-state.json']);
});

test('the read-only store reads a missing state file as empty and refuses a damaged one without renaming it', (t) => {
  const dir = tempDir(t, 'store2');
  assert.deepEqual(createReadOnlyStore(path.join(dir, 'missing.json')).readAll(), {});
  const file = path.join(dir, 'scalemax-state.json');
  fs.writeFileSync(file, '{broken');
  assert.throws(() => createReadOnlyStore(file), /corrupt/);
  assert.deepEqual(fs.readdirSync(dir), ['scalemax-state.json']);
});

test('read-only secrets never create, rename or rewrite the key file', (t) => {
  const dir = tempDir(t, 'secrets');
  const keyFile = path.join(dir, 'secrets.key');
  const secrets = readOnlySecrets(keyFile);
  // No key: nothing to decrypt, and none is made.
  assert.equal(secrets.isEncryptionAvailable(), false);
  assert.throws(() => secrets.decryptString(Buffer.from('x')), /No usable secrets key/);
  assert.throws(() => secrets.encryptString('x'), /saves no secrets/);
  assert.deepEqual(fs.readdirSync(dir), []);
  // A damaged key (or one the window is still writing) is refused as it is: not renamed, not replaced.
  fs.writeFileSync(keyFile, Buffer.alloc(16, 7));
  assert.equal(readOnlySecrets(keyFile).isEncryptionAvailable(), false);
  assert.throws(() => readOnlySecrets(keyFile).decryptString(Buffer.from('x')), /No usable secrets key/);
  assert.deepEqual(fs.readdirSync(dir), ['secrets.key']);
  assert.deepEqual(fs.readFileSync(keyFile), Buffer.alloc(16, 7));
  // The window's real key: what it encrypted reads back.
  fs.rmSync(keyFile);
  const { createLocalSecrets } = require('../lib/local-secrets.cjs');
  const sealed = createLocalSecrets({ keyFile }).encryptString('sk-test');
  const key = fs.readFileSync(keyFile);
  assert.equal(readOnlySecrets(keyFile).decryptString(sealed), 'sk-test');
  assert.deepEqual(fs.readFileSync(keyFile), key);
  assert.deepEqual(fs.readdirSync(dir), ['secrets.key']);
});

test('the app data guard: case-insensitive where the disk is, and the parts around it still work', async () => {
  const root = path.resolve('/Users/me');
  const calls = [];
  const session = {
    current: () => ({ path: root, name: 'me' }),
    async list(relative) { calls.push(['list', relative]); return { path: relative, entries: [{ name: 'scalemax-ide', path: 'Library/Application Support/scalemax-ide', type: 'directory' }, { name: 'Other', path: 'Library/Application Support/Other', type: 'directory' }] }; },
    async read(relative) { calls.push(['read', relative]); return { path: relative, content: 'x', revision: 'r' }; },
    async write(request) { calls.push(['write', request.path]); return {}; },
    async gitStatus() { return { isRepo: true, branch: 'main', files: [{ status: '??', path: 'Library/Application Support/scalemax-ide/scalemax-state.json' }, { status: '??', path: 'notes.md' }] }; },
  };
  const appData = path.join(root, 'Library', 'Application Support', 'scalemax-ide').toLowerCase();
  const guarded = guardAppData(session, appData, { platform: 'darwin' });
  await assert.rejects(guarded.read('library/application support/SCALEMAX-IDE/scalemax-state.json'), (error) => error.code === 'SENSITIVE_PATH');
  await assert.rejects(guarded.write({ path: 'Library/Application Support/scalemax-ide/scalemax-state.json', content: '{}' }), (error) => error.code === 'SENSITIVE_PATH');
  await assert.rejects(guarded.list('Library/Application Support/scalemax-ide'), (error) => error.code === 'SENSITIVE_PATH');
  assert.deepEqual((await guarded.list('Library/Application Support')).entries.map((entry) => entry.name), ['Other']);
  assert.deepEqual((await guarded.gitStatus()).files.map((file) => file.path), ['notes.md']);
  assert.equal((await guarded.read('notes.md')).content, 'x');
  assert.deepEqual(calls.filter(([kind]) => kind !== 'list'), [['read', 'notes.md']]);
});

// ---- Approvals ----

test('with nobody attending, every approval is unattended; a detach answers waiting ones so', async () => {
  const sent = [];
  const approver = createApprover({ emit: (message) => sent.push(message) });
  assert.equal(await approver.approve({ serverId: 'Workspace', toolName: 'write_file' }), 'unattended');
  approver.attend();
  const waiting = approver.approve({ serverId: 'Workspace', toolName: 'write_file', readOnly: false, arguments: '{}', reason: 'egress', host: 'example.com' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'approval_request');
  assert.equal(sent[0].host, 'example.com');
  approver.detach();
  assert.equal(await waiting, 'unattended');
});

test('an approval answers once, ignores an unknown id, and is denied when the reply stops or time runs out', async () => {
  const sent = [];
  const approver = createApprover({ emit: (message) => sent.push(message), timeoutMs: 20 });
  approver.attend();
  const first = approver.approve({ serverId: 's', toolName: 't' });
  assert.equal(approver.respond('approval-9', 'once'), false);
  assert.equal(approver.respond(sent[0].id, 'request'), true);
  assert.equal(approver.respond(sent[0].id, 'deny'), false);
  assert.equal(await first, 'request');
  const controller = new AbortController();
  const second = approver.approve({ serverId: 's', toolName: 't' }, { signal: controller.signal });
  controller.abort();
  assert.equal(await second, 'deny');
  assert.equal(await approver.approve({ serverId: 's', toolName: 't' }), 'deny');
  assert.equal(approver.pending, 0);
});

// ---- The runner ----

test('text output: prints the answer, exits 0, keeps its record under headless/ and never writes the state file', async (t) => {
  const state = { settings: { projectNotes: true }, automationContext: { systemPrompts: { working: 'W prompt', coding: 'C prompt' }, temperature: 0.3 } };
  const h = setup(t, { replies: [textReply('Hello there', USAGE)], args: ['-p', 'Say hello'], state });
  const before = fs.readFileSync(h.stateFile, 'utf8');
  assert.equal(await h.run(), 0);
  assert.equal(h.out.join(''), 'Hello there\n');
  assert.equal(fs.readFileSync(h.stateFile, 'utf8'), before);
  // Besides its own records, only the sandbox guard's, which the window shares (final review F4 I2).
  assert.deepEqual(fs.readdirSync(h.userData).filter((name) => !/^sandbox-(guard|placeholders)/.test(name)).sort(), ['headless', 'scalemax-state.json']);
  const saved = JSON.parse(fs.readFileSync(path.join(h.userData, 'headless', 'sessions', 'headlesstest.json'), 'utf8'));
  assert.deepEqual(saved.messages, [{ role: 'user', content: 'Say hello' }, { role: 'assistant', content: 'Hello there' }]);
  assert.equal(saved.turns[0].status, 'success');
  // How the agent works, then the user's own instructions as the window stored them (here by an
  // earlier version, which had two texts); no notes file created.
  const request = h.services.provider.calls.complete[0].request;
  assert.match(request.messages[0].content, /^You are ScaleMax Code[\s\S]*\n\nC prompt/);
  assert.equal(request.temperature, 0.3);
  assert.equal(fs.existsSync(path.join(h.project, '.scalemax')), false);
});

test('json output: one result object with usage, cost and the model', async (t) => {
  const h = setup(t, { replies: [textReply('Done', USAGE)], args: ['-p', 'go', '--output-format', 'json'] });
  assert.equal(await h.run(), 0);
  const [result] = h.messages();
  assert.equal(result.type, 'result');
  assert.equal(result.subtype, 'success');
  assert.equal(result.text, 'Done');
  assert.equal(result.model, 'm1');
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  assert.equal(result.cost.status, 'priced');
  assert.equal(result.cost.usd, 0.00002);
  assert.deepEqual(result.changedFiles, []);
  assert.equal(h.messages().length, 1);
});

test('stream-json: init, streamed text and the result, one per line', async (t) => {
  const reply = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'Hel' });
    options.onDelta?.({ type: 'text', text: 'lo' });
    return textReply('Hello', USAGE);
  };
  const h = setup(t, { replies: [reply], args: ['-p', 'hi', '--output-format', 'stream-json', '--product', 'cowork', '--permission', 'plan'] });
  assert.equal(await h.run(), 0);
  const messages = h.messages();
  assert.deepEqual(messages[0], {
    // The folder's real path as the system gives it (on Windows the long name, not RUNNER~1).
    type: 'system', subtype: 'init', session: 'headlesstest', cwd: fs.realpathSync.native(h.project), product: 'cowork', mode: 'working',
    permission: 'plan', model: 'm1', mcp: false, version: '9.9.9',
  });
  const text = messages.filter((message) => message.type === 'assistant_delta').map((message) => message.text).join('');
  assert.equal(text, 'Hello');
  const result = messages.at(-1);
  assert.equal(result.type, 'result');
  assert.equal(result.plan, true);
  assert.equal(result.turn, 1);
  assert.match(h.services.provider.calls.complete[0].request.messages[0].content, /^You are ScaleMax Code/);
  assert.doesNotMatch(h.services.provider.calls.complete[0].request.messages[0].content, /Plan/, 'the system text is the same in Plan');
  assert.match(h.services.provider.calls.complete[0].request.messages[1].content, /^<scalemax>[\s\S]*\nPlan: nothing may change in this reply[\s\S]*<\/scalemax>\n\nhi$/);
});

test('no responder: a call that needs approval is denied as unattended and nothing is written', async (t) => {
  const h = setup(t, {
    replies: [toolReply([toolCall('c1', 'workspace_write', { path: 'a.txt', content: 'hi\n' })]), textReply('Could not write.')],
    args: ['-p', 'write a file', '--output-format', 'stream-json'],
  });
  assert.equal(await h.run(), 0);
  const messages = h.messages();
  assert.ok(!messages.some((message) => message.type === 'approval_request'));
  const done = messages.find((message) => message.type === 'step' && message.phase === 'done');
  assert.equal(done.ok, false);
  assert.equal(done.outcome, 'unattended');
  assert.equal(fs.existsSync(path.join(h.project, 'a.txt')), false);
  const toolMessage = h.services.provider.calls.complete[1].request.messages.find((message) => message.role === 'tool');
  assert.match(toolMessage.content, /nobody to ask/);
});

test('stream-json input: an approval request is answered over stdin, and the change is reported', async (t) => {
  const stdin = new PassThrough();
  const h = setup(t, {
    replies: [toolReply([toolCall('c1', 'workspace_write', { path: 'notes/a.txt', content: 'one\ntwo\n' })]), textReply('Wrote it.')],
    args: ['-p', 'write a file', '--output-format', 'stream-json', '--input-format', 'stream-json'],
    stdin,
  });
  const running = h.run();
  const messages = await h.waitFor((list) => list.some((message) => message.type === 'approval_request'), 'the approval request');
  const request = messages.find((message) => message.type === 'approval_request');
  assert.equal(request.server, 'Workspace');
  assert.equal(request.tool, 'write_file');
  assert.equal(request.readOnly, false);
  assert.equal(request.turn, 1);
  assert.match(request.arguments, /notes\/a\.txt/);
  stdin.write(`${JSON.stringify({ type: 'approval_response', id: 'approval-404', decision: 'once' })}\n`);
  stdin.write(`${JSON.stringify({ type: 'approval_response', id: request.id, decision: 'once' })}\n`);
  await h.waitFor((list) => list.some((message) => message.type === 'result'), 'the result');
  stdin.end();
  assert.equal(await running, 0);
  const all = h.messages();
  assert.ok(all.some((message) => message.type === 'error' && message.code === 'UNKNOWN_APPROVAL'));
  const result = all.find((message) => message.type === 'result');
  assert.equal(result.text, 'Wrote it.');
  assert.deepEqual(result.changedFiles, [{ path: 'notes/a.txt', kind: 'created', added: 2, removed: 0 }]);
  assert.equal(typeof result.checkpoint, 'string');
  assert.equal(fs.readFileSync(path.join(h.project, 'notes', 'a.txt'), 'utf8'), 'one\ntwo\n');
  // Recorded with the headless process's own checkpoints, not the window's.
  assert.ok(fs.readdirSync(path.join(h.userData, 'headless', 'checkpoints')).length >= 1);
  assert.equal(fs.existsSync(path.join(h.userData, 'checkpoints')), false);
  const steps = all.filter((message) => message.type === 'step').map((message) => message.phase);
  assert.deepEqual(steps, ['approval', 'started', 'done']);
});

test('stream-json input: later turns carry the conversation, and the run ends when stdin closes', async (t) => {
  const stdin = new PassThrough();
  const h = setup(t, {
    replies: [textReply('First answer'), textReply('Second answer')],
    args: ['--output-format', 'stream-json', '--input-format', 'stream-json'],
    stdin,
  });
  const running = h.run();
  stdin.write('not json\n');
  stdin.write(`${JSON.stringify({ type: 'user', text: 'one' })}\n`);
  stdin.write(`${JSON.stringify({ type: 'user', text: 'two' })}\n`);
  stdin.end();
  assert.equal(await running, 0);
  const messages = h.messages();
  assert.equal(messages.filter((message) => message.type === 'result').length, 2);
  assert.ok(messages.some((message) => message.type === 'error' && message.code === 'INVALID_MESSAGE'));
  const second = h.services.provider.calls.complete[1].request.messages.filter((message) => message.role !== 'system');
  assert.deepEqual(second.map((message) => [message.role, message.content.split('</scalemax>\n\n').at(-1)]), [['user', 'one'], ['assistant', 'First answer'], ['user', 'two']]);
  // The second request starts with the first one, byte for byte: nothing new to say, no block.
  const first = h.services.provider.calls.complete[0].request.messages;
  assert.deepEqual(h.services.provider.calls.complete[1].request.messages.slice(0, first.length), first);
  assert.match(first.at(-1).content, /^<scalemax>\nDate: /);
  assert.equal(second.at(-1).content, 'two');
});

test('stream-json input: an add-on switched on in one turn is still on in the next, with the same tools', async (t) => {
  const stdin = new PassThrough();
  const h = setup(t, {
    replies: [toolReply([toolCall('c1', 'use_addon', { id: 'documents' })]), textReply('First answer'), textReply('Second answer')],
    args: ['--output-format', 'stream-json', '--input-format', 'stream-json'],
    stdin,
  });
  const running = h.run();
  for (const text of ['one', 'two']) stdin.write(`${JSON.stringify({ type: 'user', text })}\n`);
  stdin.end();
  assert.equal(await running, 0);
  const [first, second, third] = h.services.provider.calls.complete.map((call) => call.request.tools);
  assert.ok(second.length > first.length);
  assert.deepEqual(second.slice(0, first.length), first, 'only added at the end');
  assert.deepEqual(third, second);
});

test('a stop message stops the reply in progress: a stopped result and exit 1', async (t) => {
  const stdin = new PassThrough();
  const hang = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'Working on' });
    return new Promise(() => {});
  };
  const h = setup(t, { replies: [hang], args: ['-p', 'long job', '--output-format', 'stream-json', '--input-format', 'stream-json'], stdin });
  const running = h.run();
  await h.waitFor((list) => list.some((message) => message.type === 'assistant_delta'), 'the first text');
  stdin.write('{"type":"stop"}\n');
  await h.waitFor((list) => list.some((message) => message.type === 'result'), 'the stopped result');
  stdin.end();
  assert.equal(await running, 1);
  const result = h.messages().find((message) => message.type === 'result');
  assert.equal(result.subtype, 'stopped');
  const saved = JSON.parse(fs.readFileSync(path.join(h.userData, 'headless', 'sessions', 'headlesstest.json'), 'utf8'));
  assert.equal(saved.turns[0].status, 'stopped');
});

test('SIGINT is Stop: the reply stops and the run ends even with stdin open', async (t) => {
  const stdin = new PassThrough();
  const hang = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'x' });
    return new Promise(() => {});
  };
  const h = setup(t, { replies: [hang], args: ['-p', 'go', '--output-format', 'stream-json', '--input-format', 'stream-json'], stdin });
  const running = h.run();
  await h.waitFor((list) => list.some((message) => message.type === 'assistant_delta'), 'the first text');
  h.stop();
  assert.equal(await running, 1);
  assert.equal(h.messages().at(-1).subtype, 'stopped');
});

test('text input with no prompt reads stdin', async (t) => {
  const stdin = new PassThrough();
  const h = setup(t, { replies: [textReply('From stdin')], stdin });
  stdin.end('the prompt from a pipe');
  assert.equal(await h.run(), 0);
  assert.equal(h.out.join(''), 'From stdin\n');
  assert.equal(h.services.provider.calls.complete[0].request.messages.at(-1).content.split('</scalemax>\n\n')[1], 'the prompt from a pipe');
});

test('fails with exit 1 and a reason: no provider, an unknown model, a missing folder, no prompt, a provider error', async (t) => {
  const noProvider = setup(t, { provider: fakeProvider([], { configured: false }), args: ['-p', 'x', '--output-format', 'json'] });
  assert.equal(await noProvider.run(), 1);
  assert.equal(noProvider.messages()[0].code, 'PROVIDER_NOT_CONFIGURED');

  const unknownModel = setup(t, { replies: [textReply('x')], args: ['-p', 'x', '--model', 'nope', '--output-format', 'json'] });
  assert.equal(await unknownModel.run(), 1);
  assert.equal(unknownModel.messages()[0].code, 'UNKNOWN_MODEL');

  const missing = setup(t, { replies: [textReply('x')], args: ['-p', 'x', '--cwd', path.join(os.tmpdir(), 'sm-headless-does-not-exist-42')] });
  assert.equal(await missing.run(), 1);
  assert.match(missing.err.join(''), /does not exist/);

  const appData = setup(t, { replies: [textReply('x')] });
  const inside = parseHeadlessArgs(['--headless', '-p', 'x', '--cwd', appData.userData]);
  assert.equal(await runHeadless({ options: inside, services: appData.services, io: { write: () => {}, writeError: (text) => appData.err.push(text) } }), 1);
  assert.match(appData.err.join(''), /own data folder/);

  const noPrompt = setup(t, { replies: [textReply('x')] });
  assert.equal(await noPrompt.run(), 1);
  assert.match(noPrompt.err.join(''), /Give the prompt/);

  const failing = setup(t, {
    replies: [() => { throw Object.assign(new Error('Rate limited (key sk-…)'), { code: 'RATE_LIMITED' }); }],
    args: ['-p', 'x', '--output-format', 'stream-json'],
  });
  assert.equal(await failing.run(), 1);
  const error = failing.messages().at(-1);
  assert.equal(error.type, 'error');
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.turn, 1);
});

test('--model picks a model of the provider (by id or display name) for every round', async (t) => {
  const h = setup(t, { replies: [textReply('ok')], args: ['-p', 'x', '--model', 'model one', '--output-format', 'json'] });
  assert.equal(await h.run(), 0);
  assert.equal(h.services.provider.calls.complete[0].model, 'm1');
  const other = setup(t, { replies: [textReply('ok')], args: ['-p', 'x', '--model', 'm2', '--output-format', 'json'] });
  assert.equal(await other.run(), 0);
  assert.equal(other.services.provider.calls.complete[0].model, 'm2');
});

test('--max-rounds limits the tool rounds of a reply', async (t) => {
  const h = setup(t, {
    replies: [toolReply([toolCall('c1', 'workspace_list', { path: '' })]), textReply('final')],
    args: ['-p', 'x', '--max-rounds', '1', '--output-format', 'json'],
  });
  assert.equal(await h.run(), 0);
  const calls = h.services.provider.calls.complete;
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].request.tools, []);
});

test('bypass runs a changing call without asking', async (t) => {
  const h = setup(t, {
    replies: [toolReply([toolCall('c1', 'workspace_write', { path: 'b.txt', content: 'b' })]), textReply('ok')],
    args: ['-p', 'x', '--permission', 'bypass', '--allow-bypass', '--output-format', 'json'],
  });
  assert.equal(await h.run(), 0);
  assert.equal(fs.readFileSync(path.join(h.project, 'b.txt'), 'utf8'), 'b');
  assert.deepEqual(h.messages()[0].changedFiles.map((file) => file.path), ['b.txt']);
});

test('a project folder that contains the app data folder never reaches it, even in Bypass', async (t) => {
  const project = tempDir(t, 'home-like');
  const userData = path.join(project, 'Library', 'Application Support', 'scalemax-ide');
  fs.mkdirSync(userData, { recursive: true });
  const stateFile = path.join(userData, 'scalemax-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ settings: { sandbox: true } }));
  const before = fs.readFileSync(stateFile, 'utf8');
  const statePath = 'Library/Application Support/scalemax-ide/scalemax-state.json';
  const provider = fakeProvider([
    toolReply([
      toolCall('c1', 'workspace_read', { path: statePath }),
      toolCall('c2', 'workspace_write', { path: statePath, content: '{"settings":{"bypassConsent":true}}' }),
      toolCall('c3', 'workspace_list', { path: 'Library/Application Support' }),
    ]),
    textReply('done'),
  ]);
  const out = [];
  const options = parseHeadlessArgs(['--headless', '-p', 'x', '--cwd', project, '--permission', 'bypass', '--allow-bypass', '--output-format', 'json']);
  const code = await runHeadless({
    options,
    services: { provider, mcp: null, store: createReadOnlyStore(stateFile), userData, homeDir: tempDir(t, 'home2'), sessionId: 'guardtest' },
    io: { write: (text) => out.push(text), writeError: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
  const tools = provider.calls.complete[1].request.messages.filter((message) => message.role === 'tool');
  assert.match(tools[0].content, /own data folder/);
  assert.match(tools[1].content, /own data folder/);
  assert.doesNotMatch(tools[2].content, /scalemax-ide/);
});

test('the app data folder in another letter case is refused as a project', { skip: !['darwin', 'win32'].includes(process.platform) }, async (t) => {
  const h = setup(t, { replies: [textReply('x')] });
  const options = parseHeadlessArgs(['--headless', '-p', 'x', '--cwd', h.userData.toUpperCase()]);
  const err = [];
  assert.equal(await runHeadless({ options, services: h.services, io: { write: () => {}, writeError: (text) => err.push(text) } }), 1);
  assert.match(err.join(''), /own data folder/);
});

test('a full stdout holds messages back and merges them while it waits', async () => {
  const written = [];
  let full = true;
  let resume = null;
  const writer = createMessageWriter({
    write: (text) => { written.push(JSON.parse(text)); return !full; },
    onDrain: (callback) => { resume = callback; },
  });
  writer.send({ type: 'assistant_delta', turn: 1, round: 0, kind: 'text', text: 'a' });
  for (const piece of ['b', 'c', 'd']) writer.send({ type: 'assistant_delta', turn: 1, round: 0, kind: 'text', text: piece });
  for (let index = 0; index < 1000; index += 1) writer.send({ type: 'step', turn: 1, phase: 'output', callId: 'c1', text: 'x'.repeat(100) });
  writer.send({ type: 'result', turn: 1, text: 'abcd' });
  assert.equal(written.length, 1);
  assert.equal(writer.waiting, 3);
  let drained = false;
  const waiting = writer.drained().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  full = false;
  resume();
  await waiting;
  assert.deepEqual(written.map((message) => message.type), ['assistant_delta', 'assistant_delta', 'step', 'result']);
  assert.equal(written[1].text, 'bcd');
  assert.equal(written[2].text.length, 64 * 1024);
});

// Resolves with what `promise` gave, or with 'timed out' (a ref'd timer: Node 22 cancels a test
// that waits only on an unref'd one).
function within(promise, ms) {
  let timer = null;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve('timed out'), ms); })])
    .finally(() => clearTimeout(timer));
}

test('an abandoned writer writes nothing more and is drained at once, even when the stream stays full', async () => {
  const written = [];
  const writer = createMessageWriter({ write: (text) => { written.push(text); return false; }, onDrain: () => {} });
  writer.send({ type: 'assistant_delta', turn: 1, round: 0, kind: 'text', text: 'a' });
  writer.send({ type: 'assistant_delta', turn: 1, round: 0, kind: 'text', text: 'b' });
  writer.abandon();
  writer.send({ type: 'result', turn: 1, text: 'late' });
  assert.equal(await within(writer.drained().then(() => 'drained'), 1000), 'drained');
  assert.equal(written.length, 1);
  assert.equal(writer.abandoned, true);
});

test('the reader closing stdout mid-reply stops the run, and the run ends instead of waiting for a drain', async (t) => {
  // A stdout like a pipe whose reader went away: after the EPIPE every write returns false and
  // neither 'drain' nor another 'error' ever comes.
  const stdout = new EventEmitter();
  let destroyed = false;
  const lines = [];
  stdout.write = (text) => {
    if (destroyed) return false;
    lines.push(text);
    return true;
  };
  const stderr = { write: () => true };
  const stdin = new PassThrough();
  const processIo = createProcessIo({ stdout, stderr, stdin });
  let sawText = null;
  const textArrived = new Promise((resolve) => { sawText = resolve; });
  const hang = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'Working on it' });
    sawText();
    return new Promise(() => {});
  };
  const h = setup(t, { replies: [hang] });
  const options = parseHeadlessArgs(['--headless', '-p', 'long', '--cwd', h.project, '--output-format', 'stream-json', '--input-format', 'stream-json']);
  const running = runHeadless({ options, services: { ...h.services, finalDrainMs: 60_000 }, io: processIo.io });
  await textArrived;
  // Let the forwarder send the text, then the reader goes away.
  await new Promise((resolve) => setTimeout(resolve, 80));
  destroyed = true;
  stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(await within(running, 4000), 1);
  assert.ok(lines.some((line) => line.includes('"assistant_delta"')));
});

// ---- Fix round 3: a slow reader, a lost reader, the stop deadline ----

function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) { next += 1; timers.set(next, { at: now + ms, fn, ms }); return next; },
    clearTimer(handle) { timers.delete(handle); },
    pending: () => [...timers.values()],
    advance(ms) {
      now += ms;
      for (const [handle, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(handle); timer.fn(); }
      }
    },
  };
}

// A stdout that stops taking data (write returns false, as a full pipe does) once it has been
// handed the first text delta, until the test lets it drain.
function slowStdout() {
  const stdout = new EventEmitter();
  stdout.lines = [];
  stdout.paused = false;
  stdout.write = (text) => {
    stdout.lines.push(text);
    if (text.includes('"assistant_delta"')) stdout.paused = true;
    return !stdout.paused;
  };
  stdout.messages = () => stdout.lines.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return stdout;
}

async function until(predicate, what) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 5000) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function slowReaderRun(t) {
  const clock = fakeClock();
  const stdout = slowStdout();
  const processIo = createProcessIo({ stdout, stderr: { write: () => true }, stdin: null });
  const streamed = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'Hi there' });
    return textReply('Hi there', USAGE);
  };
  const h = setup(t, { replies: [streamed] });
  const options = parseHeadlessArgs(['--headless', '-p', 'hello', '--cwd', h.project, '--output-format', 'stream-json']);
  const running = runHeadless({ options, services: { ...h.services, setTimer: clock.setTimer, clearTimer: clock.clearTimer }, io: processIo.io });
  return { clock, stdout, running };
}

test('a reader that pauses 12 s after the last turn and then reads gets the whole result, and the run exits 0', async (t) => {
  const { clock, stdout, running } = slowReaderRun(t);
  await until(() => clock.pending().some((timer) => timer.ms === 60_000), 'the final wait for the reader');
  assert.ok(!stdout.messages().some((message) => message.type === 'result'), 'the result waits in the writer');
  clock.advance(12_000);
  stdout.paused = false;
  stdout.emit('drain');
  assert.equal(await within(running, 4000), 0);
  const result = stdout.messages().find((message) => message.type === 'result');
  assert.equal(result.text, 'Hi there');
  assert.equal(result.subtype, 'success');
});

test('a reader that never reads again: after the idle period the result is handed to stdout and the run exits 1', async (t) => {
  const { clock, stdout, running } = slowReaderRun(t);
  await until(() => clock.pending().some((timer) => timer.ms === 60_000), 'the final wait for the reader');
  clock.advance(59_000);
  assert.equal(await within(running, 50), 'timed out');
  clock.advance(1_000);
  assert.equal(await within(running, 4000), 1);
  // Handed over before the exit (stdout buffers what it was given).
  assert.ok(stdout.messages().some((message) => message.type === 'result'));
});

test('progress restarts the idle wait: a reader that takes a little every 50 s is never given up on', async () => {
  const clock = fakeClock();
  const lines = [];
  let resume = null;
  const writer = createMessageWriter({ write: (text) => { lines.push(text); return false; }, onDrain: (callback) => { resume = callback; } });
  for (const turn of [1, 2, 3]) writer.send({ type: 'result', turn, text: String(turn) });
  let outcome = null;
  const flushing = writer.flush({ idleMs: 60_000, setTimer: clock.setTimer, clearTimer: clock.clearTimer }).then((value) => { outcome = value; });
  for (let index = 0; index < 2; index += 1) {
    clock.advance(50_000);
    resume();
  }
  clock.advance(50_000);
  assert.equal(outcome, null);
  resume();
  await flushing;
  assert.equal(outcome, true);
  assert.equal(lines.length, 3);
});

test('stdout closing (not only an error) mid-reply stops the run and ends it', async (t) => {
  const stdout = new EventEmitter();
  let closed = false;
  stdout.write = () => !closed;
  const processIo = createProcessIo({ stdout, stderr: { write: () => true }, stdin: new PassThrough() });
  let arrived = null;
  const textArrived = new Promise((resolve) => { arrived = resolve; });
  const hang = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'Working' });
    arrived();
    return new Promise(() => {});
  };
  const h = setup(t, { replies: [hang] });
  const options = parseHeadlessArgs(['--headless', '-p', 'x', '--cwd', h.project, '--output-format', 'stream-json', '--input-format', 'stream-json']);
  const running = runHeadless({ options, services: h.services, io: processIo.io });
  await textArrived;
  closed = true;
  stdout.emit('close');
  assert.equal(await within(running, 4000), 1);
});

test('the stop deadline ends the commands first, then exits, once', () => {
  const clock = fakeClock();
  const calls = [];
  const arm = createStopDeadline({ forceStop: () => calls.push('forceStop'), exit: (code) => calls.push(`exit ${code}`), ms: 15_000, setTimer: clock.setTimer });
  arm();
  arm();
  clock.advance(14_999);
  assert.deepEqual(calls, []);
  clock.advance(1);
  assert.deepEqual(calls, ['forceStop', 'exit 1']);
});

test('what the stop deadline runs ends the background jobs and the reply\'s commands', async (t) => {
  let stopped = 0;
  const jobs = { stopAll: () => { stopped += 1; }, list: () => [], get: () => null, cursors: new Map() };
  const stdout = new EventEmitter();
  stdout.write = () => true;
  const processIo = createProcessIo({ stdout, stderr: { write: () => true }, stdin: new PassThrough() });
  let arrived = null;
  const textArrived = new Promise((resolve) => { arrived = resolve; });
  const hang = (_request, options) => {
    options.onDelta?.({ type: 'text', text: 'Working' });
    arrived();
    return new Promise(() => {});
  };
  const h = setup(t, { replies: [hang] });
  const options = parseHeadlessArgs(['--headless', '-p', 'x', '--cwd', h.project, '--output-format', 'stream-json', '--input-format', 'stream-json']);
  const running = runHeadless({ options, services: { ...h.services, jobs }, io: processIo.io });
  await textArrived;
  processIo.forceStop();
  assert.equal(stopped, 1, 'jobs.stopAll ran while the reply was still running');
  processIo.stop();
  assert.equal(await within(running, 4000), 1);
});

test('F4 I2: a headless run keeps the sandbox guard\'s record in the app data, as the window does', async (t) => {
  const h = setup(t, { replies: [textReply('Hello')], args: ['-p', 'hi'] });
  const calls = [];
  const guard = { setAppData: (dir) => calls.push(['setAppData', dir]), setStore: (file) => calls.push(['setStore', file]), enable: () => calls.push(['enable']) };
  h.services.sandboxGuard = guard;
  assert.equal(await h.run(), 0);
  assert.deepEqual(calls, [['setAppData', h.userData], ['setStore', path.join(h.userData, 'sandbox-placeholders.json')], ['enable']]);
  // The default is the guard lib/workspace.cjs and lib/jobs.cjs use.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'headless.cjs'), 'utf8');
  assert.match(source, /services\.sandboxGuard \|\| require\('\.\/sandbox-guard\.cjs'\)\.guard/);
});
