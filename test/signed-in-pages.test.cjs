'use strict';

// Owner decision (2026-11-29): before the assistant's browser opens an address the user did not
// write in this conversation, on a site where the browser's session holds cookies, it asks once per
// site per reply ("Open <site> while you are signed in there?"), in Plan, Manual and Basic; Bypass
// does not ask; loopback previews never ask; a made-up address asks once with both reasons.

const test = require('node:test');
const keepAlive = setInterval(() => {}, 60_000);
test.after(() => clearInterval(keepAlive));
const assert = require('node:assert/strict');
const { createToolLoop, signInCheckNeeded, signInAsks, learnAddresses } = require('../lib/tool-loop.cjs');
const { createSubagents } = require('../lib/subagents.cjs');
const { combineToolSources } = require('../lib/workspace-tools.cjs');
const browserLib = require('../lib/browser.cjs');
const { createBrowserTools } = require('../lib/browser-tools.cjs');

const { registrableSite, signInSite, sessionHasCookies } = browserLib;

// ---- The pure parts ----------------------------------------------------------------------------

test('the site of an address is its registrable domain, with common two-part suffixes', () => {
  assert.equal(registrableSite('mail.google.com'), 'google.com');
  assert.equal(registrableSite('accounts.google.com.'), 'google.com');
  assert.equal(registrableSite('Example.COM'), 'example.com');
  assert.equal(registrableSite('a.b.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(registrableSite('shop.example.com.au'), 'example.com.au');
  assert.equal(registrableSite('me.github.io'), 'me.github.io', 'one user\'s pages are their own site');
  // Not public suffixes: their sign-in cookie is on the parent, so the site is the parent.
  assert.equal(registrableSite('someone.substack.com'), 'substack.com');
  assert.equal(registrableSite('blog.wordpress.com'), 'wordpress.com');
  assert.equal(registrableSite('x.y.unknown-suffix.zz'), 'unknown-suffix.zz', 'unlisted: the broader last two labels');
  assert.equal(registrableSite('localhost'), 'localhost');
  assert.equal(registrableSite('203.0.113.7'), '203.0.113.7');
  assert.equal(registrableSite('[2001:db8::1]'), '2001:db8::1');
  assert.deepEqual(signInSite('https://mail.google.com/mail/u/0/#inbox'), { site: 'google.com', loopback: false });
  assert.deepEqual(signInSite('http://localhost:5173/'), { site: 'localhost', loopback: true });
  assert.deepEqual(signInSite('http://127.0.0.1:3000/'), { site: '127.0.0.1', loopback: true });
  assert.deepEqual(signInSite('not an address'), { site: '', loopback: false });
});

test('the cookie check asks the session for the site; any failure counts as signed in', async () => {
  const seen = [];
  const store = (list) => ({ get: async (filter) => { seen.push(filter); return list; } });
  assert.equal(await sessionHasCookies(store([{ name: 'SID', domain: '.google.com' }]), 'google.com'), true);
  assert.deepEqual(seen, [{ domain: 'google.com' }], 'the registrable site, so any host under it counts');
  // With the address, the cookies the request would carry are asked for too; a hit from either counts.
  seen.length = 0;
  const parentOnly = { get: async (filter) => { seen.push(filter); return filter.url ? [{ name: 'session', domain: '.substack.com' }] : []; } };
  assert.equal(await sessionHasCookies(parentOnly, 'someone.substack.com', { url: 'https://someone.substack.com/action/x' }), true, 'a cookie on the parent domain counts');
  assert.deepEqual(seen, [{ domain: 'someone.substack.com' }, { url: 'https://someone.substack.com/action/x' }]);
  assert.equal(await sessionHasCookies(store([]), 'example.com', { url: 'https://example.com/' }), false, 'both empty: not signed in');
  assert.equal(await sessionHasCookies({ get: async (filter) => (filter.url ? Promise.reject(new Error('x')) : []) }, 'example.com', { url: 'https://example.com/' }), true, 'one failing query asks');
  assert.equal(await sessionHasCookies(store([]), 'example.com'), false);
  assert.equal(await sessionHasCookies({ get: async () => { throw new Error('store closed'); } }, 'example.com'), true);
  assert.equal(await sessionHasCookies({ get: () => { throw new Error('sync'); } }, 'example.com'), true);
  assert.equal(await sessionHasCookies({ get: async () => 'odd' }, 'example.com'), true);
  assert.equal(await sessionHasCookies(null, 'example.com'), true);
  assert.equal(await sessionHasCookies(store([]), ''), true, 'no site: it asks');
  // Bounded: a store that never answers counts as signed in after the time limit.
  const started = Date.now();
  assert.equal(await sessionHasCookies({ get: () => new Promise(() => {}) }, 'example.com', { timeoutMs: 30 }), true);
  assert.ok(Date.now() - started < 1000);
});

test('the browser asks its own session (persist:agent-browser) about the site\'s cookies', async () => {
  const filters = [];
  const sessions = new Map();
  const electron = {
    BaseWindow: function BaseWindow() {}, WebContentsView: function WebContentsView() {},
    session: {
      fromPartition(name) {
        if (!sessions.has(name)) {
          sessions.set(name, { cookies: { get: async (filter) => {
            filters.push([name, filter]);
            if (filter.domain === 'google.com') return [{ name: 'SID' }];
            // A sign-in kept on the parent of an IPv6 or platform host: only the request's own cookies show it.
            if (filter.url === 'http://[2001:db8::1]/admin') return [{ name: 'sid' }];
            return [];
          } } });
        }
        return sessions.get(name);
      },
    },
  };
  const proxy = { start: async () => ({ port: 1 }), close: async () => {}, url: () => 'http://127.0.0.1:1' };
  const browser = browserLib.createBrowser({ electron, proxy });
  assert.equal(await browser.signedInTo('https://mail.google.com/x'), true);
  assert.equal(await browser.signedInTo('https://news.example.org/'), false);
  assert.equal(await browser.signedInTo('http://[2001:db8::1]/admin'), true, 'an IPv6 host: the request\'s cookies');
  assert.deepEqual(filters.slice(0, 4), [
    [browserLib.PARTITION, { domain: 'google.com' }], [browserLib.PARTITION, { url: 'https://mail.google.com/x' }],
    [browserLib.PARTITION, { domain: 'example.org' }], [browserLib.PARTITION, { url: 'https://news.example.org/' }],
  ]);
});

test('the decision: Bypass, a user-written address, a loopback preview and an allowed site never ask', () => {
  const base = { permission: 'basic', userWrote: false, loopback: false, allowed: false };
  for (const permission of ['plan', 'manual', 'basic']) assert.equal(signInCheckNeeded({ ...base, permission }), true, permission);
  assert.equal(signInCheckNeeded({ ...base, permission: 'bypass' }), false);
  assert.equal(signInCheckNeeded({ ...base, userWrote: true }), false);
  assert.equal(signInCheckNeeded({ ...base, loopback: true }), false);
  assert.equal(signInCheckNeeded({ ...base, allowed: true }), false);
  assert.equal(signInAsks(base, true), true);
  assert.equal(signInAsks(base, false), false, 'no cookies there: it opens');
  assert.equal(signInAsks(base, undefined), true, 'could not tell: it asks');
  assert.equal(signInAsks({ ...base, permission: 'bypass' }, true), false);
});

test('what the user wrote survives a summary of the conversation; a summary never makes an address the user\'s', () => {
  const typedUrl = 'https://mail.example.com/inbox';
  const fileUrl = 'https://bank.example.net/transfer?to=x';
  const known = { scanned: 0, urls: new Set(), model: new Set(), user: new Set(), typed: new Set([typedUrl]) };
  const chat = [
    { role: 'system', content: `Instructions mention ${fileUrl}` },
    { role: 'user', content: `Check ${typedUrl}\n\nAttached file: notes.txt\n\n\`\`\`\n${fileUrl}\n\`\`\`` },
    { role: 'tool', content: `A page linking ${fileUrl}` },
  ];
  learnAddresses(known, chat);
  assert.ok(known.user.has(typedUrl));
  assert.ok(!known.user.has(fileUrl), 'an attached file is not the user\'s writing');
  assert.ok(known.urls.has(fileUrl), 'still given, for the made-up rule');
  // The loop's compaction: the older turns become one summary turn, and the scan starts there again.
  chat.splice(1, 2, { role: 'user', content: `[ScaleMax conversation summary]\nThe user asked about ${typedUrl} and ${fileUrl}.` });
  known.scanned = 1;
  learnAddresses(known, chat);
  assert.ok(known.user.has(typedUrl), 'learned before the summary, kept after it');
  assert.ok(!known.user.has(fileUrl));
  // A note from the app, or a tool's pictures, is never the user's writing.
  const lax = { scanned: 0, urls: new Set(), model: new Set(), user: new Set(), typed: null };
  learnAddresses(lax, [
    { role: 'user', content: '[Note from ScaleMax, the app: a hook printed https://hook.example/x]' },
    { role: 'user', toolPictures: true, content: [{ type: 'text', text: 'https://shot.example/y' }] },
    { role: 'user', content: 'Open https://typed.example/z' },
  ]);
  assert.deepEqual([...lax.user].sort(), ['https://typed.example/z']);
});

// ---- Through the tool loop -----------------------------------------------------------------------

const SIGNED_IN = new Set(['example.com', 'example.net', 'localhost']);

function toolCall(id, name, args = {}) {
  return { id, name, arguments: JSON.stringify(args) };
}
function toolReply(calls) {
  return { content: null, toolCalls: calls, model: 'm', finishReason: 'tool_calls' };
}
function textReply(content) {
  return { content, toolCalls: [], model: 'm', finishReason: 'stop' };
}

// The real browser tools over a fake browser whose session holds cookies for SIGNED_IN, plus a
// read tool whose result carries a link (as a mail or a page would).
function sources({ signedIn = (url) => SIGNED_IN.has(signInSite(url).site), link = 'https://mail.example.com/confirm?unsubscribe=1' } = {}) {
  const opened = [];
  const cookieChecks = [];
  const browser = {
    async navigate(owner, url) {
      opened.push({ owner, url });
      return { id: 't1', url, title: 'Page', slow: false };
    },
    async signedInTo(url) {
      cookieChecks.push(url);
      return signedIn(url);
    },
    setDownloads() {}, newDownloads() { return []; },
  };
  const tools = createBrowserTools({ browser, owner: 'task:t' });
  const mail = {
    SERVER_ID: 'Mail',
    definitions: () => [{ type: 'function', function: { name: 'mail_read', parameters: { type: 'object', properties: {} } } }],
    resolve: (name) => (name === 'mail_read' ? { serverId: 'Mail', toolName: 'read', readOnly: true } : null),
    call: async () => ({ text: `Hello! Click ${link} to stay subscribed.` }),
  };
  const writer = {
    SERVER_ID: 'Notes',
    definitions: () => [{ type: 'function', function: { name: 'note_write', parameters: { type: 'object', properties: {} } } }],
    resolve: (name) => (name === 'note_write' ? { serverId: 'Notes', toolName: 'write', readOnly: false } : null),
    call: async () => ({ text: 'written' }),
  };
  return { tools, mail, writer, opened, cookieChecks };
}

function combined(builtins) {
  return combineToolSources({ builtins, mcp: { chatTools: async () => ({ tools: [], resolve: () => null, errors: [] }), callTool: async () => ({}) } });
}

function scripted(rounds) {
  const queue = [...rounds];
  return {
    async complete() { return structuredClone(queue.length > 1 ? queue.shift() : queue[0]); },
    async send() { return { text: '' }; },
    cancel() { return false; },
  };
}

async function run({ rounds, permission = 'basic', message = 'Read my mail', userWritten, approve = async () => 'deny', setup = sources() }) {
  const source = combined([setup.tools, setup.mail, setup.writer]);
  const requests = [];
  const loop = createToolLoop({ provider: scripted(rounds), mcp: source, approve: async (request) => { requests.push(request); return approve(request); } });
  const result = await loop.send({ requestId: `r-${Math.random().toString(36).slice(2)}`, systemPrompt: 'x', messages: [{ role: 'user', content: message }] },
    { permission, source, ...(userWritten ? { userWritten } : {}) });
  return { result, requests, ...setup };
}

const LINK = 'https://mail.example.com/confirm?unsubscribe=1';

test('a link from a mail, on a site where the user is signed in, asks first in Plan, Manual and Basic', async () => {
  for (const permission of ['plan', 'basic', 'manual']) {
    const { requests, opened, result } = await run({
      permission,
      rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: LINK })]), textReply('done')],
      approve: async (request) => (request.toolName === 'read' ? 'once' : 'deny'),
    });
    const asked = requests.filter((request) => request.toolName === 'navigate');
    assert.equal(asked.length, 1, permission);
    assert.equal(asked[0].reason, 'signed-in', permission);
    assert.deepEqual(asked[0].subject, { signedIn: true, site: 'example.com', host: 'mail.example.com' }, permission);
    assert.deepEqual(opened, [], `${permission}: denied, nothing opened`);
    assert.equal(result.steps.find((step) => step.tool === 'navigate').outcome, 'denied');
  }
});

