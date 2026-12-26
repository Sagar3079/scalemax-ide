'use strict';
// Whose folder a request of the window works in (lib/chat-folders.cjs): checked where the work is
// done, with real folders on disk and real commands.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createChatFolders } = require('../lib/chat-folders.cjs');
const { createFileFinder } = require('../lib/file-find.cjs');
const { createWorkspace } = require('../lib/workspace.cjs');

const said = { role: 'user', text: 'hi' };
const windows = process.platform === 'win32';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-own-')));
  const make = (name, files = {}) => {
    const folder = path.join(home, name);
    fs.mkdirSync(folder);
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), content);
    return folder;
  };
  const a = make('shop-a', { 'products.js': 'all' });
  const b = make('shop-b', { 'bread.txt': 'rye' });
  const gone = path.join(home, 'old-project');
  const folder = (value) => ({ name: path.basename(value), path: value });
  const chats = [
    { id: 'in-a', messages: [said], folder: folder(a) },
    { id: 'in-b', messages: [said], folder: folder(b) },
    { id: 'in-gone', messages: [said], folder: folder(gone) },
    { id: 'without', messages: [said] },
    { id: 'new', messages: [], folder: folder(a) },
  ];
  const known = new Set([a, b, gone]);
  const folders = createChatFolders({
    chats: () => chats,
    requireOpened: (value) => { if (!known.has(value)) throw Object.assign(new Error('not opened'), { code: 'FOLDER_NOT_OPENED' }); },
    createSession: () => createWorkspace({ approve: async () => true }),
    createFinder: (session) => createFileFinder({ getWorkspace: () => session }),
  });
  t.after(() => { folders.dispose(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, a, b, gone, chats, folders };
}

const code = (value) => (error) => error?.code === value;

test('a chat works in its own folder and in no other one, whatever the request names', async (t) => {
  const { a, b, folders } = setup(t);
  const own = await folders.session({ folder: a, chat: 'in-a' });
  assert.equal((await own.read('products.js')).content, 'all');
  await assert.rejects(folders.session({ folder: b, chat: 'in-a' }), (error) => error.code === 'OTHER_FOLDER' && /works in "shop-a"\. Nothing was done in "shop-b"/.test(error.message));
  // Not even a command gets that far.
  await assert.rejects(folders.run({ folder: a, chat: 'in-b', command: windows ? 'echo x> made.txt' : 'touch made.txt' }), code('OTHER_FOLDER'));
  assert.deepEqual(fs.readdirSync(a), ['products.js']);
});

test('a folder that is gone runs and lists nothing, and nothing happens in the one used before', async (t) => {
  const { a, gone, folders } = setup(t);
  await folders.session({ folder: a, chat: 'in-a' });
  const missing = (error) => error.code === 'FOLDER_MISSING' && /This chat's folder "old-project" is no longer available\./.test(error.message);
  await assert.rejects(folders.session({ folder: gone, chat: 'in-gone' }), missing);
  await assert.rejects(folders.run({ folder: gone, chat: 'in-gone', command: windows ? 'del products.js' : 'rm products.js' }), missing);
  assert.deepEqual(fs.readdirSync(a), ['products.js']);
});

test('a request says which folder and which chat; a chat without a folder has none', async (t) => {
  const { a, home, folders } = setup(t);
  for (const where of [undefined, null, {}, { chat: 'in-a' }, { folder: '', chat: 'in-a' }]) await assert.rejects(folders.session(where), code('NO_FOLDER'));
  await assert.rejects(folders.session({ folder: a }), code('INVALID_CHAT'));
  await assert.rejects(folders.session({ folder: 'shop-a', chat: 'in-a' }), code('INVALID_FOLDER'));
  await assert.rejects(folders.session({ folder: home, chat: 'new' }), code('FOLDER_NOT_OPENED'));
  await assert.rejects(folders.session({ folder: a, chat: 'without' }), code('NO_FOLDER'), 'not even the one that is open');
});

test('a chat without a message yet may still choose', async (t) => {
  const { b, folders } = setup(t);
  assert.equal((await folders.session({ folder: b, chat: 'new' })).current().path, b);
  assert.equal((await folders.session({ folder: b, chat: 'not-saved-yet' })).current().path, b);
});

test('a folder that was replaced is opened anew; one that went away says so', async (t) => {
  const { a, folders } = setup(t);
  const where = { folder: a, chat: 'in-a' };
  await folders.session(where);
  fs.renameSync(a, `${a}-before`);
  await assert.rejects(folders.session(where), code('FOLDER_MISSING'));
  fs.mkdirSync(a);
  fs.writeFileSync(path.join(a, 'second.txt'), '2');
  assert.deepEqual((await (await folders.session(where)).list('')).entries.map((entry) => entry.name), ['second.txt']);
});

test('a command goes on while other folders are looked at, and keeps what it printed when it is stopped', { skip: windows }, async (t) => {
  const { a, b, folders } = setup(t);
  const slow = folders.run({ id: 'one', folder: a, chat: 'in-a', command: 'echo first; sleep 0.6; echo second' });
  await assert.rejects(folders.run({ id: 'two', folder: a, chat: 'in-a', command: 'echo no' }), code('COMMAND_BUSY'));
  // Another chat is opened, looked at, and runs one of its own.
  await (await folders.session({ folder: b, chat: 'in-b' })).list('');
  assert.equal((await folders.run({ id: 'three', folder: b, chat: 'in-b', command: 'pwd' })).stdout.trim(), b);
  assert.deepEqual(await slow, { stdout: 'first\nsecond\n', stderr: '', output: [['out', 'first\nsecond\n']], exitCode: 0 });

  const stopped = folders.run({ id: 'four', folder: a, chat: 'in-a', command: 'echo printed; sleep 20' }, 7);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(folders.cancel({ id: 'nobody' }), false);
  assert.equal(folders.cancel({ chat: 'in-b' }), false);
  assert.equal(folders.cancel({}), false, 'a stop that names nothing stops nothing');
  assert.equal(folders.cancel({ id: 'four' }), true);
  const { stdout, exitCode, ended } = await stopped;
  assert.deepEqual([stdout, exitCode, ended.code], ['printed\n', null, 'COMMAND_CANCELLED']);

  // Its chat is deleted, or its window went away.
  const chat = folders.run({ id: 'five', folder: a, chat: 'in-a', command: 'sleep 20' }, 7);
  const other = folders.run({ id: 'six', folder: b, chat: 'in-b', command: 'sleep 20' }, 8);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(folders.cancel({ chat: 'in-a' }), true);
  assert.equal((await chat).ended.code, 'COMMAND_CANCELLED');
  assert.equal(folders.stopAll(7), 0, 'the window of the first one has none left');
  assert.equal(folders.stopAll(8), 1);
  await other;
  assert.equal(folders.running(), 0);

  // The folder is removed (a chat's separate copy).
  const last = folders.run({ id: 'seven', folder: a, chat: 'in-a', command: 'sleep 20' }, 7);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await folders.stopIn(b), 0);
  assert.equal(await folders.stopIn(a), 1);
  assert.equal(folders.running(), 0, 'it waits for the end of it');
  await last;
});

