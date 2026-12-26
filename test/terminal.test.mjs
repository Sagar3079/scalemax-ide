import test from 'node:test';
import assert from 'node:assert/strict';

// The Workspace Terminal panel (src/terminal.js) on a small stand-in page: echoed commands,
// output kept across runs, the result line, ↑ / ↓ history and Clear, for each chat and its folder.

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.id = '';
    this.value = '';
    this.disabled = false;
    this.scrollTop = 0;
    this.clientHeight = 100;
    this.ownText = '';
    const node = this;
    this.classList = {
      contains: (name) => node.className.split(/\s+/).includes(name),
      add: (name) => { if (!node.classList.contains(name)) node.className = `${node.className} ${name}`.trim(); },
      remove: (name) => { node.className = node.className.split(/\s+/).filter((item) => item && item !== name).join(' '); },
    };
  }
  get children() { return this.childNodes.filter((child) => child.tagName !== '#TEXT'); }
  get firstChild() { return this.childNodes[0] || null; }
  get textContent() { return this.tagName === '#TEXT' ? this.ownText : this.childNodes.map((child) => child.textContent).join('\n'); }
  set textContent(value) { this.childNodes = []; this.ownText = String(value); if (this.tagName !== '#TEXT') this.append(text(value)); }
  // 20px per line of text, as in the panel.
  get scrollHeight() { return this.textContent.split('\n').length * 20; }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  insertBefore(node, before) {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : -1;
    if (at < 0) this.childNodes.push(node); else this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node) {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    node.parentNode = null;
  }
  remove() { this.parentNode?.removeChild(this); }
  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    this.append(...nodes);
  }
  after(node) {
    const parent = this.parentNode;
    const next = parent.childNodes[parent.childNodes.indexOf(this) + 1] || null;
    parent.insertBefore(node, next);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  setSelectionRange(start, end) { this.selection = [start, end]; }
  focus() {}
  matches(selector) { return selector.startsWith('.') && this.classList.contains(selector.slice(1)); }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    for (const child of this.children) {
      if (child.matches(selector)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }
  // Runs the listeners; resolves after async ones (submit) have finished.
  async fire(type, init = {}) {
    const event = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, target: this, ...init };
    await Promise.all((this.listeners[type] || []).map((listener) => listener(event)));
    return event;
  }
}
function text(value) {
  const node = new Node('#text');
  node.ownText = String(value);
  return node;
}

const page = {};
function element(tag, id) {
  const node = new Node(tag);
  node.id = id;
  page[`#${id}`] = node;
  return node;
}
const form = element('form', 'terminal-form');
const input = element('input', 'terminal-command');
const run = element('button', 'terminal-run');
const cancel = element('button', 'terminal-cancel');
const output = element('pre', 'terminal-output');
form.append(input, run, cancel);

globalThis.window = globalThis;
globalThis.document = {
  querySelector: (selector) => page[selector] || null,
  createElement: (tag) => new Node(tag),
  createTextNode: (value) => text(value),
};

// The bridge answers with whatever the test puts next in `answers`.
const answers = [];
const commands = [];
const asked = [];
let hear = null;
window.scalemaxAPI = {
  workspace: {
    onOutput: (listener) => { hear = listener; },
    run: async ({ command, ...place }) => {
      commands.push(command);
      asked.push(place);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next || { ok: true, data: { stdout: '', stderr: '', exitCode: 0 } };
    },
    cancel: async () => ({ ok: true, data: false }),
  },
};

const terminal = await import('../src/terminal.js');
const app = { workspace: { root: '/work/app' }, currentTaskId: 'one', toasts: [], showToast(message) { this.toasts.push(message); } };
terminal.bindTerminal(app);

async function runCommand(command, answer) {
  if (answer) answers.push(answer);
  input.value = command;
  return form.fire('submit');
}
const runBlocks = () => output.querySelectorAll('.ws-term-run');
const key = (name, extra = {}) => input.fire('keydown', { key: name, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra });
const ok = (stdout, exitCode = 0, stderr = '') => ({ ok: true, data: { stdout, stderr, exitCode } });
const clearPanel = () => output.fire('keydown', { key: 'l', ctrlKey: true, metaKey: false, altKey: false });

