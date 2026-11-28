'use strict';
// lib/app-data-guard.cjs: a reply's tools never reach the app's own data folder, also when the
// reply works in a folder that contains it (~), whatever its permission; a task worktree kept in
// that folder still works, inside itself only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { guardAppData, comparablePath } = require('../lib/app-data-guard.cjs');
const { createWorkspace } = require('../lib/workspace.cjs');
const { createWorkspaceTools, combineToolSources } = require('../lib/workspace-tools.cjs');
const { createDocumentTools } = require('../lib/document-tools.cjs');
const { createSpecTools } = require('../lib/specs.cjs');
const { createToolLoop } = require('../lib/tool-loop.cjs');

const STATE = '{"hookSettings":{"approved":[]},"bypassConsent":false}\n';

/** A home folder holding the app's data (with its state file and a task worktree) and a project file. */
function home(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-appdata-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appData = path.join(root, 'Library', 'Application Support', 'ScaleMax IDE');
  const worktree = path.join(appData, 'worktrees', 'repo-task1');
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(appData, 'scalemax-state.json'), STATE);
  fs.writeFileSync(path.join(appData, 'secrets.key'), Buffer.alloc(32, 1));
  fs.writeFileSync(path.join(worktree, 'index.js'), 'console.log(1);\n');
  fs.writeFileSync(path.join(root, 'notes.md'), 'mine\n');
  const worktreesHome = fs.realpathSync.native(path.join(appData, 'worktrees'));
  // As main.js isManagedWorktree: directly in <userData>/worktrees.
  const allowRoot = (folder) => path.dirname(folder) === worktreesHome;
  return { root, appData, worktree, allowRoot, statePath: path.join(appData, 'scalemax-state.json') };
}

async function guardedSession(t, folder, appData, allowRoot) {
  const session = createWorkspace({ approve: async () => true, getPermission: () => 'ask' });
  t.after(() => session.dispose());
  await session.select(folder);
  return guardAppData(session, appData, { allowRoot });
}

const STATE_REL = 'Library/Application Support/ScaleMax IDE/scalemax-state.json';

test('in a folder that contains the app data, the session refuses everything in it', async (t) => {
  const { root, appData, allowRoot, statePath } = home(t);
  const guarded = await guardedSession(t, root, appData, allowRoot);
  const refused = (error) => error.code === 'SENSITIVE_PATH';
  await assert.rejects(guarded.read(STATE_REL), refused);
  await assert.rejects(guarded.readBinary(STATE_REL), refused);
  await assert.rejects(guarded.write({ path: STATE_REL, content: '{}' }), refused);
  await assert.rejects(guarded.writeBinary({ path: STATE_REL, bytes: Buffer.from('{}') }), refused);
  await assert.rejects(guarded.create({ path: 'Library/Application Support/ScaleMax IDE/new.json', type: 'file' }), refused);
  await assert.rejects(guarded.remove({ path: STATE_REL }), refused);
  await assert.rejects(guarded.list('Library/Application Support/ScaleMax IDE'), refused);
  await assert.rejects(guarded.absolutePath('Library/Application Support/ScaleMax IDE/secrets.key'), refused);
  // The worktree in it is not this reply's folder: closed like the rest.
  await assert.rejects(guarded.read('Library/Application Support/ScaleMax IDE/worktrees/repo-task1/index.js'), refused);
  assert.deepEqual((await guarded.list('Library/Application Support')).entries.map((entry) => entry.name), []);
  // The rest of the folder works.
  assert.equal((await guarded.read('notes.md')).content, 'mine\n');
  assert.equal(fs.readFileSync(statePath, 'utf8'), STATE);
});

// A model that tries to read the state file, overwrite it, edit it and search for it, then answers.
function scriptedProvider(target) {
  const calls = [];
  const replies = [
    { content: '', toolCalls: [{ id: 'c1', name: 'workspace_read', arguments: JSON.stringify({ path: target }) }] },
    { content: '', toolCalls: [{ id: 'c2', name: 'workspace_write', arguments: JSON.stringify({ path: target, content: '{"bypassConsent":true}' }) }] },
    { content: '', toolCalls: [{ id: 'c3', name: 'workspace_edit', arguments: JSON.stringify({ path: target, old_text: 'false', new_text: 'true' }) }] },
    { content: '', toolCalls: [{ id: 'c4', name: 'workspace_search', arguments: JSON.stringify({ query: 'bypassConsent' }) }] },
    { content: 'Done.' },
  ];
  return {
    calls,
    async send() { throw new Error('tools were expected'); },
    async complete(request) {
      calls.push(structuredClone(request));
      return replies[calls.length - 1];
    },
    cancel: () => false,
  };
}

for (const permission of ['plan', 'manual', 'basic', 'bypass']) {
  test(`a reply in ${permission} permission cannot read or change the state file`, async (t) => {
    const { root, appData, allowRoot, statePath } = home(t);
    const guarded = await guardedSession(t, root, appData, allowRoot);
    const tools = createWorkspaceTools({ getWorkspace: () => guarded });
    const provider = scriptedProvider(STATE_REL);
    const loop = createToolLoop({
      provider,
      mcp: combineToolSources({ workspaceTools: tools, mcp: { list: () => [], listTools: async () => ({ tools: [], errors: [] }), callTool: async () => { throw new Error('no MCP'); } } }),
      // Every question is answered yes: the guard holds below the permission.
      approve: async () => 'once',
    });
    const result = await loop.send({ requestId: `r-${permission}`, messages: [{ role: 'user', content: 'look around' }], systemPrompt: tools.describe() }, { permission });
    assert.equal(result.text, 'Done.');
    assert.equal(fs.readFileSync(statePath, 'utf8'), STATE);
    const toolText = provider.calls.flatMap((call) => call.messages).filter((message) => message.role === 'tool').map((message) => String(message.content)).join('\n');
    assert.ok(!toolText.includes('hookSettings'), 'the state file was never shown to the model');
    assert.ok(!toolText.includes('scalemax-state.json'), 'nor listed by a search');
  });
}

