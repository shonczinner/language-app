import { TTS } from './tts.js';
import {
  WhisperClient, listenBrowser, browserSTTSupported, shouldFallbackToWhisper,
  startRecording, blobTo16kMono, whisperCacheStatus,
} from './stt.js';
import { gradeAnswer, normalizeAnswer } from './normalize.js';
import { judgeOral } from './oral.js';
import * as scoring from './scoring.js';

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => `${Math.round(x * 100)} %`;

const DEFAULT_SETTINGS = scoring.DEFAULT_SETTINGS;

const state = {
  items: [],
  byId: new Map(),
  progress: {},
  settings: { ...DEFAULT_SETTINGS },
  current: null,          // { item, task }
  comboKey: '',
  phase: 'loading',       // loading | error | answer | q1_translate | oral | result
  lastResult: null,
  lastScoreChange: null,
  q1: null,               // { dictationText }
  writtenText: '',
  oralInterim: '',
  oralError: null,
  browserFallback: false,
  listening: false,
  listenEngine: null,     // 'browser' | 'recorder' | null
  busy: false,
  recorder: null,
  hintShown: false,
  lastAutoPlayKey: '',
  oralRunId: 0,
  tab: 'practice',
  audioUnlocked: false,
  ttsPlaying: false,
  ttsIssueMsg: null,
  lastVoiceToast: '',
  whisper: { active: false, pct: 0, label: '', model: null },
};

const tts = new TTS();
const whisper = new WhisperClient();

// Cached element refs (static shell)
const el = {};

// ---------------------------------------------------------------------------
// Settings helpers / labels / HTML bits
// ---------------------------------------------------------------------------
function passThreshold() {
  const t = Number(state.settings.threshold);
  return Number.isFinite(t) && t >= 0.5 && t <= 1 ? t : DEFAULT_SETTINGS.threshold;
}
function oralFloor() {
  const f = Number(state.settings.oralFloor);
  return Number.isFinite(f) && f >= 0 && f <= 1 ? f : DEFAULT_SETTINGS.oralFloor;
}
function thresholdPctLabel() {
  return `${Math.round(passThreshold() * 100)} %`;
}
function floorPctLabel() {
  return `${Math.round(oralFloor() * 100)} %`;
}

/** Written grading is exact (after accent/case/punctuation/elision normalisation). */
function gradeWritten(user, expected) {
  return { pass: normalizeAnswer(user) === normalizeAnswer(expected) };
}

