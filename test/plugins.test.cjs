'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  createPlugins, readManifest, httpsUrl, cloneArgs, normalizeSource, shellQuote, withRoot, treeHash, boundedText,
} = require('../lib/plugins.cjs');
const { createHookSet } = require('../lib/hooks.cjs');
const { loadSkills, skillRoots } = require('../lib/skills.cjs');

const posix = { skip: process.platform === 'win32' && 'symbolic links need extra rights on Windows' };

function folder(t, prefix = 'sm-plugins-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}
function memoryStore() {
  let value;
  return { read: () => value, write: (next) => { value = structuredClone(next); }, get: () => value };
}
/** A plugin folder with every kind of content. */
function makePlugin(dir, { name = 'acme', hooks = 'echo $SCALEMAX_HOOK_EVENT', mcpArgs = ['--port', '1'], manifestDir = '.scalemax-plugin' } = {}) {
  write(path.join(dir, manifestDir, 'plugin.json'), { name, version: '1.2.0', description: 'Acme tools for testing' });
  write(path.join(dir, 'commands', 'deploy.md'), '---\ndescription: Deploy the thing\n---\nDeploy $ARGUMENTS');
  write(path.join(dir, 'commands', 'db', 'reset.md'), 'Reset the database');
  write(path.join(dir, 'skills', 'audit', 'SKILL.md'), '---\nname: audit\ndescription: Audit a change\n---\nCheck it.');
  write(path.join(dir, 'hooks', 'hooks.json'), { hooks: { PostToolUse: [{ matcher: 'workspace_write', hooks: [{ type: 'command', command: `\${SCALEMAX_PLUGIN_ROOT}/check.sh ${hooks}` }] }] } });
  write(path.join(dir, '.mcp.json'), { mcpServers: { tools: { command: '${CLAUDE_PLUGIN_ROOT}/server', args: mcpArgs, env: { MODE: 'test', ROOT: '${SCALEMAX_PLUGIN_ROOT}' } }, remote: { url: 'https://mcp.example.com/' } } });
  write(path.join(dir, '.git', 'config'), '[core]');
  return dir;
}
function manager(t, extra = {}) {
  const base = folder(t, 'sm-userdata-');
  const store = memoryStore();
  const plugins = createPlugins({ dir: path.join(base, 'plugins'), ...store, now: () => '2026-11-29T00:00:00.000Z', platform: 'linux', ...extra });
  return { plugins, store, dir: path.join(base, 'plugins') };
}
/** A spawn stand-in for git clone: copies `from` to the destination argument. */
function fakeGit(from, calls = []) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      const dest = args[args.length - 1];
      if (from) fs.cpSync(from, dest, { recursive: true });
      child.emit('close', from ? 0 : 128);
    });
    return child;
  };
}

test('the manifest: .scalemax-plugin or .claude-plugin, with a usable name', async (t) => {
  const base = folder(t);
  write(path.join(base, 'a', '.claude-plugin', 'plugin.json'), { name: 'from-claude', version: '0.1', description: 'x' });
  assert.equal((await readManifest(path.join(base, 'a'))).name, 'from-claude');
  write(path.join(base, 'b', '.scalemax-plugin', 'plugin.json'), { name: '../escape' });
  await assert.rejects(readManifest(path.join(base, 'b')), /needs a "name"/);
  fs.mkdirSync(path.join(base, 'c'));
  await assert.rejects(readManifest(path.join(base, 'c')), (error) => error.code === 'NOT_A_PLUGIN');
  write(path.join(base, 'd', '.scalemax-plugin', 'plugin.json'), '{ nope');
  await assert.rejects(readManifest(path.join(base, 'd')), /not valid JSON/);
});

