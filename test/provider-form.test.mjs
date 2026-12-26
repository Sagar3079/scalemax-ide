import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The Assistant's provider form (src/app.js) in a small stand-in document: the form's own
// elements exist, every other lookup finds nothing (the app treats that as a view not shown).
class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.className = '';
    this.value = '';
    this.placeholder = '';
    this.type = '';
    this.disabled = false;
    this.hidden = false;
    this.dataset = {};
    this.attributes = {};
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
    this.ownText = '';
  }
  get textContent() { return this.children.length ? this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('') : this.ownText; }
  set textContent(value) { this.children = []; this.ownText = String(value); }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  removeEventListener() {}
  fire(type, extra = {}) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
    for (const listener of this.listeners[type] || []) listener(event);
    return event;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  hasAttribute(name) { return name in this.attributes; }
  append(...items) { for (const item of items) { if (typeof item === 'object') item.parent = this; this.children.push(item); } }
  replaceChildren(...items) { this.children = []; this.ownText = ''; this.append(...items); }
  focus() { globalThis.document.activeElement = this; }
  matches() { return false; }
  closest(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1).split(/[[\s]/)[0] : null;
    const id = selector.startsWith('#') ? selector.slice(1) : null;
    for (let node = this; node; node = node.parent) {
      if (cls && node.className.split(' ').includes(cls)) return node;
      if (id && node.id === id) return node;
    }
    return null;
  }
  querySelector() { return null; }
  querySelectorAll(selector) {
    const cls = selector.slice(1);
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (typeof child !== 'object') continue;
        if (child.className?.split(' ').includes(cls)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, width: 0 }; }
}

const ids = ['provider-form', 'provider-kind', 'provider-base-url', 'provider-base-url-group', 'provider-detected-group',
  'provider-detected-base', 'provider-api-key', 'provider-model', 'provider-model-text-group', 'provider-model-select-group',
  'provider-model-hint', 'model-picker', 'model-picker-button', 'model-picker-list', 'provider-status', 'provider-test',
  'provider-test-dot', 'provider-save', 'provider-clear'];
const nodes = Object.fromEntries(ids.map((id) => [`#${id}`, new FakeElement(id.includes('button') || id.startsWith('provider-test') ? 'button' : 'div', id)]));
nodes['#model-picker'].append(nodes['#model-picker-button'], nodes['#model-picker-list']);
nodes['#model-picker-list'].hidden = true;

globalThis.window = globalThis;
globalThis.addEventListener ??= () => {};
globalThis.dispatchEvent ??= () => true;
globalThis.document = {
  addEventListener() {},
  querySelector: (selector) => nodes[selector] || null,
  querySelectorAll: () => [],
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => Object.assign(new FakeElement(tag), { appendChild: (child) => child }),
  createTextNode: () => new FakeElement('#text'),
  activeElement: null,
  body: new FakeElement('body'),
};

const { default: app } = await import('../src/app.js');
app.bindProvider();

const $ = (selector) => nodes[selector];
const BASE = 'http://127.0.0.1:47301/v1';
const STUB_MODELS = [
  { id: 'stub-coder-large', displayName: 'Stub Coder Large', available: true, chat: true },
  { id: 'stub-coder-mini', displayName: 'stub-coder-mini', available: true, chat: true },
];
const FRESH = { profileId: 'default', profileName: 'ScaleMax', kind: 'scalemax', baseUrl: 'https://api.scalemax.pro/token/v1',
  model: '', hasKey: false, keyStorage: 'none', enabledModels: [], models: [], configured: false };

// A fresh, unsaved provider; a bridge whose discover/save answer like main does.
function setup({ provider = FRESH, models = STUB_MODELS, discover } = {}) {
  const saved = [];
  const toasts = [];
  window.scalemaxAPI = {
    provider: {
      discover: async (input) => (discover ? discover(input) : { ok: true, data: { kind: input.kind, baseUrl: input.baseUrl, models } }),
      save: async (input) => {
        saved.push(input);
        return { ok: true, data: { ...FRESH, kind: input.kind, baseUrl: input.baseUrl, model: input.model, models: input.models,
          configured: true, hasKey: Boolean(input.apiKey), profileName: '127.0.0.1:47301' } };
      },
      profiles: async () => ({ ok: true, data: { activeId: 'default', profiles: [] } }),
    },
  };
  app.showToast = (message) => toasts.push(message);
  app.provider = structuredClone(provider);
  app.providerCatalog = structuredClone(provider.models || []);
  Object.assign(app, { formProfileId: undefined, formAdding: false, providerAnswer: '', providerProfiles: [] });
  app.syncProviderForm();
  app.renderProviderStatus();
  return { saved, toasts };
}

