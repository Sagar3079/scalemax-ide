'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { keyWords } = require('./failure-words.cjs');
const { normalizePricing } = require('./metrics.cjs');
const { normalizeOfficial, officialNano, priceFor, PRICES_AS_OF } = require('./official-prices.cjs');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
// A chat of a million tokens with its framing and tools (the API takes far more).
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
// A streamed reply carries JSON around every piece of text, so the stream may be larger than
// the text it delivers; the text itself keeps the 4 MB limit.
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_STREAM_LINE_BYTES = 8 * 1024 * 1024;
// Chat replies of several tasks, their helpers and media requests can run at the same time.
const MAX_INFLIGHT = 8;
const MAX_ERROR_DETAIL_BYTES = 16 * 1024;
// A streamed reply fails after this long without a byte, and after 30 minutes in any case.
const STREAM_IDLE_MS = 120_000;
const STREAM_MAX_MS = 30 * 60_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// The connector hub's own addresses on the ScaleMax API (lib/hub-connectors.cjs): the catalog and
// connections under /v1/connectors, and the hub's MCP endpoint. Nothing else is reachable through
// hubFetch, and no query string is ever needed.
const HUB_PATH = /^\/(?:v1\/connectors(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}){0,2}|mcp)$/;
// The one address on the ScaleMax website the key is ever sent to: it answers with a one-time
// sign-in link for the browser (lib/topup-link.cjs), so the key itself never rides in an address.
const ACCOUNT_LINK_URL = 'https://dashboard.scalemax.pro/api/user/app-login-link';
const SCALEMAX_API_HOST = 'api.scalemax.pro';
// What is left on the key (lib/balance.cjs), on the API the messages go to.
const USAGE_URL = `https://${SCALEMAX_API_HOST}/v1/usage`;
const MAX_MODELS = 500;
const MAX_MODEL_ID_BYTES = 256;
// Limits for complete(), the main-process tool-calling request.
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_TOOLS = 128;
const MAX_TOOL_CALLS = 16;
const MAX_TOOL_DESCRIPTION_CHARS = 1024;
const MAX_TOOL_CALL_ID_CHARS = 256;
const MAX_TOOL_CALL_NAME_BYTES = 256;
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const REASONING_EFFORTS = ['low', 'medium', 'high'];
const MODEL_OUTPUTS = ['image', 'video'];
const MEDIA_OPTION = /^[A-Za-z0-9:x._-]{1,32}$/;
const MAX_PROFILES = 12;
const MAX_PROFILE_NAME_CHARS = 60;
const PROFILE_ID = /^[a-z0-9-]{1,40}$/;

function cleanProfileName(value) {
  if (typeof value !== 'string') return '';
  const name = value.replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return name.length <= MAX_PROFILE_NAME_CHARS ? name : name.slice(0, MAX_PROFILE_NAME_CHARS).trim();
}
const MAX_REASONING_BYTES = 64 * 1024;

// Preconfigured providers. Candidates are tried in order; the first endpoint
// that authenticates the supplied key wins.
const PRESET_PROVIDERS = {
  scalemax: {
    label: 'ScaleMax',
    candidates: ['https://api.scalemax.pro/v1', 'https://api.scalemax.pro/token/v1'],
    defaultBaseUrl: 'https://api.scalemax.pro/token/v1',
  },
};

class ProviderError extends Error {
  constructor(message, code = 'PROVIDER_ERROR') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048
    || /[\s\\?#]/.test(value)) {
    throw new ProviderError('Use an HTTPS base URL without credentials, query, or fragment.');
  }
  let url;
  try { url = new URL(value); } catch {
    throw new ProviderError('Provider base URL is invalid.');
  }
  const authority = /^(https?):\/\/(\[[^\]]+\]|[^/:@]+)(?::[0-9]+)?(?:\/|$)/.exec(value);
  if (!authority || !url.hostname || url.username || url.password || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(authority[2])))) {
    throw new ProviderError('Only HTTPS or exact loopback HTTP URLs are allowed; credentials are forbidden in URLs.');
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeModel(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 256
    || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ProviderError('A model name of at most 256 bytes is required.');
  }
  return value.trim();
}

function normalizeKey(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[^\x20-\x7e]/.test(value)) {
    throw new ProviderError('API key must be a string of at most 4096 printable ASCII characters.');
  }
  return value.trim();
}

function normalizeKind(value) {
  return value === 'scalemax' ? 'scalemax' : 'custom';
}

function normalizeEnabledModels(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MODELS) {
    throw new ProviderError(`Enabled models must be an array of at most ${MAX_MODELS} model IDs.`);
  }
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > MAX_MODEL_ID_BYTES
      || /[\x00-\x1f\x7f]/.test(id)) {
      throw new ProviderError('Enabled models must be valid model IDs.');
    }
    seen.add(id);
  }
  return [...seen];
}

function optionalBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

// Short option values from the catalog: sizes (1024x1024, 16:9, auto), qualities, resolutions.
function optionList(value, max = 24) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item) => typeof item === 'string' && MEDIA_OPTION.test(item)))].slice(0, max);
}

function priceNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1000 ? value : null;
}

/**
 * Generation options and prices of an image or video model (null for chat models). Everything is
 * copied from the provider's /models capabilities; nothing is assumed.
 */
// How long a description may be, when the list (or the table below) says so.
function promptLimit(value) {
  return Number.isSafeInteger(value.maxPrompt) && value.maxPrompt >= 100 && value.maxPrompt <= 200_000 ? { maxPrompt: value.maxPrompt } : {};
}

function normalizeMedia(value, output) {
  if (!output || !isRecord(value)) return null;
  const pricing = isRecord(value.pricing) ? value.pricing : {};
  if (output === 'image') {
    const max = Number.isSafeInteger(value.maxImages) && value.maxImages >= 1 && value.maxImages <= 10 ? value.maxImages : 1;
    return {
      kind: 'image',
      sizes: optionList(value.sizes),
      qualities: optionList(value.qualities),
      maxImages: max,
      ...promptLimit(value),
      edit: value.edit === true,
      pricing: { min: priceNumber(pricing.min), max: priceNumber(pricing.max) },
    };
  }
  const perSecond = {};
  if (isRecord(pricing.perSecond)) {
    for (const [resolution, price] of Object.entries(pricing.perSecond)) {
      if (MEDIA_OPTION.test(resolution) && priceNumber(price) !== null) perSecond[resolution] = price;
    }
  }
  const range = (item, fallback) => (Number.isSafeInteger(item) && item >= 1 && item <= 60 ? item : fallback);
  const durationMin = range(value.durationMin, 1);
  const durationMax = Math.max(durationMin, range(value.durationMax, 15));
  return {
    kind: 'video',
    aspectRatios: optionList(value.aspectRatios),
    resolutions: optionList(value.resolutions),
    textToVideo: value.textToVideo !== false,
    imageToVideo: value.imageToVideo === true,
    requiresImage: value.requiresImage === true,
    edit: value.edit === true,
    extend: value.extend === true,
    ...promptLimit(value),
    durationMin,
    durationMax,
    defaultDuration: Math.min(durationMax, Math.max(durationMin, range(value.defaultDuration, 6))),
    pricing: { perSecond, discountPercent: priceNumber(pricing.discountPercent) },
  };
}

// ScaleMax's image-edit route accepts only its own image models and Grok Imagine (checked
// against the live API on 2026-09-27: the other families answer "does not support image editing").
const SCALEMAX_IMAGE_EDIT = /^(gpt-image-|grok-imagine-image)/;

// What ScaleMax's list does not say about its media models: the longest description, and for clips the
// shortest, longest and usual length in seconds (checked against the live API on 2026-12-24). A value
// in the list wins over these.
const SCALEMAX_MEDIA_LIMITS = Object.freeze([
  [/^gpt-image-/, { maxPrompt: 31_900 }],
  [/^nano-banana/, { maxPrompt: 15_000 }],
  [/^seedance-2\.5/, { maxPrompt: 15_000, durationMin: 4, durationMax: 30, defaultDuration: 5 }],
  [/^seedance-/, { maxPrompt: 15_000, durationMin: 4, durationMax: 15, defaultDuration: 5 }],
  [/^veo-/, { maxPrompt: 15_000, durationMin: 4, durationMax: 8, defaultDuration: 8 }],
]);

// The /models response for a media model → the `media` field above.
function mediaFromResponse(item, capabilities, output) {
  if (!output) return null;
  const pricing = isRecord(item.pricing) ? item.pricing : {};
  const known = SCALEMAX_MEDIA_LIMITS.find(([ids]) => ids.test(item.id))?.[1] || {};
  const maxPrompt = capabilities.max_prompt_chars ?? known.maxPrompt;
  if (output === 'image') {
    return {
      maxPrompt,
      sizes: capabilities.sizes,
      qualities: capabilities.quality,
      maxImages: capabilities.max_images_per_request,
      edit: capabilities.supports_edit === true || capabilities.edit === true || SCALEMAX_IMAGE_EDIT.test(item.id),
      pricing: { min: pricing.credit_usd_per_image_min, max: pricing.credit_usd_per_image_max },
    };
  }
  return {
    maxPrompt,
    aspectRatios: capabilities.aspect_ratios,
    resolutions: capabilities.resolutions,
    textToVideo: capabilities.supports_t2v !== false,
    imageToVideo: capabilities.supports_i2v === true,
    requiresImage: capabilities.requires_image === true,
    edit: capabilities.supports_edit === true,
    extend: capabilities.supports_extend === true,
    durationMin: capabilities.min_duration_seconds ?? capabilities.min_duration ?? known.durationMin,
    durationMax: capabilities.max_duration_seconds ?? capabilities.max_duration ?? known.durationMax,
    defaultDuration: capabilities.default_duration_seconds ?? capabilities.default_duration ?? known.defaultDuration ?? pricing.reference_duration_seconds,
    pricing: { perSecond: pricing.credit_usd_per_second, discountPercent: pricing.discount_percent },
  };
}

function normalizeEffortLevels(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((level) => REASONING_EFFORTS.includes(level)))];
}

// /models reports these as integers. Context needs a useful lower bound; an output cap may be
// as small as one token and must not be silently replaced by the 4k fallback.
function contextWindowLimit(value) {
  return Number.isSafeInteger(value) && value >= 256 && value <= 10_000_000 ? value : null;
}
function outputTokenLimit(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 10_000_000 ? value : null;
}

// Capability fields kept per model (null = the provider did not say). `chat` false marks
// image/video models, `reasoning` true means thinking and effort controls apply.
function capabilityFields(source) {
  const levels = normalizeEffortLevels(source.effortLevels);
  const contextWindow = contextWindowLimit(source.contextWindow);
  const maxOutputTokens = outputTokenLimit(source.maxOutputTokens);
  const pricing = normalizePricing(source.pricing);
  const fields = {
    chat: optionalBoolean(source.chat),
    tools: optionalBoolean(source.tools),
    reasoning: optionalBoolean(source.reasoning),
    effortLevels: levels,
    defaultEffort: REASONING_EFFORTS.includes(source.defaultEffort) ? source.defaultEffort : null,
    effortLocked: source.effortLocked === true,
    // What a non-chat model produces ('image' | 'video'), for the model menu's labels.
    output: MODEL_OUTPUTS.includes(source.output) ? source.output : null,
    media: normalizeMedia(source.media, MODEL_OUTPUTS.includes(source.output) ? source.output : null),
  };
  // Do not add empty metadata fields to older/custom catalogs; absence means unknown.
  if (contextWindow !== null) fields.contextWindow = contextWindow;
  if (maxOutputTokens !== null) fields.maxOutputTokens = maxOutputTokens;
  // The model wants its own thinking back with the tool calls of the same reply.
  if (source.reasoningReplay === true) fields.reasoningReplay = true;
  // Whether it reads pictures in messages; absent: the catalog does not say (the provider decides).
  if (typeof source.vision === 'boolean') fields.vision = source.vision;
  if (pricing.currency || pricing.inputPerMillion !== null || pricing.outputPerMillion !== null) fields.pricing = pricing;
  // The maker's own price as the gateway gives it (lib/official-prices.cjs): null says that none
  // may be shown, absent says nothing and the app's own table counts.
  const official = normalizeOfficial(source.official);
  if (official !== undefined) fields.official = official;
  if (fields.defaultEffort && levels.length && !levels.includes(fields.defaultEffort)) fields.defaultEffort = null;
  return fields;
}

function normalizeCatalog(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MODELS) return [];
  const models = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()
      || Buffer.byteLength(item.id) > MAX_MODEL_ID_BYTES || /[\x00-\x1f\x7f]/.test(item.id)) continue;
    const displayName = typeof item.displayName === 'string' && item.displayName.trim()
      && Buffer.byteLength(item.displayName) <= MAX_MODEL_ID_BYTES ? item.displayName.trim() : item.id;
    models.push({ id: item.id, displayName, available: item.available !== false, ...capabilityFields(item) });
  }
  return models;
}

