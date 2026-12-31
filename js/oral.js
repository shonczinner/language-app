// Pure helpers for ground-truth oral scoring (used by the Whisper worker, the app,
// and Node unit tests). No DOM / no model code here.

/** Numerically stable softmax probability of `targetId` at one logit row. */
export function tokenProbability(logits, offset, vocabSize, targetId) {
  if (!logits || vocabSize <= 0 || targetId < 0 || targetId >= vocabSize) return 0;
  let max = -Infinity;
  for (let i = 0; i < vocabSize; i++) {
    const v = logits[offset + i];
    if (v > max) max = v;
  }
  if (!Number.isFinite(max)) return 0;
  let sum = 0;
  for (let i = 0; i < vocabSize; i++) sum += Math.exp(logits[offset + i] - max);
  const target = logits[offset + targetId];
  if (!Number.isFinite(target) || sum <= 0) return 0;
  return Math.exp(target - max) / sum;
}

/** Geometric mean of token probabilities (0..1); returns 0 on empty input. */
export function geometricMean(probs) {
  if (!probs || !probs.length) return 0;
  let logSum = 0;
  for (const p of probs) {
    if (!(p > 0)) return 0;
    logSum += Math.log(Math.min(1, p));
  }
  return Math.exp(logSum / probs.length);
}

/** Arithmetic mean of word confidences (0..1). */
export function meanConfidence(words) {
  if (!words || !words.length) return 0;
  return words.reduce((acc, w) => acc + w.confidence, 0) / words.length;
}

/**
 * Oral pass rule: average word confidence >= threshold AND every word >= floor.
 * Returns { score, min, pass }.
 */
export function judgeOral(words, threshold, floor) {
  if (!words || !words.length) return { score: 0, min: 0, pass: false };
  const score = meanConfidence(words);
  const min = Math.min(...words.map((w) => w.confidence));
  const pass = score >= threshold && words.every((w) => w.confidence >= floor);
  return { score, min, pass };
}

/** Trim punctuation around a display word ("froide." -> "froide"). */
export function displayWord(word) {
  return String(word || '').replace(/^[.,;:!?«»"“”()…]+|[.,;:!?«»"“”()…]+$/g, '');
}
