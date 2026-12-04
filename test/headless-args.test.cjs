'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { isHeadless, parseHeadlessArgs, HeadlessArgsError } = require('../lib/headless-args.cjs');

const BASE = path.resolve('/work/base');
const parse = (...args) => parseHeadlessArgs(['/app/ScaleMax IDE', '--headless', ...args], { baseCwd: BASE });

test('only a process started with --headless is headless', () => {
  assert.equal(isHeadless(['/app', '--headless']), true);
  assert.equal(isHeadless(['/app', '.', '--no-sandbox', '--headless', '-p', 'hi']), true);
  assert.equal(isHeadless(['/app', '.']), false);
  assert.equal(isHeadless(undefined), false);
});

test('defaults: ScaleMax Code, Basic, text in and out, MCP on, the current folder', () => {
  const options = parse('-p', 'hello');
  assert.deepEqual(options, {
    prompt: 'hello', cwd: BASE, product: 'code', mode: 'coding', permission: 'basic', allowBypass: false,
    model: '', maxRounds: null, mcp: true, outputFormat: 'text', inputFormat: 'text', help: false,
  });
});

test('reads every option, long and short, with spaces or =', () => {
  const options = parse('--print=fix it', '--cwd', 'sub/dir', '--product', 'cowork', '--permission=plan', '--model', ' gpt-x ',
    '--max-rounds', '12', '--no-mcp', '--output-format', 'stream-json', '--input-format', 'stream-json');
  assert.equal(options.prompt, 'fix it');
  assert.equal(options.cwd, path.join(BASE, 'sub', 'dir'));
  assert.equal(options.product, 'cowork');
  assert.equal(options.mode, 'working');
  assert.equal(options.permission, 'plan');
  assert.equal(options.model, 'gpt-x');
  assert.equal(options.maxRounds, 12);
  assert.equal(options.mcp, false);
  assert.equal(options.outputFormat, 'stream-json');
  assert.equal(options.inputFormat, 'stream-json');
});

test('ignores what Electron and Chromium get before --headless', () => {
  const options = parseHeadlessArgs(['/electron', '.', '--no-sandbox', '--headless', '-p', 'x'], { baseCwd: BASE });
  assert.equal(options.prompt, 'x');
});

test('an absolute --cwd is kept as given', () => {
  const folder = path.resolve('/elsewhere/project');
  assert.equal(parse('--cwd', folder).cwd, folder);
});

test('bypass needs --allow-bypass', () => {
  assert.throws(() => parse('--permission', 'bypass'), /--allow-bypass/);
  const options = parse('--permission', 'bypass', '--allow-bypass');
  assert.equal(options.permission, 'bypass');
  assert.equal(options.allowBypass, true);
});

test('Manual is not a headless permission', () => {
  assert.throws(() => parse('--permission', 'manual'), /plan, basic, bypass/);
});

test('stream-json input needs stream-json output', () => {
  assert.throws(() => parse('--input-format', 'stream-json'), /--output-format stream-json/);
  assert.throws(() => parse('--input-format', 'stream-json', '--output-format', 'json'), /--output-format stream-json/);
});

test('refuses unknown options, missing values, repeats and bad values', () => {
  const cases = [
    [['--bogus'], /Unknown option --bogus/],
    [['-x'], /Unknown option -x/],
    [['--cwd'], /needs a value/],
    [['-p'], /needs a value/],
    [['-p', '   '], /nonempty/],
    [['-p', 'a', '--print', 'b'], /twice/],
    [['--product', 'studio'], /code, cowork/],
    [['--product', 'coding'], /code, cowork/],
    [['--output-format', 'xml'], /text, json, stream-json/],
    [['--input-format', 'json'], /text, stream-json/],
    [['--max-rounds', '0'], /1 to 64/],
    [['--max-rounds', '65'], /1 to 64/],
    [['--max-rounds', '2.5'], /1 to 64/],
    [['--max-rounds', '-3'], /1 to 64/],
    [['--model', ''], /model id/],
    [['--no-mcp=yes'], /takes no value/],
    [['--allow-bypass=1'], /takes no value/],
  ];
  for (const [args, message] of cases) {
    assert.throws(() => parse(...args), (error) => error instanceof HeadlessArgsError && error.code === 'INVALID_ARGUMENTS' && message.test(error.message), args.join(' '));
  }
});

test('a prompt over 1 MB is refused', () => {
  assert.throws(() => parse('-p', 'x'.repeat(1024 * 1024 + 1)), /1 MB/);
});

test('--help wins over everything else', () => {
  assert.deepEqual(parse('--help'), { help: true });
  assert.deepEqual(parse('-p', 'x', '-h'), { help: true });
});

test('no prompt is not an error here (it may come on stdin)', () => {
  assert.equal(parse().prompt, null);
});