test('the duration reads in ms, seconds or minutes', () => {
  assert.equal(terminal.formatDuration(320.4), '320 ms');
  assert.equal(terminal.formatDuration(1234), '1.2 s');
  assert.equal(terminal.formatDuration(59_940), '59.9 s');
  assert.equal(terminal.formatDuration(125_000), '2 min 5 s');
  assert.equal(terminal.formatDuration(-5), '0 ms');
});

test('history: ↑ steps back from the draft, ↓ forward and back to the draft', () => {
  const history = terminal.createHistory(3);
  assert.equal(history.previous('x'), null, 'nothing yet');
  for (const command of ['a', 'b', 'b', 'c', 'd']) history.push(command);
  assert.deepEqual(history.entries, ['b', 'c', 'd'], 'repeats once, capped');
  assert.equal(history.previous('draft'), 'd');
  assert.equal(history.previous(), 'c');
  assert.equal(history.previous(), 'b');
  assert.equal(history.previous(), null, 'oldest reached');
  assert.equal(history.next(), 'c');
  assert.equal(history.next(), 'd');
  assert.equal(history.next(), 'draft');
  assert.equal(history.next(), null);
});

test('each run is echoed, appended after the earlier ones and ends with its exit code and time', async () => {
  assert.ok(page['#terminal-clear'] || form.children.find((node) => node.id === 'terminal-clear'), 'Clear sits in the form');
  assert.deepEqual(form.children.map((node) => node.id), ['terminal-command', 'terminal-run', 'terminal-cancel', 'terminal-clear']);
  assert.equal(output.childNodes.length, 0, 'empty: the placeholder shows');
  await runCommand('npm test', ok('# tests 3\n# pass 3\n'));
  await runCommand('npm run lint', ok('', 1, 'src/a.js: missing semicolon\n'));
  assert.deepEqual(commands.slice(-2), ['npm test', 'npm run lint']);
  const [first, second] = runBlocks();
  assert.equal(first.querySelector('.ws-term-cmd').textContent, '$ \nnpm test');
  assert.equal(first.querySelector('.ws-term-out').textContent, '# tests 3\n# pass 3', 'one final line break dropped');
  assert.match(first.querySelector('.ws-term-result').textContent, /^Exit code 0 · \d+ ms$/);
  assert.ok(first.querySelector('.ws-term-result').classList.contains('is-ok'));
  assert.equal(second.querySelector('.ws-term-out'), null, 'no empty stdout block');
  assert.equal(second.querySelector('.ws-term-err').textContent, 'src/a.js: missing semicolon');
  assert.ok(second.querySelector('.ws-term-result').classList.contains('is-failed'));
  assert.equal(input.value, '', 'the input is ready for the next command');
  assert.equal(output.querySelector('.ws-term-status'), null, 'Running… is gone');
  assert.equal(run.disabled, false);
});

test('Run beside an empty field says what is missing, with the cursor in the field', async () => {
  const before = commands.length;
  let focused = 0;
  input.focus = () => { focused += 1; };
  await runCommand('   ');
  assert.equal(commands.length, before);
  assert.equal(app.toasts.pop(), 'Type a command first');
  assert.equal(focused, 1);
});

test('a stopped command, a refusal and a thrown error each end with their own line', async () => {
  await clearPanel();
  await runCommand('sleep 99', ok('', null));
  await runCommand('sleep 100', { ok: false, error: { code: 'COMMAND_CANCELLED', message: 'Command cancelled.' } });
  await runCommand('make', { ok: false, error: { code: 'COMMAND_FAILED', message: 'Unable to start the command: no shell' } });
  await runCommand('boom', new Error('Bridge gone'));
  const lines = runBlocks().map((block) => block.querySelector('.ws-term-result'));
  assert.match(lines[0].textContent, /^Stopped · /);
  assert.ok(lines[0].classList.contains('is-stopped'));
  assert.match(lines[1].textContent, /^Command cancelled\. · /);
  assert.ok(lines[1].classList.contains('is-stopped'));
  assert.match(lines[2].textContent, /^Unable to start the command: no shell · /);
  assert.ok(lines[2].classList.contains('is-failed'));
  assert.match(lines[3].textContent, /^Bridge gone · /);
  assert.deepEqual(app.toasts, [], 'failures show in the panel, not as toasts');
});

