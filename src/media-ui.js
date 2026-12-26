/**
 * ScaleMax image and video generation in the composer.
 *
 * When an image or video model is picked in the model menu, the message box of that chat makes
 * pictures or videos (task.making, src/composer-ui.js mediaMode): the options the model advertises
 * (sizes, qualities, number of images, aspect ratios, resolutions, duration, edit / image-to-video
 * / extend) appear above the message box, with the provider's list price. Send becomes Generate.
 * A picture added in this mode is the one to change (or a video's first frame). Every other chat
 * stays what it is; the model and the options used last are the same for all.
 *
 * Results are stored by the main process; src/media-chat.js shows them in the chat, src/media-job.mjs
 * says what a message keeps of them. DOM is built with textContent and CSSOM only (CSP).
 */
import { currentMediaModel, keepMaking, makingElsewhere, mediaMode, mediaModels, modelsOf, renderModelButton, sayMakingElsewhere } from './composer-ui.js';
import { element, mediaBridge, mediaButton, mediaUrl } from './media-actions.js';
import { failureText, nearestShape, normalizeMakingFrom, normalizeMediaJob, qualityLabel, sizeLabel, sizeParts, sourceKind } from './media-job.mjs';
import { pictureButton, setViewerActions } from './media-view.js';
import { setWaitProgress, waitCard } from './media-wait.js';
import { tickReply } from './reply-ui.js';
import { openViewer } from './viewer-ui.js';

const $ = (selector) => document.querySelector(selector);
const VIDEO_MODES = [
  ['generate', 'From words'],
  ['animate', 'From a picture'],
  ['edit', 'Change a video'],
  ['extend', 'Make it longer'],
];
const IMAGE_MODES = [
  ['generate', 'New picture'],
  ['edit', 'Change a picture'],
];
const PLACEHOLDERS = {
  image: { generate: 'Describe the picture', edit: 'Say what to change in the picture' },
  video: {
    generate: 'Describe the video: what is in it, what moves, the style', animate: 'Say what should move in the picture',
    edit: 'Say what to change in the video', extend: 'Say what happens next in the video',
  },
};
// requestId -> the job of a generation in progress (media-job.mjs).
const running = new Map();

export { mediaMode };

// What is started from belongs to its chat: another chat begins with a new picture, and finds its
// own choice again, also after a restart (task.makingFrom, noteFrom). `app.mediaState` is the one of the chat
// on screen.
function freshState(app, chat) {
  const fresh = { image: { mode: 'generate', source: null }, video: { mode: 'generate', source: null } };
  const task = (app.tasks || []).find((item) => item.id === chat);
  const from = task?.making ? normalizeMakingFrom(task.makingFrom) : null;
  if (from) fresh[task.making] = { source: null, ...from };
  return fresh;
}
function state(app) {
  const chat = app.currentTaskId || '';
  app.mediaState ??= freshState(app, chat);
  app.mediaChat ??= chat;
  if (app.mediaChat !== chat) {
    app.mediaKept ??= new Map();
    app.mediaKept.set(app.mediaChat, app.mediaState);
    app.mediaState = app.mediaKept.get(chat) || freshState(app, chat);
    app.mediaChat = chat;
  }
  return app.mediaState;
}

/** Keeps with a chat what its next picture or video starts from: the words that wait for it are kept, too. */
function noteFrom(app, chat) {
  const task = (app.tasks || []).find((item) => item.id === chat);
  if (!task) return;
  const from = task.making ? normalizeMakingFrom(stateOf(app, chat)?.[task.making]) : null;
  if (JSON.stringify(from) === JSON.stringify(normalizeMakingFrom(task.makingFrom))) return;
  if (from) task.makingFrom = from;
  else delete task.makingFrom;
  void app.persist?.('tasks');
}

/** The same of any chat, on screen or not. */
function stateOf(app, chat) {
  if (chat === (app.currentTaskId || '')) return state(app);
  return (app.mediaChat === chat ? app.mediaState : app.mediaKept?.get(chat)) || freshState(app, chat);
}

/** Whether a picture or a video was chosen in a chat to start from, and nothing was made of it yet. */
export function hasSource(app, chat) {
  const media = stateOf(app, chat);
  return Boolean(media.image.source || media.video.source);
}

