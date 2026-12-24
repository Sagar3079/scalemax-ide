const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createVoice, voiceChannels, speechRefusal, voiceSpeed, publicVoice, isAudio, MODEL, DEFAULT_VOICE, MAX_SPEAK_CHARS,
} = require('../lib/voice.cjs');

const mp3 = () => Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(64, 1)]);
const audio = (bytes = mp3(), status = 200, type = 'audio/mpeg') => new Response(bytes, { status, headers: { 'Content-Type': type } });
const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function setup({ info = { kind: 'scalemax', hasKey: true }, answer = () => audio(), ...options } = {}) {
  const sent = [];
  const clock = { now: 1000 };
  const voice = createVoice({
    provider: { get: () => info, mediaFetch: async (target, init) => { sent.push({ target, init }); return answer(target, init); } },
    now: () => clock.now,
    ...options,
  });
  return { voice, sent, clock };
}

test('an answer is read aloud with ScaleMax Voice, the chosen voice and speed, and comes back as sound', async () => {
  const { voice, sent } = setup();
  const result = await voice.speak({ id: 'v-abc123', text: '  Hello\u0007 there. ', voice: 'smv_0123456789', speed: 1.23 });
  assert.equal(result.mime, 'audio/mpeg');
  assert.ok(Buffer.isBuffer(result.audio) && result.audio.length > 4);
  const [{ target, init }] = sent;
  assert.equal(target, 'audio/speech');
  assert.equal(init.method, 'POST');
  assert.equal('Authorization' in init.headers, false, 'the key is added in lib/provider.cjs only');
  assert.deepEqual(JSON.parse(init.body), { model: MODEL, input: 'Hello there.', voice: 'smv_0123456789', speed: 1.25, response_format: 'mp3' });
  assert.equal(MODEL, 'scalemax-voice-1');
});

test('an unknown voice becomes the default voice, and speed stays inside what the gateway takes', async () => {
  const { voice, sent } = setup();
  await voice.speak({ id: 'v-abc123', text: 'Hi.', voice: 'alloy', speed: 9 });
  await voice.speak({ id: 'v-abc124', text: 'Hi.', voice: '../x', speed: 'fast' });
  assert.equal(JSON.parse(sent[0].init.body).voice, DEFAULT_VOICE);
  assert.equal(JSON.parse(sent[0].init.body).speed, 1.5);
  assert.equal(JSON.parse(sent[1].init.body).speed, 1);
  assert.equal(voiceSpeed(0.1), 0.6);
  assert.equal(voiceSpeed('0.92'), 0.9);
  assert.equal(voiceSpeed(Number.NaN), 1);
});

test('a voice that left the library is replaced by one that is there, once, and remembered', async () => {
  const library = { data: [{ voice_id: 'smv_aaaaaaaaaa', name: 'Asha', language: 'hi', gender: 'female' }, { voice_id: 'smv_bbbbbbbbbb', name: 'Ben', language: 'en', gender: 'male' }, { voice_id: 'smv_cccccccccc', name: 'Carol', language: 'en', gender: 'female' }] };
  const refused = () => json({ error: { message: 'That voice is not available. Choose another voice from the library.', code: 'invalid_request', param: 'voice' } }, 400);
  const answer = (target, init) => (target.startsWith('voice/voices') ? json(library) : JSON.parse(init.body).voice === 'smv_cccccccccc' ? audio() : refused());
  const { voice, sent } = setup({ answer });
  assert.equal((await voice.speak({ id: 'v-abc123', text: 'Hi.' })).mime, 'audio/mpeg');
  assert.deepEqual(sent.map(({ target, init }) => (init.body ? JSON.parse(init.body).voice : target)), [DEFAULT_VOICE, 'voice/voices?engine=scalemax&library=system', 'smv_cccccccccc']);
  // The next one goes straight to it, whoever was picked before; the settings name the same voice.
  await voice.speak({ id: 'v-abc124', text: 'Hi.' });
  assert.equal(sent.length, 4);
  assert.equal((await voice.voices()).standard, 'smv_cccccccccc');
  // Nothing else is there: the refusal is said, and nothing is asked for ever.
  const none = setup({ answer: (target) => (target.startsWith('voice/voices') ? json({ data: [] }) : refused()) });
  await assert.rejects(none.voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'VOICE_FAILED' });
  assert.equal(none.sent.length, 2);
  const stubborn = setup({ answer: (target) => (target.startsWith('voice/voices') ? json(library) : refused()) });
  await assert.rejects(stubborn.voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'VOICE_FAILED' });
  assert.equal(stubborn.sent.length, 3);
  // Any other refusal is not about the voice.
  const poor = setup({ answer: () => json({ error: { code: 'insufficient_voice_credits' } }, 402) });
  await assert.rejects(poor.voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'NO_CREDITS' });
  assert.equal(poor.sent.length, 1);
});

