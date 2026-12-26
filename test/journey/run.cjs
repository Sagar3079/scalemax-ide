'use strict';
// The app as one, from the first start to an update from an old version: the real app and the real
// main process, driven from outside (test/journey/app.cjs), with a stand-in model that writes slowly
// (test/journey/model.cjs). Not part of `npm test`, since it needs a screen:
//
//   node test/journey/run.cjs [--pictures <folder>]      (Linux without a screen: xvfb-run -a …)
//
// Prints one line a check and ends with 1 when one failed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { startModel } = require('./model.cjs');
const { openApp, wait } = require('./app.cjs');

const at = process.argv.indexOf('--pictures');
const PICTURES = at > 0 ? path.resolve(process.argv[at + 1]) : '';
const HOME = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'scalemax-journey-')));
const FOLDER = path.join(HOME, 'my-shop');
fs.mkdirSync(FOLDER);
fs.writeFileSync(path.join(FOLDER, 'products.js'), 'const all = load();\nrender(all);\n');
fs.writeFileSync(path.join(FOLDER, 'prices.txt'), 'chair 40\n');

const checks = [];
let app = null;
async function check(name, run) {
  const start = Date.now();
  try {
    await run();
    checks.push([name, true]);
    console.log(`ok    ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  } catch (error) {
    checks.push([name, false]);
    console.log(`FAIL  ${name}\n      ${String(error.message).split('\n').slice(0, 12).join('\n      ')}`);
    if (PICTURES && app) await shoot(`failed-${checks.length}`).catch(() => {});
  }
}
async function shoot(name) {
  if (!PICTURES) return;
  fs.mkdirSync(PICTURES, { recursive: true });
  fs.writeFileSync(path.join(PICTURES, `${name}.png`), await app.picture());
}
const content = (message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content));

const WORKING = 'Boolean(document.querySelector("#cancel-btn")?.getClientRects().length)';
const IDLE = `!${WORKING}`;
const LAST = '[...document.querySelectorAll("#chat-messages .chat-bubble.assistant")].at(-1)';
const price = async () => Number((/\$([\d.]+)/.exec(await app.read('#price-meter')) || [])[1] || 0);

async function journey(model) {
  const profile = path.join(HOME, 'profile');
  const open = () => openApp({ profile, folder: FOLDER, port: model.port });
  const chat = () => model.requests.filter((request) => !request.summary);
  app = await open();

  await check('first start: no key, one clear next step', async () => {
    assert.equal(await app.read('#model-button-name'), 'No model connected');
    assert.equal(await app.read('#connect-ways'), 'Ways to connect ScaleMax key Starts with sm_live_ Paste a key Your own endpoint Address, key and model ID Set up');
    assert.equal(await app.read('#chat-recent'), 'Recent chats No chats yet');
    assert.deepEqual([await app.shown('#model-picker-open'), await app.shown('#send-btn'), await app.shown('#tray-balance')], [true, false, false], '"Connect a model" in the place of Send, and no balance');
    assert.equal(await app.page('document.activeElement.id'), 'chat-input', 'one can type at once');
    await shoot('01-first-start');
    // What is written before there is a model is kept; Enter names the next step.
    await app.say('Hello before a key');
    assert.equal(await app.read('#connect-model-notice'), 'Connect a model to start');
    await app.click('#connect-endpoint');
    await app.until('document.activeElement.id === "provider-base-url" && document.querySelector("#provider-kind").value === "custom"', 'the form of an own endpoint');
    await app.click('#tabs .tab-open');
    assert.equal(await app.page('document.querySelector("#chat-input").value'), 'Hello before a key');
    await app.type('#chat-input', ' ');
  });

  await check('connect: a pasted key and Save are enough', async () => {
    await app.click('#model-picker-open');
    await app.until('document.activeElement.id === "provider-api-key" && document.querySelector("#provider-kind").value === "scalemax"', 'the key field');
    await app.type('#provider-api-key', 'sm_live_journey_not_a_real_key');
    await app.click('#provider-save');
    await app.until('window.scalemaxAPI.provider.get().then((state) => (state.data || state).configured === true)', 'the key to be saved');
    await app.until('document.querySelector("#model-button-name").textContent.includes("GPT-6.3 Astra")', 'the first model chosen');
    await shoot('02-connected');
    await app.click('#toast button', { text: 'Start a chat' });
    await app.until('Boolean(document.querySelector("#view-chat.active"))', 'the chat');
  });

  await check('new chat: choose the folder, and the message box is ready', async () => {
    assert.equal(await app.read('#folder-chip'), 'Choose a folder');
    // Send says what is missing. The first folder of all takes one press: a menu would have nothing else in it.
    await app.type('#chat-input', 'Hello');
    await app.click('#send-btn');
    await app.until('/Choose a folder first\\./.test(document.querySelector("#toast").innerText)', 'the reason');
    await app.type('#chat-input', ' ');
    await app.click('#folder-chip');
    await app.until('document.querySelector("#folder-chip-label").textContent === "my-shop"', 'the folder under the box');
    await app.until('document.querySelector("#tray-balance").innerText.replace(/\\s+/g, " ") === "Balance $12.40"', 'the balance beside it');
    assert.equal(await app.read('#permission-label'), 'Build');
    await shoot('03-new-chat');
  });

  await check('Build asks before it changes a file, and the change is there after Allow', async () => {
    await app.say('Add a search box to the products page');
    await app.until('document.querySelector("#tool-approval-dialog").open', 'the question about the change');
    assert.match(await app.read('#tool-approval-dialog'), /products\.js/);
    assert.match(fs.readFileSync(path.join(FOLDER, 'products.js'), 'utf8'), /render\(all\);/, 'nothing changed yet');
    await shoot('04-approval');
    await app.click('#approval-once');
    await app.until(`${IDLE} && /filters the list/.test(${LAST}?.innerText || '')`, 'the answer');
    assert.match(fs.readFileSync(path.join(FOLDER, 'products.js'), 'utf8'), /all\.filter\(matches\)/);
    assert.match(await app.page(`${LAST}.innerText`), /products\.js/, 'the changed file under the answer');
    await shoot('05-finished');
  });

  await check('the first request is small, and the chat starts the same in every request', async () => {
    const [first, ...rest] = chat();
    const size = JSON.stringify([first.body.messages, first.body.tools]).length / 4;
    assert.ok(size <= 2800, `${Math.round(size)} tokens`);
    console.log(`      the first request: ${Math.round(size)} tokens`);
    assert.equal(first.body.tools.at(-1).function.name, 'use_addon');
    assert.ok(first.body.prompt_cache_key);
    for (const { body } of rest) {
      assert.equal(content(body.messages[0]), content(first.body.messages[0]), 'the same system text');
      assert.equal(content(body.messages[1]), content(first.body.messages[1]), 'the same first message');
      assert.deepEqual(body.tools, first.body.tools);
      assert.equal(body.prompt_cache_key, first.body.prompt_cache_key);
    }
  });

  await check('while it writes: speed, context and the official price move, and the price never falls', async () => {
    await app.say('Now tell me a long story');
    await app.until(WORKING, 'the reply to start');
    const seen = [];
    await app.until(`/tokens\\/s/.test(document.querySelector('#chat-meter-figures').innerText)`, 'the speed');
    for (let step = 0; step < 14; step += 1) {
      seen.push([await app.read('#chat-meter-figures'), await app.read('#context-meter'), await price()]);
      await wait(250);
    }
    assert.ok(new Set(seen.map((item) => item[0])).size > 1 || /\d/.test(seen[0][0]), 'a speed');
    assert.match(seen.at(-1)[1], /^[\d.]+k? of 400k context$/);
    const prices = seen.map((item) => item[2]);
    assert.ok(prices.at(-1) > 0, `a price: ${prices}`);
    prices.reduce((before, now) => { assert.ok(now >= before, `the price fell: ${prices}`); return now; });
  });

  await check('a message written meanwhile waits, can be edited, and goes when the reply ends', async () => {
    assert.equal(await app.page(WORKING), true, 'still writing');
    await app.say('and make it shorter');
    await app.until('document.querySelectorAll("#queue-tray .queue-row").length === 1', 'the waiting message');
    assert.match(await app.read('#queue-tray'), /^Waiting and make it shorter/);
    await shoot('06-working');
    await app.click('#queue-tray button[aria-label^="Edit"]');
    await app.until('document.querySelector("#chat-input").value === "and make it shorter"', 'the words back in the box');
    await app.press('Enter');
    await app.until('document.querySelectorAll("#queue-tray .queue-row").length === 1', 'it to wait again');
    await app.until('/Shorter now\\./.test(document.querySelector("#chat-messages").innerText)', 'the answer to it', 40_000);
    assert.equal(await app.shown('#queue-tray'), false);
    assert.equal(chat().filter(({ body }) => content(body.messages.at(-1)).includes('and make it shorter')).length, 1, 'sent once');
  });

  await check('Stop keeps what was written, and a waiting message stays as "Not sent"', async () => {
    await app.say('Again: tell me a long story');
    await app.until(`${WORKING} && /word12/.test(${LAST}?.innerText || document.querySelector('#chat-messages').innerText)`, 'some words');
    await app.say('and make it shorter, please');
    await app.until('document.querySelectorAll("#queue-tray .queue-row").length === 1', 'the waiting message');
    const before = model.state.aborted;
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
    await app.until('/^Not sent/.test(document.querySelector("#queue-tray").innerText.trim())', 'the waiting message to be kept');
    assert.ok(model.state.aborted > before, 'the request itself was cut off');
    const last = (await app.saved()).flatMap((task) => task.messages).filter((message) => message.role === 'assistant' && message.interrupted).at(-1);
    assert.equal(last.interrupted, 'stopped');
    assert.match(last.text, /word12/);
    await app.click('#queue-tray button', { text: 'Send' });
    await app.until(`${IDLE} && document.querySelectorAll("#queue-tray .queue-row").length === 0`, 'the message to go', 20_000);
  });

  await check('Plan reads and answers, and changes nothing', async () => {
    await app.press('.', { mod: true });
    await app.until('document.querySelector("#permission-label").textContent === "Plan"', 'Plan');
    assert.match(await app.page('document.querySelector("#chat-input").placeholder'), /Nothing in the folder changes/);
    await app.say('Please delete the old prices');
    await app.until(`${IDLE} && /Plan: empty prices/.test(${LAST}?.innerText || '')`, 'the plan');
    assert.equal(fs.readFileSync(path.join(FOLDER, 'prices.txt'), 'utf8'), 'chair 40\n');
    assert.equal(await app.page('document.querySelector("#tool-approval-dialog").open'), false, 'refused, not asked');
    await shoot('07-plan');
    await app.press('.', { mod: true });
    await app.until('document.querySelector("#permission-label").textContent === "Build"', 'Build again');
  });

  await check('an add-on the model picks comes with its tools, asks, and stays with the chat', async () => {
    await app.say('Write the offer as a word file');
    await app.until('document.querySelector("#tool-approval-dialog").open', 'the question about the document');
    await app.click('#approval-once');
    await app.until(`${IDLE} && /offer\\.docx/.test(${LAST}?.innerText || '')`, 'the answer');
    assert.ok(fs.statSync(path.join(FOLDER, 'offer.docx')).size > 1000);
    const used = chat().at(-1).body.tools.map((tool) => tool.function.name);
    assert.ok(used.includes('document_write_docx') && used.length > 18, used.join());
    await app.say('Hello again');
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'the next answer');
    assert.deepEqual(chat().at(-1).body.tools.map((tool) => tool.function.name), used, 'the same tools in the next message');
  });

  await check('Usage says the same as the header, with a row a kind of token', async () => {
    const header = await app.read('#price-meter');
    await app.click('#chat-meter');
    await app.until('Boolean(document.querySelector("#usage-tab")?.getClientRects().length)', 'Usage');
    const usage = await app.read('#usage-tab');
    assert.match(usage, /Official API price GPT-6\.3 Astra (?:Kind Tokens Price )?New input [\d.]+k? \$/);
    assert.match(usage, /Cached input [\d.]+k? /);
    assert.ok(usage.includes(header.replace(/ at official price$/, '')), `${header} in ${usage}`);
    await shoot('08-usage');
    await app.click('#side-tab-changes');
    await app.until('/products\\.js/.test(document.querySelector("#side-panel").innerText)', 'the changed files');
    await shoot('09-changes');
    await app.click('#side-btn');
  });

  await check('under every answer: its model, speed and time, when the mouse is over it', async () => {
    const lines = await app.page(`[...document.querySelectorAll('#chat-messages .chat-bubble.assistant')].map((bubble) =>
      ['msg-model', 'msg-speed', 'msg-duration', 'msg-time'].map((name) => bubble.querySelector('.' + name)?.textContent || '').join(' | '))`);
    assert.ok(lines.length > 3, 'several answers');
    // (Some answers of the stand-in are there at once, or in a second on a busy machine: no speed. One was stopped: no model.)
    for (const line of lines) assert.match(line, /^(?:GPT-6\.3 Astra)? \| (?:\d[\d,]* tokens\/s \| [\d.]+ s| \| (?:under )?[01]\.\d s) \| \d\d:\d\d$/);
    const older = "[...document.querySelectorAll('#chat-messages .chat-bubble.assistant')].slice(0, -1).find((bubble) => bubble.querySelector('.msg-speed'))";
    const seen = (bubble) => `getComputedStyle(${bubble}.querySelector('.msg-speed, .msg-duration')).opacity`;
    assert.equal(await app.page(seen(LAST)), '1', 'always under the newest one');
    assert.equal(await app.page(seen(older)), '0');
    const spot = await app.page(`(() => { const bubble = ${older}; bubble.scrollIntoView({ block: 'center' }); const box = bubble.getBoundingClientRect(); return { x: box.x + 40, y: box.y + box.height / 2 }; })()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...spot });
    await app.until(`${seen(older)} === '1'`, 'the speed under the mouse');
    await shoot('09-hover');
  });

  await check('two chats work at once, and one goes on after its tab is closed', async () => {
    await app.say('Once more: tell me a long story');
    await app.until(WORKING, 'the first reply');
    const first = await app.page('document.querySelector("#tabs .tab[aria-current], #tabs .tab.active, #tabs .tab.is-front")?.dataset.taskId || document.querySelector("#tabs .tab").dataset.taskId');
    await app.click('#new-task-btn');
    await app.say('Hi, tell me another story');
    await app.until(WORKING, 'the second reply');
    const tab = `document.querySelector('#tabs .tab[data-task-id="${first}"]')`;
    assert.equal(await app.page(`${tab}.dataset.state`), 'working');
    await app.click(`#tabs .tab[data-task-id="${first}"] .tab-open`);
    await app.press('w', { mod: true });
    await app.until(`!${tab}`, 'the tab to go');
    await app.until(`window.scalemaxAPI.store.get('tasks').then((value) => { const list = typeof value === 'string' ? JSON.parse(value) : value; return /word260/.test(list.find((task) => task.id === ${JSON.stringify(first)}).messages.at(-1).text); })`, 'the first reply to end without its tab', 60_000);
    await app.until(IDLE, 'the second reply', 30_000);
    await app.click('#home-btn');
    await app.until('/New reply/.test(document.querySelector("#tasks-list").innerText)', '"New reply" on Home');
    await shoot('10-home');
    assert.match(await app.read('#places'), /my-shop/);
    assert.equal(await app.page('document.querySelector("#user-email").hidden'), true, 'nothing empty under Account');
    await app.until('/Balance \\$12\\.40/.test(document.querySelector("#places").innerText.replace(/\\s+/g, " "))', 'the balance');
  });

  await check('a long chat is summarised at the limit that was chosen, and goes on', async () => {
    await app.click('.place[data-view="settings"]');
    await app.click('[data-settings-link="long-chats"]');
    await app.click('#compact-tokens button', { text: '100k' });
    await shoot('11-long-chats');
    await app.page('document.querySelector("#new-task-btn").click()');
    const notes = 'blue chairs, ten of them, as we said on the phone. '.repeat(1900);
    for (let part = 1; part <= 5; part += 1) {
      await app.say(`Read the notes, part ${part}: read the notes. ${notes}`);
      await app.until(`${IDLE} && document.querySelectorAll('#chat-messages .chat-bubble.assistant').length >= ${part}`, `answer ${part}`, 60_000);
    }
    await app.say('So what did we agree?');
    await app.until(`${IDLE} && /blue chairs\\./.test(${LAST}?.innerText || '')`, 'the answer', 60_000);
    assert.ok(model.requests.some((request) => request.summary), 'a summary was made');
    assert.match(await app.page(`${LAST}.innerText`), /From the summary/);
    const sizes = chat().map(({ body }) => JSON.stringify(body.messages).length / 4);
    assert.ok(Math.max(...sizes) < 135_000, `at most ${Math.round(Math.max(...sizes))} tokens`);
    assert.match(await app.read('#context-meter'), /of 100k context/);
    assert.equal(await app.page('document.querySelectorAll("#chat-messages .chat-bubble.user").length'), 6, 'every message is still there');
  });

  let kept = null;
  await check('restart: chats, tabs, folder, model, limit and prices are back', async () => {
    const look = async () => ({
      tabs: await app.page('[...document.querySelectorAll("#tabs .tab")].map((tab) => tab.dataset.taskId)'),
      titles: (await app.saved()).map((task) => [task.id, task.messages.length]),
      model: await app.read('#model-button-name'),
      context: await app.read('#context-meter'), price: await app.read('#price-meter'),
    });
    await app.type('#chat-input', 'half a sentence');
    await wait(500);
    kept = await look();
    assert.deepEqual(app.errors, [], 'no error in the page');
    assert.equal(await app.close(), true, 'it closes by itself');
    app = await open();
    assert.deepEqual(await look(), kept);
    assert.equal(await app.page('document.querySelector("#chat-input").value'), 'half a sentence');
    assert.equal(await app.page('window.scalemaxAPI.store.get("settings").then((value) => (typeof value === "string" ? JSON.parse(value) : value).compactTokens)'), 100_000);
    const before = chat().length;
    await app.say('Hello after the restart');
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'an answer', 30_000);
    assert.equal(chat().length, before + 1);
  });
  await check('no error in the page', async () => { assert.deepEqual(app.errors, []); });
  await app.close();
  app = null;
}

