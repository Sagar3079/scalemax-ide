/**
 * Pictures and videos the app made, in the conversation: one large, several as a neat grid, each
 * opening in the viewer; what they are (model, size, quality); Download, Copy, Edit, Animate and
 * Make again. One that could not be made says why, and what to do. Look: src/viewer.css .made.
 */
import { copyMedia, downloadAllMedia, downloadMedia, element, flashIcon, mediaBridge, mediaButton, mediaIcon, mediaUrl } from './media-actions.js';
import { canResume, jobAspect, mediaCaption, mediaFailure, normalizeMediaItems, normalizeMediaJob, sourceKind } from './media-job.mjs';
import { changeWords, makeActions, makeAgain, tryAgain } from './media-ui.js';
import { openConversation, pictureButton, promptOf } from './media-view.js';
import { createPlayer } from './player-ui.js';

// message -> { key, node }. The chat is drawn anew with every change; what a message made stays the
// same element, so pictures do not flicker and a video plays on.
const drawn = new WeakMap();

/** Adds what a message made (or asked for, or could not make) to its bubble. */
export function appendMessageMedia(app, bubble, message) {
  const job = normalizeMediaJob(message.mediaJob);
  if (message.mediaRequest) bubble.append(asked(app, message, job));
  if (message.role !== 'assistant') return;
  if (message.media?.length) bubble.append(made(app, message, job));
  else if (job?.failed) bubble.append(failed(app, message, job));
  else return;
  // Its own words ("1 image · …") are for the model that reads the conversation later.
  bubble.classList.add('has-media');
}

// Under the prompt: what it started from, and the settings.
function asked(app, message, job) {
  const line = element('div', 'made-asked');
  if (job?.sourceId && sourceKind(job.kind, job.mode) === 'image') {
    line.append(pictureButton({
      id: job.sourceId, name: 'The picture it started from', className: 'made-asked-picture', lazy: true,
      onOpen: (button) => openOne(app, job.sourceId, button),
    }));
  }
  line.append(element('span', 'msg-media-request', message.mediaRequest));
  return line;
}

// A picture of the conversation when it is in it, else on its own.
function openOne(app, id, from) {
  if (openConversation(app, id, { from })) return;
  void import('./viewer-ui.js').then(({ openViewer }) => openViewer(app, [{ src: mediaUrl(id), kind: 'image', name: 'The picture it started from', mediaId: id }], 0, { from }));
}

// ---- Made ------------------------------------------------------------------------------------

function made(app, message, job) {
  const items = normalizeMediaItems(message.media);
  // Drawn again only when what can be done with it changed (another provider's models).
  const key = items.flatMap((item) => makeActions(app, item).map((action) => `${action.label}${action.disabled ? 0 : 1}`)).join();
  const before = drawn.get(message);
  if (before && (before.key === key || before.node.querySelector('.player[data-state="playing"]'))) return before.node;
  const node = drawMade(app, message, job, items);
  drawn.set(message, { key, node });
  return node;
}

function drawMade(app, message, job, items) {
  const messages = app.currentTask()?.messages || [];
  const prompt = promptOf(messages, messages.indexOf(message));
  const many = items.length > 1;
  const box = element('div', 'made');
  const grid = element('div', `made-grid${many ? ' is-many' : ''}`);
  const gone = new Set();
  const missing = (id, figure) => {
    figure.classList.add('is-missing');
    gone.add(id);
    // Nothing is left to download or change; making it again still works.
    box.classList.toggle('is-missing', gone.size === items.length);
  };
  items.forEach((item, index) => {
    const words = prompt || (item.kind === 'video' ? 'Video' : 'Picture');
    const name = many ? `${words} (${index + 1} of ${items.length})` : words;
    const figure = element('figure', `made-item is-${item.kind}`);
    const ratio = item.width && item.height ? item.width / item.height : jobAspect(job || { kind: item.kind });
    figure.style.setProperty('--ratio', String(Math.round(ratio * 1000) / 1000));
    // A small picture is not blown up.
    if (!many && item.width) figure.style.setProperty('--most', `${Math.max(200, item.width)}px`);
    if (item.kind === 'image') drawPicture(app, message, item, figure, { name, many, missing });
    else drawVideo(app, message, item, figure, { name, missing });
    grid.append(figure);
  });
  box.append(grid);
  const caption = mediaCaption(items[0], job) || String(message.text || '');
  if (caption) box.append(element('div', 'made-caption', many && items[0].width ? `${items.length} pictures  ·  ${caption}` : caption));
  box.append(actionsFor(app, message, job, items, grid));
  return box;
}

// The size is known beforehand almost always; when it was not, the chat must not jump.
function settle(figure, ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0 || Math.abs(Number(figure.style.getPropertyValue('--ratio')) - ratio) < 0.02) return;
  const log = figure.closest('#chat-messages');
  const before = figure.offsetHeight;
  const fromBottom = log ? log.scrollHeight - log.scrollTop - log.clientHeight : Infinity;
  figure.style.setProperty('--ratio', String(Math.round(ratio * 1000) / 1000));
  if (log && fromBottom <= 80) log.scrollTop = log.scrollHeight;
  // Above what is being read: what is read stays where it is.
  else if (log && figure.getBoundingClientRect().bottom < log.getBoundingClientRect().top) log.scrollTop += figure.offsetHeight - before;
}

