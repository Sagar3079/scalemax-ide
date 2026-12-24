'use strict';
// Every request carries the texts and schemas of the tools that are always offered, so they have a
// limit. What each of them must still say is checked here too.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkspaceTools } = require('../lib/workspace-tools.cjs');
const { createWebTools } = require('../lib/web-tools.cjs');
const { createTodoTools } = require('../lib/todo-tools.cjs');
const { createSkillTools, skillsInstructions, loadSkills, skillRoots } = require('../lib/skills.cjs');
const { agentInstructions } = require('../lib/modes.cjs');
const { preambleFor, prepareChatRequest } = require('../lib/project-notes.cjs');
const { createReplyTools } = require('../lib/add-ons.cjs');
const { createDocumentTools } = require('../lib/document-tools.cjs');
const { createBrowserTools } = require('../lib/browser-tools.cjs');
const { createComputerTools } = require('../lib/computer-tools.cjs');
const { createSpecTools } = require('../lib/specs.cjs');
const { createSubagents } = require('../lib/subagents.cjs');
const path = require('node:path');

const tools = () => {
  const skills = createSkillTools();
  skills.use([{ name: 'docx' }]);
  const workspace = createWorkspaceTools({
    getWorkspace: () => ({ current: () => ({ name: 'shop', path: '/shop' }) }), jobs: {},
    commandPolicy: () => ({ available: true, sandbox: true, network: true, appData: '/data' }),
  });
  return [workspace, createWebTools(), createTodoTools(), skills].flatMap((source) => source.definitions());
};

test('the everyday tools stay small', () => {
  const list = tools();
  assert.equal(list.length, 15);
  const size = JSON.stringify(list).length;
  assert.ok(size <= 6400, `${size} characters for ${list.length} tools`);
  for (const { function: tool } of list) {
    assert.ok(tool.description.length <= 1024, `${tool.name}: longer, and the provider refuses the request`);
    assert.equal(tool.parameters.type, 'object', tool.name);
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    for (const name of tool.parameters.required || []) assert.ok(tool.parameters.properties[name], `${tool.name}.${name}`);
  }
});

test('the short texts keep what prevents mistakes', () => {
  const text = Object.fromEntries(tools().map(({ function: tool }) => [tool.name, `${tool.description} ${JSON.stringify(tool.parameters)}`]));
  assert.match(text.workspace_edit, /file you have read[\s\S]*match exactly[\s\S]*occur once unless replace_all/);
  assert.match(text.workspace_write, /replace all of an existing one[\s\S]*The complete file/);
  assert.match(text.workspace_run, /background: true \(never end the command with &\)/);
  assert.match(text.workspace_run, /cannot read ~\/\.ssh[\s\S]*only that one again with sandbox: false[\s\S]*the user is always asked/);
  assert.match(text.workspace_job_stop, /Stop the servers you started/);
  assert.match(text.workspace_search, /not a pattern/);
  assert.match(text.todo_write, /whole list each time[\s\S]*as soon as it is done and checked/);
  assert.doesNotMatch(JSON.stringify(text), /run_command/, 'the tool is called workspace_run');
});

test('our share of the first request of a new chat', async () => {
  const { skills } = await loadSkills(skillRoots({ builtinDir: path.join(__dirname, '..', 'assets', 'skills') }));
  assert.deepEqual(skills.map((skill) => skill.name).sort(), ['docx', 'pdf', 'pptx', 'xlsx']);
  const folder = { name: 'shop', listing: { names: ['src/', 'test/', 'package.json', 'README.md'], total: 4 }, git: { branch: 'main', total: 0, files: [] } };
  const share = agentInstructions().length + skillsInstructions(skills).length + preambleFor({ folder, now: new Date(2026, 11, 24) }).length + JSON.stringify(tools()).length;
  assert.ok(share / 4 <= 2250, `${Math.ceil(share / 4)} tokens at 4 characters each`);
});

// All of it, with the texts of the other tool families: what a new chat in a small folder with
// nothing connected sends before the user's own words.
test('the whole first request of a new chat: at most 2,800 tokens at 4 characters each', async () => {
  const { skills } = await loadSkills(skillRoots({ builtinDir: path.join(__dirname, '..', 'assets', 'skills') }));
  const skillTools = createSkillTools();
  skillTools.use(skills);
  const open = { current: () => ({ name: 'my-shop', path: '/my-shop' }) };
  const getWorkspace = () => open;
  const workspace = createWorkspaceTools({ getWorkspace, jobs: {}, commandPolicy: () => ({ available: true, sandbox: true, network: true, appData: '/data' }) });
  const none = async () => null;
  const source = createReplyTools({
    families: {
      workspace, web: createWebTools(), todos: createTodoTools(), skills: skillTools,
      agents: createSubagents({ provider: { send: none, complete: none, cancel: none } }),
      documents: createDocumentTools({ getWorkspace, renderPdf: none, runParse: none }),
      browser: createBrowserTools({ browser: { navigate: none }, owner: 'task', getWorkspace, enabled: () => true }),
      computer: createComputerTools({ getWorkspace, clipboard: { readText: () => '', writeText: () => {} }, shell: { openPath: none, openExternal: none, showItemInFolder: () => {} } }),
      specs: createSpecTools({ getWorkspace }),
    },
    mcp: { chatTools: async () => ({ tools: [], resolve: () => null, errors: [] }), callTool: none },
    serverName: (id) => id, settings: {}, chat: {}, typed: 'hi',
  });
  const { tools: offered } = await source.chatTools({});
  assert.equal(offered.length, 18);
  const { input, preamble } = await prepareChatRequest({ requestId: 'chat-size-1', messages: [{ role: 'user', content: 'hi' }] }, {
    workspaceTools: workspace, permission: 'basic', skillsInstructions: skillsInstructions(skills), system: 'macOS, commands run in zsh',
    projectNotes: {
      instructions: async () => ({ head: 'When the user asks you to remember something about this project, write it to .scalemax/SCALEMAX.md.', parts: [] }),
      state: async () => ({ name: 'my-shop', listing: { names: ['src/', 'package.json', 'README.md'], total: 3 }, git: null }),
    },
  });
  const tokens = Math.ceil((JSON.stringify(offered).length + input.systemPrompt.length + preamble.length) / 4);
  assert.ok(tokens <= 2800, `${tokens} tokens: ${JSON.stringify(offered).length} characters of tools, ${input.systemPrompt.length} of instructions, ${preamble.length} in front of the message`);
  assert.ok(tokens > 1000, 'something is missing in this measurement');
});