// Simple LCS word diff for written answers (marks wrong / missing words).
function markTokens(text, matchedSet, side) {
  const toks = String(text || '').trim().split(/\s+/).filter(Boolean);
  return toks.map((tok, i) => {
    const safe = esc(tok);
    if (matchedSet.has(i)) return safe;
    return `<mark class="${side === 'user' ? 'mark-wrong' : 'mark-miss'}">${safe}</mark>`;
  }).join(' ');
}
function writtenDiff(userText, expectedText) {
  const u = String(userText || '').trim().split(/\s+/).filter(Boolean);
  const e = String(expectedText || '').trim().split(/\s+/).filter(Boolean);
  const un = u.map((t) => normalizeAnswer(t));
  const en = e.map((t) => normalizeAnswer(t));
  const n = un.length, m = en.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = un[i] === en[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ui = new Set(), ei = new Set();
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (un[i] === en[j]) { ui.add(i); ei.add(j); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return {
    userHtml: markTokens(userText, ui, 'user'),
    expectedHtml: markTokens(expectedText, ei, 'expected'),
  };
}
function isQuiet() { return !!state.settings.quiet; }

function listenTaskLabel() {
  return isQuiet() ? 'Lis → EN' : 'Dictée → EN';
}
function readTaskLabel() {
  return isQuiet() ? 'Écris en FR' : 'Écris + oral';
}
function taskLabel(task) {
  return task === 'listen_translate' ? listenTaskLabel() : readTaskLabel();
}
function scoreBand(s) {
  if (s === 0) return 'zero';
  if (s === scoring.WINDOW) return 'max';
  if (s < 5) return 'low';
  if (s < 8) return 'mid';
  return 'high';
}
function badgeHTML(id, task, { current = false } = {}) {
  const s = scoring.getScore(state.progress, id, task);
  return `<span class="score-badge${current ? ' current' : ''}" data-band="${scoreBand(s)}" data-task="${task}" title="Score glissant sur 10 essais (${esc(task)})"><span class="dot"></span>${esc(taskLabel(task))} ${s}/10</span>`;
}
function shortModel(model) {
  return String(model || '').split('/').pop().replace('whisper-', '');
}
function firstWord(s) {
  return String(s).trim().split(/\s+/)[0] || '';
}
function clip(s, n = 180) {
  const t = String(s ?? '').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function toast(message, ms = 3200) {
  if (!el.toast) return;
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.toast.hidden = true; }, ms);
}

// ---------------------------------------------------------------------------
// Persistence + mastery
// ---------------------------------------------------------------------------
function persistProgress() { scoring.saveProgress(state.progress); }
function persistSettings() { scoring.saveSettings(state.settings); }

function updateMastery() {
  if (!state.items.length) return;
  const sum = scoring.summarize(state.progress, state.items);
  const p = Math.round(sum.mastery * 100);
  el.masteryPct.textContent = `${p} %`;
  el.masteryFill.style.width = `${p}%`;
  el.masteryBar.setAttribute('aria-valuenow', String(p));
  el.masteryMeta.textContent = `${sum.mastered} / ${sum.maxScore / scoring.WINDOW} combos maîtrisés · ${sum.learning} en cours`;
}

function recordResult(task, result) {
  const { item } = state.current;
  const before = scoring.getScore(state.progress, item.id, task);
  const rec = scoring.recordAttempt(state.progress, item.id, task, result);
  state.lastScoreChange = { task, before, after: rec.score, delta: rec.score - before };
  persistProgress();
  updateMastery();
  return rec;
}

// ---------------------------------------------------------------------------
// TTS UI
// ---------------------------------------------------------------------------
function voiceWarningText(st) {
  if (!st.supported) return 'Synthèse vocale non prise en charge par ce navigateur.';
  if (st.voice) return '';
  if (st.total === 0) {
    return 'Aucune voix française détectée (aucune voix du tout dans ce navigateur). La phrase française risque d’être lue avec la voix par défaut, souvent anglaise — c’est fréquent avec Firefox. Installe une voix française dans ton système, puis clique sur « Rafraîchir », ou utilise Chrome/Edge.';
  }
  return `Aucune voix française détectée (${st.total} voix disponible${st.total > 1 ? 's' : ''}, aucune en français). La phrase française va probablement être lue avec une voix anglaise. Installe une voix française dans ton système, puis clique sur « Rafraîchir ».`;
}

function ttsErrorText(error) {
  switch (error) {
    case 'language-unavailable': return '⚠️ Voix française indisponible dans ce navigateur (language-unavailable) : la lecture en français est impossible.';
    case 'voice-unavailable': return '⚠️ La voix française sélectionnée est indisponible (voice-unavailable).';
    case 'not-allowed': return '⚠️ Lecture audio bloquée par le navigateur : autorise l’audio puis réessaie.';
    case 'synthesis-unavailable': return '⚠️ Synthèse vocale indisponible dans ce navigateur.';
    case 'synthesis-failed': return '⚠️ La synthèse vocale a échoué.';
    case 'network': return '⚠️ Voix en ligne inaccessible (réseau).';
    case 'unsupported': return '⚠️ Synthèse vocale non prise en charge par ce navigateur.';
    default: return `⚠️ Échec de la lecture audio (${error || 'erreur inconnue'}).`;
  }
}

function updateTTSInfo() {
  if (!el.ttsInfo) return;
  const st = tts.status();
  if (!st.supported) {
    el.ttsInfo.textContent = 'Synthèse vocale non prise en charge par ce navigateur.';
    el.ttsInfo.dataset.warn = '1';
    return;
  }
  if (st.voice) {
    el.ttsInfo.textContent = `Voix française : ${st.voice} (${st.lang}) · ${st.frenchCount} voix FR sur ${st.total}.`;
    el.ttsInfo.dataset.warn = '';
  } else {
    el.ttsInfo.textContent = '⚠️ ' + voiceWarningText(st);
    el.ttsInfo.dataset.warn = '1';
  }
}

function setAudioStatus(text, cls = '') {
  const node = $('#audioStatus');
  if (!node) return;
  node.textContent = text;
  node.className = `audio-status ${cls}`;
}

function setVoiceWarning(text) {
  const node = $('#ttsWarning');
  if (!node) return;
  if (!text) { node.hidden = true; node.textContent = ''; return; }
  node.hidden = false;
  node.textContent = text;
}

function currentVoiceWarning() {
  return voiceWarningText(tts.status());
}

/** Idle audio status for a listening stage: shows the voice or a warning. */
function syncIdleAudioStatus() {
  if (isQuiet() || !state.current || state.current.task !== 'listen_translate') return;
  if (!['answer', 'q1_translate'].includes(state.phase) || state.ttsPlaying) return;
  const node = $('#audioStatus');
  if (!node) return;
  if (!tts.supported) {
    node.textContent = 'Synthèse vocale non prise en charge';
    node.className = 'audio-status warn';
    return;
  }
  const st = tts.status();
  if (!st.voice) {
    node.textContent = '⚠️ Pas de voix française détectée';
    node.className = 'audio-status warn';
    return;
  }
  node.textContent = `Prêt · voix : ${st.voice} (${st.lang})`;
  node.className = 'audio-status';
}

function handleTTSChange() {
  updateTTSInfo();
  if (!isQuiet() && state.current?.task === 'listen_translate' && !state.ttsIssueMsg) {
    setVoiceWarning(currentVoiceWarning());
  }
  syncIdleAudioStatus();
  syncIdleOralAudioStatus();
}

function showVoiceToast(msg) {
  if (state.lastVoiceToast === msg) return;
  state.lastVoiceToast = msg;
  toast(msg, 6500);
}

async function playCurrentAudio() {
  if (isQuiet()) return;
  if (!state.current || state.current.task !== 'listen_translate') return;
  if (!['answer', 'q1_translate'].includes(state.phase)) return;
  const item = state.current.item;
  const comboKey = state.comboKey;
  if (!tts.supported) {
    const msg = ttsErrorText('unsupported');
    state.ttsIssueMsg = msg;
    setAudioStatus(msg, 'warn');
    setVoiceWarning(msg);
    showVoiceToast(msg);
    return;
  }
  state.audioUnlocked = true;
  tts.refresh();
  // Firefox sometimes populates getVoices() only a moment after the first call.
  if (!tts.frVoice && tts.voices.length === 0) await tts.waitForVoices(700);
  if (!state.current || state.comboKey !== comboKey || state.current.task !== 'listen_translate') return;
  if (!['answer', 'q1_translate'].includes(state.phase)) return;

  const rate = state.settings.slow ? 0.75 : 1;
  const st = tts.status();
  state.ttsPlaying = true;
  if (!st.voice) {
    // Warn BEFORE speaking: silently reading French with an English voice is the bug.
    const before = currentVoiceWarning();
    state.ttsIssueMsg = before;
    setVoiceWarning(before);
    setAudioStatus('⚠️ Lecture sans voix française (voix par défaut, souvent anglaise)…', 'warn');
    showVoiceToast('⚠️ Aucune voix française : la phrase va probablement être lue avec une voix anglaise.');
  } else {
    state.ttsIssueMsg = null;
    setVoiceWarning('');
    setAudioStatus(`${rate < 1 ? 'Lecture lente (0,75×)' : 'Lecture'}… · ${st.voice} (${st.lang})`, 'playing');
  }

  tts.speak(item.l2, {
    rate,
    onEnd: (res) => {
      state.ttsPlaying = false;
      if (!state.current || state.comboKey !== comboKey || state.current.task !== 'listen_translate') return;
      if (!res.ok) {
        const msg = ttsErrorText(res.error);
        state.ttsIssueMsg = msg;
        setAudioStatus(msg, 'warn');
        setVoiceWarning(msg);
        showVoiceToast(msg);
      } else if (!res.french) {
        const used = res.voice ? `${res.voice}${res.lang ? ` (${res.lang})` : ''}` : 'voix par défaut du navigateur';
        const msg = `⚠️ Phrase lue SANS voix française (${used}) : elle a probablement été prononcée avec une voix anglaise. Installe une voix française ou utilise Chrome/Edge.`;
        state.ttsIssueMsg = msg;
        setAudioStatus(msg, 'warn');
        setVoiceWarning(msg);
        showVoiceToast(msg);
      } else {
        state.ttsIssueMsg = null;
        setAudioStatus(`Prêt · voix : ${res.voice || 'française'} (${res.lang || 'fr'})`, '');
        setVoiceWarning('');
      }
    },
  });
}

function maybeAutoPlay() {
  if (isQuiet()) return;
  if (!state.current || state.current.task !== 'listen_translate') return;
  if (!state.settings.autoPlay || !state.audioUnlocked) return;
  if (state.lastAutoPlayKey === state.comboKey) return;
  state.lastAutoPlayKey = state.comboKey;
  playCurrentAudio();
}

// ---------------------------------------------------------------------------
// Card: picking the next drill / resetting state
// ---------------------------------------------------------------------------
function resetCardState() {
  state.phase = 'answer';
  state.lastResult = null;
  state.lastScoreChange = null;
  state.q1 = null;
  state.writtenText = '';
  state.oralInterim = '';
  state.oralError = null;
  state.browserFallback = false;
  state.listening = false;
  state.listenEngine = null;
  state.busy = false;
  state.recorder = null;
  state.hintShown = false;
  state.ttsPlaying = false;
  state.ttsIssueMsg = null;
}

function nextCard() {
  if (!state.items.length) return;
  cancelOral(false);
  const prevId = state.current?.item?.id ?? null;
  const pick = scoring.pickCombo(state.progress, state.items, { excludeId: prevId });
  if (!pick) return;
  state.current = { item: state.byId.get(pick.id), task: pick.task };
  state.comboKey = `${pick.id}:${pick.task}`;
  resetCardState();
  render();
  maybeAutoPlay();
  focusAnswer();
}

/** Re-render the same sentence from the start (used when quiet mode changes). */
function resetCurrentCard() {
  if (!state.current) return;
  cancelOral();
  resetCardState();
  render();
  maybeAutoPlay();
  focusAnswer();
}

function focusAnswer() {
  if (state.phase !== 'answer' && state.phase !== 'q1_translate') return;
  const input = $('#answerInput');
  if (input) {
    input.focus({ preventScroll: true });
    // On touch devices, do not pop the keyboard automatically.
    if (window.matchMedia?.('(pointer: coarse)').matches) input.blur();
  }
}

function cancelOral(bump = true) {
  if (bump) state.oralRunId++;
  if (state.recorder) {
    try { state.recorder.stop(); } catch { /* ignore */ }
    state.recorder = null;
  }
  state.busy = false;
  state.listening = false;
  state.listenEngine = null;
  try { tts.stop(); } catch { /* ignore */ }
  state.ttsPlaying = false;
}

// ---------------------------------------------------------------------------
// Grading + transitions (binary: right or wrong, no manual override)
// ---------------------------------------------------------------------------
function finishQuestion(task, pass, stages, extra = {}) {
  const recorded = pass ? 1 : 0;
  recordResult(task, recorded);
  state.lastResult = {
    task,
    kind: task === 'listen_translate' ? 'listen' : 'read',
    pass: !!pass,
    recorded,
    stages,
    ...extra,
  };
  state.phase = 'result';
  render();
}

function accentNoteFor(userText, expected) {
  if (!normalizeAnswer(userText) || normalizeAnswer(userText) !== normalizeAnswer(expected)) return '';
  if (String(userText).trim() === String(expected).trim()) return '';
  return 'Accents / casse / ponctuation ignorés à la correction : la forme correcte est affichée ci-dessus.';
}

/**
 * Skip the current stage or the whole question.
 * The question is recorded as wrong (0) and the result page (with expected
 * answers) is shown immediately — "shown when attempted or skipped".
 */
function skipQuestion() {
  if (!state.current || state.phase === 'result') return;
  cancelOral();
  const { item, task } = state.current;

  if (task === 'listen_translate') {
    if (isQuiet()) {
      finishQuestion('listen_translate', false, [
        { key: 'translation', label: 'Traduction anglaise', expected: item.l1, user: null, pass: false, skipped: true, exact: true },
      ], { skipped: true, quiet: true, source: item.l2 });
      return;
    }
    const dict = state.q1?.dictationText ?? null;
    const stages = [];
    if (dict != null) {
      stages.push({ key: 'dictation', label: 'Dictée française', expected: item.l2, user: dict, pass: gradeWritten(dict, item.l2).pass, exact: true });
    } else {
      stages.push({ key: 'dictation', label: 'Dictée française', expected: item.l2, user: null, pass: false, skipped: true, exact: true });
    }
    stages.push({ key: 'translation', label: 'Traduction anglaise', expected: item.l1, user: null, pass: false, skipped: true, exact: true });
    finishQuestion('listen_translate', false, stages, { skipped: true });
    return;
  }

  // read_speak
  if (isQuiet()) {
    finishQuestion('read_speak', false, [
      { key: 'written', label: 'Traduction française', expected: item.l2, user: null, pass: false, skipped: true, exact: true },
    ], { skipped: true, quiet: true });
    return;
  }
  const stages = [];
  const written = state.phase === 'oral' && state.writtenText ? state.writtenText : null;
  if (written != null) {
    stages.push({ key: 'written', label: 'Traduction française', expected: item.l2, user: written, pass: gradeWritten(written, item.l2).pass, exact: true });
  } else {
    stages.push({ key: 'written', label: 'Traduction française', expected: item.l2, user: null, pass: false, skipped: true, exact: true });
  }
  stages.push({ key: 'oral', label: 'Confirmation orale', expected: item.l2, user: null, pass: false, skipped: true });
  finishQuestion('read_speak', false, stages, { skipped: true });
}

function submitAnswer() {
  if (!state.current) return;
  const input = $('#answerInput');
  const userText = (input?.value || '').trim();
  if (!userText) { input?.focus(); return; }
  const { item, task } = state.current;

  if (state.phase === 'answer') {
    if (task === 'listen_translate') {
      if (isQuiet()) {
        // Quiet mode: read the French sentence, write the English translation (exact).
        const pass = gradeWritten(userText, item.l1).pass;
        finishQuestion('listen_translate', pass, [
          { key: 'translation', label: 'Traduction anglaise', expected: item.l1, user: userText, pass, exact: true },
        ], { quiet: true, source: item.l2 });
      } else {
        // Stage 1 complete -> go to the English translation stage (no grading yet).
        state.q1 = { dictationText: userText };
        state.phase = 'q1_translate';
        render();
        focusAnswer();
      }
      return;
    }

    // read_speak
    if (isQuiet()) {
      const pass = gradeWritten(userText, item.l2).pass;
      finishQuestion('read_speak', pass, [
        { key: 'written', label: 'Traduction française', expected: item.l2, user: userText, pass, exact: true },
      ], { quiet: true });
    } else {
      // Stage 1 complete -> go to oral confirmation (no grading yet).
      state.writtenText = userText;
      state.oralInterim = '';
      state.oralError = null;
      state.browserFallback = false;
      state.phase = 'oral';
      render();
    }
    return;
  }

  if (state.phase === 'q1_translate') {
    const dictationText = state.q1?.dictationText ?? '';
    const dPass = gradeWritten(dictationText, item.l2).pass;
    const tPass = gradeWritten(userText, item.l1).pass;
    finishQuestion('listen_translate', dPass && tPass, [
      { key: 'dictation', label: 'Dictée française', expected: item.l2, user: dictationText, pass: dPass, exact: true },
      { key: 'translation', label: 'Traduction anglaise', expected: item.l1, user: userText, pass: tPass, exact: true },
    ]);
  }
}

/** User override: count the current failed/skipped question as right. */
function markCurrentCorrect() {
  if (!state.lastResult || state.lastResult.pass || state.lastResult.overridden) return;
  const { item, task } = state.current;
  const before = scoring.getScore(state.progress, item.id, task);
  const rec = scoring.overrideLastAttempt(state.progress, item.id, task, 1);
  state.lastScoreChange = { task, before, after: rec.score, delta: rec.score - before };
  persistProgress();
  updateMastery();
  state.lastResult.overridden = true;
  state.lastResult.pass = true;
  render();
  toast('Question comptée juste.');
}

function continueAfterResult() {
  nextCard();
}

// ---------------------------------------------------------------------------
// Oral confirmation (two-tier STT)
// ---------------------------------------------------------------------------
function engineLabel(engine) {
  if (engine === 'browser') return 'navigateur (0 Mo)';
  if (engine === 'whisper') return `Whisper ${shortModel(state.settings.whisperModel)} (CDN, cache navigateur)`;
  if (engine === 'none') return 'sans micro';
  return '';
}

function oralErrorMessage(err) {
  const code = err?.code || 'error';
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Micro refusé ou indisponible. Autorise le microphone puis réessaie, ou passe l’étape (question comptée fausse).';
    case 'audio-capture':
      return 'Aucun microphone détecté. Branche un micro puis réessaie, ou passe l’étape (question comptée fausse).';
    case 'no-speech':
      return 'Aucune parole détectée. Réessaie en parlant plus fort.';
    case 'unsupported':
      return 'L’enregistrement audio n’est pas supporté par ce navigateur.';
    case 'whisper-worker':
      return 'Whisper n’a pas pu être chargé (CDN bloqué ou hors-ligne ?). Tu peux réessayer, utiliser la reconnaissance du navigateur, ou passer l’étape.';
    case 'whisper':
      return `Whisper a échoué : ${err.message || 'erreur inconnue'}. Tu peux réessayer, utiliser la reconnaissance du navigateur, ou passer l’étape.`;
    default:
      return `Erreur pendant la vérification orale (${code}). Tu peux réessayer ou passer l’étape.`;
  }
}

