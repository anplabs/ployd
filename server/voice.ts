/*
 * Voice input: speech-to-text on this machine, for the task composers' mic button.
 *
 * The board records the microphone and sends a 16 kHz mono WAV. This module
 * writes it to a private temp file, runs whisper.cpp (`whisper-cli`) on it, and
 * returns the text. The audio and the text never leave the machine (invariant
 * #4). This is why the browser's Web Speech API is not used: Chrome sends the
 * audio to Google, and Electron has no speech service at all.
 *
 * Two things must be on this machine:
 *   - the engine: whisper.cpp's CLI (`brew install whisper-cpp`), found on PATH,
 *     in the Homebrew folders, or at $PLOYD_WHISPER_BIN;
 *   - a model: a ggml `.bin` file in PLOYD_DATA_DIR/models. The Settings card
 *     can download one of the files in MODELS from the whisper.cpp model page on
 *     Hugging Face. That download is the only network call here, and it sends
 *     nothing about the user or their tasks.
 *
 * The engine is run with execFile and a fixed argv. The only request values in
 * it are the temp file path (made here) and a language code checked against
 * LANGUAGE_RE.
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as WebReadableStream } from 'stream/web';

interface VoiceModel {
  id: string;
  file: string;
  label: string;
  sizeMb: number;
}

// The models the Settings card offers to download, best default first. All are
// multilingual except base.en. The URLs are fixed: a request names an id, never a URL.
const MODELS: VoiceModel[] = [
  { id: 'base', file: 'ggml-base.bin', label: 'Base, multilingual', sizeMb: 142 },
  { id: 'small', file: 'ggml-small.bin', label: 'Small, multilingual (more accurate, slower)', sizeMb: 466 },
  { id: 'large-v3-turbo-q5_0', file: 'ggml-large-v3-turbo-q5_0.bin', label: 'Large v3 Turbo, multilingual (best, needs a fast machine)', sizeMb: 547 },
  { id: 'base.en', file: 'ggml-base.en.bin', label: 'Base, English only', sizeMb: 142 },
  { id: 'tiny', file: 'ggml-tiny.bin', label: 'Tiny, multilingual (fastest, least accurate)', sizeMb: 75 },
];
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';

// 'auto' or an ISO 639-1/639-3 code, which is what whisper's `-l` takes.
const LANGUAGE_RE = /^(auto|[a-z]{2,3})$/;
// A recording is capped at 5 minutes in the board; 16 kHz * 2 bytes * 300 s is
// about 9.6 MB, so this leaves room without accepting anything huge.
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 3 * 60 * 1000;

const ENGINE_NAMES = ['whisper-cli', 'whisper-cpp'];
const ENGINE_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

let modelsDir = '';
function setModelsDir(dir: string): void { modelsDir = dir; }
function getModelsDir(): string {
  if (!modelsDir) throw new Error('voice: models dir not set');
  return modelsDir;
}

function isExecutable(file: string): boolean {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

// The whisper.cpp CLI, or null. Not cached: installing it while Ployd runs
// should work without a restart, and the lookup is a few stat calls.
function findEngine(): string | null {
  const pinned = process.env.PLOYD_WHISPER_BIN;
  if (pinned) return isExecutable(pinned) ? pinned : null;
  const exts = process.platform === 'win32' ? ['.exe', ''] : [''];
  const dirs = [...(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...ENGINE_DIRS];
  for (const name of ENGINE_NAMES) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const file = path.join(dir, name + ext);
        if (isExecutable(file)) return file;
      }
    }
  }
  return null;
}

function modelById(id: unknown): VoiceModel | undefined {
  return MODELS.find((m) => m.id === id);
}

function modelPath(m: VoiceModel): string {
  return path.join(getModelsDir(), m.file);
}

function modelInstalled(m: VoiceModel): boolean {
  try { return fs.statSync(modelPath(m)).isFile(); } catch { return false; }
}

// The model a transcription uses: the chosen one if it is on disk, else the
// first installed one in catalog order. Null when there is none.
function activeModel(chosen: string): VoiceModel | null {
  const pick = modelById(chosen);
  if (pick && modelInstalled(pick)) return pick;
  return MODELS.find(modelInstalled) || null;
}

function sanitizeLanguage(value: unknown): string {
  const v = String(value || '').trim().toLowerCase();
  return LANGUAGE_RE.test(v) ? v : 'auto';
}

function sanitizeModel(value: unknown): string {
  return modelById(value) ? String(value) : '';
}

// ---------- model download ----------

interface DownloadState {
  id: string;
  received: number;
  total: number;
  error: string | null;
  done: boolean;
}
let download: DownloadState | null = null;

function downloadStatus(): DownloadState | null {
  return download ? { ...download } : null;
}

// Starts a download in the background and returns at once; the board polls
// status() for progress. One at a time. The file is written to a temp name in
// the same folder and renamed when complete, so a cut download never looks
// like a model.
function startDownload(id: string, fetchImpl: typeof fetch = fetch): { ok: true } | { ok: false; status: number; error: string } {
  const m = modelById(id);
  if (!m) return { ok: false, status: 404, error: 'Unknown model' };
  if (download && !download.done && !download.error) {
    return { ok: false, status: 409, error: 'A model is already downloading' };
  }
  if (modelInstalled(m)) return { ok: false, status: 409, error: 'That model is already installed' };
  const state: DownloadState = { id: m.id, received: 0, total: m.sizeMb * 1024 * 1024, error: null, done: false };
  download = state;
  const dir = getModelsDir();
  const tmp = path.join(dir, `.${m.file}.${process.pid}.part`);
  (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const res = await fetchImpl(MODEL_URL + m.file, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > 0) state.total = len;
    const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
    body.on('data', (chunk: Buffer) => { state.received += chunk.length; });
    await pipeline(body, fs.createWriteStream(tmp, { mode: 0o644 }));
    if (Number.isFinite(len) && len > 0 && state.received !== len) throw new Error('Download was cut off');
    fs.renameSync(tmp, modelPath(m));
    state.done = true;
  })().catch((e: Error) => {
    state.error = e.message || 'Download failed';
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
  });
  return { ok: true };
}

// ---------- status ----------

function status(settings: { voiceModel?: string; voiceLanguage?: string }) {
  const engine = findEngine();
  const model = activeModel(settings.voiceModel || '');
  return {
    engine,
    model: model ? model.id : null,
    ready: !!(engine && model),
    language: sanitizeLanguage(settings.voiceLanguage),
    models: MODELS.map((m) => ({ id: m.id, label: m.label, sizeMb: m.sizeMb, installed: modelInstalled(m) })),
    download: downloadStatus(),
    platform: process.platform,
  };
}

// ---------- transcription ----------

// A minimal check that the body is the WAV the board makes: RIFF/WAVE, PCM.
// whisper-cli would reject anything else anyway, but this gives a clear 400.
function isWav(buf: Buffer): boolean {
  return buf.length > 44
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE';
}

// whisper marks non-speech as [BLANK_AUDIO], (music), [ Silence ] and so on.
// Drop those so a silent recording gives an empty string, not a tag.
function cleanTranscript(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\[[^\]]*\]|\((?:music|silence|applause|laughter|noise|inaudible)[^)]*\)/gi, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

let busy = false;
function isBusy(): boolean { return busy; }

type ExecFn = (file: string, args: string[], opts: { timeout: number; maxBuffer: number }, cb: (err: Error | null, stdout: string, stderr: string) => void) => unknown;

class VoiceError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function transcribe(
  audio: Buffer,
  settings: { voiceModel?: string; voiceLanguage?: string },
  exec: ExecFn = execFile as unknown as ExecFn,
): Promise<string> {
  if (!audio.length) throw new VoiceError(400, 'Empty recording');
  if (audio.length > MAX_AUDIO_BYTES) throw new VoiceError(413, 'Recording is too long');
  if (!isWav(audio)) throw new VoiceError(400, 'Expected a WAV recording');
  const engine = findEngine();
  if (!engine) throw new VoiceError(409, 'Voice input needs whisper.cpp. Install it with `brew install whisper-cpp`.');
  const model = activeModel(settings.voiceModel || '');
  if (!model) throw new VoiceError(409, 'Voice input needs a speech model. Download one in Settings → Plugins → Voice Input.');
  if (busy) throw new VoiceError(409, 'Another recording is being transcribed');

  busy = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-voice-'));
  const file = path.join(dir, 'audio.wav');
  try {
    fs.writeFileSync(file, audio, { mode: 0o600 });
    const threads = String(Math.max(1, Math.min(8, os.cpus().length - 1)));
    const args = ['-m', modelPath(model), '-f', file, '-l', sanitizeLanguage(settings.voiceLanguage), '-t', threads, '-nt', '-np'];
    const stdout = await new Promise<string>((resolve, reject) => {
      exec(engine, args, { timeout: TRANSCRIBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (e, out, errOut) => {
        if (e) {
          const detail = String(errOut || '').trim().split('\n').filter(Boolean).pop();
          reject(new VoiceError(500, `Transcription failed${detail ? `: ${detail.slice(0, 200)}` : ''}`));
        } else resolve(String(out || ''));
      });
    });
    return cleanTranscript(stdout);
  } finally {
    busy = false;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export {
  MODELS, MODEL_URL, VoiceError, activeModel, cleanTranscript, findEngine, isBusy, isWav, sanitizeLanguage,
  sanitizeModel, setModelsDir, startDownload, status, transcribe,
};
