import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { UI, t, UI_LANGS } from '../js/i18n.js';

import {
  normalizeAnswer, stripAccents, similarity, gradeAnswer, isExactIgnoringAccents,
} from '../js/normalize.js';
import {
  WINDOW, zeroHistory, getHistory, getScore, recordAttempt, overallMastery,
  comboWeight, pickWeighted, pickCombo, summarize, TASKS,
  loadProgress, saveProgress, resetProgress, PROGRESS_KEY, DEFAULT_SETTINGS, overrideLastAttempt,
} from '../js/scoring.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _map: m,
  };
}

test('normalisation ignores accents, case, punctuation and elision spacing', () => {
  assert.equal(stripAccents('Été, où ça ? Cœur'), 'Ete, ou ca ? Coeur');
  assert.equal(normalizeAnswer('  Je bois de l’eau froide. '), 'je bois de leau froide');
  assert.equal(normalizeAnswer("L'homme dont je te parle est ici !"), 'lhomme dont je te parle est ici');
  assert.ok(isExactIgnoringAccents('ete', 'été'));
  assert.ok(isExactIgnoringAccents('Je bois de l eau froide', "Je bois de l'eau froide."));
  assert.ok(isExactIgnoringAccents('peut etre', 'peut-être'));
  assert.ok(isExactIgnoringAccents("I'm drinking water", 'I am drinking water'));
});

test('binary grading: pass at >= threshold, otherwise fail (no borderline)', () => {
  assert.equal(gradeAnswer('Je bois de l eau froide', "Je bois de l'eau froide.").verdict, 'pass');
  assert.equal(gradeAnswer('je bois de leau froide', "Je bois de l'eau froide.").verdict, 'pass');
  assert.equal(gradeAnswer('Je bois une eau froide', "Je bois de l'eau froide.").verdict, 'pass'); // 4/5 words
  assert.equal(gradeAnswer('Je mange du pain', "Je bois de l'eau froide.").verdict, 'fail');
  assert.equal(gradeAnswer('', "Je bois de l'eau froide.").verdict, 'fail');
  // one-letter typo still passes
  assert.equal(gradeAnswer('Je bois de l eau frode', "Je bois de l'eau froide.").verdict, 'pass');
  assert.ok(similarity('bonjour', 'bonjour') === 1);

  // 3 of 5 words = 0.6 -> fail at the default 0.80 threshold (no manual override)
  const mid = gradeAnswer('Je bois de', "Je bois de l'eau froide.");
  assert.ok(mid.similarity >= 0.5 && mid.similarity < 0.8, `expected mid similarity, got ${mid.similarity}`);
  assert.equal(mid.verdict, 'fail');

  // threshold is configurable (settings)
  assert.equal(gradeAnswer('Je bois de', "Je bois de l'eau froide.", 0.6).verdict, 'pass');
  assert.equal(gradeAnswer('Je bois une eau froide', "Je bois de l'eau froide.", 0.95).verdict, 'fail');
  assert.equal(gradeAnswer('Je bois de l eau froide', "Je bois de l'eau froide.", 1).verdict, 'pass');
  assert.equal(gradeAnswer('Je bois de l eau froide', "Je bois de l'eau froide.", 0.5).verdict, 'pass');
  // invalid thresholds fall back to the default 0.80
  assert.equal(gradeAnswer('Je bois une eau froide', "Je bois de l'eau froide.", NaN).verdict, 'pass');
  assert.equal(gradeAnswer('Je bois une eau froide', "Je bois de l'eau froide.", 'nope').verdict, 'pass');
  assert.equal(gradeAnswer('Je bois de', "Je bois de l'eau froide.", 2).verdict, 'fail'); // clamped to 1
});

