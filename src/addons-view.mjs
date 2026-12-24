/**
 * What Add-ons shows, worked out without a page: the line of an app or a tool ("Search, read,
 * draft and send mail"), which cards of this computer are left out, the rows of Tools, and the
 * add-ons of one chat for the + menu. src/addons-ui.js and src/hub-ui.js draw it.
 */

/**
 * The connectors of this computer that only keep a token: no chat ever uses it, so they are not
 * listed, except one that has a token saved (so it can be removed). The same list as
 * lib/add-ons.cjs TOKEN_ONLY_CONNECTORS, which a page cannot load; test/addons-view.test.mjs
 * compares the two.
 */
export const TOKEN_ONLY_CONNECTORS = Object.freeze([
  'docker-hub', 'onedrive', 'trello', 'asana', 'slack', 'discord', 'microsoft-teams', 'zoom', 'twilio', 'sendgrid', 'postgresql',
  'mysql', 'mongodb', 'firebase', 'aws', 'azure', 'google-cloud', 'shopify', 'hubspot', 'salesforce', 'figma', 'make',
]);

// What the tools of an app do, verbs first, with what they can change. Canva, Stripe, Vercel, Supabase,
// Intercom and Dropbox: from the tool lists their makers publish, read in December 2026. The others:
// from what the makers say about their servers; check a line when such a list is at hand.
const LINES = Object.freeze({
  github: 'Read code, open and change issues and pull requests',
  notion: 'Search, read and write pages and databases',
  linear: 'Read, create and change issues and projects',
  atlassian: 'Search, create and change Jira issues and Confluence pages',
  sentry: 'Read errors and releases, change issues and projects',
  canva: 'Search, create, change and export designs',
  stripe: 'Read payments and customers, create invoices, refunds and transfers',
  vercel: 'Read logs, change projects, deployments, domains and settings',
  supabase: 'Run SQL, change tables, create projects and deploy functions',
  netlify: 'Create, change and deploy sites',
  airtable: 'Read and change records, tables and bases',
  intercom: 'Read conversations and contacts, write notes and articles',
  zapier: 'Run the actions you set up in Zapier',
  dropbox: 'Search, read, create, move, share and delete files',
});
// The sign-ins of this computer. Google's three have tools of the app itself (lib/google-tools.cjs).
const LOCAL_LINES = Object.freeze({
  ...LINES,
  gmail: 'Search, read, draft and send mail',
  'google-drive': 'Search, read and upload files',
  'google-calendar': 'Read, add and change events',
  jira: 'Search, create and change issues',
  confluence: 'Search, read and write pages',
  cloudflare: 'Read Workers, create and delete KV, R2 and D1 storage, run SQL',
});
// The apps of the ScaleMax key. Its Google tools are others: mail is drafted there, never sent.
const KEY_LINES = Object.freeze({
  ...LINES,
  gmail: 'Search and read mail, write drafts',
  'google-drive': 'Search and read files, create new ones and change those',
  'google-calendar': 'Read, add and change events',
  'google-docs': 'Search, read, create and change documents',
  'google-sheets': 'Search, read, create and change spreadsheets',
  'google-slides': 'Search, read and create presentations',
});

/** One line about an app: ours where the tools are known, else the catalogue's own words. `local`: signed in on this computer. */
export function appLine(app, { local = false } = {}) {
  const lines = local ? LOCAL_LINES : KEY_LINES;
  if (!app?.custom && Object.hasOwn(lines, app?.id)) return lines[app.id];
  return String(app?.description || '').trim().replace(/\.$/, '');
}