/** A new chat starts as a chat, also in the empty one that is used again: nothing is left to make in it. */
export function forgetMaking(app, task) {
  delete task.making;
  delete task.makingBy;
  delete task.makingFrom;
  app.mediaKept?.delete(task.id);
  if (app.mediaChat === task.id) app.mediaState = freshState(app, task.id);
}

// The options in force: the saved ones, and while something is started from, its shape.
function optionsFor(app, kind, model, { shape, source } = state(app)[kind]) {
  return effectiveOptions(model, { ...app.settings[optionSetting(kind)], ...(shape && source ? shape : {}) });
}

const modelSetting = (kind) => (kind === 'image' ? 'imageModel' : 'videoModel');
const optionSetting = (kind) => (kind === 'image' ? 'imageOptions' : 'videoOptions');

// ---- What a model takes ------------------------------------------------------------

// The longest description a model takes when its entry does not say (lib/provider.cjs `media.maxPrompt`).
const PROMPT_LIMIT = 4000;

/** The longest description a model takes, in characters. */
export function promptLimit(model) {
  const named = model?.media?.maxPrompt;
  return Number.isSafeInteger(named) && named > 0 ? named : PROMPT_LIMIT;
}

/** Why a description cannot be sent, or ''. */
export function tooLong(model, text) {
  const limit = promptLimit(model);
  const length = String(text ?? '').trim().length;
  return length > limit ? `Too long for this model: ${length.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} characters.` : '';
}

// ---- Options -----------------------------------------------------------------------

/** The options to send: the saved choice when this model offers it, otherwise the model's default. */
export function effectiveOptions(model, saved = {}) {
  const media = model?.media;
  if (!media) return {};
  const choose = (value, list) => (list.includes(value) ? value : list[0]);
  if (media.kind === 'image') {
    const options = {};
    if (media.sizes.length) options.size = choose(saved.size, media.sizes);
    if (media.qualities.length) options.quality = choose(saved.quality, media.qualities);
    options.n = Number.isSafeInteger(saved.n) && saved.n >= 1 && saved.n <= media.maxImages ? saved.n : 1;
    return options;
  }
  const options = {};
  if (media.aspectRatios.length) options.aspectRatio = choose(saved.aspectRatio, media.aspectRatios);
  if (media.resolutions.length) {
    // The cheapest resolution by default: generating video reserves real credit.
    options.resolution = media.resolutions.includes(saved.resolution) ? saved.resolution : media.resolutions[0];
  }
  options.duration = Number.isSafeInteger(saved.duration) && saved.duration >= media.durationMin && saved.duration <= media.durationMax
    ? saved.duration : media.defaultDuration;
  return options;
}

function money(value) {
  return `$${value < 0.01 ? value.toFixed(3) : value.toFixed(2)}`;
}

/** The list-price estimate for these options, or '' when the provider publishes none. */
export function costEstimate(model, options) {
  const media = model?.media;
  if (!media) return '';
  if (media.kind === 'image') {
    const { min, max } = media.pricing || {};
    if (min === null || max === null || min === undefined) return '';
    const n = options.n || 1;
    return min === max ? `≈ ${money(min * n)}` : `≈ ${money(min * n)}–${money(max * n)}`;
  }
  const rates = media.pricing?.perSecond || {};
  const rate = rates[options.resolution] ?? rates['720p'] ?? Object.values(rates)[0];
  if (rate === undefined) return '';
  return `≈ ${money(Math.ceil(rate * (options.duration || media.defaultDuration) * 100) / 100)}`;
}

/** A one-line summary of a generation for the chat ("Picture · ScaleMax Image 2 · 1024 × 1024 · Low"). */
export function requestSummary(kind, model, mode, options) {
  const parts = [kind === 'image' ? 'Picture' : 'Video', model?.displayName || model?.id || ''];
  const labels = kind === 'image' ? IMAGE_MODES : VIDEO_MODES;
  if (mode !== 'generate') parts.push(labels.find(([value]) => value === mode)?.[1] || mode);
  if (kind === 'image') {
    if (options.size) parts.push(sizeParts(options.size)?.join(options.size.includes(':') ? ':' : ' × ') || sizeLabel(options.size));
    if (options.quality) parts.push(qualityLabel(options.quality));
    if (options.n > 1) parts.push(`${options.n} pictures`);
  } else {
    if (options.aspectRatio) parts.push(options.aspectRatio);
    if (options.resolution) parts.push(qualityLabel(options.resolution));
    if (options.duration) parts.push(`${options.duration} s`);
  }
  return parts.filter(Boolean).join(' · ');
}