async function update(model) {
  const { BETA_12 } = await import(pathToFileURL(path.join(__dirname, '..', 'fixtures', 'state-beta12.mjs')));
  const profile = path.join(HOME, 'beta12');
  fs.mkdirSync(profile);
  const state = BETA_12();
  for (const task of state.tasks) if (task.folder?.name === 'shop') task.folder = { name: 'my-shop', path: FOLDER };
  fs.writeFileSync(path.join(profile, 'scalemax-state.json'), JSON.stringify({ ...state, workspaceFolders: undefined }));
  app = await openApp({ profile, folder: FOLDER, port: model.port });
  await check('after an update from beta 12: every chat is there, and Plan is still Plan', async () => {
    const titles = state.tasks.filter((task) => !task.archived).map((task) => task.title);
    await app.click('#home-btn');
    const home = await app.read('#tasks-list');
    for (const title of titles) assert.ok(home.includes(title), title);
    await shoot('12-beta-12');
    await app.click('#tasks-list button, #tasks-list [role=button], #tasks-list a', { text: titles[0] });
    await app.until('Boolean(document.querySelector("#chat-messages")?.getClientRects().length)', 'the chat');
    assert.equal(await app.read('#permission-label'), 'Plan');
    const words = await app.page('document.body.innerText');
    assert.doesNotMatch(words, /Cowork|Bypass|\bManual\b|\bBasic\b/);
    const messages = (await app.saved()).map((task) => task.messages.length);
    assert.deepEqual(messages, state.tasks.map((task) => task.messages.length));
    await shoot('13-beta-12-chat');
    assert.deepEqual(app.errors, []);
  });
  await app.close();
  app = null;
}

