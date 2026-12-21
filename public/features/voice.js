/* Ployd — voice input. No build step: native ES module.
 *
 * The Voice Input plugin's board half: the mic button on the task composers
 * (New Task, Home, the drawer's follow-up box) and the plugin's Settings card.
 *
 * A click records the microphone with the Web Audio API, a second click stops.
 * The recording is turned into a 16 kHz mono WAV here and posted to
 * POST /api/voice/transcribe, where whisper.cpp turns it into text on this
 * machine (server/voice.ts). The text goes in at the caret. Escape cancels a
 * recording and throws it away. The browser's own speech recognition is not
 * used: in Chrome it sends the audio to Google.
 *
 * A button is tied to its textarea by `data-voice-for="<textarea id>"` in
 * index.html, so adding the mic to another composer is one line of markup.
 */
import { api, esc, toast } from '../core/api.js';
import { $, icon, state } from '../core/state.js';
import { saveSettings } from './settings-modal.js';
import { pluginInstalled } from './settings.js';

const TARGET_RATE = 16000; // what whisper.cpp expects
const MAX_SECONDS = 300; // matches the server's upload cap with room to spare

// The one recording in progress, or null. Only one mic is open at a time.
let rec = null;
let transcribing = false;

const buttons = () => document.querySelectorAll('[data-voice-for]');
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// Show the mic buttons only while the plugin is installed. Called from
// renderPluginState(), so installing or removing it needs no reload.
function renderVoiceButtons() {
  const on = pluginInstalled('voice');
  for (const btn of buttons()) btn.classList.toggle('hidden', !on);
  if (!on && rec) cancel();
}

function setButton(btn, mode, seconds = 0) {
  btn.classList.toggle('recording', mode === 'recording');
  btn.classList.toggle('busy', mode === 'busy');
  btn.setAttribute('aria-pressed', mode === 'recording' ? 'true' : 'false');
  btn.disabled = mode === 'busy';
  btn.querySelector('.voice-time').textContent = mode === 'recording' ? fmtTime(seconds) : '';
  btn.querySelector('.i').innerHTML = mode === 'busy' ? '<span class="spinner"></span>' : icon('mic');
  const label = mode === 'recording' ? 'Stop and transcribe (Esc cancels)'
    : mode === 'busy' ? 'Transcribing…' : 'Dictate (speech to text on this machine)';
  btn.title = label;
  btn.setAttribute('aria-label', mode === 'recording' ? 'Stop dictation' : 'Dictate');
}

// ---------- audio ----------