test('nothing is sent without a ScaleMax key, for odd ids, empty or too long text', async () => {
  for (const info of [{ kind: 'custom', hasKey: true }, { kind: 'scalemax', hasKey: false }, null]) {
    const { voice, sent } = setup({ info });
    await assert.rejects(voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'NO_KEY' });
    await assert.rejects(voice.voices(), { code: 'NO_KEY' });
    await assert.rejects(voice.preview('smv_0123456789'), { code: 'NO_KEY' });
    assert.equal(sent.length, 0);
  }
  const { voice, sent } = setup();
  for (const input of [null, {}, { id: 'x', text: 'Hi' }, { id: 'v-abc123', text: '   ' }, { id: 'v-abc123', text: 42 }]) {
    await assert.rejects(voice.speak(input), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(voice.speak({ id: 'v-abc123', text: 'a'.repeat(MAX_SPEAK_CHARS + 1) }), { code: 'TOO_LONG' });
  assert.equal(sent.length, 0);
});

test('out of characters, busy and refused keys are said plainly, never with the gateway\'s own words', async () => {
  assert.equal(speechRefusal(402, { code: 'insufficient_voice_credits' }).code, 'NO_CREDITS');
  assert.equal(speechRefusal(402).code, 'NO_CREDITS');
  assert.equal(speechRefusal(402, { code: 'spend_cap_reached' }).code, 'SPEND_LIMIT');
  assert.equal(speechRefusal(429, { code: 'voice_monthly_cap' }).code, 'MONTHLY_CAP');
  assert.equal(speechRefusal(429, { code: 'voice_free_quota_busy' }).code, 'NO_CREDITS');
  assert.equal(speechRefusal(503, { code: 'voice_busy' }).code, 'BUSY');
  assert.equal(speechRefusal(429, { code: 'voice_too_many_jobs' }).code, 'BUSY');
  assert.equal(speechRefusal(401).code, 'KEY_REFUSED');
  assert.equal(speechRefusal(504).code, 'TIMEOUT');
  const raw = 'upstream vendor x said no at https://internal.example';
  for (const status of [400, 401, 402, 403, 404, 413, 429, 500, 502, 503, 504]) {
    const { message } = speechRefusal(status, { message: raw, code: 'x' });
    assert.ok(message.length < 140 && !message.includes('vendor') && /\.$/.test(message), message);
  }
  const broke = setup({ answer: () => json({ error: { code: 'insufficient_voice_credits', message: raw } }, 402) });
  await assert.rejects(broke.voice.speak({ id: 'v-abc123', text: 'Hi.' }), (error) => error.code === 'NO_CREDITS' && /Add credit/.test(error.message));
  const notSound = setup({ answer: () => json({ ok: true }) });
  await assert.rejects(notSound.voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'VOICE_FAILED' });
  const moved = setup({ answer: () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example' } }) });
  await assert.rejects(moved.voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'VOICE_FAILED' });
  const offline = setup({ answer: () => { throw new TypeError('fetch failed: secret-host'); } });
  await assert.rejects(offline.voice.speak({ id: 'v-abc123', text: 'Hi.' }), (error) => error.code === 'OFFLINE' && !error.message.includes('secret-host'));
});

test('Stop cancels the request it names, and a long wait gives up', async () => {
  const never = () => new Promise(() => {});
  const { voice, sent } = setup({ answer: never });
  const pending = voice.speak({ id: 'v-abc123', text: 'Hi.' });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(voice.speak({ id: 'v-abc123', text: 'Again.' }), { code: 'INVALID_INPUT' }, 'the same id twice');
  assert.deepEqual(voice.cancel('v-other1'), { cancelled: false });
  assert.deepEqual(voice.cancel('v-abc123'), { cancelled: true });
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal(sent[0].init.signal.aborted, true);
  const slow = setup({ answer: never, answerMs: 5 });
  await assert.rejects(slow.voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'TIMEOUT' });
});

