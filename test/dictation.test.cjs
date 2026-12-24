const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDictation, dictationChannels, refusal, multipart, wavBytes, MAX_WAV_BYTES,
} = require('../lib/dictation.cjs');

const wav = (samples = 1600) => {
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF', 0, 'latin1');
  bytes.write('WAVEfmt ', 8, 'latin1');
  return new Uint8Array(bytes);
};
const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

function setup({ info = { kind: 'scalemax', hasKey: true }, answer = () => json({ text: 'hello' }), ...options } = {}) {
  const sent = [];
  const opened = [];
  const clock = { now: 1000 };
  const dictation = createDictation({
    provider: { get: () => info, mediaFetch: async (target, init) => { sent.push({ target, init }); return answer(init); } },
    openExternal: async (url) => { opened.push(url); },
    now: () => clock.now,
    ...options,
  });
  return { dictation, sent, opened, clock };
}

test('the microphone opens only for sound, only in the page itself, only right after the button', async () => {
  const { dictation, clock } = setup();
  const audio = { mediaTypes: ['audio'], isMainFrame: true };
  assert.equal(dictation.allows('media', audio), false, 'nobody pressed the button');
  await dictation.arm();
  assert.equal(dictation.allows('media', audio), true);
  assert.equal(dictation.allows('media', { mediaType: 'audio', isMainFrame: true }), true, 'a check names one type');
  for (const details of [
    { mediaTypes: ['video'], isMainFrame: true }, { mediaTypes: ['audio', 'video'], isMainFrame: true }, { mediaTypes: [], isMainFrame: true },
    { mediaType: 'video', isMainFrame: true }, { mediaType: 'unknown', isMainFrame: true }, { mediaTypes: ['audio'], isMainFrame: false }, {}, null, undefined,
  ]) assert.equal(dictation.allows('media', details), false, JSON.stringify(details));
  for (const permission of ['display-capture', 'geolocation', 'notifications', 'mediaKeySystem', '']) assert.equal(dictation.allows(permission, audio), false);
  clock.now += 10_001;
  assert.equal(dictation.allows('media', audio), false, 'a few seconds later it is off again');
});

test('a refused microphone and a missing key are said plainly, and leave the microphone off', async () => {
  const blocked = setup({ askMicrophone: async () => false });
  await assert.rejects(blocked.dictation.arm(), (error) => error.code === 'MIC_BLOCKED' && /settings/.test(error.message));
  assert.equal(blocked.dictation.allows('media', { mediaTypes: ['audio'], isMainFrame: true }), false);
  for (const info of [{ kind: 'custom', hasKey: true }, { kind: 'scalemax', hasKey: false }, null]) {
    const { dictation, sent } = setup({ info });
    await assert.rejects(dictation.arm(), { code: 'NO_KEY' });
    await assert.rejects(dictation.transcribe({ id: 'd-abcdef', audio: wav(), language: 'en' }), { code: 'NO_KEY' });
    assert.equal(sent.length, 0);
  }
});

test('a recording is sent as a form with the language, and its words come back on one line', async () => {
  const { dictation, sent } = setup({ answer: () => json('   {"text":"  Move the\\n button   up. "}') });
  assert.deepEqual(await dictation.transcribe({ id: 'd-abcdef', audio: wav(), language: 'hi' }), { text: 'Move the button up.' });
  const [{ target, init }] = sent;
  assert.equal(target, 'audio/transcriptions');
  assert.equal(init.method, 'POST');
  assert.equal('Authorization' in init.headers, false, 'the key is added in lib/provider.cjs only');
  const boundary = /boundary=(\w+)$/.exec(init.headers['Content-Type'])[1];
  const form = await new Response(init.body, { headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } }).formData();
  assert.equal(form.get('language'), 'hi');
  assert.equal(form.get('response_format'), 'json');
  assert.ok(form.get('model'));
  assert.equal(form.get('file').name, 'dictation.wav');
  assert.deepEqual(new Uint8Array(await form.get('file').arrayBuffer()), wav());
});

test('only a small WAV is sent, whatever the window hands over', async () => {
  const { dictation, sent } = setup();
  const big = Buffer.alloc(MAX_WAV_BYTES + 1);
  Buffer.from(wav(1)).copy(big);
  await assert.rejects(dictation.transcribe({ id: 'd-abcdef', audio: big, language: 'en' }), { code: 'TOO_LONG' });
  for (const input of [
    null, {}, { id: 'd-abcdef' }, { id: 'd-abcdef', audio: 'RIFF' }, { id: 'd-abcdef', audio: new Uint8Array(100) },
    { id: '../x', audio: wav() }, { id: 'd-abcdef', audio: wav(0) },
  ]) await assert.rejects(dictation.transcribe(input), { code: 'INVALID_AUDIO' });
  assert.equal(sent.length, 0);
  // An odd language is not passed on.
  await dictation.transcribe({ id: 'd-abcdef', audio: wav(), language: 'en\r\nx: y' });
  assert.match(sent[0].init.body.toString('latin1'), /name="language"\r\n\r\nen\r\n/);
  assert.ok(wavBytes(wav().buffer), 'an ArrayBuffer is as good');
});

