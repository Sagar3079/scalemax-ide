import test from 'node:test';
import assert from 'node:assert/strict';

// Just enough of a page for the conversation and what is drawn under a reply.
class Node {
  constructor(tag) { Object.assign(this, { tag, childNodes: [], attributes: {}, listeners: {}, className: '', textContent: '', hidden: false, isConnected: true, scrollTop: 0, scrollHeight: 0, clientHeight: 0 }); this.classes = new Set(); this.classList = { toggle: (name, on) => (on ? this.classes.add(name) : this.classes.delete(name)), remove: (name) => this.classes.delete(name) }; }
  append(...nodes) { this.childNodes.push(...nodes); }
  after(node) { this.next = node; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }
  fire(type) { (this.listeners[type] || []).forEach((run) => run({ currentTarget: this })); }
  contains(node) { return node === this || node?.inside === this; }
  querySelector(selector) { return selector === '.live-reply' ? this.live || null : null; }
  scrollTo({ top }) { this.scrollTop = Math.min(top, this.scrollHeight - this.clientHeight); this.fire('scroll'); }
  focus() {}
}
// A node of a real tree: where it is, and how often it was moved.
class Tree extends Node {
  constructor(tag) { super(tag); this.parentNode = null; this.moved = 0; this.style = { setProperty() {} }; this.dataset = {}; }
  get isConnected() { return this.root || Boolean(this.parentNode?.isConnected); }
  set isConnected(value) { /* where it is decides */ }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] || null; }
  remove() { if (this.parentNode) { this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1); this.parentNode = null; } }
  insertBefore(node, next) { node.remove?.(); node.parentNode = this; node.moved += 1; this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, node); }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  before(...nodes) { for (const node of nodes) this.parentNode.insertBefore(node, this); }
  after(...nodes) { const next = this.nextSibling; for (const node of nodes) this.parentNode.insertBefore(node, next); }
  replaceWith(node) { this.before(node); this.remove(); }
}
const thread = new Node('div');
let selection = { isCollapsed: true, anchorNode: null };
let changed = () => {};
globalThis.window = globalThis;
globalThis.requestAnimationFrame = (run) => { run(); return 0; };
globalThis.MutationObserver = class { constructor(run) { changed = run; } observe() {} };
globalThis.document = {
  addEventListener() {}, getSelection: () => selection, activeElement: null,
  querySelector: (selector) => (selector === '#chat-messages' ? thread : null),
  createElement: (tag) => new Node(tag), createElementNS: (space, tag) => new Node(tag), createTextNode: (text) => new Tree(text), createComment: () => new Tree('#'), createDocumentFragment: () => new Tree('#'),
};

const { bindReading, holdsPlace, markBubble, renderNotice, renderSources, replyBody, showMessages, withDays } = await import('../src/reading-ui.js');

const scroll = (top) => { thread.scrollTop = top; thread.fire('scroll'); };
bindReading();
const pill = thread.next.childNodes[0];

test('the page follows a reply until the reader scrolls up, and again when they are back at the end', () => {
  Object.assign(thread, { scrollHeight: 2000, clientHeight: 500 });
  thread.live = {};
  scroll(1500);
  assert.equal(holdsPlace(thread), false);
  assert.equal(pill.hidden, true);
  // The reply grows: that is not the reader scrolling.
  thread.scrollHeight = 2400;
  changed();
  assert.equal(holdsPlace(thread), false);
  scroll(1900);
  // Up a little, even a few lines, is "let me read".
  scroll(1840);
  assert.equal(holdsPlace(thread), true);
  assert.equal(pill.hidden, false, 'a reply goes on below: here is the way back');
  // Down again, but not to the end: still reading.
  scroll(1860);
  assert.equal(holdsPlace(thread), true);
  pill.fire('click');
  assert.equal(thread.scrollTop, 1900);
  assert.equal(holdsPlace(thread), false);
  assert.equal(pill.hidden, true);
  scroll(1000);
  scroll(1896);
  assert.equal(holdsPlace(thread), false, 'back at the end, to within a few dots');
});

test('the page that moved because its box or its text changed is not a reader who scrolled up', () => {
  scroll(1900);
  // The waiting message goes: the box is higher, the end is further up. Then the next reply begins.
  Object.assign(thread, { clientHeight: 540, scrollHeight: 2500 });
  scroll(1860);
  assert.equal(holdsPlace(thread), false);
  // The panel closes: longer lines, a shorter text.
  scroll(1960);
  Object.assign(thread, { scrollHeight: 2450 });
  scroll(1880);
  assert.equal(holdsPlace(thread), false);
  // After that, up is up.
  scroll(1850);
  assert.equal(holdsPlace(thread), true);
  Object.assign(thread, { clientHeight: 500, scrollHeight: 2400 });
  scroll(1900);
});

test('nothing moves the page under selected words', () => {
  scroll(1900);
  selection = { isCollapsed: false, anchorNode: { inside: thread } };
  assert.equal(holdsPlace(thread), true);
  selection = { isCollapsed: false, anchorNode: { inside: new Node('aside') } };
  assert.equal(holdsPlace(thread), false);
  selection = { isCollapsed: true, anchorNode: null };
  assert.equal(holdsPlace(new Node('div')), false);
  assert.equal(holdsPlace(null), false);
});

test('without a reply on its way, "Latest" shows only far from the end', () => {
  thread.live = null;
  scroll(1800);
  assert.equal(pill.hidden, true);
  scroll(1200);
  assert.equal(pill.hidden, false);
});

