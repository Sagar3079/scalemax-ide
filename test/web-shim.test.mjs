import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// The browser preview's stand-in for preload.js (src/web-shim.js) installs itself on `window`
// when no Electron bridge is there.
const storage = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
  },
  setTimeout,
};
const info = console.info;
console.info = () => {};
await import('../src/web-shim.js');
console.info = info;
const api = window.scalemaxAPI;

test('the preview offers an in-memory folder, shaped like preload.js answers', async () => {
  const before = await api.workspace.current();
  assert.equal(before.ok, true);
  assert.equal(before.data.root, '', 'no folder is open until one is picked');
  assert.deepEqual(before.data.recent, [{ name: 'demo-project', path: '/preview/demo-project' }]);
  assert.deepEqual((await api.workspace.list()).error.code, 'NO_WORKSPACE');

  const picked = await api.dialog.openFolder();
  assert.deepEqual(picked, { ok: true, data: { path: '/preview/demo-project' } });
  assert.equal((await api.workspace.select('/somewhere/else')).ok, false);
  const opened = await api.workspace.select(picked.data.path);
  assert.equal(opened.ok, true);
  assert.equal(opened.data.root, '/preview/demo-project');
  assert.deepEqual(opened.data.files.map((entry) => `${entry.type}:${entry.path}`),
    ['directory:src', 'file:package.json', 'file:README.md']);
  assert.equal(storage.get('scalemax-preview-folder'), '/preview/demo-project', 'reopened at the next start');

  const src = await api.workspace.list('src');
  assert.deepEqual(src.data, {
    root: '/preview/demo-project',
    files: [{ name: 'index.js', path: 'src/index.js', type: 'file' }, { name: 'styles.css', path: 'src/styles.css', type: 'file' }],
    total: 2,
  });
  assert.equal((await api.workspace.list('nope')).error.code, 'ENOENT');
  assert.deepEqual((await api.workspace.find('STYLE')).data, { files: ['src/styles.css'], complete: true });
  assert.deepEqual((await api.workspace.find('STYLE', { names: true })).data, { entries: [{ path: 'src/styles.css', name: 'styles.css', type: 'file' }], total: 1, complete: true });
  assert.deepEqual((await api.workspace.gitStatus()).data, { isRepo: false, branch: null, files: [] });
  assert.deepEqual((await api.workspace.gitDiff('')).data, { diff: '' });
});

test('the preview folder can be edited, with the same conflict rule as a real save', async () => {
  const read = await api.workspace.read('README.md');
  assert.equal(read.ok, true);
  assert.match(read.data.revision, /^[a-f0-9]{64}$/);
  const saved = await api.workspace.write({ path: 'README.md', content: '# Changed\n', revision: read.data.revision });
  assert.equal(saved.ok, true);
  assert.notEqual(saved.data.revision, read.data.revision);
  assert.equal((await api.workspace.read('README.md')).data.content, '# Changed\n');
  const stale = await api.workspace.write({ path: 'README.md', content: 'x', revision: read.data.revision });
  assert.equal(stale.error.code, 'CONFLICT');
  assert.equal((await api.workspace.read('missing.md')).error.code, 'ENOENT');
  assert.equal((await api.workspace.run({ command: 'ls' })).ok, false, 'commands need the desktop app');
});

test('the preview stands in for automations and MCP listings without running anything', async () => {
  assert.deepEqual(await api.automations.state(), { ok: true, data: { running: [], background: true } });
  assert.equal((await api.automations.runNow({ id: 'a1' })).error.code, 'UNAVAILABLE');
  assert.equal((await api.automations.setContext({})).ok, true);
  assert.equal(typeof api.automations.onChanged(() => {}), 'function');
  for (const method of ['resources', 'prompts', 'getPrompt']) assert.equal((await api.mcp[method]({ id: 'x' })).error.code, 'UNAVAILABLE', method);
  assert.equal(api.mcp.list, undefined, 'the MCP view still says it needs the desktop app');
});

test('the preview stands in for Git, worktrees and transcripts without pretending to run them', async () => {
  assert.deepEqual((await api.git.status({ folder: '/preview/demo-project' })).data, { isRepo: false });
  for (const method of ['branches', 'suggestMessage', 'commit', 'push', 'pull', 'fetch', 'restoreStash', 'switchBranch', 'createPr']) {
    assert.equal((await api.git[method]({ folder: '/preview/demo-project' })).error.code, 'UNAVAILABLE', method);
  }
  for (const method of ['create', 'info', 'merge', 'remove', 'reveal']) {
    assert.equal((await api.worktrees[method]({ folder: '/preview/demo-project' })).error.code, 'UNAVAILABLE', method);
  }
  assert.equal((await api.sessions.exportTranscript({ title: 'x', markdown: '# x' })).error.code, 'UNAVAILABLE');
});

test('the preview has no custom commands, hooks or resolved mentions, and says so in preload.js shapes', async () => {
  assert.deepEqual(await api.slash.list({}), { ok: true, data: { commands: [] } });
  assert.equal((await api.slash.expand({ name: 'fix' })).error.code, 'NO_COMMAND', 'so "/fix" is sent as typed');
  const hooks = await api.hooks.list({});
  assert.equal(hooks.ok, true);
  assert.deepEqual(hooks.data.scopes, []);
  assert.equal((await api.hooks.approve({ folder: '/preview/demo-project', hash: 'x' })).ok, false);
  assert.equal((await api.hooks.setEnabled({ id: 'x', enabled: false })).ok, false);
  assert.equal((await api.mentions.resolve({ kind: 'url', value: 'https://example.com' })).error.code, 'UNAVAILABLE');
});

test('the preview\'s files: what there is, a new one, a new name, gone', async () => {
  const info = await api.files.info({ paths: ['README.md', 'src', '/preview/demo-project/src/index.js', 'nope.md'] });
  assert.deepEqual(info.data.files.map((file) => [file.exists, file.type]), [[true, 'file'], [true, 'directory'], [true, 'file'], [false, null]]);
  assert.equal((await api.files.newFile({ path: 'notes.md' })).ok, true);
  assert.equal((await api.files.newFile({ path: 'notes.md' })).error.code, 'EXISTS');
  assert.equal((await api.files.rename({ from: 'notes.md', to: 'README.md' })).error.code, 'EXISTS');
  assert.equal((await api.files.rename({ from: 'notes.md', to: 'plan.md' })).data.path, 'plan.md');
  assert.equal((await api.workspace.read('plan.md')).ok, true);
  assert.equal((await api.files.trash({ path: 'plan.md' })).ok, true);
  assert.equal((await api.workspace.read('plan.md')).error.code, 'ENOENT');
  assert.equal((await api.files.open({ path: 'README.md' })).error.code, 'UNAVAILABLE', 'other apps need the desktop app');
});

test('the preview lists add-ons in the shape of the desktop app, and changes none', async () => {
  const { ok, data } = await api.addOns.list();
  assert.equal(ok, true);
  const { listAddOns } = createRequire(import.meta.url)('../lib/add-ons.cjs');
  const { TOOLS, SERVER_ID } = createRequire(import.meta.url)('../lib/document-tools.cjs');
  const definitions = () => TOOLS.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: {} } }));
  const [real] = await listAddOns({ families: { documents: { SERVER_ID, definitions, resolve: () => null } } });
  for (const row of data) assert.deepEqual(Object.keys(row), Object.keys(real));
  assert.equal(data[0].tools, real.tools);
  assert.equal((await api.addOns.set({ id: 'documents', on: false })).error.code, 'UNAVAILABLE');
  assert.equal(typeof api.addOns.onChanged(() => {}), 'function');
});
