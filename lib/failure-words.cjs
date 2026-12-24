'use strict';

// Why a reply failed, for the person who reads it: the errors of lib/provider.cjs say what the
// server answered (a status, a field of the request), which helps nobody in a chat. main.js puts
// each of them through here on its way to a chat, a schedule or a notification; runs from the
// command line keep the exact words. What the server said stays with the error as `detail`.

// The errors that speak of the request instead of the chat. Everything else is plain already.
const TECHNICAL = /^(?:The provider (?:refused|stopped)|Provider (?:request failed|redirects|response|returned|sent|stream))/;
const CONTENT = /content[_ -]?(?:policy|filter|violation|moderation)|safety (?:system|filter|policy|reasons)|\bmoderation\b|flagged|usage polic(?:y|ies)|responsible_?ai/i;
const NO_MODEL = /model_not_found|(?:model|deployment)\b.{0,80}\b(?:not found|does not exist|doesn't exist|not available|no longer|unavailable|retired|deprecated)|(?:no such|unknown|unsupported|invalid) model/i;
const BUSY = /overload|server_error|internal|unavailable|api_error|timeout|capacity|bad_gateway/i;

const isRecord = (value) => value !== null && typeof value === 'object';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** ' on 24 Dec 2026' from the day ScaleMax names ("on 2026-12-24 14:50 IST", "on 4 Jan 2027, …"), or ''. */
function onDay(said) {
  const iso = /\bon (\d{4})-(\d{2})-(\d{2})\b/.exec(said);
  if (iso && MONTHS[iso[2] - 1]) return ` on ${Number(iso[3])} ${MONTHS[iso[2] - 1]} ${iso[1]}`;
  const day = /\bon (\d{1,2} [A-Z][a-z]{2} \d{4})\b/.exec(said);
  return day ? ` on ${day[1]}` : '';
}

/**
 * What a refusal about the key or its plan means, or ''. ScaleMax says each with its own code
 * (`providerCode`) and sentence (`detail`). None of them is "too little balance" or "press Retry",
 * which is what the status alone (402, 403) would say. src/reply-text.mjs knows these sentences and
 * puts the right button under them. `scaleMax`: the refusal is ScaleMax's; another provider that
 * uses the same code speaks of its own key.
 */
function keyWords({ providerCode = '', detail = '', scaleMax = false } = {}) {
  if (scaleMax !== true) return '';
  const kind = String(providerCode || '');
  const said = String(detail || '');
  if (kind === 'key_expired' || /^API key has expired/i.test(said)) return `Your ScaleMax key expired${onDay(said)}. Renew it, then press Retry.`;
  if (kind === 'key_disabled' && /suspended/i.test(said)) return 'This ScaleMax key is switched off. Use another key in Settings.';
  if (kind === 'key_disabled' && /retired product/i.test(said)) return 'This ScaleMax key is for a product that has ended. Use another key in Settings.';
  if (kind === 'unlimited_plan_ended') return `Your unlimited plan for this model ended${onDay(said)}. Renew it, or pick another model.`;
  if (kind === 'model_not_in_plan') return 'Your plan does not include this model. Pick another one.';
  if (kind === 'unlimited_not_included') return 'Your unlimited plan is for chat only. Use a key with credit for this.';
  if (kind === 'spend_cap_reached') return 'This key has reached its spending limit. Ask whoever gave it to you, or use another key in Settings.';
  if (kind === 'bonus_allowance_exhausted') return 'Your bonus for this model is used up. Pick another model.';
  return '';
}

/** The words for a failed reply, or '' when its own are plain. */
function plainWords(error) {
  if (!isRecord(error)) return '';
  if (error.code === 'IMAGES_UNSUPPORTED' || error.providerCode === 'image_input_unsupported') return 'This model cannot read pictures.';
  const key = keyWords(error);
  if (key) return key;
  const message = typeof error.message === 'string' ? error.message : '';
  if (!TECHNICAL.test(message)) return '';
  const kind = typeof error.providerCode === 'string' ? error.providerCode : '';
  const said = `${kind} ${typeof error.detail === 'string' ? error.detail : ''}`;
  if (CONTENT.test(said)) return 'The model refused this message. Say it in another way.';
  if (error.code === 'CONTEXT_OVERFLOW') return 'This chat has grown too long for the model. Type /compact, or start a new chat.';
  if (error.code === 'EMPTY_REPLY' || /did not contain assistant text/.test(message)) return 'The model sent an empty answer. Press Retry, or pick another model.';
  if (error.status === 404 || NO_MODEL.test(said)) return 'This model is not available. Pick another one.';
  if (error.status >= 500 || error.code === 'NETWORK' || BUSY.test(kind)) return 'The model is busy right now. Press Retry, or pick another model.';
  if (/^The provider stopped/.test(message)) return 'The model stopped in the middle of its answer. Press Retry.';
  if (/refused|request failed|redirects/.test(message)) return 'The model did not accept this message. Press Retry, or pick another model.';
  return 'The answer of the model could not be read. Press Retry, or pick another model.';
}

/** Gives the error the plain words, and keeps what it said before as `detail`. Returns the error. */
function sayPlainly(error) {
  const words = plainWords(error);
  if (!words) return error;
  try {
    const before = error.message;
    error.message = words;
    error.detail = before.slice(0, 600);
  } catch { /* an error that cannot be changed says it its own way */ }
  return error;
}

module.exports = { keyWords, plainWords, sayPlainly };