// ---- The options above the message box ---------------------------------------------------------

function field(label, control, note = '') {
  const wrap = element('label', 'media-field');
  wrap.append(element('span', 'media-field-label', label), control);
  if (note) wrap.append(element('span', 'media-field-label', note));
  return wrap;
}

function select(values, current, onChange, label, words = (value) => value) {
  const node = document.createElement('select');
  node.className = 'media-select';
  node.setAttribute('aria-label', label);
  for (const value of values) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = words(value);
    node.append(option);
  }
  node.value = current;
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

/** Why a model cannot work this way, or ''. */
function modeProblem(model, kind, mode) {
  const media = model.media;
  const name = model.displayName || model.id;
  if (kind === 'image') return mode === 'edit' && !media.edit ? `${name} cannot change pictures.` : '';
  if (mode === 'generate') return media.textToVideo ? '' : `${name} needs a picture to start from.`;
  if (mode === 'animate') return media.imageToVideo ? '' : `${name} cannot start from a picture.`;
  if (mode === 'edit') return media.edit ? '' : `${name} cannot change videos.`;
  return media.extend ? '' : `${name} cannot make videos longer.`;
}

function modeSwitch(app, kind, model) {
  const group = element('div', 'segmented media-modes');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', kind === 'image' ? 'What to do with a picture' : 'What to do with a video');
  const current = state(app)[kind].mode;
  for (const [value, label] of kind === 'image' ? IMAGE_MODES : VIDEO_MODES) {
    const reason = modeProblem(model, kind, value);
    // Almost no model makes videos longer: that one shows only where it works.
    if (value === 'extend' && reason) continue;
    const option = element('button', 'segmented-option', label);
    option.setAttribute('role', 'radio');
    option.setAttribute('aria-checked', String(value === current));
    option.dataset.mediaMode = value;
    // The others stay visible; the ones this model cannot do explain why.
    if (reason) {
      option.disabled = true;
      option.title = reason;
    }
    option.addEventListener('click', () => {
      state(app)[kind].mode = value;
      renderMediaBar(app);
    });
    group.append(option);
  }
  return group;
}

function sourceChip(app, kind) {
  const media = state(app)[kind];
  const needs = sourceKind(kind, media.mode);
  if (!needs) return null;
  const wrap = element('div', 'media-source');
  const source = media.source?.kind === needs ? media.source : null;
  if (!source) {
    if (needs === 'video') {
      wrap.append(element('span', 'media-source-label muted', 'Press Edit under a video in this chat first'));
      return wrap;
    }
    const choose = mediaButton('picture', kind === 'image' ? 'Choose the picture' : 'Choose the first picture', () => void pickSource(app), { className: 'media-source-choose' });
    wrap.append(choose, element('span', 'media-source-label muted', 'or paste one here'));
    return wrap;
  }
  const tile = element('div', 'media-source-tile');
  if (source.kind === 'image') {
    tile.append(pictureButton({
      id: source.id, name: source.label || 'The picture to change', className: 'media-source-open',
      onOpen: (button) => openViewer(app, [{ src: mediaUrl(source.id), kind: 'image', name: source.label, mediaId: source.id }], 0, { from: button }),
    }));
  } else {
    const open = mediaButton('animate', 'Open the video', () => openViewer(app, [{ src: mediaUrl(source.id), kind: 'video', name: source.label, mediaId: source.id }], 0), { className: 'media-source-open is-video', iconOnly: true });
    tile.append(open);
  }
  const remove = mediaButton('close', source.kind === 'image' ? 'Remove the picture' : 'Remove the video', () => {
    media.source = null;
    // Nothing to change any more: back to a new one, where the model can.
    const model = currentMediaModel(app, kind);
    if (model && !modeProblem(model, kind, 'generate')) media.mode = 'generate';
    renderMediaBar(app);
    $('#chat-input')?.focus();
  }, { className: 'media-source-remove', iconOnly: true });
  tile.append(remove);
  const words = element('span', 'media-source-label', source.label || (source.kind === 'image' ? 'Your picture' : 'Your video'));
  words.title = source.label || '';
  wrap.append(tile, words);
  return wrap;
}

function showCost(app, kind, model, options) {
  const note = $('#media-bar .media-cost');
  if (!note) return;
  const cost = costEstimate(model, options);
  note.hidden = !cost;
  note.textContent = cost;
}