function drawPicture(app, message, item, figure, { name, many, missing }) {
  const button = pictureButton({
    id: item.id, name, className: 'made-open', imageClass: 'made-picture', lazy: true,
    onOpen: (from) => openConversation(app, item.id, { message, from }),
    onSize: (image) => { if (!many && image.naturalWidth) settle(figure, image.naturalWidth / image.naturalHeight); },
  });
  button.querySelector('img')?.addEventListener('error', () => missing(item.id, figure), { once: true });
  figure.append(button);
  if (!many) return;
  // Several: each has its own little buttons, shown while it is pointed at.
  const tools = element('div', 'made-tools');
  const edit = makeActions(app, item).find((action) => action.label === 'Edit');
  if (edit && !edit.disabled) tools.append(mediaButton('edit', 'Edit', edit.run, { className: 'made-tool', iconOnly: true, hint: edit.hint }));
  tools.append(
    copyButton(app, item, button, { className: 'made-tool', iconOnly: true }),
    mediaButton('download', 'Download', () => void downloadMedia(app, item.id), { className: 'made-tool', iconOnly: true }),
  );
  figure.append(tools);
}

function copyButton(app, item, holder, options) {
  return mediaButton('copy', options.iconOnly ? 'Copy picture' : 'Copy', async (_event, button) => {
    if (await copyMedia(app, item.id, holder?.querySelector('img'))) flashIcon(button, 'check', 'copy');
  }, { hint: 'Copy picture', ...options });
}

function drawVideo(app, message, item, figure, { name, missing }) {
  const player = createPlayer({
    src: mediaUrl(item.id), label: name,
    onExpand: ({ at, playing }) => openConversation(app, item.id, { message, from: figure, at, autoplay: playing }),
    onSize: ({ width, height }) => settle(figure, width / height),
    onFail: async () => {
      const result = await mediaBridge()?.info?.({ id: item.id }).catch(() => null);
      const there = Boolean(result?.ok && result.data?.exists);
      const note = element('div', 'made-gone');
      note.append(mediaIcon('broken'), element('span', '', there ? 'This video cannot play here. Download it to watch it in another app.' : 'No longer on this computer'));
      player.destroy();
      figure.replaceChildren(note);
      if (!there) missing(item.id, figure);
    },
  });
  figure.append(player.node);
}

function actionsFor(app, message, job, items, grid) {
  const row = element('div', 'made-actions');
  const add = (button, file = true) => {
    if (file) button.classList.add('needs-file');
    row.append(button);
  };
  const [item] = items;
  if (items.length > 1) add(mediaButton('download', 'Download all', () => void downloadAllMedia(app, items.map((entry) => entry.id))));
  else {
    add(mediaButton('download', 'Download', () => void downloadMedia(app, item.id)));
    if (item.kind === 'image') add(copyButton(app, item, grid, {}));
    for (const action of makeActions(app, item)) {
      const button = mediaButton(action.icon, action.label, action.run, { hint: action.hint });
      button.disabled = action.disabled;
      add(button);
    }
  }
  if (job) add(mediaButton('again', 'Make again', () => void makeAgain(app, message), { hint: 'The same again, with the same settings' }), false);
  return row;
}

// ---- Not made --------------------------------------------------------------------------------

function failed(app, message, job) {
  const { title, detail, topUp } = mediaFailure(job.kind, { code: job.code, message: job.error });
  const quiet = ['CANCELLED', 'CLOSED'].includes(job.code);
  const box = element('div', `made-failed${quiet ? ' is-quiet' : ''}`);
  box.setAttribute('role', 'note');
  const mark = element('span', 'made-failed-mark');
  mark.append(mediaIcon(topUp ? 'wallet' : job.kind === 'video' ? 'animate' : 'broken'));
  const words = element('div', 'made-failed-words');
  words.append(element('strong', '', title));
  if (detail) words.append(element('span', '', detail));
  const row = element('div', 'made-actions');
  const last = app.currentTask()?.messages?.at(-1) === message;
  // The first one is what to do.
  const buttons = [];
  // Credit is ScaleMax's; another provider's bill is paid elsewhere. "Add credit" opens the account of the key
  // in use: for a picture made with another one the way there is said instead.
  const payer = job.profileId && job.profileId !== app.provider?.profileId ? (app.providerProfiles || []).find((item) => item.id === job.profileId) : null;
  const renew = /key expired/.test(detail);
  if (topUp && payer?.kind === 'scalemax') words.append(element('span', '', `It is made with “${payer.name}”. Use that provider in Settings first, then ${renew ? 'renew its key' : 'add credit to it'} here.`));
  if (topUp && app.provider?.kind === 'scalemax' && (!job.profileId || job.profileId === app.provider.profileId)) buttons.push(mediaButton('wallet', renew ? 'Renew' : 'Add credit', () => void app.topUp()));
  if (canResume(job)) buttons.push(mediaButton('download', 'Get the video', () => void tryAgain(app, message, { resume: true }), { hint: 'See if it is ready. It is not charged again.' }));
  buttons.push(mediaButton('again', last ? 'Try again' : 'Make it now', () => void tryAgain(app, message)));
  if (job.prompt) buttons.push(mediaButton('edit', 'Change the words', () => changeWords(app, message)));
  buttons[0].classList.add('is-main');
  row.append(...buttons);
  words.append(row);
  box.append(mark, words);
  return box;
}