test('the panel follows the end while the reader is there, and leaves a reader who scrolled up', async () => {
  await clearPanel();
  await runCommand('seq 20', ok(Array.from({ length: 20 }, (_, i) => String(i + 1)).join('\n')));
  assert.equal(output.scrollTop, output.scrollHeight, 'at the end after the run');
  output.scrollTop = 0;
  await runCommand('seq 30', ok('…'));
  assert.equal(output.scrollTop, output.scrollHeight, 'a new command always goes to the end');
  // The reader scrolls up while a command runs: its result does not pull them down.
  let release;
  window.scalemaxAPI.workspace.run = () => new Promise((resolve) => { release = resolve; });
  input.value = 'npm test';
  const pending = form.fire('submit');
  assert.ok(output.querySelector('.ws-term-status'), 'Running… shows meanwhile');
  assert.equal(run.disabled, true);
  output.scrollTop = 0;
  release(ok('lots\nof\noutput'));
  await pending;
  assert.equal(output.scrollTop, 0, 'left where they were reading');
  window.scalemaxAPI.workspace.run = async ({ command, ...place }) => { commands.push(command); asked.push(place); return answers.shift() || ok(''); };
});

test('↑ and ↓ in the command field recall this chat\'s commands, keeping the draft', async () => {
  input.value = 'git sta';
  let event = await key('ArrowUp');
  assert.equal(event.defaultPrevented, true);
  assert.equal(input.value, 'npm test');
  await key('ArrowUp');
  assert.equal(input.value, 'seq 30');
  assert.deepEqual(input.selection, [6, 6], 'caret at the end');
  await key('ArrowDown');
  assert.equal(input.value, 'npm test');
  await key('ArrowDown');
  assert.equal(input.value, 'git sta', 'the draft comes back');
  event = await key('ArrowUp', { shiftKey: true });
  assert.equal(event.defaultPrevented, false, 'Shift+↑ selects text as usual');
  input.value = '';
});

test('Ctrl+L and Clear empty the panel but keep the history; a run under way still reports', async () => {
  await runCommand('echo hi', ok('hi'));
  assert.ok(runBlocks().length > 0);
  const event = await key('l', { ctrlKey: true });
  assert.equal(event.defaultPrevented, true);
  assert.equal(output.childNodes.length, 0, 'empty again: the placeholder shows');
  await key('ArrowUp');
  assert.equal(input.value, 'echo hi', 'history kept');
  input.value = '';
  // Clear while a command runs: the running block stays and gets its result.
  await runCommand('echo before', ok('before'));
  let release;
  window.scalemaxAPI.workspace.run = () => new Promise((resolve) => { release = resolve; });
  input.value = 'npm test';
  const pending = form.fire('submit');
  await form.children.find((node) => node.id === 'terminal-clear').fire('click');
  assert.equal(runBlocks().length, 1, 'only the running command is left');
  release(ok('done'));
  await pending;
  assert.equal(runBlocks()[0].querySelector('.ws-term-out').textContent, 'done');
  window.scalemaxAPI.workspace.run = async ({ command, ...place }) => { commands.push(command); asked.push(place); return answers.shift() || ok(''); };
});

test('each chat has its own runs and history, in its own folder', async () => {
  await clearPanel();
  await runCommand('npm start', ok('listening'));
  assert.deepEqual([asked.at(-1).folder, asked.at(-1).chat], ['/work/app', 'one']);
  // Another chat, also of the same folder.
  app.currentTaskId = 'two';
  terminal.showTerminal(app);
  assert.equal(output.childNodes.length, 0, 'it ran nothing yet');
  app.workspace.root = '/work/other';
  terminal.showTerminal(app);
  assert.equal(output.childNodes.length, 0, 'the other folder ran nothing yet');
  input.value = '';
  await key('ArrowUp');
  assert.equal(input.value, '', 'and has no history');
  await runCommand('cargo build', ok('Finished'));
  assert.deepEqual(runBlocks().map((block) => block.querySelector('.ws-term-cmd').textContent), ['$ \ncargo build']);
  assert.deepEqual([asked.at(-1).folder, asked.at(-1).chat], ['/work/other', 'two']);
  Object.assign(app, { currentTaskId: 'one' });
  app.workspace.root = '/work/app';
  terminal.showTerminal(app);
  assert.deepEqual(runBlocks().map((block) => block.querySelector('.ws-term-cmd').textContent), ['$ \nnpm start']);
  await key('ArrowUp');
  assert.equal(input.value, 'npm start');
  input.value = '';
});

