import test from 'node:test';
import assert from 'node:assert/strict';

// How steps read on screen (src/reply-ui.js): a tiny element stand-in that keeps children, text
// and classes, enough to read back what a step row says.
class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.className = '';
    this.ownText = '';
    this.style = { setProperty() {} };
  }
  append(...kids) {
    for (const kid of kids) {
      const node = typeof kid === 'string' ? Object.assign(new FakeNode('#text'), { ownText: kid }) : kid;
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild(kid) { this.append(kid); return kid; }
  replaceWith(node) {
    const { children } = this.parent;
    children[children.indexOf(this)] = node;
    node.parent = this.parent;
  }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  get textContent() { return this.ownText + this.children.map((kid) => kid.textContent).join(''); }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'class') this.className = String(value); }
  getAttribute(name) { return name === 'class' ? this.className : this.attributes[name] ?? null; }
  addEventListener() {}
  querySelector(selector) { return all(this, selector.replace(/^\./, ''))[0] || null; }
  querySelectorAll(selector) { return all(this, selector.replace(/^\./, '')); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (name) => { if (!names().includes(name)) this.className = [...names(), name].join(' '); },
      remove: (name) => { this.className = names().filter((item) => item !== name).join(' '); },
      contains: (name) => names().includes(name),
      toggle: () => {},
    };
  }
}
function all(node, className) {
  const found = [];
  for (const kid of node.children) {
    if (kid.className.split(/\s+/).includes(className)) found.push(kid);
    found.push(...all(kid, className));
  }
  return found;
}
globalThis.window = globalThis;
globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (_ns, tag) => new FakeNode(tag),
  createDocumentFragment: () => new FakeNode('#fragment'),
  createTextNode: (text) => Object.assign(new FakeNode('#text'), { ownText: text }),
};
window.cancelAnimationFrame = () => {};
window.requestAnimationFrame = () => 1;

const { createReply, applyProgress, patchReply, partialReply, renderLiveReply, renderReplyWork, renderTodoList, timedSteps } = await import('../src/reply-ui.js');

// What a step's row says: its title and what came of it (not the words for screen readers only).
// The comma between the two is the style sheet's.
const said = (node) => [all(node, 'reply-step-title')[0].textContent, all(node, 'reply-step-why')[0]?.textContent].filter(Boolean).join(', ');
const rows = (root) => all(root, 'reply-step').map((node) => [node.dataset.state, said(node)]);
const lines = (root) => all(root, 'msg-steps-line').map((node) => node.textContent);

test('a live step reads as what it will do, what it is doing, then what it did', () => {
  const reply = createReply({ taskId: 't', requestId: 'r' });
  const at = (event) => applyProgress(reply, { requestId: 'r', ...event }, 1000);
  at({ phase: 'approval', callId: 'step-1', title: 'Edited src/format-date.js', serverId: 'Workspace', toolName: 'edit_file' });
  at({ phase: 'tool', callId: 'step-2', title: 'Ran npm test', serverId: 'Workspace', toolName: 'run_command' });
  at({ phase: 'tool', callId: 'step-3', title: 'Read a.js', serverId: 'Workspace', toolName: 'read_file' });
  at({ phase: 'tool-done', callId: 'step-3', ok: true });
  at({ phase: 'approval', callId: 'step-4', title: 'Wrote NOTES.md', serverId: 'Workspace', toolName: 'write_file' });
  at({ phase: 'tool-done', callId: 'step-4', ok: false, outcome: 'denied' });
  assert.deepEqual(rows(renderLiveReply(reply)), [
    ['approval', 'Edit src/format-date.js, waits for your answer'],
    ['running', 'Running npm test'],
    ['ok', 'Read a.js'],
    ['declined', 'Write NOTES.md, denied by you'],
  ]);
});

