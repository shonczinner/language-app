// Transformers.js Whisper oral scorer, loaded from the jsDelivr / Hugging Face CDN.
// Model weights are cached by the browser (Cache Storage) — nothing is committed to this site.
//
// Ground-truth scoring (teacher forcing): instead of free transcription + string
// comparison, we feed the decoder the expected sentence and read the probability of
// each expected token given the audio. Sub-word tokens are merged into word
// confidences (geometric mean). Uses the known sentence to judge pronunciation.
import { tokenProbability, geometricMean, displayWord } from './oral.js';

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';
const PREFIX_TEXT = '<|startoftranscript|><|fr|><|transcribe|><|notimestamps|>';

let loaded = { key: null, model: null, processor: null, device: null, Tensor: null };

async function getModel(model, report) {
  if (loaded.key === model && loaded.model) return loaded;
  report({ type: 'status', status: 'loading', model });

  const tf = await import(TRANSFORMERS_URL);
  const { AutoProcessor, AutoModelForSpeechSeq2Seq, env, Tensor } = tf;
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
  const load = async (dev, dt) => {
    const processor = await AutoProcessor.from_pretrained(model, { progress_callback });
    const m = await AutoModelForSpeechSeq2Seq.from_pretrained(model, { device: dev, dtype: dt, progress_callback });
    return { processor, model: m, device: dev, Tensor };
  };

  try {
    const r = await load(device, dtype);
    loaded = { key: model, ...r };
    report({ type: 'status', status: 'ready', model, device });
    return loaded;
  } catch (err) {
    if (device === 'webgpu') {
      report({ type: 'status', status: 'fallback-wasm', model, message: String(err?.message || err) });
      const r = await load('wasm', 'q8');
      loaded = { key: model, ...r };
      report({ type: 'status', status: 'ready', model, device: 'wasm' });
      return loaded;
    }
    throw err;
  }
}

/**
 * Split the expected text into Whisper tokens and remember which token range
 * belongs to which word. Returns { ids, ranges } where ranges = [{word,start,end}].
 */
function tokenizeWithWordRanges(tokenizer, text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { ids: [], ranges: [] };
  const fullIds = tokenizer.encode(' ' + words.join(' '), { add_special_tokens: false });

  // Fast path: cumulative prefix encodings must be prefixes of the full encoding.
  const lens = [];
  let prev = 0;
  let ok = true;
  for (let i = 0; i < words.length; i++) {
    const ids = tokenizer.encode(' ' + words.slice(0, i + 1).join(' '), { add_special_tokens: false });
    if (ids.length < prev || ids.length > fullIds.length || !ids.every((v, k) => v === fullIds[k])) { ok = false; break; }
    lens.push(ids.length);
    prev = ids.length;
  }
  if (ok && prev === fullIds.length) {
    const ranges = [];
    let start = 0;
    for (let i = 0; i < words.length; i++) {
      const end = lens[i];
      if (end > start) ranges.push({ word: words[i], start, end });
      start = end;
    }
    return { ids: fullIds, ranges };
  }

  // Fallback: encode each word on its own and concatenate.
  const ids = [];
  const ranges = [];
  for (const w of words) {
    const wIds = tokenizer.encode(' ' + w, { add_special_tokens: false });
    if (!wIds.length) continue;
    const start = ids.length;
    ids.push(...wIds);
    ranges.push({ word: w, start, end: ids.length });
  }
  return { ids, ranges };
}

async function scoreAudio(msg, report) {
  const { model: m, processor, device, Tensor } = await getModel(msg.model, report);
  report({ type: 'status', id: msg.id, status: 'transcribing', model: msg.model, device });

  const inputs = await processor(msg.audio);
  const input_features = inputs.input_features;
  const tokenizer = processor.tokenizer;

  const prefixIds = tokenizer.encode(PREFIX_TEXT, { add_special_tokens: false });
  const { ids: expectedIds, ranges } = tokenizeWithWordRanges(tokenizer, msg.text);
  if (!expectedIds.length || !ranges.length) throw new Error('Empty expected text for oral scoring.');

  const decoderIds = [...prefixIds, ...expectedIds];
  const decoder_input_ids = new Tensor(
    'int64',
    BigInt64Array.from(decoderIds.map((v) => BigInt(v))),
    [1, decoderIds.length],
  );

  const out = await m({ input_features, decoder_input_ids });
  const logits = out.logits || out[Object.keys(out)[0]];
  if (!logits || !logits.dims || logits.dims.length !== 3) {
    throw new Error('Unexpected Whisper output: no [batch, seq, vocab] logits.');
  }
  const [, , vocab] = logits.dims;
  const data = logits.data;
  // logits[0, p] predicts token at position p+1, so the first expected token is
  // predicted by the last prefix position.
  const base = prefixIds.length - 1;
  if (base < 0 || base + expectedIds.length > logits.dims[1]) {
    throw new Error('Whisper logits shorter than the forced sequence.');
  }

  const tokenProbs = expectedIds.map((tid, j) => tokenProbability(data, (base + j) * vocab, vocab, tid));
  const words = ranges.map((r) => ({
    word: displayWord(r.word) || r.word,
    confidence: geometricMean(tokenProbs.slice(r.start, r.end)),
  }));

  return { words, device, model: msg.model };
}

self.addEventListener('message', async (event) => {
  const msg = event.data || {};
  const report = (m) => self.postMessage(m);

  if (msg.type === 'preload') {
    try {
      await getModel(msg.model, report);
      self.postMessage({ type: 'preloaded', id: msg.id, model: msg.model });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
    }
    return;
  }

  if (msg.type !== 'score') return;
  try {
    const result = await scoreAudio(msg, report);
    self.postMessage({ type: 'result', id: msg.id, ...result });
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
  }
});