// How much of a long description fits, from the moment it matters; over the end it is said in red.
function showLength(app) {
  const note = $('#media-bar .media-length');
  if (!note) return;
  const kind = mediaMode(app);
  const model = kind ? currentMediaModel(app, kind) : null;
  const length = ($('#chat-input')?.value || '').trim().length;
  const limit = promptLimit(model);
  note.hidden = !model || length < limit * 0.8;
  note.textContent = note.hidden ? '' : `${length.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} characters`;
  note.classList.toggle('is-over', length > limit);
}

// Only the price depends on an option: the bar is not drawn again, so the control keeps the focus.
async function saveOptions(app, kind, patch) {
  const key = optionSetting(kind);
  app.settings[key] = { ...app.settings[key], ...patch };
  // Another shape was chosen: that one it is.
  if (patch.size || patch.aspectRatio) state(app)[kind].shape = null;
  const model = currentMediaModel(app, kind);
  if (model) showCost(app, kind, model, optionsFor(app, kind, model));
  await app.persist('settings');
}

/** What the empty message box says while it makes pictures or videos. */
export function mediaPlaceholder(app) {
  const kind = mediaMode(app);
  if (!kind) return '';
  // Something works in this chat: the words can be written now, and made when it has ended.
  if (app.waitReason?.()) return `Describe the ${kind === 'image' ? 'picture' : 'video'}. It can be made when this ${app.currentReply?.()?.kind === 'media' ? 'one is finished' : 'reply ends'}.`;
  return PLACEHOLDERS[kind][state(app)[kind].mode];
}

/** Shows the generation options of the selected model (or hides the bar in chat mode). */
export function renderMediaBar(app) {
  const bar = $('#media-bar');
  const kind = mediaMode(app);
  const input = $('#chat-input');
  const label = $('#send-label');
  const making = kind === 'image' ? 'Make the picture' : 'Make the video';
  if (label) label.textContent = kind ? making : 'Send';
  $('#send-btn')?.setAttribute('aria-label', kind ? making : 'Send message');
  const model = kind ? currentMediaModel(app, kind) : null;
  const mode = kind ? state(app)[kind] : null;
  // A mode the newly chosen model cannot do falls back to plain generation.
  if (kind && modeProblem(model, kind, mode.mode)) mode.mode = kind === 'video' && !model.media.textToVideo && model.media.imageToVideo ? 'animate' : 'generate';
  noteFrom(app, app.currentTaskId);
  if (input) input.placeholder = kind ? mediaPlaceholder(app) : app.chatPlaceholder?.() || 'Describe a task or ask a question';
  if (!bar) return;
  if (!kind) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  const media = model.media;
  const options = optionsFor(app, kind, model);
  const save = (patch) => void saveOptions(app, kind, patch);
  const nodes = [modeSwitch(app, kind, model)];
  const source = sourceChip(app, kind);
  if (source) nodes.push(source);
  if (kind === 'image') {
    if (media.sizes.length) nodes.push(field('Size', select(media.sizes, options.size, (value) => save({ size: value }), 'Size', sizeLabel)));
    if (media.qualities.length) nodes.push(field('Quality', select(media.qualities, options.quality, (value) => save({ quality: value }), 'Quality', qualityLabel)));
    if (media.maxImages > 1) {
      const counts = Array.from({ length: media.maxImages }, (_, index) => String(index + 1));
      nodes.push(field('How many', select(counts, String(options.n), (value) => save({ n: Number(value) }), 'How many pictures')));
    }
  } else if (mode.mode !== 'edit') {
    if (mode.mode !== 'extend') {
      if (media.aspectRatios.length) nodes.push(field('Shape', select(media.aspectRatios, options.aspectRatio, (value) => save({ aspectRatio: value }), 'Shape', sizeLabel)));
      if (media.resolutions.length) nodes.push(field('Quality', select(media.resolutions, options.resolution, (value) => save({ resolution: value }), 'Quality', qualityLabel)));
    }
    const duration = document.createElement('input');
    duration.type = 'number';
    duration.className = 'media-number';
    duration.min = String(media.durationMin);
    duration.max = String(media.durationMax);
    duration.step = '1';
    duration.value = String(options.duration);
    duration.setAttribute('aria-label', `Length in seconds, ${media.durationMin} to ${media.durationMax}`);
    duration.addEventListener('change', () => {
      const value = Math.round(Number(duration.value));
      if (!duration.value || !Number.isFinite(value)) {
        duration.value = String(optionsFor(app, kind, model).duration);
        return;
      }
      const allowed = Math.min(media.durationMax, Math.max(media.durationMin, value));
      if (duration.value !== String(allowed)) duration.value = String(allowed);
      save({ duration: allowed });
    });
    nodes.push(field('Seconds', duration, `${media.durationMin} to ${media.durationMax}`));
  }
  const note = element('span', 'media-cost');
  note.title = kind === 'video' ? 'What this video costs at most. It is taken when you press Send.' : 'What this costs, by quality';
  nodes.push(element('span', 'media-length'), note);
  const focused = bar.contains(document.activeElement);
  bar.replaceChildren(...nodes);
  showCost(app, kind, model, options);
  showLength(app);
  // The button pressed was drawn again: the keyboard stays where it was.
  if (focused) bar.querySelector(`[data-media-mode="${mode.mode}"]`)?.focus({ preventScroll: true });
}