async function startOral() {
  if (isQuiet()) return;
  if (!state.current || state.current.task !== 'read_speak' || state.phase !== 'oral' || state.busy) return;
  try { tts.stop(); } catch { /* do not record the TTS playback into the mic */ }
  const runId = ++state.oralRunId;
  state.busy = true;
  state.oralError = null;
  state.oralInterim = '';
  state.browserFallback = false;
  state.listening = true;
  state.listenEngine = 'recorder';
  renderOralPanelState();

  try {
    const result = await runWhisperCapture(runId);
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.listenEngine = null;
    state.recorder = null;
    if (!result || !result.words || !result.words.length) {
      state.oralError = 'Aucun mot évalué. Réessaie en parlant plus fort.';
      render();
      return;
    }
    finishOralScore(result);
  } catch (err) {
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.listenEngine = null;
    state.recorder = null;
    state.oralError = oralErrorMessage(err);
    // Browser SpeechRecognition is only a fallback when Whisper cannot be used.
    state.browserFallback = browserSTTSupported() && ['whisper', 'whisper-worker'].includes(err?.code);
    render();
  }
}

async function runWhisperCapture(runId) {
  const model = state.settings.whisperModel;
  const item = state.current.item;
  setSttStatus('🔴 Enregistrement… parle maintenant (arrêt automatique après 10 s)');
  setOralProgress(0, 'Enregistrement en cours…');
  let ctrl;
  try {
    ctrl = await startRecording({ maxMs: 10000 });
  } catch (err) {
    if (runId !== state.oralRunId) return null;
    throw err;
  }
  if (runId !== state.oralRunId) { try { ctrl.stop(); } catch { /* ignore */ } return null; }
  state.recorder = ctrl;
  let blob;
  try {
    blob = await ctrl.result;
  } finally {
    state.recorder = null;
  }
  if (runId !== state.oralRunId) return null;
  state.listening = false;
  renderOralPanelState();
  setSttStatus(`Analyse de la prononciation avec Whisper ${shortModel(model)} (probabilité de chaque mot attendu)…`);
  setOralProgress(4, 'Décodage de l’enregistrement…');
  const audio = await blobTo16kMono(blob);
  if (runId !== state.oralRunId) return null;
  const result = await whisper.score(audio, { model, text: item.l2, language: 'fr' });
  if (runId !== state.oralRunId) return null;
  state.whisper = { active: false, pct: 100, label: 'Analyse terminée.', model };
  updateWhisperProgressUI();
  refreshWhisperCacheBadge();
  return result;
}

