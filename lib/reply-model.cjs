'use strict';

/**
 * The model the window asked for, for one answer ("Try again" with another model): its id, or ''
 * for the one that is chosen anyway. Only a model the provider offers for chat is taken.
 */
function replyModel(value, provider) {
  if (value === undefined || value === null || value === '') return '';
  const id = typeof value === 'string' ? value.trim() : '';
  if (id && id === provider?.model) return '';
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const entry = id ? models.find((model) => model?.id === id) : null;
  if (entry && entry.chat !== false && entry.available !== false) return entry.id;
  const name = entry?.displayName || entry?.id || 'That model';
  throw Object.assign(new Error(`${name} cannot answer right now. Pick another model.`), { code: 'REPLY_MODEL' });
}

module.exports = { replyModel };
