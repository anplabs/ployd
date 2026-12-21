import test from 'node:test';
import assert from 'node:assert';
import os from 'os';
import path from 'path';
import fs from 'fs';

// Keep the store's on-disk writes out of the repo. Set BEFORE any server module is required.
process.env.PLOYD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-test-'));

import * as voice from '../server/voice';

// A WAV header plus a little silence, the shape the board posts.
function wav(samples = 1600): Buffer {
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + samples * 2, 4); b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(samples * 2, 40);
  return b;
}

// A stand-in for whisper-cli: prints its argv on stderr and a fixed transcript on stdout.
function fakeEngine(dir: string, stdout: string): string {
  const bin = path.join(dir, 'whisper-cli');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" > "${dir}/argv"\nprintf '%s' '${stdout}'\n`, { mode: 0o755 });
  return bin;
}

test('voice: language and model values are allowlisted', () => {
  assert.strictEqual(voice.sanitizeLanguage('pt'), 'pt');
  assert.strictEqual(voice.sanitizeLanguage('AUTO'), 'auto');
  assert.strictEqual(voice.sanitizeLanguage('-m /etc/passwd'), 'auto', 'no argv smuggling through -l');
  assert.strictEqual(voice.sanitizeLanguage(undefined), 'auto');
  assert.strictEqual(voice.sanitizeModel('base'), 'base');
  assert.strictEqual(voice.sanitizeModel('../../evil'), '');
});

test('voice: the transcript drops whisper\'s non-speech tags', () => {
  assert.strictEqual(voice.cleanTranscript('[BLANK_AUDIO]\n'), '');
  assert.strictEqual(voice.cleanTranscript(' Add a dark mode\n toggle to settings. \n[ Silence ]\n'), 'Add a dark mode toggle to settings.');
  assert.strictEqual(voice.cleanTranscript('(music) Fix the login bug'), 'Fix the login bug');
});

test('voice: only a RIFF/WAVE body is accepted', () => {
  assert.strictEqual(voice.isWav(wav()), true);
  assert.strictEqual(voice.isWav(Buffer.from('not audio at all, just some text bytes here..........')), false);
});

test('voice: a model download takes a catalog id, never a URL', () => {
  voice.setModelsDir(fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-models-')));
  const r = voice.startDownload('https://evil.example/x.bin', (() => { throw new Error('must not fetch'); }) as unknown as typeof fetch);
  assert.deepStrictEqual(r, { ok: false, status: 404, error: 'Unknown model' });
});

test('voice: a model is downloaded to a temp name and renamed when complete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-models-'));
  voice.setModelsDir(dir);
  let asked = '';
  const body = Buffer.from('ggml-model-bytes');
  const fakeFetch = (async (url: string) => {
    asked = url;
    return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
  }) as unknown as typeof fetch;
  assert.deepStrictEqual(voice.startDownload('tiny', fakeFetch), { ok: true });
  assert.strictEqual(voice.startDownload('base', fakeFetch).ok, false, 'one download at a time');
  for (let i = 0; i < 50 && !voice.status({}).download?.done; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(asked, `${voice.MODEL_URL}ggml-tiny.bin`, 'the fixed model URL');
  assert.deepStrictEqual(fs.readdirSync(dir), ['ggml-tiny.bin'], 'no .part file left behind');
  assert.strictEqual(voice.status({}).model, 'tiny', 'the installed model becomes the active one');
});

test('voice: transcribe runs the engine on a private temp file and cleans up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-voice-engine-'));
  const models = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-models-'));
  voice.setModelsDir(models);
  const prev = process.env.PLOYD_WHISPER_BIN;
  try {
    process.env.PLOYD_WHISPER_BIN = path.join(dir, 'missing');
    await assert.rejects(voice.transcribe(wav(), {}), /whisper\.cpp/, 'no engine: says how to install it');

    process.env.PLOYD_WHISPER_BIN = fakeEngine(dir, ' Refactor the store module.\n');
    await assert.rejects(voice.transcribe(wav(), {}), /speech model/, 'no model: says where to get one');

    fs.writeFileSync(path.join(models, 'ggml-base.bin'), 'x');
    await assert.rejects(voice.transcribe(Buffer.from('nope'), {}), /WAV/);
    const text = await voice.transcribe(wav(), { voiceLanguage: 'pt' });
    assert.strictEqual(text, 'Refactor the store module.');
    const argv = fs.readFileSync(path.join(dir, 'argv'), 'utf8');
    assert.match(argv, /-m .*ggml-base\.bin -f .*ployd-voice-.*audio\.wav -l pt /);
    const file = argv.match(/-f (\S+)/)![1];
    assert.strictEqual(fs.existsSync(file), false, 'the recording is deleted after the run');
  } finally {
    if (prev === undefined) delete process.env.PLOYD_WHISPER_BIN; else process.env.PLOYD_WHISPER_BIN = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('index: the voice routes are gated on the plugin and validate their settings', async () => {
  const store = require('../server/store');
  const index = require('../server/index');
  const { server, port } = await index.start(0);
  const base = `http://127.0.0.1:${port}`;
  const prevPlugins = store.db.settings.installedPlugins;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-voice-engine-'));
  const prevBin = process.env.PLOYD_WHISPER_BIN;
  const patch = (body: unknown) => fetch(`${base}/api/settings`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const transcribe = () => fetch(`${base}/api/voice/transcribe`, {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(wav()),
  });
  try {
    store.db.settings.installedPlugins = [];
    assert.strictEqual((await fetch(`${base}/api/voice`)).status, 400, 'gated on the plugin');
    assert.strictEqual((await transcribe()).status, 400, 'so is transcribing');

    store.db.settings.installedPlugins = ['voice'];
    const status = await (await fetch(`${base}/api/voice`)).json();
    assert.ok(Array.isArray(status.models) && status.models.length > 0, 'the model catalog is listed');
    assert.strictEqual((await fetch(`${base}/api/voice/models/nope/download`, { method: 'POST' })).status, 404);

    assert.strictEqual((await patch({ voiceLanguage: 'en; rm -rf' })).status, 400);
    assert.strictEqual((await patch({ voiceModel: '../x' })).status, 400);
    const saved = await (await patch({ voiceLanguage: 'pt', voiceModel: 'small' })).json();
    assert.strictEqual(saved.voiceLanguage, 'pt');
    assert.strictEqual(saved.voiceModel, 'small');

    process.env.PLOYD_WHISPER_BIN = fakeEngine(dir, 'Hello board');
    fs.mkdirSync(path.join(store.DATA_DIR, 'models'), { recursive: true });
    fs.writeFileSync(path.join(store.DATA_DIR, 'models', 'ggml-base.bin'), 'x');
    const res = await transcribe();
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { text: 'Hello board' }, 'falls back to the installed model');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    store.db.settings.installedPlugins = prevPlugins;
    if (prevBin === undefined) delete process.env.PLOYD_WHISPER_BIN; else process.env.PLOYD_WHISPER_BIN = prevBin;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