test('a mark where a new day begins; none in a chat from today', () => {
  const now = new Date(2026, 11, 8, 15).getTime();
  const at = (day, hour) => ({ time: new Date(2026, 11, day, hour).getTime() });
  const drawn = ['a', 'b', 'c', 'd'];
  const shown = (messages) => withDays(messages, drawn.slice(0, messages.length), now).map((node) => (typeof node === 'string' ? node : node.textContent));
  assert.deepEqual(shown([at(8, 9), at(8, 10)]), ['a', 'b']);
  assert.deepEqual(shown([at(7, 23), at(7, 23), at(8, 1), at(8, 2)]), ['Yesterday', 'a', 'b', 'Today', 'c', 'd']);
  assert.deepEqual(shown([]), []);
});

test('drawing a long chat again leaves the texts of its replies where they are', () => {
  const page = Object.assign(new Tree('main'), { root: true });
  const real = document.createElement;
  document.createElement = (tag) => new Tree(tag);
  try {
    const chat = [{ role: 'assistant', text: 'one' }, { role: 'assistant', text: 'two' }];
    const draw = (footer) => showMessages(page, chat.map((message) => {
      const bubble = markBubble(new Tree('div'), message);
      bubble.className = `chat-bubble ${footer}`;
      bubble.append(new Tree(`top ${footer}`), replyBody(message, 't'), new Tree(`foot ${footer}`));
      return bubble;
    }));
    draw('a');
    const [first, second] = page.childNodes;
    const text = first.childNodes[1];
    const moved = [first.moved, text.moved];
    chat.push({ role: 'assistant', text: 'three' });
    draw('b');
    assert.equal(page.childNodes.length, 3);
    assert.equal(page.childNodes[0], first);
    assert.equal(page.childNodes[1], second);
    assert.deepEqual([first.moved, text.moved], moved, 'not even taken out for a moment');
    assert.equal(first.className, 'chat-bubble b');
    assert.deepEqual(first.childNodes.map((node) => node.tag), ['top b', 'div', 'foot b'], 'everything around it is new');
    // A reply whose text changed is drawn anew; one that is gone goes.
    chat.splice(0, 1);
    chat[0].text = 'other words';
    draw('c');
    assert.deepEqual([page.childNodes.length, page.childNodes.includes(first)], [2, false]);
    assert.ok(!page.childNodes.includes(second));
    // It was away (another chat was shown): the same text, in a new bubble.
    const kept = page.childNodes[1].childNodes[1];
    showMessages(page, []);
    draw('d');
    assert.equal(page.childNodes[1].childNodes[1], kept);
  } finally {
    document.createElement = real;
  }
});

test('a reply that failed says why, with the button that helps', () => {
  const pressed = [];
  const app = { provider: { kind: 'scalemax' }, topUp: async () => pressed.push('topup'), openAssistant: () => pressed.push('assistant') };
  const failed = (notice) => renderNotice(app, { role: 'assistant', interrupted: 'failed', notice });
  const [note, button] = failed('The reply ended early: HTTP 402: insufficient credits');
  assert.match(note.className, /msg-notice is-failed/);
  assert.match(note.title, /402/);
  assert.equal(button.textContent, 'Add credit');
  button.fire('click');
  failed('The reply ended early: Unauthorized. Check your API key.')[1].fire('click');
  assert.deepEqual(pressed, ['topup', 'assistant']);
  // A key that expired is renewed on the page where credit is added; a plan without the model needs another model.
  const [, renew] = failed('Your ScaleMax key expired on 24 Dec 2026. Renew it, then press Retry.');
  assert.equal(renew.textContent, 'Renew');
  renew.fire('click');
  assert.deepEqual(pressed, ['topup', 'assistant', 'topup']);
  for (const gone of ['Your plan does not include this model. Pick another one.', 'The reply ended early: This model is not available. Pick another one.']) {
    assert.equal(failed(gone)[1].textContent, 'Choose a model');
  }
  assert.equal(failed('The reply ended early: fetch failed').length, 1);
  // Another provider's bill is not paid with a ScaleMax top up.
  app.provider = { kind: 'openai' };
  assert.equal(failed('The reply ended early: HTTP 402: insufficient credits').length, 1);
  // Any other note is as it was written.
  // Under an older reply it is over: the words stay, the button goes.
  assert.equal(renderNotice(app, { role: 'assistant', interrupted: 'failed', notice: 'The reply ended early: HTTP 402: insufficient credits' }, { last: false }).length, 1);
  const stopped = renderNotice(app, { role: 'assistant', interrupted: 'stopped', notice: 'Stopped.' });
  assert.deepEqual([stopped.length, stopped[0].textContent, stopped[0].className], [1, 'Stopped.', 'msg-notice']);
});

test('a screen reader hears whose message it is', () => {
  const said = (role) => {
    const heard = {};
    markBubble({ setAttribute: (name, value) => { heard[name] = value; } }, { role });
    return heard;
  };
  assert.deepEqual(said('user'), { role: 'article', 'aria-label': 'You' });
  assert.deepEqual(said('assistant'), { role: 'article', 'aria-label': 'ScaleMax Code' });
});

test('the pages a reply read are links that open outside', () => {
  const row = renderSources([{ type: 'tool', server: 'Web', tool: 'open_page', ok: true, title: 'Read https://www.example.com/a' }]);
  const link = row.childNodes[1];
  assert.deepEqual([link.tag, link.href, link.target, link.rel, link.textContent], ['a', 'https://www.example.com/a', '_blank', 'noopener noreferrer', 'example.com']);
  assert.equal(renderSources([]), null);
  assert.equal(renderSources(undefined), null);
});