// Average the input down to 16 kHz. Averaging (not plain dropping of samples)
// is a cheap low-pass, enough for speech.
function downsample(samples, fromRate) {
  if (fromRate === TARGET_RATE) return samples;
  const ratio = fromRate / TARGET_RATE;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

// 16-bit PCM mono WAV.
function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function release(r) {
  clearInterval(r.timer);
  try { r.source.disconnect(); r.node.disconnect(); } catch (_) { /* already gone */ }
  for (const track of r.stream.getTracks()) track.stop();
  r.ctx.close().catch(() => {});
}

// ---------- recording ----------

async function start(btn) {
  const ta = document.getElementById(btn.dataset.voiceFor);
  if (!ta) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('The microphone is not available on this page. Browsers allow it only on http://127.0.0.1 / localhost or in the desktop app.');
    return;
  }
  // Ask the server first, so a missing engine or model is explained before
  // the OS microphone prompt shows up for nothing.
  let status;
  try { status = await api('GET', '/api/voice'); } catch (e) { toast(e.message); return; }
  if (!status.ready) {
    toast(status.engine
      ? 'Voice input needs a speech model. Download one in Settings → Plugins → Voice Input.'
      : 'Voice input needs whisper.cpp on this machine (brew install whisper-cpp). See Settings → Plugins → Voice Input.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    toast(e && e.name === 'NotAllowedError'
      ? 'Microphone access was denied. Allow it for Ployd in your system or browser settings.'
      : `Could not open the microphone: ${e && e.message ? e.message : e}`);
    return;
  }
  if (rec) { for (const t of stream.getTracks()) t.stop(); return; } // a second click raced us
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessorNode is deprecated but works everywhere and needs no
  // separate worklet file. Its output stays silent: nothing is played back.
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  node.onaudioprocess = (e) => { chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  source.connect(node);
  node.connect(ctx.destination);
  const startedAt = Date.now();
  rec = {
    btn, ta, stream, ctx, source, node, chunks, startedAt,
    // Where the text goes: the selection as it was when recording started,
    // since clicking the button moves focus off the textarea.
    selStart: ta.selectionStart ?? ta.value.length,
    selEnd: ta.selectionEnd ?? ta.value.length,
    timer: setInterval(() => {
      if (!rec) return;
      // The composer was closed (modal cancelled, drawer closed): drop it.
      if (!rec.btn.isConnected || rec.btn.offsetParent === null) { cancel(); return; }
      const s = (Date.now() - rec.startedAt) / 1000;
      setButton(rec.btn, 'recording', s);
      if (s >= MAX_SECONDS) { toast('Recordings stop after 5 minutes', 'info'); stop(); }
    }, 250),
  };
  setButton(btn, 'recording', 0);
}

function cancel() {
  if (!rec) return;
  const r = rec;
  rec = null;
  release(r);
  setButton(r.btn, 'idle');
}

async function stop() {
  if (!rec) return;
  const r = rec;
  rec = null;
  const rate = r.ctx.sampleRate;
  release(r);
  const length = r.chunks.reduce((n, c) => n + c.length, 0);
  if (length < rate * 0.3) { setButton(r.btn, 'idle'); return; } // a stray click, not speech
  const all = new Float32Array(length);
  let off = 0;
  for (const c of r.chunks) { all.set(c, off); off += c.length; }
  const wav = encodeWav(downsample(all, rate), TARGET_RATE);

  transcribing = true;
  setButton(r.btn, 'busy');
  try {
    const res = await fetch('/api/voice/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Transcription failed (${res.status})`);
    if (!data.text) toast('No speech was heard', 'info');
    else insertText(r.ta, data.text, r.selStart, r.selEnd);
  } catch (e) {
    toast(e.message);
  } finally {
    transcribing = false;
    setButton(r.btn, 'idle');
  }
}

// Put `text` in place of [start, end), with a space on either side when it
// would otherwise run into a word. An `input` event lets the composer's own
// listeners (the skill menu, autosize) see the change, as if it were typed.
function insertText(ta, text, start, end) {
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^\s/.test(after) ? ' ' : '';
  ta.value = before + lead + text + trail + after;
  const caret = (before + lead + text).length;
  if (ta.isConnected && ta.offsetParent !== null) ta.focus();
  ta.setSelectionRange(caret, caret);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

// ---------- Settings → Plugins → Voice Input ----------

const LANGUAGES = [
  ['auto', 'Detect automatically'], ['en', 'English'], ['pt', 'Portuguese'], ['es', 'Spanish'],
  ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['nl', 'Dutch'], ['pl', 'Polish'],
  ['ru', 'Russian'], ['uk', 'Ukrainian'], ['tr', 'Turkish'], ['ja', 'Japanese'], ['ko', 'Korean'],
  ['zh', 'Chinese'], ['hi', 'Hindi'], ['ar', 'Arabic'],
];

let pollTimer = null;

// The card's body. It starts as a placeholder because the status needs a
// round trip; refreshVoiceConfig fills it in.
function voiceConfigHtml() {
  queueMicrotask(refreshVoiceConfig);
  return '<div class="plugin-config voice-config" id="voice-config"><p class="addon-hint">Checking this machine…</p></div>';
}

async function refreshVoiceConfig() {
  const el = $('#voice-config');
  if (!el) return;
  clearTimeout(pollTimer);
  let s;
  try { s = await api('GET', '/api/voice'); } catch (e) {
    el.innerHTML = `<p class="addon-hint">${esc(e.message)}</p>`;
    return;
  }
  if (!$('#voice-config')) return;
  const dl = s.download && !s.download.done && !s.download.error ? s.download : null;
  const engine = s.engine
    ? `<p class="voice-line ok">${icon('check')} <span>whisper.cpp found at <code>${esc(s.engine)}</code></span></p>`
    : `<p class="voice-line warn">${icon('triangle-alert')} <span>whisper.cpp is not installed. ${s.platform === 'darwin'
      ? 'Run <code>brew install whisper-cpp</code>'
      : 'Install whisper.cpp so <code>whisper-cli</code> is on your PATH'}, then check again.</span>
        <button class="btn ghost voice-recheck">Check again</button></p>`;
  const rows = s.models.map((m) => {
    let action;
    if (m.installed) action = `<span class="voice-installed">${icon('check')} Installed</span>`;
    else if (dl && dl.id === m.id) {
      const pct = dl.total ? Math.min(100, Math.round((dl.received / dl.total) * 100)) : 0;
      action = `<span class="voice-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></span><span class="voice-pct">${pct}%</span>`;
    } else {
      action = `<button class="btn ghost voice-download" data-model="${esc(m.id)}"${dl ? ' disabled' : ''}>${icon('download')} ${m.sizeMb} MB</button>`;
    }
    return `<div class="voice-model"><span>${esc(m.label)}</span>${action}</div>`;
  }).join('');
  const failed = s.download && s.download.error
    ? `<p class="voice-line warn">${icon('triangle-alert')} <span>${esc(s.download.error)}</span></p>` : '';
  const installed = s.models.filter((m) => m.installed);
  const modelSelect = installed.length > 1 ? `
      <label>Model to use
        <select class="voice-model-select">
          <option value="">First installed</option>
          ${installed.map((m) => `<option value="${esc(m.id)}"${state.settings.voiceModel === m.id ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}
        </select>
      </label>` : '';
  const lang = state.settings.voiceLanguage || 'auto';
  el.innerHTML = `
      ${engine}
      <div class="voice-models">
        <div class="plugin-group-title">Speech models</div>
        ${rows}
        ${failed}
        <p class="addon-hint">Downloaded once from the whisper.cpp model page on Hugging Face and kept in Ployd's data folder. Your recordings are never uploaded.</p>
      </div>
      ${modelSelect}
      <label>Spoken language
        <select class="voice-language">
          ${LANGUAGES.map(([v, l]) => `<option value="${v}"${v === lang ? ' selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
      </label>
      <p class="voice-line ${s.ready ? 'ok' : ''}">${icon(s.ready ? 'check' : 'mic')} <span>${s.ready
        ? 'Ready. Click the mic in a task composer to dictate, click again to stop. Esc cancels.'
        : 'The mic button works once the engine and a model are here.'}</span></p>`;
  if (dl) pollTimer = setTimeout(refreshVoiceConfig, 1000);
}

// Load-time wiring. Called from app.js.
export function init() {
  for (const btn of buttons()) {
    btn.addEventListener('click', () => {
      if (transcribing) return;
      if (rec && rec.btn === btn) stop();
      else if (rec) { cancel(); start(btn); } else start(btn);
    });
  }
  // Capture phase, so Esc cancels the recording instead of closing the modal
  // or drawer the composer sits in.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !rec) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    cancel();
    toast('Dictation cancelled', 'info');
  }, true);

  $('#settings-plugins-body').addEventListener('click', async (e) => {
    if (e.target.closest('.voice-recheck')) { refreshVoiceConfig(); return; }
    const dlBtn = e.target.closest('.voice-download');
    if (!dlBtn) return;
    dlBtn.disabled = true;
    try { await api('POST', `/api/voice/models/${encodeURIComponent(dlBtn.dataset.model)}/download`); } catch (err) { toast(err.message); }
    refreshVoiceConfig();
  });
  $('#settings-plugins-body').addEventListener('change', async (e) => {
    if (e.target.closest('.voice-language')) await saveSettings({ voiceLanguage: e.target.value });
    else if (e.target.closest('.voice-model-select')) await saveSettings({ voiceModel: e.target.value });
    else return;
    refreshVoiceConfig();
  });
}

export { downsample, encodeWav, renderVoiceButtons, voiceConfigHtml };
