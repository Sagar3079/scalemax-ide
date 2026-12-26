/**
 * Making pictures and videos, without the page: what a message keeps of a generation, and the
 * words for its options, its caption and what went wrong. Pure (test/media-job.test.mjs).
 */

const MEDIA_ID = /^m-[a-f0-9]{16}$/;
const TASK_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const PROFILE_ID = /^[a-z0-9-]{1,40}$/;
const MODES = ['generate', 'edit', 'animate', 'extend'];
/** As much of a description as is kept with a message: more than any model takes (src/media-ui.js promptLimit). */
export const MAX_PROMPT = 32_000;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const side = (value) => Number.isSafeInteger(value) && value > 0 && value < 65536;

/** The pictures and videos of a message, as stored and loaded. */
export function normalizeMediaItems(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => isRecord(item) && typeof item.id === 'string' && MEDIA_ID.test(item.id) && ['image', 'video'].includes(item.kind))
    .slice(0, 10).map((item) => ({
      id: item.id, kind: item.kind, mime: text(item.mime, 40),
      ...(side(item.width) && side(item.height) ? { width: item.width, height: item.height } : {}),
      ...(Number.isFinite(item.seconds) && item.seconds > 0 && item.seconds < 86_400 ? { seconds: item.seconds } : {}),
    }));
}

function normalizeOptions(value) {
  const options = {};
  if (!isRecord(value)) return options;
  for (const name of ['size', 'quality', 'aspectRatio', 'resolution']) if (typeof value[name] === 'string' && value[name]) options[name] = value[name].slice(0, 40);
  if (Number.isSafeInteger(value.n) && value.n >= 1 && value.n <= 10) options.n = value.n;
  if (Number.isSafeInteger(value.duration) && value.duration >= 1 && value.duration <= 600) options.duration = value.duration;
  return options;
}

/**
 * What was asked for, kept with the message: enough to make it again, or to say why it failed.
 * { kind, model, modelName, mode, prompt, options, profileId?, apart?, sourceId?, taskId?, failed?, code?, error? },
 * or null. profileId: the saved provider it was made with; apart: another one than chats used then.
 */
export function normalizeMediaJob(value) {
  if (!isRecord(value) || !['image', 'video'].includes(value.kind) || !text(value.model, 200)) return null;
  const job = {
    kind: value.kind, model: text(value.model, 200), modelName: text(value.modelName, 120),
    mode: MODES.includes(value.mode) ? value.mode : 'generate',
    prompt: text(value.prompt, MAX_PROMPT), options: normalizeOptions(value.options),
  };
  if (typeof value.profileId === 'string' && PROFILE_ID.test(value.profileId)) {
    job.profileId = value.profileId;
    if (value.apart === true) job.apart = true;
  }
  if (typeof value.sourceId === 'string' && MEDIA_ID.test(value.sourceId)) job.sourceId = value.sourceId;
  // The video's own number at the API: an unfinished one can be asked after.
  if (value.kind === 'video' && typeof value.taskId === 'string' && TASK_ID.test(value.taskId)) job.taskId = value.taskId;
  if (value.failed === true) {
    job.failed = true;
    job.code = text(value.code, 60);
    job.error = text(value.error, 400);
  }
  return job;
}

/**
 * What a chat's next picture or video starts from, as kept with the chat (task.makingFrom, src/media-ui.js):
 * { mode, source?: { id, kind, label, width?, height? }, shape?: { size | aspectRatio } }, or null for a new one.
 */
export function normalizeMakingFrom(value) {
  if (!isRecord(value) || !MODES.includes(value.mode) || value.mode === 'generate') return null;
  const { source } = value;
  const from = { mode: value.mode };
  if (isRecord(source) && typeof source.id === 'string' && MEDIA_ID.test(source.id) && ['image', 'video'].includes(source.kind)) {
    from.source = { id: source.id, kind: source.kind, label: text(source.label, 200), ...(side(source.width) && side(source.height) ? { width: source.width, height: source.height } : {}) };
  }
  const { size, aspectRatio } = normalizeOptions(value.shape);
  if (size || aspectRatio) from.shape = size ? { size } : { aspectRatio };
  return from;
}

/**
 * The job of a picture or video that was asked for with `message` (the chat's last one) and cut off with the
 * app, as one whose window closed; null for any other message.
 */
export function cutOffJob(message) {
  const job = message?.role === 'user' && message.mediaRequest ? normalizeMediaJob(message.mediaJob) : null;
  return job ? { ...job, failed: true, code: 'CLOSED', error: '' } : null;
}