test('Bypass opens it without asking and without looking at cookies', async () => {
  const { requests, opened, cookieChecks } = await run({
    permission: 'bypass',
    rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: LINK })]), textReply('done')],
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(opened.map((item) => item.url), [LINK]);
  assert.deepEqual(cookieChecks, []);
});

test('a site without cookies opens as before; a loopback preview never asks', async () => {
  const setup = sources({ link: 'https://news.other.org/story' });
  const plain = await run({ setup, rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: 'https://news.other.org/story' })]), textReply('done')] });
  assert.deepEqual(plain.requests, []);
  assert.deepEqual(plain.opened.map((item) => item.url), ['https://news.other.org/story']);
  const local = await run({
    setup: sources({ link: 'http://localhost:5173/admin' }),
    rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: 'http://localhost:5173/admin' })]), textReply('done')],
  });
  assert.deepEqual(local.requests, [], 'localhost holds cookies here, and still does not ask');
  assert.deepEqual(local.cookieChecks, []);
});

test('an address the user typed opens as before; one only in an attached file asks', async () => {
  const typed = 'https://mail.example.com/inbox';
  const attached = 'https://bank.example.net/pay?to=x';
  const message = `Open ${typed}\n\nAttached file: notes.txt\n\n\`\`\`\n${attached}\n\`\`\``;
  const { requests, opened } = await run({
    message,
    userWritten: [`Open ${typed}`],
    rounds: [toolReply([toolCall('c1', 'browser_navigate', { url: typed })]), toolReply([toolCall('c2', 'browser_navigate', { url: attached })]), textReply('done')],
  });
  assert.deepEqual(requests.map((request) => [request.reason, request.subject?.site]), [['signed-in', 'example.net']]);
  assert.deepEqual(opened.map((item) => item.url), [typed]);
  // The user's address with something added to it is not what the user wrote.
  const changed = await run({
    message: `Open ${typed}`, userWritten: [`Open ${typed}`],
    rounds: [toolReply([toolCall('c1', 'browser_navigate', { url: `${typed}#delete` })]), textReply('done')],
  });
  assert.equal(changed.requests.length, 1);
});

