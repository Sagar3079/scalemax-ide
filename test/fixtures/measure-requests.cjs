'use strict';
// What ScaleMax really sends to a model, measured at the socket's edge: the app's own run
// (lib/headless.cjs, which puts a reply together like main.js) with its real provider, tool loop,
// tools, instructions and project notes, in a real folder with Git, against a stand-in for the
// provider that keeps every request body. Nothing is connected and no model is called.
//
// Used by test/request-size.test.cjs. By hand, with a table and the parts of a request:
//   node test/fixtures/measure-requests.cjs [folder of the app] [--product cowork]
// `root` may be an older version of the app, to compare.
//
// Tokens are characters / 4: a common measure for every model, not what one of them would count.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');

const tokens = (chars) => Math.ceil(chars / 4);

// A small shop: four files and a script that checks them.
const PROJECT = {
  'README.md': '# My shop\n\nA small shop for cups and plates.\n\nRun `node check.js` after a change.\n',
  'package.json': '{\n  "name": "my-shop",\n  "version": "1.0.0",\n  "private": true\n}\n',
  'src/prices.js': `// Prices in euros.\nmodule.exports = {\n${Array.from({ length: 60 }, (_, index) => `  item${index + 1}: ${index + 1},`).join('\n')}\n};\n`,
  'src/cart.js': 'const prices = require(\'./prices\');\n\nmodule.exports = (names) => names.reduce((sum, name) => sum + prices[name], 0);\n',
  'check.js': 'const cart = require(\'./src/cart\');\nfor (let n = 1; n <= 40; n += 1) console.log(`price of item${n}: ${cart([`item${n}`])}`);\nconsole.log(\'40 passed\');\n',
};

function makeProject(dir) {
  for (const [name, text] of Object.entries(PROJECT)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'First');
}

function memoryStore(state) {
  return {
    readAll: () => structuredClone(state),
    get: (key) => structuredClone(state[key]),
    update(mutator) {
      const draft = structuredClone(state);
      const result = mutator(draft);
      state = result === undefined ? draft : result;
      return structuredClone(state);
    },
  };
}