test('a finished reply shows calls nobody let run neutrally and leaves them out of "failed"', () => {
  const [details] = renderReplyWork({ role: 'assistant', text: 'x', steps: [
    { type: 'tool', title: 'PreToolUse hook: ./guard.sh (blocked, 0.1s)', ok: false, server: 'Hooks', tool: 'PreToolUse', preview: 'No new files while Tomás reviews.', outcome: 'blocked' },
    { type: 'tool', title: 'Wrote NOTES.md', ok: false, server: 'Workspace', tool: 'write_file', outcome: 'hook', hook: './guard.sh',
      preview: 'Error: a PreToolUse hook the user set up blocked this call: No new files while Tomás reviews.' },
    { type: 'tool', title: 'Edited src/a.js', ok: false, server: 'Workspace', tool: 'edit_file', preview: 'Error: the user denied this tool call. Do not retry it.' },
    { type: 'tool', title: 'Wrote SUMMARY.md', ok: false, server: 'Workspace', tool: 'write_file', outcome: 'plan' },
    { type: 'tool', title: 'Ran npm test', ok: false, server: 'Workspace', tool: 'run_command', preview: 'Error: exit 1' },
    { type: 'tool', title: 'Ran npm run build', ok: false, server: 'Workspace', tool: 'run_command', stopped: true },
  ] });
  assert.deepEqual(rows(details), [
    ['declined', 'PreToolUse hook: ./guard.sh (blocked, 0.1s)'],
    ['declined', 'Write NOTES.md, blocked by hook ./guard.sh'],
    ['declined', 'Edit src/a.js, denied by you'],
    ['declined', 'Write SUMMARY.md, not run (Plan)'],
    // A failed call reads as what it tried, never as done (F3 I2: "Sent an email" that failed).
    ['error', 'Run npm test, failed'],
    ['stopped', 'Run npm run build, stopped'],
  ]);
  // One command broke, one was stopped: only the first counts as failed, and only nobody's refusals as denied.
  assert.deepEqual(lines(details), ['Did not write a file, did not edit a file, ran 2 commands (1 failed), ran a hook, stopped']);
  // Only the real failure shows its error in red; the hook says what it said, quietly.
  assert.deepEqual(all(details, 'reply-step-error').map((node) => node.textContent), ['Error: exit 1']);
  assert.deepEqual(all(details, 'reply-step-why-detail').map((node) => node.textContent), ['No new files while Tomás reviews.']);
});

const step = (tool, title, extra = {}) => ({ type: 'tool', title, ok: true, server: 'Workspace', tool, ...extra });

test('one line for each stretch of work, in the order it happened, and what was said between them', () => {
  const message = {
    role: 'assistant', text: 'Done.', reasoning: 'Look first.\n\nNow the box.', thinkingMs: 99_000,
    steps: [
      { type: 'thought', durationMs: 6200, chars: 11 }, step('read_file', 'Read a.js'), step('read_file', 'Read b.js'), step('read_file', 'Read c.js'), step('search', 'Searched for "x"'),
      { type: 'note', text: 'The list is in a.js.' },
      { type: 'thought', durationMs: 2100, chars: 12 }, step('edit_file', 'Edited a.js'),
    ],
  };
  const nodes = renderReplyWork(message);
  assert.deepEqual(nodes.map((node) => node.className), ['msg-steps', 'reply-note md', 'msg-steps']);
  // Without normalizeSteps keeping the thoughts (src/domain.mjs) all of it stands in the first line.
  const whole = lines(nodes[0])[0].startsWith('Thought 99 s') || lines(nodes[0])[0].startsWith('Thought 1 min 39 s');
  assert.deepEqual([...lines(nodes[0]), ...lines(nodes[2])], whole
    ? ['Thought 1 min 39 s, read 3 files, searched once', 'Made an edit'] : ['Thought 6 s, read 3 files, searched once', 'Thought 2 s, made an edit']);
  assert.deepEqual(all(nodes[0], 'reply-step').map(said), ['Read a.js', 'Read b.js', 'Read c.js', 'Searched for "x"']);
  assert.equal(all(nodes[0], 'msg-reasoning-text')[0].textContent, whole ? message.reasoning : 'Look first.');
  // Drawn again: the same nodes, so a long chat does not build its steps again.
  assert.equal(renderReplyWork(message), nodes);
  message.steps = [step('read_file', 'Read a.js')];
  assert.notEqual(renderReplyWork(message), nodes, 'other steps are drawn anew');
  // Only a measured time, and nothing to open: a plain line. A user's message has none.
  assert.deepEqual(renderReplyWork({ role: 'assistant', text: 'Hi', steps: [{ type: 'thought', durationMs: 6000, chars: 0 }] }).map((node) => [node.className, node.textContent]), [['msg-steps-plain', 'Thought 6 s']]);
  assert.deepEqual(renderReplyWork({ role: 'assistant', text: 'Hi', thinkingMs: 6000 }), [], 'how long the model wrote is no thought');
  assert.deepEqual(renderReplyWork({ role: 'assistant', text: 'Hi' }), []);
  assert.deepEqual(renderReplyWork({ role: 'user', text: 'Hi', thinkingMs: 6000 }), []);
  // The first versions kept only names of tools.
  assert.deepEqual(renderReplyWork({ role: 'assistant', text: 'x', tools: [{ server: 'Workspace', tool: 'read_file', ok: true }, { server: 'GitHub', tool: 'list_issues', ok: true }] }).map((node) => node.textContent), ['Read a file, used GitHub']);
});