// ---- What to start from --------------------------------------------------------------------------

const connected = (app) => Boolean(app.provider?.configured || app.isBrowserPreview?.());

/**
 * A model that can do `mode` here, and whose it is: { model, by }, or null. What a picture or video it is
 * about was made with comes first (`first`, a saved provider), then what the chat makes them with, then the
 * provider in use. `by`: the id of another saved provider ('' for the one in use), only ever one of these.
 */
function ableModel(app, kind, mode, first = '') {
  if (!connected(app)) return null;
  const now = makingElsewhere(app)?.id || '';
  const can = (model) => model && model.available !== false && !modeProblem(model, kind, mode);
  const of = (by) => {
    const model = mediaModels(modelsOf(app, by), kind).find(can);
    return model ? { model, by: by === app.provider?.profileId ? '' : by } : null;
  };
  const its = first && first !== (now || app.provider?.profileId) ? of(first) : null;
  if (its) return its;
  const own = currentMediaModel(app, kind);
  if (can(own)) return { model: own, by: mediaMode(app) === kind ? now : '' };
  return (now && of(now)) || of('');
}

/** The provider a picture or video of this chat is changed with, or '' for any: a video is only known to the key it was made with. */
function madeBy(app, id) {
  const message = (app.currentTask?.()?.messages || []).find((item) => item.media?.some((one) => one.id === id));
  const job = normalizeMediaJob(message?.mediaJob);
  return job?.apart || job?.kind === 'video' ? job.profileId || '' : '';
}

/** What a job keeps about whose key it was made with. */
const paidBy = (app, by) => {
  const profileId = by || app.provider?.profileId;
  return { profileId: profileId || undefined, apart: by ? true : undefined };
};

/** Why nothing here can do `mode`, in one sentence. */
function noModelWords(app, kind, mode) {
  if (!connected(app)) return 'Connect a model first: open Settings.';
  const what = {
    image: { generate: 'makes pictures', edit: 'can change pictures' },
    video: { generate: 'makes videos', animate: 'can make a video from a picture', edit: 'can change videos', extend: 'can make videos longer' },
  }[kind][mode] || 'can do this';
  return `No model of this provider ${what}. Another provider can be added in Settings.`;
}

/** The composer works from `source` ({ id, kind, label, width?, height? }) now; false when no model here can. */
export function startFrom(app, source, kind, mode) {
  const found = ableModel(app, kind, mode, madeBy(app, source.id));
  if (!found) {
    app.showToast(noModelWords(app, kind, mode));
    return false;
  }
  const { model, by } = found;
  const elsewhere = makingElsewhere(app)?.id || '';
  const switched = !by && app.settings[modelSetting(kind)] !== model.id;
  keepMaking(app, kind, undefined, by ? { profileId: by, model: model.id } : null);
  if (!by) app.settings[modelSetting(kind)] = model.id;
  // What comes out has the shape of what goes in, until another is chosen.
  const size = kind === 'image' && nearestShape(model.media.sizes, source);
  const aspectRatio = kind === 'video' && mode === 'animate' && nearestShape(model.media.aspectRatios, source);
  Object.assign(state(app)[kind], { mode, source, shape: size ? { size } : aspectRatio ? { aspectRatio } : null });
  void app.persist('settings');
  renderModelButton(app);
  renderMediaBar(app);
  app.updateSendEnabled?.();
  $('#chat-input')?.focus();
  if (switched) app.showToast(`Using ${model.displayName || model.id}`);
  if (by && by !== elsewhere) sayMakingElsewhere(app);
  return true;
}