test('a command of the user has no time limit and may print as much as it likes; what it prints is told as it comes', { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  // The limit of the model's commands, and none for the same command in Terminal.
  const session = createWorkspace({ approve: async () => true, getPermission: () => 'ask' });
  t.after(() => session.dispose());
  await session.select(a);
  await assert.rejects(session.run({ command: 'sleep 1.6; echo by itself', timeoutMs: 1000 }), code('COMMAND_TIMEOUT'));
  assert.equal((await session.run({ command: 'sleep 1.6; echo by itself', timeoutMs: 1000, endless: true })).stdout, 'by itself\n');
  await assert.rejects(session.run({ command: 'yes chair | head -c 3000000' }), code('OUTPUT_LIMIT'));

  const heard = [];
  const running = folders.run({ id: 'shop', folder: a, chat: 'in-a', command: 'echo ready; sleep 0.5; echo oops >&2; sleep 0.3; echo done' }, 7, (output) => heard.push(structuredClone(output)));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(heard, [[['out', 'ready\n']]], 'told while it still runs');
  const { output, exitCode, cut } = await running;
  assert.deepEqual([output, exitCode, cut], [[['out', 'ready\n'], ['err', 'oops\n'], ['out', 'done\n']], 0, undefined], 'in the order it came');

  const lots = await folders.run({ id: 'lots', folder: a, chat: 'in-a', command: 'yes chair | head -c 3000000; echo the end' });
  const words = lots.output.map(([, text]) => text).join('');
  assert.deepEqual([lots.exitCode, lots.cut, lots.ended], [0, true, undefined]);
  assert.ok(words.startsWith('chair\nchair\n') && words.endsWith('chair\nthe end\n') && words.length <= 250_000, 'the end of it is kept');
  assert.ok(lots.stdout.length <= 1024 * 1024 + 65_536 && lots.stdout.endsWith('the end\n'));
  // Short lines: each one is drawn, so fewer characters of them are kept.
  const { output: [[, short]] } = await folders.run({ id: 'short', folder: a, chat: 'in-a', command: 'yes a | head -c 400000; echo the end' });
  assert.ok(short.split('\n').length <= 15_000 && short.split('\n').length > 5000 && short.endsWith('a\nthe end\n'), `${short.split('\n').length} lines`);
});