/** True for a message that is about a generated picture or video (its prompt, result or failure). */
export function isMediaMessage(message) {
  return Boolean(message && (message.media?.length || message.mediaJob || message.mediaRequest));
}

/** What the source of a job is: 'image', 'video', or '' for none. */
export function sourceKind(kind, mode) {
  if (mode === 'generate') return '';
  return kind === 'image' || mode === 'animate' ? 'image' : 'video';
}

// ---- Words ----------------------------------------------------------------------------------

const noun = (kind) => (kind === 'video' ? 'video' : 'picture');
const capital = (word) => word.charAt(0).toUpperCase() + word.slice(1);

/** "1536x1024" or "16:9" as [width, height], or null. */
export function sizeParts(value) {
  const found = /^(\d{1,5})\s*[x×:]\s*(\d{1,5})$/i.exec(String(value ?? '').trim());
  if (!found) return null;
  const [width, height] = [Number(found[1]), Number(found[2])];
  return width > 0 && height > 0 ? [width, height] : null;
}

const shape = ([width, height]) => (width === height ? 'Square' : width > height ? 'Wide' : 'Tall');

/** A size or shape as the menu shows it: "Square · 1024 × 1024", "Wide · 16:9", "Automatic". */
export function sizeLabel(value) {
  const parts = sizeParts(value);
  if (parts) return `${shape(parts)} · ${String(value).includes(':') ? parts.join(':') : parts.join(' × ')}`;
  if (String(value).toLowerCase() === 'auto') return 'Automatic';
  return qualityLabel(value);
}

/** A quality as the menu shows it: "Low", "HD", "4K", "720p". */
export function qualityLabel(value) {
  const words = String(value ?? '').trim();
  if (words.toLowerCase() === 'auto') return 'Automatic';
  if (/^\d+k$/i.test(words) || /^(hd|uhd|fhd|sd)$/i.test(words)) return words.toUpperCase();
  return /^[a-z]/.test(words) ? capital(words).replace(/[_-]+/g, ' ') : words;
}

/** The one of `values` ("1024x1536", "9:16") whose shape is nearest to a picture's, or ''. */
export function nearestShape(values, picture) {
  if (!side(picture?.width) || !side(picture?.height)) return '';
  const far = (value) => {
    const parts = sizeParts(value);
    return parts ? Math.abs(Math.log((parts[0] / parts[1]) / (picture.width / picture.height))) : Infinity;
  };
  const best = [...values].sort((a, b) => far(a) - far(b))[0];
  return best !== undefined && far(best) < Infinity ? best : '';
}

/** Width divided by height of what is being made: its options', else a picture is square and a video wide. */
export function jobAspect(job, source = null) {
  const parts = sizeParts(job?.options?.size) || sizeParts(job?.options?.aspectRatio)
    || (source?.width && source?.height ? [source.width, source.height] : null);
  const ratio = parts ? parts[0] / parts[1] : job?.kind === 'video' ? 16 / 9 : 1;
  return Math.min(4, Math.max(0.25, ratio));
}

/** How many will come back. */
export function jobCount(job) {
  return job?.kind === 'image' ? Math.max(1, job.options?.n || 1) : 1;
}

/** The line under a picture or video: the model, its real size, its quality. '' when nothing is known. */
export function mediaCaption(item, job, modelName = '') {
  const options = job?.options || {};
  const parts = [modelName || job?.modelName || ''];
  if (item?.width && item.height) parts.push(`${item.width} × ${item.height}`);
  else if (sizeParts(options.size)) parts.push(sizeParts(options.size).join(' × '));
  if (item?.kind === 'video') {
    if (!item.width && options.resolution) parts.push(qualityLabel(options.resolution));
    const seconds = item.seconds || options.duration;
    if (seconds) parts.push(`${Math.round(seconds)} s`);
  } else if (options.quality && !['auto', 'standard'].includes(options.quality)) {
    const quality = qualityLabel(options.quality);
    // "Medium quality", but "4K" and "HD" speak for themselves.
    parts.push(/^[A-Z0-9]+$/.test(quality) ? quality : `${quality} quality`);
  }
  return parts.filter(Boolean).join('  ·  ');
}

// The API's own words without the app's technical beginning ("The provider refused the request (HTTP 502): ").
function ownWords(message) {
  return String(message ?? '').replace(/^The provider refused the request \(HTTP \d{3}\)(?::\s*|\.\s*)?/i, '')
    .replace(/^Not enough credit on this key(?::\s*|\.\s*)?/i, '').replace(/^The video could not be generated(?::\s*|\.\s*)?/i, '').trim();
}