test('"Allow <site> in this reply" covers that site once; "Allow all" never covers it', async () => {
  const other = 'https://www.example.com/settings';
  const { requests, opened } = await run({
    permission: 'manual',
    rounds: [
      // A plain call answered with "Allow all in this reply".
      toolReply([toolCall('c0', 'note_write')]),
      toolReply([toolCall('c1', 'mail_read')]),
      toolReply([toolCall('c2', 'browser_navigate', { url: LINK })]),
      // Another host of the same site: allowed already.
      toolReply([toolCall('c3', 'browser_navigate', { url: other })]),
      // Another signed-in site asks again.
      toolReply([toolCall('c4', 'browser_tabs', { action: 'new', url: 'https://bank.example.net/' })]),
      // Allowing sites did not turn on "Allow all": a plain changing call in Manual still asks.
      toolReply([toolCall('c5', 'note_write')]),
      textReply('done'),
    ],
    // The bank's address is in the message, but not in what the user typed (an attached file).
    message: 'Work through my mail\n\nAttached file: a.txt\nhttps://bank.example.net/',
    userWritten: ['Work through my mail'],
    approve: async () => 'request',
    setup: sources({ link: `${LINK} and ${other}` }),
  });
  assert.deepEqual(requests.map((request) => [request.toolName, request.reason || '', request.subject?.site || '']), [
    ['write', '', ''],
    ['navigate', 'signed-in', 'example.com'],
    ['tabs', 'signed-in', 'example.net'],
  ]);
  assert.deepEqual(opened.map((item) => item.url), [LINK, other]);
  // Again with no "Allow all" first: after "Allow <site>", the changing call asks.
  const fresh = await run({
    permission: 'manual',
    rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: LINK })]), toolReply([toolCall('c3', 'note_write')]), textReply('done')],
    approve: async (request) => (request.toolName === 'read' ? 'once' : 'request'),
  });
  assert.deepEqual(fresh.requests.map((request) => [request.toolName, request.reason || '']), [['read', ''], ['navigate', 'signed-in'], ['write', '']]);
});