test('refusals say what happened and what to do, also when they come inside a 200', async () => {
  assert.equal(refusal(402, { code: 'insufficient_voice_credits' }).code, 'NO_CREDITS');
  assert.equal(refusal(402, { code: 'spend_cap_reached' }).code, 'SPEND_LIMIT');
  assert.equal(refusal(200, { code: 'insufficient_voice_credits' }).code, 'NO_CREDITS');
  assert.equal(refusal(401).code, 'KEY_REFUSED');
  assert.equal(refusal(413).code, 'TOO_LONG');
  assert.equal(refusal(429).code, 'BUSY');
  assert.equal(refusal(504).code, 'TIMEOUT');
  const raw = 'upstream vendor x said no at https://internal.example';
  for (const status of [400, 401, 402, 403, 404, 413, 429, 500, 502, 503, 504]) {
    const { message } = refusal(status, { message: raw, code: 'x' });
    assert.ok(message.length < 140 && !message.includes('vendor') && /\.$/.test(message), message);
  }
  const inside = setup({ answer: () => json(`  ${JSON.stringify({ error: { message: raw, code: 'upstream_error' } })}`) });
  await assert.rejects(inside.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), (error) => error.code === 'DICTATION_FAILED' && !error.message.includes('vendor'));
  const odd = setup({ answer: () => json('<html>') });
  await assert.rejects(odd.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), { code: 'DICTATION_FAILED' });
  const moved = setup({ answer: () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example' } }) });
  await assert.rejects(moved.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), { code: 'DICTATION_FAILED' });
  assert.equal(moved.sent.length, 1, 'the recording follows no redirect');
  const offline = setup({ answer: () => { throw new TypeError('fetch failed: secret-host'); } });
  await assert.rejects(offline.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), (error) => error.code === 'OFFLINE' && !error.message.includes('secret-host'));
});

test('Cancel and a too long wait stop the request', async () => {
  const never = () => new Promise(() => {});
  const { dictation, sent } = setup({ answer: never });
  const pending = dictation.transcribe({ id: 'd-abcdef', audio: wav() });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(dictation.cancel('d-other1'), { cancelled: false });
  assert.deepEqual(dictation.cancel('d-abcdef'), { cancelled: true });
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal(sent[0].init.signal.aborted, true);
  assert.deepEqual(dictation.cancel('d-abcdef'), { cancelled: false });
  const slow = setup({ answer: never, answerMs: 5 });
  // The time limit's timer is the only thing alive here.
  await assert.rejects(slow.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), { code: 'TIMEOUT' });
});

test('the window can only ask for the two known places', async () => {
  const { dictation, opened } = setup({ platform: 'darwin' });
  const channels = dictationChannels(dictation);
  assert.deepEqual(await channels['dictation:open'](null, 'credits'), { opened: true });
  assert.deepEqual(await channels['dictation:open'](null, 'settings'), { opened: true });
  for (const place of ['https://evil.example', '', null, 'file:///etc/passwd', { toString: () => 'credits' }]) {
    assert.deepEqual(await channels['dictation:open'](null, place), { opened: false });
  }
  assert.deepEqual(opened, ['https://dashboard.scalemax.pro/voice/credits', 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']);
  assert.deepEqual(await setup({ platform: 'linux' }).dictation.open('settings'), { opened: false });
  assert.ok(multipart({ a: '1' }, Buffer.from('x'), 'b').toString().endsWith('\r\n--b--\r\n'));
});

test('words are written down by ScaleMax Transcribe, and by the older id where a gateway has not got it yet', async () => {
  const { MODEL, FALLBACK_MODEL, refusesModel } = require('../lib/dictation.cjs');
  assert.equal(MODEL, 'scalemax-transcribe-1');
  const form = async (init) => {
    const boundary = /boundary=(\w+)$/.exec(init.headers['Content-Type'])[1];
    return new Response(init.body, { headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } }).formData();
  };
  const plain = setup();
  await plain.dictation.transcribe({ id: 'd-abcdef', audio: wav() });
  assert.equal((await form(plain.sent[0].init)).get('model'), MODEL);
  assert.equal(plain.sent.length, 1);
  let calls = 0;
  const older = setup({
    answer: () => (calls++ === 0
      ? json({ error: { message: "Unknown 'model'. Accepted values: whisper-1.", param: 'model', code: 'invalid_request_error' } }, 400)
      : json({ text: 'hello again' })),
  });
  assert.deepEqual(await older.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), { text: 'hello again' });
  assert.equal(older.sent.length, 2);
  assert.equal((await form(older.sent[1].init)).get('model'), FALLBACK_MODEL);
  assert.deepEqual(new Uint8Array(await (await form(older.sent[1].init)).get('file').arrayBuffer()), wav(), 'the same recording');
  // Any other refusal is not sent again.
  const refused = setup({ answer: () => json({ error: { message: "'file' is empty.", param: 'file' } }, 400) });
  await assert.rejects(refused.dictation.transcribe({ id: 'd-abcdef', audio: wav() }), { code: 'DICTATION_FAILED' });
  assert.equal(refused.sent.length, 1);
  assert.equal(refusesModel(400, { param: 'model' }), true);
  assert.equal(refusesModel(400, { message: 'Unknown model.' }), true);
  assert.equal(refusesModel(402, { param: 'model' }), false);
  assert.equal(refusesModel(400, null), false);
});

test('out of transcription minutes or voice credits offers Top up', () => {
  const minutes = refusal(402, { code: 'insufficient_transcription_minutes' });
  assert.equal(minutes.code, 'NO_MINUTES');
  assert.match(minutes.message, /Add credit/);
  assert.match(refusal(402, { code: 'insufficient_voice_credits' }).message, /Add credit/);
});
