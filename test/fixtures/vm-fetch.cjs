'use strict';
// Test helper for lib/vm downloads (not a test file itself).
// A fetch that answers from a table: url → { status, headers, body (string|Buffer) }.
function fakeFetch(routes, seen = []) {
  return async (url, options) => {
    seen.push({ url, options });
    const route = routes[url];
    if (!route) return { status: 404, headers: new Map(), body: { getReader: () => ({ read: async () => ({ done: true }), releaseLock() {} }), cancel: async () => {} } };
    const body = Buffer.from(route.body || '');
    let sent = false;
    const headers = new Map(Object.entries({ ...(route.headers || {}), ...(route.status === 200 ? { 'content-length': String(route.length ?? body.length) } : {}) }));
    return {
      status: route.status,
      headers: { get: (name) => headers.get(name) ?? null },
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: new Uint8Array(body) };
          },
          releaseLock() {},
        }),
        cancel: async () => {},
      },
    };
  };
}

module.exports = { fakeFetch };
