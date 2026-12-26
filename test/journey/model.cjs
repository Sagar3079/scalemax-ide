'use strict';
// A stand-in for the model's server: an OpenAI-compatible API on this computer that writes slowly,
// calls tools and reports usage as the real one does. What it does follows from the words of the
// newest message the user typed (SCRIPTS). Nothing here reaches the internet.
const http = require('node:http');

const MODELS = [
  { id: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', context_window: 1_000_000 },
  { id: 'gpt-5.6-luna', display_name: 'GPT-5.6 Luna', context_window: 200_000 },
].map((model) => ({ ...model, max_output_tokens: 32_000, capabilities: { chat: true, tools: true, reasoning: true }, pricing: { input_per_million: 1, output_per_million: 2, currency: 'USD' } }));

// It makes pictures, too. The second key (a word in it, see keyOf) has only the smaller chat model.
const PAINTER = { id: 'gpt-image-2', display_name: 'Image 2', capabilities: { image_generation: true, sizes: ['1024x1024'], quality: ['low'] }, pricing: { credit_usd_per_image_min: 0.01, credit_usd_per_image_max: 0.02 } };
const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const keyOf = (req) => { const key = String(req.headers.authorization || ''); return /wrong/.test(key) ? 'wrong' : /second/.test(key) ? 'second' : key ? 'first' : ''; };

// The apps of the key (GET /v1/connectors).
const APPS = [
  { id: 'notion', name: 'Notion', category: 'Productivity', connected: true, enabled: true, status: 'active', account_label: 'My shop' },
  { id: 'github', name: 'GitHub', category: 'Developer tools' },
  { id: 'linear', name: 'Linear', category: 'Productivity' },
  { id: 'stripe', name: 'Stripe', category: 'Payments' },
].map((item) => ({ description: '', auth_kind: 'oauth', available: true, ...item }));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => part?.text || '').join('\n') : '');
let made = 0;
const call = (name, args) => ({ id: `call_${made += 1}`, name, arguments: JSON.stringify(args) });
const words = (count) => Array.from({ length: count }, (_, index) => `word${index + 1}`).join(' ');

// [words of the user's message, (results of this turn's tools, request) -> the next answer].
// { thinking, text, calls, pace: ms between two pieces }
const SCRIPTS = [
  ['search box', (results) => {
    if (results.length === 0) return { thinking: 'The list is built in products.js, so I read it first.', calls: [call('workspace_read', { path: 'products.js' })], pace: 20 };
    if (results.length === 1) return { text: 'I will filter the list where it is built.', calls: [call('workspace_edit', { path: 'products.js', old_text: 'render(all);', new_text: 'render(all.filter(matches));' })], pace: 20 };
    return { text: 'The search box filters the list while you type.\n\n- It keeps the order of the list.\n- Nothing else on the page changed.', pace: 25 };
  }],
  ['delete the old prices', (results) => (results.length === 0
    ? { calls: [call('workspace_write', { path: 'prices.txt', content: 'empty\n' })], pace: 10 }
    : { text: `Plan: empty prices.txt. The file stays as it is for now.`, pace: 10 })],
  ['write six files', (results) => (results.length < 6
    ? { thinking: words(25), calls: [call('workspace_write', { path: `${results.length + 1}.txt`, content: 'x\n' })], pace: 25 }
    : { text: `Done: ${results.filter((result) => !/^Error/.test(result)).length} files written.`, pace: 5 })],
  ['tell me a long story', () => ({ thinking: 'A story, then.', text: words(260), pace: 45 })],
  ['tell me another story', () => ({ text: words(160), pace: 45 })],
  ['quick tale', () => ({ text: words(150), pace: 6 })],
  ['second tale', () => ({ text: words(90), pace: 6 })],
  ['and make it shorter', () => ({ text: 'Shorter now.', pace: 10 })],
  ['offer as a word file', (results, body) => {
    if (results.length === 0) return { calls: [call('use_addon', { id: 'documents' })], pace: 10 };
    if (results.length === 1) return { calls: [call('document_write_docx', { path: 'offer.docx', title: 'Offer', blocks: [{ type: 'paragraph', text: 'Ten chairs, 400 euros.' }] })], pace: 10 };
    return { text: `The offer is in offer.docx. (${body.tools.length} tools)`, pace: 10 };
  }],
  ['a small page', () => ({ text: 'Here it is.\n\n```html\n<!doctype html><title>Shop</title><body style="margin:0;height:100vh"><h1>My shop</h1><p>Chairs and tables.</p></body>\n```\n', pace: 0 })],
  ['read the notes', () => ({ text: `Noted. ${words(700)}`, pace: 0 })],
  ['what did we agree', (_results, body) => ({ text: body.messages.some((message) => text(message.content).includes('[ScaleMax conversation summary')) ? 'From the summary: blue chairs.' : 'From the whole chat: blue chairs.', pace: 0 })],
];