const pictureMode = (kind) => (kind === 'image' ? 'edit' : 'animate');

async function pickSource(app) {
  const bridge = mediaBridge();
  if (!bridge?.pickImage) { app.showToast('Pictures need the desktop app'); return; }
  const result = await bridge.pickImage();
  if (!result?.ok) { app.showToast(result?.error?.message || 'That picture could not be used'); return; }
  if (result.data) startFromPicture(app, result.data);
}

/**
 * A picture added in the message box (pasted, dropped, picked) while an image or a video is being
 * made: it becomes the one to start from. False, with the reason said, when no model here can.
 */
export function startFromPicture(app, picture) {
  const kind = mediaMode(app);
  return kind ? startFrom(app, { id: picture.id, kind: 'image', label: picture.name || 'Your picture', width: picture.width, height: picture.height }, kind, pictureMode(kind)) : false;
}

// ---- Generating ----------------------------------------------------------------------

/** What is being made, kept with the message that asked for it: a crash does not lose a video that is paid for (cutOffJob). */
function noteJob(app, taskId, job) {
  const asked = app.tasks.find((item) => item.id === taskId)?.messages.at(-1);
  if (!asked?.mediaRequest) return;
  asked.mediaJob = normalizeMediaJob(job);
  void app.persist('tasks');
}

/**
 * Runs a job (media-job.mjs) as a reply of the task: the task can be left while the video renders.
 * The result, or why there is none, is added as the reply. `resume` (a video's task id) asks after
 * one that was started before. Resolves to true once it ended, however it ended.
 */
export async function runMediaJob(app, taskId, job, { resume = '' } = {}) {
  const { kind, model, prompt, mode, options, sourceId, profileId } = job;
  const requestId = `media-${taskId}-${Date.now()}`;
  const kept = normalizeMediaJob({ ...job, failed: false, ...(resume ? { taskId: resume } : { taskId: '' }) });
  running.set(requestId, kept);
  noteJob(app, taskId, kept);
  app.beginReply(taskId, requestId, { kind: 'media', mediaKind: kind });
  let result;
  try {
    result = await mediaBridge().generate({ requestId, kind, model, prompt, mode, options, ...(profileId ? { profileId } : {}), ...(sourceId ? { sourceId } : {}), ...(resume ? { resume } : {}) });
  } catch (error) {
    result = { ok: false, error: { message: error?.message || '' } };
  }
  running.delete(requestId);
  app.endReply(taskId, requestId, { quiet: true });
  // The task was deleted meanwhile (its generation was stopped then), or the window is going away
  // and already noted that this generation did not finish (app.keepRunningReplies).
  if (!app.tasks.some((item) => item.id === taskId) || app.leaving) return true;
  if (!result?.ok) {
    const error = { code: String(result?.error?.code || ''), message: String(result?.error?.message || '') };
    app.appendMessage('assistant', failureText(kind, error), taskId, { mediaJob: { ...kept, failed: true, code: error.code, error: error.message } });
    return true;
  }
  const items = result.data.items || [];
  const count = items.length;
  app.appendMessage('assistant', `${kind === 'image' ? `${count} picture${count === 1 ? '' : 's'}` : 'Video'} · ${kept.modelName || model}`, taskId, { media: items, mediaJob: kept });
  // One change after another: the next one starts from this result.
  const shown = taskId === app.currentTaskId;
  const made = stateOf(app, taskId)[kind];
  if (mode === 'edit' && kind === 'image' && count === 1 && made.source && made.source.id === sourceId) {
    made.source = { id: items[0].id, kind: 'image', label: 'The picture just made' };
    noteFrom(app, taskId);
    if (shown && mediaMode(app) === kind) renderMediaBar(app);
  }
  return true;
}

/**
 * Sends the composer text as an image or video generation (`kind`: what the box made as Send was
 * pressed). The prompt and the options appear as the user's message; the result (or the error) as
 * the reply.
 */
