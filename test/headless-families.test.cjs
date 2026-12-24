'use strict';
// Headless runs offer the skills and documents families too (lib/headless.cjs), never the browser
// or Google; PDFs need the window's renderer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runHeadless, createReadOnlyStore } = require('../lib/headless.cjs');
const { parseHeadlessArgs } = require('../lib/headless-args.cjs');
const skillsLib = require('../lib/skills.cjs');

function tempDir(t, name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `sm-hlfam-${name}-`)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const skill = (dir, name, description) => write(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nSteps for ${name}: say hello.\n`);
const toolCall = (id, name, args) => ({ id, name, arguments: JSON.stringify(args) });
const toolReply = (calls) => ({ content: null, toolCalls: calls, model: 'm1', finishReason: 'tool_calls' });
const textReply = (content) => ({ content, toolCalls: [], model: 'm1', finishReason: 'stop' });

function fakeProvider(replies) {
  const queue = [...replies];
  const calls = [];
  return {
    calls,
    get: () => ({ configured: true, model: 'm1', models: [{ id: 'm1', chat: true }] }),
    async send() { throw new Error('not used'); },
    async complete(request) {
      calls.push(structuredClone(request));
      return structuredClone(queue.length > 1 ? queue.shift() : queue[0]);
    },
    snapshot: () => ({ model: 'm1' }),
    cancel: () => false,
  };
}

async function run(t, { replies, prompt = 'go', args = [], state = null, services = {}, prepare = () => {} }) {
  const userData = tempDir(t, 'data');
  const project = tempDir(t, 'project');
  const home = tempDir(t, 'home');
  const builtin = tempDir(t, 'builtin');
  prepare({ project, home, builtin });
  const stateFile = path.join(userData, 'scalemax-state.json');
  if (state) fs.writeFileSync(stateFile, JSON.stringify(typeof state === 'function' ? await state({ project, home, builtin }) : state));
  const provider = fakeProvider(replies);
  const out = [];
  const options = parseHeadlessArgs(['--headless', '-p', prompt, '--cwd', project, '--output-format', 'json', ...args]);
  const code = await runHeadless({
    options,
    services: { provider, mcp: null, store: createReadOnlyStore(stateFile), userData, homeDir: home, sessionId: 'familiestest', builtinSkillsDir: builtin, ...services },
    io: { write: (text) => out.push(text), writeError: () => {} },
  });
  const toolNames = (index = 0) => (provider.calls[index].tools || []).map((tool) => tool.function?.name || tool.name);
  const toolResults = () => provider.calls.flatMap((call) => call.messages).filter((message) => message.role === 'tool').map((message) => String(message.content));
  return { code, provider, project, toolNames, toolResults, result: JSON.parse(out.join('')) };
}

for (const [product, mode] of [['code', 'coding'], ['cowork', 'working']]) {
  test(`${mode}: skills (built in, user, project) and reading documents are offered, more on demand; browser and Google never`, async (t) => {
    const h = await run(t, {
      args: ['--product', product],
      prepare: ({ project, home, builtin }) => {
        skill(builtin, 'builtin-one', 'A built-in skill');
        skill(path.join(home, '.scalemax', 'skills'), 'mine', 'The user\'s own skill');
        skill(path.join(project, '.claude', 'skills'), 'local', 'The project\'s skill');
      },
      replies: [toolReply([toolCall('c1', 'skill', { name: 'local' })]), textReply('done')],
    });
    assert.equal(h.code, 0);
    const names = h.toolNames();
    assert.ok(names.includes('skill') && names.includes('skill_read'));
    assert.ok(names.includes('document_read') && names.includes('use_addon'));
    assert.ok(!names.includes('document_write_docx') && !names.includes('computer_open'), 'not before they are needed');
    // One thing depends on the product an older script asks for.
    const addOns = JSON.stringify(h.provider.calls[0].tools.find((tool) => tool.function.name === 'use_addon'));
    assert.match(addOns, /documents:/);
    assert.equal(/computer:/.test(addOns), product === 'cowork', 'the clipboard and other apps');
    assert.ok(!names.some((name) => /^browser_|^google_|^gmail_|^drive_|^calendar_/.test(name)));
    const prompt = h.provider.calls[0].messages.find((message) => message.role === 'system')?.content || h.provider.calls[0].systemPrompt || '';
    const promptText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
    for (const name of ['builtin-one', 'mine', 'local']) assert.match(promptText, new RegExp(`- ${name}:`));
    assert.match(h.toolResults()[0], /Steps for local: say hello/);
  });
}

test('a skill switched off in the window is not offered', async (t) => {
  const h = await run(t, {
    prepare: ({ builtin }) => {
      skill(builtin, 'kept', 'Stays on');
      skill(builtin, 'off', 'Switched off');
    },
    state: async ({ builtin }) => {
      const { skills } = await skillsLib.loadSkills(skillsLib.skillRoots({ builtinDir: builtin }));
      return { skillSettings: { disabled: [skills.find((item) => item.name === 'off').id] } };
    },
    replies: [toolReply([toolCall('c1', 'skill', { name: 'off' })]), textReply('done')],
  });
  assert.equal(h.code, 0);
  assert.match(h.toolResults()[0], /There is no skill "off" here\. Available: kept\./);
});

test('documents are written through the guarded session and reported as changes; without a page to print on no PDF tool is offered', async (t) => {
  const h = await run(t, {
    args: ['--permission', 'bypass', '--allow-bypass'],
    replies: [
      toolReply([toolCall('c0', 'use_addon', { id: 'documents' })]),
      toolReply([
        toolCall('c1', 'document_write_docx', { path: 'out.docx', blocks: [{ type: 'paragraph', text: 'Hello' }] }),
        toolCall('c2', 'document_write_pdf', { path: 'out.pdf', blocks: [{ type: 'paragraph', text: 'Hello' }] }),
      ]),
      textReply('done'),
    ],
  });
  assert.equal(h.code, 0);
  assert.equal(fs.readFileSync(path.join(h.project, 'out.docx')).subarray(0, 2).toString('latin1'), 'PK');
  assert.equal(fs.existsSync(path.join(h.project, 'out.pdf')), false);
  assert.ok(!h.toolNames(0).includes('document_write_docx') && h.toolNames(1).includes('document_write_docx'));
  assert.ok(!h.toolNames(1).includes('document_write_pdf'));
  assert.deepEqual(h.result.changedFiles.map((file) => file.path), ['out.docx']);
});

test('a renderer given to the run offers and makes PDFs; files are parsed by the runner given', async (t) => {
  const parsed = [];
  const h = await run(t, {
    // Named by the user: offered from the first request on.
    prompt: 'Make out.pdf from in.docx',
    args: ['--permission', 'bypass', '--allow-bypass'],
    services: {
      renderPdf: async () => Buffer.from('%PDF-1.7\n%%EOF\n'),
      runParse: async (job) => { parsed.push(job.kind || job.type || 'job'); throw Object.assign(new Error('The file could not be read.'), { code: 'BAD_FILE' }); },
    },
    prepare: ({ project }) => write(path.join(project, 'in.docx'), 'not a real document'),
    replies: [
      toolReply([
        toolCall('c1', 'document_write_pdf', { path: 'out.pdf', blocks: [{ type: 'paragraph', text: 'Hello' }] }),
        toolCall('c2', 'document_read', { path: 'in.docx' }),
      ]),
      textReply('done'),
    ],
  });
  assert.equal(h.code, 0);
  assert.ok(h.toolNames().includes('document_write_pdf'));
  assert.equal(fs.readFileSync(path.join(h.project, 'out.pdf'), 'latin1').slice(0, 5), '%PDF-');
  assert.equal(parsed.length, 1, 'the file the app did not write went to the runner');
});

test('without a runner given, a document is parsed in a worker thread', async (t) => {
  const { normalizeDocument } = require('../lib/documents/blocks.cjs');
  const { writeDocx } = require('../lib/documents/docx.cjs');
  const bytes = await writeDocx(normalizeDocument({ blocks: [{ type: 'paragraph', text: 'Parsed in a worker' }] }));
  const h = await run(t, {
    prepare: ({ project }) => write(path.join(project, 'given.docx'), bytes),
    replies: [toolReply([toolCall('c1', 'document_read', { path: 'given.docx' })]), textReply('done')],
  });
  assert.equal(h.code, 0);
  assert.match(h.toolResults()[0], /Parsed in a worker/);
});

test('Plan refuses every change in a headless run too', async (t) => {
  const h = await run(t, {
    args: ['--permission', 'plan'],
    replies: [
      toolReply([toolCall('c0', 'use_addon', { id: 'documents' })]),
      toolReply([
        toolCall('c1', 'workspace_write', { path: 'a.txt', content: 'x' }), toolCall('c2', 'workspace_run', { command: 'touch b.txt' }),
        toolCall('c3', 'document_write_docx', { path: 'c.docx', blocks: [{ type: 'paragraph', text: 'x' }] }),
      ]),
      textReply('A plan.'),
    ],
  });
  assert.equal(h.code, 0);
  assert.equal(h.result.plan, true);
  assert.deepEqual(fs.readdirSync(h.project), []);
  assert.deepEqual(h.result.changedFiles, []);
});

test('the official price stands beside the app\'s own cost only when it is known for all tokens', async (t) => {
  const reply = (official) => ({ ...textReply('done'), usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 }, officialNanoUsd: official });
  const priced = await run(t, { replies: [reply(5_000_000)] });
  assert.equal(priced.result.cost.officialUsd, 0.005);
  const unknown = await run(t, { replies: [reply(null)] });
  assert.equal(Object.hasOwn(unknown.result.cost || {}, 'officialUsd'), false);
});