/** A text for comparing: small letters, accents aside. */
export function folded(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Whether every word of a search stands in what a row says of itself. */
export function matchesWords(query, ...texts) {
  const text = folded(texts.filter(Boolean).join(' '));
  return folded(query).split(/\s+/).filter(Boolean).every((word) => text.includes(word));
}

/** "2,600" for a number of tokens, '' when it is not known. */
export function tokensText(tokens) {
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens.toLocaleString('en-US') : '';
}

// ---- Add-ons > Tools -----------------------------------------------------------------------------

/**
 * The tools that come with ScaleMax and wait until a chat needs them. `line`: what they do;
 * `about`: what the dialog adds, `missing`: what to say while they cannot be used.
 */
export const TOOLS = Object.freeze([
  Object.freeze({
    id: 'documents', name: 'Documents', line: 'Make and change Word, Excel, PowerPoint and PDF files',
    about: 'It writes in the chat\'s folder and asks first, as your permission says. Reading these files needs no add-on.',
    missing: 'Works in a chat that has a folder',
  }),
  Object.freeze({
    id: 'browser', name: 'Browser', line: 'Open web pages in a window you can watch, click and type there',
    about: 'It opens public pages and your own servers on this computer, in a window of its own. Clicking and typing ask first unless the permission is Never. It never types passwords or card numbers: you do that in the window. A download asks before it is saved in the chat\'s folder.',
    missing: '',
  }),
  Object.freeze({
    id: 'computer', name: 'Clipboard and apps', line: 'Read and fill the clipboard, open files in their own app',
    about: 'The clipboard can hold something private, so reading it asks first unless the permission is Never.',
    missing: '',
  }),
  Object.freeze({
    id: 'specs', name: 'Specs', line: 'Write and follow plans for a feature: requirements, design, tasks',
    about: 'They are files in .scalemax/specs of the chat\'s folder.',
    missing: 'Works in a folder that has specs',
  }),
]);

/** The rows of Tools: TOOLS with what main says of each ({ there, on, always, tokens }); null while it has not answered. */
export function toolRows(list) {
  const known = new Map((Array.isArray(list) ? list : []).map((item) => [item?.id, item]));
  return TOOLS.map((tool) => {
    const item = known.get(tool.id);
    return {
      ...tool, known: Boolean(item), on: item ? item.on !== false : true, always: item?.always === true, there: item?.there === true,
      tools: Number.isSafeInteger(item?.tools) ? item.tools : 0, tokens: Number.isSafeInteger(item?.tokens) ? item.tokens : null,
    };
  });
}

// ---- The add-ons of one chat ------------------------------------------------------------------------

const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []);

/** The ids a chat's replies have switched on, oldest first. */
export function usedAddOns(task) {
  const used = [];
  for (const message of Array.isArray(task?.messages) ? task.messages : []) {
    for (const item of Array.isArray(message?.addOns) ? message.addOns : []) {
      if (typeof item?.id === 'string' && !used.includes(item.id)) used.push(item.id);
    }
  }
  return used;
}

const STATE_ORDER = { used: 0, ready: 1, off: 2 };
/** The words behind a name in the + menu: only what its switch does not say already. */
export const CHAT_STATES = Object.freeze({ used: 'In use', ready: '', off: '' });

/**
 * The add-ons one chat may use, for the + menu: [{ id, name, state: 'used' | 'ready' | 'off' }], those
 * in use first. One that cannot be used at all (not connected, no folder) is left out. The chat's own
 * choice counts before the one for all chats.
 */
export function chatAddOns(list, task) {
  const off = ids(task?.addOns?.off);
  const on = ids(task?.addOns?.on);
  const used = usedAddOns(task);
  return (Array.isArray(list) ? list : []).filter((item) => item && typeof item.id === 'string' && item.there === true).map((item) => {
    const allowed = !off.includes(item.id) && (item.on !== false || on.includes(item.id));
    const own = TOOLS.find((tool) => tool.id === item.id);
    return { id: item.id, name: own?.name || item.name || item.id, state: !allowed ? 'off' : used.includes(item.id) ? 'used' : 'ready' };
  }).map((item, index) => ({ item, index })).sort((a, b) => STATE_ORDER[a.item.state] - STATE_ORDER[b.item.state] || a.index - b.index).map(({ item }) => item);
}

/**
 * A chat's choice after one add-on is switched (`item`: { id, on }, `on` as for all chats): { off, on }
 * for task.addOns, or null when nothing differs from the choice for all chats.
 */
export function chatChoice(task, item, wanted) {
  const off = ids(task?.addOns?.off).filter((id) => id !== item.id);
  const on = ids(task?.addOns?.on).filter((id) => id !== item.id);
  if (!wanted) off.push(item.id);
  else if (item.on === false) on.push(item.id);
  return off.length || on.length ? { off, on } : null;
}
