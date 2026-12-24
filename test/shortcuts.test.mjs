import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { shortcutCommand, keyLabel, shortcutList, isCommand, COMMANDS, TAB_COMMANDS } from '../src/shortcuts.mjs';

const require = createRequire(import.meta.url);
const { buildMenuTemplate, MENU_COMMANDS } = require('../lib/app-branding.cjs');

const press = (key, extra = {}) => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...extra });
const cmd = (key, extra = {}) => press(key, { metaKey: true, ...extra });

test('⌘N, ⌘T, ⌘W, ⌘B, ⌘J, ⌘,, ⌘K, ⌘L and ⌘⇧O run their commands from anywhere, text fields included', () => {
  for (const typing of [false, true]) {
    assert.equal(shortcutCommand(cmd('n'), { typing }), 'new-task');
    assert.equal(shortcutCommand(cmd('t'), { typing }), 'new-task');
    assert.equal(shortcutCommand(cmd('w'), { typing }), 'close-tab');
    assert.equal(shortcutCommand(cmd('T', { shiftKey: true }), { typing }), 'reopen-tab');
    assert.equal(shortcutCommand(cmd('b'), { typing }), 'view:home');
    assert.equal(shortcutCommand(cmd('j'), { typing }), 'toggle-side');
    assert.equal(shortcutCommand(cmd(','), { typing }), 'preferences');
    assert.equal(shortcutCommand(cmd('k'), { typing }), 'search');
    assert.equal(shortcutCommand(cmd('l'), { typing }), 'focus-composer');
    assert.equal(shortcutCommand(cmd('.'), { typing }), 'toggle-plan', 'Build or Plan');
    assert.equal(shortcutCommand(cmd('O', { shiftKey: true }), { typing }), 'recent-sessions');
  }
  assert.equal(shortcutCommand(cmd('N')), 'new-task', 'Caps Lock does not matter');
});

test('⌘1–⌘9 go to the open chats, by the digit key too', () => {
  TAB_COMMANDS.forEach((command, index) => {
    assert.equal(shortcutCommand(cmd(String(index + 1), { code: `Digit${index + 1}` })), command);
  });
  assert.equal(TAB_COMMANDS.length, 9);
  // AZERTY types digits with Shift: the key is "&", the code says Digit1.
  assert.equal(shortcutCommand(cmd('&', { code: 'Digit1', shiftKey: true })), 'tab:1');
  assert.equal(shortcutCommand(cmd('0', { code: 'Digit0' })), '', 'that one is the normal size');
});

test('⌘F finds, and ⌘/ lists the shortcuts, except in the editor, where they stay CodeMirror\'s', () => {
  assert.equal(shortcutCommand(cmd('f')), 'find');
  assert.equal(shortcutCommand(cmd('f'), { typing: true }), 'find');
  assert.equal(shortcutCommand(cmd('f'), { typing: true, inEditor: true }), '');
  assert.equal(shortcutCommand(cmd('/')), 'shortcuts');
  assert.equal(shortcutCommand(cmd('/'), { typing: true, inEditor: true }), '');
});

test('⌘⇧] and ⌘⇧[ (and Ctrl+Tab) go round the open chats on every keyboard', () => {
  assert.equal(shortcutCommand(cmd('}', { shiftKey: true, code: 'BracketRight' })), 'next-task');
  assert.equal(shortcutCommand(cmd('{', { shiftKey: true, code: 'BracketLeft' })), 'previous-task');
  assert.equal(shortcutCommand(cmd(']')), '', 'without Shift it is the editor\'s indent');
  for (const mac of [true, false]) {
    assert.equal(shortcutCommand(press('Tab', { ctrlKey: true }), { mac, typing: true }), 'next-task');
    assert.equal(shortcutCommand(press('Tab', { ctrlKey: true, shiftKey: true }), { mac }), 'previous-task');
    assert.equal(shortcutCommand(press('Tab'), { mac }), '', 'Tab alone moves the focus');
  }
  assert.equal(shortcutCommand(cmd('Tab')), '', '⌘Tab is the system\'s');
});

test('"/" focuses the message box only while nothing is being typed', () => {
  assert.equal(shortcutCommand(press('/')), 'focus-composer');
  assert.equal(shortcutCommand(press('/'), { typing: true }), '');
  assert.equal(shortcutCommand(press('/', { altKey: true })), '');
  assert.equal(shortcutCommand(press('/', { isComposing: true })), '');
  assert.equal(shortcutCommand(press('k')), '', 'plain letters are text');
});