test('rolling score: 10-attempt pessimistic window', () => {
  const p = {};
  assert.deepEqual(getHistory(p, 's001', 'listen_translate'), zeroHistory());
  assert.equal(getScore(p, 's001', 'listen_translate'), 0);

  let r = recordAttempt(p, 's001', 'listen_translate', 0);
  assert.equal(r.score, 0);
  r = recordAttempt(p, 's001', 'listen_translate', 1);
  assert.equal(r.score, 1);
  assert.deepEqual(r.history.slice(-3), [0, 0, 1]);

  for (let i = 0; i < 9; i++) r = recordAttempt(p, 's001', 'listen_translate', 1);
  assert.equal(r.score, 10);
  assert.equal(r.p, 1);

  // one miss at 10 -> 9 (the oldest 1 is shifted out, 0 enters)
  r = recordAttempt(p, 's001', 'listen_translate', 0);
  assert.equal(r.score, 9);
  assert.equal(r.history.length, WINDOW);
  // the next right -> 9 as well (0 still inside the window)
  r = recordAttempt(p, 's001', 'listen_translate', 1);
  assert.equal(r.score, 9);
  // ten more rights -> back to 10
  for (let i = 0; i < 10; i++) r = recordAttempt(p, 's001', 'listen_translate', 1);
  assert.equal(r.score, 10);

  // coarser: 10 consecutive rights from scratch = 10
  const q = {};
  for (let i = 0; i < 10; i++) r = recordAttempt(q, 's002', 'read_speak', 1);
  assert.equal(r.score, 10);
  r = recordAttempt(q, 's002', 'read_speak', 0);
  assert.equal(r.score, 9);
});

test('tasks are independent per sentence and overall mastery is normalised', () => {
  const p = {};
  for (let i = 0; i < 10; i++) recordAttempt(p, 'a', 'listen_translate', 1);
  assert.equal(getScore(p, 'a', 'listen_translate'), 10);
  assert.equal(getScore(p, 'a', 'read_speak'), 0);
  const items = [{ id: 'a' }, { id: 'b' }];
  assert.equal(overallMastery(p, items), 10 / (2 * 2 * 10));
  assert.equal(overallMastery(p, []), 0);
});

test('weighting favours low scores and keeps every combo reachable', () => {
  assert.ok(comboWeight(0) > comboWeight(5));
  assert.ok(comboWeight(5) > comboWeight(10));
  assert.ok(comboWeight(10) > 0);
  assert.equal(comboWeight(10), 0.02);
  // deterministic draw
  assert.deepEqual(pickWeighted([{ id: 'x', weight: 1 }, { id: 'y', weight: 3 }], () => 0.1), { id: 'x', weight: 1 });
  assert.deepEqual(pickWeighted([{ id: 'x', weight: 1 }, { id: 'y', weight: 3 }], () => 0.9), { id: 'y', weight: 3 });

  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const p = {};
  for (let i = 0; i < 10; i++) recordAttempt(p, 'a', 'listen_translate', 1);
  // with a fixed rng that always lands in the first 10% of the wheel, 'a' should mostly lose to low-score combos
  let aPicked = 0;
  const rng = () => 0.5;
  for (let i = 0; i < 200; i++) {
    const c = pickCombo(p, items, { rng });
    if (c.id === 'a' && c.task === 'listen_translate') aPicked++;
  }
  assert.ok(aPicked < 100, `expected a to be picked less often, got ${aPicked}`);
  // excludeId respected when alternatives exist
  for (let i = 0; i < 20; i++) {
    const c = pickCombo(p, items, { excludeId: 'b', onlyTask: 'read_speak', rng: () => 0.42 });
    assert.notEqual(c.id, 'b');
    assert.equal(c.task, 'read_speak');
  }
});

test('summarize and persistence helpers', () => {
  const items = [{ id: 'a' }, { id: 'b' }];
  const p = {};
  for (let i = 0; i < 10; i++) recordAttempt(p, 'a', 'listen_translate', 1);
  recordAttempt(p, 'a', 'read_speak', 1);
  const s = summarize(p, items);
  assert.equal(s.mastered, 1);
  assert.equal(s.learning, 1);
  assert.equal(s.untouched, 2);
  assert.equal(s.maxScore, 40);
  assert.equal(s.mastery, 11 / 40);
  assert.equal(s.perTask.listen_translate, 10);
  assert.equal(s.perTask.read_speak, 1);

  const st = memoryStorage();
  assert.deepEqual(loadProgress(st), {});
  assert.equal(saveProgress(p, st), true);
  assert.deepEqual(loadProgress(st), p);
  assert.ok(st._map.has(PROGRESS_KEY));
  resetProgress(st);
  assert.deepEqual(loadProgress(st), {});
  // corrupt data does not throw
  st.setItem(PROGRESS_KEY, '{oops');
  assert.deepEqual(loadProgress(st), {});
  assert.deepEqual(loadProgress(null), {});
});