function finishOralScore(result) {
  const { item } = state.current;
  const wPass = gradeWritten(state.writtenText, item.l2).pass;
  const verdict = judgeOral(result.words, passThreshold(), oralFloor());
  const words = result.words.map((w) => ({ word: w.word, confidence: w.confidence }));
  finishQuestion('read_speak', wPass && verdict.pass, [
    { key: 'written', label: 'Traduction française', expected: item.l2, user: state.writtenText, pass: wPass, exact: true },
    {
      key: 'oral', label: 'Confirmation orale', expected: item.l2, user: null,
      words, score: verdict.score, min: verdict.min, pass: verdict.pass,
      engine: 'whisper', model: result.model,
    },
  ]);
}

/** Fallback only: browser SpeechRecognition (best of up to 5 alternatives) when Whisper cannot load. */
async function startBrowserFallback() {
  if (isQuiet() || state.busy || !browserSTTSupported()) return;
  if (!state.current || state.current.task !== 'read_speak' || state.phase !== 'oral') return;
  try { tts.stop(); } catch { /* do not record the TTS playback into the mic */ }
  const item = state.current.item;
  const runId = ++state.oralRunId;
  state.busy = true;
  state.oralError = null;
  state.oralInterim = '';
  state.listening = true;
  state.listenEngine = 'browser';
  renderOralPanelState();
  try {
    const rec = await listenBrowser({
      lang: 'fr-FR',
      timeoutMs: 10000,
      onInterim: (text) => { if (runId === state.oralRunId) { state.oralInterim = text; setInterim(text); } },
    });
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.listenEngine = null;
    const alts = (rec.alternatives && rec.alternatives.length ? rec.alternatives : [{ transcript: rec.text, confidence: null }])
      .filter((a) => a.transcript && a.transcript.trim());
    if (!alts.length) {
      state.oralError = 'Aucune parole détectée. Réessaie en parlant plus fort.';
      render();
      return;
    }
    const th = passThreshold();
    let best = null;
    for (const a of alts) {
      const g = gradeAnswer(a.transcript, item.l2, th);
      if (!best || g.similarity > best.sim) best = { transcript: a.transcript.trim(), sim: g.similarity, pass: g.verdict === 'pass' };
    }
    const wPass = gradeWritten(state.writtenText, item.l2).pass;
    finishQuestion('read_speak', wPass && best.pass, [
      { key: 'written', label: 'Traduction française', expected: item.l2, user: state.writtenText, pass: wPass, exact: true },
      { key: 'oral', label: 'Confirmation orale', expected: item.l2, user: best.transcript, sim: best.sim, pass: best.pass, engine: 'browser' },
    ]);
  } catch (err) {
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.listenEngine = null;
    state.oralError = oralErrorMessage(err);
    render();
  }
}

// Partial DOM updates while listening (avoids re-rendering the whole card)
function setSttStatus(text, cls = '') {
  const node = $('#sttStatus');
  if (node) { node.textContent = text; node.className = `stt-status ${cls}`.trim(); }
}
function setInterim(text) {
  const node = $('#sttInterim');
  if (node) node.textContent = text;
}
function setOralProgress(percent, label) {
  const wrap = $('#oralProgress');
  if (!wrap) return;
  wrap.hidden = false;
  const fill = $('#oralProgressFill');
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  const lab = $('#oralProgressLabel');
  if (lab) lab.textContent = label;
}
function renderOralPanelState() {
  // Re-render only the oral panel so the status / button reflect listening state.
  const panel = $('#oralPanelSlot');
  if (!panel || !state.current) return;
  panel.innerHTML = oralPanelHTML();
  bindOralPanel();
}

function oralPanelHTML() {
  const engine = state.listenEngine;
  let statusText, statusCls = '';
  if (state.busy && engine === 'browser') statusText = '🎙️ Le navigateur écoute… parle maintenant (fin automatique après 10 s).';
  else if (state.busy && engine === 'recorder') statusText = '🔴 Enregistrement en cours… parle maintenant.';
  else if (state.busy) statusText = state.whisper.active ? `Whisper : ${state.whisper.label || 'traitement…'}` : 'Traitement en cours…';
  else if (state.oralError) { statusText = state.oralError; statusCls = 'error'; }
  else statusText = `Prêt · Whisper ${shortModel(state.settings.whisperModel)} note la probabilité de chaque mot attendu (moyenne ≥ ${thresholdPctLabel()}, chaque mot ≥ ${floorPctLabel()}).`;

  const canStop = state.busy && engine === 'recorder';
  const micLabel = state.busy
    ? (canStop ? '⏹ Arrêter l’enregistrement' : '⏳ Écoute en cours…')
    : '🎙️ Parler';
  const micDisabled = state.busy && !canStop;

  return `
    <div class="oral-panel" id="oralPanelSlotInner">
      <h3>🎤 Étape 2 · Confirme à l’oral</h3>
      <p class="sub">Lis la phrase française à voix haute. Whisper compare l’enregistrement à la phrase attendue et donne une probabilité à chaque mot (accents et ponctuation ignorés). La question est juste si la moyenne des mots atteint ${thresholdPctLabel()} et si aucun mot n’est sous ${floorPctLabel()}.</p>
      <div class="mic-row">
        <button class="btn btn-record ${state.busy ? 'recording' : ''}" id="btnMic" type="button" ${micDisabled ? 'disabled' : ''}>
          <span class="rec-dot" aria-hidden="true"></span>${micLabel}
        </button>
        <span class="stt-status ${statusCls}" id="sttStatus">${esc(statusText)}</span>
      </div>
      <div class="stt-interim" id="sttInterim" aria-live="polite">${esc(state.busy ? state.oralInterim : '')}</div>
      <div class="oral-progress" id="oralProgress" ${state.whisper.active ? '' : 'hidden'}>
        <div class="bar"><div class="bar-fill" id="oralProgressFill" style="width:${state.whisper.active ? state.whisper.pct : 0}%"></div></div>
        <div class="info small" id="oralProgressLabel">${esc(state.whisper.active ? state.whisper.label : '')}</div>
      </div>
      <div class="fallback-actions">
        <button class="btn btn-small btn-ghost" id="btnSkipOral" type="button" ${state.busy ? 'disabled' : ''}>Passer l’oral (question comptée fausse)</button>
        ${state.browserFallback && !state.busy && browserSTTSupported()
          ? '<button class="btn btn-small" id="btnBrowserFallback" type="button">Utiliser la reconnaissance du navigateur (secours)</button>'
          : ''}
      </div>
    </div>`;
}

function bindOralPanel() {
  const mic = $('#btnMic');
  if (mic) mic.addEventListener('click', onMicClick);
  const skip = $('#btnSkipOral');
  if (skip) skip.addEventListener('click', skipQuestion);
  const fb = $('#btnBrowserFallback');
  if (fb) fb.addEventListener('click', startBrowserFallback);
}

function onMicClick() {
  if (!state.busy) { startOral(); return; }
  if (state.listenEngine === 'recorder' && state.recorder) {
    try { state.recorder.stop(); } catch { /* ignore */ }
    setSttStatus('Arrêt de l’enregistrement…');
  }
}

