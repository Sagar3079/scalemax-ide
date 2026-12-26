// Windows: how commands, MCP servers and key names are written there (lib/commands.cjs,
// src/shortcuts.mjs). These run on every system; CI also runs the whole suite on Windows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { otherKeys, keyLabel } from '../src/shortcuts.mjs';

const require = createRequire(import.meta.url);
const { shellArgv, commandLine, platformEnvironment, windowsProgram, windowsKillTree } = require('../lib/commands.cjs');
const { endTree } = require('../lib/end-tree.cjs');

test('a command line goes to cmd.exe in quotes, spawned verbatim so its own quotes survive', () => {
  assert.deepEqual(shellArgv('echo "a b" & dir', { platform: 'win32' }), ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', '"echo "a b" & dir"']);
  assert.deepEqual(commandLine('dir', { platform: 'win32' }), { file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '"dir"'], windowsVerbatimArguments: true });
  assert.equal(commandLine('ls', { platform: 'darwin' }).windowsVerbatimArguments, false);
});

test('commands keep the variables Windows programs need, whatever case they are stored in', () => {
  const env = { SystemRoot: 'C:\\Windows', PATHEXT: '.COM;.EXE;.BAT;.CMD', userprofile: 'C:\\Users\\a', TEMP: 'C:\\Temp', API_TOKEN: 'secret' };
  assert.deepEqual(platformEnvironment({ platform: 'win32', env }), {
    SystemRoot: 'C:\\Windows', PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:\\Users\\a', TEMP: 'C:\\Temp',
  });
  assert.deepEqual(platformEnvironment({ platform: 'darwin', env }), {});
});