export async function generateFromComposer(app, text, taskId, kind = mediaMode(app, (app.tasks || []).find((task) => task.id === taskId))) {
  // (Never without the box having said so: each one costs.)
  if (!kind) return false;
  if (!mediaBridge()?.generate) { app.showToast('Pictures and videos need the desktop app'); return false; }
  // Of the chat it was sent in: another one may be on screen by now.
  const media = stateOf(app, taskId)[kind];
  const task = (app.tasks || []).find((item) => item.id === taskId) || null;
  const model = currentMediaModel(app, kind, task);
  if (!model) { app.showToast(`Choose a model for the ${kind === 'image' ? 'picture' : 'video'} first`); return false; }
  const problem = tooLong(model, text);
  if (problem) { app.showToast(problem); return false; }
  const needs = sourceKind(kind, media.mode);
  if (needs && media.source?.kind !== needs) {
    app.showToast(needs === 'video' ? 'Press Edit under a video in this chat first' : 'Choose a picture first');
    return false;
  }
  const options = needs === 'video' && media.mode === 'edit' ? {} : optionsFor(app, kind, model, media);
  const job = { kind, model: model.id, modelName: model.displayName || model.id, mode: media.mode, prompt: text, options, ...paidBy(app, makingElsewhere(app, task)?.id), ...(needs ? { sourceId: media.source.id } : {}) };
  return startJob(app, taskId, job, model);
}

async function startJob(app, taskId, job, model) {
  const summary = requestSummary(job.kind, model, job.mode, job.options);
  if (!app.appendMessage('user', job.prompt, taskId, { mediaRequest: summary, ...(job.sourceId ? { mediaJob: job } : {}) })) return false;
  return runMediaJob(app, taskId, job);
}

// The model of a job, and whose it is ({ model, by }), when the task can start one now; otherwise says
// why and returns null. One made with another provider's key is made again with the same.
function readyFor(app, task, job, { failed = false } = {}) {
  if (!task || !job) return null;
  if (!mediaBridge()?.generate) { app.showToast('Pictures and videos need the desktop app'); return null; }
  if (app.replies.has(task.id)) { app.showToast('Wait until this one is finished'); return null; }
  const found = connected(app) && sameModel(app, job);
  if (found) return found;
  const how = failed ? 'Change the words' : `+, then ${job.kind === 'image' ? 'Make a picture' : 'Make a video'},`;
  app.showToast(ableModel(app, job.kind, job.mode, job.apart ? job.profileId : '') ? `${job.modelName || 'That model'} is not here any more. Press ${how} to use another one.`
    : noModelWords(app, job.kind, job.mode));
  return null;
}

// The model a job was made with, where it is now: { model, by }, or null.
function sameModel(app, job, fits = () => true) {
  for (const by of new Set([job.apart && job.profileId !== app.provider?.profileId ? job.profileId : '', ''])) {
    const model = mediaModels(modelsOf(app, by), job.kind).find((entry) => entry.id === job.model && entry.available !== false && fits(entry));
    if (model) return { model, by };
  }
  return null;
}

/** The same again, with the same settings, as a new message. */
export async function makeAgain(app, message) {
  const task = app.currentTask();
  const job = normalizeMediaJob(message.mediaJob);
  const found = readyFor(app, task, job);
  return found ? startJob(app, task.id, { ...job, taskId: undefined, failed: false, ...paidBy(app, found.by) }, found.model) : false;
}

/** Another try in the place of one that failed; with `resume`, the video it started is asked after. */
export async function tryAgain(app, message, { resume = false } = {}) {
  const task = app.currentTask();
  const job = normalizeMediaJob(message.mediaJob);
  // (A video that was started is asked after with the key it was started with.)
  const found = resume ? null : readyFor(app, task, job, { failed: true });
  if (resume ? !task || !job?.taskId || app.replies.has(task.id) : !found) return false;
  // Something was said after it: the prompt is asked anew at the end.
  if (task.messages.at(-1) !== message) {
    if (!resume) return makeAgain(app, message);
  } else task.messages.pop();
  app.updateTask(task);
  return resume ? runMediaJob(app, task.id, job, { resume: job.taskId }) : runMediaJob(app, task.id, { ...job, ...paidBy(app, found.by) });
}

