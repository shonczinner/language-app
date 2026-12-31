// Pessimistic 10-attempt rolling score per sentence x task.
//
// progress shape (stored in localStorage):
//   { "s001": { "listen_translate": [0,0,...10], "read_speak": [0,0,...10] }, ... }
// Each new result is pushed to the right and the oldest attempt falls off.
// score = sum(history)  (0..10), p = score / 10.

export const WINDOW = 10;
export const TASKS = ['listen_translate', 'read_speak'];
export const TASK_LABELS = {
  listen_translate: 'Dictée → EN',
  read_speak: 'Écris + oral',
};
export const PROGRESS_KEY = 'langapp.v1.progress';
export const SETTINGS_KEY = 'langapp.v1.settings';

export function zeroHistory() {
  return new Array(WINDOW).fill(0);
}

function cleanHistory(h) {
  if (!Array.isArray(h) || h.length !== WINDOW) return zeroHistory();
  return h.map((v) => (v ? 1 : 0));
}

/** History for one combo (never returns undefined). */
export function getHistory(progress, id, task) {
  return cleanHistory(progress?.[id]?.[task]);
}

export function getScore(progress, id, task) {
  return getHistory(progress, id, task).reduce((a, b) => a + b, 0);
}

/** Record one attempt (result 0 or 1). Returns { history, score, p }. */
export function recordAttempt(progress, id, task, result) {
  const history = getHistory(progress, id, task);
  history.push(result ? 1 : 0);
  history.shift();
  if (!progress[id]) progress[id] = {};
  progress[id][task] = history;
  const score = history.reduce((a, b) => a + b, 0);
  return { history, score, p: score / WINDOW };
}

/**
 * Manually override the most recent attempt of a combo (e.g. the user considers a
 * failed/skipped question was actually right). Flips the last slot of the window
 * instead of adding a new attempt, so the 10-attempt window does not grow.
 * Returns { history, score, p }.
 */
export function overrideLastAttempt(progress, id, task, result = 1) {
  const history = getHistory(progress, id, task);
  history[WINDOW - 1] = result ? 1 : 0;
  if (!progress[id]) progress[id] = {};
  progress[id][task] = history;
  const score = history.reduce((a, b) => a + b, 0);
  return { history, score, p: score / WINDOW };
}

/** Overall mastery in [0, 1] over every sentence x task combo. */
export function overallMastery(progress, items) {
  if (!items?.length) return 0;
  let total = 0;
  for (const item of items) {
    for (const task of TASKS) total += getScore(progress, item.id, task);
  }
  return total / (items.length * TASKS.length * WINDOW);
}

/** Sampling weight: lower scores dominate, but nothing is ever impossible. */
export function comboWeight(score) {
  const p = Math.max(0, Math.min(1, score / WINDOW));
  return (1 - p) * (1 - p) + 0.02;
}

export function pickWeighted(entries, rng = Math.random) {
  if (!entries.length) return null;
  const weights = entries.map((e) => e.weight);
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < entries.length; i++) {
    r -= entries[i].weight;
    if (r < 0) return entries[i];
  }
  return entries[entries.length - 1];
}

/**
 * Pick the next sentence x task combo, weighted by (1 - p)^2 + 0.02.
 * options.onlyTask can restrict to one task; options.excludeId avoids
 * repeating the sentence that was just shown when another one exists.
 */
export function pickCombo(progress, items, { onlyTask = null, excludeId = null, rng = Math.random } = {}) {
  if (!items?.length) return null;
  const tasks = onlyTask ? [onlyTask] : TASKS;
  const build = (skipId) => {
    const out = [];
    for (const item of items) {
      if (skipId && item.id === skipId) continue;
      for (const task of tasks) {
        const score = getScore(progress, item.id, task);
        out.push({ id: item.id, task, score, weight: comboWeight(score) });
      }
    }
    return out;
  };
  let entries = build(excludeId);
  if (!entries.length) entries = build(null);
  const chosen = pickWeighted(entries, rng);
  return chosen ? { id: chosen.id, task: chosen.task } : null;
}

/** Summary counts used by the progress panel. */
export function summarize(progress, items) {
  let mastered = 0, learning = 0, untouched = 0, totalScore = 0;
  const perTask = Object.fromEntries(TASKS.map((t) => [t, 0]));
  for (const item of items) {
    for (const task of TASKS) {
      const h = getHistory(progress, item.id, task);
      const s = h.reduce((a, b) => a + b, 0);
      totalScore += s;
      perTask[task] += s;
      if (s === WINDOW) mastered++;
      else if (s > 0 || h.some((v) => v === 1)) learning++;
      else untouched++;
    }
  }
  return {
    mastered, learning, untouched,
    totalScore, maxScore: items.length * TASKS.length * WINDOW,
    mastery: items.length ? totalScore / (items.length * TASKS.length * WINDOW) : 0,
    perTask,
  };
}

// ---------------------------------------------------------------------------
// Persistence helpers (safe when localStorage is unavailable / quota / private)
// ---------------------------------------------------------------------------
function storageOrDefault(storage) {
  if (storage) return storage;
  try { return globalThis.localStorage; } catch { return null; }
}

export function loadProgress(storage) {
  const s = storageOrDefault(storage);
  if (!s) return {};
  try {
    const raw = s.getItem(PROGRESS_KEY);
    const data = raw ? JSON.parse(raw) : {};
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function saveProgress(progress, storage) {
  const s = storageOrDefault(storage);
  if (!s) return false;
  try { s.setItem(PROGRESS_KEY, JSON.stringify(progress)); return true; } catch { return false; }
}

export function resetProgress(storage) {
  const s = storageOrDefault(storage);
  try { s?.removeItem(PROGRESS_KEY); } catch { /* ignore */ }
}

export const DEFAULT_SETTINGS = {
  lang: null,                // 'fr' | 'en' — detected from the browser on first load
  frenchLocale: 'fr-CA',     // 'fr-CA' (Quebec, default) | 'fr-FR' (France) — TTS + speech recognition
  quiet: false,              // silent mode: TTS and STT disabled (reading/writing only)
  autoPlay: true,
  slow: false,
  threshold: 0.9,            // oral: minimum transcript similarity (0.5..1.0)
};

export function loadSettings(storage) {
  const s = storageOrDefault(storage);
  try {
    const raw = s?.getItem(SETTINGS_KEY);
    return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings, storage) {
  const s = storageOrDefault(storage);
  try { s?.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}