/** A streamed answer: text, or one tool call. */
function answer({ text = '', call = null }, body) {
  const usage = { prompt_tokens: tokens(body.length), completion_tokens: 20, total_tokens: tokens(body.length) + 20 };
  const delta = call
    ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { role: 'assistant', content: text };
  const lines = [
    { model: 'demo-model', choices: [{ index: 0, delta }] },
    { model: 'demo-model', choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
    { model: 'demo-model', choices: [], usage },
  ];
  return new Response(`${lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/**
 * Runs one chat and gives the bodies sent for it, in order.
 * @param {string[]} prompts  what the user types, one message after the other
 * @param {(state: { message: number, round: number }) => { text?: string, call?: object }} model
 *   what the stand-in answers to each request
 */
async function recordChat({ root = path.join(__dirname, '..', '..'), prompts, model, product = 'code', permission = 'basic', state = {} }) {
  const { runHeadless } = require(path.join(root, 'lib', 'headless.cjs'));
  const { parseHeadlessArgs } = require(path.join(root, 'lib', 'headless-args.cjs'));
  const { createProvider } = require(path.join(root, 'lib', 'provider.cjs'));
  const { buildSystemPrompt } = await import(pathToFileURL(path.join(root, 'src', 'domain.mjs')));
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-measure-')));
  const dir = (name) => { const made = path.join(base, name); fs.mkdirSync(made); return made; };
  try {
    const [userData, home, project] = ['data', 'home', 'my-shop'].map(dir);
    makeProject(project);
    // The window's part of the instructions, as it sends it with a chat and for schedules.
    const settings = { permission, ...(permission === 'bypass' ? { bypassConsent: true } : {}) };
    const store = memoryStore({
      settings,
      automationContext: {
        systemPrompt: buildSystemPrompt(settings),
        systemPrompts: { working: buildSystemPrompt({ ...settings, mode: 'working' }), coding: buildSystemPrompt({ ...settings, mode: 'coding' }) },
      },
      ...state,
    });
    const requests = [];
    let message = 0;
    let round = 0;
    const provider = createProvider({
      store,
      approve: async () => true,
      fetchImpl: async (_url, options) => {
        requests.push({ message, round, body: JSON.parse(options.body) });
        const reply = model({ message, round });
        if (reply.call) round += 1;
        else { message += 1; round = 0; }
        return answer(reply, options.body);
      },
    });
    await provider.save({ baseUrl: 'http://127.0.0.1:9/v1', model: 'demo-model' });
    const stdin = new PassThrough();
    const say = (line) => stdin.write(`${JSON.stringify(line)}\n`);
    for (const text of prompts) say({ type: 'user', text });
    const events = [];
    let left = prompts.length;
    const write = (text) => {
      for (const line of text.split('\n').filter(Boolean)) {
        const event = JSON.parse(line);
        events.push(event);
        // Where there is no sandbox every command asks, whatever the permission.
        if (event.type === 'approval_request') say({ type: 'approval_response', id: event.id, decision: 'once' });
        if (event.type === 'result' && (left -= 1) === 0) stdin.end();
      }
    };
    const code = await runHeadless({
      options: parseHeadlessArgs(['--headless', '--cwd', project, '--product', product, '--permission', permission, ...(permission === 'bypass' ? ['--allow-bypass'] : []),
        '--output-format', 'stream-json', '--input-format', 'stream-json']),
      services: { provider, mcp: null, store, userData, homeDir: home, version: '0.0.0', sessionId: 'measure' },
      io: { write, writeError: () => {}, stdin, onStop: () => {} },
    });
    return { code, requests, events };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const textOf = (message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''));

/** The parts of one request in characters: instructions, tool definitions, messages. */
function partsOf(body) {
  const system = body.messages.filter((message) => message.role === 'system').map(textOf).join('');
  const rest = body.messages.filter((message) => message.role !== 'system');
  const tools = body.tools || [];
  return {
    instructions: system.length,
    tools: tools.length ? JSON.stringify(tools).length : 0,
    toolCount: tools.length,
    messages: rest.reduce((sum, message) => sum + textOf(message).length + (message.tool_calls ? JSON.stringify(message.tool_calls).length : 0), 0),
    sizes: Object.fromEntries(tools.map((tool) => [tool.function.name, JSON.stringify(tool).length])),
    system,
    newest: textOf(rest.at(-1)),
  };
}
const sizeOf = (body) => { const parts = partsOf(body); return parts.instructions + parts.tools + parts.messages; };

/** How a provider reads a request, first to last; `systemFirst`: the instructions before the tools. */
const asRead = (body, { systemFirst = false } = {}) => {
  const [system, ...rest] = body.messages.map((message) => JSON.stringify(message));
  const tools = JSON.stringify(body.tools || []).slice(0, -1);
  return [...(systemFirst ? [system, tools] : [tools, system]), ...rest].join('\n');
};
function samePrefix(one, two) {
  const end = Math.min(one.length, two.length);
  let at = 0;
  while (at < end && one.charCodeAt(at) === two.charCodeAt(at)) at += 1;
  return at;
}
/** Characters of a chat's requests that repeat the start of the request before, and those that are new. */
function repeated(requests, options) {
  let before = '';
  let same = 0;
  let fresh = 0;
  const breaks = [];
  for (const [index, { body, message, round }] of requests.entries()) {
    const text = asRead(body, options);
    const kept = samePrefix(before, text);
    same += kept;
    fresh += text.length - kept;
    if (index && kept < before.length) breaks.push({ message, round, at: kept, of: before.length });
    before = text;
  }
  return { same, fresh, breaks };
}

// ---- The two measurements ------------------------------------------------------------------------

/** The first request of a new chat. */
const firstRequest = async (options = {}) => (await recordChat({ ...options, prompts: ['Please make a cup cost 5 instead of 4'], model: () => ({ text: 'Done.' }) })).requests[0].body;

/** A chat of ten messages; in each the model reads a file, changes it and runs the check. */
const TURNS = 10;
const LONG_CHAT = {
  prompts: Array.from({ length: TURNS }, (_, index) => `Please make item${index + 1} cost ${index + 101} and run the check.`),
  model({ message, round }) {
    const item = message + 1;
    const call = [
      { name: 'workspace_read', args: { path: 'src/prices.js' } },
      { name: 'workspace_edit', args: { path: 'src/prices.js', old_text: `item${item}: ${item},`, new_text: `item${item}: ${item + 100},` } },
      { name: 'workspace_run', args: { command: 'node check.js' } },
    ][round];
    return call ? { call: { id: `call-${message}-${round}`, ...call } } : { text: `item${item} costs ${item + 100} now. I ran the check: 40 passed.` };
  },
};
const longChat = (options = {}) => recordChat({ permission: 'bypass', ...options, ...LONG_CHAT });

module.exports = { recordChat, makeProject, answer, LONG_CHAT, partsOf, sizeOf, repeated, samePrefix, asRead, firstRequest, longChat, tokens, TURNS };

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const productAt = args.indexOf('--product');
    const product = productAt === -1 ? 'code' : args.splice(productAt, 2)[1];
    const root = path.resolve(args[0] || path.join(__dirname, '..', '..'));
    const body = await firstRequest({ root, product });
    const parts = partsOf(body);
    const show = (label, chars) => console.log(`${label.padEnd(34)}${String(chars).padStart(8)}${String(tokens(chars)).padStart(8)}`);
    console.log(`${root} (${product})\n${'First request'.padEnd(34)}${'chars'.padStart(8)}${'tokens'.padStart(8)}`);
    show('Instructions', parts.instructions);
    show(`Tools (${parts.toolCount})`, parts.tools);
    show('Messages', parts.messages);
    show('All', sizeOf(body));
    console.log(`\nTools: ${Object.entries(parts.sizes).map(([name, size]) => `${name} ${size}`).join(', ')}`);
    if (process.env.SHOW) console.log(`\n${parts.system}\n----\n${parts.newest}`);
    const { requests, code } = await longChat({ root, product });
    console.log(`\n${TURNS} messages with 3 tool rounds each: ${requests.length} requests, exit ${code}`);
    show('All requests', requests.reduce((sum, request) => sum + asRead(request.body).length, 0));
    for (const systemFirst of [false, true]) {
      const { same, fresh, breaks } = repeated(requests, { systemFirst });
      show(systemFirst ? 'New (instructions read first)' : 'New (tools read first)', fresh);
      show('Repeated from the request before', same);
      console.log(`  starts that were not kept: ${breaks.length}${breaks.length ? ` (${breaks.slice(0, 3).map((item) => `message ${item.message + 1} request ${item.round + 1} from character ${item.at} of ${item.of}`).join('; ')}…)` : ''}`);
    }
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
