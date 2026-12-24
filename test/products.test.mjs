// The names of the two products there used to be, typed as "/mode …": they do nothing any more and
// are never sent; "/mode plan" and "/mode build" switch.
import test from 'node:test';
import assert from 'node:assert/strict';

function fakeNode() {
  return {
    value: '', textContent: '', title: '', hidden: false, disabled: false, dataset: {}, clicked: 0,
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, append() {}, replaceChildren() {}, contains() { return false; },
    querySelector() { return null; }, matches() { return false; }, addEventListener() {}, focus() {}, click() { this.clicked += 1; },
  };
}
const nodes = { '#chat-input': fakeNode(), '#permission-button': fakeNode(), '#agent-menu': fakeNode() };
globalThis.window = globalThis.window || globalThis;
globalThis.document = {
  querySelector: (selector) => nodes[selector] || null, querySelectorAll: () => [], createElement: fakeNode, addEventListener() {}, activeElement: null,
};
const { chatPermission } = await import('../src/composer-ui.js');
const { BUILTIN_COMMANDS, runSlashCommand } = await import('../src/slash-ui.js');

function fakeApp(settings) {
  const app = {
    tasks: [{ id: 't', title: 'Started', messages: [{ role: 'user', text: 'go' }], mode: 'working' }], currentTaskId: 't', settings, toasts: [], persisted: 0,
    currentTask: () => app.tasks[0], persist: async () => { app.persisted += 1; }, showToast: (message) => app.toasts.push(message), updateSendEnabled() {}, renderComposerHint() {},
  };
  return app;
}
const send = (app, value) => {
  nodes['#chat-input'].value = value;
  return runSlashCommand(app, value);
};

test('/mode with the name of an old product clears the box and changes nothing', async () => {
  const app = fakeApp({ mode: 'working', permission: 'basic' });
  for (const word of ['code', 'cowork', 'Coding', 'working']) {
    assert.deepEqual(await send(app, `/mode ${word}`), { handled: true }, word);
    assert.equal(nodes['#chat-input'].value, '', 'never sent');
  }
  assert.deepEqual([app.settings, app.persisted, app.toasts, app.tasks[0].mode], [{ mode: 'working', permission: 'basic' }, 0, [], 'working']);
  assert.equal(nodes['#permission-button'].clicked, 0);
  assert.doesNotMatch(BUILTIN_COMMANDS.map((command) => `${command.description} ${command.argumentHint}`).join(' '), /Cowork|code/);
});

test('/mode plan and /mode build switch this chat, /plan goes there and back; /mode alone opens the menu', async () => {
  const app = fakeApp({ permission: 'manual' });
  await send(app, '/mode plan');
  assert.equal(chatPermission(app), 'plan');
  assert.equal(app.tasks[0].plan, true);
  await send(app, '/mode Build');
  assert.equal(chatPermission(app), 'manual', 'what Build asks was never touched');
  assert.equal('plan' in app.tasks[0], false);
  await send(app, '/plan');
  assert.equal(chatPermission(app), 'plan');
  await send(app, '/plan');
  assert.equal(chatPermission(app), 'manual');
  await send(app, '/mode');
  assert.equal(nodes['#permission-button'].clicked, 1);
});