test('a command goes on while another chat is on screen, and its output is there again; only its own Stop ends it', async () => {
  await clearPanel();
  const stops = [];
  let release;
  window.scalemaxAPI.workspace.cancel = async (input) => { stops.push(input); return { ok: true, data: true }; };
  const { run: runAtOnce } = window.scalemaxAPI.workspace;
  window.scalemaxAPI.workspace.run = (request) => { asked.push(request); return new Promise((resolve) => { release = resolve; }); };
  let changed = 0;
  app.folderChanged = () => { changed += 1; };
  input.value = 'npm run build';
  const pending = form.fire('submit');
  const { id } = asked.at(-1);
  assert.deepEqual(terminal.runningCommands(), [{ id, chat: 'one', folder: '/work/app' }]);
  input.value = 'half a comm';
  // Another chat: its own Terminal, and it can run something meanwhile.
  Object.assign(app, { currentTaskId: 'two', workspace: { root: '/work/other' } });
  terminal.showTerminal(app);
  assert.equal(input.value, '', 'what was being typed stays with its chat');
  assert.equal(run.disabled, false);
  assert.equal(output.querySelector('.is-running'), null);
  await cancel.fire('click');
  assert.deepEqual(stops, [], 'Stop here stops nothing of another chat');
  release({ ok: true, data: { stdout: 'built', stderr: '', exitCode: 0 } });
  await pending;
  assert.equal(changed, 0, 'the files of the chat on screen did not change');
  Object.assign(app, { currentTaskId: 'one', workspace: { root: '/work/app' } });
  terminal.showTerminal(app);
  assert.equal(input.value, 'half a comm');
  assert.equal(runBlocks().at(-1).querySelector('.ws-term-out').textContent, 'built');
  assert.deepEqual(terminal.runningCommands(), []);

  // Stopped by its own button: what it had printed stays, and the files are read again.
  input.value = 'npm run watch';
  const watched = form.fire('submit');
  await cancel.fire('click');
  assert.deepEqual(stops, [{ id: asked.at(-1).id }]);
  release({ ok: true, data: { stdout: 'watching', stderr: '', exitCode: null, ended: { code: 'COMMAND_CANCELLED', message: 'Command cancelled.' } } });
  await watched;
  assert.equal(runBlocks().at(-1).querySelector('.ws-term-out').textContent, 'watching');
  assert.match(runBlocks().at(-1).querySelector('.ws-term-result').textContent, /^Stopped · /);
  assert.equal(changed, 1);

  // Its chat is deleted.
  input.value = 'npm start';
  const last = form.fire('submit');
  terminal.stopTerminal('two');
  assert.equal(stops.length, 1);
  terminal.stopTerminal('one');
  assert.deepEqual(stops.at(-1), { id: asked.at(-1).id });
  release({ ok: false, error: { code: 'COMMAND_CANCELLED', message: 'Command cancelled.' } });
  await last;
  window.scalemaxAPI.workspace.run = runAtOnce;
  delete app.folderChanged;
});

test('a chat whose folder is gone runs nothing, and shows nothing of the folder before', async () => {
  const task = { id: 'one', messages: [{ role: 'user', text: 'x' }], folder: { name: 'app', path: '/work/app' } };
  Object.assign(app, { currentTask: () => task, missingFolders: new Set(['/work/app']), workspace: { root: '' } });
  terminal.showTerminal(app);
  assert.equal(output.childNodes.length, 0);
  assert.deepEqual([input.disabled, form.hidden, output.hidden], [true, true, true]);
  const before = commands.length;
  await runCommand('rm products.js');
  assert.equal(commands.length, before, 'not even when the form is sent all the same');
  Object.assign(app, { missingFolders: new Set(), workspace: { root: '/work/app' } });
  terminal.showTerminal(app);
  assert.deepEqual([input.disabled, form.hidden, output.hidden], [false, false, false]);
  input.value = '';
});