/** Puts the words and the settings of a job back in the message box, to change them. */
export function changeWords(app, message) {
  const job = normalizeMediaJob(message.mediaJob);
  const input = $('#chat-input');
  if (!job || !input) return;
  if (input.value.trim() && input.value.trim() !== job.prompt.trim()) {
    app.showToast('There are other words in the message box. Send or clear them first.');
    return;
  }
  // The model it was asked of, or another one that can do the same; without one the box stays as it is.
  const found = connected(app) && (sameModel(app, job, (entry) => !modeProblem(entry, job.kind, job.mode))
    || ableModel(app, job.kind, job.mode, job.apart ? job.profileId : ''));
  if (!found) {
    app.showToast(noModelWords(app, job.kind, job.mode));
    return;
  }
  const { model, by } = found;
  keepMaking(app, job.kind, undefined, by ? { profileId: by, model: model.id } : null);
  if (!by) app.settings[modelSetting(job.kind)] = model.id;
  app.settings[optionSetting(job.kind)] = { ...app.settings[optionSetting(job.kind)], ...job.options };
  const media = state(app)[job.kind];
  media.mode = job.mode;
  // The size it was asked in, not the shape of something picked since.
  media.shape = null;
  if (job.sourceId) media.source = { id: job.sourceId, kind: sourceKind(job.kind, job.mode), label: 'The one from before' };
  void app.persist('settings');
  renderModelButton(app);
  renderMediaBar(app);
  input.value = job.prompt;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  app.updateSendEnabled?.();
  input.focus();
  if (model.id !== job.model) app.showToast(`${job.modelName || 'That model'} is not here any more. Using ${model.displayName || model.id}.`);
}

/** What a message keeps of a generation the closing window cuts off (app.keepRunningReplies). */
export function unfinishedJob(requestId) {
  const job = running.get(requestId);
  return job ? { ...job, failed: true, code: 'CLOSED' } : null;
}

/** The card of a generation in progress, above its status line. */
export function renderWaiting(reply) {
  const card = waitCard(running.get(reply.requestId) || { kind: reply.mediaKind || 'image', options: {} });
  setWaitProgress(card, reply.progress);
  return card;
}

/**
 * Stops the generation of the task on screen. Resolves to main's answer ({ ok, data: stopped }),
 * or false when that task is not generating.
 */
export async function cancelGeneration(app) {
  const reply = app.currentReply?.();
  if (reply?.kind !== 'media') return false;
  return mediaBridge()?.cancel(reply.requestId) ?? false;
}

// ---- What can be done with a generated picture or video ----------------------------------------

/** [{ label, icon, hint, disabled, run }]: Edit, Animate, Make it longer. */
export function makeActions(app, item) {
  const label = item.kind === 'image' ? 'From this chat' : 'Video from this chat';
  const by = madeBy(app, item.id);
  const action = (words, icon, kind, mode, hint, none) => {
    const able = Boolean(ableModel(app, kind, mode, by));
    return { label: words, icon, hint: able ? hint : none, disabled: !able, run: () => startFrom(app, { id: item.id, kind: item.kind, label, width: item.width, height: item.height }, kind, mode) };
  };
  if (item.kind === 'image') {
    return [
      action('Edit', 'edit', 'image', 'edit', 'Say what to change in this picture', 'No model here can change pictures'),
      action('Animate', 'animate', 'video', 'animate', 'Make a video from this picture', 'No model here can make a video from a picture'),
    ];
  }
  const longer = action('Make longer', 'plus', 'video', 'extend', 'Say what happens next', '');
  return [
    action('Edit', 'edit', 'video', 'edit', 'Say what to change in this video', 'No model here can change videos'),
    ...(longer.disabled ? [] : [longer]),
  ];
}

export function bindMediaUi(app) {
  setViewerActions(makeActions);
  mediaBridge()?.onProgress?.((progress) => {
    const job = running.get(progress?.requestId);
    const reply = app.replyFor?.(progress?.requestId);
    if (job && typeof progress.taskId === 'string' && job.taskId !== progress.taskId) {
      job.taskId = progress.taskId;
      if (reply) noteJob(app, reply.taskId, job);
    }
    if (!reply || reply.kind !== 'media') return;
    reply.mediaPhase = progress.phase;
    reply.progress = Number.isFinite(progress.progress) ? progress.progress : reply.progress;
    if (reply.taskId !== app.currentTaskId) return;
    tickReply(reply);
    setWaitProgress(reply.view?.bubble?.querySelector('.media-wait'), reply.progress);
  });
  window.addEventListener('scalemax:composer-mode', () => renderMediaBar(app));
  $('#chat-input')?.addEventListener('input', () => showLength(app));
  renderMediaBar(app);
}