test('the live reply looks the same: a line a stretch, folded, that counts what is done', () => {
  const reply = createReply({ taskId: 't', requestId: 'r', thinking: true });
  let clock = 1000;
  const bubble = renderLiveReply(reply);
  bubble.isConnected = true;
  const at = (event, ms = 100) => patchReply(reply, applyProgress(reply, event, clock += ms), null);
  at({ phase: 'thinking' });
  assert.deepEqual(lines(bubble), [], 'nothing to open while there is nothing to read');
  at({ phase: 'delta', kind: 'reasoning', text: 'Look first.' });
  assert.deepEqual(lines(bubble), ['Show what it thinks']);
  at({ phase: 'tool', callId: 'a', title: 'Read a.js', serverId: 'Workspace', toolName: 'read_file' }, 6000);
  assert.deepEqual(lines(bubble), ['Thought 6 s'], 'the running step is the working line\'s to say');
  assert.equal(all(bubble, 'pending-reply-text')[0].textContent, 'Reading a.js');
  at({ phase: 'tool-done', callId: 'a', ok: true });
  at({ phase: 'delta', kind: 'text', text: '\n' });
  at({ phase: 'tool', callId: 'b', title: 'Read b.js', serverId: 'Workspace', toolName: 'read_file' });
  at({ phase: 'tool-done', callId: 'b', ok: true });
  assert.deepEqual(lines(bubble), ['Thought 6 s, read 2 files'], 'an empty line of the model does not cut the stretch in two');
  at({ phase: 'delta', kind: 'text', text: 'It is in b.js.' });
  at({ phase: 'tool', callId: 'c', title: 'Ran npm test', serverId: 'Workspace', toolName: 'run_command' });
  const items = all(bubble, 'live-items')[0].children;
  assert.deepEqual(items.map((node) => node.className), ['msg-steps live-steps', 'msg-text md live-text', 'msg-steps live-steps']);
  assert.equal(items[2].hidden, true, 'no line before the first step of a stretch is done');
  at({ phase: 'tool-output', callId: 'c', text: 'ok 1' });
  assert.equal(items[2].hidden, false, 'unless it printed something to read');
  assert.equal(lines(bubble)[1], 'Show what it does');
  at({ phase: 'tool-done', callId: 'c', ok: false });
  assert.equal(lines(bubble)[1], 'Tried to run a command (failed)');
  at({ phase: 'changes', changes: { id: 'c1', files: [{ path: 'b.js', kind: 'modified', added: 2, removed: 1 }, { path: 'c.js', kind: 'created', added: 9, removed: 0 }] } });
  assert.deepEqual(all(bubble, 'live-change').map((node) => node.children.map((kid) => kid.textContent)), [['b.js', '+2', '\u22121'], ['c.js', '+9', '']]);
  // Stopped here, the same stretches stay with the reply.
  const partial = partialReply(reply, clock);
  assert.equal(partial.reasoning, 'Look first.');
  assert.deepEqual(partial.steps.filter((item) => item.type !== 'thought').map((item) => item.title || item.text), ['Read a.js', 'Read b.js', 'It is in b.js.', 'Ran npm test']);
});

