'use strict';
// A stand-in for `ScaleMax IDE --headless` (test/sdk.test.mjs): reads the same command line and
// speaks the same line protocol, with canned behaviour chosen by FAKE_IDE_SCENARIO.
const { parseHeadlessArgs } = require('../../lib/headless-args.cjs');
const { encodeMessage, createLineReader, parseInputMessage } = require('../../lib/headless.cjs');

const scenario = process.env.FAKE_IDE_SCENARIO || 'simple';
const say = (message) => process.stdout.write(encodeMessage(message));
let options;
try {
  options = parseHeadlessArgs(process.argv);
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exit(1);
}
// A ref'd timer keeps the fake alive while it waits for stdin.
const keepAlive = setInterval(() => {}, 1000);
const exit = (code) => {
  clearInterval(keepAlive);
  process.stdout.write('', () => process.exit(code));
};

say({
  type: 'system', subtype: 'init', session: 'fake', cwd: options.cwd, product: options.product, mode: options.mode,
  permission: options.permission, model: options.model || 'fake-model', mcp: options.mcp, version: '0.0.0',
  pid: process.pid, argv: process.argv.slice(2), runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, extra: process.env.FAKE_IDE_EXTRA ?? null,
});

const result = (turn, text, extra = {}) => say({
  type: 'result', turn, session: 'fake', subtype: 'success', text, model: 'fake-model', usage: null, cost: null, changedFiles: [], durationMs: 1, ...extra,
});

let turn = 0;
const handlers = { user: () => {}, approval_response: () => {}, stop: () => {}, end: () => exit(0) };
if (options.inputFormat === 'stream-json') {
  const reader = createLineReader({
    onLine: (line) => {
      let message;
      try { message = parseInputMessage(line); } catch (error) { say({ type: 'error', code: error.code, message: error.message }); return; }
      handlers[message.type](message);
    },
  });
  process.stdin.on('data', (chunk) => reader.push(chunk));
  process.stdin.on('end', () => { reader.end(); handlers.end(); });
}

if (scenario === 'simple') {
  turn += 1;
  result(turn, `echo: ${options.prompt}`);
  if (options.inputFormat !== 'stream-json') exit(0);
} else if (scenario === 'approval') {
  turn += 1;
  say({ type: 'approval_request', turn, id: 'approval-1', server: 'Workspace', serverId: 'Workspace', tool: 'write_file', readOnly: false, arguments: '{"path":"a.txt"}' });
  handlers.approval_response = (message) => result(turn, `decision: ${message.decision} for ${message.id}`);
} else if (scenario === 'turns') {
  if (options.prompt) { turn += 1; result(turn, `echo: ${options.prompt}`); }
  handlers.user = (message) => { turn += 1; result(turn, `echo: ${message.text}`); };
} else if (scenario === 'hang') {
  turn += 1;
  const stopped = (how) => {
    result(turn, '', { subtype: 'stopped', how });
    exit(1);
  };
  handlers.stop = () => stopped('message');
  handlers.end = () => {};
  // Listening before saying anything: the SDK may send SIGINT as soon as it reads the text.
  process.on('SIGINT', () => stopped('signal'));
  say({ type: 'assistant_delta', turn, round: 0, kind: 'text', text: 'Working' });
} else if (scenario === 'stubborn') {
  // Stuck: ignores Stop, SIGINT and the end of stdin (a hook or an MCP server that hangs).
  turn += 1;
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
  handlers.stop = () => {};
  handlers.end = () => {};
  say({ type: 'assistant_delta', turn, round: 0, kind: 'text', text: 'Stuck' });
} else if (scenario === 'line-error-then-crash') {
  // An error about one input line (no turn), then a crash: still an unexpected end.
  say({ type: 'error', code: 'INVALID_MESSAGE', message: 'Each line must be one JSON object.' });
  clearInterval(keepAlive);
  process.stdout.write('', () => process.exit(3));
} else if (scenario === 'line-error-then-exit-1') {
  say({ type: 'error', code: 'INVALID_MESSAGE', message: 'Each line must be one JSON object.' });
  exit(1);
} else if (scenario === 'fatal') {
  say({ type: 'error', fatal: true, code: 'PROVIDER_NOT_CONFIGURED', message: 'No provider is set up.' });
  exit(1);
} else if (scenario === 'crash') {
  process.stderr.write('something broke badly\n');
  clearInterval(keepAlive);
  process.exit(3);
}
