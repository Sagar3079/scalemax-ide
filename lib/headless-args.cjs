'use strict';
// The command line of a headless run (lib/headless.cjs): `ScaleMax IDE --headless [options]`.
// Everything before `--headless` belongs to Electron and Chromium (the app path in development,
// switches such as --no-sandbox) and is ignored; everything after it is read here, strictly, so a
// mistyped option fails the run instead of being silently dropped.
const path = require('node:path');

// Only for scripts from before there was one agent: still checked, and said back in the first message.
const PRODUCTS = Object.freeze({ code: 'coding', cowork: 'working' });
const PERMISSIONS = Object.freeze(['plan', 'basic', 'bypass']);
const OUTPUT_FORMATS = Object.freeze(['text', 'json', 'stream-json']);
const INPUT_FORMATS = Object.freeze(['text', 'stream-json']);
// lib/tool-loop.cjs MAX_ROUNDS_LIMIT.
const MAX_ROUNDS = 64;
const MAX_PROMPT_BYTES = 1024 * 1024;
const MAX_MODEL_CHARS = 256;
const MAX_PATH_CHARS = 4096;

const HELP = [
  'Usage: ScaleMax IDE --headless [options]',
  '',
  'Runs one conversation without a window and prints it on stdout.',
  '',
  '  -p, --print <prompt>          the first message (else read from stdin with --input-format text)',
  '  --cwd <folder>                the project folder (default: the current folder)',
  '  --permission plan|basic|bypass  default basic; bypass also needs --allow-bypass',
  '  --allow-bypass                allow --permission bypass',
  '  --model <id>                  a chat model of the active provider',
  `  --max-rounds <n>              tool rounds per reply (1-${MAX_ROUNDS})`,
  '  --no-mcp                      offer no tools of saved MCP servers',
  '  --output-format text|json|stream-json',
  '  --input-format text|stream-json   stream-json needs --output-format stream-json',
  '  -h, --help                    show this help',
].join('\n');

class HeadlessArgsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HeadlessArgsError';
    this.code = 'INVALID_ARGUMENTS';
  }
}

/** True when the process was started for a headless run. */
function isHeadless(argv = process.argv) {
  return Array.isArray(argv) && argv.includes('--headless');
}

function oneOf(name, value, allowed) {
  if (!allowed.includes(value)) throw new HeadlessArgsError(`${name} must be one of: ${allowed.join(', ')}.`);
  return value;
}

/**
 * Reads the options after `--headless`. Returns a plain options object, or `{ help: true }`.
 * `cwd` is resolved against `baseCwd` (not checked on disk: the runner does that).
 */
function parseHeadlessArgs(argv, { baseCwd = process.cwd() } = {}) {
  if (!Array.isArray(argv)) throw new HeadlessArgsError('No arguments.');
  const start = argv.indexOf('--headless');
  const args = start === -1 ? argv.slice() : argv.slice(start + 1);
  const options = {
    prompt: null,
    cwd: baseCwd,
    product: 'code',
    mode: PRODUCTS.code,
    permission: 'basic',
    allowBypass: false,
    model: '',
    maxRounds: null,
    mcp: true,
    outputFormat: 'text',
    inputFormat: 'text',
    help: false,
  };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    let arg = args[index];
    if (typeof arg !== 'string') throw new HeadlessArgsError('Every argument must be text.');
    let inline = null;
    if (arg.startsWith('--') && arg.includes('=')) {
      inline = arg.slice(arg.indexOf('=') + 1);
      arg = arg.slice(0, arg.indexOf('='));
    }
    const value = () => {
      if (inline !== null) return inline;
      if (index + 1 >= args.length) throw new HeadlessArgsError(`${arg} needs a value.`);
      index += 1;
      return String(args[index]);
    };
    const flag = () => {
      if (inline !== null) throw new HeadlessArgsError(`${arg} takes no value.`);
    };
    const name = arg === '-p' ? '--print' : arg === '-h' ? '--help' : arg;
    if (name !== '--help' && seen.has(name)) throw new HeadlessArgsError(`${name} was given twice.`);
    seen.add(name);
    switch (name) {
      case '--print': {
        const prompt = value();
        if (!prompt.trim()) throw new HeadlessArgsError('--print needs a nonempty prompt.');
        if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new HeadlessArgsError('The prompt is larger than 1 MB.');
        options.prompt = prompt;
        break;
      }
      case '--cwd': {
        const folder = value();
        if (!folder || folder.includes('\0') || folder.length > MAX_PATH_CHARS) throw new HeadlessArgsError('--cwd needs a folder path.');
        options.cwd = path.resolve(baseCwd, folder);
        break;
      }
      case '--product':
        options.product = oneOf('--product', value(), Object.keys(PRODUCTS));
        options.mode = PRODUCTS[options.product];
        break;
      case '--permission':
        options.permission = oneOf('--permission', value(), PERMISSIONS);
        break;
      case '--allow-bypass':
        flag();
        options.allowBypass = true;
        break;
      case '--model': {
        const model = value().trim();
        if (!model || model.length > MAX_MODEL_CHARS || /[\x00-\x1f\x7f]/.test(model)) throw new HeadlessArgsError('--model needs a model id.');
        options.model = model;
        break;
      }
      case '--max-rounds': {
        const text = value();
        const rounds = /^\d{1,3}$/.test(text) ? Number(text) : NaN;
        if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) {
          throw new HeadlessArgsError(`--max-rounds must be a whole number from 1 to ${MAX_ROUNDS}.`);
        }
        options.maxRounds = rounds;
        break;
      }
      case '--no-mcp':
        flag();
        options.mcp = false;
        break;
      case '--output-format':
        options.outputFormat = oneOf('--output-format', value(), OUTPUT_FORMATS);
        break;
      case '--input-format':
        options.inputFormat = oneOf('--input-format', value(), INPUT_FORMATS);
        break;
      case '--help':
        flag();
        options.help = true;
        break;
      default:
        throw new HeadlessArgsError(`Unknown option ${arg}. Run with --headless --help for the list.`);
    }
  }
  if (options.help) return { help: true };
  if (options.permission === 'bypass' && !options.allowBypass) {
    throw new HeadlessArgsError('--permission bypass runs every tool without asking; add --allow-bypass to confirm.');
  }
  if (options.inputFormat === 'stream-json' && options.outputFormat !== 'stream-json') {
    throw new HeadlessArgsError('--input-format stream-json needs --output-format stream-json (approval requests are sent there).');
  }
  return options;
}

module.exports = {
  isHeadless, parseHeadlessArgs, HeadlessArgsError, HELP, PRODUCTS, PERMISSIONS, OUTPUT_FORMATS, INPUT_FORMATS, MAX_ROUNDS,
};