test('a Mac leaves Ctrl keys to text editing; Windows and Linux use Ctrl', () => {
  assert.equal(shortcutCommand(press('k', { ctrlKey: true }), { mac: true }), '', 'Ctrl+K deletes to the end of the line on a Mac');
  assert.equal(shortcutCommand(press('n', { ctrlKey: true }), { mac: true }), '');
  assert.equal(shortcutCommand(press('w', { ctrlKey: true }), { mac: true }), '');
  assert.equal(shortcutCommand(press('w', { ctrlKey: true }), { mac: false }), 'close-tab');
  assert.equal(shortcutCommand(cmd('k', { ctrlKey: true }), { mac: true }), '');
  assert.equal(shortcutCommand(press('k', { ctrlKey: true }), { mac: false }), 'search');
  assert.equal(shortcutCommand(cmd('k'), { mac: false }), '');
  assert.equal(shortcutCommand(cmd('n', { altKey: true })), '', 'Option changes the key');
  assert.equal(shortcutCommand(cmd('n', { shiftKey: true })), '');
  assert.equal(shortcutCommand(cmd('s')), '', '⌘S stays the Workspace\'s save');
  assert.equal(shortcutCommand(null), '');
});

test('keys are written for the platform', () => {
  assert.equal(keyLabel({ mod: true, key: 'K' }), '⌘K');
  assert.equal(keyLabel({ mod: true, shift: true, key: 'O' }), '⌘⇧O');
  assert.equal(keyLabel({ mod: true, shift: true, key: 'O' }, { mac: false }), 'Ctrl+Shift+O');
  const mac = shortcutList({ mac: true });
  const other = shortcutList({ mac: false });
  assert.deepEqual(mac.find((entry) => entry.label === 'New chat').keys, ['⌘T', '⌘N']);
  assert.deepEqual(mac.find((entry) => entry.label === 'Focus the message box').keys, ['⌘L', '/']);
  assert.deepEqual(other.find((entry) => entry.label === 'Search everything').keys, ['Ctrl+K']);
  assert.deepEqual(other.find((entry) => entry.label === 'Find in this chat').keys, ['Ctrl+F']);
  assert.deepEqual(mac.find((entry) => entry.label === 'Next tab').keys, ['⌘⇧]', '⌃Tab']);
  assert.deepEqual(other.find((entry) => entry.label === 'Previous tab').keys, ['Ctrl+Shift+[', 'Ctrl+Shift+Tab']);
  assert.deepEqual(other.find((entry) => entry.label === 'Full screen').keys, ['F11']);
  assert.ok(mac.some((entry) => entry.keys.includes('⌘1–⌘9')));
});

// The native menu shows the same keys and sends the same commands the window runs.
function eventFor(accelerator) {
  const parts = accelerator.split('+');
  const key = parts.at(-1);
  return cmd(key.length === 1 ? key.toLowerCase() : key, { shiftKey: parts.includes('Shift'), code: /^\d$/.test(key) ? `Digit${key}` : '' });
}

test('the menu\'s shortcuts are the window\'s: same commands, same keys', () => {
  // The menu has every command but the numbered tabs.
  assert.deepEqual([...MENU_COMMANDS].sort(), COMMANDS.filter((command) => !TAB_COMMANDS.includes(command)).sort());
  const items = [];
  const walk = (list) => list.forEach((item) => { if (item.id?.startsWith('command:')) items.push(item); if (Array.isArray(item.submenu)) walk(item.submenu); });
  walk(buildMenuTemplate({ platform: 'darwin' }));
  assert.equal(new Set(items.map((item) => item.id)).size, MENU_COMMANDS.size, 'every command has one menu item');
  const keyless = ['view:automation', 'view:add-ons', 'side:files', 'side:changes', 'side:terminal', 'side:usage'];
  for (const item of items) {
    const command = item.id.slice('command:'.length);
    assert.ok(isCommand(command), command);
    if (!item.accelerator) {
      assert.ok(keyless.includes(command), `${command} has a key`);
      continue;
    }
    assert.equal(shortcutCommand(eventFor(item.accelerator)), command, `${item.label} ${item.accelerator}`);
  }
  assert.equal(isCommand('reload'), false);
  assert.equal(isCommand('__proto__'), false);
});