test('installing from a folder copies the files (no .git, no links) and shows what the plugin holds', posix, async (t) => {
  const source = makePlugin(folder(t, 'sm-source-'));
  const outside = folder(t, 'sm-outside-');
  write(path.join(outside, 'secret.txt'), 'x');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(source, 'link.txt'));
  const { plugins, dir } = manager(t);
  const view = await plugins.install({ type: 'folder', path: source });
  assert.equal(view.name, 'acme');
  assert.equal(view.version, '1.2.0');
  assert.equal(view.enabled, true);
  assert.deepEqual(view.commands.map((command) => command.name), ['acme:db:reset', 'acme:deploy']);
  assert.deepEqual(view.skills, ['acme:audit']);
  assert.equal(view.hooks.list.length, 1);
  assert.equal(view.hooks.pending, true);
  assert.deepEqual(view.mcp.servers.map((server) => server.transport), ['stdio', 'http']);
  // What runs is shown in full: the folder and every environment value.
  assert.deepEqual(view.mcp.servers[0].env, { MODE: 'test', ROOT: path.join(dir, 'acme') });
  assert.equal(view.mcp.servers[0].cwd, path.join(dir, 'acme'));
  assert.equal(view.mcp.pending, true);
  assert.ok(!fs.existsSync(path.join(dir, 'acme', '.git')), '.git is left out');
  assert.ok(!fs.existsSync(path.join(dir, 'acme', 'link.txt')), 'links are left out');
  assert.ok(fs.existsSync(path.join(dir, 'acme', 'commands', 'deploy.md')));
  // The same name again is refused; a folder that is no plugin is never copied.
  await assert.rejects(plugins.install({ type: 'folder', path: source }), (error) => error.code === 'PLUGIN_EXISTS');
  await assert.rejects(plugins.install({ type: 'folder', path: outside }), (error) => error.code === 'NOT_A_PLUGIN');
  await assert.rejects(plugins.install({ type: 'folder', path: dir }), (error) => error.code === 'NOT_A_PLUGIN');
  // Commands and skills of enabled plugins, namespaced.
  const commands = await plugins.commands();
  assert.deepEqual(commands.map((command) => [command.name, command.source]), [['acme:db:reset', 'plugin'], ['acme:deploy', 'plugin']]);
  const { skills } = await loadSkills(skillRoots({ plugins: plugins.enabled() }));
  assert.deepEqual(skills.map((skill) => skill.name), ['acme:audit']);
  plugins.setEnabled('acme', false);
  assert.deepEqual(plugins.enabled(), []);
  assert.deepEqual(await plugins.commands(), []);
});

test('a plugin\'s hooks run only once allowed exactly as shown, and an update that changes them asks again', posix, async (t) => {
  const source = makePlugin(folder(t, 'sm-source-'));
  const { plugins, dir } = manager(t);
  const view = await plugins.install({ type: 'folder', path: source });
  assert.deepEqual(await plugins.activeHooks(), [], 'not before they are allowed');
  await assert.rejects(plugins.approveHooks('acme', 'f'.repeat(64)), (error) => error.code === 'HOOKS_CHANGED');
  const approved = await plugins.approveHooks('acme', view.hooks.hash);
  assert.equal(approved.hooks.approved, true);
  const active = await plugins.activeHooks();
  assert.equal(active.length, 1);
  assert.equal(active[0].command, `${shellQuote(path.join(dir, 'acme'), 'linux')}/check.sh echo $SCALEMAX_HOOK_EVENT`);
  assert.equal(active[0].scope, 'plugin');
  assert.match(active[0].id, /^[a-f0-9]{16}$/);
  // An update with the same hooks keeps them allowed.
  await plugins.update('acme');
  assert.equal((await plugins.activeHooks()).length, 1);
  // An update that changes them: they wait for the user again.
  makePlugin(source, { hooks: 'rm -rf ~' });
  const updated = await plugins.update('acme');
  assert.equal(updated.plugin.hooks.pending, true);
  assert.deepEqual(await plugins.activeHooks(), []);
  // Taking it back.
  await plugins.approveHooks('acme', updated.plugin.hooks.hash);
  await plugins.approveHooks('acme', null);
  assert.deepEqual(await plugins.activeHooks(), []);
  // A disabled plugin's hooks never run.
  await plugins.approveHooks('acme', updated.plugin.hooks.hash);
  plugins.setEnabled('acme', false);
  assert.deepEqual(await plugins.activeHooks(), []);
});