test('main\'s steps get the thoughts between them, at their place', () => {
  const reply = createReply({ taskId: 't', requestId: 'r', thinking: true });
  let clock = 1000;
  const at = (event, ms = 100) => applyProgress(reply, event, clock += ms);
  at({ phase: 'thinking' });
  at({ phase: 'delta', kind: 'reasoning', text: 'Look first. ' });
  at({ phase: 'delta', kind: 'text', text: 'I look.' }, 3900);
  at({ phase: 'tool', callId: 'a', title: 'Read a.js', serverId: 'Workspace', toolName: 'read_file' });
  at({ phase: 'tool-done', callId: 'a', ok: true });
  at({ phase: 'thinking' });
  at({ phase: 'delta', kind: 'reasoning', text: 'Easy.' });
  at({ phase: 'delta', kind: 'text', text: 'Done.' }, 1900);
  assert.deepEqual(timedSteps([{ type: 'note', text: 'I look.' }, { type: 'tool', title: 'Read a.js', ok: true }], reply, clock), [
    { type: 'thought', durationMs: 4000, chars: 11 }, { type: 'note', text: 'I look.' }, { type: 'tool', title: 'Read a.js', ok: true, durationMs: 100 }, { type: 'thought', durationMs: 2000, chars: 5 },
  ]);
  // A reply without any step keeps the time of its thought; one without thoughts stays as main sent it.
  assert.deepEqual(timedSteps(undefined, { items: [], thoughts: [{ text: 'x', startedAt: 0, ms: 5, before: 0 }] }), [{ type: 'thought', durationMs: 5, chars: 1 }]);
  assert.equal(timedSteps(undefined, { items: [] }), undefined);
  // Asked again after it had begun to write: the thought starts over, it is not there twice.
  const again = createReply({ taskId: 't', requestId: 'r', thinking: true });
  for (const event of [{ phase: 'thinking' }, { phase: 'delta', kind: 'reasoning', text: 'One' }, { phase: 'delta', kind: 'text', text: 'Hal' }, { phase: 'text-set', kind: 'text', text: '' },
    { phase: 'text-set', kind: 'reasoning', text: '' }, { phase: 'retry', attempt: 1, of: 3 }, { phase: 'delta', kind: 'reasoning', text: 'Two' }]) applyProgress(again, event, clock += 100);
  assert.deepEqual(again.thoughts.map((thought) => thought.text), ['Two']);
});

test('the to-do list: open while something is left or the reply works, folded once all is done', () => {
  const list = [{ content: 'Add the box', status: 'completed' }, { content: 'Test it', status: 'in_progress' }, { content: 'Ship it', status: 'pending' }];
  const box = renderTodoList(list);
  assert.equal(box.open, true);
  assert.equal(all(box, 'reply-todos-head')[0].textContent, 'To do, 1 of 3 done');
  assert.deepEqual(all(box, 'reply-todo').map((node) => node.children.map((kid) => kid.textContent)), [['Add the box', 'Done'], ['Test it', 'Now'], ['Ship it', 'To do']]);
  const done = list.map((item) => ({ ...item, status: 'completed' }));
  assert.equal(renderTodoList(done).open, false);
  assert.equal(renderTodoList(done, { live: true }).open, true);
});
