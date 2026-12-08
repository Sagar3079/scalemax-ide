import test from 'node:test';
import assert from 'node:assert/strict';
import { askedFor, recallStep } from '../src/composer-help.js';
import { modelPicks, matchesSearch, priceTier } from '../src/model-picks.js';
import { RECIPES, recipeFor } from '../src/recipes.js';
import { BUILTIN_COMMANDS, runSlashCommand } from '../src/slash-ui.js';

test('words that clearly ask for a new picture or video are noticed, in English and Hindi', () => {
  for (const text of [
    'Make a poster image', 'make me a logo for my bakery', 'Generate an image of a cat on a skateboard', 'design a banner for Diwali sale',
    'can you make a wallpaper with mountains', 'draw a cat', 'Draw me a cute dog', 'paint a sunset over the sea', 'Make 3 stickers for my WhatsApp group',
    'Make a banner for my website',
    'ek poster banao diwali sale ka', 'mere shop ka logo bana do', 'Diwali ka banner banaiye', 'logo generate karo mere cafe ke liye', 'ek cat draw karo', 'photo banake do',
    'एक पोस्टर बनाओ', 'शेर की तस्वीर बना दो',
  ]) assert.equal(askedFor(text), 'image', text);
  for (const text of ['Make a short video of a running horse', 'create an animation of rain on a window', 'ek video banao']) assert.equal(askedFor(text), 'video', text);
});

test('everything else is left alone', () => {
  for (const text of [
    'Explain this photo', 'What is in this picture?', 'How do I make an image smaller in CSS?', 'Generate a Python script that downloads images',
    'make the image bigger', 'Make my photo brighter', 'draw conclusions from this data', 'I want to draw attention to the new offer',
    'draw a flowchart for the login process', 'Make a table of student fees', 'Write a caption for my photo', 'Summarise this article', '', 'image',
    'Make a website with pictures', 'create a video player component', 'Make a presentation with images', 'make a summary of the video', '/make an image',
    '```\nmake a poster\n```', `make a poster ${'word '.repeat(200)}`,
  ]) assert.equal(askedFor(text), '', text);
  assert.equal(askedFor(null), '');
});

test('the arrows go back through the messages, and forward to an empty box', () => {
  const list = ['one', 'two'];
  assert.deepEqual(recallStep(list, 2, 'ArrowUp'), { at: 1, text: 'two' });
  assert.deepEqual(recallStep(list, 1, 'ArrowUp'), { at: 0, text: 'one' });
  assert.equal(recallStep(list, 0, 'ArrowUp'), null);
  assert.deepEqual(recallStep(list, 0, 'ArrowDown'), { at: 1, text: 'two' });
  assert.deepEqual(recallStep(list, 1, 'ArrowDown'), { at: 2, text: '' });
  assert.equal(recallStep(list, 2, 'ArrowDown'), null);
  assert.equal(recallStep([], 0, 'ArrowUp'), null);
});

const model = (id, input, output, more = {}) => ({
  id, displayName: id, available: true, chat: true, tools: true, vision: true, pricing: { inputPerMillion: input, outputPerMillion: output }, ...more,
});

test('a price word only for models with known prices', () => {
  assert.equal(priceTier(model('a', 0, 0)), 'free');
  assert.equal(priceTier(model('a', 0.5, 2)), 'low');
  assert.equal(priceTier(model('a', 2, 10)), 'standard');
  assert.equal(priceTier(model('a', 5, 25)), 'premium');
  for (const pricing of [undefined, {}, { inputPerMillion: null, outputPerMillion: 1 }, { inputPerMillion: -1, outputPerMillion: 1 }]) {
    assert.equal(priceTier({ id: 'a', pricing }), '');
  }
});

test('Fast, Smart and Best come from the catalog: cheap and quick, standard, premium, newest of their line', () => {
  const catalog = [
    model('free-thing', 0, 0), model('big-5', 5, 25), model('big-5-5', 5, 25), model('mid-2', 2, 10), model('tiny-flash', 0.1, 0.3, { vision: false }),
    model('some-luna', 0.3, 1), model('plain', 0.1, 0.1), model('mid-2-fast', 2, 10), model('gone-9', 9, 40, { available: false }), model('no-tools', 2, 9, { tools: false }),
  ];
  const picks = Object.fromEntries(modelPicks(catalog).map((pick) => [pick.id, pick.model.id]));
  assert.deepEqual(picks, { fast: 'some-luna', smart: 'mid-2', best: 'big-5-5' });
  assert.deepEqual(modelPicks([model('x', 1, 2, { pricing: undefined })]), [], 'no prices: no guesses');
  assert.deepEqual(modelPicks(null), []);
  // A speed tier costs several times as much: never picked for anyone.
  assert.deepEqual(modelPicks([model('mid-2-fast', 2, 10), model('mid-2-ultrafast', 2, 10)]), []);
});

test('the search box matches every word, in the name or in what a model can do', () => {
  const haiku = model('claude-haiku-5-5', 0.5, 2, { displayName: 'Claude Haiku 5.5', reasoning: true });
  for (const query of ['', '  ', 'haiku', 'CLAUDE 5.5', 'thinking', 'cheap haiku', 'low cost', 'pictures']) assert.equal(matchesSearch(haiku, query), true, query);
  for (const query of ['opus', 'haiku opus', 'premium']) assert.equal(matchesSearch(haiku, query), false, query);
});

test('ready-made starts: none takes the name of an app command, and one with its subject is sent as its words', async () => {
  const taken = new Set(BUILTIN_COMMANDS.map((command) => command.name));
  for (const recipe of RECIPES) {
    assert.ok(!taken.has(recipe.name), recipe.name);
    assert.ok(recipe.description && recipe.prompt.endsWith(':\n'), recipe.name);
  }
  assert.equal(recipeFor('Explain')?.name, 'explain');
  assert.equal(recipeFor('nothing'), null);
  const input = { value: '/explain', focus() {}, setSelectionRange() {}, getAttribute: () => null };
  const before = { document: globalThis.document, window: globalThis.window };
  try {
    globalThis.document = { querySelector: (selector) => (selector === '#chat-input' ? input : null) };
    globalThis.window = { scalemaxAPI: { slash: { expand: async () => ({ ok: false, error: { code: 'NO_COMMAND' } }) } } };
    assert.deepEqual(await runSlashCommand({}, '/explain black holes'), { prompt: `${recipeFor('explain').prompt}black holes` });
    assert.deepEqual(await runSlashCommand({}, '/explain'), { handled: true });
    assert.equal(input.value, recipeFor('explain').prompt, 'without a subject its words wait in the box');
    // The user's own command of that name wins.
    globalThis.window.scalemaxAPI.slash.expand = async () => ({ ok: true, data: { name: 'explain', prompt: 'mine' } });
    assert.deepEqual(await runSlashCommand({}, '/explain black holes'), { prompt: 'mine', command: 'explain' });
    globalThis.window.scalemaxAPI.slash.expand = async () => ({ ok: false, error: { code: 'NO_COMMAND' } });
    assert.equal(await runSlashCommand({}, '/tmp is full'), null);
  } finally {
    Object.assign(globalThis, before);
  }
});