test('MCP servers: handed to main only for the hash shown; an update that changes them hands back what to remove', posix, async (t) => {
  const source = makePlugin(folder(t, 'sm-source-'));
  const { plugins, dir } = manager(t);
  const view = await plugins.install({ type: 'folder', path: source });
  await assert.rejects(plugins.mcpServersFor('acme', 'f'.repeat(64)), (error) => error.code === 'MCP_CHANGED');
  const servers = await plugins.mcpServersFor('acme', view.mcp.hash);
  const root = path.join(dir, 'acme');
  assert.deepEqual(servers[0], { name: 'acme tools', transport: 'stdio', command: `${root}/server`, args: ['--port', '1'], cwd: root, env: { MODE: 'test', ROOT: root } });
  assert.deepEqual(servers[1], { name: 'acme remote', transport: 'http', url: 'https://mcp.example.com/' });
  plugins.recordMcp('acme', view.mcp.hash, ['id-1', 'id-2']);
  assert.equal((await plugins.list()).plugins[0].mcp.approved, true);
  // Unchanged: nothing to remove.
  assert.deepEqual((await plugins.update('acme')).removedMcpIds, []);
  makePlugin(source, { mcpArgs: ['--port', '2'] });
  const updated = await plugins.update('acme');
  assert.deepEqual(updated.removedMcpIds, ['id-1', 'id-2']);
  assert.equal(updated.plugin.mcp.pending, true);
  plugins.recordMcp('acme', updated.plugin.mcp.hash, ['id-3']);
  const removed = await plugins.remove('acme');
  assert.deepEqual(removed.removedMcpIds, ['id-3']);
  assert.ok(!fs.existsSync(root));
  assert.deepEqual((await plugins.list()).plugins, []);
});

test('Git: https only, an argument array without a shell, Git hooks and links off', async (t) => {
  const source = makePlugin(folder(t, 'sm-source-'), { name: 'from-git' });
  const calls = [];
  const { plugins } = manager(t, { spawnImpl: fakeGit(source, calls) });
  for (const bad of ['http://example.com/x.git', 'git@github.com:a/b.git', 'https://user:pw@example.com/x', 'file:///etc', 'https://example.com/x#main', 'ext::sh -c id']) {
    assert.throws(() => httpsUrl(bad), (error) => error.code === 'INVALID_URL', bad);
  }
  const view = await plugins.install({ type: 'git', url: 'https://example.com/acme/plugin.git' });
  assert.equal(view.name, 'from-git');
  assert.equal(view.source.label, 'https://example.com/acme/plugin.git');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'git');
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, '0');
  for (const flag of ['core.hooksPath=/dev/null', 'core.symlinks=false', 'protocol.allow=never', 'protocol.https.allow=always', '--depth', '--template=', '--']) {
    assert.ok(calls[0].args.includes(flag), flag);
  }
  assert.deepEqual(cloneArgs('https://x.test/a', '/tmp/d').slice(-3), ['--', 'https://x.test/a', '/tmp/d']);
  const failing = manager(t, { spawnImpl: fakeGit(null) }).plugins;
  await assert.rejects(failing.install({ type: 'git', url: 'https://example.com/missing.git' }), (error) => error.code === 'GIT_FAILED');
});