test('task ids stay stable (used as localStorage keys)', () => {
  assert.deepEqual(TASKS, ['listen_translate', 'read_speak']);
});

test('default settings: quiet mode off, oral threshold 90 %, no legacy listen mode', () => {
  assert.equal(DEFAULT_SETTINGS.lang, null);
  assert.equal(DEFAULT_SETTINGS.frenchLocale, 'fr-CA');
  assert.equal(DEFAULT_SETTINGS.quiet, false);
  assert.equal(DEFAULT_SETTINGS.threshold, 0.9);
  assert.equal('listenMode' in DEFAULT_SETTINGS, false);
  assert.equal('oralFloor' in DEFAULT_SETTINGS, false);
  assert.equal('whisperModel' in DEFAULT_SETTINGS, false);
});

test('manual override flips the last recorded attempt without adding an attempt', () => {
  const p = {};
  recordAttempt(p, 's1', 'read_speak', 0);
  let r = overrideLastAttempt(p, 's1', 'read_speak', 1);
  assert.equal(r.score, 1);
  assert.equal(r.p, 0.1);
  assert.equal(r.history.length, WINDOW);
  assert.deepEqual(getHistory(p, 's1', 'read_speak').slice(-2), [0, 1]);
  // idempotent
  r = overrideLastAttempt(p, 's1', 'read_speak', 1);
  assert.equal(r.score, 1);
  // later attempts still roll normally
  for (let i = 0; i < 9; i++) r = recordAttempt(p, 's1', 'read_speak', 1);
  assert.equal(r.score, 10);
  r = recordAttempt(p, 's1', 'read_speak', 0);
  assert.equal(r.score, 9);
  r = overrideLastAttempt(p, 's1', 'read_speak', 1);
  assert.equal(r.score, 10);
  // other task untouched
  assert.equal(getScore(p, 's1', 'listen_translate'), 0);
  // works on an untouched combo (e.g. after a skip that recorded 0)
  const q = {};
  recordAttempt(q, 's2', 'listen_translate', 0);
  assert.equal(overrideLastAttempt(q, 's2', 'listen_translate', 1).score, 1);
});

test('i18n: fr/en dictionaries have identical keys, placeholders and cover every UI key used', () => {
  const frKeys = Object.keys(UI.fr).sort();
  const enKeys = Object.keys(UI.en).sort();
  assert.deepEqual(frKeys, enKeys);
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const used = new Set();
  for (const m of html.matchAll(/data-i18n(?:-html|-placeholder|-aria-label)?="([^"]+)"/g)) used.add(m[1]);
  for (const m of app.matchAll(/\bL\('([^']+)'/g)) used.add(m[1]);
  for (const m of app.matchAll(/\bL\(`([^`$]+)`/g)) used.add(m[1]);
  const missing = [...used].filter((k) => !(k in UI.fr) || !(k in UI.en));
  assert.deepEqual(missing, []);
  const placeholders = (str) => [...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of frKeys) assert.deepEqual(placeholders(UI.fr[k]), placeholders(UI.en[k]), `placeholder mismatch: ${k}`);
  assert.equal(t('en', 'mastery.meta', { mastered: 1, total: 2, learning: 3 }), '1 / 1 combos mastered · 3 in progress'.replace('1 / 1', '1 / 2'));
  assert.equal(t('fr', 'summary.points', { a: 1, b: 2 }), '1 / 2 points');
  assert.equal(t('en', 'score.line', { task: 'Dictation → EN', before: 0, after: 1, delta: '+1' }), 'Score Dictation → EN: 0/10 → 1/10 (+1)');
  assert.equal(t('fr', 'missing.key'), 'missing.key');
  assert.deepEqual(UI_LANGS, ['fr', 'en']);
  // every dictionary value is non-empty in both languages
  for (const k of frKeys) {
    assert.ok(UI.fr[k].trim().length > 0, `empty fr: ${k}`);
    assert.ok(UI.en[k].trim().length > 0, `empty en: ${k}`);
  }
});
