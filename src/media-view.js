/**
 * The pictures of a conversation, small and large: the thumbnail button every picture of the app
 * is (src/media-chat.js, src/context-ui.js, src/media-ui.js), and the viewer (src/viewer-ui.js)
 * opened on all the pictures and videos of the task, from the one that was pressed.
 */
import { dragOut, element, mediaIcon, mediaUrl } from './media-actions.js';
import { normalizeMediaItems, normalizeMediaJob, mediaCaption } from './media-job.mjs';
import { openViewer } from './viewer-ui.js';

const KNOWN_ID = /^m-[a-f0-9]{16}$/;
let extraActions = () => [];

/** What can be done with a generated item in the viewer besides Copy and Download (media-ui.js). */
export function setViewerActions(actionsFor) {
  extraActions = actionsFor;
}

/** The words a generated picture came from: its own, or (older messages) the question before it. */
export function promptOf(messages, index) {
  const job = normalizeMediaJob(messages[index]?.mediaJob);
  if (job?.prompt) return job.prompt;
  for (let at = index - 1; at >= 0; at -= 1) if (messages[at].role === 'user') return String(messages[at].text || '');
  return '';
}

/** Everything the viewer can show of a task, in the order of the conversation. */
export function conversationItems(app, task = app.currentTask?.()) {
  const messages = Array.isArray(task?.messages) ? task.messages : [];
  const items = [];
  messages.forEach((message, index) => {
    for (const picture of message.role === 'user' && Array.isArray(message.images) ? message.images : []) {
      if (KNOWN_ID.test(picture?.id)) items.push({ src: mediaUrl(picture.id), kind: 'image', name: picture.name || 'Attached picture', mediaId: picture.id, message });
    }
    const job = normalizeMediaJob(message.mediaJob);
    for (const media of normalizeMediaItems(message.media)) {
      items.push({
        src: mediaUrl(media.id), kind: media.kind, name: promptOf(messages, index) || (media.kind === 'video' ? 'Video' : 'Picture'),
        // The viewer says the size itself.
        detail: mediaCaption({ kind: media.kind, seconds: media.seconds, width: 0 }, job && { ...job, options: { ...job.options, size: '', resolution: '' } }),
        mediaId: media.id, message, actions: extraActions(app, media, message),
      });
    }
  });
  return items;
}

/** Opens the viewer on the conversation's pictures, at the one with this id (in this message). */
export function openConversation(app, id, { message = null, from = null, at = 0, autoplay = false } = {}) {
  const items = conversationItems(app);
  let index = items.findIndex((item) => item.mediaId === id && (!message || item.message === message));
  if (index < 0) index = items.findIndex((item) => item.mediaId === id);
  if (index < 0) return null;
  if (at || autoplay) items[index] = { ...items[index], at, autoplay };
  return openViewer(app, items, index, { from });
}

/** Opens the viewer on the pictures of a row of thumbnails (the ones waiting in the message box). */
export function openRow(app, row, from) {
  const buttons = [...row.querySelectorAll('.picture-open:not(.is-missing)')];
  const items = buttons.map((button) => ({ src: mediaUrl(button.dataset.mediaId), kind: 'image', name: button.querySelector('img')?.alt, mediaId: button.dataset.mediaId }));
  return openViewer(app, items, buttons.indexOf(from), { from });
}

/**
 * A picture that opens large when it is pressed and can be dragged out of the window.
 * @param {{ id: string, name?: string, className?: string, imageClass?: string, lazy?: boolean, onOpen: (button: HTMLElement) => void, onSize?: (image: HTMLImageElement) => void }} options
 */
export function pictureButton({ id, name = '', className = '', imageClass = '', lazy = false, onOpen, onSize = null }) {
  const words = name || 'Picture';
  const button = element('button', `picture-open${className ? ` ${className}` : ''}`);
  button.dataset.mediaId = id;
  button.setAttribute('aria-label', `Open large: ${words.slice(0, 140)}`);
  const image = element('img', imageClass);
  image.alt = words;
  if (lazy) image.loading = 'lazy';
  image.addEventListener('load', () => onSize?.(image), { once: true });
  image.addEventListener('error', () => {
    // The file was deleted (or never arrived): said in its place, and nothing to open.
    button.classList.add('is-missing');
    button.disabled = true;
    button.draggable = false;
    button.setAttribute('aria-label', `${words.slice(0, 140)}. No longer on this computer.`);
    button.title = 'No longer on this computer';
    button.replaceChildren(mediaIcon('broken'), element('span', 'picture-missing', 'No longer on this computer'));
  }, { once: true });
  button.append(image);
  button.addEventListener('click', () => onOpen(button));
  dragOut(button, id);
  image.src = mediaUrl(id);
  return button;
}