/** Maps an OpenAI-style /models payload to the bounded catalog the UI renders. */
function catalogFromResponse(data) {
  if (!isRecord(data) || !Array.isArray(data.data)) {
    throw new ProviderError('Provider returned an invalid models response.', 'NO_LIST');
  }
  const models = [];
  for (const item of data.data) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()
      || Buffer.byteLength(item.id) > MAX_MODEL_ID_BYTES || /[\x00-\x1f\x7f]/.test(item.id)) continue;
    // OpenAI lists no name; Anthropic-style and many local servers say `display_name`, others `name`.
    const label = [item.display_name, item.name].find((value) => typeof value === 'string' && value.trim()
      && Buffer.byteLength(value) <= MAX_MODEL_ID_BYTES && !/[\x00-\x1f\x7f]/.test(value));
    const displayName = label ? label.trim() : item.id;
    const capabilities = isRecord(item.capabilities) ? item.capabilities : {};
    const family = typeof item.family === 'string' ? item.family : (typeof item.model_family === 'string' ? item.model_family : '');
    const generates = capabilities.image_generation === true || capabilities.video_generation === true
      || family === 'image' || family === 'video';
    const output = capabilities.video_generation === true || family === 'video' ? 'video'
      : (capabilities.image_generation === true || family === 'image' ? 'image' : null);
    models.push({
      id: item.id,
      displayName,
      available: item.availability !== 'unavailable',
      ...capabilityFields({
        chat: capabilities.chat === true ? true : (generates || capabilities.chat === false ? false : null),
        tools: capabilities.tools,
        reasoning: capabilities.reasoning === true ? true : (Object.keys(capabilities).length ? false : null),
        effortLevels: capabilities.effort_levels,
        defaultEffort: capabilities.default_effort,
        effortLocked: capabilities.effort_locked,
        reasoningReplay: capabilities.reasoning_replay,
        vision: capabilities.vision ?? capabilities.image_input ?? (Array.isArray(item.input_modalities) ? item.input_modalities.includes('image') : undefined),
        contextWindow: item.context_window,
        maxOutputTokens: item.max_output_tokens,
        pricing: item.pricing,
        official: item.official_pricing,
        output,
        media: mediaFromResponse(item, capabilities, output),
      }),
    });
    if (models.length >= MAX_MODELS) break;
  }
  if (!models.length) throw new ProviderError('Provider returned no usable models.', 'NO_LIST');
  return models;
}

/**
 * Validates the optional per-request reasoning preference: { thinking: boolean, effort }.
 * @returns {{thinking: boolean, effort: string}|undefined}
 */
function normalizeReasoning(value) {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value) || typeof value.thinking !== 'boolean'
    || (value.effort !== undefined && !REASONING_EFFORTS.includes(value.effort))) {
    throw new ProviderError('Reasoning must be { thinking: boolean, effort: "low" | "medium" | "high" }.');
  }
  return { thinking: value.thinking, effort: value.effort || 'medium' };
}

// Request fields for the chosen model. Only models the provider marks as reasoning-capable get
// them, so providers without these parameters never see unknown fields. A model with a fixed
// set of effort levels gets the closest allowed one.
function reasoningFields(model, reasoning) {
  if (!reasoning || model?.reasoning !== true) return {};
  if (!reasoning.thinking) return { thinking: { type: 'disabled' } };
  let effort = reasoning.effort;
  const levels = model.effortLevels || [];
  if (model.effortLocked && model.defaultEffort) effort = model.defaultEffort;
  else if (levels.length && !levels.includes(effort)) {
    const wanted = REASONING_EFFORTS.indexOf(effort);
    effort = [...levels].sort((a, b) => Math.abs(REASONING_EFFORTS.indexOf(a) - wanted)
      - Math.abs(REASONING_EFFORTS.indexOf(b) - wanted))[0];
  }
  return { thinking: { type: 'enabled' }, reasoning_effort: effort };
}

// Thinking text some models return next to the answer (DeepSeek reasoning_content and similar).
function reasoningText(message) {
  const value = [message?.reasoning_content, message?.reasoning, message?.thinking]
    .find((item) => typeof item === 'string' && item.trim());
  if (!value) return '';
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= MAX_REASONING_BYTES) return value;
  let end = MAX_REASONING_BYTES;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return `${buffer.subarray(0, end).toString('utf8')}\n[truncated]`;
}

function normalizePresetBase(value) {
  const preset = PRESET_PROVIDERS.scalemax;
  if (value === undefined) return preset.defaultBaseUrl;
  const base = normalizeBaseUrl(value);
  if (!preset.candidates.includes(base)) {
    throw new ProviderError('The ScaleMax endpoint must be one of its official API URLs.');
  }
  return base;
}

function metadata(configuration) {
  return {
    kind: configuration.kind,
    baseUrl: configuration.baseUrl,
    model: configuration.model,
    hasKey: Boolean(configuration.key),
    // Why a key that was saved is not there: 'session' (it did not survive a restart), 'keychain'
    // (an earlier version kept it there) or 'unreadable' (it cannot be read on this computer).
    keyStorage: configuration.key || LOST_KEYS.includes(configuration.keyStorage) ? configuration.keyStorage : 'none',
    enabledModels: configuration.enabledModels,
    models: configuration.models,
    configured: Boolean(configuration.model && (configuration.key
      || (configuration.baseUrl.startsWith('http:') && configuration.keyStorage !== 'unreadable'))),
  };
}
const LOST_KEYS = ['session', 'keychain', 'unreadable'];

/** Nothing saved yet: ScaleMax, without a key. */
function emptyConfiguration() {
  return {
    kind: 'scalemax', baseUrl: PRESET_PROVIDERS.scalemax.defaultBaseUrl,
    model: '', key: '', keyStorage: 'none', enabledModels: [], models: [],
  };
}

/** What `read` gives, or `fallback` when it refuses the value. */
function readable(read, fallback) {
  try { return read(); } catch { return fallback; }
}

// ---- The models of a list a chat can use --------------------------------------------------------

const canChat = (model) => model?.available !== false && model?.chat !== false;

/** The first model of a list a chat can use (one that says it chats before one that says nothing), or null. */
function firstChatModel(models) {
  const usable = models.filter(canChat);
  return usable.find((model) => model.chat === true) || usable[0] || null;
}

/**
 * The chat model once a provider's list was read again: the one there was, or, when the provider no
 * longer has it, the first that can be used. { model, replaced }: `replaced` ({ id, name, by, gone })
 * is null while nothing changed; `gone`: it is not on the list any more (else only not usable now).
 * An exact id typed for a custom endpoint was never on its list, and stays.
 */
function modelAfter(kind, model, before, models) {
  const entry = models.find((item) => item.id === model);
  const old = before.find((item) => item.id === model);
  const next = firstChatModel(models);
  if (canChat(entry || { available: false }) || (!entry && !old && kind === 'custom') || !next) return { model, replaced: null };
  return { model: next.id, replaced: { id: model, name: (entry || old)?.displayName || model, by: next.displayName, gone: !entry } };
}

function boundedText(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= MAX_MESSAGE_BYTES;
}

function validToolCallId(value) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= MAX_TOOL_CALL_ID_CHARS
    && !/[\x00-\x1f\x7f]/.test(value);
}

// Names echoed back in tool_calls are only bounded, not pattern-checked, so a
// model that invents a malformed name gets an "unknown tool" result instead
// of failing the whole conversation.
function validToolCallName(value) {
  return typeof value === 'string' && Boolean(value) && Buffer.byteLength(value) <= MAX_TOOL_CALL_NAME_BYTES
    && !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeToolCallMessages(value) {
  const invalid = () => new ProviderError(
    `Assistant tool_calls must be an array of at most ${MAX_TOOL_CALLS} function calls with ids, names and string arguments.`,
  );
  if (!Array.isArray(value) || value.length > MAX_TOOL_CALLS) throw invalid();
  const calls = [];
  for (let index = 0; index < value.length; index += 1) {
    const call = value[index];
    const fn = isRecord(call) ? call.function : undefined;
    if (!isRecord(call) || call.type !== 'function' || !validToolCallId(call.id) || !isRecord(fn)
      || !validToolCallName(fn.name) || !boundedText(fn.arguments)) throw invalid();
    calls.push({ id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
  }
  return calls;
}

// A user message with pictures: OpenAI-style content parts, text and data-URL images only (the
// provider never fetches an address for us).
const MAX_IMAGE_PARTS = 16;
// One picture as a data URL; the whole request stays under MAX_REQUEST_BYTES (main keeps the
// pictures of a request to about 2.5 MB together, main.js withImages).
const MAX_IMAGE_URL_BYTES = 3 * 1024 * 1024;
const IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
function normalizeContentParts(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_IMAGE_PARTS + 8) return null;
  const result = [];
  let images = 0;
  for (const part of parts) {
    if (isRecord(part) && part.type === 'text' && boundedText(part.text)) {
      result.push({ type: 'text', text: part.text });
    } else if (isRecord(part) && part.type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string'
      && Buffer.byteLength(part.image_url.url) <= MAX_IMAGE_URL_BYTES && IMAGE_DATA_URL.test(part.image_url.url)) {
      images += 1;
      if (images > MAX_IMAGE_PARTS) return null;
      result.push({ type: 'image_url', image_url: { url: part.image_url.url } });
    } else {
      return null;
    }
  }
  return result;
}
// A tool loop re-sends its whole conversation every round, so a long reply has many more
// messages than the history it started from (500): the request size is the real bound.
const MAX_COMPLETION_MESSAGES = 4000;

function normalizeCompletionMessages(messages, { reasoningReplay = false } = {}) {
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_COMPLETION_MESSAGES) {
    throw new ProviderError(`Messages must be a nonempty array of at most ${MAX_COMPLETION_MESSAGES} entries.`);
  }
  const invalid = () => new ProviderError(
    'Messages must use system, user, assistant, or tool roles with text of at most 1 MB each.',
  );
  const chat = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isRecord(message)) throw invalid();
    const { role } = message;
    if (role === 'user' && Array.isArray(message.content)) {
      const parts = normalizeContentParts(message.content);
      if (!parts) throw new ProviderError('A message with pictures may hold text and PNG, JPEG, WebP or GIF images only.');
      chat.push({ role, content: parts });
    } else if (role === 'system' || role === 'user') {
      if (!boundedText(message.content)) throw invalid();
      chat.push({ role, content: message.content });
    } else if (role === 'assistant') {
      const content = message.content === undefined ? null : message.content;
      if (content !== null && !boundedText(content)) throw invalid();
      const toolCalls = message.tool_calls === undefined ? [] : normalizeToolCallMessages(message.tool_calls);
      if (content === null && !toolCalls.length) throw invalid();
      const entry = toolCalls.length ? { role, content, tool_calls: toolCalls } : { role, content };
      // The model's own thinking for this round, sent back only to models that ask for it (their
      // catalog says reasoning_replay); others would reject or ignore the field.
      if (reasoningReplay && toolCalls.length && typeof message.reasoning_content === 'string' && message.reasoning_content
        && Buffer.byteLength(message.reasoning_content) <= MAX_REASONING_BYTES) entry.reasoning_content = message.reasoning_content;
      chat.push(entry);
    } else if (role === 'tool') {
      if (!validToolCallId(message.tool_call_id) || !boundedText(message.content)) throw invalid();
      chat.push({ role, tool_call_id: message.tool_call_id, content: message.content });
    } else {
      throw invalid();
    }
  }
  return chat;
}

function normalizeToolDefinitions(tools) {
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) {
    throw new ProviderError(`Tools must be an array of at most ${MAX_TOOLS} function definitions.`);
  }
  const names = new Set();
  const definitions = [];
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index];
    const fn = isRecord(tool) ? tool.function : undefined;
    if (!isRecord(tool) || tool.type !== 'function' || !isRecord(fn) || typeof fn.name !== 'string'
      || !TOOL_NAME_PATTERN.test(fn.name) || !isRecord(fn.parameters)
      || (fn.description !== undefined && (typeof fn.description !== 'string'
        || fn.description.length > MAX_TOOL_DESCRIPTION_CHARS))) {
      throw new ProviderError('Each tool must be a function with a name matching ^[a-zA-Z0-9_-]{1,64}$, '
        + 'a description of at most 1024 characters, and object parameters.');
    }
    if (names.has(fn.name)) throw new ProviderError('Tool names must be unique.');
    names.add(fn.name);
    const definition = { name: fn.name };
    if (fn.description !== undefined) definition.description = fn.description;
    definition.parameters = fn.parameters;
    definitions.push({ type: 'function', function: definition });
  }
  return definitions;
}

// Validates the tool calls of a completion. Missing or duplicate ids are
// replaced (some compatible servers omit them) and object arguments
// are serialized, so callers always get { id, name, arguments: string }.
function parseToolCalls(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ProviderError('Provider returned invalid tool calls.');
  const calls = [];
  const ids = new Set();
  for (const call of value.slice(0, MAX_TOOL_CALLS)) {
    const fn = isRecord(call) ? call.function : undefined;
    if (!isRecord(fn) || !validToolCallName(fn.name) || (call.type !== undefined && call.type !== 'function')) {
      throw new ProviderError('Provider returned an invalid tool call.');
    }
    let args = fn.arguments;
    if (args === undefined || args === null) args = '{}';
    else if (isRecord(args)) args = JSON.stringify(args);
    if (!boundedText(args)) throw new ProviderError('Provider returned an invalid tool call.');
    const id = validToolCallId(call.id) && !ids.has(call.id) ? call.id : `call_${randomUUID().replace(/-/g, '')}`;
    ids.add(id);
    calls.push({ id, name: fn.name, arguments: args });
  }
  return calls;
}