// What nobody plans: a change of mind, a page that dies, a kill, and files from an older version.
async function badMoments(model) {
  const profile = path.join(HOME, 'moments');
  fs.cpSync(path.join(HOME, 'profile'), profile, { recursive: true });
  const file = path.join(profile, 'scalemax-state.json');
  const change = (edit) => {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(state);
    fs.writeFileSync(file, JSON.stringify(state));
    return state;
  };
  change((state) => { Object.assign(state.settings, { permission: 'bypass', bypassConsent: true }); });
  const open = async () => { app = await openApp({ profile, folder: FOLDER, port: model.port }); };
  const story = async () => {
    await app.click('#new-task-btn');
    await app.say('Please tell me a long story');
    await app.until(`${WORKING} && /word12/.test(document.querySelector('#chat-messages').innerText)`, 'some words', 30_000);
  };
  const lastSaved = async (what) => {
    const task = (await app.saved()).filter((item) => item.messages.some((message) => message.text === 'Please tell me a long story')).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    assert.deepEqual(task.messages.map((message) => message.role), ['user', 'assistant'], what);
    return { ...task.messages[1], chat: task.id };
  };
  await open();

  await check('"Never", then Plan while the reply works: from then on nothing changes', async () => {
    const files = () => fs.readdirSync(FOLDER).filter((name) => /^\d\.txt$/.test(name)).length;
    await app.click('#new-task-btn');
    await app.say('Please write six files');
    await app.until(WORKING, 'the reply');
    for (let tries = 0; !files() && tries < 200; tries += 1) await wait(50);
    assert.equal(files(), 1, 'written without asking');
    await app.press('.', { mod: true });
    await app.until('document.querySelector("#permission-label").textContent === "Plan"', 'Plan');
    await wait(150);
    const then = files();
    await app.until(`${IDLE} && /Done: /.test(${LAST}?.innerText || '')`, 'its end', 40_000);
    assert.equal(files(), then);
    assert.ok(then < 6);
    await app.press('.', { mod: true });
  });

  await check('the page dies: it comes back, and the reply goes on to its end', async () => {
    await story();
    await app.crash();
    await app.until(`/word260/.test(document.querySelector('#chat-messages').innerText)`, 'the whole story', 40_000);
    await app.until(IDLE, 'its end');
    await shoot('14-after-crash');
    const answer = await lastSaved('one answer');
    assert.match(answer.text, /word1 .*word260$/s);
    assert.equal(answer.interrupted, undefined);
  });

  await check('it dies again within a minute: the reply stops, and the user is asked', async () => {
    await story();
    await app.crash();
    assert.match(fs.readFileSync(path.join(profile, 'journey-boxes'), 'utf8'), /^ScaleMax stopped working\.$/m);
    const answer = await lastSaved('one answer');
    assert.deepEqual([answer.interrupted, answer.notice], ['closed', 'The window was reloaded before the reply was finished.']);
  });

  await check('a double click on Send sends once and stops nothing', async () => {
    await app.click('#new-task-btn');
    const before = model.requests.length;
    await app.type('#chat-input', 'Please tell me a long story');
    await app.doubleClick('#send-btn', 120);
    await app.until(`${WORKING} && /word5/.test(document.querySelector('#chat-messages').innerText)`, 'the reply');
    await app.type('#chat-input', 'and make it shorter');
    await app.doubleClick('#send-btn', 120);
    await wait(700);
    assert.equal(await app.page(WORKING), true, 'still writing');
    assert.equal(await app.page('document.querySelectorAll("#queue-tray .queue-row").length'), 1);
    assert.equal(model.requests.length, before + 1);
  });

  await check('beside the open side panel every button of the message box can be pressed, also in a narrow window', async () => {
    await app.type('#chat-input', 'one more');
    await app.click('#side-btn');
    for (const width of [860, 800, 780]) {
      await app.resize(width, 640);
      await wait(400);
      const found = await app.page(`(() => {
        const box = (selector) => document.querySelector(selector).getBoundingClientRect();
        const card = box('#chat-card'); const send = box('#send-btn');
        const top = document.elementFromPoint(send.x + send.width / 2, send.y + send.height / 2);
        const model = box('#model-button-name'); const thinking = box('#thinking-button');
        return { inside: send.left >= card.left && send.right <= card.right, hit: Boolean(top?.closest('#send-btn')),
          apart: !model.width || !thinking.width || model.right <= thinking.left + 0.5 };
      })()`);
      // Under 780 the panel lies over the chat, and nothing of the box is there to press.
      const covered = await app.page('Boolean(document.querySelector("#side-back")?.getClientRects().length)');
      if (!covered) assert.deepEqual(found, { inside: true, hit: true, apart: true }, `${width} wide`);
      await shoot(`18-narrow-${width}`);
    }
    await app.resize();
    await wait(300);
    await app.click('#side-btn');
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
  });

  await check('the page stays at the end when the side panel opens as a waiting message goes out', async () => {
    await app.resize(900, 560);
    const gaps = [];
    for (const delay of [0, 40, 120]) {
      await app.click('#new-task-btn');
      await app.say('Tell a quick tale');
      await app.until('/word30 /.test(document.querySelector("#chat-messages").innerText)', 'some words');
      await app.say('and a second tale');
      // From inside the page: in time to the millisecond.
      await app.page(`new Promise((done) => {
        const look = setInterval(() => {
          if (document.querySelector('.queue-row')) return;
          clearInterval(look);
          setTimeout(() => { document.querySelector('#side-btn').click(); done(); }, ${delay});
        }, 4);
      })`);
      await app.until(`${IDLE} && /word90/.test(${LAST}?.innerText || '') && document.querySelectorAll('#chat-messages .chat-bubble.assistant').length === 2`, 'the second answer');
      await wait(250);
      gaps.push(await app.page('(() => { const list = document.querySelector("#chat-messages"); return Math.round(list.scrollHeight - list.scrollTop - list.clientHeight); })()'));
      await app.click('#side-btn');
    }
    assert.ok(gaps.every((gap) => gap < 48), `from the end: ${gaps.join(', ')}`);
    await app.resize();
    await wait(300);
  });

  await check('Enter pressed three times: one message, one request', async () => {
    await app.click('#new-task-btn');
    const before = model.requests.length;
    await app.type('#chat-input', 'Hello twice');
    await Promise.all([app.press('Enter'), app.press('Enter'), app.press('Enter')]);
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'the answer', 30_000);
    assert.equal(model.requests.length, before + 1);
    assert.equal(await app.page('document.querySelectorAll("#chat-messages .chat-bubble.user").length'), 1);
  });

  await check('"Stop and close" closes, without a second question', async () => {
    await story();
    app.kill('SIGUSR2');
    await app.until('document.querySelector("#confirm-dialog").open', 'the question');
    assert.match(await app.read('#confirm-dialog'), /Waiting messages are not sent/);
    await shoot('15-close-question');
    await app.click('#confirm-other', { text: 'Stop and close' });
    assert.equal(await app.ends(), true, 'it ends');
    await open();
    const answer = await lastSaved('what was written is kept');
    assert.deepEqual([answer.interrupted, answer.notice], ['stopped', 'Stopped before the reply was finished.']);
    assert.match(answer.text, /word12/);
  });

  await check('killed in the middle of a reply: what was written is there, and says why it ends', async () => {
    await story();
    // It is kept every few seconds.
    const kept = () => { try { return fs.readFileSync(path.join(profile, 'running-replies.json'), 'utf8'); } catch { return ''; } };
    for (let tries = 0; !/word12/.test(kept()) && tries < 80; tries += 1) await wait(100);
    app.kill('SIGKILL');
    assert.equal(await app.ends(), true);
    await open();
    const answer = await lastSaved('one answer');
    assert.deepEqual([answer.interrupted, answer.notice], ['closed', 'ScaleMax was closed before the reply was finished.']);
    assert.match(answer.text, /word12/);
    // Which chat was in front is the window's to remember, a little later than what was written.
    await app.click('#home-btn');
    await app.click(`#tasks-list [data-task-id="${answer.chat}"]`);
    await app.until('Boolean(document.querySelector("#chat-messages")?.getClientRects().length)', 'the chat');
    assert.match(await app.read('#chat-messages'), /ScaleMax was closed before the reply was finished\./);
    await shoot('16-after-kill');
    await app.click('#chat-messages button', { text: 'Retry' });
    await app.until(`/word260/.test(document.querySelector('#chat-messages').innerText)`, 'the answer again', 40_000);
    await app.until(IDLE, 'its end');
    assert.equal(await app.page('document.querySelectorAll("#chat-messages .chat-bubble.user").length'), 1);
  });

  await check('chats an older version put aside come back', async () => {
    await app.close();
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    await open();
    await app.until('document.querySelector("#confirm-dialog").open', 'the question');
    assert.match(await app.read('#confirm-dialog'), /^Bring your chats back\? .*\d+ chats from before/);
    await shoot('17-bring-back');
    await app.click('#confirm-accept');
    assert.equal(await app.ends(), true, 'ScaleMax starts again');
    app = null;
    let now = {};
    for (let tries = 0; tries < 200 && !now.provider; tries += 1) {
      await wait(100);
      try { now = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* being written */ }
    }
    try { process.kill(Number(fs.readFileSync(path.join(profile, 'journey-pid'), 'utf8')), 'SIGKILL'); } catch { /* it ended */ }
    const ids = (state) => state.tasks.filter((task) => task.messages.length).map((task) => task.id).sort();
    assert.deepEqual(ids(now), ids(before));
    assert.deepEqual(now.provider, before.provider, 'the key too');
  });
  if (app) await app.close();
  app = null;
}

