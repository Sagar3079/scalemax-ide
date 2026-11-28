'use strict';
// The macOS sandbox closes the sockets of the user's terminal multiplexers, editors and agents
// (lib/sandbox.cjs userSockets), with the network on and off, and keeps the project's own sockets
// and those in the command's temporary folder working.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');
const sandbox = require('../lib/sandbox.cjs');

const macSandbox = { skip: !(process.platform === 'darwin' && sandbox.available()) && 'needs macOS sandbox-exec' };

function folder(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the socket list: fixed places and what the environment names, real paths, as parameters', (t) => {
  const home = folder(t, 'sm-sock-home-');
  const tmp = folder(t, 'sm-sock-tmp-');
  const project = folder(t, 'sm-sock-project-');
  const env = {
    TMUX_TMPDIR: path.join(tmp, 'tmuxdir'),
    TMUX: `${path.join(tmp, 'tmuxdir', 'tmux-77', 'work')},1234,0`,
    SCREENDIR: path.join(home, 'screens'),
    ZELLIJ_SOCKET_DIR: path.join(tmp, 'zj'),
    XDG_RUNTIME_DIR: path.join(tmp, 'run'),
    WEZTERM_UNIX_SOCKET: path.join(home, 'wez.sock'),
    KITTY_LISTEN_ON: `unix:${path.join(tmp, 'kitty-sock')}`,
    SSH_AUTH_SOCK: path.join(tmp, 'agent.sock'),
    GNUPGHOME: path.join(home, 'gpg'),
  };
  const list = sandbox.userSockets({ env, home, uid: 77, tmpdir: tmp, project });
  const of = (match) => list.filter((socket) => socket.match === match).map((socket) => socket.path);
  const subpaths = of('subpath');
  for (const expected of [
    '/private/tmp/tmux-77', path.join(tmp, 'tmux-77'), path.join(tmp, 'tmuxdir', 'tmux-77'),
    '/private/tmp/emacs77', path.join(tmp, 'emacs77'), '/private/tmp/zellij-77', path.join(tmp, 'zellij-77'),
    '/private/tmp/uscreens', path.join(home, '.screen'), path.join(home, 'screens'), path.join(tmp, 'zj'),
    path.join(tmp, 'run', 'emacs'), path.join(tmp, 'run', 'zellij'), path.join(tmp, 'run', 'wezterm'),
    path.join(home, '.emacs.d', 'server'), path.join(home, '.local', 'share', 'wezterm'),
    path.join(home, 'Library', 'Application Support', 'iTerm2'), path.join(home, '.ssh'), path.join(home, '.gnupg'), path.join(home, 'gpg'),
  ]) assert.ok(subpaths.includes(expected), `${expected} is closed`);
  const literals = of('literal');
  for (const expected of [env.TMUX.split(',')[0], env.WEZTERM_UNIX_SOCKET, path.join(tmp, 'kitty-sock'), env.SSH_AUTH_SOCK]) {
    assert.ok(literals.includes(expected), `${expected} is closed`);
  }
  // A link is followed to the real place (the rules match real paths).
  if (process.platform === 'darwin') assert.ok(sandbox.userSockets({ env: { TMUX_TMPDIR: '/tmp' }, home, uid: 5, tmpdir: tmp }).some((socket) => socket.path === '/private/tmp/tmux-5'));
  // Nothing that is or holds the project, the temporary folders or the home folder.
  const careless = sandbox.userSockets({ env: { SCREENDIR: tmp, ZELLIJ_SOCKET_DIR: path.dirname(project), SSH_AUTH_SOCK: '/', GNUPGHOME: home, TMUX: 'relative,1,0', KITTY_LISTEN_ON: 'tcp:localhost:1' }, home, uid: 77, tmpdir: tmp, project });
  for (const socket of careless) {
    for (const place of [tmp, project, home, '/private/tmp']) assert.ok(!(place === socket.path || place.startsWith(`${socket.path}/`)), `${socket.path} would close ${place}`);
  }
  assert.equal(new Set(list.map((socket) => `${socket.match}:${socket.path}`)).size, list.length, 'no duplicates');
});

