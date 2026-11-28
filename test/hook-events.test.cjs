'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { parseHooks, decide, hookInput, createHookSet, EVENTS } = require('../lib/hooks.cjs');
const { createSubagents } = require('../lib/subagents.cjs');

const ran = (extra = {}) => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, error: '', ms: 5, ...extra });

test('the new events are known, and only tool events keep a matcher', () => {
  for (const event of ['SessionStart', 'SubagentStop', 'Notification', 'PostToolUseFailure', 'PreCompact']) assert.ok(EVENTS.includes(event), event);
  const parsed = parseHooks(JSON.stringify({ hooks: {
    SessionStart: [{ matcher: 'x', hooks: [{ command: 'a' }] }],
    PostToolUseFailure: [{ matcher: 'workspace_run', hooks: [{ command: 'b' }] }],
    PreCompact: [{ hooks: [{ command: 'c' }] }],
  } }));
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.hooks.map((hook) => [hook.event, hook.matcher]), [['SessionStart', ''], ['PostToolUseFailure', 'workspace_run'], ['PreCompact', '']]);
});

test('only PreToolUse, UserPromptSubmit and Stop block; SessionStart adds context; PostToolUseFailure a note', () => {
  for (const event of ['SessionStart', 'SubagentStop', 'Notification', 'PreCompact']) {
    const verdict = decide(event, ran({ code: 2, stderr: 'no' }));
    assert.equal(verdict.block, false, event);
    assert.equal(verdict.status, 'blocked', event);
    assert.equal(decide(event, ran({ stdout: '{"decision":"block","reason":"x"}' })).block, false, event);
  }
  assert.equal(decide('UserPromptSubmit', ran({ code: 2, stderr: 'no' })).block, true);
  // A blocked Stop sends the reply on with its reason (lib/tool-loop.cjs, at most 3 times).
  assert.equal(decide('Stop', ran({ code: 2, stderr: 'no' })).block, true);
  assert.equal(decide('Stop', ran({ stdout: '{"decision":"block","reason":"x"}' })).block, true);
  assert.equal(decide('SessionStart', ran({ stdout: 'Branch is main.' })).context, 'Branch is main.');
  assert.equal(decide('SessionStart', ran({ stdout: '{"additionalContext":"Use pnpm."}' })).context, 'Use pnpm.');
  assert.equal(decide('PostToolUseFailure', ran({ stdout: 'Retry with --force' })).note, 'Retry with --force');
  assert.equal(decide('PostToolUseFailure', ran({ code: 2, stderr: 'Stop retrying' })).note, 'Stop retrying');
  assert.equal(decide('Notification', ran({ stdout: 'ignored' })).note, '');
});

test('what each new event reads on stdin', () => {
  const base = { cwd: '/p', folder: '/p' };
  assert.deepEqual(hookInput('SessionStart', { prompt: 'hi' }, base), { hook_event_name: 'SessionStart', ...base, source: 'new_task', prompt: 'hi' });
  assert.deepEqual(hookInput('SubagentStop', { description: 'Find callers', kind: 'explore', status: 'done', text: 'Found 3.' }, base),
    { hook_event_name: 'SubagentStop', ...base, description: 'Find callers', kind: 'explore', status: 'done', reply: 'Found 3.' });
  assert.deepEqual(hookInput('Notification', { type: 'approval', message: 'Waiting' }, base), { hook_event_name: 'Notification', ...base, notification_type: 'approval', message: 'Waiting' });
  assert.deepEqual(hookInput('PreCompact', { trigger: 'auto' }, base), { hook_event_name: 'PreCompact', ...base, trigger: 'auto' });
  assert.equal(hookInput('PreCompact', { trigger: 'whatever' }, base).trigger, 'manual');
  const failure = hookInput('PostToolUseFailure', { name: 'workspace_run', serverId: 'Workspace', toolName: 'run_command', input: { command: 'x' }, output: 'exit 1' }, base);
  assert.deepEqual([failure.tool_name, failure.error, failure.tool_input], ['workspace_run', 'exit 1', { command: 'x' }]);
});

test('a PostToolUseFailure matcher picks the failed tool', async () => {
  const spawned = [];
  const spawnImpl = (command, args) => {
    spawned.push(args.join(' '));
    const child = new EventEmitter();
    child.pid = undefined;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() {} };
    setImmediate(() => { child.stdout.emit('data', Buffer.from('note')); child.emit('close', 0, null); });
    return child;
  };
  const hooks = createHookSet({ hooks: [{ event: 'PostToolUseFailure', matcher: 'workspace_run', command: 'echo failed', timeout: 5 }], cwd: '/', env: {}, spawnImpl, platform: 'linux' });
  assert.equal(hooks.has('PostToolUseFailure', { name: 'workspace_read' }), false);
  assert.equal(hooks.has('PostToolUseFailure', { name: 'workspace_run' }), true);
  const outcome = await hooks.run('PostToolUseFailure', { name: 'workspace_run', output: 'boom' });
  assert.equal(outcome.note, 'note');
  assert.equal(spawned.length, 1);
});

test('SubagentStop: main\'s hooks run once a subagent finished, and their steps stay with its own', async () => {
  const provider = {
    send: async () => ({ text: 'Found it in a.js.' }),
    complete: async () => ({ choices: [{ message: { role: 'assistant', content: 'Found it in a.js.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    cancel: () => {},
  };
  const stops = [];
  const subagents = createSubagents({
    provider,
    onStop: async (details) => {
      stops.push(details);
      return { steps: [{ type: 'tool', title: 'SubagentStop hook: ./log.sh (ok, 0.1s)', server: 'Hooks', tool: 'SubagentStop', ok: true }] };
    },
  });
  const target = subagents.resolve('agent_task');
  const source = { chatTools: async () => ({ tools: [], resolve: () => null, errors: [] }), callTool: async () => ({ text: '' }) };
  const result = await target.delegate({ description: 'Find it', prompt: 'Where is it?', kind: 'explore' }, {
    requestId: 'chat-t-1', permission: 'bypass', mode: 'coding', source, report: () => {}, scope: {}, signal: new AbortController().signal,
  });
  assert.equal(stops.length, 1);
  assert.deepEqual({ ...stops[0], text: stops[0].text.trim() }, { requestId: 'chat-t-1', description: 'Find it', kind: 'explore', status: 'done', text: 'Found it in a.js.' });
  assert.ok(result.agent.steps.some((step) => step.tool === 'SubagentStop'));
});

test('fix 8: a plugin hook gets its folder in SCALEMAX_PLUGIN_ROOT and CLAUDE_PLUGIN_ROOT', async () => {
  const envs = [];
  const spawnImpl = (command, args, options) => {
    envs.push(options.env);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() {} };
    setImmediate(() => child.emit('close', 0, null));
    return child;
  };
  const hooks = createHookSet({ hooks: [
    { event: 'Stop', matcher: '', command: 'a', timeout: 5, pluginRoot: '/plugins/acme' },
    { event: 'Stop', matcher: '', command: 'b', timeout: 5 },
  ], cwd: '/', env: { PATH: '/bin' }, spawnImpl, platform: 'linux' });
  await hooks.run('Stop', { text: '' });
  assert.equal(envs[0].SCALEMAX_PLUGIN_ROOT, '/plugins/acme');
  assert.equal(envs[0].CLAUDE_PLUGIN_ROOT, '/plugins/acme');
  assert.equal(envs[1].SCALEMAX_PLUGIN_ROOT, undefined);
});