// What belongs to one chat stays there, and a key is only what it was tried as: pictures in one chat,
// a second provider, a wrong key, a model that is gone, a key that cannot be read.
async function picturesAndKeys(model) {
  const profile = path.join(HOME, 'pictures');
  fs.cpSync(path.join(HOME, 'profile'), profile, { recursive: true });
  const file = path.join(profile, 'scalemax-state.json');
  // As an earlier version left it: every chat made pictures.
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(state.settings, { composerMode: 'image', imageModel: 'gpt-image-2' });
  fs.writeFileSync(file, JSON.stringify(state));
  const open = async () => { app = await openApp({ profile, folder: FOLDER, port: model.port }); };
  const PICTURE_ON = '!document.querySelector("#making-chip")?.hidden && Boolean(document.querySelector("#making-chip")?.getClientRects().length)';
  const CHAT_ON = 'Boolean(document.querySelector("#permission-button").getClientRects().length)';
  const front = () => app.page('document.querySelector("#tabs .tab[aria-current], #tabs .tab.active, #tabs .tab.is-front")?.dataset.taskId');
  const pictures = async (count) => {
    for (let tries = 0; model.state.pictures.length < count && tries < 100; tries += 1) await wait(50);
    assert.equal(model.state.pictures.length, count, 'pictures that were asked for');
  };
  const makePictures = async () => {
    await app.click('#model-button');
    await app.click('#model-tabs [data-model-tab="image"]');
    await app.click('#model-menu-list .model-menu-option', { text: 'Image 2' });
    await app.until(PICTURE_ON, '"Picture x"');
  };
  const toast = () => app.read('#toast');
  const models = async () => {
    await app.click('#home-btn');
    await app.click('.place[data-view="settings"]');
    await app.click('[data-settings-link="models"]');
    await app.until('Boolean(document.querySelector("#provider-api-key")?.getClientRects().length)', 'the key field');
  };
  const hello = async (words) => {
    const before = await app.page('document.querySelectorAll("#chat-messages .chat-bubble.assistant").length');
    await app.say(words);
    await app.until(`${IDLE} && document.querySelectorAll("#chat-messages .chat-bubble.assistant").length > ${before} && /stand-in model/.test(${LAST}?.innerText || '')`, `an answer to ${words}`, 30_000);
  };
  await open();

  await check('pictures belong to one chat: the others, and a new one, stay chats', async () => {
    assert.equal(await app.page(CHAT_ON), true, 'an update from a version that kept it for all chats starts as a chat');
    await app.click('#new-task-btn');
    await makePictures();
    await shoot('19-picture');
    await app.say('a red chair');
    await pictures(1);
    await app.until(`${IDLE} && Boolean(document.querySelector('#chat-messages .made img'))`, 'the picture');
    const painting = await front();
    await app.click('#new-task-btn');
    assert.equal(await app.page(CHAT_ON), true, 'a new chat is a chat');
    await hello('Hello from the next chat');
    await pictures(1);
    await app.click(`#tabs .tab[data-task-id="${painting}"] .tab-open`);
    await app.until(PICTURE_ON, 'the first chat to go on as it was');
    // A command is for the chat, never the words of a picture.
    await app.say('/plan');
    await app.until('document.querySelector("#permission-label").textContent === "Plan"', 'Plan');
    assert.equal(await app.page(CHAT_ON), true);
    await app.press('.', { mod: true });
    await makePictures();
    await app.click('#making-chip');
    await app.until(CHAT_ON, 'one press to lead back');
    await pictures(1);
  });

  await check('while a reply works a picture says that it waits, and a message waits as ever', async () => {
    await app.click('#new-task-btn');
    await app.say('Please tell me a long story');
    await app.until(WORKING, 'the reply');
    await makePictures();
    await app.say('a red chair');
    await app.until('/Wait until this reply ends\\./.test(document.querySelector("#toast").innerText)', 'the reason');
    await shoot('20-picture-waits');
    assert.equal(await app.page('document.querySelector("#chat-input").value'), 'a red chair');
    await app.click('#making-chip');
    await app.press('Enter');
    await app.until('document.querySelectorAll("#queue-tray .queue-row").length === 1', 'the message to wait');
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
    await pictures(1);
  });

  await check('a wrong key over a working one saves nothing, and "Add" changes nothing until it is saved', async () => {
    await models();
    await app.until('/^Connected with GPT-6\\.3 Astra/.test(document.querySelector("#provider-status").innerText)', 'the answer of the provider');
    await app.type('#provider-api-key', 'sm_live_wrong');
    await app.click('#provider-save');
    await app.until('/rejected this API key/.test(document.querySelector("#provider-status").innerText)', 'the reason');
    await shoot('21-wrong-key');
    await app.type('#provider-api-key', ' ');
    await app.click('#profile-add');
    await app.until('/^Paste its key and save\\. Until then chats use GPT-6\\.3 Astra\\.$/.test(document.querySelector("#provider-status").innerText)', 'the empty form');
    await shoot('22-add');
    await app.click('#provider-test');
    await app.until('/^Paste your API key first\\.$/.test(document.querySelector("#provider-status").innerText)', 'what is missing');
    await app.click('#new-task-btn');
    assert.equal(await app.shown('#model-picker-open'), false);
    assert.equal(await app.read('#model-button-name'), 'GPT-6.3 Astra');
    await hello('Hello with the first key');
  });

  await check('a second key has its own models and its own balance, and the way back is the model menu', async () => {
    await models();
    await app.click('#profile-add');
    await app.type('#provider-api-key', 'sm_live_second_not_a_real_key');
    await app.click('#provider-save');
    await app.until('/^Connected with GPT-5\\.6 Luna\\.$/.test(document.querySelector("#provider-status").innerText)', 'the second key');
    await shoot('23-second-key');
    await app.click('#home-btn');
    await app.until('/Balance \\$0\\.75/.test(document.querySelector("#places").innerText.replace(/\\s+/g, " "))', 'its own balance');
    await app.click('#new-task-btn');
    await hello('Hello with the second key');
    assert.equal(model.requests.at(-1).body.model, 'gpt-5.6-luna');
    await app.click('#model-button');
    await app.click('#model-menu-list .model-menu-option:not(.model-menu-pick)', { text: 'GPT-6.3 Astra' });
    await app.until('document.querySelector("#model-button-name").textContent === "GPT-6.3 Astra"', 'the first one again');
    assert.match(await app.page(`${LAST}.innerText`), /GPT-5\.6 Luna/, 'the name under the answer stays');
    await app.click('#home-btn');
    await app.until('/Balance \\$12\\.40/.test(document.querySelector("#places").innerText.replace(/\\s+/g, " "))', 'the first balance');
  });

  await check('a model that is gone gives way to one that is there, said once', async () => {
    assert.equal(await app.close(), true);
    model.state.gone.add('gpt-6.3-astra');
    await open();
    await app.until('/GPT-6\\.3 Astra is no longer offered\\. Chats use GPT-5\\.6 Luna now\\./.test(document.querySelector("#toast").innerText)', 'the word about it');
    assert.equal(await app.read('#model-button-name'), 'GPT-5.6 Luna');
    await app.click('#new-task-btn');
    await hello('Hello after the change');
    // Gone while the app is open: the answer says so, and the list is read again.
    model.state.gone.delete('gpt-6.3-astra');
    model.state.gone.add('gpt-5.6-luna');
    await app.say('Hello once more');
    await app.until('document.querySelector("#model-button-name").textContent === "GPT-6.3 Astra"', 'the other model');
    await app.until(`${IDLE} && [...document.querySelectorAll('#chat-messages button')].some((button) => button.textContent === 'Choose a model')`, 'a way to choose beside the error');
    await shoot('24-gone-model');
    await app.click('#chat-messages button', { text: 'Retry' });
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'the answer after all', 30_000);
    model.state.gone.clear();
  });

  await check('a key that cannot be read is asked for again, and pasting one is enough', async () => {
    assert.equal(await app.close(), true);
    fs.rmSync(path.join(profile, 'secrets.key'));
    await open();
    await app.click('#new-task-btn');
    assert.equal(await app.read('#connect-model-notice'), 'The saved key cannot be read on this computer. Paste it again.');
    assert.equal(await app.shown('#connect-model-other'), false, 'the other one lost its key with it');
    assert.equal(await app.shown('#tray-balance'), false, 'and there is no balance to speak of');
    await shoot('25-lost-key');
    await app.click('#model-picker-open');
    await app.type('#provider-api-key', 'sm_live_journey_not_a_real_key');
    await app.click('#provider-save');
    await app.until('/^Connected with /.test(document.querySelector("#provider-status").innerText)', 'the key to be saved');
    await app.click('#new-task-btn');
    await hello('Hello with a new key');
    assert.deepEqual(app.errors, []);
  });
  assert.equal(model.state.listed.includes(''), false, 'the list was never asked for without a key');
  if (app) await app.close();
  app = null;
}

