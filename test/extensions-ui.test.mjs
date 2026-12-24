import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { orderedScopes, SCOPE_TITLES } from '../src/skills-ui.js';
import { serverLine, hookLine, contentsSummary, pluginLine, focusSelectors, cssString } from '../src/plugins-ui.js';
import { mergeCommands } from '../src/slash-ui.js';

test('Add-ons > Skills: a group each place that has skills, in one order', () => {
  const scopes = [
    { scope: 'builtin', skills: [{ name: 'docx' }] },
    { scope: 'user', skills: [] },
    { scope: 'project', skills: [{ name: 'a' }] },
    { scope: 'plugin', skills: [{ name: 'p:b' }] },
  ];
  assert.deepEqual(orderedScopes(scopes).map((scope) => scope.scope), ['project', 'plugin', 'builtin'], 'an empty one has no head');
  assert.deepEqual(orderedScopes(undefined), []);
  for (const scope of ['project', 'user', 'plugin', 'builtin']) assert.ok(SCOPE_TITLES[scope], scope);
});

test('a plugin\'s row says what waits for a yes before what it does', () => {
  assert.deepEqual(pluginLine({ description: 'Runs the linter', hooks: { approved: true, list: [{}] } }), { text: 'Runs the linter', warn: false });
  assert.match(pluginLine({ description: 'x', hooks: { approved: false, list: [{}] } }).text, /hooks wait for your approval/);
  assert.match(pluginLine({ mcp: { approved: false, servers: [{}] } }).text, /MCP servers wait for your approval/);
  assert.deepEqual(pluginLine({ broken: 'no plugin.json' }), { text: 'This plugin cannot be read: no plugin.json', warn: true });
  assert.equal(pluginLine({ commands: [{}] }).text, '1 command');
});

test('Add-ons > Advanced, Plugins: what a plugin runs is shown as it is', () => {
  assert.equal(serverLine({ name: 'tools', transport: 'stdio', command: '/p/server', args: ['--port', '1'] }), 'tools: /p/server --port 1');
  assert.equal(serverLine({ name: 'tools', transport: 'stdio', command: 'node', args: ['s.js'], cwd: '/p', env: { NODE_OPTIONS: '--require /tmp/x.js' } }),
    'tools: node s.js · in /p · with NODE_OPTIONS=--require /tmp/x.js');
  assert.equal(serverLine({ name: 'remote', transport: 'http', url: 'https://mcp.example.com/' }), 'remote: https://mcp.example.com/');
  assert.equal(hookLine({ event: 'PreToolUse', matcher: 'workspace_write', command: './check.sh' }), 'PreToolUse · workspace_write: ./check.sh');
  assert.equal(hookLine({ event: 'Stop', matcher: '', command: 'say done' }), 'Stop: say done');
  assert.equal(contentsSummary({ commands: [{}, {}], skills: ['a'], hooks: { list: [{}] }, mcp: { servers: [] } }), '2 commands · 1 skill · 1 hook');
  assert.equal(contentsSummary({}), 'Nothing to offer yet');
});

test('the command menu keeps plugin commands and skills apart from the user\'s own', () => {
  const merged = mergeCommands([
    { name: 'acme:deploy', description: 'Deploy', source: 'plugin' },
    { name: 'release', description: 'Release notes', source: 'skill' },
    { name: 'mine', source: 'user' },
    { name: 'odd', source: 'elsewhere' },
  ]);
  const custom = merged.filter((command) => command.source !== 'built-in').map((command) => [command.name, command.source]);
  assert.deepEqual(custom, [['acme:deploy', 'plugin'], ['release', 'skill'], ['mine', 'user'], ['odd', 'user']]);
});

test('Skills and Plugins are in Add-ons, built without HTML strings or inline styles', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  for (const id of ['skills-prefs-panel', 'plugins-panel', 'plugins-add-folder', 'plugins-git-form', 'plugins-market-form', 'plugins-market']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  for (const file of ['skills-ui.js', 'plugins-ui.js']) {
    const source = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|\.style\./, file);
  }
  // Every hook and server is shown in the confirmation: nothing is approved unseen.
  assert.doesNotMatch(fs.readFileSync(new URL('../src/plugins-ui.js', import.meta.url), 'utf8'), /\.slice\(0, 12\)/);
});

// Final review F3 triage (Task 4): the Plugins panel lost the focus after every switch, Update or
// Allow. The control is found again by its data attributes, then another of the same plugin.
test('the Plugins panel gives the focus back to the same control after a redraw, or to its plugin', () => {
  assert.deepEqual(focusSelectors({ pluginAction: 'toggle', plugin: 'lint' }), ['[data-plugin-action="toggle"][data-plugin="lint"]', '[data-plugin-action][data-plugin="lint"]']);
  assert.deepEqual(focusSelectors({ marketAction: 'install', market: 'm1', plugin: 'x' }), [
    '[data-plugin="x"][data-market-action="install"][data-market="m1"]', '[data-plugin-action][data-plugin="x"]', '[data-market-action][data-market="m1"]',
  ]);
  // A name with a quote or a bracket stays one CSS string (F3 M8).
  assert.equal(cssString('a"b]c\\d'), '"a\\"b]c\\\\d"');
  assert.deepEqual(focusSelectors({}), []);
});
