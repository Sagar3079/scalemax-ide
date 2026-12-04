import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { query, findApp, appCandidates, headlessArgs } from '../sdk/index.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_APP = path.join(here, 'fixtures', 'fake-ide.cjs');
const cjs = require('../sdk/index.cjs');
const { parseHeadlessArgs } = require('../lib/headless-args.cjs');

async function collect(iterator) {
  const messages = [];
  for await (const message of iterator) messages.push(message);
  return messages;
}

const run = (options, scenario = 'simple') => query({ appPath: FAKE_APP, env: { FAKE_IDE_SCENARIO: scenario }, ...options });

test('the ESM and CommonJS entries are the same implementation', () => {
  assert.equal(query, cjs.query);
  assert.equal(findApp, cjs.findApp);
});

test('the package is dependency free, private, and has both entries and types', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'sdk', 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@scalemax/ide-sdk');
  assert.equal(pkg.private, true);
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(pkg.exports['.'], { types: './index.d.ts', import: './index.mjs', require: './index.cjs' });
  for (const file of ['index.cjs', 'index.mjs', 'index.d.ts', 'README.md']) assert.ok(fs.existsSync(path.join(here, '..', 'sdk', file)), file);
  // Not packaged into the app.
  const app = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
  assert.ok(!app.build.files.some((pattern) => pattern.startsWith('sdk')));
});

test('the command line it builds is one the app accepts', () => {
  const cwd = path.resolve('/work/project');
  const args = headlessArgs({ prompt: 'hi', cwd, product: 'cowork', permission: 'bypass', allowBypass: true, model: 'm2', maxRounds: 5, mcp: false }, true);
  const parsed = parseHeadlessArgs(['/app', ...args]);
  assert.equal(parsed.prompt, 'hi');
  assert.equal(parsed.cwd, cwd);
  assert.equal(parsed.product, 'cowork');
  assert.equal(parsed.permission, 'bypass');
  assert.equal(parsed.model, 'm2');
  assert.equal(parsed.maxRounds, 5);
  assert.equal(parsed.mcp, false);
  assert.equal(parsed.outputFormat, 'stream-json');
  assert.equal(parsed.inputFormat, 'stream-json');
  assert.equal(parseHeadlessArgs(['/app', ...headlessArgs({ prompt: 'x', cwd }, false)]).inputFormat, 'text');
});

test('finds the app: the given path, SCALEMAX_IDE_PATH, then the install folders per platform', () => {
  assert.equal(findApp({ appPath: '/x/app', env: {} }), '/x/app');
  assert.equal(findApp({ env: { SCALEMAX_IDE_PATH: '/y/app' } }), '/y/app');
  assert.equal(findApp({ env: { SCALEMAX_IDE_PATH: '/Apps/ScaleMax IDE.app' }, platform: 'darwin' }), path.join('/Apps/ScaleMax IDE.app', 'Contents', 'MacOS', 'ScaleMax IDE'));
  const mac = appCandidates({ platform: 'darwin', env: {}, home: '/Users/me' });
  assert.equal(mac[0], path.join('/Applications', 'ScaleMax IDE.app', 'Contents', 'MacOS', 'ScaleMax IDE'));
  assert.equal(findApp({ env: {}, platform: 'darwin', home: '/Users/me', exists: (file) => file === mac[1] }), mac[1]);
  const win = appCandidates({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } });
  assert.equal(win[0], 'C:\\Users\\me\\AppData\\Local\\Programs\\scalemax-ide\\ScaleMax IDE.exe');
  assert.equal(findApp({ env: {}, platform: 'linux', exists: () => false }), null);
});

test('refuses bad options before starting anything', () => {
  assert.throws(() => query({}), /prompt/);
  assert.throws(() => query({ prompt: '  ' }), /empty/);
  assert.throws(() => query({ prompt: 'x', product: 'studio' }), /code, cowork/);
  assert.throws(() => query({ prompt: 'x', permission: 'manual' }), /plan, basic, bypass/);
  assert.throws(() => query({ prompt: 'x', permission: 'bypass' }), /allowBypass/);
  assert.throws(() => query({ prompt: 'x', maxRounds: 0 }), /maxRounds/);
  assert.throws(() => query({ prompt: 'x', onApproval: 'yes' }), /onApproval/);
});

test('a prompt: the system message, then the result; the app runs as the app, never as plain Node', async () => {
  const messages = await collect(run({ prompt: 'hello', cwd: os.tmpdir(), env: { FAKE_IDE_SCENARIO: 'simple', ELECTRON_RUN_AS_NODE: '1', FAKE_IDE_EXTRA: 'yes' } }));
  assert.deepEqual(messages.map((message) => message.type), ['system', 'result']);
  assert.equal(messages[0].runAsNode, null);
  assert.equal(messages[0].extra, 'yes');
  assert.equal(messages[0].product, 'code');
  assert.ok(messages[0].argv.includes('--headless'));
  assert.equal(messages[1].text, 'echo: hello');
});