test('the voice list has ScaleMax voices only, with their language, and is kept for a few minutes', async () => {
  const list = {
    object: 'list',
    data: [
      { voice_id: 'smv_398fd146e4', name: 'Lauren', language: 'en', gender: 'female', description: 'Bright narrator', preview_url: 'https://x.example/p' },
      { voice_id: 'smv_02c6e320c0', name: 'Siya\n', language: 'hi', gender: 'female' },
      { voice_id: 'smv_398fd146e4', name: 'Again', language: 'en' },
      { voice_id: 'upstream-raw-id', name: 'Raw', language: 'en' },
      { voice_id: 'smv_1111111111', name: '', language: 'xx-YY' },
      null,
    ],
  };
  const { voice, sent, clock } = setup({ answer: () => json(list) });
  const { voices } = await voice.voices();
  assert.deepEqual(voices.map((item) => [item.id, item.name, item.language, item.languageLabel]), [
    ['smv_398fd146e4', 'Lauren', 'en', 'English'], ['smv_02c6e320c0', 'Siya', 'hi', 'Hindi'], ['smv_1111111111', 'Voice', '', ''],
  ]);
  assert.equal(sent[0].target, 'voice/voices?engine=scalemax&library=system');
  assert.equal(JSON.stringify(voices).includes('x.example'), false, 'no outside address reaches the window');
  await voice.voices();
  assert.equal(sent.length, 1, 'kept');
  clock.now += 11 * 60_000;
  await voice.voices();
  assert.equal(sent.length, 2, 'asked again later');
  await voice.voices({ fresh: true });
  assert.equal(sent.length, 3);
  const broken = setup({ answer: () => json('<html>', 500) });
  await assert.rejects(broken.voice.voices(), { code: 'LIST_FAILED' });
  assert.equal(publicVoice({ voice_id: 'smv_abcdefabcd', name: 'A', language: 'ta', gender: 'robot' }).gender, '');
});

test('a voice preview comes from the gateway\'s own address for that voice', async () => {
  const { voice, sent } = setup({ answer: () => audio(mp3(), 200, 'audio/mpeg') });
  const result = await voice.preview('smv_398fd146e4');
  assert.equal(sent[0].target, 'voice/voices/scalemax/smv_398fd146e4/preview');
  assert.equal(result.mime, 'audio/mpeg');
  for (const id of ['', 'smv_../../x', 'https://evil.example/a.mp3', null]) await assert.rejects(voice.preview(id), { code: 'INVALID_INPUT' });
  const missing = setup({ answer: () => json({ error: { code: 'not_found' } }, 404) });
  await assert.rejects(missing.voice.preview('smv_398fd146e4'), { code: 'PREVIEW_FAILED' });
});

test('sound is recognised by its first bytes', () => {
  assert.equal(isAudio(mp3()), true);
  assert.equal(isAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00])), true);
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0, 'latin1');
  wav.write('WAVEfmt ', 8, 'latin1');
  assert.equal(isAudio(wav), true);
  assert.equal(isAudio(Buffer.from('{"error":1}')), false);
  assert.equal(isAudio(null), false);
});