test('the profile closes them last, in both network modes, with paths only as parameters', (t) => {
  const home = folder(t, 'sm-sock-home-');
  const tmp = folder(t, 'sm-sock-tmp-');
  const project = folder(t, 'sm-sock-project-');
  const appData = folder(t, 'sm-sock-data-');
  for (const network of [true, false]) {
    const { file, args } = sandbox.wrap(['/usr/bin/true'], { project, home, appData, network, platform: 'darwin', env: { SSH_AUTH_SOCK: path.join(tmp, 'agent.sock') }, uid: 77, tmpdir: tmp });
    assert.equal(file, sandbox.SANDBOX_EXEC);
    const text = args[args.indexOf('-p') + 1];
    const params = args.filter((value, index) => args[index - 1] === '-D');
    const sockets = params.filter((value) => value.startsWith('SOCKET_'));
    assert.ok(sockets.includes('SOCKET_0=/private/tmp/tmux-77'));
    assert.ok(sockets.some((value) => value.endsWith(`=${path.join(tmp, 'agent.sock')}`)));
    assert.ok(params.includes(`USER_TMPDIR=${tmp}`));
    // Every parameter has its rule, and no path is written into the text.
    for (const value of sockets) assert.ok(text.includes(`(param "${value.slice(0, value.indexOf('='))}")`));
    assert.equal(text.includes(tmp) || text.includes(home) || text.includes('/private/tmp/tmux'), false);
    assert.match(text, /\(require-all \(subpath \(param "USER_TMPDIR"\)\) \(regex #"\/vscode-\(ipc\|git\)-\[\^\/\]\*\\\.sock\$"\)\)/);
    // After every allowance (network off allows Unix sockets in general).
    const last = text.lastIndexOf('(deny network-outbound');
    assert.ok(last > text.lastIndexOf('allow network-outbound'));
    assert.ok(text.indexOf('(param "SOCKET_0")') > last);
  }
  // Without parameters, the profile has no socket rules of its own.
  assert.equal(sandbox.profile({ network: true }).includes('SOCKET_'), false);
});

/** A Unix socket server at `file` (its folder is made). */
async function listen(t, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const server = net.createServer((socket) => socket.end('hello\n'));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(file, resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
}
/** Connects to `file` from inside the sandbox: 'connected' or the error code. */
function connectInside({ project, appData, network, env, uid, tmpdir }, file) {
  const script = `require('net').connect(${JSON.stringify(file)}).on('connect', function () { console.log('connected'); this.destroy(); }).on('error', (error) => console.log(error.code))`;
  const { file: program, args } = sandbox.wrap([process.execPath, '-e', script], { project, appData, network, platform: 'darwin', env, uid, tmpdir });
  return new Promise((resolve) => {
    execFile(program, args, { cwd: project, encoding: 'utf8', timeout: 20_000 }, (_error, stdout) => resolve(String(stdout).trim()));
  });
}

test('inside the sandbox: a tmux-style socket is out of reach, the project\'s own and temporary ones are not', macSandbox, async (t) => {
  const project = folder(t, 'sm-sock-p-');
  const appData = folder(t, 'sm-sock-d-');
  // Stands in for /private/tmp: the "tmux folder" the profile closes is <stand-in>/tmux-<uid>.
  const standIn = folder(t, 'sm-sock-t-');
  const uid = 4242;
  const tmux = path.join(standIn, `tmux-${uid}`, 'default');
  const own = path.join(project, 'dev.sock');
  const temporary = path.join(standIn, 'db.sock');
  for (const file of [tmux, own, temporary]) await listen(t, file);
  const tmpdir = os.tmpdir();
  for (const network of [true, false]) {
    const box = { project, appData, network, env: { TMUX_TMPDIR: standIn }, uid, tmpdir };
    assert.equal(await connectInside(box, tmux), 'EPERM', `network ${network ? 'on' : 'off'}: the tmux socket is closed`);
    assert.equal(await connectInside(box, own), 'connected', 'the project\'s own socket works');
    assert.equal(await connectInside(box, temporary), 'connected', 'a socket in a temporary folder works');
  }
  // VS Code's CLI socket in the command's temporary folder is closed too.
  const vscode = path.join(standIn, 'vscode-ipc-0000.sock');
  await listen(t, vscode);
  assert.equal(await connectInside({ project, appData, network: true, env: {}, uid, tmpdir: standIn }, vscode), 'EPERM');
});