test('npx (a .cmd script) starts through cmd.exe with every argument quoted and escaped', () => {
  const env = { Path: 'C:\\nodejs;C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const exists = (file) => ['C:\\nodejs\\npx.cmd', 'C:\\nodejs\\node.exe'].includes(file);
  const npx = windowsProgram('npx', ['-y', '@scope/server', 'a&b', 'say "hi"'], { platform: 'win32', env, exists });
  assert.equal(npx.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(npx.windowsVerbatimArguments, true);
  assert.deepEqual(npx.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(npx.args[3], '"C:\\nodejs\\npx.cmd ^"-y^" ^"@scope/server^" ^"a^&b^" ^"say^ \\^"hi\\^"^""');
  // A real program runs directly, by its full path.
  assert.deepEqual(windowsProgram('node', ['x.js'], { platform: 'win32', env, exists }), { file: 'C:\\nodejs\\node.exe', args: ['x.js'], windowsVerbatimArguments: false });
  // Not found: left to spawn, which reports it. Elsewhere nothing changes.
  assert.deepEqual(windowsProgram('nope', [], { platform: 'win32', env, exists }), { file: 'nope', args: [], windowsVerbatimArguments: false });
  assert.deepEqual(windowsProgram('npx', ['-y'], { platform: 'darwin' }), { file: 'npx', args: ['-y'], windowsVerbatimArguments: false });
});

test('a shim in node_modules\\.bin is escaped twice, as it runs through cmd.exe again', () => {
  const env = { PATH: 'C:\\p\\node_modules\\.bin', PATHEXT: '.CMD' };
  const shim = windowsProgram('tool', ['a&b'], { platform: 'win32', env, exists: (file) => file === 'C:\\p\\node_modules\\.bin\\tool.cmd' });
  assert.equal(shim.args[3], '"C:\\p\\node_modules\\.bin\\tool.cmd ^^^"a^^^&b^^^""');
});

test('hints written with Mac keys read as Ctrl, Shift and Enter elsewhere', () => {
  assert.equal(otherKeys('Recent sessions (⌘⇧O)'), 'Recent sessions (Ctrl+Shift+O)');
  assert.equal(otherKeys('⌘S save · ⌘F find · ⌘/ comment'), 'Ctrl+S save · Ctrl+F find · Ctrl+/ comment');
  assert.equal(otherKeys('one line (⌘↩ commits)'), 'one line (Ctrl+Enter commits)');
  assert.equal(otherKeys('↩ open · ⇧↩ new line'), 'Enter open · Shift+Enter new line');
  assert.equal(otherKeys('No keys here.'), 'No keys here.');
  assert.equal(keyLabel({ mod: true, shift: true, key: 'O' }, { mac: false }), 'Ctrl+Shift+O');
});

test('stopping a command on Windows ends everything it started, through taskkill /T, and nothing ends the command beside it', async () => {
  const calls = [];
  const killers = [];
  const spawnImpl = (file, args, options) => { calls.push({ file, args, options }); killers.push(new EventEmitter()); return killers.at(-1); };
  let other = 0;
  const orElse = () => { other += 1; };
  const worked = windowsKillTree(4242, { spawnImpl, orElse });
  assert.deepEqual(calls, [{ file: 'C:\\Windows\\System32\\taskkill.exe', args: ['/pid', '4242', '/T', '/F'], options: { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 } }]);
  killers[0].emit('close', 0);
  assert.deepEqual([await worked, other], [true, 0]);
  // It could not: then the command itself is ended.
  const failed = windowsKillTree(4242, { spawnImpl, orElse });
  assert.equal(other, 0, 'not before it is known');
  killers[1].emit('close', 128);
  assert.deepEqual([await failed, other], [false, 1]);
  const missing = windowsKillTree(4242, { spawnImpl, orElse });
  killers[2].emit('error', new Error('ENOENT'));
  killers[2].emit('close', null);
  assert.deepEqual([await missing, other], [false, 2]);
  assert.equal(await windowsKillTree(7, { spawnImpl: () => { throw new Error('ENOENT'); }, orElse }), false);
  assert.equal(other, 3);
  // No process: nothing is started.
  assert.deepEqual([await windowsKillTree(undefined, { spawnImpl }), await windowsKillTree(0, { spawnImpl })], [false, false]);
  assert.equal(calls.length, 3);

  // The same for a command and for a background command of the model.
  const signals = [];
  const child = Object.assign(new EventEmitter(), { pid: 4242, kill: (signal) => signals.push(signal) });
  const ending = endTree(child, { platform: 'win32', spawnImpl });
  assert.deepEqual([calls.length, signals], [4, []]);
  killers[3].emit('close', 0);
  // (Then it looks for what slipped through.)
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(calls[4].file, /powershell\.exe$/);
  killers[4].emit('close', 0);
  await ending.done;
  assert.deepEqual(signals, []);
});

test('what a command started on Windows while it was being stopped ends too, and nothing else does', async () => {
  const calls = [];
  let time = 1000;
  const lists = [
    // number, parent, born: 71 and 72 slipped through. 80 is older (its parent's number was another's once), 81 is
    // later (the number is another's now), 82 is the app's own next command, 83 has nothing to do with it.
    ['71 60 1010', '72 61 1019', '80 61 400', '81 61 1900', `82 ${process.pid} 1012`, '83 9 1012', 'not a line', ''].join('\r\n'),
    // What 71 started in the meantime; 61 is not looked for any more.
    ['90 71 1105', '91 61 1105'].join('\r\n'),
    '',
  ];
  const spawnImpl = (file, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
    const kill = /taskkill/.test(file);
    calls.push(kill ? Number(args[1]) : 'list');
    setImmediate(() => {
      time += kill ? 20 : 80;
      if (kill) child.stdout.emit('data', Buffer.from(args[1] === '60' ? `ERFOLGREICH: PID 61 (PID 60).\r\nERFOLGREICH: PID 60 (PID ${process.pid}).\r\n` : `SUCCESS: PID ${args[1]} (child process of PID 60).`));
      else child.stdout.emit('data', Buffer.from(lists.shift()));
      child.emit('close', 0);
    });
    return child;
  };
  const now = () => time;
  assert.equal(await windowsKillTree(60, { spawnImpl, slipped: true, now }), true);
  assert.deepEqual(calls, [60, 'list', 71, 72, 'list', 90, 'list']);
  // Only where it is asked for; and a list that cannot be had ends nothing.
  calls.length = 0;
  assert.equal(await windowsKillTree(60, { spawnImpl, now }), true);
  assert.deepEqual(calls, [60]);
  lists.push('Get-CimInstance : Access denied');
  assert.equal(await windowsKillTree(60, { spawnImpl, slipped: true, now }), true);
  assert.deepEqual(calls, [60, 60, 'list']);
});