// ---------------------------------------------------------------------------
// Whisper status events
// ---------------------------------------------------------------------------
function handleWhisperEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'progress') {
    let p = Number(ev.progress);
    if (!Number.isFinite(p)) p = 0;
    p = Math.max(0, Math.min(100, p));
    const file = ev.file || ev.name || '';
    const label = `${ev.status === 'done' ? '✓' : 'Téléchargement'} ${file ? file.split('/').pop() : 'modèle'} — ${Math.round(p)} %`;
    state.whisper = { active: true, pct: Math.round(p), label, model: ev.model };
    updateWhisperProgressUI();
  } else if (ev.type === 'status') {
    if (ev.status === 'loading') {
      state.whisper = { active: true, pct: 0, label: 'Chargement du modèle Whisper…', model: ev.model };
    } else if (ev.status === 'fallback-wasm') {
      state.whisper = { active: true, pct: state.whisper.pct || 0, label: 'WebGPU indisponible — bascule sur WASM (q8)…', model: ev.model };
    } else if (ev.status === 'ready') {
      state.whisper = { active: false, pct: 100, label: `Whisper prêt (${ev.device || 'wasm'}).`, model: ev.model };
      setTimeout(refreshWhisperCacheBadge, 400);
    } else if (ev.status === 'transcribing') {
      state.whisper = { active: true, pct: 100, label: 'Transcription en cours…', model: ev.model };
    }
    updateWhisperProgressUI();
  } else if (ev.type === 'error') {
    state.whisper = { active: false, pct: 0, label: '', model: null };
    updateWhisperProgressUI();
  }
}

function updateWhisperProgressUI() {
  const w = state.whisper;
  // Settings panel
  if (el.whisperProgress) el.whisperProgress.hidden = !w.active && !w.label;
  if (el.whisperProgressFill) el.whisperProgressFill.style.width = `${w.pct}%`;
  if (el.whisperProgressLabel) el.whisperProgressLabel.textContent = w.label || '';
  // Oral panel
  const oral = $('#oralProgress');
  if (oral) oral.hidden = !w.active && !state.busy;
  const oralFill = $('#oralProgressFill');
  if (oralFill) oralFill.style.width = `${w.pct}%`;
  const oralLabel = $('#oralProgressLabel');
  if (oralLabel) oralLabel.textContent = w.label || '';
  const stt = $('#sttStatus');
  if (stt && state.busy && w.active && state.listenEngine !== 'browser') stt.textContent = w.label || stt.textContent;
}

async function refreshWhisperCacheBadge() {
  const st = await whisperCacheStatus();
  const node = el.whisperCacheBadge;
  if (!node) return;
  node.dataset.state = st;
  node.textContent = st === 'cached' ? 'Modèle en cache ✓' : st === 'empty' ? 'Pas encore en cache' : 'Cache navigateur';
}