function chooseCustom(baseUrl = BASE) {
  $('#provider-kind').value = 'custom';
  $('#provider-kind').fire('change');
  $('#provider-base-url').value = baseUrl;
  $('#provider-base-url').fire('input');
  $('#provider-api-key').value = 'sk-test-local';
  $('#provider-api-key').fire('input');
}

const options = () => $('#model-picker-list').children;
const optionLines = () => options().map((option) => option.children.filter((line) => typeof line !== 'string').map((line) => line.textContent));

test('Test connection comes before Save provider in the form (reading and Tab order)', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('id="provider-test"') < html.indexOf('id="provider-save"'));
  assert.ok(html.indexOf('id="provider-save"') < html.indexOf('id="provider-clear"'));
});

test('a custom endpoint asks for a neutral key and an exact model ID until a test lists its models', () => {
  setup();
  assert.equal($('#provider-api-key').placeholder, 'sm_live_…');
  chooseCustom();
  assert.equal($('#provider-api-key').placeholder, 'Your API key');
  assert.equal($('#provider-model-select-group').hidden, true);
  assert.equal($('#provider-model-text-group').hidden, false);
  assert.match($('#provider-model-hint').textContent, /Test the connection to list the endpoint's models/);
});

test('after Test connection the models are a picker, the first chat model is chosen, and Save works at once', async () => {
  const { saved } = setup();
  chooseCustom();
  await app.testProvider();
  assert.equal($('#provider-model-select-group').hidden, false);
  assert.equal($('#provider-model-text-group').hidden, true);
  // The endpoint's name for a model, and its id once below it; no second line when it gives none.
  assert.deepEqual(optionLines(), [['Stub Coder Large', 'stub-coder-large'], ['stub-coder-mini'],
    ['Other model ID…', 'Type an ID the endpoint does not list']]);
  assert.equal(options()[0].getAttribute('aria-selected'), 'true');
  assert.equal($('#model-picker-button').textContent, 'Stub Coder Large stub-coder-large');
  assert.match($('#provider-status').textContent, /2 models at http:\/\/127\.0\.0\.1:47301\/v1\. Save to use Stub Coder Large\./);
  // Nothing is saved yet: the composer's menu keeps the saved provider's (empty) list.
  assert.deepEqual(app.providerCatalog, []);
  await app.saveProvider();
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0], models: saved[0].models.map((model) => model.id) }, {
    kind: 'custom', model: 'stub-coder-large', enabledModels: [], models: ['stub-coder-large', 'stub-coder-mini'],
    baseUrl: BASE, apiKey: 'sk-test-local',
  });
  // Saved: now the composer's menu lists them, and the form shows the saved provider.
  assert.deepEqual(app.providerCatalog.map((model) => model.id), ['stub-coder-large', 'stub-coder-mini']);
  assert.equal($('#model-picker-button').textContent, 'Stub Coder Large stub-coder-large');
});

test('Save with only a ScaleMax key tests it first, takes the first chat model and saves', async () => {
  const { saved, toasts } = setup({ discover: async () => ({ ok: true, data: { kind: 'scalemax', baseUrl: 'https://api.scalemax.pro/v1', models: STUB_MODELS } }) });
  $('#provider-api-key').value = 'sm_live_test';
  $('#provider-api-key').fire('input');
  await app.saveProvider();
  assert.deepEqual([saved.length, saved[0]?.model, saved[0]?.apiKey], [1, 'stub-coder-large', 'sm_live_test']);
  assert.match(toasts.at(-1), /^Saved\. Chats use Stub Coder Large/);
  // A key that is refused: the reason is said, nothing is saved, and it does not try again.
  let tries = 0;
  const refused = setup({ discover: async () => { tries += 1; return { ok: false, error: { message: 'That key is not known.' } }; } });
  $('#provider-api-key').value = 'sm_live_wrong';
  $('#provider-api-key').fire('input');
  await app.saveProvider();
  assert.deepEqual([refused.saved.length, tries, $('#provider-status').textContent], [0, 1, 'That key is not known.']);
});

