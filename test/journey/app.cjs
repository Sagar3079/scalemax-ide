'use strict';
// Starts the real app (Electron, its own main process and window) on a throwaway profile and drives it
// from outside as a person does: through its page, with real mouse clicks and typed text
// (the DevTools protocol; Node's own WebSocket, no library).
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `profile`: its data folder; `folder`: what the folder dialog answers; `port`: the stand-in model. */
async function openApp({ profile, folder, port, size = '1280,800', args = [] }) {
  const executable = require(path.join(ROOT, 'build', 'dev-app.cjs')).launchExecutable({ log: () => {}, warn: () => {} });
  const env = { ...process.env, SCALEMAX_USER_DATA: profile, JOURNEY_MODEL_PORT: String(port), JOURNEY_FOLDER: folder };
  delete env.SCALEMAX_SMOKE;
  const child = spawn(executable, ['-r', path.join(__dirname, 'before-main.cjs'), '.', '--remote-debugging-port=0', `--window-size=${size}`, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const ended = new Promise((resolve) => child.once('exit', resolve));
  const devtools = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The app did not start:\n${output.slice(-3000)}`)), 60_000);
    const hear = (chunk) => {
      output += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`The app ended (${code}):\n${output.slice(-3000)}`)); });
  });
  const base = `http://${new URL(devtools).host}`;
  let socket = null;
  let id = 0;
  const waiting = new Map();
  const errors = [];
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    id += 1;
    // A page that is dead never answers: that is a failed check, not a journey without an end.
    const timer = setTimeout(() => reject(new Error(`${method}: the page does not answer`)), 60_000);
    waiting.set(id, (message) => { clearTimeout(timer); return message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
  /** Connects to the window's page; again after the page died and was loaded anew. */
  async function attach() {
    let target = null;
    for (let tries = 0; !target && tries < 200; tries += 1) {
      const list = await fetch(`${base}/json/list`).then((response) => response.json()).catch(() => []);
      target = list.find((item) => item.type === 'page' && item.url.includes('/src/index.html'));
      if (!target) await wait(100);
    }
    if (!target) throw new Error(`No window:\n${output.slice(-3000)}`);
    const own = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { own.onopen = resolve; own.onerror = () => reject(new Error('No connection to the window')); });
    own.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      } else if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
      }
    };
    own.onclose = () => {
      if (socket !== own) return;
      for (const done of waiting.values()) done({ error: { message: 'the window closed' } });
      waiting.clear();
    };
    socket = own;
    await send('Runtime.enable');
    await send('Page.enable');
  }
  /** attach(), until the page answers: right after a crash the dead one can still be on the list. */
  async function attachAgain() {
    for (let tries = 0; ; tries += 1) {
      const alive = await Promise.race([attach().then(() => true, () => false), wait(4000).then(() => false)]);
      if (alive) return;
      const dead = socket;
      socket = null;
      dead?.close();
      waiting.clear();
      if (tries >= 14) throw new Error(`The page did not come back:\n${output.slice(-1500)}`);
      await wait(500);
    }
  }
  await attach();

  /** The value of an expression in the page (a promise is waited for). */
  async function page(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(`${exceptionDetails.exception?.description || exceptionDetails.text}\nin ${expression.slice(0, 300)}`);
    return result.value;
  }
  /** Waits until the expression is true; `what` names it when it never is. */
  async function until(expression, what, ms = 20_000) {
    const end = Date.now() + ms;
    for (;;) {
      const value = await page(expression);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Waited ${ms / 1000} s in vain: ${what || expression}`);
      await wait(60);
    }
  }
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  // Where a person would press it: in view, at its middle, and nothing else on top.
  async function click(selector, { text = '' } = {}) {
    const find = text ? `[...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.textContent.trim().startsWith(${JSON.stringify(text)}) && node.getClientRects().length)` : q(selector);
    const name = `${selector}${text ? ` "${text}"` : ''}`;
    await until(`Boolean(${find} && !${find}.disabled && ${find}.getClientRects().length)`, `${name} to press`);
    // What still slides in is pressed where it comes to rest.
    await page(`(async () => {
      const place = () => { const box = ${find}?.getBoundingClientRect(); return box ? [box.x, box.y, box.width, box.height].join() : ''; };
      for (let before = '', same = 0, tries = 0; same < 2 && tries < 60; tries += 1) {
        const now = place();
        same = now === before ? same + 1 : 0;
        before = now;
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
    })()`);
    const spot = await page(`(() => {
      const node = ${find}; node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const box = node.getBoundingClientRect(); const x = box.x + box.width / 2; const y = box.y + box.height / 2;
      const top = document.elementFromPoint(x, y);
      return { x, y, hit: Boolean(top && (node.contains(top) || top.contains(node))), over: top ? top.id || top.className : 'nothing' };
    })()`);
    if (!spot.hit) throw new Error(`${name} lies under ${spot.over}`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.x, y: spot.y });
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
    await wait(30);
  }
  const KEYS = {
    Enter: ['Enter', 13, '\r'], Escape: ['Escape', 27], Tab: ['Tab', 9], '.': ['Period', 190], ',': ['Comma', 188], 1: ['Digit1', 49], 2: ['Digit2', 50],
    ...Object.fromEntries([...'bfkotw'].map((letter) => [letter, [`Key${letter.toUpperCase()}`, letter.toUpperCase().charCodeAt(0)]])),
  };
  /** A press of the right button at the middle of it. */
  async function rightClick(selector) {
    const { x, y } = await page(`(() => { const box = ${q(selector)}.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 });
    await wait(60);
  }
  /** What the mouse would press at the middle of it: true when that is the thing itself. */
  const reachable = (selector) => page(`(() => { const node = ${q(selector)}; const box = node.getBoundingClientRect(); const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return Boolean(top) && (node.contains(top) || top.contains(node)); })()`);
  /** Two presses of the mouse on it, `gap` ms apart, as a double click is. */
  async function doubleClick(selector, gap) {
    const { x, y } = await page(`(() => { const box = ${q(selector)}.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    for (const clickCount of [1, 2]) {
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
      if (clickCount === 1) await wait(gap);
    }
  }
  /** The window as if it were this wide and high; without a size as it is. */
  const resize = (width, height) => (width ? send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }) : send('Emulation.clearDeviceMetricsOverride'));
  async function press(key, { mod = false, shift = false } = {}) {
    const [code, windowsVirtualKeyCode, typed] = KEYS[key];
    const modifiers = (mod ? (process.platform === 'darwin' ? 4 : 2) : 0) + (shift ? 8 : 0);
    const event = { key, code, windowsVirtualKeyCode, modifiers, ...(typed && !mod ? { text: typed } : {}) };
    await send('Input.dispatchKeyEvent', { type: event.text ? 'keyDown' : 'rawKeyDown', ...event });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event, text: undefined });
    await wait(30);
  }
  async function type(selector, value) {
    await click(selector);
    await page(`${q(selector)}.select()`);
    await send('Input.insertText', { text: value });
  }
  /** Writes in the message box and sends it with Enter. */
  async function say(value) {
    await type('#chat-input', value);
    await press('Enter');
  }
  const read = (selector) => page(`(${q(selector)}?.innerText || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim()`);
  const shown = (selector) => page(`Boolean(${q(selector)}?.getClientRects().length)`);
  /** The saved chats, as main has them in its file. */
  const saved = () => page(`window.scalemaxAPI.store.get('tasks').then((value) => (typeof value === 'string' ? JSON.parse(value) : value))`);
  const picture = async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
  const ready = () => until("document.body?.dataset.appReady === 'true'", 'the app to be ready', 60_000);
  await ready();

  /** The page's process dies, as in a crash; resolves once the page after it is ready. */
  async function crash() {
    const old = socket;
    void send('Page.crash').catch(() => {});
    await wait(1500);
    socket = null;
    old.close();
    waiting.clear();
    await attachAgain();
    await ready();
  }
  /** Whether the app ends within `ms`. */
  const ends = (ms = 15_000) => Promise.race([ended.then(() => true), wait(ms).then(() => false)]);

  /** Closes it the way a person does; a question about leaving is answered with yes. */
  async function close() {
    void send('Page.close').catch(() => {});
    let gone = false;
    ended.then(() => { gone = true; });
    for (let tries = 0; !gone && tries < 100; tries += 1) await wait(100);
    if (!gone) child.kill('SIGKILL');
    return gone;
  }
  return { doubleClick, rightClick, reachable, resize, crash, ends, kill: (signal) => child.kill(signal), page, until, click, press, type, say, read, shown, saved, picture, send, close, errors, output: () => output };
}

module.exports = { openApp, wait };
