'use strict';

// The ScaleMax Browser's own proxy: Chromium sends every request of the `persist:agent-browser`
// session here (session.setProxy), so the address a page reaches is the one ScaleMax checked.
// Without it Chromium resolves names itself, and a name that answered our lookup with a public
// address could answer Chromium's with 192.168.x.x or 169.254.169.254 (DNS rebinding).
//
// It listens on 127.0.0.1 on a random port and answers only requests that carry its random
// credential (the session supplies it through the proxy-auth `login` event), so no other program
// on this computer can use it. CONNECT (https, WebSockets) and plain http are handled; each host is
// resolved once with the guarded lookup of lib/web-tools.cjs, anything that is not a public
// address is refused, and the connection goes to exactly the address that was checked. Loopback
// dev previews never come here: Chromium sends localhost, 127.0.0.1 and [::1] directly (its
// built-in bypass rules), and the request filter in lib/browser.cjs decides about them.

const dns = require('node:dns').promises;
const http = require('node:http');
const net = require('node:net');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { privateAddress, guardedLookup } = require('./web-tools.cjs');

const LIMITS = { connectMs: 15_000, idleMs: 120_000, headerBytes: 16 * 1024 };

function deny(socket, status, text) {
  if (socket.destroyed) return;
  const body = `${text}\n`;
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

/** host:port of a CONNECT target, or null. */
function connectTarget(value) {
  const text = String(value || '');
  const match = /^\[([0-9a-fA-F:.%]+)\]:(\d{1,5})$/.exec(text) || /^([^:\s/[\]]+):(\d{1,5})$/.exec(text);
  if (!match) return null;
  const port = Number(match[2]);
  return port > 0 && port < 65536 ? { host: match[1].toLowerCase(), port } : null;
}

/**
 * @param {{ lookup?: Function, isPrivate?: (address: string) => boolean }} [options]
 *   `isPrivate` is for tests only (a loopback test server marked public); main never passes it.
 */
function createBrowserProxy({ lookup = dns.lookup, isPrivate = privateAddress } = {}) {
  const username = `sm-${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  const expected = Buffer.from(`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
  const sockets = new Set();
  let server = null;
  let port = 0;

  function authorized(request) {
    const given = Buffer.from(String(request.headers['proxy-authorization'] || ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** The checked address for a host: an address literal or one lookup, every answer public. */
  function resolve(host) {
    const bare = host.replace(/^\[|\]$/g, '');
    if (net.isIP(bare)) {
      return isPrivate(bare)
        ? Promise.reject(Object.assign(new Error('private'), { code: 'PRIVATE_ADDRESS' }))
        : Promise.resolve({ address: bare, family: net.isIP(bare) });
    }
    return new Promise((done, fail) => {
      guardedLookup(lookup, isPrivate)(bare, {}, (error, address, family) => (error ? fail(error) : done({ address, family })));
    });
  }

  function refusal(error) {
    return error?.code === 'PRIVATE_ADDRESS'
      ? ['403 Forbidden', 'ScaleMax Browser: that address is not on the public internet.']
      : ['502 Bad Gateway', 'ScaleMax Browser: that site could not be found.'];
  }

  function track(socket) {
    sockets.add(socket);
    socket.setTimeout(LIMITS.idleMs, () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }

  function onConnect(request, client, head) {
    track(client);
    if (!authorized(request)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="ScaleMax Browser"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = connectTarget(request.url);
    if (!target) return deny(client, '400 Bad Request', 'Bad CONNECT target.');
    resolve(target.host).then(({ address }) => {
      if (client.destroyed) return;
      const upstream = net.connect({ host: address, port: target.port });
      track(upstream);
      const timer = setTimeout(() => upstream.destroy(), LIMITS.connectMs);
      upstream.once('connect', () => {
        clearTimeout(timer);
        // Checked once more where it landed.
        if (isPrivate(upstream.remoteAddress || address)) {
          upstream.destroy();
          return deny(client, '403 Forbidden', 'ScaleMax Browser: that address is not on the public internet.');
        }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
        return undefined;
      });
      upstream.once('error', () => {
        clearTimeout(timer);
        deny(client, '502 Bad Gateway', 'ScaleMax Browser: the site could not be reached.');
      });
      upstream.once('close', () => { clearTimeout(timer); client.destroy(); });
      client.once('close', () => upstream.destroy());
    }, (error) => deny(client, ...refusal(error)));
    return undefined;
  }

  function onRequest(request, response) {
    track(request.socket);
    if (!authorized(request)) {
      response.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="ScaleMax Browser"', 'Content-Length': '0', Connection: 'close' });
      response.end();
      return;
    }
    let url;
    try {
      url = new URL(request.url);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== 'http:') {
      response.writeHead(400, { 'Content-Type': 'text/plain', Connection: 'close' });
      response.end('Only absolute http addresses go through this proxy.\n');
      return;
    }
    resolve(url.hostname).then(({ address, family }) => {
      const headers = { ...request.headers };
      for (const name of Object.keys(headers)) if (/^proxy-/i.test(name)) delete headers[name];
      headers.host = url.host;
      const upstream = http.request({
        host: address, family, port: url.port || 80, method: request.method, path: `${url.pathname}${url.search}`, headers, agent: false,
      }, (answer) => {
        response.writeHead(answer.statusCode || 502, answer.rawHeaders.length ? answer.headers : {});
        answer.pipe(response);
      });
      upstream.on('socket', (socket) => {
        socket.once('connect', () => {
          if (socket.remoteAddress && isPrivate(socket.remoteAddress)) upstream.destroy(Object.assign(new Error('private'), { code: 'PRIVATE_ADDRESS' }));
        });
      });
      upstream.setTimeout(LIMITS.connectMs, () => upstream.destroy());
      upstream.on('error', (error) => {
        if (response.headersSent) { response.destroy(); return; }
        const [status, text] = refusal(error.code === 'PRIVATE_ADDRESS' ? error : { code: 'DNS' });
        response.writeHead(Number(status.slice(0, 3)), { 'Content-Type': 'text/plain', Connection: 'close' });
        response.end(`${text}\n`);
      });
      request.pipe(upstream);
    }, (error) => {
      const [status, text] = refusal(error);
      response.writeHead(Number(status.slice(0, 3)), { 'Content-Type': 'text/plain', Connection: 'close' });
      response.end(`${text}\n`);
    });
  }

  return {
    username,
    /** Starts listening on 127.0.0.1 (once); resolves { host, port }. */
    async start() {
      if (server) return { host: '127.0.0.1', port };
      // The target is in the request line (CONNECT host:port, or an absolute URL), not in Host.
      server = http.createServer({ maxHeaderSize: LIMITS.headerBytes, requireHostHeader: false }, onRequest);
      server.on('connect', onConnect);
      server.on('clientError', (_error, socket) => socket.destroy());
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      port = server.address().port;
      return { host: '127.0.0.1', port };
    },
    /** The credential for a proxy-auth challenge from exactly this proxy, else null. */
    credentials(authInfo) {
      if (!server || !authInfo || authInfo.isProxy !== true) return null;
      const host = String(authInfo.host || '').replace(/^\[|\]$/g, '');
      if ((host !== '127.0.0.1' && host !== 'localhost') || Number(authInfo.port) !== port) return null;
      return { username, password };
    },
    /** The `proxyRules` for session.setProxy: every scheme through this proxy (WebSockets use CONNECT). */
    rules() {
      return `127.0.0.1:${port}`;
    },
    port: () => port,
    close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      const closing = server;
      server = null;
      return closing ? new Promise((resolve) => closing.close(() => resolve())) : Promise.resolve();
    },
  };
}

module.exports = { createBrowserProxy, connectTarget, LIMITS };