// A command under way: { id, end(answer), done }.
function start(command) {
  const { run: atOnce } = window.scalemaxAPI.workspace;
  const going = {};
  window.scalemaxAPI.workspace.run = (request) => new Promise((resolve) => { Object.assign(going, { id: request.id, end: resolve }); });
  input.value = command;
  going.done = form.fire('submit');
  window.scalemaxAPI.workspace.run = atOnce;
  return going;
}

test('what a command prints shows while it runs, in the order it came, and Enter meanwhile says to wait', async () => {
  await clearPanel();
  const server = start('npm start');
  hear({ id: 'another one', output: [['out', 'nothing of it']] });
  hear({ id: server.id, output: [['out', 'Starting']] });
  hear({ id: server.id, output: [['out', ' the shop\n'], ['err', 'old version\n'], ['out', 'http://localhost:3000\n']] });
  const parts = () => runBlocks()[0].children.filter((node) => /ws-term-(out|err|status|result)/.test(node.className)).map((node) => [node.className, node.childNodes.map((piece) => piece.ownText).join('')]);
  assert.deepEqual(parts(), [['ws-term-out', 'Starting the shop\n'], ['ws-term-err', 'old version\n'], ['ws-term-out', 'http://localhost:3000\n'], ['ws-term-status', 'Running…']]);
  input.value = 'ls';
  await form.fire('submit');
  assert.equal(app.toasts.pop(), 'Wait until this command ends, or press Stop.');
  assert.equal(input.value, 'ls');
  input.value = '';
  // It never stops printing: the oldest goes.
  for (let step = 0; step < 12; step += 1) hear({ id: server.id, output: [['out', String(step % 10).repeat(16_000)]] });
  assert.ok(runBlocks()[0].textContent.length < 50_000);
  assert.match(runBlocks()[0].querySelector('.ws-term-out').textContent, /1$/, 'the newest stays');
  // Short lines, and lines in turn on both: each is drawn on its own, so fewer of them stay.
  for (let step = 0; step < 12; step += 1) hear({ id: server.id, output: [['out', 'a\n'.repeat(900)]] });
  assert.ok(runBlocks()[0].textContent.split('\n').length < 6000);
  for (let step = 0; step < 6; step += 1) hear({ id: server.id, output: Array.from({ length: 500 }, (_, index) => [index % 2 ? 'err' : 'out', 'b\n']) });
  assert.ok(runBlocks()[0].children.length < 1010, `${runBlocks()[0].children.length} pieces`);
  server.end({ ok: true, data: { stdout: 'x', stderr: 'y', output: [['out', 'Starting the shop\n'], ['err', 'old version\n']], cut: true, exitCode: null, ended: { code: 'COMMAND_CANCELLED', message: '' } } });
  await server.done;
  assert.deepEqual(parts().map(([name, words]) => [name, words.replace(/ · .*/, '')]), [['ws-term-out', 'Starting the shop'], ['ws-term-err', 'old version'], ['ws-term-result is-stopped', 'Stopped']]);
  assert.match(runBlocks()[0].querySelector('.ws-term-note').textContent, /^Earlier output was removed/);
});

test('what a command left at work is said at its end, has a Stop beside Run, and counts until it is gone', async () => {
  await clearPanel();
  const stops = [];
  window.scalemaxAPI.workspace.cancel = async (request) => { stops.push(request.id); return { ok: true, data: true }; };
  const shown = () => runBlocks().map((block) => block.querySelector('.ws-term-result').textContent.replace(/\d+ ms/, 'n ms'));
  await runCommand('npm run dev > log &', { ok: true, data: { stdout: 'started', stderr: '', exitCode: 0, behind: true } });
  const server = asked.at(-1).id;
  assert.deepEqual(shown(), ['Exit code 0 · n ms · still running in the background']);
  assert.deepEqual([run.hidden, run.disabled, cancel.hidden], [false, false, false]);
  assert.deepEqual(terminal.runningCommands().map(({ id, chat }) => [id, chat]), [[server, 'one']]);
  // Another one beside it; Clear leaves what still runs.
  await runCommand('curl localhost', ok('hello'));
  await clearPanel();
  assert.equal(shown().length, 1);
  await cancel.fire('click');
  assert.deepEqual(stops, [server]);
  hear({ id: server, output: null });
  assert.deepEqual([shown(), cancel.hidden, terminal.runningCommands()], [['Exit code 0 · n ms'], true, []]);
  // Its chat is deleted.
  await runCommand('npm run dev > log &', { ok: true, data: { stdout: '', stderr: '', exitCode: 0, behind: true } });
  terminal.stopTerminal('one');
  assert.deepEqual(stops, [server, asked.at(-1).id]);
  hear({ id: asked.at(-1).id, output: null });
});

