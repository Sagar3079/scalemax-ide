'use strict';
// The app as one, from the first start to an update from an old version: the real app and the real
// main process, driven from outside (test/journey/app.cjs), with a stand-in model that writes slowly
// (test/journey/model.cjs). Not part of `npm test`, since it needs a screen:
//
//   node test/journey/run.cjs [--pictures <folder>]      (Linux without a screen: xvfb-run -a …)
//
// `--only places` runs that part alone, with nothing but a connected key and a folder before it; so do the other
// parts (`journey`, `front`, `places`, `apart`, `moments`, `pictures`, `update`), and several with a comma between them.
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
const only = process.argv.indexOf('--only');
const ONLY = only > 0 ? process.argv[only + 1].split(',') : [];
const wanted = (part) => !ONLY.length || ONLY.includes(part);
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
const lives = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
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
    // In the smallest window, too, a way to connect is read whole; beside the open panel its words start on one edge.
    const ways = () => app.page(`[...document.querySelectorAll('.shelf-way')].filter((row) => row.getClientRects().length).map((row) => [...row.children].filter((cell) => cell.getClientRects().length).map((cell) => [Math.round(cell.getBoundingClientRect().left), cell.scrollWidth > cell.clientWidth]))`);
    await app.resize(780, 560);
    await wait(200);
    const small = await ways();
    await shoot('01-first-start-780');
    assert.ok(small.length === 2 && small.flat().every(([, cut]) => !cut), `nothing is cut: ${JSON.stringify(small)}`);
    await app.resize(1000, 800);
    await app.click('#side-btn');
    await wait(300);
    const beside = await ways();
    assert.deepEqual(beside[0].map(([left]) => left).slice(0, 2), beside[1].map(([left]) => left).slice(0, 2));
    await app.click('#side-btn');
    await app.resize();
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

  await check('under every answer: its model, speed and time, on the edge of its words; the buttons under the mouse', async () => {
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    const lines = await app.page(`[...document.querySelectorAll('#chat-messages .chat-bubble.assistant')].map((bubble) =>
      ['msg-model', 'msg-speed', 'msg-duration', 'msg-time'].map((name) => bubble.querySelector('.' + name)?.textContent || '').join(' | '))`);
    assert.ok(lines.length > 3, 'several answers');
    // (Some answers of the stand-in are there at once, or in a second on a busy machine: no speed. The one that was stopped has its model, too.)
    for (const line of lines) assert.match(line, /^GPT-6\.3 Astra \| (?:\d[\d,]* tokens\/s \| [\d.]+ s| \| (?:under )?[01]\.\d s) \| \d\d:\d\d$/);
    const older = "[...document.querySelectorAll('#chat-messages .chat-bubble.assistant')].slice(0, -1).find((bubble) => bubble.querySelector('.msg-speed'))";
    const facts = await app.page(`[...document.querySelectorAll('#chat-messages .chat-bubble.assistant')].map((bubble) => {
      const words = [...bubble.querySelectorAll('.msg-footer > span')].filter((node) => node.getClientRects().length).map((node) => ({ box: node.getBoundingClientRect(), seen: getComputedStyle(node).opacity }));
      return [Math.round(words[0].box.left - bubble.getBoundingClientRect().left), words.every((word) => word.seen === '1'), [...new Set(words.slice(1).map((word, index) => Math.round(word.box.left - words[index].box.right)))]];
    })`);
    for (const fact of facts) assert.deepEqual(fact, [0, true, [14]], 'read without the mouse, from the edge of the answer on, one gap');
    const seen = (bubble) => `getComputedStyle(${bubble}.querySelector('.msg-actions [data-action="more"]')).opacity`;
    assert.equal(await app.page(seen(LAST)), '1', 'always under the newest one');
    assert.equal(await app.page(seen(older)), '0');
    await shoot('09-rest');
    const spot = await app.page(`(() => { const bubble = ${older}; bubble.scrollIntoView({ block: 'center' }); const box = bubble.getBoundingClientRect(); return { x: box.x + 40, y: box.y + box.height / 2 }; })()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...spot });
    await app.until(`${seen(older)} === '1'`, 'the buttons under the mouse');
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
  change((state) => { state.settings = { ...state.settings, permission: 'bypass', bypassConsent: true }; });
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

  await check('beside the open side panel the words under an answer are whole, and the buttons still come', async () => {
    await app.click('#new-task-btn');
    for (const [index, words] of ['Tell a quick tale', 'and a second tale'].entries()) {
      await app.say(words);
      await app.until(`${IDLE} && document.querySelectorAll('#chat-messages .chat-bubble.assistant .msg-speed').length === ${index + 1}`, 'an answer with its speed', 30_000);
    }
    await app.click('#side-btn');
    for (const width of [860, 800, 780]) {
      await app.resize(width, 640);
      await wait(400);
      // Of the older answer and the newest: the name whole and nothing past the edge; whether its buttons are there.
      const lines = () => app.page(`[...document.querySelectorAll('#chat-messages .chat-bubble.assistant .msg-footer')].map((foot) => {
        const name = foot.querySelector('.msg-model'); const copy = foot.querySelector('.msg-actions button').getBoundingClientRect();
        const row = foot.querySelector('.msg-actions').getBoundingClientRect(); const edge = foot.getBoundingClientRect().right;
        return { whole: name.scrollWidth <= name.clientWidth, inside: [...foot.children].every((part) => part.getBoundingClientRect().right <= edge + 0.5), buttons: row.width >= copy.width };
      })`);
      const [older, newest] = await lines();
      assert.deepEqual([older.whole, older.inside], [true, true], `${width} wide, the older answer`);
      assert.deepEqual(newest, { whole: true, inside: true, buttons: true }, `${width} wide, the newest answer`);
      // With the mouse over the older one its buttons come, and the name stays whole.
      const spot = await app.page(`(() => { const foot = document.querySelector('#chat-messages .chat-bubble.assistant .msg-footer'); foot.scrollIntoView({ block: 'center' }); const at = foot.getBoundingClientRect(); return { x: at.x + 20, y: at.y + at.height / 2 }; })()`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...spot });
      await wait(200);
      assert.deepEqual((await lines())[0], { whole: true, inside: true, buttons: true }, `${width} wide, the older answer under the mouse`);
      await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    }
    await shoot('18-under-answers-780');
    await app.resize();
    await wait(300);
    await app.click('#side-btn');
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

  await check('killed a second after the last word: the draft and the new tab are there', async () => {
    await app.click('#new-task-btn');
    const chat = await app.page('document.querySelector("#tabs .tab.is-front").dataset.taskId');
    await app.type('#chat-input', 'a long draft before a crash');
    await wait(1200);
    app.kill('SIGKILL');
    assert.equal(await app.ends(), true);
    await open();
    assert.equal(await app.page('document.querySelector("#tabs .tab.is-front")?.dataset.taskId'), chat);
    assert.equal(await app.page('document.querySelector("#chat-input").value'), 'a long draft before a crash');
    await app.type('#chat-input', ' ');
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

/** A profile with a key and a folder and nothing else, for one part alone. */
async function connected(model) {
  app = await openApp({ profile: path.join(HOME, 'profile'), folder: FOLDER, port: model.port });
  await app.click('#model-picker-open');
  await app.type('#provider-api-key', 'sm_live_journey_not_a_real_key');
  await app.click('#provider-save');
  await app.until('document.querySelector("#model-button-name").textContent.includes("GPT-6.3 Astra")', 'the key');
  await app.click('#toast button', { text: 'Start a chat' });
  await app.click('#folder-chip');
  await app.until('document.querySelector("#folder-chip-label").textContent === "my-shop"', 'the folder');
  await app.close();
  app = null;
}

// Whose folder stands beside a chat: its own or none, never another chat's; and what goes on, or waits
// with its folder, while another chat is on screen.
async function places(model) {
  const profile = path.join(HOME, 'places');
  fs.cpSync(path.join(HOME, 'profile'), profile, { recursive: true });
  const make = (name, files) => {
    const folder = path.join(HOME, name);
    fs.mkdirSync(folder);
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), content);
    return folder;
  };
  const A = make('shop-a', { 'products.js': 'all\n', 'prices.txt': 'chair 40\n' });
  const B = make('shop-b', { 'bread.txt': 'rye\n' });
  const BIG = make('shop-big', {});
  for (let index = 0; index < 1200; index += 1) fs.writeFileSync(path.join(BIG, `file-${String(index).padStart(4, '0')}.js`), '');
  const file = path.join(profile, 'scalemax-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const chat = (id, title, folder) => ({
    id, title, named: true, createdAt: 1, updatedAt: Date.now(), ...(folder ? { folder: { name: path.basename(folder), path: folder } } : {}),
    messages: [{ role: 'user', text: `Hello from ${title}`, time: 1 }, { role: 'assistant', text: 'Hello.', time: 2 }],
  });
  state.tasks = [chat('in-a', 'Chat in A', A), chat('in-b', 'Chat in B', B), chat('gone', 'Old project', path.join(HOME, 'old-project')), chat('ping', 'ping', ''), chat('big', 'Big folder', BIG)];
  state.workspaceFolders = { current: A, recent: [A, B, BIG] };
  state.settings = { ...state.settings, permission: 'bypass', bypassConsent: true };
  fs.writeFileSync(file, JSON.stringify(state));
  const start = async () => { app = await openApp({ profile, folder: B, port: model.port }); };
  await start();
  const open = async (id) => {
    await app.click('#home-btn');
    await app.click(`#tasks-list .task-item[data-task-id="${id}"]`);
    await app.until(`document.querySelector('#tabs .tab.is-front')?.dataset.taskId === ${JSON.stringify(id)}`, id);
  };
  const side = async (tab) => {
    if (!(await app.shown('#side-panel'))) await app.click('#side-btn');
    await app.click(`#side-tab-${tab}`);
  };
  const files = () => app.page('[...document.querySelectorAll("#file-tree .tree-row")].map((row) => row.dataset.filePath)');
  const list = (folder) => fs.readdirSync(folder).filter((name) => !name.startsWith('.')).sort();
  const command = async (words) => { await app.type('#terminal-command', words); await app.click('#terminal-run'); };
  const ran = (words) => app.until(`/${words}/.test(document.querySelector('#terminal-output').innerText)`, words);

  await check('a chat whose folder is gone lists, runs and changes nothing in the folder of the chat before', async () => {
    await open('in-a');
    await side('files');
    await app.until('document.querySelectorAll("#file-tree .tree-row").length === 2', 'the files of shop-a');
    await open('gone');
    await side('files');
    await app.until('/no longer available/.test(document.querySelector("#workspace-empty-text").innerText)', 'Files to say so');
    assert.deepEqual(await files(), []);
    assert.equal(await app.read('#workspace-open-empty'), 'New chat in another folder…');
    await shoot('20-gone-files');
    await app.click('#side-tab-terminal');
    assert.equal(await app.shown('#terminal-form'), false, 'no field to type a command in');
    assert.match(await app.read('#terminal-none'), /^The folder of this chat is no longer available\. New chat in another folder…$/);
    await shoot('21-gone-terminal');
    await app.click('#side-tab-changes');
    assert.match(await app.read('#changes-list'), /^The folder of this chat is no longer available\./);
    // Asked for all the same, past the window: main refuses.
    const refused = await app.page(`(async () => {
      const api = window.scalemaxAPI;
      const wrong = { folder: ${JSON.stringify(A)}, chat: 'gone' };
      return [await api.workspace.run({ ...wrong, id: 'x', command: 'rm products.js' }), await api.workspace.list('', wrong), await api.files.newFile({ path: 'made.txt' }, wrong),
        await api.files.trash({ path: 'products.js' }, { folder: ${JSON.stringify(A)}, chat: 'in-b' }), await api.workspace.run({ command: 'rm products.js' })].map((answer) => answer.error?.code);
    })()`);
    assert.deepEqual(refused, ['OTHER_FOLDER', 'OTHER_FOLDER', 'OTHER_FOLDER', 'OTHER_FOLDER', 'NO_FOLDER']);
    assert.deepEqual(list(A), ['prices.txt', 'products.js']);
    // Send answers, too.
    await app.type('#chat-input', 'Go on');
    await app.click('#send-btn');
    await app.until('/is no longer available, so nothing was sent/.test(document.querySelector("#toast").innerText)', 'the reason');
  });

  await check('an old chat without a folder takes none, can be written in, and gets the one that is chosen', async () => {
    await open('in-a');
    await open('ping');
    assert.equal(await app.shown('.chat-crumb-folder'), false, 'its header names no folder');
    assert.equal(await app.read('#folder-chip'), 'Choose a folder');
    await shoot('22-no-folder');
    const before = model.requests.length;
    await app.type('#chat-input', 'Hello again');
    await app.click('#send-btn');
    await app.until(`${IDLE} && document.querySelectorAll('#chat-messages .chat-bubble.assistant').length === 2`, 'an answer');
    const { body } = model.requests.at(-1);
    assert.equal(model.requests.length, before + 1);
    assert.doesNotMatch(JSON.stringify(body.messages), /shop-a/);
    assert.equal((await app.saved()).find((task) => task.id === 'ping').folder, undefined);
    await app.click('#folder-chip');
    await app.click('#folder-menu button', { text: 'shop-b' });
    await app.until('document.querySelector(".chat-crumb-folder")?.innerText === "shop-b"', 'the folder in the header');
    await side('terminal');
    await command('pwd');
    await ran('shop-b');
  });

  await check('a command in Terminal goes on while another chat is on screen, and its output is there again', async () => {
    await open('in-a');
    await side('terminal');
    await command('for i in 1 2 3; do echo shop $i; sleep 1; done; rm prices.txt; echo x > brand-new.txt');
    await open('in-b');
    await app.until('Boolean(document.querySelector("#terminal-command")?.getClientRects().length)', 'the Terminal of the other chat');
    assert.doesNotMatch(await app.read('#terminal-output'), /shop 1/, 'nothing of it here');
    await command('echo from b; pwd');
    await ran('shop-b');
    await wait(2500);
    await open('in-a');
    await ran('shop 3');
    assert.match(await app.read('#terminal-output'), /Exit code 0/);
    assert.deepEqual(list(A), ['brand-new.txt', 'products.js']);
    // Files knows what the command did.
    await app.click('#side-tab-files');
    await app.until('[...document.querySelectorAll("#file-tree .tree-row")].map((row) => row.dataset.filePath).join() === "brand-new.txt,products.js"', 'the files as they are');
    // Stop, and what was printed stays.
    await app.click('#side-tab-terminal');
    await command('echo printed; sleep 25');
    await wait(400);
    await app.click('#terminal-cancel');
    await ran('Stopped');
    assert.match(await app.read('#terminal-output'), /printed Stopped · /);
  });

  await check('a server that a command left in the background: Terminal says so, runs the next command beside it, and Stop ends it', async () => {
    await app.click('#terminal-clear');
    await command(`sleep 60 > /dev/null 2>&1 & echo $! > ${path.join(HOME, 'server-pid')}`);
    await ran('Exit code 0 · .* · still running in the background');
    const pid = Number(fs.readFileSync(path.join(HOME, 'server-pid'), 'utf8'));
    assert.deepEqual([await app.shown('#terminal-cancel'), await app.shown('#terminal-run'), lives(pid)], [true, true, true]);
    await shoot('24-behind');
    await command('echo beside it');
    await ran('beside it');
    await app.click('#terminal-cancel');
    await app.until('!/still running/.test(document.querySelector("#terminal-output").innerText)', 'its end');
    assert.deepEqual([await app.shown('#terminal-cancel'), lives(pid)], [false, false]);
  });

  await check('Terminal shows what a command prints while it runs, and has it in sight when another folder is chosen', async () => {
    await app.click('#new-task-btn');
    assert.equal(await app.read('#folder-chip-label'), 'shop-a');
    await side('terminal');
    await command('while true; do echo tick >> /tmp/journey-ticks; echo tick; sleep 0.3; done');
    await app.until('(document.querySelector("#terminal-output .ws-term-out")?.innerText.match(/tick/g) || []).length > 2', 'what it prints');
    assert.match(await app.read('#terminal-output'), /Running…$/);
    await app.click('#folder-chip');
    await app.click('#folder-menu button', { text: 'shop-b' });
    await app.until('/^A command is still running in shop-a\\.$/.test(document.querySelector("#terminal-none").innerText.trim())', 'the line about it');
    assert.deepEqual([await app.shown('#terminal-cancel'), await app.shown('#terminal-output .is-running'), await app.shown('#terminal-run')], [true, true, false]);
    await shoot('24-command-elsewhere');
    await app.click('#terminal-cancel');
    await app.until('/^This ran in shop-a\\.$/.test(document.querySelector("#terminal-none").innerText.trim())', 'its end');
    await command('pwd');
    await ran('shop-b');
    assert.deepEqual([await app.shown('#terminal-none'), /tick/.test(await app.read('#terminal-output'))], [false, false]);
    fs.rmSync('/tmp/journey-ticks', { force: true });
    await open('in-a');
  });

  await check('a folder renamed while its chat is on screen: Send says so and keeps the words, a running command keeps its Stop, and it is there again', async () => {
    const C = make('shop-c', { 'c.txt': 'c\n' });
    const away = (from, to) => fs.renameSync(from, to);
    await app.page(`window.scalemaxAPI.workspace.select(${JSON.stringify(C)}).then(() => true)`);
    // A chat with nothing in it yet.
    await app.page('document.querySelector("#new-task-btn").click()');
    await app.page(`document.querySelector('#folder-chip').click()`);
    await app.click('#folder-menu button', { text: 'Choose a folder…' });
    await app.until('document.querySelector("#folder-chip-label").textContent === "shop-b"', 'a folder');
    // Send finds out, or the app does before it (it reads a folder once it is chosen, and that may end just
    // now): each says its own words. Either way the message stays in its box, and nothing is sent.
    await app.page(`(() => { const toast = document.querySelector('#toast'); window.journeySaid = [];
      new MutationObserver(() => { const words = toast.innerText.replace(/\\s+/g, ' ').trim(); if (words && window.journeySaid.at(-1) !== words) window.journeySaid.push(words); })
        .observe(toast, { childList: true, subtree: true, characterData: true }); return true; })()`);
    const noticed = 'The folder "shop-b" is no longer available.';
    const sendWithout = async () => {
      const before = model.requests.length;
      await app.type('#chat-input', 'What is in here?');
      await app.click('#send-btn');
      await app.until('/so nothing was sent\\.|^Choose a folder first\\./.test(window.journeySaid.at(-1) || "")', 'the reason');
      const said = await app.page('window.journeySaid');
      assert.deepEqual([await app.page('document.querySelector("#chat-input").value'), await app.read('#folder-chip-label'), model.requests.length], ['What is in here?', 'Choose a folder', before]);
      if (said[0] === noticed) assert.deepEqual([said, await app.shown('#folder-menu')], [[noticed, 'Choose a folder first.'], true]);
      else assert.deepEqual(said, ['"shop-b" is no longer available, so nothing was sent. Choose a folder…']);
      return said;
    };
    away(B, `${B}-moved`);
    await sendWithout();
    await shoot('24-folder-went');
    away(`${B}-moved`, B);
    // The app first, for certain: the window came to the front.
    if (!(await app.shown('#folder-menu'))) await app.click('#folder-chip');
    await app.click('#folder-menu button', { text: 'Choose a folder…' });
    await app.until('document.querySelector("#folder-chip-label").textContent === "shop-b"', 'the folder again');
    await app.page('window.journeySaid.length = 0');
    away(B, `${B}-moved`);
    await app.page('window.dispatchEvent(new Event("focus"))');
    await app.until(`window.journeySaid[0] === ${JSON.stringify(noticed)}`, 'the app to notice');
    assert.equal((await sendWithout()).length, 2);
    await app.press('Escape');
    away(`${B}-moved`, B);
    await app.type('#chat-input', ' ');
    // One with messages, and a command that runs in it.
    await open('in-b');
    await side('terminal');
    await command('while true; do echo tick; sleep 0.3; done');
    away(B, `${B}-moved`);
    await app.page('window.dispatchEvent(new Event("focus"))');
    await app.until('/no longer available/.test(document.querySelector("#terminal-none").innerText)', 'the line about it');
    assert.deepEqual([await app.shown('#terminal-cancel'), await app.shown('#terminal-output .is-running'), await app.shown('#terminal-command')], [true, true, false]);
    await shoot('24-command-folder-went');
    away(`${B}-moved`, B);
    await app.page('window.dispatchEvent(new Event("focus"))');
    await app.until('!document.querySelector("#terminal-none").getClientRects().length && !document.querySelector("#task-folder-notice").getClientRects().length', 'the folder to be there again');
    assert.equal(await app.shown('#terminal-command'), true);
    await app.click('#terminal-cancel');
    await ran('Stopped');
    await open('in-a');
    await side('files');
  });

  await check('Files follows what changes outside the app', async () => {
    await app.click('#side-tab-files');
    fs.writeFileSync(path.join(A, 'from-outside.txt'), 'x');
    await app.page('window.dispatchEvent(new Event("focus"))');
    await app.until('[...document.querySelectorAll("#file-tree .tree-row")].some((row) => row.dataset.filePath === "from-outside.txt")', 'the new file');
    fs.unlinkSync(path.join(A, 'from-outside.txt'));
    await app.click('#file-tree .tree-row[data-file-path="from-outside.txt"]');
    await app.until('![...document.querySelectorAll("#file-tree .tree-row")].some((row) => row.dataset.filePath === "from-outside.txt")', 'the row to go');
  });

  await check('an unsaved file blocks no other chat: it says so in the list, and is there again', async () => {
    await app.click('#file-tree .tree-row[data-file-path="products.js"]');
    await app.until('Boolean(document.querySelector("#editor-view .cm-content"))', 'the editor');
    await app.click('#editor-view .cm-content');
    await app.send('Input.insertText', { text: 'changed ' });
    await app.until('Boolean(document.querySelector("#editor-save")?.getClientRects().length)', 'Save');
    await app.click('#files-back');
    assert.match(await app.read('#file-tree .tree-row[data-file-path="products.js"]'), /products\.js not saved/);
    await shoot('23-not-saved');
    await open('in-b');
    assert.equal(await app.shown('#task-folder-notice'), false);
    await app.say('Hello');
    await app.until(`${IDLE} && document.querySelectorAll('#chat-messages .chat-bubble.assistant').length === 2`, 'an answer in the other chat');
    await app.until('[...document.querySelectorAll("#file-tree .tree-row")].map((row) => row.dataset.filePath).join() === "bread.txt"', 'its own files');
    await open('in-a');
    await app.click('#file-tree .tree-row[data-file-path="products.js"]');
    await app.until('/changed/.test(document.querySelector("#editor-view .cm-content").innerText)', 'the unsaved words');
    assert.equal(fs.readFileSync(path.join(A, 'products.js'), 'utf8'), 'all\n');
  });

  await check('a folder of 1,200 files: in order, with the count, and the search finds the ones not shown', async () => {
    await open('big');
    await side('files');
    await app.until('document.querySelectorAll("#file-tree .tree-row").length === 1000', 'the first thousand');
    const rows = await files();
    assert.deepEqual([rows[0], rows.at(-1)], ['file-0000.js', 'file-0999.js']);
    assert.equal(await app.page('document.querySelector("#file-tree").lastElementChild.innerText'), '1,000 of 1,200 shown. Search finds the others.');
    await app.page('document.querySelector("#file-tree").lastElementChild.scrollIntoView()');
    await shoot('24-big-folder');
    await app.type('#workspace-filter', 'file-1199');
    await app.until('document.querySelectorAll("#file-tree .tree-row").length === 1', 'the one that is not in the list');
    assert.deepEqual(await files(), ['file-1199.js']);
    await app.type('#chat-input', 'look at @file-1199');
    await app.until('/file-1199\\.js/.test(document.querySelector("#mention-menu").innerText)', 'it under @, too');
    await app.press('Escape');
    await app.type('#chat-input', ' ');
    // The words of the search belong to that chat.
    await open('in-b');
    assert.equal(await app.page('document.querySelector("#workspace-filter").value'), '');
    await app.until('[...document.querySelectorAll("#file-tree .tree-row")].map((row) => row.dataset.filePath).join() === "bread.txt"', 'its own files');
  });

  await check('the button of the side panel is there for every chat, at the same place; a new chat starts without the panel', async () => {
    const spot = () => app.page('(() => { const box = document.querySelector("#side-btn").getBoundingClientRect(); return [box.right, box.top, innerWidth].map(Math.round); })()');
    const inChat = await spot();
    assert.equal(inChat[2] - inChat[0], 8, 'at the right end of the strip');
    assert.equal(await app.shown('#side-panel'), true);
    await shoot('25-side-open');
    await app.click('#new-task-btn');
    assert.equal(await app.shown('#side-panel'), false);
    assert.deepEqual(await spot(), inChat);
    await shoot('26-new-chat');
    await app.click('#side-btn');
    assert.equal(await app.shown('#side-panel'), true);
    await shoot('27-new-chat-side');
    await app.click('#side-hide');
    assert.equal(await app.shown('#side-panel'), false);
    await app.click('#tabs .tab[data-task-id="in-b"] .tab-open');
    assert.equal(await app.shown('#side-panel'), true, 'the other chat still has it');
    await app.click('#home-btn');
    assert.equal(await app.shown('#side-btn'), false, 'on Home there is nothing beside');
  });

  await check('in a narrow window the panel does not hide that another chat waits for an answer', async () => {
    await open('in-b');
    await app.resize(720, 560);
    await wait(300);
    if (!(await app.shown('#side-panel'))) await app.click('#side-btn');
    // (As a question of another chat shows it: src/composer-ui.js syncApprovalPrompt.)
    const seen = await app.page(`(() => {
      const notice = document.querySelector('#approval-notice');
      document.querySelector('#approval-notice-text').textContent = '"Chat in A"';
      notice.hidden = false;
      const box = document.querySelector('#approval-notice-review').getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return [Boolean(top?.closest('#approval-notice-review')), Boolean(top?.closest('[inert]')), notice.getBoundingClientRect().bottom <= document.querySelector('#side-panel').getBoundingClientRect().top];
    })()`);
    await shoot('29-notice-narrow');
    await app.page('document.querySelector("#approval-notice").hidden = true');
    assert.deepEqual(seen, [true, false, true]);
    await app.resize();
    await wait(300);
  });

  await check('Commit… stands at the right end of Changes, whether there is something to undo or not', async () => {
    require('node:child_process').execFileSync('git', ['init', '-q', B]);
    await open('in-b');
    await side('changes');
    await app.until('Boolean(document.querySelector("#git-commit")?.getClientRects().length)', 'Commit…');
    const right = () => app.page('(() => { const foot = document.querySelector("#changes-foot"); return Math.round(foot.getBoundingClientRect().right - document.querySelector("#git-commit").getBoundingClientRect().right); })()');
    assert.equal(await app.shown('#changes-undo-all'), false);
    const alone = await right();
    await shoot('30-commit');
    await app.page('document.querySelector("#changes-undo-all").hidden = false');
    assert.deepEqual([alone, await right()], [8, 8]);
    await app.page('document.querySelector("#changes-undo-all").hidden = true');
    // A message typed there and not committed is there again.
    await app.click('#git-commit');
    await app.until('document.querySelector("#commit-dialog").open', 'the dialog');
    await app.type('#commit-message', 'Rye bread for the winter');
    await app.press('Escape');
    await app.click('#git-commit');
    await app.until('document.querySelector("#commit-dialog").open', 'the dialog again');
    assert.equal(await app.page('document.querySelector("#commit-message").value'), 'Rye bread for the winter');
    await app.press('Escape');
  });

  await check('+ on a message that was not sent opens another chat; the message keeps its folder', async () => {
    await open('in-b');
    await app.click('#new-task-btn');
    await app.type('#chat-input', 'List the rye breads');
    await open('in-a');
    await app.click('#new-task-btn');
    assert.equal(await app.page('document.querySelector("#chat-input").value'), '');
    assert.equal(await app.read('#folder-chip-label'), 'shop-a');
    await app.click('#home-btn');
    const draft = await app.page('window.scalemaxAPI.store.get("tasks").then((value) => (typeof value === "string" ? JSON.parse(value) : value).filter((task) => !task.messages.length).map((task) => [task.id, task.folder.name]))');
    assert.deepEqual(draft.map(([, name]) => name).sort(), ['shop-a', 'shop-b']);
    const [id] = draft.find(([, name]) => name === 'shop-b');
    await app.click(`#tabs .tab[data-task-id="${id}"] .tab-open`);
    assert.equal(await app.page('document.querySelector("#chat-input").value'), 'List the rye breads');
    assert.equal(await app.read('#folder-chip-label'), 'shop-b');
    // Its tab closed: it is found on Home.
    await app.press('w', { mod: true });
    await app.click('#home-btn');
    assert.match(await app.read(`#tasks-list .task-item[data-task-id="${id}"]`), /^List the rye breads shop-b Not sent$/);
  });

  await check('closing with an unsaved file and a running command: it names them, and Save saves', async () => {
    await open('in-b');
    await side('terminal');
    // As the runner of a project's scripts does: the server leads a process group of its own.
    fs.writeFileSync(path.join(HOME, 'dev.cjs'), "const server = require('child_process').spawn('sleep', ['60'], { detached: true, stdio: 'inherit' });\nconsole.log(`server ${server.pid}`);\nsetInterval(() => {}, 1000);\n");
    await command(`node ${path.join(HOME, 'dev.cjs')}`);
    await ran('server \\d+');
    const pid = Number(/server (\d+)/.exec(await app.read('#terminal-output'))[1]);
    app.kill('SIGUSR2');
    await app.until('document.querySelector("#confirm-dialog").open', 'the question');
    const words = await app.read('#confirm-dialog');
    assert.match(words, /1 file has changes you have not saved, and a command is still running in Terminal\. The command will be stopped\. products\.js in shop-a/);
    assert.match(words, /Don't save/);
    await shoot('28-close-question');
    assert.deepEqual(app.errors, []);
    await app.click('#confirm-accept', { text: 'Save' });
    assert.equal(await app.ends(), true, 'it ends');
    assert.equal(lives(pid), false, 'and the server with it');
    assert.match(fs.readFileSync(path.join(A, 'products.js'), 'utf8'), /changed /);
    app = null;
  });
  if (app) await app.close();
  app = null;
}

// What was opened, typed or asked in one chat stays there: another chat, or a page over it, shows nothing
// of it and gets none of its keys.
async function chatsApart(model) {
  const profile = path.join(HOME, 'apart');
  fs.cpSync(path.join(HOME, 'profile'), profile, { recursive: true });
  const long = path.join(HOME, `a-folder-${'with-a-very-long-name-'.repeat(6)}end`);
  fs.mkdirSync(long);
  const file = path.join(profile, 'scalemax-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const chat = (id, title, folder) => ({
    id, title, named: true, createdAt: 1, updatedAt: Date.now(), folder: { name: path.basename(folder), path: folder },
    messages: [{ role: 'user', text: `Hello from ${title}`, time: 1 }, { role: 'assistant', text: 'Hello. A page about chairs.', time: 2 }, { role: 'user', text: `Second words of ${title}`, time: 3 }, { role: 'assistant', text: 'Yes.', time: 4 }],
  });
  const schedule = { schedule: 'daily', time: '09:00', prompt: 'Sum up the mail.', active: true, createdAt: 1, schemaVersion: 2, dayOfWeek: 1, dayOfMonth: 1, history: [], permission: 'basic' };
  state.tasks = [chat('one', 'Chat one', FOLDER), chat('two', 'Chat two', FOLDER), chat('long', 'Long folder', long)];
  state.automations = [{ ...schedule, id: 'auto-1', name: 'Every morning: sum up the mail of the shop and of the two others', folder: { name: 'my-shop', path: FOLDER } }, { ...schedule, id: 'auto-2', name: 'Older one', active: false }];
  state.settings = { ...state.settings, skillId: 'code-review' };
  state.skillStates = { 'code-review': 'available', 'systematic-debugging': 'installed' };
  state.workspaceFolders = { current: FOLDER, recent: [FOLDER, long] };
  fs.writeFileSync(file, JSON.stringify(state));
  const SOUND = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
  const start = async (port = model.port) => { app = await openApp({ profile, folder: FOLDER, port, args: SOUND }); };
  await start();
  const open = async (id) => {
    await app.click('#home-btn');
    await app.click(`#tasks-list .task-item[data-task-id="${id}"]`);
    await app.until(`document.querySelector('#tabs .tab.is-front')?.dataset.taskId === ${JSON.stringify(id)}`, id);
  };
  const front = () => app.page('document.querySelector("#tabs .tab.is-front").dataset.taskId');
  const openMenus = () => app.page('[...document.querySelectorAll("[popover]")].filter((node) => node.matches(":popover-open") && !/tip/.test(node.id + node.className)).map((node) => node.id || node.className)');
  const focus = () => app.page('document.activeElement === document.body ? "nowhere" : document.activeElement.id || document.activeElement.getAttribute("data-key") || document.activeElement.className');
  const toast = (words) => app.until(`/${words}/.test(document.querySelector('#toast').innerText)`, words);
  const input = 'document.querySelector("#chat-input").value';
  await open('two');
  await open('one');

  await check('the find bar goes with its chat; on an empty chat the key searches all chats', async () => {
    await app.press('f', { mod: true });
    await app.send('Input.insertText', { text: 'page' });
    await app.until('/1 of 1/.test(document.querySelector(".chat-find-count").innerText)', 'the word');
    await app.click('#new-task-btn');
    assert.equal(await app.shown('.chat-find'), false);
    assert.equal(await app.reachable('#chat-input'), true);
    await app.type('#chat-input', 'Write me a letter');
    assert.equal(await app.page(input), 'Write me a letter');
    await app.press('f', { mod: true });
    assert.equal(await app.page('document.querySelector("#search-dialog").open'), true);
    await app.press('Escape');
    await app.type('#chat-input', ' ');
  });

  await check('a command goes to the chat it was typed in, also when the next chat comes up in the same moment', async () => {
    const commands = path.join(FOLDER, '.scalemax', 'commands');
    fs.mkdirSync(commands, { recursive: true });
    fs.writeFileSync(path.join(commands, 'tidy.md'), '---\ndescription: Tidy the shop\n---\nTidy the whole shop, please.\n');
    await open('two');
    await app.type('#chat-input', 'draft of two');
    await open('one');
    await app.type('#chat-input', '/tidy ');
    const at = await app.page('[...document.querySelectorAll("#tabs .tab")].findIndex((tab) => tab.dataset.taskId === "two") + 1');
    assert.ok(at <= 2, `its tab is ${at}`);
    await Promise.all([app.press('Enter'), app.press(String(at), { mod: true })]);
    assert.equal(await front(), 'two');
    await wait(1200);
    const words = (await app.saved()).filter((task) => ['one', 'two'].includes(task.id)).map((task) => [task.id, task.messages.filter((message) => message.role === 'user').at(-1).text]);
    assert.deepEqual(Object.fromEntries(words), { one: 'Tidy the whole shop, please.', two: 'Second words of Chat two' });
    assert.equal(await app.page(input), 'draft of two');
    await app.type('#chat-input', ' ');
    await open('one');
    assert.equal(await app.page(input), '');
    fs.rmSync(path.join(FOLDER, '.scalemax'), { recursive: true });
  });

  await check('a tab goes by the words that wait in it; the only one has a × when it does something, and the words go to Home', async () => {
    const names = () => app.page('[...document.querySelectorAll("#tabs .tab-title")].map((node) => node.textContent)');
    const ids = [];
    for (const words of ['First thought', 'Second thought']) {
      await app.click('#new-task-btn');
      ids.push(await front());
      await app.type('#chat-input', words);
      assert.equal((await names()).at(-1), 'New chat', 'while one writes the name holds still');
    }
    await app.click('#new-task-btn');
    assert.deepEqual((await names()).slice(-3), ['First thought', 'Second thought', 'New chat']);
    for (let count = await app.page('document.querySelectorAll("#tabs .tab").length'); count > 1; count -= 1) await app.click('#tabs .tab .tab-close');
    assert.deepEqual([await names(), await app.shown('#tabs .tab-close')], [['New chat'], false], 'nothing to close');
    await app.type('#chat-input', 'Please check the prices');
    assert.equal(await app.shown('#tabs .tab-close'), true);
    const only = await front();
    await app.click('#tabs .tab-close');
    assert.deepEqual([await names(), await app.page(input), await app.shown('#tabs .tab-close')], [['New chat'], '', false]);
    await app.click('#home-btn');
    assert.match(await app.read(`#tasks-list .task-item[data-task-id="${only}"]`), /^Please check the prices .*Not sent$/);
    for (const id of [only, ...ids]) {
      await app.click(`#tasks-list .task-item[data-task-id="${id}"]`);
      await app.type('#chat-input', ' ');
      await app.click('#home-btn');
    }
    await open('two');
    await open('one');
  });

  await check('the project notes are asked for in words, and a copy is called one', async () => {
    await app.click('#new-task-btn');
    await app.click('#folder-chip');
    await app.click('#folder-menu button', { text: 'Write project notes' });
    await app.until(`${IDLE} && document.querySelectorAll('#chat-messages .chat-bubble.assistant').length === 1`, 'the answer', 30_000);
    assert.deepEqual([await app.read('#chat-messages .chat-bubble.user .msg-text'), await app.read('.chat-crumb-title'), await app.read('#tabs .tab.is-front .tab-title')], ['Write project notes', 'Write project notes', 'Write project notes']);
    assert.match(content(model.requests.at(-1).body.messages.at(-1)), /write the ScaleMax project notes for this folder/);
    await shoot('30-notes');
    await app.click('#home-btn');
    await app.rightClick('#tasks-list .task-item[data-task-id="two"]');
    await app.click('#task-menu button', { text: 'Make a copy' });
    await app.until('document.querySelector("#tabs .tab.is-front .tab-title").textContent === "Chat two (copy)"', 'its name');
    await app.click('#home-btn');
    assert.match(await app.read('#tasks-list .task-item.active'), /^copy Chat two /);
    await open('one');
  });

  await check('every menu closes when its button is pressed again', async () => {
    await open('one');
    for (const button of ['#attach-btn', '#permission-button', '#model-button', '#thinking-button', '#export-menu-btn', '.msg-actions.is-reply [data-action="more"]']) {
      if (!(await app.shown(button))) continue;
      await app.click(button);
      assert.equal((await openMenus()).length, 1, `${button} opens it`);
      await app.click(button);
      assert.deepEqual(await openMenus(), [], `${button} closes it`);
    }
    // The one beside the name opens under its button, like the others.
    await app.click('#export-menu-btn');
    assert.deepEqual(await app.page('["#export-menu-btn", "#export-menu"].map((id) => Math.round(document.querySelector(id).getBoundingClientRect().left))').then(([button, menu]) => menu - button), 0);
    await app.press('Escape');
    await app.click('#attach-btn');
    await app.click('#addons-open');
    assert.deepEqual(await openMenus(), ['addons-quick']);
    await app.click('#attach-btn');
    assert.deepEqual(await openMenus(), []);
    await app.click('#side-btn');
    await app.click('#side-tab-changes');
    if (await app.shown('#changes-more')) {
      await app.click('#changes-more');
      assert.equal((await openMenus()).length, 1);
      await app.click('#changes-more');
      assert.deepEqual(await openMenus(), []);
    }
    await app.click('#side-hide');
  });

  await check('no menu stays open over another chat or another page, and no key of it acts there', async () => {
    await open('two');
    await open('one');
    for (const button of ['#export-menu-btn', '#model-button', '#attach-btn']) {
      for (const key of ['Tab', 't', 'b', '.']) {
        await app.click(button);
        assert.equal((await openMenus()).length, 1, button);
        await app.press(key, { mod: true });
        await wait(80);
        assert.deepEqual(await openMenus(), [], `${button}, then ${key}`);
        if (key === '.') await app.press(key, { mod: true });
        await open('one');
      }
    }
    // The list after "/" belongs to the words of its chat.
    await app.click('#new-task-btn');
    const draft = await front();
    await app.type('#chat-input', '/');
    await app.until('document.querySelector("#slash-menu").matches(":popover-open")', 'the commands');
    // (It is not closed by the message box having been left a moment before, for "+".)
    await wait(250);
    assert.deepEqual(await openMenus(), ['slash-menu']);
    await app.press('1', { mod: true });
    await wait(80);
    assert.deepEqual(await openMenus(), []);
    const there = await front();
    assert.notEqual(there, draft);
    await app.press('Enter');
    await wait(300);
    assert.equal(await front(), there, 'Enter ran no command');
    await app.click(`#tabs .tab[data-task-id="${draft}"] .tab-open`);
    assert.equal(await app.page(input), '/', 'the words are still in their chat');
    await app.type('#chat-input', ' ');
  });

  await check('the menu of a chat on Home closes with the page, and with Escape', async () => {
    await app.click('#home-btn');
    await app.rightClick('#tasks-list .task-item[data-task-id="two"]');
    assert.deepEqual(await openMenus(), ['task-menu']);
    await app.press(',', { mod: true });
    await wait(80);
    assert.deepEqual(await openMenus(), []);
    await app.click('#settings-nav .settings-home');
    assert.notEqual(await focus(), 'nowhere');
    await app.rightClick('#tasks-list .task-item[data-task-id="two"]');
    await app.page('document.activeElement.blur()');
    await app.press('Escape');
    assert.deepEqual(await openMenus(), []);
  });

  await check('a rewritten message stays while another one is edited, elsewhere too, and over a restart', async () => {
    const edit = async (at) => {
      await app.page(`document.querySelectorAll('#chat-messages .chat-bubble.user')[${at}].querySelector('[data-action="edit"]').click()`);
      await app.until('document.activeElement.classList.contains("msg-edit-text")', 'the field');
    };
    const forms = () => app.page('[...document.querySelectorAll("#chat-messages .msg-edit-text")].map((box) => box.value)');
    await open('one');
    await edit(0);
    await app.page('document.activeElement.select()');
    await app.send('Input.insertText', { text: 'a carefully rewritten first question' });
    await open('two');
    assert.deepEqual(await forms(), []);
    await edit(0);
    await app.press('Escape');
    await open('one');
    assert.deepEqual(await forms(), ['a carefully rewritten first question']);
    await edit(1);
    assert.deepEqual(await forms(), ['a carefully rewritten first question', 'Second words of Chat one']);
    await shoot('31-two-edits');
    await wait(600);
    assert.equal(await app.close(), true);
    await start();
    await open('one');
    assert.deepEqual(await forms(), ['a carefully rewritten first question']);
    await app.click('.msg-edit-actions button', { text: 'Cancel' });
    await toast('Your changes to this message are gone');
    await app.click('#toast button', { text: 'Undo' });
    assert.deepEqual(await forms(), ['a carefully rewritten first question']);
    await app.click('.msg-edit-actions button', { text: 'Send again' });
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'the answer');
    assert.match(content(model.requests.at(-1).body.messages.at(-1)), /a carefully rewritten first question/);
  });

  await check('a question of a chat never comes up over a page or another chat: the bar names it, Review opens it there', async () => {
    fs.writeFileSync(path.join(FOLDER, 'products.js'), 'const all = load();\nrender(all);\n');
    await open('one');
    await app.say('Add a search box to the products page');
    await app.click('#home-btn');
    await app.until('Boolean(document.querySelector("#approval-notice")?.getClientRects().length)', 'the bar');
    assert.equal(await app.page('document.querySelector("#tool-approval-dialog").open'), false);
    assert.match(await app.read('#approval-notice'), /^Needs you "Chat one" Review$/);
    await shoot('32-question-over-home');
    await open('two');
    assert.equal(await app.page('document.querySelector("#tool-approval-dialog").open'), false);
    await app.click('#approval-notice-review');
    await app.until('document.querySelector("#tool-approval-dialog").open', 'the question');
    assert.equal(await front(), 'one');
    await wait(700);
    await app.click('#approval-deny');
    await app.until(IDLE, 'the end');
  });

  await check('the microphone stops when its chat leaves the screen, and the words are in that chat', async () => {
    await open('two');
    await app.until('Boolean(document.querySelector("#dictate-btn")?.getClientRects().length)', 'the microphone');
    await app.click('#dictate-btn');
    await app.until('document.querySelector("#dictation-bar").dataset.phase === "recording"', 'it to listen');
    await wait(900);
    await app.click('#home-btn');
    await toast('Your words are in the message box of “Chat two”');
    await open('one');
    assert.equal(await app.shown('#dictation-bar'), false);
    assert.equal(await app.page(input), '');
    await open('two');
    assert.equal(await app.page(input), 'ten blue chairs');
    await app.type('#chat-input', ' ');
  });

  await check('after a question, a list or a page the keyboard is where it was, never nowhere', async () => {
    for (const label of ['Delete…', 'Recent chats…']) {
      await app.click('#export-menu-btn');
      await app.click('#export-menu button', { text: label });
      await app.until('Boolean(document.querySelector("dialog[open]"))', label);
      await app.press('Escape');
      await app.until('!document.querySelector("dialog[open]")', 'it to close');
      assert.equal(await focus(), 'export-menu-btn', label);
    }
    await open('two');
    await app.page('document.querySelector(".msg-actions.is-reply [data-action=again]").focus()');
    await app.press('Enter');
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'the new answer');
    assert.equal(await focus(), 'chat-input');
    await app.click('#home-btn');
    await app.page('document.querySelector(".place[data-view=settings]").focus()');
    await app.press('Enter');
    assert.equal(await focus(), 'more-title');
    await app.page('document.querySelector("#settings-nav .settings-home").focus()');
    await app.press('Enter');
    assert.equal(await focus(), 'home-title');
    await app.click('.place[data-view="add-ons"]');
    await app.click('#addons-tab-tools');
    await app.until('!document.querySelector("#browser-enabled-toggle").disabled', 'the switch');
    for (let twice = 0; twice < 2; twice += 1) {
      await app.page('document.querySelector("#browser-enabled-toggle").focus()');
      await app.press('Enter');
      await app.until('!document.querySelector("#browser-enabled-toggle").disabled', 'the switch to be saved');
      await wait(150);
      assert.equal(await focus(), 'browser-enabled-toggle');
    }
  });

  await check('a button beside an empty field says what is missing, with the cursor in the field', async () => {
    await app.click('#addons-tab-advanced');
    for (const [button, field] of [['#plugins-git-install', 'plugins-git-url'], ['#plugins-market-add', 'plugins-market-url']]) {
      await app.click(button);
      await toast('Paste the address first');
      assert.equal(await focus(), field);
      await app.page('document.querySelector("#toast").replaceChildren()');
    }
    await open('one');
    await app.click('#side-btn');
    await app.click('#side-tab-terminal');
    await app.click('#terminal-run');
    await toast('Type a command first');
    assert.equal(await focus(), 'terminal-command');
    await app.click('#side-hide');
  });

  await check('one skill is in use: the list, the message box and the setting say the same', async () => {
    await app.click('#home-btn');
    await app.click('.place[data-view="add-ons"]');
    await app.click('#addons-tab-skills');
    const used = () => app.page('[...document.querySelectorAll("#skills-list .skill-toggle")].filter((node) => node.textContent === "In use").map((node) => node.dataset.id)');
    assert.deepEqual(await used(), ['code-review']);
    await app.click('#skills-list .skill-toggle[data-id="systematic-debugging"]');
    assert.deepEqual(await used(), ['systematic-debugging']);
    await shoot('33-skills');
    // What is typed for one of one's own is not lost with Escape.
    await app.click('#add-skill-btn');
    await app.type('#custom-prompt', 'Check {{input}} for prices that are too old.');
    await app.press('Escape');
    await app.click('#add-skill-btn');
    assert.equal(await app.page('document.querySelector("#custom-prompt").value'), 'Check {{input}} for prices that are too old.');
    assert.equal(await app.read('#custom-status'), 'Not saved yet.');
    await app.type('#custom-name', 'Old prices');
    await app.click('#custom-form button[type="submit"]');
    await app.until('!document.querySelector("#custom-dialog").open', 'it to be saved');
    await app.click('#add-skill-btn');
    assert.equal(await app.page('document.querySelector("#custom-prompt").value'), '');
    await app.press('Escape');
    // A note that comes up on this page leaves the row of tabs free, and a narrow page keeps its heads on one line.
    await open('two');
    await app.say('Please tell me a long story');
    await app.until(WORKING, 'the reply');
    await app.click('#home-btn');
    await app.click('.place[data-view="add-ons"]');
    await app.click('#addons-tab-skills');
    await app.page('document.querySelector("#skills-list .skill-run, #skills-list [data-action=run]").click()');
    await toast('is still working');
    await shoot('33-skills-note');
    await app.click('#addons-tab-advanced');
    await app.click('#addons-tab-skills');
    await app.resize(780, 560);
    await wait(200);
    const heads = await app.page('[...document.querySelectorAll("#addons-skills .addon-head")].filter((head) => head.getClientRects().length).map((head) => [head.querySelector(".group-head").getBoundingClientRect().height, [...head.querySelectorAll(".addon-head-note")].map((note) => { const range = document.createRange(); range.selectNodeContents(note); const words = range.getBoundingClientRect(); const box = note.getBoundingClientRect(); return words.top >= box.bottom - 1 || words.right <= box.right + 1; })])');
    await shoot('33-skills-780');
    assert.ok(heads.length >= 2 && heads.every(([height, notes]) => height === 16 && notes.every(Boolean)), `one line, and a note whole or not there: ${JSON.stringify(heads)}`);
    await app.resize();
    await app.page('document.querySelector("#toast").replaceChildren()');
    await open('two');
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
    await open('one');
    assert.equal(await app.read('#context-chips'), 'Debugging ×');
    await app.click('#context-chips .context-chip');
    assert.equal(await focus(), 'chat-input');
  });

  await check('the title of every page stands at the same place', async () => {
    const tops = [];
    await app.click('#home-btn');
    for (const view of ['automation', 'add-ons', 'settings']) {
      await app.click(`.place[data-view="${view}"]`);
      tops.push(await app.page(`(() => { const { left, top } = document.querySelector('.view.active .page-title').getBoundingClientRect(); return [left, top].map(Math.round); })()`));
    }
    assert.deepEqual(tops, [tops[0], tops[0], tops[0]]);
    await app.click('#settings-nav .settings-home');
  });

  await check('Schedule: a long name keeps clear of its buttons in every width, and words in the form are not lost', async () => {
    await app.click('#home-btn');
    await app.click('#schedule-btn');
    for (const width of [600, 640, 700, 760, 900, 1280]) {
      await app.resize(width, 560);
      await wait(150);
      const [name, end, page] = await app.page('(() => { const row = document.querySelector("#automation-list .automation-item"); const view = document.querySelector("#view-automation .page"); return [row.querySelector(".automation-name").getBoundingClientRect().right, row.querySelector(".automation-end").getBoundingClientRect().left, view.scrollWidth - view.clientWidth]; })()');
      assert.ok(name <= end, `${width}: the name ends at ${name}, the buttons start at ${end}`);
      assert.ok(page <= 0, `${width}: nothing scrolls sideways`);
      if (width === 600) await shoot('34-schedule-narrow');
    }
    await app.resize();
    assert.match(await app.read('#automation-list .automation-item:nth-child(2)'), /Without a folder, asks before changes .*Edit it to choose one\./);
    await app.type('#automation-name', 'Half a plan');
    await app.click('#automation-list .automation-item .automation-edit');
    await app.until('document.querySelector("#confirm-dialog").open', 'the question');
    assert.match(await app.read('#confirm-dialog'), /^Save “Half a plan” first\?/);
    await app.click('#confirm-cancel');
    assert.equal(await app.page('document.querySelector("#automation-name").value'), 'Half a plan');
    await app.click('#automation-submit');
    await toast('Write the message it sends');
    assert.equal(await focus(), 'automation-prompt');
    await app.click('#automation-list .automation-item .automation-edit');
    await app.click('#confirm-other');
    await app.until('/^Every morning/.test(document.querySelector("#automation-name").value)', 'the schedule in the form');
    await app.click('#automation-cancel-edit');
    assert.equal(await focus(), 'auto-1:edit');
  });

  await check('Recent chats with a very long folder name: cut, not scrolled sideways', async () => {
    await open('one');
    await app.press('o', { mod: true, shift: true });
    await app.until('document.querySelector("#sessions-dialog").open', 'the list');
    const [over, time] = await app.page('(() => { const list = document.querySelector("#sessions-list"); const box = list.getBoundingClientRect(); return [list.scrollWidth - list.clientWidth, [...list.querySelectorAll(".sessions-item-time")].every((node) => node.getBoundingClientRect().right <= box.right)]; })()');
    await shoot('35-recent-long');
    assert.deepEqual([over, time], [0, true]);
    await app.press('Escape');
  });

  await check('Escape closes the viewer of a page also after a click inside the page', async () => {
    await open('two');
    await app.say('Make a small page');
    await app.until(`${IDLE} && Boolean(${LAST}?.querySelector('.md-code'))`, 'the page');
    await app.click('#chat-messages [data-md-action="page"]');
    await app.until('Boolean(document.querySelector("dialog.page-viewer[open] iframe"))', 'the viewer');
    await wait(500);
    const { x, y } = await app.page('(() => { const box = document.querySelector("dialog.page-viewer iframe").getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()');
    for (const type of ['mousePressed', 'mouseReleased']) await app.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await app.until('document.activeElement.tagName === "IFRAME"', 'the page to have the keyboard');
    app.kill('SIGWINCH');
    await app.until('!document.querySelector("dialog.page-viewer")', 'the viewer to close');
  });

  await check('a file of a message that was not sent is kept; one that is gone says so, and nothing goes without it', async () => {
    await open('one');
    const attach = (name) => app.page(`(async () => {
      const data = new DataTransfer();
      data.items.add(new File(['chair 40'], ${JSON.stringify(name)}, { type: 'text/plain' }));
      document.querySelector('#chat-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    })()`);
    await attach('price-list.txt');
    await app.until('/price-list\\.txt/.test(document.querySelector("#attachment-row").innerText) && !/Reading/.test(document.querySelector("#attachment-row").innerText)', 'the file');
    await app.type('#chat-input', 'What does a chair cost?');
    await wait(600);
    assert.equal(await app.close(), true);
    // Forty days later: the clean-up leaves it alone.
    const kept = path.join(profile, 'attachments');
    const old = () => { for (const name of fs.readdirSync(kept).filter((item) => item.endsWith('.json'))) { const at = path.join(kept, name); fs.writeFileSync(at, JSON.stringify({ ...JSON.parse(fs.readFileSync(at, 'utf8')), createdAt: Date.now() - 40 * 24 * 3600_000 })); } };
    old();
    const count = fs.readdirSync(kept).length;
    await start();
    await open('one');
    await wait(6500);
    assert.equal(fs.readdirSync(kept).length, count, 'still there');
    assert.equal(await app.close(), true);
    for (const name of fs.readdirSync(kept)) fs.rmSync(path.join(kept, name));
    await start();
    await open('one');
    await app.until('/no longer on this computer/.test(document.querySelector("#attachment-row").innerText)', 'the chip to say so');
    await shoot('36-file-gone');
    const before = model.requests.length;
    await app.click('#send-btn');
    await toast('is no longer on this computer. Attach it again');
    assert.equal(model.requests.length, before);
    assert.equal(await app.page(input), 'What does a chair cost?');
    await app.click('#attachment-row .file-chip-remove');
    await app.click('#send-btn');
    await app.until(`${IDLE} && document.querySelector("#chat-input").value === ""`, 'the message to go');
    assert.deepEqual(app.errors, []);
  });

  await check('started without a connection: no app is called unconnected', async () => {
    assert.equal(await app.close(), true);
    await start(9);
    await app.click('#home-btn');
    await app.click('.place[data-view="add-ons"]');
    await app.click('#addons-tab-apps');
    await app.until('/could not be reached/.test(document.querySelector("#hub-notice").innerText)', 'the reason', 30_000);
    await shoot('37-offline-apps');
    assert.equal(await app.read('#hub-all-title'), 'Apps');
    assert.equal(await app.page('[...document.querySelectorAll("#hub-list button")].some((button) => button.textContent === "Connect")'), false);
    assert.deepEqual(app.errors, []);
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
  state.settings = { ...state.settings, composerMode: 'image', imageModel: 'gpt-image-2' };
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
    await shoot('50-picture');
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

  await check('what is said to the chat never becomes a picture: a mistyped command, and Edit on a waiting message', async () => {
    await app.click('#new-task-btn');
    await makePictures();
    await app.type('#chat-input', '/reviw the prices');
    const words = 'No command by that name\\. Press “Picture ×” to send it as a message\\.';
    await app.type('#chat-input', '/reviw');
    await app.until(`/${words}/.test(document.querySelector('#slash-menu').innerText)`, 'the note over the box');
    await shoot('50-no-command');
    await app.press('Enter');
    await app.until(`/${words}/.test(document.querySelector('#toast').innerText)`, 'the reason');
    assert.equal(await app.page('document.querySelector("#chat-input").value'), '/reviw');
    await pictures(1);
    await app.type('#chat-input', ' ');
    await app.click('#making-chip');
    await app.say('Please tell me a long story');
    await app.until(WORKING, 'the reply');
    await app.say('second waiting message');
    await app.until('document.querySelectorAll("#queue-tray .queue-row").length === 1', 'the message to wait');
    await makePictures();
    await app.click('#queue-tray button[aria-label^="Edit"]');
    assert.deepEqual([await app.page('document.querySelector("#chat-input").value'), await app.page(CHAT_ON)], ['second waiting message', true]);
    await app.type('#chat-input', ' ');
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
    await pictures(1);
  });

  await check('words for a picture that were not sent stay a picture in their own tab, also when it was closed; + beside it is a chat', async () => {
    await app.click('#new-task-btn');
    await makePictures();
    await app.type('#chat-input', 'a blue table');
    const table = await front();
    await app.click('#new-task-btn');
    assert.notEqual(await front(), table);
    assert.equal(await app.page(CHAT_ON), true);
    assert.equal(await app.page('document.querySelector("#chat-input").value'), '');
    await app.click(`#tabs .tab[data-task-id="${table}"] .tab-open`);
    await app.until(`${PICTURE_ON} && document.querySelector("#chat-input").value === "a blue table"`, 'the picture and its words');
    await app.click(`#tabs .tab[data-task-id="${table}"] .tab-close`);
    await app.click('#home-btn');
    assert.match(await app.read(`#tasks-list .task-item[data-task-id="${table}"]`), /^a blue table .*Not sent$/);
    await app.click(`#tasks-list .task-item[data-task-id="${table}"]`);
    await app.until(`${PICTURE_ON} && document.querySelector("#chat-input").value === "a blue table"`, 'both again');
    await app.type('#chat-input', ' ');
    await app.click('#making-chip');
    await pictures(1);
  });

  await check('while a reply works a picture says that it waits, and a message waits as ever', async () => {
    await app.click('#new-task-btn');
    await app.say('Please tell me a long story');
    await app.until(WORKING, 'the reply');
    await makePictures();
    await app.say('a red chair');
    await app.until('/Wait until this reply ends\\./.test(document.querySelector("#toast").innerText)', 'the reason');
    await shoot('51-picture-waits');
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
    await shoot('52-wrong-key');
    await app.type('#provider-api-key', ' ');
    await app.click('#profile-add');
    await app.until('/^Paste its key and save\\. Until then chats use GPT-6\\.3 Astra\\.$/.test(document.querySelector("#provider-status").innerText)', 'the empty form');
    await shoot('53-add');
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
    await shoot('54-second-key');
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

  await check('a picture with the other key: the chats keep their provider, their model and their balance', async () => {
    const count = model.state.pictures.length;
    const using = async () => [await app.read('#model-button-name'), await app.read('#tray-balance')];
    await app.click('#new-task-btn');
    await hello('Hello before the picture');
    await app.click('#model-button');
    await app.click('#model-menu-list .model-menu-option[data-profile-id^="p-"]', { text: 'GPT-5.6 Luna' });
    await app.until('document.querySelector("#tray-balance").innerText.replace(/\\s+/g, " ") === "Balance $0.75"', 'the second key');
    const chat = await front();
    await app.click('#new-task-btn');
    // The menu calls them what its tab does, and the line stands under the name of its provider.
    await app.click('#model-button');
    await app.click('#model-tabs [data-model-tab="image"]');
    const none = await app.page('(() => { const note = document.querySelector("#model-menu-list .model-menu-note"); return [note.textContent, parseFloat(getComputedStyle(note).paddingLeft) + note.getBoundingClientRect().left - parseFloat(getComputedStyle(note.previousElementSibling).paddingLeft) - note.previousElementSibling.getBoundingClientRect().left]; })()');
    assert.deepEqual(none, ['No picture models on this provider.', 0]);
    await app.press('Escape');
    await makePictures();
    await app.until('/^Pictures in this chat are made with “ScaleMax”\\. Your chats stay with GPT-5\\.6 Luna\\./.test(document.querySelector("#toast").innerText)', 'whose pictures they are');
    assert.equal(await app.page('getComputedStyle(document.querySelector("#tray-balance")).visibility'), 'hidden', 'they are not paid from this balance');
    await shoot('54-other-key');
    await app.say('a green chair');
    await pictures(count + 1);
    await app.until(`${IDLE} && Boolean(document.querySelector('#chat-messages .made img'))`, 'the picture');
    assert.equal(model.state.pictures.at(-1).key, 'first', 'asked for with the key it was chosen from');
    await app.click(`#tabs .tab[data-task-id="${chat}"] .tab-open`);
    assert.deepEqual(await using(), ['GPT-5.6 Luna', 'Balance $0.75']);
    await hello('Hello after the picture');
    assert.equal(model.requests.at(-1).body.model, 'gpt-5.6-luna');
    await app.click('#new-task-btn');
    assert.deepEqual(await using(), ['GPT-5.6 Luna', 'Balance $0.75']);
    await app.click('#home-btn');
    await app.click('#tasks-list .task-item', { text: 'A green chair' });
    await app.click('#making-chip');
    assert.deepEqual(await using(), ['GPT-5.6 Luna', 'Balance $0.75']);
    await app.click('#chat-messages .made button', { text: 'Make again' });
    await pictures(count + 2);
    assert.equal(model.state.pictures.at(-1).key, 'first');
    await app.until(IDLE, 'the same again');
    // Back to the first key: to chat with, all chats go there, and are told so.
    await app.click('#model-button');
    await app.click('#model-menu-list .model-menu-option:not(.model-menu-pick)', { text: 'GPT-6.3 Astra' });
    await app.until('/^Chats use GPT-6\\.3 Astra from “ScaleMax” now\\./.test(document.querySelector("#toast").innerText)', 'the word about it');
  });

  await check('with an endpoint of one\'s own there is no empty heading on Home; what is left is said in the colour of the amount', async () => {
    const colours = () => app.page('[...document.querySelectorAll("#user-balance > span")].map((node) => getComputedStyle(node).color)');
    await app.click('#home-btn');
    const plain = await colours();
    await app.page('document.querySelector("#user-balance").dataset.tone = "empty"');
    const [word, amount] = await colours();
    assert.equal(word, plain[0]);
    assert.notEqual(amount, plain[1]);
    await models();
    await app.click('#profile-add');
    await app.page('(() => { const kind = document.querySelector("#provider-kind"); kind.value = "custom"; kind.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await app.type('#provider-base-url', `http://127.0.0.1:${model.port}/v1`);
    await app.type('#provider-api-key', 'a-key-of-my-own');
    await app.click('#provider-save');
    await app.until('/^Connected with /.test(document.querySelector("#provider-status").innerText)', 'the endpoint');
    await app.click('#home-btn');
    assert.equal(await app.shown('#account'), false);
    await shoot('54-own-endpoint');
    await models();
    await app.click('#profile-remove');
    await app.click('#confirm-accept');
    await app.until('window.scalemaxAPI.provider.get().then((state) => state.data.kind === "scalemax")', 'the first one again');
    await app.click('#home-btn');
    await app.until('Boolean(document.querySelector("#account").getClientRects().length)', 'Account');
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
    await app.until(`${IDLE} && /GPT-5\\.6 Luna is no longer offered\\. Press Retry to ask GPT-6\\.3 Astra\\./.test(${LAST}?.innerText || '')`, 'what Retry does');
    assert.equal(await app.page(`[...document.querySelectorAll('#chat-messages button')].some((button) => button.textContent === 'Choose a model')`), false, 'it was chosen');
    assert.equal(await app.page('getComputedStyle(document.querySelector("#chat-messages .msg-retry-btn")).fontSize'), '13px', 'as large as any button');
    await shoot('55-gone-model');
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
    await shoot('56-lost-key');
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

  // Where everything stands on an empty chat.
  const look = () => app.page(`(() => {
    const box = (selector) => { const node = document.querySelector(selector); if (!node?.getClientRects().length) return null; const { left, right, top, bottom } = node.getBoundingClientRect(); return { left, right, top, bottom }; };
    const page = document.querySelector('.chat-page');
    return { page: box('.chat-page'), mark: box('#home-mark svg'), card: box('#chat-card'), input: box('#chat-input'), send: box('#send-btn'), tray: box('#composer-under'), folder: box('#folder-chip svg'), money: box('.tray-balance-amount'),
      shelf: box('#chat-shelf'), head: box('#chat-recent-title'), all: box('#chat-recent-all'), scrolls: page.scrollHeight > page.clientHeight + 1 || page.scrollWidth > page.clientWidth + 1,
      rows: [...document.querySelectorAll('#chat-recent-list > .shelf-row:not([hidden])')].map((row) => { const { left, right, bottom } = row.getBoundingClientRect(); return { left, right, bottom, end: row.lastElementChild.getBoundingClientRect().right }; }) };
  })()`);
  const near = (one, two, what) => assert.ok(Math.abs(one - two) <= 1, `${what}: ${one} and ${two}`);

  await check('the empty chat: one edge, the same space above and below, whole rows, in every window', async () => {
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
      await shoot(`40-front-${width}`);
    }
    // A long message: the shelf gives way, the box keeps its last row and the tray.
    await app.resize(900, 580);
    await app.type('#chat-input', Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join('\n'));
    await wait(250);
    const full = await look();
    assert.ok(full.rows.length > 0 && full.rows.length < 4 && full.rows.every((row) => row.bottom <= full.shelf.bottom - 8), 'fewer rows, and whole');
    assert.ok(full.send.bottom < full.card.bottom && full.input.bottom <= full.send.top && full.scrolls === false);
    await shoot('41-front-12-lines');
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
    await shoot('42-shelf-working');
    await app.click('#chat-recent-list .shelf-row', { text: 'Tell me a long story' });
    await app.click('#cancel-btn');
    await app.until(IDLE, 'the reply to stop');
  });

  await check('an old chat without a folder can be given one, under its message box', async () => {
    await app.click('#home-btn');
    await app.click('#tasks-list [data-task-id="old-3"]');
    await app.until('Boolean(document.querySelector("#folder-chip").getClientRects().length)', 'the folder in the tray');
    await shoot('43-no-folder');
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
      await shoot(`44-${words.replace(/\W/g, '')}`);
      await app.click('#send-btn');
      await app.until(`document.querySelectorAll("#chat-messages .chat-bubble.user").length === ${before + 1}`, `${words} to go`);
      await app.until(IDLE, 'its answer');
    }
  });

  await check('the empty chat beside the side panel, and under the bar of a chat that waits: nothing is cut, the box stays whole', async () => {
    const whole = async (size) => {
      await wait(300);
      const at = await look();
      near(at.card.right - at.card.left, Math.min(760, at.page.right - at.page.left - 48), `${size}, the box`);
      near(at.tray.bottom - at.card.bottom, 36, `${size}, the tray`);
      near(at.mark.top + 2 - at.page.top, (at.shelf ? at.shelf.top : at.page.bottom) - at.tray.bottom, `${size}, above and below`);
      assert.ok(at.scrolls === false && at.rows.length > 0 && at.rows.every((row) => row.bottom <= at.shelf.bottom - 8 && row.end <= at.page.right), `${size}, whole rows`);
      return at;
    };
    await app.click('#new-task-btn');
    await app.resize(1280, 800);
    const spot = () => app.page('(() => { const { left, top } = document.querySelector("#side-btn").getBoundingClientRect(); return [left, top]; })()');
    const button = await spot();
    await app.click('#side-btn');
    const beside = await whole('beside the panel');
    assert.ok(beside.page.right < 880 && beside.rows.length === 7);
    assert.deepEqual(await spot(), button, 'the button that opened it closes it');
    await shoot('46-front-side');
    await app.click('#side-btn');
    assert.equal(await app.shown('#side-panel'), false);
    // Another chat asks: its bar stands over the page, and the shelf gives way.
    await app.say('Please write six files');
    await app.click('#new-task-btn');
    await app.until('Boolean(document.querySelector("#approval-notice")?.getClientRects().length)', 'the bar');
    await app.resize(900, 580);
    const under = await whole('under the bar');
    assert.ok(under.page.top > beside.page.top + 40, 'the bar is there');
    await shoot('47-front-notice');
    await app.resize();
    await app.click('#approval-notice-review');
    await app.click('#approval-all');
    await app.until(`${IDLE} && /Done: 6 files written/.test(${LAST}?.innerText || '')`, 'its end');
    for (let index = 1; index <= 6; index += 1) fs.rmSync(path.join(FOLDER, `${index}.txt`));
  });

  await check('beside the panel the folders of the shelf stand on one line, whatever a chat is doing', async () => {
    await app.click('#new-task-btn');
    await app.say('tell me a long story');
    await app.until(WORKING, 'one that works');
    await app.click('#new-task-btn');
    await app.say('Please write six files');
    await app.click('#new-task-btn');
    await app.until('/Needs you/.test(document.querySelector("#chat-recent-list").innerText) && /Working/.test(document.querySelector("#chat-recent-list").innerText)', 'both states');
    assert.equal(await app.read('#approval-notice'), 'Needs you "Please write six files" Review');
    for (const [width, height] of [[1000, 800], [1024, 640]]) {
      await app.resize(width, height);
      if (!(await app.shown('#side-panel'))) await app.click('#side-btn');
      await wait(300);
      const rows = await app.page('[...document.querySelectorAll("#chat-recent-list > .shelf-row:not([hidden])")].map((row) => [Math.round(row.children[1].getBoundingClientRect().left), row.lastElementChild.textContent, row.lastElementChild.scrollWidth <= row.lastElementChild.clientWidth])');
      await shoot(`49-shelf-side-${width}`);
      assert.ok(rows.length >= 2 && new Set(rows.map(([, words]) => words)).size >= 2, JSON.stringify(rows));
      assert.deepEqual([...new Set(rows.map(([left]) => left))].length, 1, `one edge: ${JSON.stringify(rows)}`);
      assert.ok(rows.every(([, , whole]) => whole), 'and every state is whole');
    }
    await app.click('#side-btn');
    await app.resize();
    assert.equal(await app.page('getComputedStyle(document.querySelector("#chat-input")).caretColor === getComputedStyle(document.querySelector("#chat-input")).color'), true, 'the text cursor is ink');
  });

  await check('a full strip: the empty slots go to the names, and "New chat" is read whole', async () => {
    for (const id of ['old-1', 'old-2', 'old-4', 'old-5', 'old-6', 'old-7']) {
      await app.click('#home-btn');
      await app.click(`#tasks-list [data-task-id="${id}"]`);
    }
    await app.resize(1000, 700);
    await wait(250);
    const tabs = await app.page('[...document.querySelectorAll("#tabs .tab")].map((tab) => ({ name: tab.querySelector(".tab-title").textContent, state: tab.dataset.state, front: tab.classList.contains("is-front"), slot: tab.querySelector(".tab-state").getBoundingClientRect().width, cut: tab.querySelector(".tab-title").scrollWidth > tab.querySelector(".tab-title").clientWidth }))');
    await shoot('49-full-strip');
    const quiet = tabs.filter((tab) => !tab.state && !tab.front);
    assert.ok(quiet.length >= 5 && quiet.every((tab) => tab.slot === 0), JSON.stringify(tabs));
    assert.ok(tabs.some((tab) => tab.name === 'New chat') && tabs.every((tab) => tab.name !== 'New chat' || !tab.cut), 'New chat is whole');
    assert.ok(tabs.filter((tab) => tab.state).every((tab) => tab.slot >= 22), 'a state keeps its place');
    await app.resize();
  });

  await check('the header says where a chat works as long as it can, then the tray does', async () => {
    await app.click('#home-btn');
    await app.click('#tasks-list [data-task-id="old-2"]');
    // A long name in a folder with a long name, with figures at the right.
    await app.click('.chat-crumb-title');
    await app.send('Input.insertText', { text: 'Add a search box to the products page and let it look in the prices as well' });
    await app.press('Enter');
    await app.say('Hello');
    await app.until(`${IDLE} && /stand-in model/.test(${LAST}?.innerText || '')`, 'the answer');
    const at = () => app.page(`(() => { const wide = (id) => Math.round(document.querySelector(id)?.getBoundingClientRect().width || 0); return { folder: wide('.chat-crumb-folder'), tray: wide('#folder-chip'), price: document.querySelector('#price-meter .context-meter-words').getClientRects().length > 0, title: wide('.chat-crumb-title') }; })()`);
    await app.resize(1280, 800);
    await wait(250);
    const wide = await at();
    await shoot('49-header-1280');
    assert.ok(wide.folder >= 80 && wide.tray === 0 && wide.price, JSON.stringify(wide));
    await app.click('#side-btn');
    for (const width of [1100, 900, 780]) {
      await app.resize(width, 700);
      await wait(300);
      const now = await at();
      await shoot(`49-header-${width}`);
      assert.ok((now.folder >= 80) !== (now.tray > 40), `${width}: in one of the two places: ${JSON.stringify(now)}`);
      if (now.price) assert.ok(now.folder >= 80, `${width}: "at official price" goes first`);
    }
    // Longer figures ("362k of 400k", "$12.40"): there is no room for it any more.
    await app.page('document.querySelector("#chat-header").style.paddingRight = "70px"');
    await wait(200);
    const last = await at();
    await shoot('49-header-tray');
    assert.ok(last.tray > 40 && last.folder === 0 && last.title >= 80, `the tray has it: ${JSON.stringify(last)}`);
    await app.click('#folder-chip');
    assert.match(await app.read('#folder-menu'), /A chat stays in the folder it started in/);
    await app.press('Escape');
    await app.page('document.querySelector("#chat-header").style.paddingRight = ""');
    await app.click('#side-btn');
    await app.resize();
    // The one that asked goes on to its end.
    await app.click('#approval-notice-review');
    await app.click('#approval-all');
    await app.until(`${IDLE} && /Done: 6 files written/.test(${LAST}?.innerText || '')`, 'its end');
    for (let index = 1; index <= 6; index += 1) fs.rmSync(path.join(FOLDER, `${index}.txt`));
  });

  await check('many waiting messages in a small window: the box stays whole', async () => {
    await app.say('tell me a long story');
    await app.until(WORKING, 'the reply');
    for (const words of ['one', 'two', 'three', 'four', 'five']) await app.say(`and then ${words}`);
    await app.resize(600, 373);
    await wait(300);
    const full = () => app.page('(() => { const box = (id) => document.querySelector(id).getBoundingClientRect(); return { chat: box("#chat-messages").height, queue: box("#queue-tray").height, input: box("#chat-input").height, room: box("#chat-card").bottom - box("#send-btn").bottom, tray: box("#page-card").bottom - box("#composer-under").bottom }; })()');
    const at = await full();
    assert.deepEqual([at.input, at.room, at.tray].map(Math.round), [44, 7, 16], 'a line to write in, Send with its space, the tray');
    assert.ok(at.chat >= 90 && at.queue >= 32, `the answer (${at.chat}) and a waiting message (${at.queue}) in sight`);
    await shoot('45-small-queue');
    // Under the bar of another chat that waits there is less room again: the answer gives it.
    await app.page('document.querySelector("#approval-notice").hidden = false');
    await wait(100);
    const under = await full();
    await shoot('48-small-queue-notice');
    await app.page('document.querySelector("#approval-notice").hidden = true');
    assert.deepEqual([under.input, under.room, under.tray].map(Math.round), [44, 7, 16], 'the box is as whole as before');
    assert.ok(under.chat >= 40 && under.queue >= 32, `the answer (${under.chat}) and a waiting message (${under.queue}) in sight`);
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
    // One after the other, in the order in which a person meets them; every part starts from the profile of the first.
    if (wanted('journey')) await journey(model);
    else await connected(model);
    for (const [name, run] of [['front', theFront], ['places', places], ['apart', chatsApart], ['moments', badMoments], ['pictures', picturesAndKeys], ['update', update]]) if (wanted(name)) await run(model);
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