// What the server did not take, and what to do about it, from its own words about a field; '' when
// it speaks of nothing we know.
function refusedInput(kind, words) {
  const number = (value) => Number(value).toLocaleString('en-US');
  const length = /prompt\W+must be at most (\d+) characters/i.exec(words);
  if (length) return `The description is too long: this model takes ${number(length[1])} characters at most.`;
  const seconds = /duration\W+must be (?:an integer )?between (\d+) and (\d+)/i.exec(words);
  if (seconds) return `This model makes videos of ${seconds[1]} to ${seconds[2]} seconds. Choose a length between them.`;
  const field = /^'?(size|quality|aspect_ratio|resolution|n|image)'?\s+(?:must|is not|should)/i.exec(words);
  if (field) return `This model does not take that ${{ aspect_ratio: 'shape', n: 'number of pictures', image: 'picture' }[field[1].toLowerCase()] || field[1].toLowerCase()}. Choose another one.`;
  return '';
}

const REFUSED = /safety|moderat|content[ _-]?polic|policy violation|flagged|not allowed|inappropriate|sensitive content/i;

/**
 * What went wrong, in plain words: { title, detail, topUp }. detail: the server's own reason
 * ('' when it says nothing more); topUp: more credit would help.
 */
export function mediaFailure(kind, { code = '', message = '' } = {}) {
  const what = noun(kind);
  const words = capital(ownWords(message));
  if (code === 'CANCELLED') return { title: 'You stopped this one.', detail: kind === 'video' ? 'If it had started, it may still be charged.' : '', topUp: false };
  if (code === 'CLOSED') return { title: `The window closed before the ${what} was ready.`, detail: '', topUp: false };
  if (code === 'INSUFFICIENT_CREDIT') return { title: `There is not enough credit for this ${what}.`, detail: words, topUp: true };
  if (code === 'UNAUTHORIZED' && /^(?:Your ScaleMax key expired|This (?:ScaleMax )?key )|free trial/i.test(words)) return { title: `The ${what} could not be made.`, detail: words, topUp: /top up|expired/i.test(words) };
  if (code === 'UNAUTHORIZED') return { title: 'Your key cannot use this model.', detail: words || 'Choose another model, or sign in again in Settings.', topUp: false };
  if (code === 'RATE_LIMITED') return { title: 'That was a lot at once.', detail: words || 'Wait a moment, then try again.', topUp: false };
  if (code === 'NETWORK_ERROR') return { title: 'ScaleMax could not be reached.', detail: 'Check your internet connection, then try again.', topUp: false };
  if (code === 'TIMEOUT') return { title: `The ${what} took too long.`, detail: 'Try again in a moment.', topUp: false };
  if (code === 'NOT_FOUND') return { title: `This ${what} is no longer there to get.`, detail: 'Make it again.', topUp: false };
  const wrong = refusedInput(kind, words);
  if (wrong) return { title: `The ${what} could not be made.`, detail: wrong, topUp: false };
  if (REFUSED.test(words)) return { title: `This ${what} was refused because of what it would show.`, detail: 'Change the description.', topUp: false };
  // The API's one sentence for whatever the maker of the model refuses without a reason.
  if (/request was rejected/i.test(words)) return { title: `The model did not accept this ${what}.`, detail: 'Change the description, then try again.', topUp: false };
  // The app's own checks say what to do already.
  if (['NO_SOURCE', 'UNSUPPORTED', 'UNAVAILABLE', 'UNKNOWN_MODEL', 'INVALID_OPTION', 'INVALID_PROMPT', 'TOO_LARGE', 'NOT_CONFIGURED'].includes(code) && words) {
    return { title: `The ${what} could not be made.`, detail: words, topUp: false };
  }
  return { title: `The ${what} could not be made.`, detail: words || 'Try again in a moment.', topUp: false };
}

/** The failure as one line, for the conversation itself. */
export function failureText(kind, error) {
  const { title, detail } = mediaFailure(kind, error);
  return [title, detail].filter(Boolean).join(' ');
}

/** True when a video that did not arrive may still be there: asking after it costs nothing. */
export function canResume(job) {
  return Boolean(job?.failed && job.kind === 'video' && job.taskId && !['GENERATION_FAILED', 'NOT_FOUND'].includes(job.code));
}