// The empty chat, its shelf and the tray, in every size a window can have, and the message box when it is full.
async function theFront(model) {
  const profile = path.join(HOME, 'front');
  fs.cpSync(path.join(HOME, 'profile'), profile, { recursive: true });
  const other = path.join(HOME, 'a folder with a name that goes on and on until nobody reads it to its end any more');
  fs.mkdirSync(other);
  const git = (...args) => require('node:child_process').execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: FOLDER, stdio: 'ignore' });
  git('init', '-q');
  git('checkout', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  const file = path.join(profile, 'scalemax-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const chat = (index, folder) => ({
    id: `old-${index}`, title: `Chat ${index} from before`, createdAt: 1, updatedAt: Date.now() - index * 60_000 - 60_000, ...(folder ? { folder: { name: path.basename(folder), path: folder } } : {}),
    messages: [{ role: 'user', text: 'Hello', time: 1 }, { role: 'assistant', text: 'Hi.', time: 2 }],
  });
  state.tasks = Array.from({ length: 9 }, (_, index) => chat(index + 1, [FOLDER, other, ''][index % 3]));
  fs.writeFileSync(file, JSON.stringify(state));
  app = await openApp({ profile, folder: FOLDER, port: model.port });
  await app.click('#home-btn');
  await app.click('#tasks-list [data-task-id="old-1"]');
  await app.click('#new-task-btn');
  await app.until('document.querySelector("#folder-branch-name").innerText === "main" && Boolean(document.querySelector("#tray-balance").getClientRects().length)', 'the branch and the balance');

  await check('the empty chat: one edge, the same space above and below, whole rows, in every window', async () => {
    const look = () => app.page(`(() => {
      const box = (selector) => { const node = document.querySelector(selector); if (!node?.getClientRects().length) return null; const { left, right, top, bottom } = node.getBoundingClientRect(); return { left, right, top, bottom }; };
      const page = document.querySelector('.chat-page');
      return { page: box('.chat-page'), mark: box('#home-mark svg'), card: box('#chat-card'), input: box('#chat-input'), send: box('#send-btn'), tray: box('#composer-under'), folder: box('#folder-chip svg'), money: box('.tray-balance-amount'),
        shelf: box('#chat-shelf'), head: box('#chat-recent-title'), all: box('#chat-recent-all'), scrolls: page.scrollHeight > page.clientHeight + 1 || page.scrollWidth > page.clientWidth + 1,
        rows: [...document.querySelectorAll('#chat-recent-list > .shelf-row:not([hidden])')].map((row) => { const { left, right, bottom } = row.getBoundingClientRect(); return { left, right, bottom, end: row.lastElementChild.getBoundingClientRect().right }; }) };
    })()`);
    const near = (one, two, what) => assert.ok(Math.abs(one - two) <= 1, `${what}: ${one} and ${two}`);
    for (const [width, height, rows] of [[1280, 800, 7], [900, 580, 4], [780, 560, 4], [1920, 1080, 7], [853, 533, 4], [600, 373, 0]]) {
      await app.resize(width, height);
      await wait(250);
      const at = await look();
      const size = `${width} x ${height}`;
      near(at.card.right - at.card.left, Math.min(760, at.page.right - at.page.left - 48), `${size}, the box`);
      near((at.card.left + at.card.right) / 2, (at.page.left + at.page.right) / 2, `${size}, in the middle`);
      near(at.tray.bottom - at.card.bottom, 36, `${size}, the tray`);
      for (const edge of [at.mark.left, at.folder.left + 1.5, ...(at.head ? [at.head.left] : []), ...at.rows.map((row) => row.left)]) near(edge, at.card.left + 16, `${size}, the left edge`);
      for (const edge of [at.money.right, ...(at.all ? [at.all.right - 8] : []), ...at.rows.map((row) => row.end)]) near(edge, at.card.right - 16, `${size}, the right edge`);
      // (The picture of the mark starts 2px under its frame.)
      near(at.mark.top + 2 - at.page.top, (at.shelf ? at.shelf.top : at.page.bottom) - at.tray.bottom, `${size}, above and below`);
      assert.equal(at.rows.length, rows, `${size}, rows`);
      assert.ok(at.rows.every((row) => row.bottom <= at.shelf.bottom - 8), `${size}, whole rows`);
      assert.equal(at.scrolls, false, `${size}, nothing is cut off`);
      if (rows) assert.ok(at.all, `${size}, "All chats" while not all are listed`);
      await shoot(`26-front-${width}`);
    }
    // A long message: the shelf gives way, the box keeps its last row and the tray.
    await app.resize(900, 580);
    await app.type('#chat-input', Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join('\n'));
    await wait(250);
    const full = await look();
    assert.ok(full.rows.length > 0 && full.rows.length < 4 && full.rows.every((row) => row.bottom <= full.shelf.bottom - 8), 'fewer rows, and whole');
    assert.ok(full.send.bottom < full.card.bottom && full.input.bottom <= full.send.top && full.scrolls === false);
    await shoot('27-front-12-lines');
    await app.type('#chat-input', ' ');
    await app.resize();
  });

  await check('the shelf: the last chats of all folders, each opens; "All chats" is Home; the box goes down with the first message', async () => {
    const shelf = await app.page('[...document.querySelectorAll("#chat-recent-list > .shelf-row")].map((row) => [...row.children].map((cell) => cell.textContent))');
    assert.deepEqual(shelf.map((row) => row[0]), Array.from({ length: 7 }, (_, index) => `Chat ${index + 1} from before`));
    assert.deepEqual(shelf.slice(0, 3).map((row) => row[1]), ['my-shop', path.basename(other), '']);
    await app.click('#chat-recent-list .shelf-row', { text: 'Chat 2' });
    await app.until('document.querySelector("#tabs .tab.is-front")?.dataset.taskId === "old-2"', 'the chat');
    await app.click('#new-task-btn');
    await app.click('#chat-recent-all');
    await app.until('document.querySelector("#page-card").dataset.view === "home"', 'Home');
    await app.page('document.querySelector("#new-task-btn").click()');
    await app.say('tell me a long story');
    await app.until(WORKING, 'the reply');
    const low = await app.page('(() => { const at = (id) => document.querySelector(id).getBoundingClientRect(); return [Math.round(document.querySelector("#page-card").getBoundingClientRect().bottom - at("#composer-under").bottom), Math.round(at("#chat-input").height)]; })()');
    assert.deepEqual(low, [16, 44], 'on the lower edge, one line high');
    await app.click('#new-task-btn');
    await app.until('document.querySelector("#chat-recent-list .shelf-row .task-status")?.textContent === "Working"', 'the state of the chat that works');
    await shoot('28-shelf-working');
    await app.click('#chat-recent-list .shelf-row', { text: 'Tell me a long story' });
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
  });

  await check('an old chat without a folder can be given one, under its message box', async () => {
    await app.click('#home-btn');
    await app.click('#tasks-list [data-task-id="old-3"]');
    await app.until('Boolean(document.querySelector("#folder-chip").getClientRects().length)', 'the folder in the tray');
    await shoot('29-no-folder');
    await app.click('#home-btn');
    await app.click('#tasks-list [data-task-id="old-1"]');
    await app.until('!document.querySelector("#folder-chip").getClientRects().length && document.querySelector("#folder-branch-name").innerText === "main"', 'the tray of a chat with a folder: its branch');
  });

  await check('"@" and "/" with nothing found never lie on the message box, and Send sends', async () => {
    for (const words of ['thank @mia', '/zzz']) {
      const before = await app.page('document.querySelectorAll("#chat-messages .chat-bubble.user").length');
      await app.type('#chat-input', words);
      await app.until('Boolean(document.querySelector("#mention-menu:not([hidden]), #slash-menu:not([hidden])"))', 'the note');
      await wait(250);
      await shoot(`30-${words.replace(/\W/g, '')}`);
      await app.click('#send-btn');
      await app.until(`document.querySelectorAll("#chat-messages .chat-bubble.user").length === ${before + 1}`, `${words} to go`);
      await app.until(IDLE, 'its answer');
    }
  });

  await check('many waiting messages in a small window: the box stays whole', async () => {
    await app.say('tell me a long story');
    await app.until(WORKING, 'the reply');
    for (const words of ['one', 'two', 'three', 'four', 'five']) await app.say(`and then ${words}`);
    await app.resize(600, 373);
    await wait(300);
    const at = await app.page('(() => { const box = (id) => document.querySelector(id).getBoundingClientRect(); return { chat: box("#chat-messages").height, queue: box("#queue-tray").height, input: box("#chat-input").height, room: box("#chat-card").bottom - box("#send-btn").bottom, tray: box("#page-card").bottom - box("#composer-under").bottom }; })()');
    assert.deepEqual([at.input, at.room, at.tray].map(Math.round), [44, 7, 16], 'a line to write in, Send with its space, the tray');
    assert.ok(at.chat >= 90 && at.queue >= 32, `the answer (${at.chat}) and a waiting message (${at.queue}) in sight`);
    await shoot('31-small-queue');
    await app.resize();
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
    assert.deepEqual(app.errors, []);
  });
  await app.close();
  app = null;
}

(async () => {
  const model = await startModel();
  try {
    await journey(model);
    await theFront(model);
    await badMoments(model);
    await picturesAndKeys(model);
    await update(model);
  } catch (error) {
    checks.push(['the journey itself', false]);
    console.error(error);
    if (app) console.error(app.output().slice(-3000));
  } finally {
    if (app) await app.close();
    await model.close();
    fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  const failed = checks.filter(([, ok]) => !ok);
  console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed${failed.length ? `; failed: ${failed.map(([name]) => name).join(' | ')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
})();
