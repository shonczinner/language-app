// Two-tier speech-to-text router.
//   Tier 1 (0 MB): browser SpeechRecognition / webkitSpeechRecognition.
//   Tier 2 (fallback / offline): Transformers.js Whisper in a Web Worker,
//           weights streamed from the Hugging Face CDN and cached by the browser.

export class STTError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'STTError';
    this.code = code;
  }
}

export function browserSTTSupported() {
  return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

/** Errors where retrying with Whisper makes sense. */
export function shouldFallbackToWhisper(err) {
  return !!err && ['unsupported', 'network', 'service-not-allowed', 'language-not-supported', 'start-failed', 'audio-capture'].includes(err.code);
}

/** Tier 1: browser SpeechRecognition, wrapped in a Promise. */
export function listenBrowser({ lang = 'fr-FR', timeoutMs = 10000, onInterim, onState } = {}) {
  return new Promise((resolve, reject) => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { reject(new STTError('unsupported', 'SpeechRecognition is not supported by this browser.')); return; }

    let rec;
    try { rec = new SR(); } catch (e) { reject(new STTError('unsupported', String(e?.message || e))); return; }
    rec.lang = lang;
    rec.interimResults = true;
    rec.maxAlternatives = 5;
    rec.continuous = false;

    let finalText = '';
    let interimText = '';
    let alternatives = [];
    let settled = false;

    const finish = (err, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { rec.onresult = rec.onerror = rec.onend = null; rec.stop(); } catch { /* ignore */ }
      if (err) reject(err);
      else {
        const resolvedText = (text ?? finalText).trim();
        if (!alternatives.length && resolvedText) alternatives = [{ transcript: resolvedText, confidence: null }];
        resolve({ text: resolvedText, alternatives, engine: 'browser' });
      }
    };

    const timer = setTimeout(() => {
      if (finalText || interimText) finish(null, finalText || interimText);
      else finish(new STTError('no-speech', 'No speech detected.'));
    }, timeoutMs);

    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) {
          finalText += res[0].transcript;
          // Keep every alternative: the app grades the best one against the expected sentence.
          for (let k = 0; k < res.length; k++) {
            const alt = res[k];
            alternatives.push({
              transcript: String(alt.transcript || '').trim(),
              confidence: typeof alt.confidence === 'number' && alt.confidence > 0 ? alt.confidence : null,
            });
          }
        } else {
          interim += res[0].transcript;
        }
      }
      interimText = interim;
      try { onInterim?.((finalText + interim).trim()); } catch { /* ignore */ }
    };
    rec.onerror = (e) => {
      const code = e?.error || 'unknown';
      finish(new STTError(code, `SpeechRecognition error: ${code}`));
    };
    rec.onend = () => {
      if (settled) return;
      const text = (finalText || interimText).trim();
      if (text) finish(null, text);
      else finish(new STTError('no-speech', 'No speech detected.'));
    };

    try { onState?.('listening'); } catch { /* ignore */ }
    try { rec.start(); } catch (e) { finish(new STTError('start-failed', String(e?.message || e))); }
  });
}

/**
 * Record a short utterance with MediaRecorder. Returns { stop, result } where
 * result resolves to a Blob when recording stops (automatically at maxMs).
 */
export async function startRecording({ maxMs = 10000 } = {}) {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new STTError('unsupported', 'Audio recording is not supported by this browser.');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    const code = e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'not-allowed' : 'audio-capture';
    throw new STTError(code, e?.message || String(e));
  }
  const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  const mimeType = preferred.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } }) || '';
  let rec;
  try { rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); } catch { rec = new MediaRecorder(stream); }

  const chunks = [];
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  let stopped = false;
  const cleanup = () => { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } };
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onstop = () => { cleanup(); clearTimeout(timer); settle.resolve(new Blob(chunks, { type: rec.mimeType || mimeType || 'audio/webm' })); };
  rec.onerror = (e) => { cleanup(); clearTimeout(timer); settle.reject(new STTError('recorder', e?.error?.message || 'Recorder error')); };
  rec.start();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { if (rec.state !== 'inactive') rec.stop(); else rec.onstop?.(); } catch { /* ignore */ }
  };
  const timer = setTimeout(stop, maxMs);
  return { stop, result };
}

function decodeAudio(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = ctx.decodeAudioData(arrayBuffer, resolve, reject); } catch (e) { reject(e); return; }
    if (p && typeof p.then === 'function') p.then(resolve, reject);
  });
}

/** Decode a recorded Blob and resample it to 16 kHz mono Float32 (what Whisper expects). */
export async function blobTo16kMono(blob) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AC || !OAC) throw new STTError('unsupported', 'Web Audio API is not supported.');
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = new AC();
  let decoded;
  try { decoded = await decodeAudio(ctx, arrayBuffer.slice(0)); }
  finally { try { await ctx.close?.(); } catch { /* ignore */ } }
  const targetRate = 16000;
  const frames = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OAC(1, frames, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  const data = rendered.getChannelData(0);
  return new Float32Array(data); // copy out of the AudioBuffer view
}

/** Tier 2: worker client for Transformers.js Whisper. */
export class WhisperClient {
  constructor() {
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
  }

  onEvent(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(ev) { for (const fn of this.listeners) { try { fn(ev); } catch { /* ignore */ } } }

  _ensure() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./whisper-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._onMessage(e.data || {});
    this.worker.onerror = (e) => {
      const err = new STTError('whisper-worker', e?.message || 'Whisper worker failed to load (CDN blocked or offline?).');
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      try { this.worker?.terminate(); } catch { /* ignore */ }
      this.worker = null;
      this._emit({ type: 'error', error: err });
    };
  }

  _onMessage(msg) {
    if (msg.type === 'progress' || msg.type === 'status') { this._emit(msg); return; }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.type === 'error') p.reject(new STTError('whisper', msg.message || 'Whisper failed'));
    else p.resolve(msg);
  }

  _call(message) {
    this._ensure();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ ...message, id }); }
      catch (e) { this.pending.delete(id); reject(new STTError('whisper-worker', String(e?.message || e))); }
    });
  }

  preload(model) { return this._call({ type: 'preload', model }); }

  /**
   * Ground-truth oral scoring: the worker feeds the expected sentence to the
   * Whisper decoder and returns per-word probabilities from the model's logits.
   * Resolves to { words: [{word, confidence}], device, model }.
   */
  async score(audio, { model, text, language = 'fr' } = {}) {
    if (!model) throw new STTError('whisper', 'No Whisper model selected.');
    if (!text) throw new STTError('whisper', 'No expected text to score against.');
    const res = await this._call({ type: 'score', model, language, text, audio });
    return {
      words: Array.isArray(res.words) ? res.words : [],
      device: res.device || null,
      model: res.model || model,
    };
  }
}

/** Best-effort check whether the Transformers.js cache already holds a model. */
export async function whisperCacheStatus() {
  try {
    if (typeof caches === 'undefined') return 'unknown';
    const keys = await caches.keys();
    return keys.some((k) => /transformers/i.test(k)) ? 'cached' : 'empty';
  } catch {
    return 'unknown';
  }
}