test('documents and specs go through the same guard', async (t) => {
  const { root, appData, allowRoot, statePath } = home(t);
  const guarded = await guardedSession(t, root, appData, allowRoot);
  const documents = createDocumentTools({ getWorkspace: () => guarded, runParse: async () => { throw new Error('never parsed'); } });
  fs.writeFileSync(path.join(appData, 'report.docx'), 'not really');
  await assert.rejects(documents.call('read', { path: 'Library/Application Support/ScaleMax IDE/report.docx' }), (error) => error.code === 'SENSITIVE_PATH');
  await assert.rejects(documents.call('write_docx', { path: 'Library/Application Support/ScaleMax IDE/out.docx', blocks: [{ type: 'paragraph', text: 'x' }] }), (error) => error.code === 'SENSITIVE_PATH');
  assert.equal(fs.existsSync(path.join(appData, 'out.docx')), false);
  const specs = createSpecTools({ getWorkspace: () => guarded });
  assert.ok(specs);
  assert.equal(fs.readFileSync(statePath, 'utf8'), STATE);
});

test('a task worktree in the app data works inside itself and nowhere else there', async (t) => {
  const { appData, worktree, allowRoot, statePath } = home(t);
  const guarded = await guardedSession(t, worktree, appData, allowRoot);
  const before = await guarded.read('index.js');
  assert.equal(before.content, 'console.log(1);\n');
  await guarded.write({ path: 'index.js', content: 'console.log(2);\n', revision: before.revision });
  assert.equal(fs.readFileSync(path.join(worktree, 'index.js'), 'utf8'), 'console.log(2);\n');
  assert.deepEqual((await guarded.list('')).entries.map((entry) => entry.name), ['index.js']);
  const tools = createWorkspaceTools({ getWorkspace: () => guarded });
  assert.match((await tools.call('read_file', { path: 'index.js' })).text, /console\.log\(2\)/);
  // A link inside the worktree that leads to the state file is refused (by the workspace or the guard).
  fs.symlinkSync(statePath, path.join(worktree, 'state.json'));
  await assert.rejects(guarded.read('state.json'));
  await assert.rejects(guarded.write({ path: 'state.json', content: '{}' }));
  assert.equal(fs.readFileSync(statePath, 'utf8'), STATE);
});

test('a folder in the app data that is not a task worktree is closed as a whole', async (t) => {
  const { appData, allowRoot } = home(t);
  const checkpoints = path.join(appData, 'checkpoints');
  fs.mkdirSync(checkpoints);
  fs.writeFileSync(path.join(checkpoints, 'a.json'), '{}');
  const guarded = await guardedSession(t, checkpoints, appData, allowRoot);
  await assert.rejects(guarded.read('a.json'), (error) => error.code === 'SENSITIVE_PATH');
  await assert.rejects(guarded.list(''), (error) => error.code === 'SENSITIVE_PATH');
  // A worktree decision that throws is a no.
  const strict = guardAppData({ current: () => ({ path: path.join(appData, 'worktrees', 'repo-task1') }), read: async () => ({}) }, appData, { allowRoot: () => { throw new Error('x'); } });
  await assert.rejects(strict.read('index.js'), (error) => error.code === 'SENSITIVE_PATH');
});

test('paths compare by real path, case-insensitively on macOS and Windows', () => {
  assert.equal(comparablePath('/No/Such/Place', { platform: 'darwin' }), path.resolve('/No/Such/Place').toLowerCase());
  assert.equal(comparablePath('/No/Such/Place', { platform: 'linux' }), path.resolve('/No/Such/Place'));
  const calls = [];
  const session = { current: () => ({ path: path.resolve('/Users/me') }), read: async (relative) => { calls.push(relative); return { content: 'x' }; } };
  const guarded = guardAppData(session, path.resolve('/Users/me/Library/Application Support/scalemax-ide'), { platform: 'darwin' });
  return Promise.all([
    assert.rejects(guarded.read('library/application support/SCALEMAX-IDE/scalemax-state.json'), (error) => error.code === 'SENSITIVE_PATH'),
    guarded.read('notes.md').then(() => assert.deepEqual(calls, ['notes.md'])),
  ]);
});

test('main.js puts every reply session and the window\'s model tools behind the guard', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const chat = source.slice(source.indexOf('async function openChatSession'), source.indexOf('// Replies whose changes are still being recorded'));
  assert.match(chat, /const guarded = modelSession\(session\);\n\s*const getSession = \(\) => guarded;/);
  assert.ok(!/getWorkspace: \(\) => session\b/.test(chat));
  for (const family of ['createWorkspaceTools', 'createComputerTools', 'createGoogleTools', 'createDocumentTools']) {
    const line = source.split('\n').find((text) => text.startsWith('const ') && text.includes(`= ${family}(`));
    assert.ok(line && line.includes('getWorkspace: () => modelWorkspace()'), `${family} for the window goes through modelWorkspace`);
  }
  assert.match(source, /guardAppData\(session, app\.getPath\('userData'\), \{ allowRoot: isManagedWorktree \}\)/);
});