function completionText(message) {
  if (typeof message.content === 'string') return message.content;
  // Some compatible servers return content as an array of text parts.
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

const firstCount = (...values) => values.find((value) => Number.isSafeInteger(value) && value >= 0);
/**
 * What a completion used, in one naming whatever the server's is: prompt_tokens (all input, cached
 * and written included), completion_tokens (all output, thinking included), total_tokens, and as
 * parts of those cached_tokens, cache_write_tokens and reasoning_tokens. Only what was reported.
 * `doubtful`: it names more cached and written tokens than input. The two are left out then, and
 * what the request cost cannot be said.
 */
function readUsage(data) {
  if (!isRecord(data) || !isRecord(data.usage)) return { usage: undefined, doubtful: false };
  const source = data.usage;
  const input = isRecord(source.prompt_tokens_details) ? source.prompt_tokens_details : (isRecord(source.input_tokens_details) ? source.input_tokens_details : {});
  const output = isRecord(source.completion_tokens_details) ? source.completion_tokens_details : (isRecord(source.output_tokens_details) ? source.output_tokens_details : {});
  // Input read from the provider's cache, and written to it: parts of the input, priced apart.
  const cached = firstCount(input.cached_tokens, source.cache_read_input_tokens, source.prompt_cache_hit_tokens, source.cached_tokens);
  const written = firstCount(input.cache_write_tokens, input.cache_creation_tokens, source.cache_creation_input_tokens, source.cache_write_tokens);
  const reasoning = firstCount(output.reasoning_tokens, source.reasoning_tokens);
  const parts = (cached || 0) + (written || 0);
  const total = firstCount(source.total_tokens);
  let prompt = firstCount(source.prompt_tokens);
  let completion = firstCount(source.completion_tokens, source.output_tokens);
  if (prompt === undefined && firstCount(source.input_tokens) !== undefined) {
    // The Messages naming counts the cache beside the input; the Responses naming (it has
    // input_tokens_details, or a total that says so) counts it in.
    const inside = isRecord(source.input_tokens_details) || (completion !== undefined && total === source.input_tokens + completion);
    prompt = source.input_tokens + (inside ? 0 : parts);
  } else if (prompt !== undefined && parts > 0 && ((completion !== undefined && total === prompt + completion + parts)
    || (parts > prompt && !Object.keys(input).length && (cached === undefined || cached === source.cache_read_input_tokens)
      && (written === undefined || written === source.cache_creation_input_tokens)))) {
    // A server whose own total says that the cache comes on top of prompt_tokens, or one that names
    // the cache as Messages does and has more of it than input: it can only stand beside it.
    prompt += parts;
  }
  // Some servers count the thinking beside the answer, as their total shows; it is paid as output.
  if (prompt !== undefined && completion !== undefined && reasoning > 0 && total === prompt + completion + reasoning) completion += reasoning;
  const usage = {};
  if (prompt !== undefined) usage.prompt_tokens = prompt;
  if (completion !== undefined) usage.completion_tokens = completion;
  if (total !== undefined) usage.total_tokens = total;
  const doubtful = prompt !== undefined && parts > prompt;
  if (!doubtful) {
    if (cached !== undefined) usage.cached_tokens = cached;
    if (written) usage.cache_write_tokens = written;
  }
  if (reasoning && (completion === undefined || reasoning <= completion)) usage.reasoning_tokens = reasoning;
  return { usage: Object.keys(usage).length ? usage : undefined, doubtful };
}
const completionUsage = (data) => readUsage(data).usage;

/** Token counts of two attempts added up (either may be missing). */
function addUsage(first, second) {
  if (!first) return second;
  if (!second) return first;
  const sum = { ...first };
  for (const [key, value] of Object.entries(second)) sum[key] = (sum[key] || 0) + value;
  return sum;
}

// The hash a chat's requests carry, so that the provider sends them where its start is cached. It
// says nothing about the chat, and only the two services that document the field get it: another
// server may refuse a request for a field it does not know.
const CACHE_KEY_HOST = 'api.openai.com';
const MAX_CHAT_ID_CHARS = 256;
function promptCacheKey(chatId) {
  return createHash('sha256').update(`scalemax-chat\u0000${chatId}`).digest('hex').slice(0, 32);
}
function takesCacheKey(snapshot) {
  if (snapshot.kind === 'scalemax') return true;
  try {
    const { hostname, protocol } = new URL(snapshot.baseUrl);
    return protocol === 'https:' && (hostname === CACHE_KEY_HOST || hostname === SCALEMAX_API_HOST);
  } catch { return false; }
}
/** Whether a request goes to ScaleMax: only there is an expired key a ScaleMax key. */
function goesToScaleMax(snapshot) {
  if (snapshot.kind === 'scalemax') return true;
  try { return new URL(snapshot.baseUrl).hostname === SCALEMAX_API_HOST; } catch { return false; }
}
/** An HTTP 400 that names the cache key: this endpoint does not take it. */
function refusesCacheKey(error) {
  return error?.status === 400 && /prompt[_ ]cache[_ ]key/i.test(`${error.param || ''} ${error.providerCode || ''} ${error.detail || ''}`);
}

const MAX_EMPTY_RETRIES = 1;
/**
 * A completion with neither assistant text nor tool calls that is worth asking for again: not
 * one that used up the output limit thinking or was filtered (the same request would only do
 * that again, billed twice).
 */
function emptyReply(data) {
  const choice = isRecord(data) && Array.isArray(data.choices) && isRecord(data.choices[0]) ? data.choices[0] : undefined;
  const message = choice ? choice.message : undefined;
  if (!isRecord(message)) return true;
  if (completionText(message).trim() || (Array.isArray(message.tool_calls) && message.tool_calls.length)) return false;
  return !['length', 'content_filter'].includes(choice.finish_reason);
}

/**
 * An HTTP 400 for a request that carried pictures, saying the model cannot take them
 * (ScaleMax: image_input_unsupported; others: "image_url is only supported by certain models",
 * "unknown variant `image_url`"). A picture that is too big or broken is a different refusal.
 */
function refusesPictures(error) {
  if (error?.status !== 400) return false;
  const text = `${error.providerCode || ''} ${error.detail || ''}`;
  if (/image_input_unsupported/i.test(text)) return true;
  return /image|vision|multimodal/i.test(text)
    && /support|can.?t|cannot|unable|not accept|not allowed|unknown variant|only/i.test(text)
    && !/too[ _]large|too[ _]big|exceed|size|dimension|format|decode|corrupt|invalid[ _]image/i.test(text);
}

/**
 * Whether a refusal says that the conversation does not fit the model (or the request the server).
 * The tool loop then summarizes and asks once more; sending the same again would fail again.
 */
const OVERFLOW_CODE = /^(?:context_length_exceeded|context_window_exceeded|model_context_window_exceeded|request_too_large|prompt_too_long|input_too_long)$/i;
const OVERFLOW_TEXT = /(?:maximum|max|model'?s?)\s+(?:context|prompt)\s+(?:length|window|size)|(?:prompt|input)\s+exceeds|context[ _](?:length|window|size|limit)[ _](?:is |was |has been )?exceed|exceed\w*\s+(?:the\s+|this\s+|its\s+)?(?:model'?s?\s+)?(?:maximum\s+|available\s+|max\s+)?context|(?:prompt|input|conversation|request)\s+is\s+too\s+long|too\s+many\s+(?:input|prompt)\s+tokens|(?:prompt|input)\s+tokens?\s+(?:count\s+)?\(?\d*\)?\s*exceeds?/i;
const TOO_LARGE_TEXT = /(?:payload|entity|body|request)\s+(?:is\s+)?too\s+large/i;
function saysTooLong(status, code, message) {
  if (OVERFLOW_CODE.test(code || '')) return true;
  if (status && status !== 400 && status !== 413) return false;
  return OVERFLOW_TEXT.test(message || '') || (status === 413 && TOO_LARGE_TEXT.test(message || ''));
}

/**
 * …and of those the ones about the size of the request in bytes (a server or a proxy with a limit on
 * what it takes in; a picture is most of it). They say nothing about how many tokens the model holds.
 */
function saysTooManyBytes(status, code, message) {
  return !OVERFLOW_TEXT.test(message || '') && (/^request_too_large$/i.test(code || '') || (status === 413 && !OVERFLOW_CODE.test(code || '')));
}

// ---- Retrying a request that failed on the way ---------------------------------------------
// A rate limit, an overloaded or restarting server, a dropped connection or a stream that was cut
// off is usually gone a moment later; one of them should not end a reply 30 rounds into a task.
// Refusals (a bad key, a request the provider rejects, the size limits) are never retried.
const RETRY_DELAYS_MS = [1000, 3000, 8000];
const MAX_RETRY_AFTER_MS = 60_000;
const RETRY_STATUSES = new Set([408, 409, 425, 500, 502, 503, 504, 520, 522, 524, 529]);
function retryable(error) {
  if (!error || ['CANCELLED', 'ENDED', 'TOO_LONG', 'CONTEXT_OVERFLOW'].includes(error.code)) return false;
  if (['RATE_LIMITED', 'NETWORK', 'CUT_OFF', 'TIMEOUT'].includes(error.code)) return true;
  return RETRY_STATUSES.has(error.status);
}

// ---- Connection failures -------------------------------------------------------------
// fetch() reports every failed connection as TypeError('fetch failed'); the reason is the system
// error under `cause` (an AggregateError with the shared code when several addresses were tried).
// The message names the endpoint (a base URL never holds credentials, a query or a fragment, see
// normalizeBaseUrl) and the cause, then one hint; it never contains the API key.
const DNS_MISSING = new Set(['ENOTFOUND', 'EAI_NONAME', 'EAI_FAIL', 'EAI_NODATA']);
const CONNECTION_RESET = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const NO_ROUTE = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'EADDRNOTAVAIL']);
const CONNECT_TIMEOUT = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const UNTRUSTED_CERTIFICATE = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_SIGNATURE_FAILURE']);
// undici's own connect timeout (Node's fetch), in seconds.
const CONNECT_TIMEOUT_SECONDS = 10;

/** The system error code under a failed fetch ('ECONNREFUSED', 'ENOTFOUND', …), or ''. */
function systemErrorCode(error) {
  for (let item = error, depth = 0; item && typeof item === 'object' && depth < 4; item = item.cause, depth += 1) {
    if (typeof item.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(item.code)) return item.code;
    const inner = Array.isArray(item.errors) ? item.errors.find((part) => typeof part?.code === 'string') : null;
    if (inner && /^[A-Z][A-Z0-9_]{1,63}$/.test(inner.code)) return inner.code;
  }
  return '';
}

/** "host:port" of a base URL, for messages. */
function endpointHost(baseUrl) {
  try { return new URL(baseUrl).host || String(baseUrl); } catch { return 'the provider'; }
}

/**
 * The error for a request that never got a whole answer because the connection failed.
 * `code` stays NETWORK (retried) for passing trouble and TIMEOUT for a connect timeout; a
 * certificate problem is TLS, which retryable() never retries (it does not pass in seconds).
 * `network` keeps the system code for callers and tests.
 */
function connectionError(error, baseUrl, { answered = false } = {}) {
  const code = systemErrorCode(error);
  const host = endpointHost(baseUrl);
  let message;
  let kind = 'NETWORK';
  if (code === 'ECONNREFUSED') {
    message = `Couldn't reach ${baseUrl} — nothing is listening there. Is the server running?`;
  } else if (DNS_MISSING.has(code)) {
    message = `Couldn't find ${host}. Check the address in the base URL, or your internet connection.`;
  } else if (code === 'EAI_AGAIN') {
    message = `Couldn't look up ${host} right now. Check your internet connection.`;
  } else if (CONNECT_TIMEOUT.has(code)) {
    message = code === 'UND_ERR_CONNECT_TIMEOUT'
      ? `${host} didn't answer within ${CONNECT_TIMEOUT_SECONDS} s. Check that the server is up and reachable.`
      : `${host} didn't answer in time. Check that the server is up and reachable.`;
    kind = 'TIMEOUT';
  } else if (UNTRUSTED_CERTIFICATE.has(code)) {
    message = `${host}'s certificate isn't trusted (self-signed or from an unknown issuer). Use a trusted certificate, or http:// for a server on this computer.`;
    kind = 'TLS';
  } else if (code === 'CERT_HAS_EXPIRED') {
    message = `${host}'s certificate has expired. Renew it on the server, then test again.`;
    kind = 'TLS';
  } else if (code === 'CERT_NOT_YET_VALID') {
    message = `${host}'s certificate isn't valid yet. Check the date on this computer and on the server.`;
    kind = 'TLS';
  } else if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    message = `${host}'s certificate is for a different name. Check the address in the base URL.`;
    kind = 'TLS';
  } else if (code === 'ERR_SSL_WRONG_VERSION_NUMBER') {
    message = `${host} didn't answer over HTTPS (no certificate was offered). For a server on this computer, use http:// instead.`;
    kind = 'TLS';
  } else if (/^(ERR_SSL_|ERR_TLS_|CERT_)/.test(code) || code === 'EPROTO') {
    message = `The secure connection to ${host} failed (${code}). Check the server's certificate and HTTPS setup.`;
    kind = 'TLS';
  } else if (CONNECTION_RESET.has(code)) {
    message = answered
      ? `${host} closed the connection before the reply finished. Try again in a moment.`
      : `${host} closed the connection without answering. Try again in a moment.`;
  } else if (NO_ROUTE.has(code)) {
    message = `Couldn't reach ${host} — there is no network route to it. Check your connection or VPN.`;
  } else {
    message = `Couldn't reach ${baseUrl}${code ? ` (${code})` : ''}. Check the base URL and your connection.`;
  }
  const failure = new ProviderError(message, kind);
  failure.network = code || 'UNKNOWN';
  return failure;
}

// What an error event inside a stream may say instead of an HTTP status (the response itself was
// a 200): OpenAI `server_error` / `rate_limit_exceeded`, Anthropic `overloaded_error` / `api_error`.
const STREAM_RATE_LIMIT = /rate_?limit|too_many_requests/i;
// The error code of a request there is no money or tokens left for.
const OUT_OF_CREDIT = /^(?:insufficient_(?:credits?|balance|funds|quota|tokens)|quota_exhausted|balance_too_low\w*)$/i;
const STREAM_PASSING_FAILURE = /overload|server_error|internal|unavailable|api_error|timeout|capacity|bad_gateway/i;
/**
 * The error for an `{"error": {...}}` event in the middle of a stream. Its status, code and type
 * are kept like errorFor() keeps an HTTP refusal's, so a passing failure (a rate limit, an
 * overloaded server) is retried like the same failure before the stream started.
 */
