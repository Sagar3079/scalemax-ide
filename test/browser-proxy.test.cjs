'use strict';

// The ScaleMax Browser's proxy (lib/browser-proxy.cjs) with real loopback sockets: the address a
// page reaches is the one checked, private answers and literals are refused, and only ScaleMax's
// own credential is let through. A test server on 127.0.0.1 stands in for a public site (the test
// marks that one address public).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { createBrowserProxy, connectTarget } = require('../lib/browser-proxy.cjs');
const { privateAddress } = require('../lib/web-tools.cjs');
const { checkAddress } = require('../lib/browser.cjs');

const markPublic = (address) => (address === '127.0.0.1' ? false : privateAddress(address));

async function site() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(`hello from ${request.headers.host}${request.url}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function basic(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/** Sends raw text to the proxy and collects everything it answers until it closes or `until` matches. */
function exchange(port, text, until = null) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let answer = '';
    socket.on('data', (chunk) => {
      answer += chunk.toString('latin1');
      if (until && until.test(answer)) {
        socket.destroy();
        resolve(answer);
      }
    });
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
    socket.write(text);
  });
}

async function proxyWith(lookup) {
  const proxy = createBrowserProxy({ lookup, isPrivate: markPublic });
  const { port } = await proxy.start();
  const credential = proxy.credentials({ isProxy: true, host: '127.0.0.1', port });
  return { proxy, port, auth: basic(credential.username, credential.password) };
}

test('CONNECT reaches exactly the address that was checked', async () => {
  const target = await site();
  const looked = [];
  const { proxy, port, auth } = await proxyWith(async (host) => { looked.push(host); return [{ address: '127.0.0.1', family: 4 }]; });
  try {
    const answer = await exchange(port,
      `CONNECT site.example:${target.port} HTTP/1.1\r\nHost: site.example:${target.port}\r\nProxy-Authorization: ${auth}\r\n\r\nGET /page HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n`,
      /hello from site\.example\/page/);
    assert.match(answer, /^HTTP\/1\.1 200 Connection Established/);
    assert.match(answer, /hello from site\.example\/page/);
    assert.deepEqual(looked, ['site.example']);
  } finally {
    await proxy.close();
    target.server.close();
  }
});

test('plain http through the proxy works, with the proxy headers removed', async () => {
  const target = await site();
  const seen = [];
  target.server.on('request', (request) => seen.push(request.headers));
  const { proxy, port, auth } = await proxyWith(async () => [{ address: '127.0.0.1', family: 4 }]);
  try {
    const answer = await exchange(port, `GET http://site.example:${target.port}/x?y=1 HTTP/1.1\r\nHost: site.example:${target.port}\r\nProxy-Authorization: ${auth}\r\nConnection: close\r\n\r\n`, /hello from/);
    assert.match(answer, /^HTTP\/1\.1 200/);
    assert.match(answer, /hello from site\.example:\d+\/x\?y=1/);
    assert.equal(seen[0]['proxy-authorization'], undefined);
  } finally {
    await proxy.close();
    target.server.close();
  }
});

test('a name that answered public to the first lookup and private to the proxy is refused (DNS rebinding)', async () => {
  const target = await site();
  let calls = 0;
  const rebinding = async () => {
    calls += 1;
    return calls === 1 ? [{ address: '93.184.215.14', family: 4 }] : [{ address: '192.168.1.5', family: 4 }];
  };
  // ScaleMax's own check (browser_navigate) sees the public answer …
  assert.equal((await checkAddress('https://rebind.example/', { lookup: rebinding })).url.host, 'rebind.example');
  const { proxy, port, auth } = await proxyWith(rebinding);
  try {
    // … the proxy, which makes the connection, sees the private one and refuses it.
    const answer = await exchange(port, `CONNECT rebind.example:443 HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    assert.match(answer, /^HTTP\/1\.1 403/);
    const mixed = await exchange(port, `GET http://rebind.example/ HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    assert.match(mixed, /^HTTP\/1\.1 403/);
  } finally {
    await proxy.close();
    target.server.close();
  }
});

test('address literals in private ranges are refused without connecting', async () => {
  const { proxy, port, auth } = await proxyWith(async () => { throw new Error('no lookup for literals'); });
  try {
    for (const host of ['10.0.0.1:80', '169.254.169.254:80', '[::ffff:192.168.0.1]:443', '[fd00::1]:443', '127.0.0.2:3000']) {
      const answer = await exchange(port, `CONNECT ${host} HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
      assert.match(answer, /^HTTP\/1\.1 403/, host);
    }
    const metadata = await exchange(port, `GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    assert.match(metadata, /^HTTP\/1\.1 403/);
  } finally {
    await proxy.close();
  }
});

test('only ScaleMax\'s own credential is let through', async () => {
  const target = await site();
  const { proxy, port } = await proxyWith(async () => [{ address: '127.0.0.1', family: 4 }]);
  try {
    for (const header of ['', `Proxy-Authorization: ${basic(proxy.username, 'wrong')}\r\n`, `Proxy-Authorization: ${basic('someone', 'else')}\r\n`]) {
      const tunnel = await exchange(port, `CONNECT site.example:${target.port} HTTP/1.1\r\n${header}\r\n`);
      assert.match(tunnel, /^HTTP\/1\.1 407/);
      assert.match(tunnel, /Proxy-Authenticate: Basic/);
      const plain = await exchange(port, `GET http://site.example:${target.port}/ HTTP/1.1\r\n${header}Connection: close\r\n\r\n`);
      assert.match(plain, /^HTTP\/1\.1 407/);
    }
    // The credential is handed out only for this proxy's own challenge.
    assert.equal(proxy.credentials({ isProxy: false, host: '127.0.0.1', port }), null);
    assert.equal(proxy.credentials({ isProxy: true, host: '127.0.0.1', port: port + 1 }), null);
    assert.equal(proxy.credentials({ isProxy: true, host: 'evil.example', port }), null);
    assert.equal(proxy.rules(), `127.0.0.1:${port}`);
  } finally {
    await proxy.close();
    target.server.close();
  }
});

test('CONNECT targets are parsed strictly', () => {
  assert.deepEqual(connectTarget('example.com:443'), { host: 'example.com', port: 443 });
  assert.deepEqual(connectTarget('[2606:4700::1]:443'), { host: '2606:4700::1', port: 443 });
  for (const value of ['example.com', 'example.com:0', 'example.com:99999', 'http://example.com:80', 'a b:80', '']) assert.equal(connectTarget(value), null, value);
});