test('onApproval answers each approval request over stdin', async () => {
  const seen = [];
  const messages = await collect(run({ prompt: 'write', onApproval: (request) => { seen.push(request); return 'request'; } }, 'approval'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tool, 'write_file');
  assert.equal(messages.at(-1).text, 'decision: request for approval-1');
  assert.ok(messages.some((message) => message.type === 'approval_request'));
});

test('an onApproval that answers true allows once; one that throws denies', async () => {
  assert.equal((await collect(run({ prompt: 'w', onApproval: async () => true }, 'approval'))).at(-1).text, 'decision: once for approval-1');
  assert.equal((await collect(run({ prompt: 'w', onApproval: () => { throw new Error('no'); } }, 'approval'))).at(-1).text, 'decision: deny for approval-1');
});

test('an iterable prompt is a conversation: one turn per message, and the run ends after the last', async () => {
  async function* turns() {
    yield 'first';
    yield { text: 'second' };
  }
  const results = (await collect(run({ prompt: turns() }, 'turns'))).filter((message) => message.type === 'result');
  assert.deepEqual(results.map((message) => message.text), ['echo: first', 'echo: second']);
});

test('aborting stops the reply: with stdin a stop message, without it SIGINT', { skip: process.platform === 'win32' }, async () => {
  for (const [options, how] of [[{ onApproval: () => 'deny' }, 'message'], [{}, 'signal']]) {
    const controller = new AbortController();
    const messages = [];
    for await (const message of run({ prompt: 'long', signal: controller.signal, ...options }, 'hang')) {
      messages.push(message);
      if (message.type === 'assistant_delta') controller.abort();
    }
    const result = messages.at(-1);
    assert.equal(result.subtype, 'stopped');
    assert.equal(result.how, how);
  }
});

test('an app that ends without an answer gives an error message with what it printed', async () => {
  const messages = await collect(run({ prompt: 'x' }, 'crash'));
  const error = messages.at(-1);
  assert.equal(error.type, 'error');
  assert.equal(error.code, 'APP_EXITED');
  assert.match(error.message, /exit code 3/);
  assert.match(error.message, /something broke badly/);
});

test('no app found: the iterator rejects with APP_NOT_FOUND', async () => {
  const iterator = query({ prompt: 'x', appPath: '', env: { SCALEMAX_IDE_PATH: '' } });
  // On a machine with the app installed this would start it: only check when none is found.
  if (findApp({ env: { SCALEMAX_IDE_PATH: '' } })) return;
  await assert.rejects(iterator.next(), (error) => error.code === 'APP_NOT_FOUND');
});

test('an app path that does not exist: the iterator rejects with APP_START_FAILED', async () => {
  await assert.rejects(query({ prompt: 'x', appPath: path.join(os.tmpdir(), 'no-such-scalemax-app-42') }).next(), (error) => error.code === 'APP_START_FAILED');
});

test('leaving the loop while the app is stuck still ends it by force after the grace period', { skip: process.platform === 'win32', timeout: 20000 }, async () => {
  let pid = 0;
  for await (const message of run({ prompt: 'x', onApproval: () => 'deny' }, 'stubborn')) {
    if (message.type === 'system') pid = message.pid;
    if (message.type === 'assistant_delta') break;
  }
  assert.ok(pid > 0);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const started = Date.now();
  while (alive() && Date.now() - started < 9000) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(), false, 'the stuck app was never killed');
});

test('an error about one input line is not an answer: a crash after it is still APP_EXITED', async () => {
  const messages = await collect(run({ prompt: 'x' }, 'line-error-then-crash'));
  assert.deepEqual(messages.map((message) => message.code).filter(Boolean), ['INVALID_MESSAGE', 'APP_EXITED']);
});

test('only a fatal error (or one of a turn) ends the run: after a line error the same exit is APP_EXITED', async () => {
  // The same exit code 1 after a refused line and an exit 1 after a fatal error: only the
  // second is an answer. An SDK that took any error as the end would miss the first; one that
  // took only turn errors would add APP_EXITED to the second.
  const afterLineError = await collect(run({ prompt: 'x' }, 'line-error-then-exit-1'));
  assert.deepEqual(afterLineError.filter((message) => message.type === 'error').map((message) => message.code), ['INVALID_MESSAGE', 'APP_EXITED']);
  const fatal = await collect(run({ prompt: 'x' }, 'fatal'));
  assert.deepEqual(fatal.filter((message) => message.type === 'error').map((message) => message.code), ['PROVIDER_NOT_CONFIGURED']);
});
