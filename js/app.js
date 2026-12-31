import { TTS } from './tts.js';
import {
  WhisperClient, listenBrowser, browserSTTSupported, shouldFallbackToWhisper,
  startRecording, blobTo16kMono, whisperCacheStatus,
} from './stt.js';
import { gradeAnswer, normalizeAnswer } from './normalize.js';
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
  phase: 'loading',       // loading | error | answer | borderline | oral | result
  lastResult: null,
  borderline: null,
  lastScoreChange: null,
  writePassed: false,
  writtenText: '',
  oralInterim: '',
  oralError: null,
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
// Labels / HTML bits
// ---------------------------------------------------------------------------
function listenTaskLabel() {
  return state.settings.listenMode === 'dictation' ? 'Dictée' : 'Écoute → EN';
}
function taskLabel(task) {
  return task === 'listen_translate' ? listenTaskLabel() : 'Écris & parle';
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

/** Idle audio status for a listen answer card: shows the voice or a warning. */
function syncIdleAudioStatus() {
  if (!state.current || state.current.task !== 'listen_translate' || state.phase !== 'answer' || state.ttsPlaying) return;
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
  if (state.current?.task === 'listen_translate' && !state.ttsIssueMsg) {
    setVoiceWarning(currentVoiceWarning());
  }
  syncIdleAudioStatus();
}

function showVoiceToast(msg) {
  if (state.lastVoiceToast === msg) return;
  state.lastVoiceToast = msg;
  toast(msg, 6500);
}

async function playCurrentAudio() {
  if (!state.current || state.current.task !== 'listen_translate') return;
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

  const rate = state.settings.slow ? 0.75 : 1;
  const st = tts.status();
  const before = currentVoiceWarning();
  state.ttsPlaying = true;
  if (!st.voice) {
    // Warn BEFORE speaking: silently reading French with an English voice is the bug.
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
  if (!state.current || state.current.task !== 'listen_translate') return;
  if (!state.settings.autoPlay || !state.audioUnlocked) return;
  if (state.lastAutoPlayKey === state.comboKey) return;
  state.lastAutoPlayKey = state.comboKey;
  playCurrentAudio();
}

// ---------------------------------------------------------------------------
// Card: picking the next drill
// ---------------------------------------------------------------------------
function nextCard() {
  if (!state.items.length) return;
  cancelOral(false);
  const prevId = state.current?.item?.id ?? null;
  const pick = scoring.pickCombo(state.progress, state.items, { excludeId: prevId });
  if (!pick) return;
  state.current = { item: state.byId.get(pick.id), task: pick.task, phase: 'answer' };
  state.comboKey = `${pick.id}:${pick.task}`;
  state.phase = 'answer';
  state.lastResult = null;
  state.borderline = null;
  state.lastScoreChange = null;
  state.writePassed = false;
  state.writtenText = '';
  state.oralInterim = '';
  state.oralError = null;
  state.listening = false;
  state.listenEngine = null;
  state.busy = false;
  state.recorder = null;
  state.hintShown = false;
  state.ttsPlaying = false;
  state.ttsIssueMsg = null;
  render();
  maybeAutoPlay();
  focusAnswer();
}

function focusAnswer() {
  if (state.phase !== 'answer') return;
  const input = $('#answerInput');
  if (input) {
    input.focus({ preventScroll: true });
    // On touch devices, do not pop the keyboard automatically.
    if (window.matchMedia?.('(pointer: coarse)').matches) input.blur();
  }
}

function skipCard() {
  cancelOral(false);
  nextCard();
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
}

// ---------------------------------------------------------------------------
// Grading + transitions
// ---------------------------------------------------------------------------
function targetForListen() {
  return state.settings.listenMode === 'dictation' ? state.current.item.l2 : state.current.item.l1;
}

function submitAnswer() {
  if (state.phase !== 'answer' || !state.current) return;
  const input = $('#answerInput');
  const userText = (input?.value || '').trim();
  if (!userText) { input?.focus(); return; }
  const { item, task } = state.current;

  if (task === 'listen_translate') {
    const target = targetForListen();
    const g = gradeAnswer(userText, target);
    if (g.verdict === 'borderline') {
      state.borderline = { kind: 'listen', sim: g.similarity, userText };
      state.phase = 'borderline';
      render();
      return;
    }
    const result = g.verdict === 'pass' ? 1 : 0;
    recordResult('listen_translate', result);
    state.lastResult = { kind: 'listen', verdict: g.verdict, sim: g.similarity, userText, recorded: result };
    state.phase = 'result';
    render();
    return;
  }

  // read_speak — written French translation first
  const g = gradeAnswer(userText, item.l2);
  if (g.verdict === 'borderline') {
    state.borderline = { kind: 'read-written', sim: g.similarity, userText };
    state.phase = 'borderline';
    render();
    return;
  }
  if (g.verdict === 'fail') {
    recordResult('read_speak', 0);
    state.lastResult = { kind: 'read', verdict: 'fail', sim: g.similarity, userText, recorded: 0 };
    state.phase = 'result';
    render();
    return;
  }
  // Written answer accepted -> confirm orally
  state.writePassed = true;
  state.writtenText = userText;
  state.oralInterim = '';
  state.oralError = null;
  state.phase = 'oral';
  render();
}

function decideBorderline(decision) {
  const b = state.borderline;
  if (!b || !state.current) return;
  const { item } = state.current;

  if (decision === 'retry') {
    if (b.kind === 'oral') {
      state.phase = 'oral';
      state.oralError = null;
      state.oralInterim = '';
      state.borderline = null;
      render();
      return;
    }
    state.phase = 'answer';
    state.borderline = null;
    state.lastResult = null;
    render();
    focusAnswer();
    return;
  }

  const result = decision === 'pass' ? 1 : 0;

  if (b.kind === 'listen') {
    recordResult('listen_translate', result);
    state.lastResult = { kind: 'listen', verdict: result ? 'pass' : 'fail', sim: b.sim, userText: b.userText, recorded: result, borderline: true };
    state.phase = 'result';
    render();
  } else if (b.kind === 'read-written') {
    if (result === 1) {
      state.writePassed = true;
      state.writtenText = b.userText;
      state.oralInterim = '';
      state.oralError = null;
      state.phase = 'oral';
      render();
    } else {
      recordResult('read_speak', 0);
      state.lastResult = { kind: 'read', verdict: 'fail', sim: b.sim, userText: b.userText, recorded: 0, borderline: true };
      state.phase = 'result';
      render();
    }
  } else if (b.kind === 'oral') {
    recordResult('read_speak', result);
    state.lastResult = {
      kind: 'read', verdict: result ? 'pass' : 'fail', sim: b.sim, userText: state.writtenText,
      oralText: b.userText, engine: b.engine, recorded: result, borderline: true,
    };
    state.phase = 'result';
    render();
  }
}

function continueAfterResult() {
  nextCard();
}

function skipOral() {
  if (!state.current || state.current.task !== 'read_speak') return;
  cancelOral();
  const { item } = state.current;
  recordResult('read_speak', 1);
  state.lastResult = { kind: 'read', verdict: 'pass', sim: 1, userText: state.writtenText, oralText: null, engine: 'none', recorded: 1, oralSkipped: true };
  state.phase = 'result';
  render();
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
      return 'Micro refusé ou indisponible. Autorise le microphone dans le navigateur, ou continue sans micro.';
    case 'audio-capture':
      return 'Aucun microphone détecté. Branche un micro, ou continue sans micro.';
    case 'no-speech':
      return 'Aucune parole détectée. Réessaie en parlant plus fort.';
    case 'unsupported':
      return 'La reconnaissance vocale n’est pas supportée par ce navigateur.';
    case 'whisper-worker':
      return 'Whisper n’a pas pu être chargé (CDN bloqué ou hors-ligne ?). Vérifie la connexion, ou continue sans micro.';
    case 'whisper':
      return `Whisper a échoué : ${err.message || 'erreur inconnue'}. Tu peux réessayer ou continuer sans micro.`;
    default:
      return `Erreur de reconnaissance vocale (${code}). Tu peux réessayer ou continuer sans micro.`;
  }
}

async function startOral() {
  if (!state.current || state.current.task !== 'read_speak' || state.phase !== 'oral' || state.busy) return;
  const { item } = state.current;
  const runId = ++state.oralRunId;
  state.busy = true;
  state.oralError = null;
  state.oralInterim = '';
  state.listening = true;
  state.listenEngine = browserSTTSupported() ? 'browser' : 'recorder';
  renderOralPanelState();

  let rec = null;
  try {
    if (browserSTTSupported()) {
      try {
        rec = await listenBrowser({
          lang: 'fr-FR',
          timeoutMs: 10000,
          onInterim: (text) => { if (runId === state.oralRunId) { state.oralInterim = text; setInterim(text); } },
        });
      } catch (err) {
        if (runId !== state.oralRunId) return;
        state.listening = false;
        if (!shouldFallbackToWhisper(err)) throw err;
        setSttStatus(`Reconnaissance du navigateur indisponible (${err.code}) — bascule sur Whisper…`);
        rec = await runWhisperCapture(runId);
      }
    } else {
      rec = await runWhisperCapture(runId);
    }
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.listenEngine = null;
    state.recorder = null;
    if (!rec || !rec.text || !rec.text.trim()) {
      state.oralError = 'Aucune parole détectée. Réessaie en parlant plus fort.';
      render();
      return;
    }
    finishOral(rec);
  } catch (err) {
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.listenEngine = null;
    state.recorder = null;
    state.oralError = oralErrorMessage(err);
    render();
  }
}

async function runWhisperCapture(runId) {
  const model = state.settings.whisperModel;
  state.listening = true;
  state.listenEngine = 'recorder';
  renderOralPanelState();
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
  setSttStatus(`Transcription avec Whisper ${shortModel(model)}…`);
  setOralProgress(4, 'Décodage de l’enregistrement…');
  const audio = await blobTo16kMono(blob);
  if (runId !== state.oralRunId) return null;
  const text = await whisper.transcribe(audio, { model, language: 'fr' });
  if (runId !== state.oralRunId) return null;
  setOralProgress(100, 'Transcription terminée');
  refreshWhisperCacheBadge();
  return { text, engine: 'whisper' };
}

function finishOral(rec) {
  const { item } = state.current;
  const g = gradeAnswer(rec.text, item.l2);
  const base = {
    kind: 'read', sim: g.similarity, userText: state.writtenText,
    oralText: rec.text, engine: rec.engine,
  };
  if (g.verdict === 'borderline') {
    state.borderline = { kind: 'oral', sim: g.similarity, userText: rec.text, engine: rec.engine };
    state.phase = 'borderline';
    render();
    return;
  }
  const result = g.verdict === 'pass' ? 1 : 0;
  recordResult('read_speak', result);
  state.lastResult = { ...base, verdict: g.verdict, recorded: result };
  state.phase = 'result';
  render();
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
  else statusText = browserSTTSupported()
    ? 'Prêt · le navigateur reconnaît la parole (0 Mo) ; Whisper prend le relais en cas d’échec.'
    : 'Prêt · reconnaissance du navigateur indisponible, Whisper sera utilisé (CDN + cache navigateur).';

  const canStop = state.busy && engine === 'recorder';
  const micLabel = state.busy
    ? (canStop ? '⏹ Arrêter l’enregistrement' : '⏳ Écoute en cours…')
    : '🎙️ Parler';
  const micDisabled = state.busy && !canStop;

  return `
    <div class="oral-panel" id="oralPanelSlotInner">
      <h3>🎤 Confirme à l’oral</h3>
      <p class="sub">Lis la phrase française à voix haute. La reconnaissance vocale compare ce que tu dis à la phrase attendue (seuil 80 %, accents et ponctuation ignorés).</p>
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
        <button class="btn btn-small btn-ghost" id="btnSkipOral" type="button" ${state.busy ? 'disabled' : ''}>Continuer sans micro (valide l’écrit)</button>
      </div>
    </div>`;
}

function bindOralPanel() {
  const mic = $('#btnMic');
  if (mic) mic.addEventListener('click', onMicClick);
  const skip = $('#btnSkipOral');
  if (skip) skip.addEventListener('click', skipOral);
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
  const top = `
    <div class="card-top">
      <span class="task-chip ${isListen ? '' : 'read'}">${
        isListen
          ? (state.settings.listenMode === 'dictation' ? '🎧 Dictée — écoute et écris en français' : '🎧 Écoute et traduis en anglais')
          : '✍️ Traduis en français, puis confirme à l’oral'
      }</span>
      <div class="score-pair">
        ${badgeHTML(item.id, 'listen_translate', { current: task === 'listen_translate' })}
        ${badgeHTML(item.id, 'read_speak', { current: task === 'read_speak' })}
      </div>
    </div>`;

  let body = '';
  if (state.phase === 'answer') body = isListen ? answerListenHTML(item) : answerReadHTML(item);
  else if (state.phase === 'borderline') body = borderlineHTML(item);
  else if (state.phase === 'oral') body = oralPhaseHTML(item);
  else if (state.phase === 'result') body = resultHTML(item, task);

  root.innerHTML = top + body;
  bindCardEvents();
  if (state.phase === 'answer' && isListen) {
    // Show the selected French voice, or a clear warning when none exists.
    state.ttsIssueMsg = null;
    setVoiceWarning(currentVoiceWarning());
    syncIdleAudioStatus();
  }
}

function answerListenHTML(item) {
  const dictation = state.settings.listenMode === 'dictation';
  return `
    <p class="prompt">${dictation ? 'Écoute la phrase, puis écris-la en français.' : 'Écoute la phrase, puis écris sa traduction en anglais.'}
      <small>${dictation ? 'La traduction anglaise s’affiche après vérification.' : 'La phrase française originale s’affiche après vérification.'} Accents non pénalisés.</small>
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
      <label class="answer-label" for="answerInput">${dictation ? 'Ta réponse en français' : 'Ta réponse en anglais'}</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="${dictation ? 'fr' : 'en'}" placeholder="${dictation ? 'Écris la phrase entendue…' : 'Écris la traduction anglaise…'}">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">Vérifier</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">Passer</button>
      </div>
    </form>`;
}

function answerReadHTML(item) {
  const hint = state.hintShown
    ? `<span class="hint-text">La phrase commence par <strong>${esc(firstWord(item.l2))}</strong>…</span>`
    : '';
  return `
    <p class="prompt">Traduis cette phrase en français, puis confirme à l’oral.
      <small>Écris d’abord la traduction, puis enregistre-toi en la lisant à voix haute.</small>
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

function compareRowsHTML(expected, userText, { expectedLabel = 'Réponse attendue', userLabel = 'Ta réponse', accentNote = '' } = {}) {
  return `
    <div class="answer-compare">
      <div class="compare-row"><span class="lbl">${esc(expectedLabel)}</span><span class="val expected" lang="fr">${esc(expected)}${accentNote ? `<span class="accent-note">${esc(accentNote)}</span>` : ''}</span></div>
      <div class="compare-row"><span class="lbl">${esc(userLabel)}</span><span class="val" lang="fr">${esc(userText)}</span></div>
    </div>`;
}

function accentNoteFor(userText, expected) {
  if (!normalizeAnswer(userText) || normalizeAnswer(userText) !== normalizeAnswer(expected)) return '';
  if (userText.trim() === expected.trim()) return '';
  return 'Accents / casse / ponctuation ignorés à la correction : la forme correcte est affichée ci-dessus.';
}

function borderlineHTML(item) {
  const b = state.borderline;
  if (!b) return '';
  const label = b.kind === 'oral'
    ? 'Transcription orale'
    : (b.kind === 'listen' ? (state.settings.listenMode === 'dictation' ? 'Ta dictée' : 'Ta traduction') : 'Ta traduction');
  const what = b.kind === 'oral'
    ? 'La transcription orale est proche de la phrase attendue.'
    : 'Ta réponse est proche de la réponse attendue.';
  return `
    <div class="feedback borderline">
      <h3>🤏 Presque ! <span class="pct-pill">${pct(b.sim)}</span></h3>
      <p style="margin:0 0 8px">${esc(what)} Seuil de réussite : 80 %. Tu peux réessayer (aucun essai n’est enregistré) ou décider de compter cet essai comme juste ou faux.</p>
      <div class="answer-compare">
        <div class="compare-row"><span class="lbl">${esc(label)}</span><span class="val">${esc(clip(b.userText))}</span></div>
      </div>
      ${b.kind === 'oral' ? `<div class="info small" style="margin-top:8px">Moteur : ${esc(engineLabel(b.engine))}</div>` : ''}
      <div class="feedback-actions">
        <button class="btn" id="btnRetry" type="button">↺ Réessayer</button>
        <button class="btn btn-good" id="btnForcePass" type="button">Compter juste</button>
        <button class="btn btn-danger" id="btnForceFail" type="button">Compter faux</button>
      </div>
    </div>`;
}

function oralPhaseHTML(item) {
  const writtenNote = state.writePassed ? `
    <div class="feedback pass" style="margin-top:0;margin-bottom:14px">
      <h3>✓ Écrit juste</h3>
      <div class="answer-compare">
        <div class="compare-row"><span class="lbl">Ta phrase</span><span class="val">${esc(state.writtenText)}</span></div>
      </div>
    </div>` : '';
  return `
    <p class="prompt">Traduis cette phrase en français, puis confirme à l’oral.
      <small>L’écrit est validé : passe à la confirmation orale.</small>
    </p>
    <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
    ${writtenNote}
    <div id="oralPanelSlot">${oralPanelHTML()}</div>`;
}

function resultHTML(item, task) {
  const r = state.lastResult;
  if (!r) return '';
  const sc = state.lastScoreChange;
  const scoreLine = sc
    ? `Score ${taskLabel(sc.task)} : ${sc.before}/10 → ${sc.after}/10 (${sc.delta >= 0 ? '+' : ''}${sc.delta})`
    : '';
  const scoreUpsert = (id) => `<div class="score-change" id="${id}">${esc(scoreLine)}</div>`;

  if (r.kind === 'listen') {
    const dictation = state.settings.listenMode === 'dictation';
    const expected = dictation ? item.l2 : item.l1;
    const note = accentNoteFor(r.userText, expected);
    const meaning = dictation
      ? `<div class="translation"><strong>Traduction :</strong> <span lang="en">${esc(item.l1)}</span></div>`
      : `<div class="translation"><strong>Phrase française :</strong> <span lang="fr">${esc(item.l2)}</span></div>`;
    const extra = r.borderline ? ' <span class="pct-pill">compté manuellement</span>' : '';
    return `
      <div class="feedback ${r.verdict}">
        <h3>${r.verdict === 'pass' ? '✅ Juste !' : '❌ Pas tout à fait'} <span class="pct-pill">${pct(r.sim)}</span>${extra}</h3>
        ${compareRowsHTML(expected, r.userText, { accentNote: note, expectedLabel: 'Réponse attendue', userLabel: 'Ta réponse' })}
        ${meaning}
        <div class="feedback-actions">
          <button class="btn btn-big" id="btnContinue" type="button">Continuer →</button>
          <button class="btn btn-ghost" id="btnReplay" type="button">🔊 Réécouter</button>
          ${scoreUpsert('scoreChange')}
        </div>
      </div>`;
  }

  // read_speak result
  const writtenOK = r.verdict === 'pass' || (r.borderline && r.recorded === 1);
  const oralNote = r.oralSkipped
    ? `<div class="translation">Confirmation orale ignorée — l’écrit validé compte comme juste.</div>`
    : (r.oralText != null ? `
      <div class="answer-compare" style="margin-top:10px">
        <div class="compare-row"><span class="lbl">Attendu</span><span class="val expected" lang="fr">${esc(item.l2)}${accentNoteFor(r.oralText, item.l2) ? `<span class="accent-note">${esc(accentNoteFor(r.oralText, item.l2))}</span>` : ''}</span></div>
        <div class="compare-row"><span class="lbl">Écrit</span><span class="val">${esc(r.userText)}</span></div>
        <div class="compare-row"><span class="lbl">Oral</span><span class="val">${esc(clip(r.oralText))} <span class="engine-tag">${esc(engineLabel(r.engine))}</span></span></div>
      </div>` : '');
  const title = r.verdict === 'pass'
    ? (r.oralText != null ? '✅ Écrit et oral justes !' : '✅ Juste !')
    : '❌ Pas encore';
  const explain = r.verdict === 'pass'
    ? ''
    : (r.oralText == null
      ? `<p style="margin:8px 0 0">La traduction écrite attendue était : <strong lang="fr">${esc(item.l2)}</strong>.</p>`
      : `<p style="margin:8px 0 0">${writtenOK ? 'L’écrit était juste, mais la confirmation orale n’a pas atteint 80 %.' : 'La traduction écrite n’a pas atteint 80 %.'} La phrase attendue est <strong lang="fr">${esc(item.l2)}</strong>.</p>`);
  return `
    <div class="feedback ${r.verdict}">
      <h3>${title} <span class="pct-pill">${r.borderline ? 'compté manuellement · ' : ''}${r.oralText != null ? `oral ${pct(r.sim)}` : `écrit ${pct(r.sim)}`}</span></h3>
      <div class="source-sentence source-en" lang="en" style="font-size:1.05rem;margin-top:4px">${esc(item.l1)}</div>
      ${r.verdict === 'pass' && r.oralText != null ? `<div class="answer-compare" style="margin-top:10px"><div class="compare-row"><span class="lbl">Attendu</span><span class="val expected" lang="fr">${esc(item.l2)}</span></div></div>` : ''}
      ${oralNote}
      ${explain}
      <div class="feedback-actions">
        <button class="btn btn-big" id="btnContinue" type="button">Continuer →</button>
        ${scoreUpsert('scoreChange')}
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
    $('#answerInput')?.addEventListener('input', () => { /* placeholder for future live hints */ });
  }
  $('#btnPlay')?.addEventListener('click', () => { state.audioUnlocked = true; playCurrentAudio(); });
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
  $('#btnSkip')?.addEventListener('click', skipCard);
  $('#btnHint')?.addEventListener('click', () => { state.hintShown = true; render(); focusAnswer(); });
  $('#btnRetry')?.addEventListener('click', () => decideBorderline('retry'));
  $('#btnForcePass')?.addEventListener('click', () => decideBorderline('pass'));
  $('#btnForceFail')?.addEventListener('click', () => decideBorderline('fail'));
  $('#btnContinue')?.addEventListener('click', continueAfterResult);
  $('#btnReplay')?.addEventListener('click', () => { state.audioUnlocked = true; playCurrentAudio(); });
  if ($('#oralPanelSlot')) bindOralPanel();
  if (state.phase === 'answer' && state.current?.task === 'read_speak') {
    // bind hint button was already done above
  }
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
  const listenMax = state.items.length * scoring.WINDOW;
  el.progressSummary.innerHTML = `
    <div class="summary-card"><div class="k">Maîtrise globale</div><div class="v">${Math.round(sum.mastery * 100)} %</div><div class="s">${sum.totalScore} / ${sum.maxScore} points</div></div>
    <div class="summary-card"><div class="k">Combos maîtrisés</div><div class="v">${sum.mastered} / ${combos}</div><div class="s">10/10 sur 10 essais</div></div>
    <div class="summary-card"><div class="k">En cours</div><div class="v">${sum.learning}</div><div class="s">score entre 1 et 9</div></div>
    <div class="summary-card"><div class="k">Intacts</div><div class="v">${sum.untouched}</div><div class="s">jamais réussis (score 0)</div></div>
    <div class="summary-card"><div class="k">${esc(listenTaskLabel())}</div><div class="v">${sum.perTask.listen_translate} / ${listenMax}</div><div class="s">total des scores listen</div></div>
    <div class="summary-card"><div class="k">Écris &amp; parle</div><div class="v">${sum.perTask.read_speak} / ${listenMax}</div><div class="s">total des scores read_speak</div></div>`;

  const q = (el.progressSearch?.value || '').trim().toLowerCase();
  const filter = el.progressFilter?.value || 'all';
  let rows = '';
  let count = 0;
  for (const item of state.items) {
    if (!matchesFilter(item, filter)) continue;
    if (q && !(item.l2.toLowerCase().includes(q) || item.l1.toLowerCase().includes(q) || item.id.includes(q))) continue;
    count++;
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
  $$('input[name="listenMode"]').forEach((r) => { r.checked = r.value === s.listenMode; });
  el.setAutoPlay.checked = !!s.autoPlay;
  el.setSlow.checked = !!s.slow;
  el.setWhisperModel.value = s.whisperModel;
  updateTTSInfo();
  const browserOK = browserSTTSupported();
  el.sttInfo.textContent = browserOK
    ? 'Reconnaissance du navigateur : disponible (0 Mo). Whisper sert de secours automatique en cas d’échec réseau ou d’indisponibilité.'
    : 'Reconnaissance du navigateur : indisponible sur ce navigateur. Whisper (CDN + cache) sera utilisé automatiquement.';
  el.sttInfo.dataset.warn = browserOK ? '' : '1';
}

function bindStaticEvents() {
  el.tabPractice.addEventListener('click', () => showTab('practice'));
  el.tabProgress.addEventListener('click', () => showTab('progress'));
  el.btnSettings.addEventListener('click', () => toggleSettings());

  document.addEventListener('pointerdown', () => { state.audioUnlocked = true; }, { once: true, capture: true });

  $$('input[name="listenMode"]').forEach((r) => r.addEventListener('change', () => {
    if (!r.checked) return;
    state.settings.listenMode = r.value;
    persistSettings();
    state.lastAutoPlayKey = '';
    if (state.current && state.current.task === 'listen_translate' && (state.phase === 'answer' || state.phase === 'borderline')) {
      tts.stop();
      state.ttsPlaying = false;
      state.ttsIssueMsg = null;
      state.phase = 'answer';
      state.borderline = null;
      render();
    }
    if (state.tab === 'progress') renderProgress();
  }));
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
    if (state.phase === 'answer' && state.current?.task === 'listen_translate' && state.audioUnlocked) playCurrentAudio();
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
  el.setAutoPlay = $('#setAutoPlay');
  el.setSlow = $('#setSlow');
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