// (first: until what is kept of it is full, and the oldest has to go.)
for (const [how, command, first] of [['in lines', 'yes chair', 0], ['in turn on both', 'while :; do echo a; echo b >&2; done', 3000]]) {
test(`a command that prints without end, ${how}, does not keep the app from answering, and Stop ends it at once`, { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  let told = 0;
  const flood = folders.run({ id: 'flood', folder: a, chat: 'in-a', command }, 7, (output) => { told = Math.max(told, output.reduce((sum, [, text]) => sum + text.length, 0)); });
  await wait(first);
  // How late a timer comes: what every other request of the window would wait.
  let late = 0;
  for (let step = 0; step < 40; step += 1) {
    const at = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 25));
    late = Math.max(late, Date.now() - at - 25);
  }
  assert.ok(late < 400, `${late} ms`);
  assert.ok(told > 0 && told <= 20_000, `${told} characters at once`);
  const at = Date.now();
  folders.cancel({ id: 'flood' });
  const { ended, output } = await flood;
  assert.equal(ended.code, 'COMMAND_CANCELLED');
  assert.ok(Date.now() - at < 3000);
  assert.ok(output.length <= 2500, `${output.length} pieces to draw`);
});
}

test('a command that prints a word at a time costs no more once its oldest output has to go', async (t) => {
  const { a } = setup(t);
  const stream = () => Object.assign(new EventEmitter(), { rests: 0, pause() { this.rests += 1; }, resume() {}, destroy() {} });
  const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream() });
  const session = createWorkspace({ approve: async () => true, spawnImpl: () => child });
  await session.select(a);
  let last = '';
  const over = session.run({ command: 'npm run dev', endless: true, onOutput: (text) => { last = text; } });
  while (!child.stdout.listenerCount('data')) await wait(10);
  const word = Buffer.from('a\n');
  const say = (count) => {
    const at = Date.now();
    for (let step = 0; step < count; step += 1) child[step % 2 ? 'stderr' : 'stdout'].emit('data', word);
    return Date.now() - at;
  };
  say(540_000);
  const late = say(20_000);
  assert.ok(late < 1000, `${late} ms`);
  assert.ok(child.stdout.rests >= 1000, `${child.stdout.rests} rests, in which the app answers`);
  assert.equal(last, 'a\n');
  child.emit('close', 0);
  const { stdout, stderr } = await over;
  assert.ok(stdout.length >= 500_000 && stdout.length <= 1024 * 1024 && stderr.endsWith('a\na\n'));
});

// ---- What a command started ends with it ---------------------------------------------------------