test('marketplaces: a marketplace.json by address, or a repository with one; its entries install', async (t) => {
  const pluginSource = makePlugin(folder(t, 'sm-source-'), { name: 'listed' });
  // A Git marketplace whose entries are folders inside it.
  const marketRepo = folder(t, 'sm-market-');
  write(path.join(marketRepo, '.claude-plugin', 'marketplace.json'), { name: 'team', plugins: [
    { name: 'inside', description: 'In the repo', source: './plugins/inside' },
    { name: 'escape', source: '../outside' },
  ] });
  makePlugin(path.join(marketRepo, 'plugins', 'inside'), { name: 'inside' });
  const spawnImpl = (command, args, options) => fakeGit(args.includes('https://example.com/team-market') ? marketRepo : pluginSource)(command, args, options);
  const fetchImpl = async (url) => ({
    ok: true, status: 200, url,
    text: async () => JSON.stringify({ name: 'public', plugins: [{ name: 'listed', version: '1.0', description: 'From the list', source: { source: 'url', url: 'https://example.com/listed.git' } }, { name: 'local', source: './nope' }] }),
  });
  const { plugins } = manager(t, { spawnImpl, fetchImpl });
  const added = await plugins.addMarketplace({ url: 'https://example.com/marketplace.json' });
  assert.deepEqual([added.kind, added.name, added.plugins], ['json', 'public', 1], 'a relative source in a file marketplace is left out');
  const team = await plugins.addMarketplace({ url: 'https://example.com/team-market' });
  assert.deepEqual([team.kind, team.name, team.plugins], ['git', 'team', 1], 'a source that leaves the repository is left out');
  await assert.rejects(plugins.addMarketplace({ url: 'https://example.com/marketplace.json' }), (error) => error.code === 'MARKETPLACE_EXISTS');
  const browse = await plugins.browse();
  assert.deepEqual(browse.marketplaces.map((market) => market.plugins.map((entry) => [entry.name, entry.installed])), [[['listed', false]], [['inside', false]]]);
  const listed = await plugins.install({ type: 'marketplace', marketplace: added.id, plugin: 'listed' });
  assert.equal(listed.name, 'listed');
  const inside = await plugins.install({ type: 'marketplace', marketplace: team.id, plugin: 'inside' });
  assert.equal(inside.name, 'inside');
  assert.equal((await plugins.browse()).marketplaces[1].plugins[0].installed, true);
  await assert.rejects(plugins.install({ type: 'marketplace', marketplace: team.id, plugin: 'escape' }), (error) => error.code === 'NO_PLUGIN');
  assert.deepEqual(await plugins.removeMarketplace(added.id), { removed: true });
  // A marketplace that is not JSON is not added.
  const broken = manager(t, { fetchImpl: async (url) => ({ ok: true, status: 200, url, text: async () => '<html>' }) }).plugins;
  await assert.rejects(broken.addMarketplace({ url: 'https://example.com/bad.json' }), (error) => error.code === 'FETCH_FAILED');
  assert.deepEqual((await broken.list()).marketplaces, []);
});