function streamError(details, clean) {
  const message = typeof details.message === 'string' ? clean(details.message) : '';
  const error = new ProviderError(message ? `The provider stopped the reply: ${message}` : 'The provider stopped the reply.');
  const status = [details.status, details.status_code, details.code]
    .map((value) => (typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value))
    .find((value) => Number.isSafeInteger(value) && value >= 400 && value <= 599);
  const kind = [details.code, details.type].find((value) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value)) || '';
  if (status) error.status = status;
  if (kind) error.providerCode = kind;
  if (message) error.detail = message;
  if (status === 402 || OUT_OF_CREDIT.test(kind)) {
    error.code = 'INSUFFICIENT_CREDIT';
    error.message = `There is not enough balance on your key for this. Add credit, then try again.${message ? ` (${message})` : ''}`;
  } else if (status === 429 || STREAM_RATE_LIMIT.test(kind)) error.code = 'RATE_LIMITED';
  else if (saysTooLong(status, kind, message)) {
    error.code = 'CONTEXT_OVERFLOW';
    if (saysTooManyBytes(status, kind, message)) error.overBytes = true;
  }
  else if (!status && STREAM_PASSING_FAILURE.test(kind)) error.code = 'NETWORK';
  return error;
}

/**
 * Collects the chunks of a streamed chat completion (chat.completion.chunk objects) into the
 * shape of a non-streamed response, so both paths share the same validation. `onDelta` hears the
 * reply as it is written: { type: 'text' | 'reasoning', text }, { type: 'tool', index, name } when a
 * tool call starts and { type: 'tool-args', index, text } for each piece of what it is called with
 * (most of what a model writes when it codes). Observer errors never stop the stream.
 */
function createChunkAccumulator(onDelta, { clean = oneLine } = {}) {
  let model = null;
  let content = '';
  let contentBytes = 0;
  let reasoning = '';
  let reasoningBytes = 0;
  let finish = null;
  let usage = null;
  const calls = [];
  const tell = (delta) => {
    if (typeof onDelta !== 'function') return;
    try { onDelta(delta); } catch { /* the reply goes on */ }
  };
  const addText = (text) => {
    if (!text) return;
    contentBytes += Buffer.byteLength(text);
    if (contentBytes > MAX_RESPONSE_BYTES) throw new ProviderError('Provider response exceeds the 4 MB limit.');
    content += text;
    tell({ type: 'text', text });
  };
  // Which call a tool-call piece belongs to. Servers are expected to send `index`; without it
  // a known id continues its call, and a new name after a named call starts the next one.
  const slotFor = (part) => {
    if (Number.isSafeInteger(part.index) && part.index >= 0) return part.index;
    if (typeof part.id === 'string' && part.id) {
      const known = calls.findIndex((call) => call && call.id === part.id);
      return known >= 0 ? known : calls.length;
    }
    const last = calls.length - 1;
    const named = isRecord(part.function) && typeof part.function.name === 'string' && part.function.name;
    if (last < 0 || (named && calls[last]?.function.name)) return calls.length;
    return last;
  };
  function push(chunk) {
    if (!isRecord(chunk)) return;
    // Provider text: on one line and without the API key, like every provider error.
    if (isRecord(chunk.error)) throw streamError(chunk.error, clean);
    if (!model && typeof chunk.model === 'string' && chunk.model.trim() && Buffer.byteLength(chunk.model) <= 256
      && !/[\x00-\x1f\x7f]/.test(chunk.model)) model = chunk.model;
    if (isRecord(chunk.usage)) usage = chunk.usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!isRecord(choice)) return;
    // A few servers put the usage into the last choice.
    if (isRecord(choice.usage) && !isRecord(chunk.usage)) usage = choice.usage;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason;
    // Servers without real streaming may send the whole message in one chunk.
    const delta = isRecord(choice.delta) ? choice.delta : (isRecord(choice.message) ? choice.message : null);
    if (!delta) return;
    if (typeof delta.content === 'string') addText(delta.content);
    else if (Array.isArray(delta.content)) {
      for (const part of delta.content) if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') addText(part.text);
    }
    const thought = [delta.reasoning_content, delta.reasoning, delta.thinking].find((item) => typeof item === 'string' && item);
    if (thought) {
      reasoningBytes += Buffer.byteLength(thought);
      if (reasoningBytes <= MAX_REASONING_BYTES) reasoning += thought;
      tell({ type: 'reasoning', text: thought });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        if (!isRecord(part)) continue;
        const index = slotFor(part);
        if (index >= MAX_TOOL_CALLS) continue;
        if (!calls[index]) calls[index] = { id: undefined, type: 'function', function: { name: '', arguments: '' } };
        const call = calls[index];
        if (typeof part.id === 'string' && part.id && !call.id) call.id = part.id;
        const fn = isRecord(part.function) ? part.function : {};
        if (typeof fn.name === 'string' && fn.name && !call.function.name) {
          call.function.name = fn.name;
          tell({ type: 'tool', index, name: fn.name });
        }
        if (typeof fn.arguments === 'string' && fn.arguments) {
          if (Buffer.byteLength(call.function.arguments) + Buffer.byteLength(fn.arguments) > MAX_MESSAGE_BYTES) {
            throw new ProviderError('Provider returned an invalid tool call.');
          }
          call.function.arguments += fn.arguments;
          tell({ type: 'tool-args', index, text: fn.arguments });
        } else if (isRecord(fn.arguments)) {
          call.function.arguments = JSON.stringify(fn.arguments);
          tell({ type: 'tool-args', index, text: call.function.arguments });
        }
      }
    }
  }
  function result() {
    const message = { role: 'assistant', content: content || null };
    if (reasoning) message.reasoning_content = reasoning;
    const toolCalls = calls.filter(Boolean).filter((call) => call.function.name);
    if (toolCalls.length) message.tool_calls = toolCalls;
    return { model, choices: [{ message, finish_reason: finish }], ...(usage ? { usage } : {}) };
  }
  return { push, result, finished: () => finish !== null };
}

