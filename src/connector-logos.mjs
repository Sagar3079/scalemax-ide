// The logo files in src/connector-logos/, one per connector id: the apps of the ScaleMax key
// (the website's Connector Hub) and the connectors kept on this computer. The list is written
// together with the files. Each is the brand's own icon as a square PNG of at most 128 px; where
// each came from is recorded in the site repository, docs/operations/connector-logos.md.
// They are part of the app: nothing is fetched to draw a card. An id that is not listed (a new
// app on the website, a server added by address) shows its initials instead.
export const CONNECTOR_LOGO_IDS = new Set([
  'notion', 'github', 'google-drive', 'gmail', 'google-calendar', 'google-docs', 'google-sheets', 'google-slides',
  'slack', 'linear', 'atlassian', 'asana', 'airtable', 'canva', 'gamma', 'figma', 'hubspot', 'stripe', 'paypal',
  'square', 'sentry', 'supabase', 'vercel', 'netlify', 'cloudflare', 'neon', 'prisma', 'gitlab', 'intercom',
  'monday', 'miro', 'clickup', 'todoist', 'calendly', 'webflow', 'wix', 'zapier', 'fireflies', 'granola', 'box',
  'semgrep', 'globalping', 'elevenlabs', 'heygen', 'higgsfield', 'cloudinary', 'moda', 'lucid', 'mermaid-chart',
  'trello', 'hive', 'coda', 'guru', 'jotform', 'tally', 'bitly', 'cal-com', 'egnyte', 'tldv', 'fathom', 'circleback',
  'krisp', 'otter', 'apollo', 'clay', 'attio', 'close', 'outreach', 'gong', 'common-room', 'klaviyo', 'customer-io',
  'supermetrics', 'pylon', 'plain', 'razorpay', 'pine-labs', 'dodo-payments', 'ramp', 'mercury',
  'financial-datasets', 'twelve-data', 'morningstar', 'zerodha-kite', 'upstox', 'swiggy-food', 'swiggy-instamart',
  'swiggy-dineout', 'zomato', 'posthog', 'mixpanel', 'amplitude', 'statsig', 'launchdarkly', 'datadog', 'grafana',
  'honeycomb', 'axiom', 'cloudflare-observability', 'cloudflare-radar', 'cloudflare-browser', 'railway', 'render',
  'pulumi', 'planetscale', 'clickhouse', 'motherduck', 'postman', 'jam', 'buildkite', 'expo', 'stytch', 'replicate',
  'wordpress-com', 'contentful', 'sanity', 'make', 'apify', 'tavily', 'bright-data', 'firecrawl', 'consensus',
  'scholar-gateway', 'huggingface', 'deepwiki', 'context7', 'exa', 'microsoft-learn', 'cloudflare-docs',
  'aws-knowledge', 'astro-docs', 'svelte', 'gitmcp', 'coingecko', 'crypto-com', 'kiwi', 'trivago', 'arca',
  'open-targets', 'jina', 'socket', 'openai-docs', 'langchain-docs', 'mcp-docs', 'nuxt', 'docker-hub', 'onedrive',
  'dropbox', 'jira', 'confluence', 'discord', 'microsoft-teams', 'zoom', 'twilio', 'sendgrid', 'postgresql', 'mysql',
  'mongodb', 'firebase', 'aws', 'azure', 'google-cloud', 'shopify', 'salesforce',
]);

// Dark marks on nothing: on the dark theme they get a light ground (hub.css .is-dark).
export const DARK_LOGO_IDS = new Set(['gitmcp', 'launchdarkly', 'pine-labs', 'planetscale', 'razorpay', 'render']);

/** The picture for a connector as an address the page can load, or '' when there is none. */
export function connectorLogo(id) {
  return CONNECTOR_LOGO_IDS.has(id) ? `connector-logos/${id}.png` : '';
}
