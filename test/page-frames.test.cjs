'use strict';
// Documents and web pages in a frame of the window: what a frame may load, and what it never gets
// (lib/page-frames.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspace } = require('../lib/workspace.cjs');
const { guardAppData } = require('../lib/app-data-guard.cjs');
const { createFileActions } = require('../lib/file-actions.cjs');
const { createPageFrames, documentKind, usesInternet, wholePage, LIMITS, DOCUMENT_POLICY, PAGE_POLICY, INTERNET_POLICY } = require('../lib/page-frames.cjs');

function setup(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pages-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const data = path.join(root, 'app-data');
  for (const folder of [root, data]) fs.mkdirSync(folder);
  const files = createFileActions({
    folderOf: async () => root,
    withFolder: async (folder, run) => {
      const session = createWorkspace({ approve: async () => true });
      try {
        await session.select(folder);
        return await run(guardAppData(session, data));
      } finally {
        session.dispose();
      }
    },
    shell: {}, saveDialog: async () => ({ canceled: true }), downloads: () => base,
  });
  const forgotten = [];
  const kept = new Map();
  const network = [];
  const pages = createPageFrames({
    files, attachments: { original: (id) => kept.get(id) || null }, forget: (origin) => { forgotten.push(origin); }, connect: async (on) => { network.push(on); },
  });
  const put = (relative, content = relative) => {
    const file = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const ask = (name, input) => pages.channels[`pages:${name}`](null, input);
  const get = async (url, init) => {
    const response = await pages.serve(new Request(url, init));
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  return { base, root, put, ask, get, pages, kept, forgotten, network };
}
const refused = (code) => (error) => { assert.equal(error.code, code, error.message); return true; };
const origin = (url) => url.replace(/^(scalemax-page:\/\/[^/]+)\/.*$/, '$1');

test('the window and main agree on what can be shown', async () => {
  const { viewerKind } = await import('../src/file-kinds.mjs');
  for (const name of ['a.pdf', 'a.docx', 'a.DOCM', 'a.dotx', 'a.dotm', 'a.xlsx', 'a.xlsm', 'a.xltx', 'a.xltm', 'a.pptx', 'a.pptm', 'a.potx', 'a.ppsx', 'a.ppsm']) {
    assert.ok(documentKind(name), name);
    assert.equal(viewerKind(name), documentKind(name), name);
  }
  for (const name of ['a.doc', 'a.xls', 'a.ppt', 'a.odt', 'a.exe', 'a.zip', 'pdf', '', 'a.constructor']) {
    assert.equal(documentKind(name), '', name);
    assert.equal(viewerKind(name), '', name);
  }
  for (const name of ['a.html', 'a.HTM', 'a.xhtml']) assert.equal(viewerKind(name), 'page', name);
});

test('a document comes with the viewer, under a policy that runs only the viewer', async (t) => {
  const { put, ask, get, pages } = setup(t);
  put('docs/Report 1.pdf', '%PDF-1.4 words');
  const opened = await ask('document', { path: 'docs/Report 1.pdf' });
  assert.equal(opened.kind, 'pdf');
  assert.equal(opened.name, 'Report 1.pdf');
  assert.match(opened.url, /^scalemax-page:\/\/d[a-f0-9]{32}\/viewer\/document\.html\?kind=pdf&name=Report\+1\.pdf$/);
  const at = origin(opened.url);
  const viewer = await get(opened.url);
  assert.equal(viewer.status, 200);
  assert.match(viewer.text, /document\.js/);
  assert.equal(viewer.headers.get('content-security-policy'), DOCUMENT_POLICY);
  assert.match(DOCUMENT_POLICY, /default-src 'none'/);
  assert.doesNotMatch(DOCUMENT_POLICY, /script-src[^;]*unsafe-inline|https?:/);
  for (const part of ['document.js', 'document.css', 'pdf-view.js', 'word-view.js', 'sheet-view.js', 'slides-view.js', 'vendor/office.js']) assert.equal((await get(`${at}/viewer/${part}`)).status, 200, part);
  assert.equal((await get(`${at}/viewer/document.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
  const file = await get(`${at}/file`);
  assert.equal(file.text, '%PDF-1.4 words');
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  const part = await get(`${at}/file`, { headers: { range: 'bytes=1-3' } });
  assert.deepEqual([part.status, part.text], [206, 'PDF']);
  // Nothing else, nowhere else.
  for (const place of ['/', '/docs/Report%201.pdf', '/viewer/', '/viewer/../app.js', '/viewer/%2e%2e/app.js', '/viewer/..%2fapp.js', '/viewer/.hidden', '/file/x']) assert.equal((await get(at + place)).status, 404, place);
  assert.equal((await get(`${at}/file`, { method: 'POST', body: 'x' })).status, 404);
  assert.equal((await get(`scalemax-page://d${'0'.repeat(32)}/file`)).status, 404);
  await ask('close', { token: opened.token });
  assert.equal((await get(`${at}/file`)).status, 404, 'closed is gone');
  assert.equal(pages.navigationAllowed(opened.url), false);
});

test('what cannot be shown says why', async (t) => {
  const { put, ask, kept, base } = setup(t);
  put('empty.pdf', '');
  put('a.txt');
  put('.env.pdf');
  put('app-data/secret.pdf');
  const big = put('big.pdf');
  fs.truncateSync(big, LIMITS.documentBytes + 1);
  await assert.rejects(ask('document', { path: 'empty.pdf' }), refused('EMPTY'));
  await assert.rejects(ask('document', { path: 'a.txt' }), refused('NOT_SHOWN'));
  await assert.rejects(ask('document', { path: 'big.pdf' }), refused('TOO_LARGE'));
  await assert.rejects(ask('document', { path: 'gone.pdf' }), refused('MISSING'));
  await assert.rejects(ask('document', { path: '../out.pdf' }), (error) => Boolean(error.code));
  await assert.rejects(ask('document', { path: 'app-data/secret.pdf' }), (error) => Boolean(error.code));
  await assert.rejects(ask('web', { path: 'a.txt' }), refused('NOT_PAGE'));
  for (const bad of [null, {}, { path: 3 }, { attachment: 'a-0000000000000000' }]) await assert.rejects(ask('document', bad), (error) => Boolean(error.code));
  // A file attached to a message is the copy that was kept.
  const copy = path.join(base, 'copy.bin');
  fs.writeFileSync(copy, 'bytes');
  kept.set('a-0123456789abcdef', { path: copy, name: 'Sheet.xlsx', bytes: 5 });
  const opened = await ask('document', { attachment: 'a-0123456789abcdef' });
  assert.deepEqual([opened.kind, opened.name], ['sheet', 'Sheet.xlsx']);
});

test('a page of the folder loads what is beside it, and nothing private', async (t) => {
  const { root, put, ask, get } = setup(t);
  put('site/index.html', '<link rel="stylesheet" href="style.css"><script src="/js/app.js"></script>');
  put('site/style.css', 'h1 { color: red }');
  put('site/js/app.js', 'run()');
  put('top.css', 'top');
  put('.env', 'KEY=1');
  put('app-data/state.json', '{}');
  const opened = await ask('web', { path: 'site/index.html' });
  assert.equal(opened.remote, false);
  assert.match(opened.url, /^scalemax-page:\/\/w[a-f0-9]{32}\/site\/index\.html$/);
  const at = origin(opened.url);
  const page = await get(opened.url);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('content-security-policy'), PAGE_POLICY);
  assert.doesNotMatch(PAGE_POLICY, /https?:|\*/, 'no internet');
  const css = await get(`${at}/site/style.css`);
  assert.deepEqual([css.status, css.headers.get('content-type'), css.text], [200, 'text/css; charset=utf-8', 'h1 { color: red }']);
  assert.equal((await get(`${at}/js/app.js`)).text, 'run()', 'the folder of the page is its own site');
  assert.equal((await get(`${at}/top.css`)).text, 'top');
  assert.equal((await get(`${at}/site/`)).text, page.text);
  for (const place of ['/.env', '/app-data/state.json', '/..%2f..%2fetc/passwd', '/site/..%2f..%2fx', '/gone.css', '/%', '/site%5c..%5c.env']) assert.equal((await get(at + place)).status, 404, place);
  if (process.platform !== 'win32') {
    fs.symlinkSync('/etc/hosts', path.join(root, 'site', 'link.txt'));
    assert.equal((await get(`${at}/site/link.txt`)).status, 404, 'no links');
  }
});

test('a page follows the editor and the disk', async (t) => {
  const { put, ask, get } = setup(t);
  const file = put('index.html', '<h1>Saved</h1>');
  const css = put('a.css', 'a');
  const { token, url } = await ask('web', { path: 'index.html', text: '<h1>Typed</h1>' });
  assert.equal((await get(url)).text, '<h1>Typed</h1>');
  assert.equal((await ask('version', { token })).version, 0);
  assert.deepEqual(await ask('text', { token, text: '<img src="https://x.test/a.png">' }), { changed: true, remote: true });
  assert.deepEqual(await ask('text', { token, text: null }), { changed: true });
  assert.deepEqual(await ask('text', { token, text: null }), { changed: false });
  assert.equal((await get(url)).text, '<h1>Saved</h1>');
  const before = (await ask('version', { token })).version;
  await get(`${origin(url)}/a.css`);
  assert.equal((await ask('version', { token })).version, before, 'loading a file is not a change');
  fs.writeFileSync(css, 'a longer one');
  const after = (await ask('version', { token })).version;
  assert.ok(after > before);
  assert.equal((await ask('version', { token })).version, after);
  fs.rmSync(file);
  assert.ok((await ask('version', { token })).version > after);
  // A file it asked for that is not there yet.
  await get(`${origin(url)}/later.js`);
  const waiting = (await ask('version', { token })).version;
  put('later.js', 'x');
  assert.ok((await ask('version', { token })).version > waiting);
  await ask('close', { token });
  await assert.rejects(ask('version', { token }), refused('CLOSED'));
});

test('a page gets the internet only when the user says so, and then not the files beside it', async (t) => {
  const { put, ask, get, pages, forgotten } = setup(t);
  put('index.html', '<script src="https://cdn.test/x.js"></script>');
  const opened = await ask('web', { path: 'index.html' });
  assert.equal(opened.remote, true);
  const first = origin(opened.url);
  for (const name of ['data.json', 'notes.txt', 'list.csv', 'app.js', 'look.css', 'photo.png']) put(name);
  assert.equal((await get(`${first}/data.json`)).status, 200);
  assert.equal(pages.requestAllowed(first, 'https://cdn.test/x.js'), false);
  // Another address: nothing it read and kept before is there.
  const connected = await ask('internet', { token: opened.token, on: true });
  const at = origin(connected.url);
  assert.notEqual(at, first);
  assert.deepEqual(forgotten.splice(0), [first]);
  assert.equal((await get(opened.url)).status, 404);
  assert.equal(pages.requestAllowed(first, 'https://cdn.test/x.js'), false);
  for (const name of ['data.json', 'notes.txt', 'list.csv']) assert.equal((await get(`${at}/${name}`)).status, 404, name);
  for (const name of ['app.js', 'look.css', 'photo.png']) assert.equal((await get(`${at}/${name}`)).status, 200, name);
  assert.equal(pages.requestAllowed(at, 'https://cdn.test/x.js'), true);
  assert.equal(pages.requestAllowed(at, 'wss://cdn.test/x'), true);
  assert.equal(pages.requestAllowed(at, 'http://127.0.0.1:8080/'), false, 'never plain http: nothing on this computer');
  for (const other of ['', 'null', 'file://', 'https://cdn.test', `scalemax-page://w${'0'.repeat(32)}`]) assert.equal(pages.requestAllowed(other, 'https://cdn.test/x.js'), false, other);
  assert.equal((await get(connected.url)).headers.get('content-security-policy'), INTERNET_POLICY);
  assert.doesNotMatch(/connect-src ([^;]*)/.exec(INTERNET_POLICY)[1], /self|http:/);
  put('a.pdf');
  const document = await ask('document', { path: 'a.pdf' });
  await assert.rejects(ask('internet', { token: document.token, on: true }), refused('NOT_PAGE'));
  assert.equal(pages.requestAllowed(origin(document.url), 'https://cdn.test/x.js'), false);
  await ask('close', { token: connected.token });
  assert.deepEqual(forgotten, [at], 'what a page stored goes with it');
  assert.equal(pages.requestAllowed(at, 'https://cdn.test/x.js'), false);
});

test('the window is on the network only while a page may use it', async (t) => {
  const { ask, network } = setup(t);
  const connected = async () => ask('internet', { token: (await ask('code', { html: 'x' })).token, on: true });
  await ask('code', { html: 'x' });
  assert.deepEqual(network, []);
  const first = await connected();
  assert.deepEqual(network, [true], 'before the page loads');
  const second = await connected();
  await ask('close', { token: first.token });
  await new Promise(setImmediate);
  assert.deepEqual(network, [true]);
  await ask('close', { token: second.token });
  await new Promise(setImmediate);
  assert.deepEqual(network, [true, false]);
});

test('a frame goes nowhere but to a page that is open', async (t) => {
  const { put, ask, pages } = setup(t);
  put('index.html');
  const { url } = await ask('web', { path: 'index.html' });
  for (const address of [url, `${origin(url)}/other.html`, `blob:${origin(url)}/x`, 'about:blank', 'about:srcdoc']) assert.equal(pages.navigationAllowed(address), true, address);
  for (const address of ['https://example.test/', 'file:///etc/hosts', 'data:text/html,x', 'javascript:1', 'scalemax-media://m-1/', `scalemax-page://w${'f'.repeat(32)}/`, 'blob:https://example.test/x', '', null]) assert.equal(pages.navigationAllowed(address), false, String(address));
});

test('the HTML of a code block, with the blocks around it', async (t) => {
  const { ask, get } = setup(t);
  const { url, remote, name } = await ask('code', { html: '<h1>Hi</h1>', files: { 'style.css': 'a', './js/app.js': 'b', '../up.js': 'c', bad: 3 } });
  assert.deepEqual([remote, name], [false, 'Preview']);
  const at = origin(url);
  assert.match((await get(url)).text, /^<!doctype html>.*<h1>Hi<\/h1>$/s, 'a piece becomes a page');
  assert.equal((await get(`${at}/style.css`)).text, 'a');
  assert.equal((await get(`${at}/js/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
  for (const place of ['/up.js', '/../up.js', '/bad', '/etc/hosts']) assert.equal((await get(at + place)).status, 404, place);
  await assert.rejects(ask('code', { html: '  ' }), refused('EMPTY'));
  for (const bad of [null, {}, { html: 3 }, { html: 'x'.repeat(LIMITS.htmlChars + 1) }]) await assert.rejects(ask('code', bad), refused('TOO_LARGE'));
  const whole = '<!DOCTYPE html><html><body>x</body></html>';
  assert.equal(wholePage(whole), whole);
  // The oldest ones make room.
  for (let count = 0; count < LIMITS.tokens; count += 1) await ask('code', { html: 'x' });
  assert.equal((await get(url)).status, 404);
});

test('whether a page needs the internet', () => {
  for (const html of [
    '<script src="https://cdn.test/a.js"></script>', '<link rel=stylesheet href=//cdn.test/a.css>', '<style>@import "https://x.test/a.css"</style>',
    '<style>a{background:url(https://x.test/a.png)}</style>', '<script type="module">import x from "https://x.test/a.js"</script>', '<script>fetch("https://x.test")</script>',
    '<script type="importmap">{"imports":{"three":"https://x.test/three.js"}}</script>',
  ]) assert.equal(usesInternet(html), true, html);
  for (const html of [
    '', '<a href="https://x.test">x</a>', '<!-- <script src="https://x.test"></script> -->', '<link rel="canonical" href="https://x.test">', '<svg xmlns="http://www.w3.org/2000/svg"/>',
    '<script src="app.js"></script>', '<p>https://x.test</p>', '<script>const site = "https://x.test"</script>',
  ]) assert.equal(usesInternet(html), false, html);
});