/** Provider text for a message: one line, no control or direction characters, at most 300 characters. */
function oneLine(text) {
  let value = String(text ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (value.length > 300) value = `${value.slice(0, 299)}…`;
  return value;
}

/** Tells a listener a reply that came back whole (a server that ignored `stream`). */
function tellWhole(onDelta, data) {
  const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : null;
  const message = isRecord(choice) ? choice.message : null;
  if (typeof onDelta !== 'function' || !isRecord(message)) return;
  const thought = reasoningText(message);
  const text = completionText(message);
  try {
    if (thought) onDelta({ type: 'reasoning', text: thought });
    if (text) onDelta({ type: 'text', text });
  } catch { /* the reply goes on */ }
}

/**
 * Parses a Server-Sent Events body, line by line, into JSON events for `onEvent` until
 * `data: [DONE]` or the end. `onBytes` hears every read (the idle timer is reset there).
 * Resolves to true when the stream said `[DONE]`. Whenever reading stops before the body ended
 * ([DONE], an error event, a limit), the body is cancelled, so the server stops generating.
 */
async function readEventStream(response, signal, { onEvent, onBytes }) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new ProviderError('Provider returned an empty or unreadable response.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let data = [];
  let total = 0;
  let finished = false;
  let ended = false;
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  const dispatch = () => {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    if (payload.trim() === '[DONE]') {
      finished = true;
      return;
    }
    let event;
    try { event = JSON.parse(payload); } catch { throw new ProviderError('Provider sent an unreadable stream event.'); }
    onEvent(event);
  };
  const line = (text) => {
    if (text === '') { dispatch(); return; }
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    if (field === 'data') data.push(colon < 0 ? '' : text.slice(colon + 1).replace(/^ /, ''));
  };
  try {
    if (signal.aborted) throw signal.reason;
    while (!finished) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason;
      if (done) {
        ended = true;
        break;
      }
      onBytes?.();
      total += value.byteLength;
      if (total > MAX_STREAM_BYTES) throw new ProviderError('Provider stream exceeds the 32 MB limit.');
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      let newline;
      while (!finished && (newline = buffer.indexOf('\n', start)) >= 0) {
        line(buffer.slice(start, newline).replace(/\r$/, ''));
        start = newline + 1;
      }
      buffer = buffer.slice(start);
      if (buffer.length > MAX_STREAM_LINE_BYTES) throw new ProviderError('Provider sent a stream line over 8 MB.');
    }
    if (!finished) {
      buffer += decoder.decode();
      for (const rest of buffer.split('\n')) line(rest.replace(/\r$/, ''));
      dispatch();
    }
    return finished;
  } finally {
    signal.removeEventListener('abort', stop);
    if (!ended) stop();
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

function createProvider({ store, safeStorage, fetchImpl = fetch, approve = async () => false, retryDelays: defaultRetryDelays = RETRY_DELAYS_MS }) {
  if (!store || typeof store.readAll !== 'function' || typeof store.update !== 'function') {
    throw new TypeError('An internal state store is required.');
  }
  if (typeof fetchImpl !== 'function' || typeof approve !== 'function') {
    throw new TypeError('Provider fetch and approval handlers must be functions.');
  }
  let configuration;
  let revision = 0;
  let saveQueue = Promise.resolve();
  const inflight = new Map();
  // Snapshots handed to tool loops (snapshot()), with the credentials they were taken from.
  const requestSnapshots = new WeakMap();
  // The credentials of the active provider, and those of inactive ones by profile id. Switching
  // provider or model leaves running replies alone (each holds its own snapshot); removing or
  // clearing a provider, or replacing its key or endpoint, retires its credentials (retire()).
  let credential = { retired: false };
  const credentials = new Map();
  // Session-only keys of inactive provider profiles (encryption unavailable), for this run only.
  const sessionKeys = new Map();

  function current() {
    if (configuration) return configuration;
    let record;
    try { record = store.readAll().provider; } catch {
      throw new ProviderError('Provider settings could not be read; repair the state file before continuing.');
    }
    if (record === undefined && leaveEmpty()) record = store.readAll().provider;
    configuration = readRecord(record, () => sessionKeys.get(activeProfileId()));
    return configuration;
  }

  /**
   * A saved provider as it is used. What cannot be read of it (a key made on another computer, an
   * address or a value this version does not know) never stands in the way: the rest is kept and
   * keyStorage says 'unreadable', so the key is asked for again. Fields of a newer version are
   * left alone.
   */
  function readRecord(record, sessionKey = () => '') {
    if (record === undefined) return emptyConfiguration();
    if (!isRecord(record)) return { ...emptyConfiguration(), keyStorage: 'unreadable' };
    const kind = normalizeKind(record.kind);
    const baseUrl = readable(() => (kind === 'scalemax' ? normalizePresetBase(record.baseUrl) : normalizeBaseUrl(record.baseUrl)), '');
    const read = {
      kind,
      baseUrl: baseUrl || (kind === 'scalemax' ? PRESET_PROVIDERS.scalemax.defaultBaseUrl : ''),
      model: readable(() => normalizeModel(record.model), ''),
      key: '',
      keyStorage: 'none',
      enabledModels: readable(() => normalizeEnabledModels(record.enabledModels), []),
      models: normalizeCatalog(record.models),
    };
    // Whose key it is is not known: it is sent nowhere.
    if (!baseUrl) return { ...read, keyStorage: 'unreadable' };
    // A session key cannot survive a restart; switching between saved providers keeps it.
    if (record.keyStorage === 'session' && record.encryptedKey === undefined) {
      return { ...read, keyStorage: 'session', key: sessionKey() || '' };
    }
    if (record.encryptedKey === undefined && record.keyStorage !== 'encrypted') return read;
    try {
      if (typeof record.encryptedKey !== 'string' || !record.encryptedKey
        || record.encryptedKey.length > 32_768 || record.encryptedKey.length % 4 !== 0
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(record.encryptedKey)
        || typeof safeStorage?.decryptString !== 'function'
        || safeStorage.isEncryptionAvailable?.() !== true) throw new Error();
      const encrypted = Buffer.from(record.encryptedKey, 'base64');
      if (encrypted.toString('base64') !== record.encryptedKey) throw new Error();
      const key = normalizeKey(safeStorage.decryptString(encrypted));
      if (!key) throw new Error();
      return { ...read, key, keyStorage: 'encrypted' };
    } catch (error) {
      // Versions up to 1.0.0-beta.4 kept the key with the macOS keychain, which the app no longer
      // opens (lib/local-secrets.cjs).
      return { ...read, keyStorage: error?.code === 'SECRET_IN_KEYCHAIN' ? 'keychain' : 'unreadable' };
    }
  }

  function get() {
    // (First: reading it may leave an empty provider behind, see leaveEmpty.)
    const config = current();
    const profile = activeProfile();
    return { ...metadata(config), officialPrices: officialPrices(config), profileId: profile.id, profileName: profile.name };
  }
  /**
   * The makers' own prices now, for the window's words about them: { asOf, models: { id: rates } },
   * USD per million tokens (lib/official-prices.cjs), only the models that have one. The model in
   * use counts too when the endpoint gave no list.
   */
  function officialPrices({ kind, baseUrl, model, models }) {
    const at = Date.now();
    const known = {};
    for (const entry of models.some((item) => item.id === model) ? models : [...models, { id: model }]) {
      if (entry.chat === false) continue;
      const rates = priceFor(entry, { kind, baseUrl, at });
      if (rates) known[entry.id] = structuredClone(rates);
    }
    return { asOf: PRICES_AS_OF, models: known };
  }

  // ---- Provider profiles ------------------------------------------------------------
  // `provider` always holds the active configuration (every other part of the app reads it).
  // `providerProfiles` lists every saved provider: { activeId, profiles: [{ id, name, record }] };
  // the active profile's record there is a copy, the others are the only copy.

  // A saved provider is named after what it connects to: "ScaleMax", or a custom endpoint's host
  // ("127.0.0.1:47301", "api.openai.com"), never "ScaleMax" for an endpoint that is not ScaleMax.
  function defaultProfileName(record) {
    if (!isRecord(record)) return 'ScaleMax';
    if (record.kind === 'scalemax') return 'ScaleMax';
    try { return new URL(record.baseUrl).host.slice(0, MAX_PROFILE_NAME_CHARS) || 'Custom endpoint'; } catch { return 'Custom endpoint'; }
  }

  // A name the app gave (the first provider's "ScaleMax", an earlier version's "Provider 2", the
  // previous endpoint's host, with its number) follows the endpoint when it is saved; a name the
  // user typed stays.
  function automaticName(profile, previousRecord) {
    if (!profile || profile.named) return false;
    return [defaultProfileName(previousRecord), 'ScaleMax', 'Provider', 'Custom endpoint', 'Custom provider']
      .some((name) => profile.name === name || (profile.name.startsWith(`${name} `) && /^\d{1,2}$/.test(profile.name.slice(name.length + 1))));
  }

  /** `name`, or "name 2", "name 3" when another saved provider is called so. */
  function freeName(name, others) {
    const taken = (wanted) => others.some((profile) => profile.name === wanted);
    for (let number = 1; ; number += 1) {
      const wanted = number > 1 ? `${name} ${number}` : name;
      if (!taken(wanted)) return wanted;
    }
  }

  function readProfiles() {
    let raw;
    let active;
    try {
      const all = store.readAll();
      raw = all.providerProfiles;
      active = all.provider;
    } catch {
      throw new ProviderError('Provider settings could not be read; repair the state file before continuing.');
    }
    const profiles = [];
    if (isRecord(raw) && Array.isArray(raw.profiles)) {
      for (const item of raw.profiles.slice(0, MAX_PROFILES)) {
        if (!isRecord(item) || typeof item.id !== 'string' || !PROFILE_ID.test(item.id)
          || profiles.some((profile) => profile.id === item.id)) continue;
        const record = isRecord(item.record) ? item.record : undefined;
        let name = cleanProfileName(item.name) || 'Provider';
        // Saved before custom endpoints were named after their host: never show "ScaleMax" for one.
        if (item.named !== true && name === 'ScaleMax' && record?.kind === 'custom') name = defaultProfileName(record);
        profiles.push({ id: item.id, name, ...(item.named === true ? { named: true } : {}), record });
      }
    }
    if (!profiles.length) profiles.push({ id: 'default', name: defaultProfileName(active), record: active });
    const activeId = isRecord(raw) && profiles.some((profile) => profile.id === raw.activeId) ? raw.activeId : profiles[0].id;
    // One that was added and never filled in goes away by itself.
    return { activeId, profiles: profiles.filter((profile) => profile.record !== undefined || profile.id === activeId) };
  }

  function activeProfileId() {
    try { return readProfiles().activeId; } catch { return 'default'; }
  }

  function activeProfile() {
    try {
      const state = readProfiles();
      return state.profiles.find((profile) => profile.id === state.activeId);
    } catch {
      return { id: 'default', name: 'ScaleMax' };
    }
  }

  // Writes the active record and the profile list together, so they never disagree.
  function writeProfiles(draft, state, activeRecord) {
    draft.providerProfiles = {
      activeId: state.activeId,
      profiles: state.profiles.map((profile) => {
        const record = profile.id === state.activeId ? activeRecord : profile.record;
        const head = { id: profile.id, name: profile.name, ...(profile.named ? { named: true } : {}) };
        // A copy: the state store refuses one object stored twice (here and under `provider`).
        return record === undefined ? head : { ...head, record: structuredClone(record) };
      }),
    };
    if (activeRecord === undefined) delete draft.provider;
    else draft.provider = activeRecord;
  }

  // `rename`: a save of new connection settings, which an automatic provider name follows. `add`
  // ({ id, name }): they are a new provider's, which takes the place of the one in use.
  function persist(record, { rename = false, add = null } = {}) {
    try {
      let state = readProfiles();
      if (add) {
        const before = store.readAll().provider;
        const others = state.profiles.map((profile) => (profile.id === state.activeId ? { ...profile, record: before } : profile))
          .filter((profile) => profile.record !== undefined);
        state = { activeId: add.id, profiles: [...others, add.name ? { id: add.id, name: add.name, named: true }
          : { id: add.id, name: freeName(defaultProfileName(record), others) }] };
      } else if (rename) {
        let previousRecord;
        try { previousRecord = store.readAll().provider; } catch { previousRecord = undefined; }
        state.profiles = state.profiles.map((profile) => (profile.id === state.activeId && automaticName(profile, previousRecord)
          ? { ...profile, name: freeName(defaultProfileName(record), state.profiles.filter((other) => other !== profile)) } : profile));
      }
      store.update((draft) => writeProfiles(draft, state, record));
    } catch {
      throw new ProviderError('Provider settings could not be saved; no new configuration was applied.');
    }
  }

  // What the model menu needs from a profile. A key is only looked at to say whether there is one
  // that can be read: a provider whose key is lost is never offered as connected.
  function profileSummary(profile, active) {
    const { kind, baseUrl, model, configured, hasKey, models } = metadata(active ? current()
      : readRecord(profile.record, () => sessionKeys.get(profile.id)));
    return { id: profile.id, name: profile.name, active, kind, baseUrl, model, configured, hasKey, models };
  }

  /** Every saved provider with its models; the active one is marked. */
  function profiles() {
    // (First: reading it may leave an empty provider behind, see leaveEmpty.)
    current();
    const state = readProfiles();
    return { activeId: state.activeId, profiles: state.profiles.map((profile) => profileSummary(profile, profile.id === state.activeId)) };
  }

  function queued(task) {
    const operation = saveQueue.then(task);
    saveQueue = operation.catch(() => {});
    return operation;
  }

  // Another saved provider is the one in use from now on. Replies already running keep going on
  // their own snapshot of the one before, and a save or model change queued for it is not applied
  // to this one. `keep` false: the one before is gone, and nothing goes out with its key any more.
  function takeUp(id, before, { keep = true } = {}) {
    revision++;
    if (keep) {
      if (configuration?.keyStorage === 'session' && configuration.key) sessionKeys.set(before, configuration.key);
      credentials.set(before, credential);
    } else {
      sessionKeys.delete(before);
      retire(credential);
    }
    credential = credentials.get(id) || { retired: false };
    credentials.delete(id);
    configuration = undefined;
  }

  function switchTo(state, id) {
    current();
    let activeRecord;
    try { activeRecord = store.readAll().provider; } catch { activeRecord = undefined; }
    const target = state.profiles.find((profile) => profile.id === id);
    const nextState = {
      activeId: id,
      profiles: state.profiles.map((profile) => (profile.id === state.activeId ? { ...profile, record: activeRecord } : profile)),
    };
    try {
      store.update((draft) => writeProfiles(draft, nextState, target.record));
    } catch {
      throw new ProviderError('Provider settings could not be saved; the provider was not switched.');
    }
    takeUp(id, state.activeId);
  }

  /** Another saved provider that works with what is saved, or null. */
  function otherConnected(state) {
    return state.profiles.find((profile) => profile.id !== state.activeId && profileSummary(profile, false).configured) || null;
  }

  // The provider in use has nothing saved (an earlier version put an empty one there as soon as
  // "Add" was pressed): a connected one is used instead, and the empty one goes. True when it did.
  function leaveEmpty() {
    try {
      const state = readProfiles();
      const other = otherConnected(state);
      if (!other) return false;
      const next = { activeId: other.id, profiles: state.profiles.filter((profile) => profile.id !== state.activeId) };
      store.update((draft) => writeProfiles(draft, next, other.record));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Makes a saved provider active, optionally choosing one of its models. The model is checked
   * before anything changes, in the same queued step as the switch: a model the provider cannot
   * use leaves the previous provider active, as the window that was refused still shows it.
   */
  function selectProfile(input) {
    let model = '';
    try {
      if (!isRecord(input) || typeof input.id !== 'string') throw new ProviderError('Choose a saved provider.');
      if (typeof input.model === 'string' && input.model) model = normalizeModel(input.model);
    } catch (error) {
      return Promise.reject(error instanceof ProviderError ? error : new ProviderError('Choose a saved provider.'));
    }
    return queued(() => {
      const state = readProfiles();
      const target = state.profiles.find((profile) => profile.id === input.id);
      if (!target) throw new ProviderError('That provider no longer exists.');
      const summary = model ? profileSummary(target, target.id === state.activeId) : null;
      if (summary && summary.model !== model) {
        if (!summary.configured) throw new ProviderError(unsavedModelMessage(target.name));
        const refusal = modelRefusal(summary.kind, summary.models, model);
        if (refusal) throw new ProviderError(refusal);
      }
      if (target.id !== state.activeId) switchTo(state, target.id);
      if (model) applyModel(model);
      return profiles();
    });
  }

  function renameProfile(input) {
    return queued(() => {
      const name = cleanProfileName(isRecord(input) ? input.name : '');
      if (!name) throw new ProviderError(`A provider name of 1-${MAX_PROFILE_NAME_CHARS} characters is required.`);
      const state = readProfiles();
      if (!state.profiles.some((profile) => profile.id === input.id)) throw new ProviderError('That provider no longer exists.');
      let activeRecord;
      try { activeRecord = store.readAll().provider; } catch { activeRecord = undefined; }
      const next = { ...state, profiles: state.profiles.map((profile) => (profile.id === input.id ? { ...profile, name, named: true } : profile)) };
      try { store.update((draft) => writeProfiles(draft, next, activeRecord)); } catch {
        throw new ProviderError('Provider settings could not be saved.');
      }
      return profiles();
    });
  }

  /** Deletes a saved provider and its key. The last provider cannot be deleted (clear it instead). */
  function removeProfile(input) {
    return queued(() => {
      const state = readProfiles();
      const id = isRecord(input) ? input.id : undefined;
      if (!state.profiles.some((profile) => profile.id === id)) throw new ProviderError('That provider no longer exists.');
      if (state.profiles.length === 1) throw new ProviderError('The last provider cannot be removed; clear it instead.');
      const remaining = state.profiles.filter((profile) => profile.id !== id);
      if (id === state.activeId) {
        // Drop the active record first, then load the next provider: one that works, if there is one.
        const follow = otherConnected(state) || remaining[0];
        const next = { activeId: follow.id, profiles: remaining };
        try { store.update((draft) => writeProfiles(draft, next, follow.record)); } catch {
          throw new ProviderError('Provider settings could not be saved.');
        }
        takeUp(next.activeId, id, { keep: false });
      } else {
        let activeRecord;
        try { activeRecord = store.readAll().provider; } catch { activeRecord = undefined; }
        try { store.update((draft) => writeProfiles(draft, { ...state, profiles: remaining }, activeRecord)); } catch {
          throw new ProviderError('Provider settings could not be saved.');
        }
        // A reply started while it was active stops using its key.
        retire(credentials.get(id));
      }
      credentials.delete(id);
      sessionKeys.delete(id);
      return profiles();
    });
  }

  /**
   * Saves the provider in use, or with `add: true` a new one, which is then the one in use; until
   * then nothing changed. Without `apiKey` the saved key stays while the endpoint does (both of
   * ScaleMax's addresses are one), without `models` the saved list. The window asks the endpoint
   * for its models with the same key first (discover).
   */
  function save(input) {
    // Snapshot input before waiting for consent or another save operation.
    let requested;
    try {
      if (!isRecord(input)) throw new ProviderError('Provider settings must be an object.');
      const kind = normalizeKind(input.kind);
      const enabledModels = normalizeEnabledModels(input.enabledModels);
      let model;
      if (typeof input.model === 'string' && input.model.trim()) model = normalizeModel(input.model);
      else if (kind === 'scalemax' && enabledModels.length) model = enabledModels[0];
      else throw new ProviderError('Choose a model to use for chat.');
      requested = {
        kind,
        baseUrl: kind === 'scalemax' ? normalizePresetBase(input.baseUrl) : normalizeBaseUrl(input.baseUrl),
        model,
        enabledModels,
        models: input.models === undefined ? null : normalizeCatalog(input.models),
        add: input.add === true ? { id: `p-${randomUUID().slice(0, 8)}`, name: cleanProfileName(input.name) } : null,
        keyProvided: Object.hasOwn(input, 'apiKey'),
        key: Object.hasOwn(input, 'apiKey') ? normalizeKey(input.apiKey) : '',
      };
    } catch (error) {
      return Promise.reject(error instanceof ProviderError ? error : new ProviderError('Provider settings are invalid.'));
    }
    const startedAt = revision;
    const operation = saveQueue.then(async () => {
      if (startedAt !== revision) throw new ProviderError('Provider save was cancelled.');
      const { add } = requested;
      // (Also an unreadable one is read here: a new key never needs the old.)
      const inUse = current();
      const previous = add ? emptyConfiguration() : inUse;
      if (add && readProfiles().profiles.length >= MAX_PROFILES) throw new ProviderError(`At most ${MAX_PROFILES} providers can be saved.`);
      const endpointChanged = requested.baseUrl !== previous.baseUrl;
      const sameOwner = !endpointChanged || (requested.kind === 'scalemax' && previous.kind === 'scalemax');
      const key = requested.keyProvided ? requested.key : (sameOwner ? previous.key : '');
      if (!key && requested.baseUrl.startsWith('https:')) {
        throw new ProviderError(endpointChanged && !sameOwner
          ? 'A new API key must be supplied when changing to an HTTPS endpoint.'
          : 'An API key is required for HTTPS endpoints.');
      }
      const connects = !sameOwner || key !== previous.key;
      if (connects) {
        let allowed;
        try {
          allowed = await approve('Approve provider connection',
            `Allow requests to ${requested.baseUrl}${key ? ' using the supplied API key' : ' without an API key'}? Endpoint changes never inherit an existing key.`);
        } catch {
          throw new ProviderError('Provider approval failed; settings were not changed.');
        }
        if (allowed !== true) throw new ProviderError('Provider change was not approved.');
      }
      if (startedAt !== revision) throw new ProviderError('Provider save was cancelled.');
      const record = {
        kind: requested.kind,
        baseUrl: requested.baseUrl,
        model: requested.model,
        keyStorage: key ? 'session' : 'none',
        enabledModels: requested.enabledModels,
      };
      const models = requested.models || (sameOwner && key === previous.key ? previous.models : []);
      if (models.length) record.models = models;
      if (key) {
        try {
          if (safeStorage?.isEncryptionAvailable?.() === true) {
            if (typeof safeStorage.encryptString !== 'function') throw new Error();
            const encrypted = safeStorage.encryptString(key);
            if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > 24_576) throw new Error();
            record.encryptedKey = encrypted.toString('base64');
            record.keyStorage = 'encrypted';
          }
        } catch {
          throw new ProviderError('API key encryption failed; settings were not changed.');
        }
      }
      const before = readProfiles().activeId;
      persist(record, { rename: true, add });
      if (add) takeUp(add.id, before);
      configuration = {
        kind: record.kind, baseUrl: record.baseUrl, model: record.model, key,
        keyStorage: record.keyStorage, enabledModels: record.enabledModels,
        models: record.models || [],
      };
      // Another model is only used by replies that start from now on; a new key or endpoint
      // takes the old one away from replies still running.
      if (!add && connects) {
        retire(credential);
        credential = { retired: false };
      }
      return get();
    });
    saveQueue = operation.catch(() => {});
    return operation;
  }

  // Requests waiting to be retried, by id: Stop during the wait ends them too.
  const retryWaits = new Map();
  function waitForRetry(id, ms, used = null) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        retryWaits.delete(id);
        resolve();
      }, ms);
      timer.unref?.();
      retryWaits.set(id, {
        credential: used,
        stop: (error) => {
          clearTimeout(timer);
          retryWaits.delete(id);
          reject(error);
        },
      });
    });
  }

  function cancel(id) {
    const waiting = retryWaits.get(id);
    if (waiting) {
      waiting.stop(new ProviderError('Provider request was cancelled.', 'CANCELLED'));
      return true;
    }
    const request = inflight.get(id);
    if (!request || request.controller.signal.aborted) return false;
    request.controller.abort(new ProviderError('Provider request was cancelled.', 'CANCELLED'));
    return true;
  }

  function cancelAll() {
    let cancelled = 0;
    for (const id of [...inflight.keys(), ...retryWaits.keys()]) if (cancel(id)) cancelled++;
    return cancelled;
  }

  function changedError() {
    return new ProviderError('The provider settings this reply used were removed or changed. Send the message again.', 'PROVIDER_CHANGED');
  }

  /**
   * Takes credentials away from everything still using them: requests in flight or waiting to be
   * retried stop with PROVIDER_CHANGED (not "Stopped": the user did not stop them), and complete()
   * refuses a reply's snapshot taken with them, so its next round cannot use the old key.
   * Requests on other providers' credentials go on.
   */
  function retire(used) {
    if (!used || used.retired) return;
    used.retired = true;
    for (const waiting of [...retryWaits.values()]) if (waiting.credential === used) waiting.stop(changedError());
    for (const entry of inflight.values()) {
      if (entry.credential === used && !entry.controller.signal.aborted) entry.controller.abort(changedError());
    }
  }

  // The credentials a configuration uses: a reply's snapshot keeps the ones it was taken with.
  function credentialOf(config) {
    return requestSnapshots.get(config) || (config === configuration ? credential : null);
  }

  /** Takes the provider in use and its key off this computer; another connected one is used then. */
  function clear() {
    const state = readProfiles();
    const other = otherConnected(state);
    if (other) {
      const next = { activeId: other.id, profiles: state.profiles.filter((profile) => profile.id !== state.activeId) };
      try { store.update((draft) => writeProfiles(draft, next, other.record)); } catch {
        throw new ProviderError('Provider settings could not be saved.');
      }
      takeUp(other.id, state.activeId, { keep: false });
      return get();
    }
    revision++;
    persist(undefined);
    retire(credential);
    credential = { retired: false };
    configuration = emptyConfiguration();
    return get();
  }

  function requireConfigured(snapshot = current()) {
    if (!metadata(snapshot).configured) throw new ProviderError('Configure a provider model and API key before making requests.');
    return snapshot;
  }

  async function readResponse(response, signal) {
    const declaredSize = response.headers?.get?.('content-length');
    if (declaredSize && Number(declaredSize) > MAX_RESPONSE_BYTES) {
      if (response.body?.cancel) void response.body.cancel().catch(() => {});
      throw new ProviderError('Provider response exceeds the 4 MB limit.');
    }
    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new ProviderError('Provider returned an empty or unreadable response.');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    const stop = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) throw signal.reason;
      while (true) {
        const { done, value } = await reader.read();
        if (signal.aborted) throw signal.reason;
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          stop();
          throw new ProviderError('Provider response exceeds the 4 MB limit.');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      signal.removeEventListener('abort', stop);
      reader.releaseLock();
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
      return JSON.parse(text);
    } catch {
      throw new ProviderError('Provider returned invalid JSON.');
    }
  }

  // What the provider said about a refused request (its JSON `error.message`, or plain text),
  // read from at most 16 KB of the body, on one line, with the API key removed.
  async function errorDetail(response, signal) {
    if (!response.body || typeof response.body.getReader !== 'function') return { message: '', code: '' };
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    const stop = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      while (total < MAX_ERROR_DETAIL_BYTES) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
    } catch {
      /* whatever arrived is enough */
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
    const raw = Buffer.concat(chunks, total).subarray(0, MAX_ERROR_DETAIL_BYTES).toString('utf8');
    let message = '';
    let code = '';
    let param = '';
    try {
      const data = JSON.parse(raw);
      const error = isRecord(data?.error) ? data.error : data;
      if (typeof data?.error === 'string') message = data.error;
      else if (typeof error?.message === 'string') message = error.message;
      else if (typeof data?.detail === 'string') message = data.detail;
      const rawCode = [error?.code, error?.type].find((item) => typeof item === 'string' && item);
      if (rawCode && /^[A-Za-z0-9_.:-]{1,64}$/.test(rawCode)) code = rawCode;
      // The field of the request it is about; some name it here and not in the message.
      if (typeof error?.param === 'string' && /^[A-Za-z0-9_.[\]-]{1,64}$/.test(error.param)) param = error.param;
    } catch {
      // Plain text or an HTML error page: only short plain text is worth showing.
      if (!/<[a-z!][\s\S]*>/i.test(raw)) message = raw;
    }
    return { message: oneLine(redact(message)), code, param };
  }
  // The error for an unsuccessful HTTP status. `status` and `providerCode` let callers react
  // (complete() retries a refused stream once without streaming).
  async function errorFor(response, signal) {
    const status = response.status;
    const redirect = response.redirected || (status >= 300 && status < 400);
    const detail = redirect ? { message: '', code: '' } : await errorDetail(response, signal);
    let error;
    if (status === 401) {
      error = new ProviderError('Your key was not accepted. Check it in Settings, then try again.', 'UNAUTHORIZED');
    } else if (status === 403) {
      error = new ProviderError(`Your key is not allowed to do this.${detail.message ? ` (${detail.message})` : ' Check it in Settings, or choose another model.'}`, 'UNAUTHORIZED');
    } else if (status === 402 || OUT_OF_CREDIT.test(detail.code)) {
      error = new ProviderError(`There is not enough balance on your key for this. Add credit, then try again.${detail.message ? ` (${detail.message})` : ''}`, 'INSUFFICIENT_CREDIT');
    } else if (status === 429) {
      error = new ProviderError(`Provider rate limited the request. Try again later.${detail.message ? ` (${detail.message})` : ''}`, 'RATE_LIMITED');
      // How long the provider asked to wait (seconds, or an HTTP date), for the retry.
      const after = String(response.headers?.get?.('retry-after') || '').trim();
      const seconds = /^\d{1,6}$/.test(after) ? Number(after) : (after ? (Date.parse(after) - Date.now()) / 1000 : NaN);
      if (Number.isFinite(seconds) && seconds >= 0) error.retryAfterMs = Math.round(seconds * 1000);
    } else if (redirect) {
      error = new ProviderError('Provider redirects are not allowed.');
    } else if (detail.message) {
      error = new ProviderError(`The provider refused the request (HTTP ${status}): ${detail.message}`);
    } else {
      error = new ProviderError(`Provider request failed with an unsuccessful HTTP status (${status}).`);
    }
    if (error.code === 'PROVIDER_ERROR' && !redirect && saysTooLong(status, detail.code, detail.message)) {
      error.code = 'CONTEXT_OVERFLOW';
      if (saysTooManyBytes(status, detail.code, detail.message)) error.overBytes = true;
    }
    error.status = status;
    if (detail.code) error.providerCode = detail.code;
    if (detail.param) error.param = detail.param;
    if (detail.message) error.detail = detail.message;
    return error;
  }
  /**
   * One provider request, tracked under `id` for cancellation. With `stream` ({ onDelta }) the
   * body asks for Server-Sent Events: the reply is read as it is written, `onDelta` hears every
   * piece, and the timeout counts silence (120 s without a byte) instead of the whole reply,
   * which may take many minutes. A server that answers with plain JSON anyway is read as JSON.
   */
  async function request(snapshot, route, { id, method, body, stream = null, used = credentialOf(snapshot) }) {
    // A request waiting to be tried again keeps its id: nothing else may take it (and Stop).
    if (inflight.has(id) || retryWaits.has(id)) throw new ProviderError('A request with this requestId is already in flight.');
    if (inflight.size >= MAX_INFLIGHT) throw new ProviderError(`At most ${MAX_INFLIGHT} provider requests may be in flight.`);
    // Removed, cleared or replaced since the reply began (a retry, or a later round).
    if (used?.retired) throw changedError();
    const controller = new AbortController();
    const entry = { controller, credential: used };
    inflight.set(id, entry);
    let onAbort;
    const aborted = new Promise((resolve, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    let timer = null;
    const arm = (ms, message) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new ProviderError(message, 'TIMEOUT')), ms);
      timer.unref?.();
    };
    const host = endpointHost(snapshot.baseUrl);
    arm(REQUEST_TIMEOUT_MS, `${host} didn't answer within ${REQUEST_TIMEOUT_MS / 1000} s. Try again, or check that the server is up.`);
    // Whether the response had begun: a connection lost after that cut the reply short.
    let answered = false;
    // A streamed reply may take long, but never longer than this.
    const ceiling = stream ? setTimeout(() => controller.abort(new ProviderError(
      'The reply took longer than 30 minutes and was stopped.', 'TOO_LONG')), STREAM_MAX_MS) : null;
    ceiling?.unref?.();
    const execute = async () => {
      const headers = { Accept: stream ? 'text/event-stream, application/json' : 'application/json' };
      if (snapshot.key) headers.Authorization = `Bearer ${snapshot.key}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetchImpl(`${snapshot.baseUrl}/${route}`, {
        method, headers, ...(body === undefined ? {} : { body }),
        signal: controller.signal, redirect: 'error', credentials: 'omit',
      });
      if (controller.signal.aborted) throw controller.signal.reason;
      if (!response || typeof response.status !== 'number') throw new ProviderError('Provider returned an invalid response.');
      answered = true;
      if (response.redirected || response.status < 200 || response.status >= 300) {
        throw await errorFor(response, controller.signal);
      }
      if (!stream) return readResponse(response, controller.signal);
      const type = String(response.headers?.get?.('content-type') || '').toLowerCase();
      if (!type.includes('text/event-stream')) {
        // The server ignored `stream`: the whole reply at once, checked like any non-streamed
        // reply and told to the listener in one piece.
        const data = await readResponse(response, controller.signal);
        tellWhole(stream.onDelta, data);
        return data;
      }
      const collector = createChunkAccumulator(stream.onDelta, { clean: (text) => oneLine(redact(text)) });
      const idle = () => arm(STREAM_IDLE_MS, `${host} stopped sending the reply for ${STREAM_IDLE_MS / 1000} s. Try again in a moment.`);
      idle();
      const done = await readEventStream(response, controller.signal, { onEvent: collector.push, onBytes: idle });
      // Neither [DONE] nor a finish reason: the connection was cut, the answer is not complete.
      if (!done && !collector.finished()) throw new ProviderError('The reply was cut off before it finished. Try again.', 'CUT_OFF');
      return collector.result();
    };
    try {
      // Racing abort also handles injected fetch implementations that ignore their signal.
      return await Promise.race([execute(), aborted]);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof ProviderError) {
        // For the words of a refusal (lib/failure-words.cjs keyWords).
        if (goesToScaleMax(snapshot)) error.scaleMax = true;
        throw error;
      }
      throw connectionError(error, snapshot.baseUrl, { answered });
    } finally {
      clearTimeout(timer);
      clearTimeout(ceiling);
      controller.signal.removeEventListener('abort', onAbort);
      // Whatever ended the request, the connection goes with it (a body left unread would keep
      // the server generating).
      if (!controller.signal.aborted) controller.abort(new ProviderError('Provider request ended.', 'ENDED'));
      if (inflight.get(id) === entry) inflight.delete(id);
    }
  }

  /**
   * Main-process only (lib/media.cjs): fetch for image/video routes and downloads. A relative
   * target resolves against the configured base URL (`images/generations` → …/v1/images/…).
   * The API key is attached only for the provider's own origin, redirects are never followed
   * automatically, and only https (or loopback http) is allowed.
   */
  function mediaFetch(target, init = {}) {
    return fetchMedia(requireConfigured(), target, init);
  }

  function fetchMedia(snapshot, target, init) {
    const base = new URL(`${snapshot.baseUrl}/`);
    let url;
    try { url = new URL(target, base); } catch { throw new ProviderError('The media URL is invalid.'); }
    const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
    if ((url.protocol !== 'https:' && !loopback) || url.username || url.password) {
      throw new ProviderError('Refusing a non-HTTPS media URL.');
    }
    const headers = { ...(isRecord(init.headers) ? init.headers : {}) };
    if (url.origin === base.origin && snapshot.key) headers.Authorization = `Bearer ${snapshot.key}`;
    return fetchImpl(url.href, { ...init, headers, redirect: 'manual', credentials: 'omit' });
  }

  /**
   * Main-process only (lib/media.cjs): one saved provider (`id`, or the one in use now) for making one
   * picture or video, until that is done: { id, get, mediaFetch, redact }. A chat can make pictures
   * with another provider than the one chats use, and chats can go to another one while a video is
   * made: what was begun with a key is asked after with the same, also when another one was saved in its
   * place. With that provider gone it ends (PROVIDER_CHANGED).
   */
  function mediaAccount(id = '') {
    current();
    const own = typeof id === 'string' && id ? id : readProfiles().activeId;
    let begun = null;
    const config = () => {
      const { activeId, profiles: saved } = readProfiles();
      const profile = saved.find((item) => item.id === own);
      const found = own === activeId ? current() : profile && readRecord(profile.record, () => sessionKeys.get(own));
      if (!found || !metadata(found).configured) throw new ProviderError('The provider this is made with is not connected any more.', 'PROVIDER_CHANGED');
      begun ||= found;
      return begun;
    };
    return {
      id: own,
      get: () => { try { return metadata(config()); } catch { return metadata(emptyConfiguration()); } },
      mediaFetch: (target, init = {}) => fetchMedia(config(), target, init),
      redact: (text) => withoutKey(text, begun?.key || ''),
    };
  }

  /**
   * The ScaleMax account behind the active provider, for the connector hub: connections belong to
   * the ScaleMax key, so only a ScaleMax provider with a key has one. `fingerprint` changes when
   * the key does (so cached lists never cross accounts) and says nothing about the key.
   */
  function hubAccount() {
    let config;
    try { config = current(); } catch { return { available: false, reason: 'unreadable' }; }
    if (config.kind !== 'scalemax') return { available: false, reason: 'not_scalemax' };
    if (!config.key) return { available: false, reason: 'no_key' };
    return {
      available: true,
      reason: '',
      fingerprint: createHash('sha256').update(`scalemax-hub\u0000${config.key}`).digest('hex').slice(0, 16),
    };
  }

  /**
   * One request to the connector hub with the ScaleMax key. Only the hub's own paths (HUB_PATH) on
   * the ScaleMax API's own origin are allowed; the key never leaves this module, redirects are never
   * followed, and a caller cannot set its own Authorization header.
   */
  function hubFetch(path, init = {}) {
    const config = current();
    if (config.kind !== 'scalemax' || !config.key) {
      throw new ProviderError('Add your ScaleMax key in Settings to use connected apps.', 'HUB_UNAVAILABLE');
    }
    if (typeof path !== 'string' || !HUB_PATH.test(path)) throw new ProviderError('That is not a connector hub address.');
    const url = new URL(path, `${new URL(config.baseUrl).origin}/`);
    const headers = {};
    for (const [name, value] of Object.entries(isRecord(init.headers) ? init.headers : {})) {
      if (name.toLowerCase() !== 'authorization') headers[name] = value;
    }
    headers.Authorization = `Bearer ${config.key}`;
    return fetchImpl(url.href, { ...init, headers, redirect: 'manual', credentials: 'omit' });
  }

  /**
   * Asks ScaleMax for a one-time sign-in link for the browser, with the ScaleMax key (the rail's
   * Top up, lib/topup-link.cjs). The address and the method are fixed here; a caller supplies only
   * the JSON body and a signal. The key goes out only when the active provider is ScaleMax on
   * ScaleMax's own API, never leaves this module, and redirects are never followed.
   */
  function accountLinkFetch(init = {}) {
    const config = current();
    if (config.kind !== 'scalemax' || !config.key || new URL(config.baseUrl).hostname !== SCALEMAX_API_HOST) {
      throw new ProviderError('Add your ScaleMax key in Settings first.', 'ACCOUNT_UNAVAILABLE');
    }
    return fetchImpl(ACCOUNT_LINK_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${config.key}` },
      body: typeof init.body === 'string' ? init.body : '{}',
      signal: init.signal,
      redirect: 'manual',
      credentials: 'omit',
    });
  }

  /**
   * Asks ScaleMax what is left on the ScaleMax key (the rail, lib/balance.cjs). The address is fixed
   * here; the key goes out only when the active provider is ScaleMax on ScaleMax's own API, never
   * leaves this module, and redirects are never followed.
   */
  function usageFetch(init = {}) {
    const config = current();
    if (config.kind !== 'scalemax' || !config.key || new URL(config.baseUrl).hostname !== SCALEMAX_API_HOST) {
      throw new ProviderError('Add your ScaleMax key in Settings first.', 'ACCOUNT_UNAVAILABLE');
    }
    return fetchImpl(USAGE_URL, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${config.key}` },
      signal: init.signal,
      redirect: 'manual',
      credentials: 'omit',
    });
  }

  /** Removes the API key from provider-supplied text before it is shown anywhere. */
  function redact(text) {
    return withoutKey(text, current().key);
  }
  function withoutKey(text, key) {
    const value = String(text ?? '');
    return key && key.length >= 8 ? value.split(key).join('[redacted]') : value;
  }

  async function test() {
    const data = await request(requireConfigured(), 'models', { id: Symbol('provider-test'), method: 'GET' });
    if (!isRecord(data) || !Array.isArray(data.data) || data.data.some((item) =>
      !isRecord(item) || typeof item.id !== 'string' || !item.id.trim()
      || Buffer.byteLength(item.id) > 1024 || /[\x00-\x1f\x7f]/.test(item.id))) {
      throw new ProviderError('Provider returned an invalid models response.');
    }
    return { ok: true, message: 'Provider connection succeeded.', models: data.data.map((item) => item.id) };
  }

  // The test that runs now: a new one takes its place.
  let discovering = null;

  /**
   * Verifies a key and loads the model catalog without persisting anything. Without a key in
   * `input`, the saved one is asked with, if it belongs to that endpoint and `add` is not set (a
   * new provider has none yet); ScaleMax is never asked without a key, since its list is public.
   * For the ScaleMax preset the official endpoints are tried in order and the first that
   * authenticates the key becomes the base URL for that key. A test that still runs ends.
   */
  async function discover(input) {
    if (!isRecord(input)) throw new ProviderError('Provider settings must be an object.');
    const kind = normalizeKind(input.kind);
    const base = kind === 'custom' ? normalizeBaseUrl(input.baseUrl) : '';
    const typed = Object.hasOwn(input, 'apiKey') ? normalizeKey(input.apiKey) : '';
    const saved = typed || input.add === true ? null : current();
    const key = typed || (saved?.kind === kind && (kind === 'scalemax' || saved.baseUrl === base) ? saved.key : '');
    if (!key && (kind === 'scalemax' || base.startsWith('https:'))) throw new ProviderError('Paste your API key first.', 'NO_KEY');
    if (discovering) cancel(discovering);
    const id = Symbol('discover');
    discovering = id;
    try {
      return await listModels(kind, base, key, id);
    } finally {
      if (discovering === id) discovering = null;
    }
  }

  async function listModels(kind, base, key, id) {
    if (kind === 'scalemax') {
      let lastError;
      for (const baseUrl of PRESET_PROVIDERS.scalemax.candidates) {
        try {
          const data = await request({ baseUrl, key }, 'models', { id, method: 'GET' });
          return { kind, baseUrl, models: catalogFromResponse(data) };
        } catch (error) {
          if (error?.code === 'CANCELLED') throw error;
          // The second address only says "wrong address" about a key the first one explained.
          if (!keyWords(lastError)) lastError = error;
        }
      }
      if (lastError instanceof ProviderError && lastError.code === 'UNAUTHORIZED') {
        // A key that ran out or was switched off is not a mistyped one: say which it is.
        const why = keyWords(lastError).replace(/^Your ScaleMax key/, 'This key').replace(/ Renew it, then press Retry\.$/, ' Renew it at dashboard.scalemax.pro, then save it again.').replace(/ Use another key in Settings\.$/, ' Use another key.');
        throw new ProviderError(why || 'ScaleMax rejected this API key. Check the key and try again.', 'UNAUTHORIZED');
      }
      // No connection at all: say why (no internet, a certificate problem, …), naming the host.
      if (lastError instanceof ProviderError && lastError.network) throw lastError;
      throw new ProviderError('Could not reach ScaleMax to verify the API key.', lastError?.code || 'PROVIDER_ERROR');
    }
    try {
      const data = await request({ baseUrl: base, key }, 'models', { id, method: 'GET' });
      return { kind, baseUrl: base, models: catalogFromResponse(data) };
    } catch (error) {
      throw noList(kind, error);
    }
  }

  // An endpoint of one's own that is there but has no list: its models are typed by their exact ids.
  function noList(kind, error) {
    return kind === 'custom' && ([404, 405, 501].includes(error?.status) || error?.code === 'NO_LIST')
      ? new ProviderError('This address gives no list of models. Type the model ID, then save.', 'NO_LIST') : error;
  }

  /**
   * Reloads the model catalog (with capabilities) from the configured endpoint using the stored
   * key, and saves it. Enabled models that disappeared are dropped; a chat model the provider no
   * longer has gives way to the first that can be used, which `replaced` tells (modelAfter).
   */
  async function refreshModels() {
    const snapshot = requireConfigured();
    let models;
    try {
      models = catalogFromResponse(await request(snapshot, 'models', { id: Symbol('refresh-models'), method: 'GET' }));
    } catch (error) {
      throw noList(snapshot.kind, error);
    }
    const operation = saveQueue.then(() => {
      const previous = current();
      if (previous.baseUrl !== snapshot.baseUrl || previous.key !== snapshot.key) {
        throw new ProviderError('Provider settings changed while the models were loading.');
      }
      const { model, replaced } = modelAfter(previous.kind, previous.model, previous.models, models);
      const known = new Set(models.map((item) => item.id));
      const enabledModels = previous.enabledModels.filter((id) => known.has(id));
      if (replaced && previous.kind === 'scalemax' && !enabledModels.includes(model)) enabledModels.push(model);
      let stored;
      try { stored = store.readAll().provider; } catch { stored = undefined; }
      if (!isRecord(stored)) throw new ProviderError('Provider settings could not be read.');
      persist({ ...stored, model, enabledModels, models });
      configuration = { ...previous, model, enabledModels, models };
      return { ...get(), replaced };
    });
    saveQueue = operation.catch(() => {});
    return operation;
  }

  function modelInfo(snapshot) {
    return snapshot.models.find((model) => model.id === snapshot.model) || null;
  }

  function snapshot() {
    const value = structuredClone(requireConfigured());
    requestSnapshots.set(value, credential);
    return value;
  }
  /**
   * A reply's snapshot with another chat model of the same catalog (a subagent's model, see
   * lib/subagents.cjs): same endpoint, key and catalog, so it is priced from what the reply started
   * with and retires with its credentials. Null when the model is not one this catalog can chat with.
   */
  function snapshotFor(base, model) {
    if (!isRecord(base) || !requestSnapshots.has(base) || typeof model !== 'string' || !model) return null;
    if (!base.models.some((item) => item?.id === model) || modelRefusal(base.kind, base.models, model)) return null;
    const value = structuredClone(base);
    value.model = model;
    requestSnapshots.set(value, requestSnapshots.get(base));
    return value;
  }
  // A reply carries the catalog snapshot used to price it later; model switches/refreshes do not
  // retroactively rewrite historical costs.
  function modelPricing(snapshot) {
    const pricing = normalizePricing(modelInfo(snapshot)?.pricing);
    return pricing.currency || pricing.inputPerMillion !== null || pricing.outputPerMillion !== null ? pricing : null;
  }

  // What one request cost at the model maker's own price, in nano-USD; null when it is not known.
  // Worked out here because this is where each request is seen alone (the price for long input
  // counts per request) with the moment it began (prices have dates and hours). The model asked
  // for counts, not the name the answer carries.
  function officialCost(snapshot, data, at) {
    const { usage, doubtful } = readUsage(data);
    if (doubtful) return null;
    const entry = modelInfo(snapshot) || { id: snapshot.model };
    return officialNano(usage, priceFor(entry, { kind: snapshot.kind, baseUrl: snapshot.baseUrl, at }), at);
  }
  // Endpoints and models that refused the cache key; they are asked without it for this run.
  const cacheKeyRefused = new Set();
  const cacheKeyPlace = (snapshot) => `${snapshot.baseUrl}\u0000${snapshot.model}`;
  function cacheKeyFields(snapshot, chatId) {
    if (chatId === undefined || chatId === null || chatId === '') return {};
    if (typeof chatId !== 'string' || chatId.length > MAX_CHAT_ID_CHARS) throw new ProviderError(`A chat id is a text of at most ${MAX_CHAT_ID_CHARS} characters.`);
    if (!takesCacheKey(snapshot) || cacheKeyRefused.has(cacheKeyPlace(snapshot))) return {};
    return { prompt_cache_key: promptCacheKey(chatId) };
  }

  /**
   * Switches the chat model without touching the endpoint or key (the composer's model menu).
   * For ScaleMax the model must be in the saved catalog, chat-capable and available; enabling it
   * is implied by choosing it.
   */
  function setModel(input) {
    let model;
    try {
      if (!isRecord(input)) throw new Error();
      model = normalizeModel(input.model);
      if (!model) throw new Error();
    } catch {
      return Promise.reject(new ProviderError('Choose a model to use for chat.'));
    }
    const startedAt = revision;
    const operation = saveQueue.then(() => {
      if (startedAt !== revision) throw new ProviderError('Model change was cancelled.');
      const previous = current();
      if (!metadata(previous).configured) throw new ProviderError(unsavedModelMessage(activeProfile()?.name));
      if (previous.model === model) return get();
      const refusal = modelRefusal(previous.kind, previous.models, model);
      if (refusal) throw new ProviderError(refusal);
      applyModel(model);
      return get();
    });
    saveQueue = operation.catch(() => {});
    return operation;
  }

  // Models of a provider that was tested but not saved (or whose session key expired) cannot be
  // chosen yet: the key and endpoint are only used once the user saves them in Settings.
  function unsavedModelMessage(name) {
    return `Save ${name ? `"${name}"` : 'this provider'} in Settings first, then choose its model here.`;
  }

  /** Why `model` cannot be the chat model of a provider with this kind and catalog ('' when it can). */
  function modelRefusal(kind, models, model) {
    if (kind !== 'scalemax') return '';
    const entry = models.find((item) => item.id === model);
    if (!entry) return 'That model is not in the ScaleMax model list. Test the connection again.';
    if (entry.available === false) return 'That model is currently unavailable.';
    if (entry.chat === false) return 'That model does not support chat.';
    return '';
  }

  /** Makes a checked model the active provider's chat model (inside a queued step). */
  function applyModel(model) {
    const previous = current();
    if (previous.model === model) return;
    const enabledModels = previous.enabledModels.includes(model) || previous.kind !== 'scalemax'
      ? previous.enabledModels : [...previous.enabledModels, model].slice(0, MAX_MODELS);
    let stored;
    try { stored = store.readAll().provider; } catch { stored = undefined; }
    if (!isRecord(stored)) throw new ProviderError('Provider settings could not be read.');
    persist({ ...stored, model, enabledModels });
    configuration = { ...previous, model, enabledModels };
    // In-flight requests keep the model they started with.
  }

  async function send(input) {
    if (!isRecord(input)) throw new ProviderError('Chat request must be an object.');
    const { requestId, messages, systemPrompt = '', temperature } = input;
    const reasoning = normalizeReasoning(input.reasoning);
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128
      || /[\x00-\x1f\x7f]/.test(requestId)) throw new ProviderError('A bounded, nonempty requestId is required.');
    if (!Array.isArray(messages) || !messages.length || messages.length > MAX_COMPLETION_MESSAGES) {
      throw new ProviderError(`Messages must be a nonempty array of at most ${MAX_COMPLETION_MESSAGES} entries.`);
    }
    if (typeof systemPrompt !== 'string' || Buffer.byteLength(systemPrompt) > 1024 * 1024) {
      throw new ProviderError('System prompt must be text of at most 1 MB.');
    }
    const chat = systemPrompt.trim() ? [{ role: 'system', content: systemPrompt }] : [];
    for (const message of messages) {
      if (!isRecord(message) || !['user', 'assistant'].includes(message.role)
        || typeof message.content !== 'string' || Buffer.byteLength(message.content) > 1024 * 1024) {
        throw new ProviderError('Messages must contain user or assistant roles with text of at most 1 MB each.');
      }
      chat.push({ role: message.role, content: message.content });
    }
    if (temperature !== undefined && (typeof temperature !== 'number' || !Number.isFinite(temperature)
      || temperature < 0 || temperature > 2)) {
      throw new ProviderError('Temperature must be a finite number between 0 and 2.');
    }
    const snapshot = requireConfigured();
    const used = credentialOf(snapshot);
    const payload = () => JSON.stringify({ model: snapshot.model, messages: chat, stream: false,
      ...(temperature === undefined ? {} : { temperature }),
      ...cacheKeyFields(snapshot, input.chatId),
      ...reasoningFields(modelInfo(snapshot), reasoning) });
    let body = payload();
    let keyed = Object.keys(cacheKeyFields(snapshot, input.chatId)).length > 0;
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new ProviderError('Chat request exceeds the 8 MB limit.');
    let data;
    let startedAt;
    for (let attempt = 0, timeouts = 0; ; attempt += 1) {
      try {
        startedAt = Date.now();
        data = await request(snapshot, 'chat/completions', { id: requestId, method: 'POST', body, used });
        break;
      } catch (error) {
        if (keyed && refusesCacheKey(error)) {
          keyed = false;
          cacheKeyRefused.add(cacheKeyPlace(snapshot));
          body = payload();
          attempt -= 1;
          continue;
        }
        if (error?.code === 'TIMEOUT') timeouts += 1;
        if (!retryable(error) || attempt >= defaultRetryDelays.length || timeouts > 1) throw error;
        const asked = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0;
        await waitForRetry(requestId, Math.min(Math.max(defaultRetryDelays[attempt], asked), MAX_RETRY_AFTER_MS), used);
      }
    }
    const message = data?.choices?.[0]?.message;
    const text = message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new ProviderError('Provider response did not contain assistant text.');
    const responsePricing = modelPricing(snapshot);
    const result = { text, model: typeof data.model === 'string' && data.model.trim()
      && Buffer.byteLength(data.model) <= 256 && !/[\x00-\x1f\x7f]/.test(data.model) ? data.model : snapshot.model,
      ...(responsePricing ? { pricing: responsePricing } : {}) };
    const thought = reasoningText(message);
    if (thought) result.reasoning = thought;
    const usage = completionUsage(data);
    if (usage) {
      result.usage = usage;
      result.officialNanoUsd = officialCost(snapshot, data, startedAt);
    }
    return result;
  }

  /**
   * Main-process only (used by the tool loop): one chat completion with optional function tools.
   * Shares request()'s in-flight tracking, cancellation, timeout and size limits with send().
   * With `onDelta` the reply is streamed and `onDelta` hears it as it is written
   * ({ type: 'text' | 'reasoning', text }, { type: 'tool', index, name }, { type: 'tool-args', index,
   * text }); a server that refuses the streaming fields (HTTP 400 about streaming) is asked once
   * more without them. `input.chatId`: the chat the request belongs to; its hash goes along as
   * prompt_cache_key where that is allowed (takesCacheKey).
   * With the usage come `officialNanoUsd` (the maker's own price of it, null when not known) and,
   * after an empty answer that was asked again, `lastUsage`: `usage` and the price count both
   * requests, `lastUsage` only the one that answered (what the model's context holds).
   */
  async function complete(input, { onDelta, snapshot: requestSnapshot = null, retryDelays = defaultRetryDelays } = {}) {
    if (!isRecord(input)) throw new ProviderError('Completion request must be an object.');
    const { requestId, messages, tools = [], temperature } = input;
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128
      || /[\x00-\x1f\x7f]/.test(requestId)) throw new ProviderError('A bounded, nonempty requestId is required.');
    const reasoning = normalizeReasoning(input.reasoning);
    const snapshot = requestSnapshot && requestSnapshots.has(requestSnapshot)
      ? requestSnapshot : requireConfigured();
    // A reply whose provider was removed or cleared (or got another key) since it began stops here.
    const used = credentialOf(snapshot);
    if (used?.retired) throw changedError();
    const chat = normalizeCompletionMessages(messages, { reasoningReplay: modelInfo(snapshot)?.reasoningReplay === true });
    const definitions = normalizeToolDefinitions(tools);
    if (temperature !== undefined && (typeof temperature !== 'number' || !Number.isFinite(temperature)
      || temperature < 0 || temperature > 2)) {
      throw new ProviderError('Temperature must be a finite number between 0 and 2.');
    }
    const streaming = typeof onDelta === 'function';
    // Whether the listener already heard part of this attempt: a retry then tells it to start
    // the round again ({ type: 'retry' }), so the text is not shown twice.
    let heard = false;
    const listener = streaming ? (delta) => {
      if (delta && ['text', 'reasoning', 'tool', 'tool-args'].includes(delta.type)) heard = true;
      onDelta(delta);
    } : null;
    const payload = (stream) => JSON.stringify({
      model: snapshot.model,
      messages: chat,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(temperature === undefined ? {} : { temperature }),
      ...cacheKeyFields(snapshot, input.chatId),
      ...reasoningFields(modelInfo(snapshot), reasoning),
      ...(definitions.length ? { tools: definitions, tool_choice: 'auto' } : {}),
    });
    let body = payload(streaming);
    let keyed = Object.keys(cacheKeyFields(snapshot, input.chatId)).length > 0;
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new ProviderError('Chat request exceeds the 8 MB limit.');
    const hasPictures = chat.some((item) => Array.isArray(item.content) && item.content.some((part) => part.type === 'image_url'));
    let data;
    let refusedStreaming = false;
    let timeouts = 0;
    // A reply with neither text nor tool calls (seen live: a model that only thought) is asked
    // for once more; what the empty one used is still counted.
    let emptyRetries = 0;
    let emptyUsage = null;
    // The official prices of the attempts that reported their usage, one by one: undefined before
    // the first, null as soon as one of them has none.
    let official;
    const countOfficial = (startedAt) => {
      if (!completionUsage(data)) return;
      const cost = officialCost(snapshot, data, startedAt);
      official = cost === null || official === null ? null : (official || 0) + cost;
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        const startedAt = Date.now();
        data = await request(snapshot, 'chat/completions', {
          id: requestId, method: 'POST', body, stream: listener ? { onDelta: listener } : null, used,
        });
        countOfficial(startedAt);
        if (emptyRetries >= MAX_EMPTY_RETRIES || !emptyReply(data)) break;
        emptyRetries += 1;
        emptyUsage = addUsage(emptyUsage, completionUsage(data));
        if (heard) {
          heard = false;
          try { onDelta({ type: 'retry', attempt: attempt + 1, reason: 'EMPTY' }); } catch { /* observers never break it */ }
        }
        await waitForRetry(requestId, Math.min(retryDelays[0] ?? 0, MAX_RETRY_AFTER_MS), used);
      } catch (error) {
        // An endpoint that does not know the cache key is asked again without it, now and for the
        // rest of the run.
        if (keyed && refusesCacheKey(error)) {
          keyed = false;
          cacheKeyRefused.add(cacheKeyPlace(snapshot));
          body = payload(streaming && !refusedStreaming);
          attempt -= 1;
          continue;
        }
        // Refused before anything streamed: some compatible servers reject `stream_options` or
        // streaming itself; that is asked again once, without them.
        const aboutStreaming = !error?.detail || /stream/i.test(error.detail);
        if (streaming && !refusedStreaming && !heard && error?.status === 400 && aboutStreaming) {
          refusedStreaming = true;
          body = payload(false);
          attempt -= 1;
          continue;
        }
        // A model that cannot take the pictures sent: the window then leaves them out for it.
        if (hasPictures && refusesPictures(error)) error.code = 'IMAGES_UNSUPPORTED';
        // A 120 s silence is retried once: a second one means the provider is not answering.
        if (error?.code === 'TIMEOUT') timeouts += 1;
        if (!retryable(error) || attempt >= retryDelays.length || timeouts > 1) throw error;
        const asked = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0;
        const wait = Math.min(Math.max(retryDelays[attempt], asked), MAX_RETRY_AFTER_MS);
        // Every retry is announced (retry `attempt` of `of`), so the window says it is retrying
        // instead of looking like plain thinking; `reset` says what the listener heard goes.
        if (streaming) {
          const reset = heard;
          heard = false;
          try {
            onDelta({ type: 'retry', attempt: attempt + 1, of: retryDelays.length, reset, reason: error.code || String(error.status || '') });
          } catch { /* observers never break it */ }
        }
        await waitForRetry(requestId, wait, used);
      }
    }
    const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : undefined;
    const message = isRecord(choice) ? choice.message : undefined;
    if (!isRecord(message)) throw new ProviderError('Provider response did not contain assistant text or tool calls.');
    const text = completionText(message);
    const toolCalls = parseToolCalls(message.tool_calls);
    const hasText = Boolean(text.trim());
    if (!hasText && !toolCalls.length) {
      // Seen live: a model that wrote its whole answer into its thinking, twice in a row.
      const error = reasoningText(message)
        ? new ProviderError('The model finished without an answer: it wrote only its thinking. Send the message again, or pick another model.', 'EMPTY_REPLY')
        : new ProviderError('Provider response did not contain assistant text or tool calls.', 'EMPTY_REPLY');
      if (choice.finish_reason === 'content_filter') error.providerCode = 'content_filter';
      // What the empty attempts used is still billed: the tool loop counts it.
      const spent = addUsage(emptyUsage, completionUsage(data));
      if (spent) error.usage = spent;
      if (spent && official !== undefined) error.officialNanoUsd = official;
      if (emptyUsage && completionUsage(data)) error.lastUsage = completionUsage(data);
      const pricing = modelPricing(snapshot);
      if (pricing) error.pricing = pricing;
      throw error;
    }
    const responsePricing = modelPricing(snapshot);
    const result = {
      content: hasText ? text : null,
      toolCalls,
      model: typeof data.model === 'string' && data.model.trim() && Buffer.byteLength(data.model) <= 256
        && !/[\x00-\x1f\x7f]/.test(data.model) ? data.model : snapshot.model,
      ...(responsePricing ? { pricing: responsePricing } : {}),
    };
    const thought = reasoningText(message);
    if (thought) result.reasoning = thought;
    const usage = addUsage(emptyUsage, completionUsage(data));
    if (usage) result.usage = usage;
    if (usage && official !== undefined) result.officialNanoUsd = official;
    if (emptyUsage && completionUsage(data)) result.lastUsage = completionUsage(data);
    result.finishReason = typeof choice.finish_reason === 'string' && choice.finish_reason.length <= 64
      && !/[\x00-\x1f\x7f]/.test(choice.finish_reason) ? choice.finish_reason : null;
    return result;
  }

  return {
    get, save, setModel, refreshModels, test, discover, send, complete, snapshot, snapshotFor, cancel, clear, cancelAll,
    profiles, selectProfile, renameProfile, removeProfile, mediaFetch, mediaAccount, redact, hubAccount, hubFetch, accountLinkFetch, usageFetch,
  };
}

module.exports = { createProvider };
