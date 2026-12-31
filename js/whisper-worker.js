// Transformers.js Whisper fallback, loaded from the Hugging Face / jsDelivr CDN.
// Model weights are cached by the browser (Cache Storage) — nothing is committed to this site.
const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';

let loaded = { key: null, pipe: null, device: null };

async function getPipeline(model, report) {
  if (loaded.key === model && loaded.pipe) return loaded;
  report({ type: 'status', status: 'loading', model });

  const { pipeline, env } = await import(TRANSFORMERS_URL);
  env.allowLocalModels = false;
  env.useBrowserCache = true;

  let device = 'wasm';
  let dtype = 'q8';
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) { device = 'webgpu'; dtype = 'fp16'; }
    } catch { /* WebGPU unavailable -> wasm */ }
  }

  const progress_callback = (p) => report({ type: 'progress', model, device, ...p });
  const attempt = (dev, dt) => pipeline('automatic-speech-recognition', model, {
    device: dev, dtype: dt, progress_callback,
  });

  try {
    const pipe = await attempt(device, dtype);
    loaded = { key: model, pipe, device };
    report({ type: 'status', status: 'ready', model, device });
    return loaded;
  } catch (err) {
    if (device === 'webgpu') {
      report({ type: 'status', status: 'fallback-wasm', model, message: String(err?.message || err) });
      const pipe = await attempt('wasm', 'q8');
      loaded = { key: model, pipe, device: 'wasm' };
      report({ type: 'status', status: 'ready', model, device: 'wasm' });
      return loaded;
    }
    throw err;
  }
}

self.addEventListener('message', async (event) => {
  const msg = event.data || {};
  if (msg.type === 'preload') {
    try {
      await getPipeline(msg.model, (m) => self.postMessage(m));
      self.postMessage({ type: 'preloaded', id: msg.id, model: msg.model });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
    return;
  }
  if (msg.type !== 'transcribe') return;

  const { id, audio, model, language } = msg;
  try {
    const { pipe, device } = await getPipeline(model, (m) => self.postMessage(m));
    self.postMessage({ type: 'status', id, status: 'transcribing', model, device });
    const output = await pipe(audio, { language: language || 'fr', task: 'transcribe' });
    const text = Array.isArray(output) ? output.map((o) => o.text || '').join(' ') : (output?.text || '');
    self.postMessage({ type: 'result', id, text: text.trim(), device });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: String(err?.message || err) });
  }
});