function answerFor(body) {
  const messages = body.messages || [];
  if (messages.some((message) => message.role === 'system' && text(message.content).includes('conversation compactor'))) {
    return { text: 'Summary: the user wants blue chairs. The notes were read.', pace: 0, summary: true };
  }
  // (A note of the app after a reply that broke off is not what the user typed.)
  const last = messages.findLastIndex((message) => message.role === 'user' && !/^(?:<scalemax>[\s\S]*?<\/scalemax>\s*)?\[Note from ScaleMax/.test(text(message.content)));
  const asked = text(messages[last]?.content);
  const results = messages.slice(last + 1).filter((message) => message.role === 'tool').map((message) => text(message.content));
  const script = SCRIPTS.find(([said]) => asked.includes(said));
  return script ? script[1](results, body) : { text: 'Hello from the stand-in model.', pace: 5 };
}

/**
 * Starts it. `requests` holds every body that was sent, `aborted` counts answers cut off by the app,
 * `pictures` the pictures that were asked for (and with which `key`), `listed` the keys the models were asked for with;
 * a model whose id is put in `gone` is offered no more.
 */
async function startModel() {
  const state = { requests: [], aborted: 0, pictures: [], listed: [], gone: new Set() };
  // What a server's cache holds: the start of the newest request of every chat (prompt_cache_key).
  const cache = new Map();
  const usageOf = (body, output, thinking) => {
    const sent = JSON.stringify([body.tools || [], body.messages]);
    const before = cache.get(body.prompt_cache_key) || '';
    let same = 0;
    while (same < before.length && same < sent.length && before[same] === sent[same]) same += 1;
    if (body.prompt_cache_key) cache.set(body.prompt_cache_key, sent);
    const input = Math.ceil(sent.length / 4);
    return {
      prompt_tokens: input, completion_tokens: output + thinking, total_tokens: input + output + thinking,
      prompt_tokens_details: { cached_tokens: same >= 4096 ? Math.floor(same / 4 / 128) * 128 : 0 },
      completion_tokens_details: { reasoning_tokens: thinking },
    };
  };
  const server = http.createServer(async (req, res) => {
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const key = keyOf(req);
    if (req.url.endsWith('/models')) state.listed.push(key);
    if (key === 'wrong') return json(401, { error: { message: 'Unknown key.', code: 'invalid_credentials' } });
    const models = [...(key === 'second' ? MODELS.slice(1) : MODELS), ...(key === 'second' ? [] : [PAINTER])].filter((model) => !state.gone.has(model.id));
    // (Without a key it lists them too, as the real one does.)
    if (req.method === 'GET' && req.url.endsWith('/models')) return json(200, { data: models });
    if (req.method === 'GET' && req.url.endsWith('/usage')) return json(200, { key: { mode: 'credit' }, credits: { remaining: key === 'second' ? 0.75 : 12.4 }, balance_status: { level: 'ok' } });
    if (req.method === 'GET' && req.url.endsWith('/connectors')) return json(200, { connectors: APPS });
    // (What somebody said into the microphone.)
    if (req.method === 'POST' && req.url.endsWith('/audio/transcriptions')) { req.resume(); return json(200, { text: 'ten blue chairs' }); }
    if (req.method !== 'POST' || !/\/(?:chat\/completions|images\/generations)$/.test(req.url)) return json(404, { error: { message: 'not found' } });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (req.url.endsWith('/images/generations')) {
      state.pictures.push({ ...body, key });
      return json(200, { data: [{ b64_json: PICTURE }] });
    }
    if (!models.some((model) => model.id === body.model)) return json(404, { error: { message: `The model ${body.model} does not exist`, code: 'model_not_found' } });
    const answer = answerFor(body);
    state.requests.push({ body, summary: answer.summary === true });
    const usage = usageOf(body, Math.ceil(((answer.text || '').length + (answer.calls || []).reduce((sum, item) => sum + item.arguments.length, 0)) / 4), Math.ceil((answer.thinking || '').length / 4));
    if (body.stream !== true) {
      return json(200, { model: body.model, choices: [{ message: { role: 'assistant', content: answer.text || null }, finish_reason: 'stop' }], usage });
    }
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) { gone = true; state.aborted += 1; } });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const pieces = (value, key) => (value || '').match(/\s*\S+|\s+$/g)?.map((piece) => ({ [key]: piece })) || [];
    const deltas = [...pieces(answer.thinking, 'reasoning_content'), ...pieces(answer.text, 'content')];
    (answer.calls || []).forEach((item, index) => {
      deltas.push({ tool_calls: [{ index, id: item.id, type: 'function', function: { name: item.name, arguments: '' } }] });
      for (const part of item.arguments.match(/.{1,12}/gs)) deltas.push({ tool_calls: [{ index, function: { arguments: part } }] });
    });
    for (const delta of deltas) {
      if (gone) return undefined;
      send(delta);
      if (answer.pace) await wait(answer.pace);
    }
    send({}, answer.calls ? 'tool_calls' : 'stop');
    res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: body.model, choices: [], usage })}\n\n`);
    return res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { ...state, state, port: server.address().port, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

module.exports = { startModel, SCRIPTS };
