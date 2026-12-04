'use strict';

// OAuth apps that ScaleMax itself owns, so a connector can sign in with one click and no app
// registration by the user. Main process only; nothing here ever crosses the bridge.
//
// An empty clientId means the slot is off: the cards keep the "your own OAuth app" path
// (lib/oauth-catalog.cjs, Advanced in the connector dialog). The owner fills these in once a
// ScaleMax-owned client exists (the steps are in the Task 7 report):
//
//   google  A Google Cloud OAuth client of type "Desktop app" in a ScaleMax project with the
//           Gmail, Drive and Calendar APIs enabled. Desktop clients accept http://127.0.0.1 on any
//           port, so the loopback callback (port 53682) and PKCE S256 need no redirect registration.
//           Google issues desktop clients a "client secret" that its own docs say is not treated
//           as a secret for installed apps; leave clientSecret empty unless Google's token
//           endpoint refuses the exchange without it.
//
// Never commit a real client ID here without the owner's decision to ship it.
const HOSTED_CLIENTS = deepFreeze({
  google: { clientId: '', clientSecret: '' },
});

// Which hosted client serves which connector card.
const HOSTED_CONNECTORS = deepFreeze({
  gmail: 'google',
  'google-drive': 'google',
  'google-calendar': 'google',
});

// The shapes Google uses for desktop client IDs and secrets.
const CLIENT_ID_FORMATS = deepFreeze({
  google: /^[0-9]{6,32}-[a-z0-9]{16,64}\.apps\.googleusercontent\.com$/,
});
const CLIENT_SECRET_FORMATS = deepFreeze({
  google: /^GOCSPX-[A-Za-z0-9_-]{20,64}$/,
});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/**
 * Whether a hosted slot is filled in correctly: '' (off) or a value of the provider's format.
 * Returns 'off', 'on' or 'invalid'.
 */
function slotState(provider, client) {
  if (!client || typeof client !== 'object') return 'invalid';
  const clientId = typeof client.clientId === 'string' ? client.clientId : null;
  const clientSecret = client.clientSecret === undefined ? '' : client.clientSecret;
  if (clientId === null || typeof clientSecret !== 'string') return 'invalid';
  if (!clientId) return clientSecret ? 'invalid' : 'off';
  const idFormat = Object.hasOwn(CLIENT_ID_FORMATS, provider) ? CLIENT_ID_FORMATS[provider] : null;
  const secretFormat = Object.hasOwn(CLIENT_SECRET_FORMATS, provider) ? CLIENT_SECRET_FORMATS[provider] : null;
  if (!idFormat || !idFormat.test(clientId)) return 'invalid';
  if (clientSecret && (!secretFormat || !secretFormat.test(clientSecret))) return 'invalid';
  return 'on';
}

/**
 * The hosted client for one connector card ({ provider, clientId, clientSecret }), or null when
 * that card has none or its slot is off. A slot that is filled in wrongly counts as off, so a
 * typo never sends the user to a broken consent page.
 */
function hostedClientFor(connectorId, clients = HOSTED_CLIENTS) {
  if (typeof connectorId !== 'string' || !Object.hasOwn(HOSTED_CONNECTORS, connectorId)) return null;
  const provider = HOSTED_CONNECTORS[connectorId];
  const client = clients && Object.hasOwn(clients, provider) ? clients[provider] : null;
  if (slotState(provider, client) !== 'on') return null;
  return { provider, clientId: client.clientId, clientSecret: client.clientSecret || '' };
}

/** Every connector id with a hosted client that is on, mapped to its client. */
function hostedClients(clients = HOSTED_CLIENTS) {
  const result = {};
  for (const id of Object.keys(HOSTED_CONNECTORS)) {
    const client = hostedClientFor(id, clients);
    if (client) result[id] = client;
  }
  return result;
}

module.exports = { HOSTED_CLIENTS, HOSTED_CONNECTORS, CLIENT_ID_FORMATS, slotState, hostedClientFor, hostedClients };
