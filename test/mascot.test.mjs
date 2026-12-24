import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { companionStateFor, headSize, renderHead, taskMascotState } from '../src/mascot.js';
import { createReply, applyProgress } from '../src/reply-ui.js';
import { companionHead } from '../src/pixel-characters.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

class FakeElement {
  constructor(namespace, tag) {
    Object.assign(this, { namespace, tag, attributes: new Map(), children: [] });
  }

  setAttribute(name, value) {
    assert.equal(typeof value, 'string', `${name} is set as a string`);
    this.attributes.set(name, value);
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }
}

test('the head is a decorative SVG: body, face and light, back to front', (t) => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { createElementNS: (namespace, tag) => new FakeElement(namespace, tag) };
  t.after(() => { if (had) Object.defineProperty(globalThis, 'document', had); else delete globalThis.document; });
  const svg = renderHead();
  assert.deepEqual([svg.tag, svg.namespace], ['svg', SVG_NS]);
  assert.deepEqual(['viewBox', 'width', 'height', 'aria-hidden', 'focusable', 'class'].map((name) => svg.attributes.get(name)),
    ['0 0 8 8', '16', '16', 'true', 'false', 'pixel-art mascot']);
  assert.deepEqual(svg.children.map((node) => node.attributes.get('class')), ['mascot-body', 'mascot-face', 'mascot-light']);
  assert.ok(svg.children.every((node) => node.children.length > 0));
});

test('a live reply maps to thinking, working and waiting as it goes', () => {
  const R = 'chat-t1-1';
  const reply = createReply({ taskId: 't1', requestId: R, thinking: true });
  const step = (event) => applyProgress(reply, { requestId: R, ...event });
  assert.equal(companionStateFor(reply), 'thinking', 'nothing written yet');
  step({ phase: 'thinking', round: 0 });
  step({ phase: 'delta', kind: 'reasoning', text: 'Hmm.' });
  assert.equal(companionStateFor(reply), 'thinking', 'its thinking is still thinking');
  step({ phase: 'delta', kind: 'text', text: 'Let me look.' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'preparing', serverId: 'Workspace', toolName: 'write_file' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'approval', callId: 'step-1', title: 'Wrote a.md', serverId: 'Workspace', toolName: 'write_file' });
  assert.equal(companionStateFor(reply), 'waiting');
  step({ phase: 'tool', callId: 'step-1', title: 'Wrote a.md', serverId: 'Workspace', toolName: 'write_file' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'tool-done', callId: 'step-1', ok: true });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'thinking', round: 1 });
  assert.equal(companionStateFor(reply), 'thinking', 'waiting for the model again');
  step({ phase: 'retry', attempt: 1 });
  assert.equal(companionStateFor(reply), 'thinking');
  // A subagent asking for approval makes the whole reply wait for the user.
  step({ phase: 'tool', callId: 'step-2', title: 'Subagent: Look', serverId: 'Agents', toolName: 'agent_task' });
  step({ phase: 'subagent', callId: 'step-2', status: 'running', description: 'Look', kind: 'explore' });
  assert.equal(companionStateFor(reply), 'working');
  step({ phase: 'subagent', callId: 'step-2', event: { phase: 'approval', callId: 'step-1', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' } });
  assert.equal(companionStateFor(reply), 'waiting');
  assert.equal(companionStateFor(reply.items.find((item) => item.agent).agent), 'waiting', 'and its teammate');
  step({ phase: 'subagent', callId: 'step-2', event: { phase: 'tool', callId: 'step-1', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' } });
  assert.equal(companionStateFor(reply), 'working');
  // Image and video generation.
  const media = createReply({ taskId: 't1', requestId: 'media-1', kind: 'media', mediaKind: 'video' });
  assert.equal(companionStateFor(media), 'working');
  media.mediaPhase = 'queued';
  assert.equal(companionStateFor(media), 'thinking');
});

test('outcomes, subagent statuses and sidebar tasks map to their states', () => {
  assert.equal(companionStateFor({ outcome: 'done' }), 'done');
  for (const outcome of ['failed', 'stopped', 'closed']) assert.equal(companionStateFor({ outcome }), 'error', outcome);
  assert.equal(companionStateFor({ outcome: 'weird' }), 'idle');
  assert.deepEqual(['queued', 'running', 'done', 'failed', 'stopped'].map((status) => companionStateFor({ status })),
    ['queued', 'working', 'done', 'error', 'stopped']);
  assert.equal(companionStateFor({ status: 'running', phase: 'approval' }), 'waiting');
  assert.equal(companionStateFor({ status: 'exploded' }), 'idle');
  for (const input of [undefined, null, 'working', 42, [], {}, { phase: 7 }, new Proxy({}, { get() { throw new Error('trap'); } })]) {
    assert.equal(companionStateFor(input), 'idle');
  }

  const reply = createReply({ taskId: 't', requestId: 'r' });
  applyProgress(reply, { phase: 'approval', callId: 'c', title: 'Ran ls', serverId: 'Workspace', toolName: 'run_command' });
  assert.equal(taskMascotState({ reply }), 'waiting', 'a task whose approval is pending waits for you');
  assert.equal(taskMascotState({ unread: true }), 'done', 'finished while away');
  assert.equal(taskMascotState({ unread: true, failed: true }), 'error');
  assert.equal(taskMascotState({}), null, 'idle tasks show nothing');
  assert.equal(taskMascotState(), null);
});

test('the head is 16px, or the nearest size whose squares are whole pixels of the screen', () => {
  assert.equal(headSize(1), 16);
  assert.equal(headSize(2), 16);
  assert.equal(headSize(1.5), 16);
  for (const ratio of [1, 1.1, 1.25, 1.5, 1.75, 2, 2.25, 3]) {
    const square = (headSize(ratio) * ratio) / 8;
    assert.ok(Math.abs(square - Math.round(square)) < 1e-9, `${ratio}: ${square}`);
    assert.ok(headSize(ratio) >= 14 && headSize(ratio) <= 20, `${ratio}: ${headSize(ratio)}`);
  }
  for (const odd of [0, -1, NaN, undefined, 'x']) assert.equal(headSize(odd), 16);
});

/* ---------------------------------------------------------------- */
/* mascot.css                                                        */
/* ---------------------------------------------------------------- */

test('the companion holds still, has its own two inks, and leaves with its switch', () => {
  const css = readFileSync(new URL('../src/mascot.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /animation|transition|@keyframes/);
  const inks = new Set(companionHead().body.map((path) => path.fill.toUpperCase()));
  const named = [...css.matchAll(/\.live-status-head [^{]*\[fill="(#[0-9A-F]{6})" i\]/g)].map((match) => match[1]);
  assert.ok(named.length && named.every((ink) => inks.has(ink)), 'the dark theme repaints colours the drawing has');
  assert.match(css, /body\.companion-off \.live-status-head[^}]*display: none;/);
});
