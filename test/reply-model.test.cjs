'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { replyModel } = require('../lib/reply-model.cjs');

const provider = {
  kind: 'scalemax', model: 'a',
  models: [{ id: 'a', chat: true }, { id: 'b', displayName: 'Model B' }, { id: 'pics', displayName: 'Pictures', chat: false }, { id: 'off', displayName: 'Model Off', available: false }],
};

test('one answer from another model: only one the provider offers for chat', () => {
  for (const none of [undefined, null, '', 'a']) assert.equal(replyModel(none, provider), '');
  assert.equal(replyModel('b', provider), 'b');
  assert.throws(() => replyModel('off', provider), { code: 'REPLY_MODEL', message: 'Model Off cannot answer right now. Pick another model.' });
  for (const bad of ['pics', 'unknown', 'B', 7, {}, ['b'], '__proto__']) assert.throws(() => replyModel(bad, provider), { code: 'REPLY_MODEL' }, String(bad));
  // Without a list there is nothing to choose from.
  assert.throws(() => replyModel('b', { model: 'a' }), { code: 'REPLY_MODEL' });
  assert.throws(() => replyModel('b', null), { code: 'REPLY_MODEL' });
});