const lives = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const node = (script) => `"${process.execPath}" -e "${script}"`;
// A program that starts another one in a process group of its own and says its number, as the runner of a
// project's scripts does. `tail`: what else it does; `end`: how it answers a request to end.
const runner = (tail = 'setInterval(()=>{},1000)', stdio = 'inherit') => node(`const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'${stdio}'});console.log('worker '+c.pid);${tail}`);
/** Runs `command` until it has said the number of its worker: { pid, over, news }. */
async function begin(t, folders, folder, command, { id = 'dev', chat = 'in-a' } = {}) {
  const news = [];
  let pid = 0;
  const over = folders.run({ id, folder, chat, command }, 7, (output) => {
    news.push(output);
    pid ||= Number(/worker (\d+)/.exec((output || []).map(([, text]) => text).join(''))?.[1] || 0);
  });
  over.catch(() => {});
  for (let tries = 0; !pid && tries < 200; tries += 1) await wait(50);
  assert.ok(pid && lives(pid), 'the worker runs');
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* it has ended */ } });
  return { pid, over, news };
}
const within = async (promise, ms, what) => {
  const at = Date.now();
  let timer;
  const result = await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} took more than ${ms} ms`)), ms); })]);
  clearTimeout(timer);
  return { result, ms: Date.now() - at };
};

test('Stop ends what a command started in a group of its own, and a runner may end it itself first', async (t) => {
  const { a, folders } = setup(t);
  const dev = await begin(t, folders, a, runner());
  folders.cancel({ id: 'dev' });
  assert.equal((await within(dev.over, 8000, 'the end')).result.ended.code, 'COMMAND_CANCELLED');
  assert.equal(lives(dev.pid), false, 'nothing is left once Terminal says "Stopped"');
  if (windows) return;
  // Asked, not killed: it says goodbye.
  const kind = await begin(t, folders, a, runner("process.on('SIGTERM',()=>{require('fs').writeFileSync('bye.txt','');c.kill('SIGKILL');process.exit(0)});setInterval(()=>{},1000)"));
  folders.cancel({ id: 'dev' });
  const { ms } = await within(kind.over, 8000, 'the end');
  assert.deepEqual([lives(kind.pid), fs.existsSync(path.join(a, 'bye.txt'))], [false, true]);
  assert.ok(ms < 1400, `it does not wait for longer than it takes: ${ms} ms`);
});

test('closing the app right after a Stop still ends a command that does not listen; a second Stop does at once', { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  const deaf = "for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>{});setInterval(()=>{},1000)";
  const first = await begin(t, folders, a, runner(deaf));
  folders.cancel({ id: 'dev' });
  await wait(100);
  assert.ok(lives(first.pid), 'it has a moment');
  folders.cancel({ id: 'dev' });
  assert.ok((await within(first.over, 1300, 'a second Stop')).result.ended);
  assert.equal(lives(first.pid), false);
  // The window closes, then the app: no second Stop, so a server has the time to clean up; and the app waits for it.
  const last = await begin(t, folders, a, runner("process.on('SIGTERM',()=>setTimeout(()=>{require('fs').writeFileSync('clean.txt','');process.exit(0)},600));setInterval(()=>{},1000)"));
  folders.stopAll(7);
  await within(folders.dispose(), 3400, 'the end of all');
  assert.deepEqual([lives(last.pid), fs.existsSync(path.join(a, 'clean.txt')), folders.running()], [false, true, 0]);
});

test('Stop and the time limit end a run also when a program that went off on its own holds its output', { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  const daemon = runner('c.unref()');
  const dev = await begin(t, folders, a, daemon);
  await wait(300);
  assert.equal(folders.running(), 1);
  folders.cancel({ id: 'dev' });
  assert.equal((await within(dev.over, 3400, 'the end')).result.ended.code, 'COMMAND_CANCELLED');
  assert.equal((await folders.run({ folder: a, chat: 'in-a', command: 'echo again' })).stdout, 'again\n', 'the Terminal of the chat works on');
  // The model's commands go the same way.
  const session = createWorkspace({ approve: async () => true, getPermission: () => 'ask' });
  t.after(() => session.dispose());
  await session.select(a);
  let pid = 0;
  await within(assert.rejects(session.run({ command: daemon, timeoutMs: 1000 }), (error) => { pid = Number(/worker (\d+)/.exec(error.stdout)[1]); return error.code === 'COMMAND_TIMEOUT'; }), 5000, 'the time limit');
  process.kill(pid, 'SIGKILL');
  assert.equal((await session.run({ command: 'echo next' })).stdout, 'next\n');
});

test('what a command leaves at work in the background is known, does not hold the next one, and ends with a Stop, its chat and the app', { skip: windows }, async (t) => {
  const { a, folders } = setup(t);
  const server = async (id) => {
    const news = [];
    const result = await folders.run({ id, folder: a, chat: 'in-a', command: 'sleep 60 > server.log 2>&1 & echo worker $!' }, 7, (output) => news.push(output));
    return { ...result, news, pid: Number(/worker (\d+)/.exec(result.stdout)[1]) };
  };
  const first = await server('first');
  assert.deepEqual([first.exitCode, first.behind, lives(first.pid), folders.running()], [0, true, true, 1]);
  const next = await folders.run({ id: 'next', folder: a, chat: 'in-a', command: 'echo beside it' });
  assert.deepEqual([next.stdout, next.behind], ['beside it\n', undefined]);
  assert.equal(folders.cancel({ id: 'first' }), true);
  for (let tries = 0; folders.running() && tries < 60; tries += 1) await wait(50);
  assert.deepEqual([lives(first.pid), first.news.at(-1), folders.running()], [false, null, 0], 'the window hears of its end');
  // It ends by itself.
  const short = [];
  assert.equal((await folders.run({ id: 'short', folder: a, chat: 'in-a', command: 'sleep 1 > /dev/null 2>&1 & echo started' }, 7, (output) => short.push(output))).behind, true);
  for (let tries = 0; short.at(-1) !== null && tries < 60; tries += 1) await wait(50);
  assert.equal(folders.running(), 0);
  // Its chat is deleted; the app is closed.
  const second = await server('second');
  assert.equal(folders.cancel({ chat: 'in-a' }), true);
  const third = await server('third');
  await within(folders.dispose(), 3400, 'the end of all');
  assert.deepEqual([lives(second.pid), lives(third.pid)], [false, false]);
});

test('a command that still waits for the first moments of the app is stopped before it starts', async (t) => {
  const { a } = setup(t);
  let ready;
  const folders = createChatFolders({
    chats: () => [], requireOpened: () => {}, createSession: () => createWorkspace({ approve: async () => true }), ready: new Promise((resolve) => { ready = resolve; }),
  });
  const over = folders.run({ id: 'early', folder: a, chat: 'new', command: 'echo ran > ran.txt' }, 7);
  over.catch(() => {});
  assert.equal(folders.cancel({ chat: 'new' }), true);
  const second = folders.run({ id: 'waits', folder: a, chat: 'other', command: 'echo ran > waited.txt' }, 7);
  await wait(500);
  assert.equal(fs.existsSync(path.join(a, 'waited.txt')), false, 'none starts before');
  ready();
  await assert.rejects(over, code('COMMAND_CANCELLED'));
  assert.equal((await second).exitCode, 0);
  assert.deepEqual([fs.existsSync(path.join(a, 'ran.txt')), fs.existsSync(path.join(a, 'waited.txt'))], [false, true]);
  assert.equal(folders.running(), 0);
  // main.js gives it the login shell's PATH to wait for, and does not wait for it anywhere before.
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /createChatFolders\(\{[^]*?ready: shellPathReady,\n\}\);/);
  // A separate copy goes only once what runs in it has ended.
  assert.match(main, /await chatFolders\.stopIn\(folder\);[^]*?return gitFlow\.removeWorktree\(/);
  assert.match(main, /'workspace:run', wrap\(\n {2}\(event, request\) => chatFolders\.run\(/);
});

test('a folder of 1,300 entries: folders first, then names in order, the count, and a search in all of them', async (t) => {
  const { a, folders } = setup(t);
  for (let index = 0; index < 1300; index += 1) fs.writeFileSync(path.join(a, `file-${String(index).padStart(4, '0')}.js`), '');
  fs.mkdirSync(path.join(a, 'zoo'));
  fs.writeFileSync(path.join(a, 'zoo', 'file-1299-copy.js'), '');
  const where = { folder: a, chat: 'in-a' };
  const listing = await (await folders.session(where)).list('');
  assert.equal(listing.entries.length, 1000);
  assert.equal(listing.total, 1302);
  assert.deepEqual(listing.entries.slice(0, 3).map((entry) => entry.name), ['zoo', 'file-0000.js', 'file-0001.js']);
  assert.equal(listing.entries.at(-1).name, 'file-0998.js');
  const finder = await folders.finder(where);
  assert.deepEqual((await finder.search('FILE-1299')).entries, [
    { path: 'file-1299.js', name: 'file-1299.js', type: 'file' }, { path: 'zoo/file-1299-copy.js', name: 'file-1299-copy.js', type: 'file' },
  ]);
  assert.deepEqual((await finder.find('file-1299')).files, ['file-1299.js', 'zoo/file-1299-copy.js']);
  const many = await finder.search('file');
  assert.deepEqual([many.entries.length, many.total, many.complete], [500, 1301, true]);
  assert.deepEqual((await finder.search('zo')).entries, [{ path: 'zoo', name: 'zoo', type: 'directory' }]);
});