test('picking another listed model saves that one', async () => {
  const { saved } = setup();
  chooseCustom();
  await app.testProvider();
  // A click on the option's name lands on the list (one listener for every option).
  $('#model-picker-list').fire('click', { target: options()[1].children[0] });
  assert.equal($('#model-picker-button').textContent, 'stub-coder-mini');
  await app.saveProvider();
  assert.equal(saved[0].model, 'stub-coder-mini');
});

test('"Other model ID…" shows the ID field; Save sends what was typed, or says what is missing', async () => {
  const { saved, toasts } = setup();
  chooseCustom();
  await app.testProvider();
  app.pickFormModel(options().at(-1));
  assert.equal($('#provider-model-text-group').hidden, false);
  assert.equal($('#model-picker-button').textContent, 'Other model ID…');
  assert.equal(document.activeElement, $('#provider-model'));
  // The field starts from the model that was chosen, so it can be edited into a variant.
  assert.equal($('#provider-model').value, 'stub-coder-large');
  $('#provider-model').value = '';
  await app.saveProvider();
  assert.equal(saved.length, 0);
  assert.equal(toasts.at(-1), 'Type the model ID, or pick one of the listed models.');
  $('#provider-model').value = 'stub-coder-large-ft';
  await app.saveProvider();
  assert.equal(saved[0].model, 'stub-coder-large-ft');
  // A listed model is one click away again.
  setup();
  chooseCustom();
  await app.testProvider();
  app.pickFormModel(options().at(-1));
  app.pickFormModel(options()[1]);
  assert.equal($('#provider-model-text-group').hidden, true);
  assert.equal(app.formModel(), 'stub-coder-mini');
});