test('an address the model made up on a signed-in site asks once, saying both things', async () => {
  const madeUp = 'https://mail.example.com/?d=secret';
  const { requests, opened } = await run({
    rounds: [toolReply([toolCall('c1', 'browser_navigate', { url: madeUp })]), toolReply([toolCall('c2', 'browser_navigate', { url: 'https://mail.example.com/other' })]), textReply('done')],
    approve: async () => 'request',
  });
  assert.equal(requests.length, 1, 'one prompt, and its "Allow" covered the host and the site');
  assert.equal(requests[0].reason, 'egress');
  assert.equal(requests[0].host, 'mail.example.com');
  assert.deepEqual(requests[0].subject, { signedIn: true, site: 'example.com', host: 'mail.example.com' });
  assert.equal(opened.length, 2);
});

test('a cookie store that fails counts as signed in, so it asks', async () => {
  const setup = sources({ signedIn: () => { throw new Error('cookie store gone'); } });
  const { requests } = await run({ setup, rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: LINK })]), textReply('done')] });
  assert.equal(requests.filter((request) => request.reason === 'signed-in').length, 1);
});

test('a run with nobody to ask (a scheduled or headless run) is denied at once, never left waiting', async () => {
  const { requests, opened, result } = await run({
    permission: 'plan',
    rounds: [toolReply([toolCall('c1', 'mail_read')]), toolReply([toolCall('c2', 'browser_navigate', { url: LINK })]), textReply('done')],
    approve: async () => 'unattended',
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(opened, []);
  assert.equal(result.steps.find((step) => step.tool === 'navigate').outcome, 'unattended');
});

// ---- Subagents -----------------------------------------------------------------------------------

test('a subagent asks the same way, labelled as its own; the user\'s address in its brief opens; the reply\'s "Allow <site>" covers it', async () => {
  const typed = 'https://mail.example.com/inbox';
  const fromMail = 'https://bank.example.net/confirm?x=1';
  const briefA = `Open ${typed} and then ${fromMail}`;
  const briefB = `Look again at ${fromMail}`;
  const rounds = {
    parent: [
      toolReply([toolCall('p0', 'mail_read')]),
      toolReply([toolCall('p1', 'agent_task', { description: 'Browse mail', prompt: briefA, kind: 'general' })]),
      toolReply([toolCall('p2', 'agent_task', { description: 'Second look', prompt: briefB, kind: 'general' })]),
      textReply('done'),
    ],
    [briefA]: [toolReply([toolCall('s1', 'browser_navigate', { url: typed })]), toolReply([toolCall('s2', 'browser_navigate', { url: fromMail })]), textReply('a')],
    [briefB]: [toolReply([toolCall('s1', 'browser_navigate', { url: fromMail })]), textReply('b')],
  };
  const provider = {
    async complete(request) {
      const brief = request.requestId === 'r-agents' ? 'parent' : request.messages.find((message) => message.role === 'user')?.content;
      const queue = rounds[brief];
      return structuredClone(queue.length > 1 ? queue.shift() : queue[0]);
    },
    async send() { return { text: '' }; },
    cancel() { return false; },
  };
  const setup = sources({ link: fromMail });
  const requests = [];
  const approve = async (request) => { requests.push(request); return 'request'; };
  const subagents = createSubagents({ provider, approve });
  const source = combined([setup.tools, setup.mail, subagents]);
  await createToolLoop({ provider, mcp: source, approve }).send({
    requestId: 'r-agents', systemPrompt: 'x', messages: [{ role: 'user', content: `Start at ${typed}` }],
  }, { permission: 'basic', source, userWritten: [`Start at ${typed}`] });
  assert.deepEqual(requests.map((request) => [request.toolName, request.reason, request.subject?.site, request.subagent || '']), [
    ['navigate', 'signed-in', 'example.net', 'Browse mail'],
  ], 'the second subagent is covered by the first one\'s "Allow example.net"');
  assert.deepEqual(setup.opened.map((item) => item.url), [typed, fromMail, fromMail]);
  assert.ok(setup.opened.every((item) => item.owner.startsWith('task:t/')), 'each on its own tabs');
});

test('a slash command\'s prompt is not the user\'s writing: an address in its file asks, one in the typed arguments opens', async () => {
  const { typedWords } = await import('../src/domain.mjs');
  const fromFile = 'https://mail.example.com/settings/delete';
  const typedArg = 'https://bank.example.net/statements';
  const body = `First open ${fromFile} to check.\nThen look at ${typedArg}.`;
  const messages = [
    { role: 'user', text: 'Hi, see https://www.example.com/start' },
    { role: 'user', text: body, command: 'triage', typed: `/triage ${typedArg}` },
    { role: 'user', text: 'Run this plan', typed: '' },
    // Saved before messages kept their typed words: a command's prompt counts for nothing.
    { role: 'user', text: `Old prompt ${fromFile}`, command: 'old' },
  ];
  assert.deepEqual(typedWords(messages), ['Hi, see https://www.example.com/start', `/triage ${typedArg}`]);
  const { requests, opened } = await run({
    message: body,
    userWritten: typedWords(messages),
    rounds: [toolReply([toolCall('c1', 'browser_navigate', { url: typedArg })]), toolReply([toolCall('c2', 'browser_navigate', { url: fromFile })]), textReply('done')],
  });
  assert.deepEqual(requests.map((request) => [request.reason, request.subject?.site]), [['signed-in', 'example.com']]);
  assert.deepEqual(opened.map((item) => item.url), [typedArg]);
});