test('a running command stays in sight in its chat: when another folder was chosen, and when its folder went', async () => {
  const none = element('div', 'terminal-none');
  none.append(new Node('p'), new Node('button'));
  const line = () => [none.hidden, none.children[0].textContent, none.children[1].hidden];
  const task = { id: 'new', messages: [], folder: { name: 'shop-a', path: '/work/shop-a' } };
  Object.assign(app, { currentTaskId: 'new', currentTask: () => task, missingFolders: new Set(), workspace: { root: '/work/shop-a' } });
  terminal.showTerminal(app);
  const first = start('npm start');
  // Under the box the other folder is chosen.
  task.folder = { name: 'shop-b', path: '/work/shop-b' };
  app.workspace.root = '/work/shop-b';
  terminal.showTerminal(app);
  assert.deepEqual(line(), [false, 'A command is still running in shop-a.', true]);
  assert.deepEqual([output.hidden, form.hidden, cancel.hidden, runBlocks().length], [false, false, false, 1]);
  first.end(ok('listening'));
  await first.done;
  assert.deepEqual([line()[1], runBlocks()[0].querySelector('.ws-term-out').textContent, input.placeholder], ['This ran in shop-a.', 'listening', 'Run a command in shop-b']);
  // The next command runs in the folder of now, and the other one makes way.
  await runCommand('ls', ok('b.txt'));
  assert.deepEqual([commands.at(-1), asked.at(-1).folder, none.hidden], ['ls', '/work/shop-b', true]);
  assert.deepEqual(runBlocks().map((block) => block.querySelector('.ws-term-out').textContent), ['b.txt']);

  // The folder goes while a command runs: the line says so, and Stop is still there.
  task.messages = [{ role: 'user', text: 'x' }];
  const second = start('tail -f log');
  Object.assign(app, { missingFolders: new Set(['/work/shop-b']), workspace: { root: '' } });
  terminal.showTerminal(app);
  assert.deepEqual(line(), [false, 'The folder of this chat is no longer available.', false]);
  assert.deepEqual([output.hidden, form.hidden, input.hidden, cancel.hidden], [false, false, true, false]);
  // Another chat shows nothing of it, and it ends meanwhile.
  app.currentTaskId = 'one';
  Object.assign(app, { currentTask: () => null, tasks: [task], workspace: { root: '/work/app' } });
  terminal.showTerminal(app);
  assert.equal(output.querySelector('.is-running'), null);
  second.end(ok('last words'));
  await second.done;
  Object.assign(app, { currentTaskId: 'new', currentTask: () => task, workspace: { root: '' } });
  terminal.showTerminal(app);
  assert.equal(runBlocks().at(-1).querySelector('.ws-term-out').textContent, 'last words');
  assert.deepEqual([output.hidden, form.hidden], [false, true]);
  delete page['#terminal-none'];
  delete app.tasks;
  Object.assign(app, { currentTaskId: 'one', currentTask: () => null, missingFolders: new Set(), workspace: { root: '/work/app' } });
  terminal.showTerminal(app);
});

test('a chat keeps its last 100 runs and says when older output went', async () => {
  await clearPanel();
  for (let i = 0; i < 103; i += 1) await runCommand(`echo ${i}`, ok(String(i)));
  const blocks = runBlocks();
  assert.equal(blocks.length, 100);
  assert.equal(blocks[0].querySelector('.ws-term-out').textContent, '3', 'the oldest went first');
  const session = output.firstChild;
  assert.ok(session.firstChild.classList.contains('ws-term-note'));
  assert.match(session.firstChild.textContent, /Earlier output was removed/);
  // One huge run pushes out the rest but stays itself.
  await runCommand('cat big.log', ok('x'.repeat(1_200_000)));
  assert.equal(runBlocks().length, 1);
  assert.equal(runBlocks()[0].querySelector('.ws-term-out').textContent.length, 1_200_000);
});