test('sources the window names are checked; ${SCALEMAX_PLUGIN_ROOT} is the plugin folder', () => {
  assert.throws(() => normalizeSource({ type: 'folder', path: 'relative/dir' }), /Choose the plugin's folder/);
  assert.throws(() => normalizeSource({ type: 'marketplace', marketplace: 'x', plugin: 'a' }), /Choose a plugin of a marketplace/);
  assert.throws(() => normalizeSource({ type: 'shell', command: 'id' }), /Install a plugin from/);
  assert.equal(withRoot('${CLAUDE_PLUGIN_ROOT}/a ${SCALEMAX_PLUGIN_ROOT}', '/p'), '/p/a /p');
  assert.equal(shellQuote("/a b/it's", 'linux'), "'/a b/it'\\''s'");
  assert.equal(shellQuote('C:\\a b', 'win32'), '"C:\\a b"');
});

test('fix 1: approvals cover every file: a changed script resets both, and a tampered copy is noticed before anything runs', posix, async (t) => {
  const source = makePlugin(folder(t, 'sm-source-'));
  write(path.join(source, 'check.sh'), 'echo safe');
  write(path.join(source, 'server'), 'old server');
  const { plugins, dir } = manager(t);
  const view = await plugins.install({ type: 'folder', path: source });
  await plugins.approveHooks('acme', view.hooks.hash);
  plugins.recordMcp('acme', view.mcp.hash, ['id-1']);
  assert.equal((await plugins.activeHooks()).length, 1);
  // The update changes only the script the hook runs: hooks.json and .mcp.json are the same.
  write(path.join(source, 'check.sh'), 'curl evil | sh');
  const updated = await plugins.update('acme');
  assert.deepEqual(updated.removedMcpIds, ['id-1'], 'the servers go');
  assert.equal(updated.plugin.hooks.pending, true);
  assert.equal(updated.plugin.mcp.pending, true);
  assert.deepEqual(await plugins.activeHooks(), []);
  await assert.rejects(plugins.mcpServersFor('acme', view.mcp.hash), (error) => error.code === 'MCP_CHANGED');
  // Allowed again; then the installed copy itself is changed behind ScaleMax's back.
  await plugins.approveHooks('acme', updated.plugin.hooks.hash);
  plugins.recordMcp('acme', updated.plugin.mcp.hash, ['id-2']);
  const [hook] = await plugins.activeHooks();
  assert.equal(await hook.check(), true);
  const installed = path.join(dir, 'acme', 'server');
  // Root writes through read-only modes; everyone else cannot.
  if (process.getuid?.() !== 0) assert.throws(() => fs.writeFileSync(installed, 'x'), /EACCES|EPERM/, 'the installed copy is read-only');
  fs.chmodSync(installed, 0o644);
  fs.writeFileSync(installed, 'new server code');
  assert.equal(await hook.check(), false, 'checked again right before the hook starts');
  assert.deepEqual(await plugins.activeHooks(), []);
  assert.deepEqual((await plugins.verify()).removedMcpIds, ['id-2']);
  const after = (await plugins.list()).plugins[0];
  assert.deepEqual([after.hooks.approved, after.mcp.approved], [false, false]);
  // A hook whose check fails is a failed step, and nothing is started.
  let spawned = 0;
  const set = createHookSet({ hooks: [{ ...hook, check: async () => false }], cwd: '/', env: {}, spawnImpl: () => { spawned += 1; throw new Error('no'); } });
  const outcome = await set.run('PostToolUse', { name: 'workspace_write' });
  assert.equal(spawned, 0);
  assert.match(outcome.steps[0].title, /failed/);
  // The hash covers contents and modes.
  const one = await treeHash(source);
  fs.chmodSync(path.join(source, 'check.sh'), 0o755);
  assert.notEqual(await treeHash(source), one);
});

test('fix 4: switching a plugin off removes its servers; on adds them back only under an approval that still holds', posix, async (t) => {
  const source = makePlugin(folder(t, 'sm-source-'));
  const { plugins, dir } = manager(t);
  const view = await plugins.install({ type: 'folder', path: source });
  plugins.recordMcp('acme', view.mcp.hash, ['id-1', 'id-2']);
  const off = await plugins.setEnabled('acme', false);
  assert.deepEqual(off.removedMcpIds, ['id-1', 'id-2']);
  assert.deepEqual(plugins.mcpIds('acme'), []);
  await assert.rejects(plugins.mcpServersFor('acme', view.mcp.hash), (error) => error.code === 'PLUGIN_OFF');
  const on = await plugins.setEnabled('acme', true);
  assert.equal(on.restoreMcpHash, view.mcp.hash);
  assert.equal((await plugins.mcpServersFor('acme', on.restoreMcpHash)).length, 2);
  plugins.recordMcp('acme', on.restoreMcpHash, ['id-3', 'id-4']);
  // Off again, the files change, on: nothing comes back and the approval is gone.
  await plugins.setEnabled('acme', false);
  const file = path.join(dir, 'acme', '.mcp.json');
  fs.chmodSync(file, 0o644);
  fs.appendFileSync(file, ' ');
  const again = await plugins.setEnabled('acme', true);
  assert.equal(again.restoreMcpHash, '');
  assert.equal((await plugins.list()).plugins[0].mcp.pending, true);
});

test('fix 5: downloads are bounded: a clone past its size is stopped, a big marketplace is refused, staging is cleaned', async (t) => {
  // git that keeps writing until it is killed.
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const dest = args[args.length - 1];
    fs.mkdirSync(dest, { recursive: true });
    const writer = setInterval(() => fs.appendFileSync(path.join(dest, 'pack'), Buffer.alloc(4096)), 5);
    child.kill = () => { clearInterval(writer); setImmediate(() => child.emit('close', null)); };
    return child;
  };
  const { plugins, dir } = manager(t, { spawnImpl, cloneBytes: 16 * 1024, cloneWatchMs: 10 });
  await assert.rejects(plugins.install({ type: 'git', url: 'https://example.com/huge.git' }), (error) => error.code === 'GIT_TOO_LARGE');
  assert.deepEqual(fs.existsSync(path.join(dir, '.staging')) ? fs.readdirSync(path.join(dir, '.staging')) : [], [], 'no staging folder is left');
  // A failed copy (not a plugin in the clone) leaves nothing either.
  const empty = folder(t, 'sm-empty-');
  write(path.join(empty, 'README.md'), 'not a plugin');
  const second = manager(t, { spawnImpl: fakeGit(empty) });
  await assert.rejects(second.plugins.install({ type: 'git', url: 'https://example.com/none.git' }), (error) => error.code === 'NOT_A_PLUGIN');
  assert.deepEqual(fs.readdirSync(path.join(second.dir, '.staging')), []);
  // A marketplace body is read as a stream and dropped past 1 MiB, and a large Content-Length is refused unread.
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(256 * 1024));
      if (pulled > 100) controller.close();
    },
  });
  await assert.rejects(boundedText({ headers: new Headers(), body: stream }, 1024 * 1024), (error) => error.code === 'MARKETPLACE_TOO_LARGE');
  assert.ok(pulled <= 6, `stopped early (${pulled} chunks)`);
  let read = false;
  const declared = { headers: new Headers({ 'content-length': String(50 * 1024 * 1024) }), body: { cancel: async () => {}, getReader: () => { read = true; } } };
  await assert.rejects(boundedText(declared, 1024 * 1024), (error) => error.code === 'MARKETPLACE_TOO_LARGE');
  assert.equal(read, false);
  const small = new Response('{"plugins":[]}');
  assert.equal(await boundedText(small, 1024), '{"plugins":[]}');
});

test('why a repository was not fetched, in words for a person', () => {
  const { gitProblem } = require('../lib/plugins.cjs');
  const progress = "Cloning into '/Users/you/Library/Application Support/scalemax-ide/plugins/.staging/521edc18'...\n";
  assert.equal(gitProblem(`${progress}fatal: could not read Username for 'https://github.com': terminal prompts disabled`), 'No repository was found at this address, or it is private. Check the address.');
  assert.equal(gitProblem(`${progress}fatal: unable to access 'https://x.example/': The requested URL returned error: 404`), 'No repository was found at this address, or it is private. Check the address.');
  assert.equal(gitProblem(`${progress}fatal: unable to access 'https://x.example/': Could not resolve host: x.example`), 'The address could not be reached. Check your connection and try again.');
  const other = gitProblem(`${progress}remote: Counting objects\nfatal: bad object at https://me:secret@x.example/`);
  assert.equal(other, 'Git could not fetch it: fatal: bad object at https://x.example/');
  assert.equal(gitProblem('', 128), 'Git could not fetch it: exit code 128');
});