test('an endpoint that lists no models is saved with a typed ID; without one Save says what to do', async () => {
  const noList = { ok: false, error: { code: 'NO_LIST', message: 'This address gives no list of models. Type the model ID, then save.' } };
  const { saved, toasts } = setup({ discover: async () => noList });
  chooseCustom();
  await app.saveProvider();
  assert.equal(saved.length, 0);
  assert.equal(toasts.at(-1), noList.error.message);
  assert.equal(document.activeElement, $('#provider-model'));
  $('#provider-model').value = 'llama3';
  await app.saveProvider();
  assert.deepEqual([saved[0].model, saved[0].models], ['llama3', []]);
  // Nothing answered for this key yet, and that is what it says.
  assert.equal($('#provider-status').textContent, 'Chats use llama3. This address gives no list of models, so your first message tests it.');
  // A key that is refused is not saved, whatever was typed.
  const refused = setup({ discover: async () => ({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Your key was not accepted.' } }) });
  chooseCustom();
  $('#provider-model').value = 'llama3';
  await app.saveProvider();
  assert.equal(refused.saved.length, 0);
});

// ---- A key is saved only after it was tried ------------------------------------------------------

const SM = 'https://api.scalemax.pro/v1';
const OLD = { id: 'old-model', displayName: 'Old Model', available: true, chat: true };
const ASTRA = { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', available: true, chat: true };
const LUNA = { id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', available: true, chat: true };
const KEYED = { ...FRESH, baseUrl: SM, model: OLD.id, models: [OLD], hasKey: true, keyStorage: 'encrypted', configured: true };
const typeKey = (key) => {
  $('#provider-api-key').value = key;
  $('#provider-api-key').fire('input');
};

test('a key pasted over an old list is tried first; the list it gives is saved, and a model that is gone gives way', async () => {
  const asked = [];
  const { saved, toasts } = setup({ provider: { ...KEYED, configured: false, hasKey: false, keyStorage: 'unreadable' }, discover: async (input) => {
    asked.push(input);
    return { ok: true, data: { kind: 'scalemax', baseUrl: SM, models: [ASTRA, LUNA] } };
  } });
  assert.equal($('#provider-status').textContent, 'The saved key cannot be read on this computer. Paste it again.');
  typeKey('sm_live_new');
  await app.saveProvider();
  assert.deepEqual(asked, [{ kind: 'scalemax', apiKey: 'sm_live_new' }]);
  assert.deepEqual([saved[0].model, saved[0].models.map((model) => model.id), saved[0].apiKey], ['gpt-6.3-astra', ['gpt-6.3-astra', 'gpt-5.6-luna'], 'sm_live_new']);
  assert.equal(toasts.at(-1), 'Saved. Old Model is no longer offered, so chats use GPT-6.3 Astra');
  assert.equal($('#provider-status').textContent, 'Connected with GPT-6.3 Astra. The model menu lists all 2.');
});

test('a wrong key over a working one saves nothing: the old one stays, and the reason is said', async () => {
  const { saved, toasts } = setup({ provider: KEYED, discover: async () => ({ ok: false, error: { code: 'UNAUTHORIZED', message: 'ScaleMax rejected this API key.' } }) });
  typeKey('sm_live_wrong');
  await app.saveProvider();
  assert.deepEqual([saved, app.provider.model, app.provider.configured], [[], 'old-model', true]);
  assert.deepEqual([toasts.at(-1), $('#provider-status').textContent], ['ScaleMax rejected this API key.', 'ScaleMax rejected this API key.']);
  // Tested with one key, changed to another: the new one is tried, too.
  const keys = [];
  const other = setup({ provider: KEYED, discover: async (input) => {
    keys.push(input.apiKey);
    return input.apiKey === 'good' ? { ok: true, data: { kind: 'scalemax', baseUrl: SM, models: [ASTRA] } } : { ok: false, error: { code: 'UNAUTHORIZED', message: 'no' } };
  } });
  typeKey('good');
  await app.testProvider();
  typeKey('bad');
  await app.saveProvider();
  assert.deepEqual([keys, other.saved], [['good', 'bad'], []]);
  // Tested and unchanged: saved without asking twice.
  typeKey('good');
  await app.testProvider();
  await app.saveProvider();
  assert.deepEqual([keys.length, other.saved.length], [3, 1]);
});

test('"Connected" only after a real answer; without a key typed the saved one is tested', async () => {
  const asked = [];
  let answer = { ok: false, error: { code: 'NO_KEY', message: 'Paste your API key first.' } };
  setup({ discover: async (input) => { asked.push(input); return answer; } });
  await app.testProvider();
  assert.deepEqual([$('#provider-status').textContent, document.activeElement], ['Paste your API key first.', $('#provider-api-key')]);
  // A key that is saved and was not asked with yet.
  const { saved } = setup({ provider: KEYED, discover: async (input) => { asked.push(input); return answer; } });
  assert.equal($('#provider-status').textContent, 'Chats use Old Model.');
  answer = { ok: false, error: { code: 'UNAUTHORIZED', message: 'Your key was not accepted.' } };
  await app.saveProvider();
  assert.deepEqual([asked.at(-1), saved], [{ kind: 'scalemax' }, []], 'no "Saved" with a key that is refused');
  for (const [state, words] of [['ok', /^Connected with Old Model\.$/], ['refused', /^Your key was not accepted\. Paste another one/], ['none', /^Chats use Old Model\. The provider could not be reached/]]) {
    app.providerAnswer = state;
    app.renderFormStatus();
    assert.match($('#provider-status').textContent, words);
  }
});

test('the form follows a new list also when it is as long as the old one, and Save never brings the old one back', async () => {
  const { saved } = setup({ provider: KEYED });
  assert.equal($('#model-picker-button').textContent, 'Old Model old-model');
  app.provider = { ...KEYED, model: LUNA.id, models: [LUNA] };
  app.renderProviderStatus();
  assert.deepEqual(optionLines(), [['GPT-5.6 Luna', 'gpt-5.6-luna']]);
  // Changed in the form meanwhile: the list under it is the new one all the same.
  app.markFormEdited();
  app.provider = { ...KEYED, model: LUNA.id, models: [ASTRA, LUNA] };
  app.renderProviderStatus();
  app.pickFormModel(options()[0]);
  app.providerAnswer = 'ok';
  await app.saveProvider();
  assert.deepEqual([saved[0].model, 'models' in saved[0]], ['gpt-6.3-astra', false], 'main keeps the list it has');
});

test('while a test hangs, a corrected key or a new press drops it and is tried at once', async () => {
  const hanging = [];
  let hang = true;
  const { saved, toasts } = setup({ discover: (input) => (hang ? new Promise((resolve) => { hanging.push(resolve); })
    : Promise.resolve({ ok: true, data: { kind: 'scalemax', baseUrl: SM, models: input.apiKey === 'right' ? [ASTRA] : [] } })) });
  typeKey('first');
  const first = app.testProvider();
  assert.equal($('#provider-status').textContent, 'Testing the connection…');
  typeKey('right');
  assert.equal($('#provider-status').textContent, 'No model connected. Paste your API key and save.');
  hang = false;
  await app.saveProvider();
  assert.deepEqual([saved.length, saved[0].apiKey], [1, 'right']);
  const said = toasts.length;
  hanging[0]({ ok: false, error: { message: 'No answer' } });
  assert.deepEqual([await first, toasts.length, app.formTestedFor], ['', said, ''], 'the late answer changes nothing');
});

test('"Add" fills in a new provider beside the one in use, which stays until the new one is saved', async () => {
  const asked = [];
  const { saved } = setup({ provider: KEYED, discover: async (input) => {
    asked.push(input);
    return input.apiKey ? { ok: true, data: { kind: 'scalemax', baseUrl: SM, models: [ASTRA] } } : { ok: false, error: { code: 'NO_KEY', message: 'Paste your API key first.' } };
  } });
  app.startAdding();
  assert.deepEqual([app.provider.model, $('#provider-api-key').placeholder, document.activeElement], ['old-model', 'sm_live_…', $('#provider-api-key')]);
  assert.equal($('#provider-status').textContent, 'Paste its key and save. Until then chats use Old Model.');
  // The provider in use changes its list meanwhile: the form stays the new one's.
  app.provider = { ...KEYED, model: LUNA.id, models: [LUNA] };
  app.renderProviderStatus();
  assert.deepEqual([app.formAdding, optionLines()], [true, []]);
  await app.saveProvider();
  assert.deepEqual([asked, saved], [[{ kind: 'scalemax', add: true }], []], 'never tried with the other one\'s key');
  // A change of mind: everything is as it was.
  app.stopAdding();
  assert.equal($('#model-picker-button').textContent, 'GPT-5.6 Luna gpt-5.6-luna');
  app.startAdding();
  typeKey('sm_live_second');
  await app.saveProvider();
  assert.deepEqual([saved[0].add, saved[0].apiKey, saved[0].model, app.formAdding], [true, 'sm_live_second', 'gpt-6.3-astra', false]);
});

test('a failed test keeps the typed form and shows the endpoint\'s own reason', async () => {
  const message = "Couldn't reach http://127.0.0.1:47399/v1 — nothing is listening there. Is the server running?";
  const { toasts } = setup({ discover: async () => ({ ok: false, error: { code: 'NETWORK', message } }) });
  chooseCustom('http://127.0.0.1:47399/v1');
  await app.testProvider();
  assert.equal($('#provider-status').textContent, message);
  assert.equal(toasts.at(-1), message);
  assert.equal($('#provider-base-url').value, 'http://127.0.0.1:47399/v1');
  assert.equal($('#provider-model-text-group').hidden, false);
});

test('another base URL after a test hides that endpoint\'s models until it is tested', async () => {
  setup();
  chooseCustom();
  await app.testProvider();
  assert.equal($('#provider-model-select-group').hidden, false);
  $('#provider-base-url').value = 'http://127.0.0.1:9999/v1';
  $('#provider-base-url').fire('input');
  assert.equal($('#provider-model-select-group').hidden, true);
  assert.equal($('#provider-model-text-group').hidden, false);
  // The same URL with a trailing slash is the same endpoint.
  $('#provider-base-url').value = `${BASE}/`;
  $('#provider-base-url').fire('input');
  assert.equal($('#provider-model-select-group').hidden, false);
});

test('testing again keeps the model picked before when the endpoint still lists it', async () => {
  setup();
  chooseCustom();
  await app.testProvider();
  app.pickFormModel(options()[1]);
  await app.testProvider();
  assert.equal(app.formModel(), 'stub-coder-mini');
  // An exact ID typed before the first test, which the endpoint does not list, is kept too.
  setup();
  chooseCustom();
  $('#provider-model').value = 'my-private-model';
  await app.testProvider();
  assert.equal(app.formModel(), 'my-private-model');
  assert.equal($('#model-picker-button').textContent, 'Other model ID…');
});

test('a stored key is offered only for the endpoint it belongs to', () => {
  setup({ provider: { ...FRESH, kind: 'custom', baseUrl: BASE, model: 'stub-coder-large', hasKey: true, configured: true, models: STUB_MODELS } });
  assert.equal($('#provider-api-key').placeholder, 'Saved. Leave empty to keep it.');
  $('#provider-base-url').value = 'https://api.openai.com/v1';
  $('#provider-base-url').fire('input');
  assert.equal($('#provider-api-key').placeholder, 'Your API key');
});

test('the form follows the saved provider when it changes elsewhere, unless the user is editing it', async () => {
  setup({ provider: { ...FRESH, kind: 'custom', baseUrl: BASE, model: 'stub-coder-large', configured: true, models: STUB_MODELS } });
  assert.equal($('#provider-kind').value, 'custom');
  assert.equal(app.formModel(), 'stub-coder-large');
  // The composer's model menu switched the model: the Assistant picker shows it.
  app.provider = { ...app.provider, model: 'stub-coder-mini' };
  app.renderProviderStatus();
  assert.equal(app.formModel(), 'stub-coder-mini');
  // While the user edits, a render keeps their edits.
  $('#provider-base-url').value = 'http://127.0.0.1:8080/v1';
  $('#provider-base-url').fire('input');
  app.provider = { ...app.provider, model: 'stub-coder-large' };
  app.renderProviderStatus();
  assert.equal($('#provider-base-url').value, 'http://127.0.0.1:8080/v1');
  // Another provider chosen in the menu: the form shows that one.
  app.provider = { ...FRESH, profileId: 'p-other' };
  app.renderProviderStatus();
  assert.equal($('#provider-kind').value, 'scalemax');
  assert.equal($('#provider-api-key').value, '');
});

test('the Assistant picker opens with the keyboard and Escape closes it', async () => {
  setup();
  chooseCustom();
  await app.testProvider();
  const picker = $('#model-picker');
  picker.fire('keydown', { key: 'ArrowDown' });
  assert.equal($('#model-picker-list').hidden, false);
  assert.equal(document.activeElement, options()[0], 'the chosen model has focus');
  picker.fire('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement, options()[1]);
  picker.fire('keydown', { key: 'End' });
  assert.equal(document.activeElement, options().at(-1));
  picker.fire('keydown', { key: 'Escape' });
  assert.equal($('#model-picker-list').hidden, true);
  assert.equal(document.activeElement, $('#model-picker-button'));
});

test('ScaleMax lists its models after a test; Save sends the endpoint that accepted the key', async () => {
  const scalemax = [{ id: 'flux-2-pro', displayName: 'FLUX 2 Pro', chat: false, output: 'image' },
    { id: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash', chat: true }];
  const { saved } = setup({ discover: async () => ({ ok: true, data: { kind: 'scalemax', baseUrl: 'https://api.scalemax.pro/v1', models: scalemax } }) });
  assert.equal($('#provider-model-select-group').hidden, false);
  assert.equal($('#provider-model-text-group').hidden, true);
  assert.equal($('#model-picker-button').disabled, true);
  assert.equal($('#model-picker-button').textContent, 'Test the connection to load models');
  $('#provider-api-key').value = 'sm_live_test_key_1234567890';
  await app.testProvider();
  // Chat models only, and no "Other model ID…" for ScaleMax.
  assert.deepEqual(optionLines(), [['DeepSeek V4 Flash', 'deepseek-v4-flash']]);
  assert.equal($('#provider-detected-base').textContent, 'Requests go to https://api.scalemax.pro/v1.');
  await app.saveProvider();
  assert.deepEqual([saved[0].kind, saved[0].model, saved[0].baseUrl, saved[0].enabledModels, saved[0].models.length],
    ['scalemax', 'deepseek-v4-flash', 'https://api.scalemax.pro/v1', ['deepseek-v4-flash'], 2]);
});

test('no id is used twice in the page: the picker listeners find the picker', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), []);
  // The ways to connect a model under an empty chat, and the one in the message box (src/app.js renderModelSetup).
  for (const id of ['connect-ways', 'connect-key', 'connect-endpoint', 'model-picker-open', 'model-picker']) assert.ok(ids.includes(id), id);
});
