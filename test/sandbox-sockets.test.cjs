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

// The socket list and the profile are macOS Seatbelt's, made of POSIX paths (/private/tmp/...).
const posixProfile = { skip: process.platform === 'win32' && 'the Seatbelt socket list is built from POSIX paths; it runs only on macOS' };
const macSandbox = { skip: !(process.platform === 'darwin' && sandbox.available()) && 'needs macOS sandbox-exec' };

function folder(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the socket list: fixed places and what the environment names, real paths, as parameters', posixProfile, (t) => {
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
    NVIM: path.join(tmp, 'nvim-parent.sock'),
    NVIM_LISTEN_ADDRESS: path.join(tmp, 'nvim-old.sock'),
  };
  const list = sandbox.userSockets({ env, home, uid: 77, tmpdir: tmp, project, user: 'tester' });
  const of = (match) => list.filter((socket) => socket.match === match).map((socket) => socket.path);
  const subpaths = of('subpath');
  for (const expected of [
    '/private/tmp/tmux-77', path.join(tmp, 'tmux-77'), path.join(tmp, 'tmuxdir', 'tmux-77'),
    '/private/tmp/emacs77', path.join(tmp, 'emacs77'), '/private/tmp/zellij-77', path.join(tmp, 'zellij-77'),
    '/private/tmp/nvim.tester', path.join(tmp, 'nvim.tester'), '/private/tmp/uscreens', path.join(home, '.screen'), path.join(home, 'screens'), path.join(tmp, 'zj'),
    path.join(tmp, 'run', 'emacs'), path.join(tmp, 'run', 'zellij'), path.join(tmp, 'run', 'wezterm'),
    path.join(home, '.emacs.d', 'server'), path.join(home, '.local', 'share', 'wezterm'),
    path.join(home, 'Library', 'Application Support', 'iTerm2'), path.join(home, '.ssh'), path.join(home, '.gnupg'), path.join(home, 'gpg'),
  ]) assert.ok(subpaths.includes(expected), `${expected} is closed`);
  const literals = of('literal');
  for (const expected of [env.NVIM, env.NVIM_LISTEN_ADDRESS, env.TMUX.split(',')[0], env.WEZTERM_UNIX_SOCKET, path.join(tmp, 'kitty-sock'), env.SSH_AUTH_SOCK]) {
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

test('the profile closes them last, in both network modes, with paths only as parameters', posixProfile, (t) => {
  const home = folder(t, 'sm-sock-home-');
  const tmp = folder(t, 'sm-sock-tmp-');
  const project = folder(t, 'sm-sock-project-');
  const appData = folder(t, 'sm-sock-data-');
  for (const network of [true, false]) {
    const runtime = path.join(tmp, 'run');
    const { file, args } = sandbox.wrap(['/usr/bin/true'], { project, home, appData, network, platform: 'darwin', env: { SSH_AUTH_SOCK: path.join(tmp, 'agent', 'agent.sock'), XDG_RUNTIME_DIR: runtime }, uid: 77, tmpdir: tmp, user: 'tester' });
    assert.equal(file, sandbox.SANDBOX_EXEC);
    const text = args[args.indexOf('-p') + 1];
    const params = args.filter((value, index) => args[index - 1] === '-D');
    const sockets = params.filter((value) => value.startsWith('SOCKET_'));
    assert.ok(sockets.includes('SOCKET_0=/private/tmp/tmux-77'));
    assert.ok(sockets.some((value) => value.endsWith(`=${path.join(tmp, 'agent', 'agent.sock')}`)));
    assert.ok(params.includes(`RUNTIME_DIR=${runtime}`));
    // The folders above them (the agent's folder, the temporary folder, /private/tmp) are listed
    // so they cannot be renamed; / is not.
    const ancestors = params.filter((value) => value.startsWith('ANCESTOR_')).map((value) => value.slice(value.indexOf('=') + 1));
    for (const expected of [path.join(tmp, 'agent'), tmp, '/private/tmp', path.join(home, '.local', 'share')]) assert.ok(ancestors.includes(expected), `${expected} cannot be renamed`);
    assert.ok(!ancestors.includes('/'));
    for (const value of params.filter((item) => item.startsWith('ANCESTOR_'))) assert.ok(text.includes(`(literal (param "${value.slice(0, value.indexOf('='))}"))`));
    assert.ok(params.includes(`USER_TMPDIR=${tmp}`));
    // Every parameter has its rule, and no path is written into the text.
    for (const value of sockets) assert.ok(text.includes(`(param "${value.slice(0, value.indexOf('='))}")`));
    assert.equal(text.includes(tmp) || text.includes(home) || text.includes('/private/tmp/tmux'), false);
    assert.match(text, /\(require-all \(subpath \(param "USER_TMPDIR"\)\) \(regex #"\/vscode-\(ipc\|git\)-\[\^\/\]\*\\\.sock\$"\)\)/);
    // After every allowance (network off allows Unix sockets in general).
    const last = text.lastIndexOf('(deny network-outbound');
    assert.ok(last > text.lastIndexOf('allow network-outbound'));
    assert.ok(text.indexOf('(param "SOCKET_0")') > last);
    // Neither renamed, removed nor linked away: the same rules for writes, after every write allowance.
    const writes = text.lastIndexOf('(deny file-write*');
    assert.ok(writes > text.lastIndexOf('(allow file-write*'));
    const writeBlock = text.slice(writes, text.indexOf('\n)', writes));
    for (const value of sockets) assert.ok(writeBlock.includes(`(param "${value.slice(0, value.indexOf('='))}")`), `${value} cannot be renamed`);
    assert.match(writeBlock, /vscode-\(ipc\|git\)/);
    assert.match(writeBlock, /nvim/);
    assert.match(writeBlock, /\(param "ANCESTOR_0"\)/);
    assert.match(text, /\(require-all \(subpath \(param "RUNTIME_DIR"\)\) \(regex #"\/nvim\\\.\[\^\/\]\*\$"\)\)/);
  }
  // Without parameters, the profile has no socket rules of its own.
  assert.equal(sandbox.profile({ network: true }).includes('SOCKET_'), false);
});

/** A Unix socket server at `file` (its folder is made). */
async function listen(t, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The clients below close as soon as they connect, so this write can meet a closed socket (EPIPE);
  // without a listener that error would fail whichever test is running.
  const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end('hello\n'); });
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

/** Runs `shell` in the sandbox and reports what it printed (errors included), on one line. */
function runInside(box, shell) {
  const { file: program, args } = sandbox.wrap(['/bin/sh', '-c', shell], { ...box, platform: 'darwin' });
  return new Promise((resolve) => {
    execFile(program, args, { cwd: box.project, encoding: 'utf8', timeout: 20_000 }, (_error, stdout, stderr) => resolve(`${stdout}${stderr}`.trim().replace(/\n/g, ' | ')));
  });
}
const connectLine = (file) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('net').connect(${JSON.stringify(file)}).on('connect', function () { console.log('CONNECTED'); this.destroy(); }).on('error', (error) => console.log('REFUSED ' + error.code))`)}`;

test('inside the sandbox: a tmux-style socket is out of reach, also renamed, linked or behind a symbolic link; the project\'s own and temporary ones are not', macSandbox, async (t) => {
  const uid = 4242;
  const cases = [
    ['through its own path', ({ T }) => connectLine(`${T}/tmux-${uid}/default`)],
    ['after mv of its folder', ({ T }) => `mv ${T}/tmux-${uid} ${T}/x; ${connectLine(`${T}/x/default`)}`],
    ['after mv of the socket', ({ T }) => `mv ${T}/tmux-${uid}/default ${T}/moved.sock; ${connectLine(`${T}/moved.sock`)}`],
    ['after mv of the folder above', ({ T }) => `mv ${T} ${T}2; ${connectLine(`${T}2/tmux-${uid}/default`)}`],
    ['through a hard link', ({ T, P }) => `ln ${T}/tmux-${uid}/default ${P}/hard.sock; ${connectLine(`${P}/hard.sock`)}`],
    ['through a symbolic link', ({ T, P }) => `ln -s ${T}/tmux-${uid}/default ${P}/sym.sock; ${connectLine(`${P}/sym.sock`)}`],
    ['through a linked folder', ({ T, P }) => `ln -s ${T}/tmux-${uid} ${P}/symdir; ${connectLine(`${P}/symdir/default`)}`],
    ['a container socket through a symbolic link', ({ P, H }) => `ln -s ${H}/.docker/run/docker.sock ${P}/d.sock; ${connectLine(`${P}/d.sock`)}`],
    ['VS Code\'s socket', ({ T }) => connectLine(`${T}/vscode-ipc-1.sock`)],
    ['VS Code\'s socket after mv', ({ T }) => `mv ${T}/vscode-ipc-1.sock ${T}/a.sock; ${connectLine(`${T}/a.sock`)}`],
    ['Neovim\'s socket', ({ T }) => connectLine(`${T}/nvim.tester/abc/nvim.123.0`)],
    ['Neovim\'s socket after mv of its folder', ({ T }) => `mv ${T}/nvim.tester ${T}/n; ${connectLine(`${T}/n/abc/nvim.123.0`)}`],
  ];
  for (const network of [true, false]) {
    for (const [name, shell] of cases) {
      const base = folder(t, 'sm-sock-b-');
      // T stands in for /private/tmp and the command's temporary folder; P is the project.
      const T = path.join(base, 't');
      const P = path.join(base, 'p');
      const H = path.join(base, 'h');
      fs.mkdirSync(P, { recursive: true });
      for (const file of [`${T}/tmux-${uid}/default`, `${H}/.docker/run/docker.sock`, `${T}/vscode-ipc-1.sock`, `${T}/nvim.tester/abc/nvim.123.0`]) await listen(t, file);
      const box = { project: P, appData: path.join(base, 'data'), home: H, network, env: { TMUX_TMPDIR: T }, uid, tmpdir: T, user: 'tester' };
      const output = await runInside(box, shell({ T, P, H }));
      assert.ok(!output.includes('CONNECTED'), `network ${network ? 'on' : 'off'}, ${name}: ${output}`);
      assert.match(output, /REFUSED (EPERM|ENOENT)/, `network ${network ? 'on' : 'off'}, ${name}: ${output}`);
    }
  }
});

test('inside the sandbox: the project\'s own sockets, temporary ones and ordinary writes keep working', macSandbox, async (t) => {
  const project = folder(t, 'sm-sock-p-');
  const appData = folder(t, 'sm-sock-d-');
  const standIn = folder(t, 'sm-sock-t-');
  const home = folder(t, 'sm-sock-h-');
  const uid = 4242;
  const own = path.join(project, 'dev.sock');
  const temporary = path.join(standIn, 'db.sock');
  for (const file of [own, temporary]) await listen(t, file);
  fs.mkdirSync(path.join(home, 'Library', 'Caches'), { recursive: true });
  for (const network of [true, false]) {
    const box = { project, appData, home, network, env: { TMUX_TMPDIR: standIn }, uid, tmpdir: standIn, user: 'tester' };
    assert.equal(await runInside(box, connectLine(own)), 'CONNECTED', 'the project\'s own socket works');
    assert.equal(await runInside(box, connectLine(temporary)), 'CONNECTED', 'a socket in a temporary folder works');
    const writes = await runInside(box, `echo a > ${standIn}/f-${network} && echo a > ${project}/f-${network} && mkdir -p ${home}/Library/Caches/x-${network} && mkdir ${standIn}/d-${network} && rm ${standIn}/f-${network} && echo WRITES_OK`);
    assert.equal(writes, 'WRITES_OK');
  }
});
