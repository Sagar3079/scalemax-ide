/**
 * The app's video player: the same one under a reply and in the viewer (src/viewer-ui.js). Play
 * and pause, a bar to seek with, the time, the speed, the sound, and a large view (or the full
 * screen, once it is large). Look: src/viewer.css .player.
 *
 * Keys, while something in it has the focus: Space or K plays and pauses, the arrows move two
 * seconds, M mutes, F is the large view. One video plays at a time. DOM by createElement only.
 */
import { element, mediaButton, mediaIcon } from './media-actions.js';
import { clockText } from './viewer-math.mjs';

const SPEEDS = [1, 1.25, 1.5, 2, 0.5];
const SKIP_SECONDS = 2;
let playing = null;

/**
 * @param {{
 *   src: string, label?: string, large?: boolean, autoplay?: boolean, at?: number,
 *   onExpand?: (state: { at: number, playing: boolean }) => void, onFail?: () => void, onSize?: (size: { width: number, height: number, seconds: number }) => void,
 * }} options  large: it is the viewer's (its big button is the full screen); onExpand: the large
 *   view was asked for; onFail: the video cannot be played; onSize: its size and length are known.
 */
export function createPlayer({ src, label = 'Video', large = false, autoplay = false, at = 0, onExpand = null, onFail = null, onSize = null }) {
  const node = element('div', `player${large ? ' is-large' : ''}`);
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', label);
  const video = element('video', 'player-video');
  video.playsInline = true;
  video.preload = autoplay ? 'auto' : 'metadata';
  video.tabIndex = -1;
  // The app's own buttons only.
  video.disablePictureInPicture = true;
  video.setAttribute('aria-label', label);

  const big = element('button', 'player-big');
  big.setAttribute('aria-label', 'Play');
  big.append(mediaIcon('play'));

  const bar = element('div', 'player-bar');
  const toggleButton = mediaButton('play', 'Play', () => toggle(), { className: 'player-btn', iconOnly: true });
  const time = element('span', 'player-time', '0:00');
  const seek = element('input', 'player-seek');
  seek.type = 'range';
  seek.min = '0';
  seek.max = '1';
  seek.step = '0.01';
  seek.value = '0';
  seek.setAttribute('aria-label', 'Seek');
  const speed = element('button', 'player-btn player-speed', '1×');
  speed.setAttribute('aria-label', 'Speed, 1×');
  speed.title = 'Speed';
  const sound = mediaButton('sound', 'Mute', () => { video.muted = !video.muted; }, { className: 'player-btn', iconOnly: true });
  const expand = mediaButton('expand', large ? 'Full screen' : 'Large view', () => enlarge(), { className: 'player-btn', iconOnly: true });
  bar.append(toggleButton, time, seek, speed, sound, expand);
  node.append(video, big, bar);

  let seeking = false;
  let frame = 0;
  let destroyed = false;

  const length = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0);

  function showTime() {
    const total = length();
    const words = total ? `${clockText(video.currentTime)} / ${clockText(Math.round(total))}` : clockText(video.currentTime);
    if (time.textContent !== words) time.textContent = words;
    if (!seeking) seek.value = String(video.currentTime);
    seek.setAttribute('aria-valuetext', `${clockText(video.currentTime)} of ${clockText(Math.round(total))}`);
  }
  function tick() {
    frame = 0;
    if (destroyed) return;
    showTime();
    if (!video.paused && !video.ended) frame = window.requestAnimationFrame(tick);
  }
  function showState() {
    const on = !video.paused && !video.ended;
    node.dataset.state = on ? 'playing' : video.ended ? 'ended' : 'paused';
    const name = on ? 'pause' : video.ended ? 'again' : 'play';
    const words = on ? 'Pause' : video.ended ? 'Play again' : 'Play';
    toggleButton.querySelector('.media-icon')?.replaceWith(mediaIcon(name));
    toggleButton.setAttribute('aria-label', words);
    toggleButton.title = words;
    big.querySelector('.media-icon')?.replaceWith(mediaIcon(name === 'pause' ? 'play' : name));
    big.setAttribute('aria-label', words);
    if (on && !frame) frame = window.requestAnimationFrame(tick);
    showTime();
  }
  function play() {
    const started = video.play();
    // Refused (no gesture yet) or cut short by a pause: it simply stays paused.
    started?.catch?.(() => {});
  }
  function toggle() {
    if (video.paused || video.ended) play();
    else video.pause();
  }
  function enlarge() {
    if (!large) {
      const state = { at: video.currentTime, playing: !video.paused && !video.ended };
      video.pause();
      onExpand?.(state);
      return;
    }
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else node.requestFullscreen?.().catch?.(() => {});
  }
  function skip(seconds) {
    const total = length();
    if (total) video.currentTime = Math.min(total, Math.max(0, video.currentTime + seconds));
    showTime();
  }

  video.addEventListener('loadedmetadata', () => {
    const total = length();
    if (total) seek.max = String(total);
    if (at > 0 && total) video.currentTime = Math.min(at, Math.max(0, total - 0.1));
    if (video.videoWidth) node.style.setProperty('--ratio', String(video.videoWidth / video.videoHeight));
    if (video.videoWidth) onSize?.({ width: video.videoWidth, height: video.videoHeight, seconds: total });
    showTime();
    if (autoplay) play();
  }, { once: true });
  for (const name of ['play', 'pause', 'ended']) video.addEventListener(name, showState);
  video.addEventListener('play', () => {
    if (playing && playing !== video) playing.pause();
    playing = video;
  });
  for (const name of ['timeupdate', 'seeked', 'durationchange']) video.addEventListener(name, showTime);
  video.addEventListener('volumechange', () => {
    const muted = video.muted || video.volume === 0;
    sound.querySelector('.media-icon')?.replaceWith(mediaIcon(muted ? 'muted' : 'sound'));
    sound.setAttribute('aria-label', muted ? 'Sound on' : 'Mute');
    sound.title = muted ? 'Sound on' : 'Mute';
  });
  video.addEventListener('error', () => { if (!destroyed) onFail?.(); });
  video.addEventListener('click', toggle);
  if (!large) video.addEventListener('dblclick', enlarge);
  big.addEventListener('click', toggle);
  seek.addEventListener('input', () => {
    seeking = true;
    if (length()) video.currentTime = Number(seek.value);
    showTime();
  });
  seek.addEventListener('change', () => { seeking = false; });
  speed.addEventListener('click', () => {
    const next = SPEEDS[(SPEEDS.indexOf(video.playbackRate) + 1) % SPEEDS.length];
    video.playbackRate = next;
    speed.textContent = `${next}×`;
    speed.setAttribute('aria-label', `Speed, ${next}×`);
  });
  node.addEventListener('fullscreenchange', () => {
    const on = document.fullscreenElement === node;
    expand.querySelector('.media-icon')?.replaceWith(mediaIcon(on ? 'shrink' : 'expand'));
    expand.setAttribute('aria-label', on ? 'Leave full screen' : 'Full screen');
    expand.title = on ? 'Leave full screen' : 'Full screen';
  });

  /** True when the key was the player's. */
  function onKey(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    const onButton = Boolean(event.target?.closest?.('button'));
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if ((key === ' ' && !onButton) || key === 'k') toggle();
    else if (key === 'm') video.muted = !video.muted;
    else if (key === 'f') enlarge();
    else if (!large && event.target !== seek && (key === 'ArrowLeft' || key === 'ArrowRight')) skip(key === 'ArrowLeft' ? -SKIP_SECONDS : SKIP_SECONDS);
    else return false;
    return true;
  }
  node.addEventListener('keydown', (event) => {
    if (!onKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
  });

  video.src = src;
  showState();
  return {
    node,
    video,
    onKey,
    skip,
    pause: () => video.pause(),
    destroy() {
      destroyed = true;
      if (frame) window.cancelAnimationFrame(frame);
      video.pause();
      if (playing === video) playing = null;
      // Lets go of the file.
      video.removeAttribute('src');
      video.load?.();
    },
  };
}