async function preloadWhisper() {
  if (isQuiet()) { toast('Mode silencieux actif : désactive-le pour précharger Whisper.'); return; }
  const model = state.settings.whisperModel;
  el.btnPreloadWhisper.disabled = true;
  state.whisper = { active: true, pct: 0, label: 'Initialisation de Whisper…', model };
  updateWhisperProgressUI();
  try {
    await whisper.preload(model);
    toast('Whisper est prêt et mis en cache par le navigateur.');
    refreshWhisperCacheBadge();
  } catch (err) {
    state.whisper = { active: false, pct: 0, label: `Échec : ${err.message || err}`, model };
    updateWhisperProgressUI();
    toast(`Impossible de charger Whisper : ${err.message || err}`, 5000);
  } finally {
    el.btnPreloadWhisper.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Rendering the practice card
// ---------------------------------------------------------------------------
function render() {
  const root = el.card;
  if (!root) return;

  if (state.phase === 'loading') {
    root.innerHTML = `<div class="loading-card"><div>Chargement des phrases…</div></div>`;
    return;
  }
  if (state.phase === 'error') {
    root.innerHTML = `<div class="loading-card">
      <div><strong>Impossible de charger <code>data/sentences.json</code>.</strong></div>
      <div class="info">${esc(state.loadError || '')}</div>
      <div class="info">Sers le dossier avec un serveur HTTP (ex. <code>python3 -m http.server</code>) puis recharge la page.</div>
      <button class="btn" id="btnReload" type="button">Réessayer</button>
    </div>`;
    $('#btnReload')?.addEventListener('click', () => location.reload());
    return;
  }
  if (!state.current) { root.innerHTML = ''; return; }

  const { item, task } = state.current;
  const isListen = task === 'listen_translate';
  let chip;
  if (isListen) {
    chip = isQuiet()
      ? '📖 Lis le français → traduis en anglais (mode silencieux)'
      : '🎧 Étape 1/2 · Dictée française → puis traduction anglaise';
  } else {
    chip = isQuiet()
      ? '✍️ Traduis en français (mode silencieux)'
      : '✍️ Étape 1/2 · Traduction française → puis confirmation orale';
  }
  const top = `
    <div class="card-top">
      <span class="task-chip ${isListen ? '' : 'read'}">${chip}</span>
      <div class="score-pair">
        ${badgeHTML(item.id, 'listen_translate', { current: task === 'listen_translate' })}
        ${badgeHTML(item.id, 'read_speak', { current: task === 'read_speak' })}
      </div>
    </div>`;

  let body = '';
  if (state.phase === 'answer') body = isListen ? answerListenHTML(item) : answerReadHTML(item);
  else if (state.phase === 'q1_translate') body = answerQ1TranslateHTML();
  else if (state.phase === 'oral') body = oralPhaseHTML(item);
  else if (state.phase === 'result') body = resultHTML(item);

  root.dataset.itemId = item.id;
  root.dataset.task = task;
  root.dataset.phase = state.phase;
  root.innerHTML = top + body;
  bindCardEvents();
  if (state.phase === 'answer' && isListen && !isQuiet()) {
    // Show the selected French voice, or a clear warning when none exists.
    state.ttsIssueMsg = null;
    setVoiceWarning(currentVoiceWarning());
    syncIdleAudioStatus();
  }
  if (state.phase === 'oral' && !isQuiet()) syncIdleOralAudioStatus();
}

function answerListenHTML(item) {
  if (isQuiet()) {
    return `
      <p class="prompt">Lis la phrase française, puis traduis-la en anglais.
        <small>Mode silencieux : sans audio ni micro.</small>
      </p>
      <div class="source-sentence" lang="fr">${esc(item.l2)}</div>
      <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
        <label class="answer-label" for="answerInput">Ta traduction en anglais</label>
        <input class="answer-input" id="answerInput" name="answer" type="text"
          inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
          lang="en" placeholder="Écris la traduction anglaise…">
        <div class="answer-actions">
          <button class="btn" type="submit" id="btnCheck">Vérifier</button>
          <button class="btn btn-ghost" type="button" id="btnSkip">Passer</button>
        </div>
      </form>`;
  }
  return `
    <p class="prompt">Étape 1 · Écoute la phrase et écris-la en français.
      <small>La traduction anglaise est l’étape 2 ; les deux étapes sont corrigées ensemble à la fin.</small>
    </p>
    <div class="audio-row">
      <button class="btn btn-big" id="btnPlay" type="button">▶ Écouter</button>
      <button class="slow-toggle" id="btnSlow" type="button" aria-pressed="${state.settings.slow}">
        <input type="checkbox" ${state.settings.slow ? 'checked' : ''} tabindex="-1" aria-hidden="true"> 🐢 0,75×
      </button>
      <span class="audio-status" id="audioStatus">Prêt</span>
    </div>
    <div id="ttsWarning" class="voice-warning" role="alert" hidden></div>
    <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
      <label class="answer-label" for="answerInput">Étape 1 · Ta dictée en français</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="fr" placeholder="Écris la phrase entendue en français…">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">Continuer → traduction</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">Passer</button>
      </div>
    </form>`;
}

function answerQ1TranslateHTML() {
  const item = state.current.item;
  return `
    <p class="prompt">Étape 2 · Écris la traduction anglaise de la phrase entendue.
      <small>La dictée et la traduction sont corrigées ensemble à la fin. Seuil : ${thresholdPctLabel()}, accents non pénalisés.</small>
    </p>
    <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
      <label class="answer-label" for="answerInput">Étape 2 · Ta traduction en anglais</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="en" placeholder="Écris la traduction anglaise…">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">Vérifier les deux étapes</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">Passer</button>
        <button class="btn btn-small btn-ghost" type="button" id="btnReplayStage">🔊 Réécouter</button>
      </div>
    </form>`;
}

function answerReadHTML(item) {
  const hint = state.hintShown
    ? `<span class="hint-text">La phrase commence par <strong>${esc(firstWord(item.l2))}</strong>…</span>`
    : '';
  if (isQuiet()) {
    return `
      <p class="prompt">Traduis cette phrase en français.
        <small>Mode silencieux : sans audio ni micro.</small>
      </p>
      <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
      <div class="hint-row">
        <button class="btn btn-small btn-ghost" id="btnHint" type="button">💡 Indice : premier mot</button>
        ${hint}
      </div>
      <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
        <label class="answer-label" for="answerInput">Ta traduction en français</label>
        <input class="answer-input" id="answerInput" name="answer" type="text"
          inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
          lang="fr" placeholder="Écris la traduction en français…">
        <div class="answer-actions">
          <button class="btn" type="submit" id="btnCheck">Vérifier</button>
          <button class="btn btn-ghost" type="button" id="btnSkip">Passer</button>
        </div>
      </form>`;
  }
  return `
    <p class="prompt">Étape 1 · Traduis cette phrase en français, puis confirme à l’oral.
      <small>Écris d’abord la traduction ; la confirmation orale est l’étape 2. Les deux étapes sont corrigées ensemble à la fin.</small>
    </p>
    <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
    <div class="hint-row">
      <button class="btn btn-small btn-ghost" id="btnHint" type="button">💡 Indice : premier mot</button>
      ${hint}
    </div>
    <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
      <label class="answer-label" for="answerInput">Étape 1 · Ta traduction en français</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="fr" placeholder="Écris la traduction en français…">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">Continuer → oral</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">Passer</button>
      </div>
    </form>`;
}

function setOralAudioStatus(text, cls = '') {
  const node = $('#oralAudioStatus');
  if (!node) return;
  node.textContent = text;
  node.className = `audio-status ${cls}`;
}

function syncIdleOralAudioStatus() {
  if (state.phase !== 'oral') return;
  const node = $('#oralAudioStatus');
  if (!node) return;
  if (!tts.supported) { node.textContent = 'Synthèse vocale non prise en charge'; node.className = 'audio-status warn'; return; }
  const st = tts.status();
  if (!st.voice) { node.textContent = '⚠️ Pas de voix française détectée'; node.className = 'audio-status warn'; }
  else { node.textContent = `Voix : ${st.voice} (${st.lang})`; node.className = 'audio-status'; }
}

function playOralAudio() {
  if (isQuiet()) return;
  if (!state.current || state.phase !== 'oral') return;
  if (!tts.supported) { setOralAudioStatus('Synthèse vocale non prise en charge', 'warn'); return; }
  tts.refresh();
  const rate = state.settings.slow ? 0.75 : 1;
  const st = tts.status();
  if (!st.voice) setOralAudioStatus('⚠️ Lecture sans voix française (voix par défaut, souvent anglaise)…', 'warn');
  else setOralAudioStatus(`${rate < 1 ? 'Lecture lente (0,75×)' : 'Lecture'}… · ${st.voice} (${st.lang})`, 'playing');
  tts.speak(state.current.item.l2, {
    rate,
    onEnd: (res) => {
      if (state.phase !== 'oral') return;
      if (!res.ok) setOralAudioStatus(ttsErrorText(res.error), 'warn');
      else if (!res.french) setOralAudioStatus('⚠️ Phrase lue SANS voix française (voix par défaut, probablement anglaise)', 'warn');
      else setOralAudioStatus(`Voix : ${res.voice || 'française'} (${res.lang || 'fr'})`, '');
    },
  });
}

function oralPhaseHTML(item) {
  return `
    <p class="prompt">Étape 2 · Confirme la phrase française à l’oral.
      <small>La traduction écrite et la confirmation orale sont corrigées ensemble à la fin. Moyenne ≥ ${thresholdPctLabel()} · chaque mot ≥ ${floorPctLabel()}.</small>
    </p>
    <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
    <div class="mini-written"><span class="lbl">Ta traduction</span> <span lang="fr">${esc(state.writtenText)}</span></div>
    <div class="audio-row">
      <button class="btn" id="btnPlayOral" type="button">🔊 Écouter la phrase en français</button>
      <button class="slow-toggle" id="btnSlowOral" type="button" aria-pressed="${state.settings.slow}">
        <input type="checkbox" ${state.settings.slow ? 'checked' : ''} tabindex="-1" aria-hidden="true"> 🐢 0,75×
      </button>
      <span class="audio-status" id="oralAudioStatus">Voix…</span>
    </div>
    <div id="oralPanelSlot">${oralPanelHTML()}</div>`;
}

function stageBlockHTML(st, idx) {
  const icon = st.skipped ? '⏭️' : (st.pass ? '✓' : '✗');
  const cls = st.skipped ? 'skip' : (st.pass ? 'pass' : 'fail');
  const isExact = st.exact === true;
  const th = passThreshold(), fl = oralFloor();
  let pill;
  if (st.skipped) pill = '<span class="pct-pill">passé</span>';
  else if (isExact) pill = `<span class="pct-pill">${st.pass ? 'exact' : 'faux'}</span>`;
  else if (Array.isArray(st.words)) pill = `<span class="pct-pill">moyenne ${pct(st.score ?? 0)}</span>`;
  else pill = `<span class="pct-pill">${pct(st.sim ?? 0)}</span>`;

  const lang = st.key === 'translation' ? 'en' : 'fr';
  let body = '';
  if (Array.isArray(st.words)) {
    const chips = st.words.map((w) => {
      const c = w.confidence;
      const band = c >= th ? 'ok' : (c >= fl ? 'mid' : 'bad');
      return `<span class="word-chip ${band}" title="Probabilité que ce mot attendu ait été prononcé correctement"><span class="w">${esc(w.word)}</span><b>${Math.round(c * 100)} %</b></span>`;
    }).join('');
    body = `
      <div class="compare-row"><span class="lbl">Attendu</span><span class="val expected" lang="fr">${esc(st.expected)}</span></div>
      <div class="word-chips">${chips}</div>
      <div class="oral-summary">Moyenne <strong>${pct(st.score ?? 0)}</strong> (seuil ${pct(th)}) · minimum <strong>${pct(st.min ?? 0)}</strong> (plancher ${pct(fl)}) <span class="engine-tag">${esc(engineLabel(st.engine))}${st.model ? ' · ' + esc(shortModel(st.model)) : ''}</span></div>`;
  } else if (isExact) {
    const showUser = !st.skipped && st.user != null;
    let expectedHTML = esc(st.expected);
    let userHTML = st.skipped ? '<em>— passé —</em>' : esc(clip(st.user ?? '', 260));
    let note = '';
    if (showUser && !st.pass) {
      const d = writtenDiff(st.user, st.expected);
      expectedHTML = d.expectedHtml;
      userHTML = d.userHtml;
      note = 'Les mots surlignés diffèrent de la réponse attendue (accents, casse et ponctuation ignorés).';
    } else if (showUser) {
      note = accentNoteFor(st.user, st.expected);
    }
    body = `
      <div class="compare-row"><span class="lbl">Attendu</span><span class="val expected" lang="${lang}">${expectedHTML}${note ? `<span class="accent-note">${esc(note)}</span>` : ''}</span></div>
      <div class="compare-row"><span class="lbl">Ta réponse</span><span class="val">${userHTML}</span></div>`;
  } else {
    const note = st.user != null ? accentNoteFor(st.user, st.expected) : '';
    const userVal = st.skipped ? '<em>— passé —</em>' : esc(clip(st.user ?? '', 220));
    const engine = st.engine ? ` <span class="engine-tag">${esc(engineLabel(st.engine))}</span>` : '';
    body = `
      <div class="compare-row"><span class="lbl">Attendu</span><span class="val expected" lang="${lang}">${esc(st.expected)}${note ? `<span class="accent-note">${esc(note)}</span>` : ''}</span></div>
      <div class="compare-row"><span class="lbl">Entendu</span><span class="val">${userVal}${engine}</span></div>`;
  }

  return `
    <div class="stage-block ${cls}">
      <h4><span class="stage-icon" aria-hidden="true">${icon}</span> ${idx + 1}. ${esc(st.label)} ${pill}</h4>
      <div class="answer-compare">${body}</div>
    </div>`;
}

function resultHTML(item) {
  const r = state.lastResult;
  if (!r) return '';
  const sc = state.lastScoreChange;
  const scoreLine = sc
    ? `Score ${taskLabel(sc.task)} : ${sc.before}/10 → ${sc.after}/10 (${sc.delta >= 0 ? '+' : ''}${sc.delta})`
    : '';

  const twoStages = r.stages.length > 1;
  let title;
  if (r.overridden) title = '✅ Compté juste manuellement';
  else if (r.pass) title = twoStages ? '✅ Juste ! Les deux étapes sont justes.' : '✅ Juste !';
  else title = r.skipped ? '❌ Faux — question passée' : '❌ Faux';
  const subtitle = r.overridden
    ? '<p class="result-rule">Tu as compté cette question juste : le dernier essai enregistré est passé de faux à juste.</p>'
    : (twoStages
      ? (r.pass ? '' : '<p class="result-rule">Il faut que les deux étapes soient justes pour que la question compte.</p>')
      : '');
  const quietNote = r.quiet ? '<p class="result-rule">Mode silencieux : seule la traduction est évaluée.</p>' : '';
  const source = r.task === 'listen_translate' && r.quiet
    ? `<div class="source-sentence" lang="fr">${esc(item.l2)}</div>`
    : '';
  const stages = r.stages.map((st, i) => stageBlockHTML(st, i)).join('');

  return `
    <div class="feedback ${r.pass ? 'pass' : 'fail'}">
      <h3>${title}</h3>
      ${subtitle}
      ${quietNote}
      ${source}
      <div class="stage-list">${stages}</div>
      <div class="feedback-actions">
        <button class="btn btn-big" id="btnContinue" type="button">Continuer →</button>
        ${!r.pass && !r.overridden ? '<button class="btn btn-good" id="btnMarkCorrect" type="button">✅ Compter juste</button>' : ''}
        ${r.task === 'listen_translate' && !r.quiet ? '<button class="btn btn-ghost" id="btnReplay" type="button">🔊 Réécouter</button>' : ''}
        <div class="score-change" id="scoreChange">${esc(scoreLine)}</div>
      </div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Card event wiring
// ---------------------------------------------------------------------------
function bindCardEvents() {
  const form = $('#answerForm');
  if (form) {
    form.addEventListener('submit', (e) => { e.preventDefault(); submitAnswer(); });
  }
  $('#btnPlay')?.addEventListener('click', () => { state.audioUnlocked = true; playCurrentAudio(); });
  $('#btnReplayStage')?.addEventListener('click', () => { state.audioUnlocked = true; playCurrentAudio(); });
  $('#btnSlow')?.addEventListener('click', (e) => {
    // toggle slow mode without submitting anything
    state.settings.slow = !state.settings.slow;
    persistSettings();
    const btn = $('#btnSlow');
    if (btn) {
      btn.setAttribute('aria-pressed', String(state.settings.slow));
      const cb = btn.querySelector('input');
      if (cb) cb.checked = state.settings.slow;
    }
    const master = $('#setSlow');
    if (master) master.checked = state.settings.slow;
    if (e.target?.id === 'btnSlow' || e.target?.closest?.('#btnSlow')) playCurrentAudio();
  });
  $('#btnPlayOral')?.addEventListener('click', () => { state.audioUnlocked = true; playOralAudio(); });
  $('#btnSlowOral')?.addEventListener('click', (e) => {
    state.settings.slow = !state.settings.slow;
    persistSettings();
    for (const id of ['#btnSlowOral', '#btnSlow']) {
      const btn = $(id);
      if (!btn) continue;
      btn.setAttribute('aria-pressed', String(state.settings.slow));
      const cb = btn.querySelector('input');
      if (cb) cb.checked = state.settings.slow;
    }
    const master = $('#setSlow');
    if (master) master.checked = state.settings.slow;
    if (e.target?.id === 'btnSlowOral' || e.target?.closest?.('#btnSlowOral')) playOralAudio();
  });
  $('#btnSkip')?.addEventListener('click', skipQuestion);
  $('#btnHint')?.addEventListener('click', () => { state.hintShown = true; render(); focusAnswer(); });
  $('#btnContinue')?.addEventListener('click', continueAfterResult);
  $('#btnMarkCorrect')?.addEventListener('click', markCurrentCorrect);
  $('#btnReplay')?.addEventListener('click', () => { state.audioUnlocked = true; playCurrentAudio(); });
  if ($('#oralPanelSlot')) bindOralPanel();
}

// ---------------------------------------------------------------------------
// Progress view
// ---------------------------------------------------------------------------
function matchesFilter(item, filter) {
  const a = scoring.getScore(state.progress, item.id, 'listen_translate');
  const b = scoring.getScore(state.progress, item.id, 'read_speak');
  const total = a + b;
  if (filter === 'weak') return Math.min(a, b) < 5 || total < 10;
  if (filter === 'due') return a < scoring.WINDOW || b < scoring.WINDOW;
  if (filter === 'mastered') return a === scoring.WINDOW && b === scoring.WINDOW;
  return true;
}

function renderProgress() {
  if (!el.progressSummary) return;
  const sum = scoring.summarize(state.progress, state.items);
  const combos = sum.maxScore / scoring.WINDOW;
  const taskMax = state.items.length * scoring.WINDOW;
  el.progressSummary.innerHTML = `
    <div class="summary-card"><div class="k">Maîtrise globale</div><div class="v">${Math.round(sum.mastery * 100)} %</div><div class="s">${sum.totalScore} / ${sum.maxScore} points</div></div>
    <div class="summary-card"><div class="k">Combos maîtrisés</div><div class="v">${sum.mastered} / ${combos}</div><div class="s">10/10 sur 10 essais</div></div>
    <div class="summary-card"><div class="k">En cours</div><div class="v">${sum.learning}</div><div class="s">score entre 1 et 9</div></div>
    <div class="summary-card"><div class="k">Intacts</div><div class="v">${sum.untouched}</div><div class="s">jamais réussis (score 0)</div></div>
    <div class="summary-card"><div class="k">${esc(listenTaskLabel())}</div><div class="v">${sum.perTask.listen_translate} / ${taskMax}</div><div class="s">total des scores question 1</div></div>
    <div class="summary-card"><div class="k">${esc(readTaskLabel())}</div><div class="v">${sum.perTask.read_speak} / ${taskMax}</div><div class="s">total des scores question 2</div></div>`;

  const q = (el.progressSearch?.value || '').trim().toLowerCase();
  const filter = el.progressFilter?.value || 'all';
  let rows = '';
  for (const item of state.items) {
    if (!matchesFilter(item, filter)) continue;
    if (q && !(item.l2.toLowerCase().includes(q) || item.l1.toLowerCase().includes(q) || item.id.includes(q))) continue;
    rows += `<li class="progress-item">
      <span class="pid">${esc(item.id)}</span>
      <div><div class="pl2" lang="fr">${esc(item.l2)}</div><div class="pl1" lang="en">${esc(item.l1)}</div></div>
      <div class="pbadges">${badgeHTML(item.id, 'listen_translate')}${badgeHTML(item.id, 'read_speak')}</div>
    </li>`;
  }
  el.progressList.innerHTML = rows || `<li class="empty-list">Aucune phrase ne correspond à ce filtre.</li>`;
}

// ---------------------------------------------------------------------------
// Tabs + settings wiring
// ---------------------------------------------------------------------------
function showTab(tab) {
  state.tab = tab;
  const practice = tab === 'practice';
  el.practiceView.hidden = !practice;
  el.progressView.hidden = practice;
  el.tabPractice.classList.toggle('active', practice);
  el.tabProgress.classList.toggle('active', !practice);
  if (!practice) renderProgress();
}

function toggleSettings(force) {
  const show = typeof force === 'boolean' ? force : el.settingsPanel.hidden;
  el.settingsPanel.hidden = !show;
  el.btnSettings.setAttribute('aria-expanded', String(show));
  el.btnSettings.classList.toggle('active', show);
}

function syncSettingsUI() {
  const s = state.settings;
  el.setQuiet.checked = !!s.quiet;
  el.setAutoPlay.checked = !!s.autoPlay;
  el.setSlow.checked = !!s.slow;
  el.setThreshold.value = String(Math.round(passThreshold() * 100));
  el.thresholdValue.textContent = thresholdPctLabel();
  el.setFloor.value = String(Math.round(oralFloor() * 100));
  el.floorValue.textContent = floorPctLabel();
  el.setWhisperModel.value = s.whisperModel;
  el.setAutoPlay.disabled = !!s.quiet;
  el.setSlow.disabled = !!s.quiet;
  el.btnTestVoice.disabled = !!s.quiet;
  updateTTSInfo();
  const browserOK = browserSTTSupported();
  el.sttInfo.textContent = s.quiet
    ? 'Mode silencieux actif : la reconnaissance vocale (STT) et la synthèse vocale (TTS) sont désactivées.'
    : (browserOK
      ? 'Reconnaissance du navigateur : disponible (0 Mo). Whisper sert de secours automatique en cas d’échec réseau ou d’indisponibilité.'
      : 'Reconnaissance du navigateur : indisponible sur ce navigateur. Whisper (CDN + cache) sera utilisé automatiquement.');
  el.sttInfo.dataset.warn = browserOK ? '' : '1';
}

function bindStaticEvents() {
  el.tabPractice.addEventListener('click', () => showTab('practice'));
  el.tabProgress.addEventListener('click', () => showTab('progress'));
  el.btnSettings.addEventListener('click', () => toggleSettings());

  document.addEventListener('pointerdown', () => { state.audioUnlocked = true; }, { once: true, capture: true });

  el.setQuiet.addEventListener('change', () => {
    state.settings.quiet = el.setQuiet.checked;
    persistSettings();
    syncSettingsUI();
    if (state.current) resetCurrentCard();
    if (state.tab === 'progress') renderProgress();
    toast(state.settings.quiet
      ? 'Mode silencieux activé : TTS et STT désactivés.'
      : 'Mode silencieux désactivé : TTS et STT réactivés.');
  });

  el.setThreshold.addEventListener('input', () => {
    let p = Number(el.setThreshold.value);
    if (!Number.isFinite(p)) p = 90;
    p = Math.max(50, Math.min(100, Math.round(p)));
    state.settings.threshold = p / 100;
    el.thresholdValue.textContent = `${p} %`;
    persistSettings();
  });

  el.setFloor.addEventListener('input', () => {
    let p = Number(el.setFloor.value);
    if (!Number.isFinite(p)) p = 50;
    p = Math.max(0, Math.min(100, Math.round(p)));
    state.settings.oralFloor = p / 100;
    el.floorValue.textContent = `${p} %`;
    persistSettings();
  });

  el.setAutoPlay.addEventListener('change', () => {
    state.settings.autoPlay = el.setAutoPlay.checked;
    persistSettings();
  });
  el.setSlow.addEventListener('change', () => {
    state.settings.slow = el.setSlow.checked;
    persistSettings();
    const slowBtn = $('#btnSlow');
    if (slowBtn) {
      slowBtn.setAttribute('aria-pressed', String(state.settings.slow));
      const cb = slowBtn.querySelector('input');
      if (cb) cb.checked = state.settings.slow;
    }
    if (state.phase === 'answer' && state.current?.task === 'listen_translate' && state.audioUnlocked && !isQuiet()) playCurrentAudio();
  });
  el.setWhisperModel.addEventListener('change', () => {
    state.settings.whisperModel = el.setWhisperModel.value;
    persistSettings();
    refreshWhisperCacheBadge();
  });

  el.btnTestVoice.addEventListener('click', async () => {
    tts.refresh();
    updateTTSInfo();
    const res = await tts.speak('Bonjour ! Ceci est un test de la voix française.', { rate: state.settings.slow ? 0.75 : 1 });
    if (!res.ok) {
      toast(ttsErrorText(res.error), 5500);
    } else if (!res.french) {
      const used = res.voice ? `${res.voice}${res.lang ? ` (${res.lang})` : ''}` : 'voix par défaut du navigateur';
      toast(`⚠️ Test lu SANS voix française (${used}) : le navigateur utilise probablement une voix anglaise.`, 6500);
    } else {
      toast(`Voix française utilisée : ${res.voice} (${res.lang}).`);
    }
  });
  el.btnRefreshVoices.addEventListener('click', () => {
    tts.refresh();
    updateTTSInfo();
    toast('Liste des voix actualisée.');
  });
  el.btnPreloadWhisper.addEventListener('click', preloadWhisper);
  el.btnResetProgress.addEventListener('click', () => {
    if (!confirm('Réinitialiser toute la progression (tous les scores 0–10) ? Cette action est irréversible.')) return;
    scoring.resetProgress();
    state.progress = {};
    updateMastery();
    if (state.tab === 'progress') renderProgress();
    state.lastAutoPlayKey = '';
    nextCard();
    toast('Progression réinitialisée.');
  });

  el.progressSearch.addEventListener('input', renderProgress);
  el.progressFilter.addEventListener('change', renderProgress);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.settingsPanel.hidden) toggleSettings(false);
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function init() {
  el.card = $('#card');
  el.sentenceCount = $('#sentenceCount');
  el.masteryPct = $('#masteryPct');
  el.masteryFill = $('#masteryFill');
  el.masteryBar = $('#masteryBar');
  el.masteryMeta = $('#masteryMeta');
  el.settingsPanel = $('#settingsPanel');
  el.btnSettings = $('#btnSettings');
  el.tabPractice = $('#tabPractice');
  el.tabProgress = $('#tabProgress');
  el.practiceView = $('#practiceView');
  el.progressView = $('#progressView');
  el.progressSummary = $('#progressSummary');
  el.progressList = $('#progressList');
  el.progressSearch = $('#progressSearch');
  el.progressFilter = $('#progressFilter');
  el.setQuiet = $('#setQuiet');
  el.setAutoPlay = $('#setAutoPlay');
  el.setSlow = $('#setSlow');
  el.setThreshold = $('#setThreshold');
  el.thresholdValue = $('#thresholdValue');
  el.setFloor = $('#setFloor');
  el.floorValue = $('#floorValue');
  el.setWhisperModel = $('#setWhisperModel');
  el.ttsInfo = $('#ttsInfo');
  el.sttInfo = $('#sttInfo');
  el.whisperCacheBadge = $('#whisperCacheBadge');
  el.whisperProgress = $('#whisperProgress');
  el.whisperProgressFill = $('#whisperProgressFill');
  el.whisperProgressLabel = $('#whisperProgressLabel');
  el.btnTestVoice = $('#btnTestVoice');
  el.btnRefreshVoices = $('#btnRefreshVoices');
  el.btnPreloadWhisper = $('#btnPreloadWhisper');
  el.btnResetProgress = $('#btnResetProgress');
  el.toast = $('#toast');

  state.progress = scoring.loadProgress();
  state.settings = scoring.loadSettings();

  tts.onChange(handleTTSChange);
  whisper.onEvent(handleWhisperEvent);

  bindStaticEvents();
  syncSettingsUI();
  refreshWhisperCacheBadge();
  render(); // loading state

  try {
    const res = await fetch(new URL('../data/sentences.json', import.meta.url), { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || !data.length) throw new Error('Fichier de phrases vide ou invalide');
    state.items = data;
    state.byId = new Map(data.map((it) => [it.id, it]));
    el.sentenceCount.textContent = String(data.length);
    updateMastery();
    nextCard();
  } catch (err) {
    state.phase = 'error';
    state.loadError = String(err?.message || err);
    render();
  }
}

init();
