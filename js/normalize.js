// Answer normalisation + fuzzy comparison.
// Accents are ignored for grading ("ete" == "été"), punctuation/case/extra spaces too.
// The expected answer is always displayed WITH its proper accents.

const CONTRACTIONS = [
  [/\bi['’]m\b/gi, 'i am'],
  [/\bwe['’]re\b/gi, 'we are'],
  [/\byou['’]re\b/gi, 'you are'],
  [/\bthey['’]re\b/gi, 'they are'],
  [/\bi['’]ve\b/gi, 'i have'],
  [/\bi['’]ll\b/gi, 'i will'],
  [/\bi['’]d\b/gi, 'i would'],
  [/\bdon['’]t\b/gi, 'do not'],
  [/\bdoesn['’]t\b/gi, 'does not'],
  [/\bdidn['’]t\b/gi, 'did not'],
  [/\bcan['’]t\b/gi, 'cannot'],
  [/\bwon['’]t\b/gi, 'will not'],
  [/\bisn['’]t\b/gi, 'is not'],
  [/\baren['’]t\b/gi, 'are not'],
  [/\bwasn['’]t\b/gi, 'was not'],
  [/\bweren['’]t\b/gi, 'were not'],
  [/\bhaven['’]t\b/gi, 'have not'],
  [/\bhasn['’]t\b/gi, 'has not'],
  [/\bhadn['’]t\b/gi, 'had not'],
  [/\bwouldn['’]t\b/gi, 'would not'],
  [/\bcouldn['’]t\b/gi, 'could not'],
  [/\bshouldn['’]t\b/gi, 'should not'],
];

/** Remove diacritics and ligatures: "été" -> "ete", "cœur" -> "coeur". */
export function stripAccents(s) {
  return String(s)
    .replace(/œ/g, 'oe').replace(/Œ/g, 'OE')
    .replace(/æ/g, 'ae').replace(/Æ/g, 'AE')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Canonical form used for comparison:
 * lowercase, accents stripped, English contractions expanded,
 * apostrophes/hyphens/punctuation -> spaces, whitespace collapsed.
 */
export function normalizeAnswer(s) {
  let t = String(s ?? '').replace(/[’‘`]/g, "'");
  for (const [re, rep] of CONTRACTIONS) t = t.replace(re, rep);
  t = stripAccents(t).toLowerCase();
  t = t.replace(/[.,;:!?«»"“”()\[\]…]/g, ' ');
  t = t.replace(/['-]/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  // French elisions: "l eau" / "l'eau" / "leau" all become "leau".
  t = t.replace(/\b(l|d|j|m|t|s|n|c|qu) (?=[a-z])/g, '$1');
  return t;
}

export function tokenize(s) {
  const n = normalizeAnswer(s);
  return n ? n.split(' ') : [];
}

/** Character-level Levenshtein distance. */
export function charDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** Character similarity in [0, 1]. */
export function charSimilarity(a, b) {
  if (a === b) return 1;
  const max = Math.max(a.length, b.length);
  if (!max) return 1;
  return Math.max(0, 1 - charDistance(a, b) / max);
}

/**
 * Fuzzy word-level Levenshtein similarity in [0, 1].
 * Inserting/deleting a word costs 1; substituting a word costs its
 * (1 - character similarity), so a small typo is only a small penalty.
 */
export function similarity(user, expected) {
  const a = tokenize(user);
  const b = tokenize(expected);
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  const m = a.length, n = b.length;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const sub = prev[j - 1] + (1 - charSimilarity(a[i - 1], b[j - 1]));
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, sub);
    }
    [prev, cur] = [cur, prev];
  }
  const dist = prev[n];
  return Math.max(0, 1 - dist / Math.max(m, n));
}

export const DEFAULT_THRESHOLD = 0.8;

/**
 * Grade a typed/spoken answer against the expected text.
 * Binary: verdict is 'pass' when similarity >= threshold, otherwise 'fail'.
 * There is no borderline / manual-override state: it is either right or wrong.
 */
export function gradeAnswer(user, expected, threshold = DEFAULT_THRESHOLD) {
  if (!normalizeAnswer(user)) return { similarity: 0, verdict: 'fail' };
  const sim = similarity(user, expected);
  let t = Number(threshold);
  if (!Number.isFinite(t)) t = DEFAULT_THRESHOLD;
  t = Math.max(0, Math.min(1, t));
  return { similarity: sim, verdict: sim >= t ? 'pass' : 'fail' };
}

/** True when the only differences are missing/extra accents. */
export function isExactIgnoringAccents(user, expected) {
  return normalizeAnswer(user) === normalizeAnswer(expected);
}