test('the window reaches voice through five channels', async () => {
  const { voice } = setup({ answer: () => json({ data: [] }) });
  const channels = voiceChannels(voice);
  assert.deepEqual(Object.keys(channels).sort(), ['voice:cancel', 'voice:preview', 'voice:speak', 'voice:status', 'voice:voices']);
  assert.deepEqual(await channels['voice:voices'](null, { fresh: 'yes' }), { voices: [], standard: '' });
  assert.deepEqual(await channels['voice:cancel'](null, 'v-nothing1'), { cancelled: false });
  assert.deepEqual(await channels['voice:status'](null, { fresh: 'yes' }), { available: false });
});

test('voice shows only where the gateway lists ScaleMax Voice as switched on', async () => {
  const models = (rows, status = 200) => json({ object: 'list', data: rows }, status);
  let answer = () => models([{ model_id: 'scalemax-transcribe-1', engine: 'scalemax' }, { model_id: MODEL, engine: 'scalemax' }]);
  let fingerprint = 'aaaa';
  const { voice, sent, clock } = setup({ answer: (...args) => answer(...args) });
  assert.deepEqual(await voice.status(), { available: true });
  assert.equal(sent[0].target, 'voice/models?engine=scalemax');
  assert.equal(sent[0].init.method, 'GET');
  await voice.status();
  assert.equal(sent.length, 1, 'kept');
  answer = () => models([]);
  assert.deepEqual(await voice.status({ fresh: true }), { available: false }, 'listed but switched off (before the cutover)');
  for (const [status, body] of [[400, { error: { message: "'engine' must be one of: a, b.", param: 'engine' } }], [404, { error: { code: 'not_found' } }], [401, {}], [403, {}]]) {
    answer = () => json(body, status);
    assert.deepEqual(await voice.status({ fresh: true }), { available: false }, `${status}: a gateway without it`);
  }
  answer = () => models([{ model_id: MODEL, engine: 'scalemax' }]);
  clock.now += 11 * 60_000;
  assert.deepEqual(await voice.status(), { available: true }, 'asked again after a while: it was switched on');
  for (const broken of [() => json('<html>', 502), () => { throw new TypeError('fetch failed'); }]) {
    answer = broken;
    await assert.rejects(voice.status({ fresh: true }), (error) => ['LIST_FAILED', 'OFFLINE'].includes(error.code), 'not known: the window asks later');
  }
  // Another key is asked for itself.
  const keyed = setup({ answer: () => models([{ model_id: MODEL }]) });
  keyed.voice = createVoice({
    provider: { get: () => ({ kind: 'scalemax', hasKey: true }), hubAccount: () => ({ available: true, fingerprint }), mediaFetch: async (target) => { keyed.sent.push({ target }); return models([{ model_id: MODEL }]); } },
    now: () => keyed.clock.now,
  });
  await keyed.voice.status();
  await keyed.voice.status();
  fingerprint = 'bbbb';
  await keyed.voice.status();
  assert.equal(keyed.sent.length, 2);
  const none = setup({ info: { kind: 'custom', hasKey: true } });
  await assert.rejects(none.voice.status(), { code: 'NO_KEY' });
  assert.equal(none.sent.length, 0);
});

test('a gateway that does not know ScaleMax Voice: the answer says so once, and voice hides until it does', async () => {
  const refusal = { error: { message: 'The selected voice model is not currently available.', type: 'not_found_error', code: 'model_not_found', param: 'model' } };
  assert.equal(speechRefusal(404, refusal.error).code, 'NOT_AVAILABLE');
  assert.equal(speechRefusal(400, { message: "'model' is required.", param: 'model' }).code, 'NOT_AVAILABLE');
  assert.equal(speechRefusal(404, { code: 'not_found' }).code, 'VOICE_FAILED');
  assert.doesNotMatch(speechRefusal(404, refusal.error).message, /currently available|model/i);
  const { voice, sent } = setup({ answer: () => json(refusal, 404) });
  await assert.rejects(voice.speak({ id: 'v-abc123', text: 'Hi.' }), { code: 'NOT_AVAILABLE' });
  assert.deepEqual(await voice.status(), { available: false });
  assert.equal(sent.length, 1, 'known from the answer, not asked again');
});
