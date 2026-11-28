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

async function run(t, { replies, args = [], state = null, services = {}, prepare = () => {} }) {
  const userData = tempDir(t, 'data');
  const project = tempDir(t, 'project');
  const home = tempDir(t, 'home');
  const builtin = tempDir(t, 'builtin');
  prepare({ project, home, builtin });
  const stateFile = path.join(userData, 'scalemax-state.json');
  if (state) fs.writeFileSync(stateFile, JSON.stringify(typeof state === 'function' ? await state({ project, home, builtin }) : state));
  const provider = fakeProvider(replies);
  const out = [];
  const options = parseHeadlessArgs(['--headless', '-p', 'go', '--cwd', project, '--output-format', 'json', ...args]);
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
  test(`${mode}: skills (built in, user, project) and documents are offered; browser and Google are not`, async (t) => {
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
    assert.ok(names.includes('document_read') && names.includes('document_write_docx'));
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

test('documents are written through the guarded session and reported as changes; PDFs say they need the window', async (t) => {
  const h = await run(t, {
    args: ['--permission', 'bypass', '--allow-bypass'],
    replies: [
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
  assert.match(h.toolResults()[1], /not available without the app's window/);
  assert.deepEqual(h.result.changedFiles.map((file) => file.path), ['out.docx']);
});

test('a renderer given to the run offers and makes PDFs; files are parsed by the runner given', async (t) => {
  const parsed = [];
  const h = await run(t, {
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
