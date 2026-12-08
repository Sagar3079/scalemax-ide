/**
 * The card under a message while its picture or video is being made: an empty frame in the right
 * shape for each one that will come, and how far it is. Look: src/viewer.css .media-wait.
 */
import { element, mediaIcon } from './media-actions.js';
import { jobAspect, jobCount } from './media-job.mjs';

/** The card for a job ({ kind, options, … }). */
export function waitCard(job) {
  const card = element('div', 'media-wait');
  card.dataset.kind = job.kind;
  const count = jobCount(job);
  const frames = element('div', `made-grid${count > 1 ? ' is-many' : ''}`);
  for (let index = 0; index < count; index += 1) {
    const frame = element('div', 'media-wait-frame');
    frame.style.setProperty('--ratio', String(count > 1 ? 1 : jobAspect(job)));
    frame.append(mediaIcon(job.kind === 'video' ? 'animate' : 'picture'));
    frames.append(frame);
  }
  const bar = element('div', 'media-wait-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', job.kind === 'video' ? 'Making the video' : count > 1 ? 'Making the pictures' : 'Making the picture');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.append(element('span', 'media-wait-fill'));
  const hint = element('p', 'media-wait-hint', job.kind === 'video'
    ? 'A video usually takes one to three minutes. You can work in another task meanwhile.'
    : 'A picture usually takes less than a minute.');
  card.append(frames, bar, hint);
  setWaitProgress(card, null);
  return card;
}

/** How far it is: 0 to 100, or null while nobody knows (the bar then only moves). */
export function setWaitProgress(card, percent) {
  const bar = card?.querySelector?.('.media-wait-bar');
  if (!bar) return;
  const known = Number.isFinite(percent) && percent > 0;
  bar.classList.toggle('is-unknown', !known);
  const fill = bar.querySelector('.media-wait-fill');
  if (known) {
    const value = Math.min(100, Math.round(percent));
    bar.setAttribute('aria-valuenow', String(value));
    if (fill) fill.style.width = `${value}%`;
  } else {
    bar.removeAttribute('aria-valuenow');
    if (fill) fill.style.width = '';
  }
}
