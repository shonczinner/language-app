import { TTS } from './tts.js';
import { listenBrowser, browserSTTSupported } from './stt.js';
import { gradeAnswer, normalizeAnswer } from './normalize.js';
import * as scoring from './scoring.js';
import { t, applyStaticI18n } from './i18n.js';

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
  settings: { ...DEFAULT_SETTINGS, lang: 'fr' },
  current: null,          // { item, task }
  comboKey: '',
  phase: 'loading',       // loading | error | answer | q1_translate | oral | result
  lastResult: null,
  lastScoreChange: null,
  q1: null,               // { dictationText }
  writtenText: '',
  oralInterim: '',
  oralError: null,
  listening: false,
  busy: false,
  hintShown: false,
  lastAutoPlayKey: '',
  oralRunId: 0,
  tab: 'practice',
  audioUnlocked: false,
  ttsPlaying: false,
  ttsIssueMsg: null,
  lastVoiceToast: '',
};

const tts = new TTS();

function L(key, vars) { return t(state.settings.lang, key, vars); }

// Cached element refs (static shell)
const el = {};

// ---------------------------------------------------------------------------
// Settings helpers / labels / HTML bits
// ---------------------------------------------------------------------------
function passThreshold() {
  const t = Number(state.settings.threshold);
  return Number.isFinite(t) && t >= 0.5 && t <= 1 ? t : DEFAULT_SETTINGS.threshold;
}
function thresholdPctLabel() {
  return `${Math.round(passThreshold() * 100)} %`;
}
function sttUnavailableAdvice() {
  return L('stt.unsupportedAdvice');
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
function frenchLocale() { return state.settings.frenchLocale === 'fr-FR' ? 'fr-FR' : 'fr-CA'; }
function ttsLangs() {
  const loc = frenchLocale();
  return [loc, loc === 'fr-CA' ? 'fr-FR' : 'fr-CA', 'fr-BE', 'fr-CH'];
}

function listenTaskLabel() {
  return isQuiet() ? L('task.listen.quiet') : L('task.listen.normal');
}
function readTaskLabel() {
  return isQuiet() ? L('task.read.quiet') : L('task.read.normal');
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
  el.masteryMeta.textContent = L('mastery.meta', { mastered: sum.mastered, total: sum.maxScore / scoring.WINDOW, learning: sum.learning });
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
  if (!st.supported) return L('tts.unsupportedFull');
  if (st.voice) return '';
  if (st.total === 0) return L('tts.noVoiceNone');
  return L('tts.noVoiceSome', { n: st.total, s: st.total > 1 ? 's' : '' });
}

function ttsErrorText(error) {
  switch (error) {
    case 'language-unavailable': return L('tts.err.languageUnavailable');
    case 'voice-unavailable': return L('tts.err.voiceUnavailable');
    case 'not-allowed': return L('tts.err.notAllowed');
    case 'synthesis-unavailable': return L('tts.err.synthesisUnavailable');
    case 'synthesis-failed': return L('tts.err.synthesisFailed');
    case 'network': return L('tts.err.network');
    case 'unsupported': return L('tts.err.unsupported');
    default: return L('tts.err.default', { error: error || '?' });
  }
}

function updateTTSInfo() {
  if (!el.ttsInfo) return;
  const st = tts.status();
  if (!st.supported) {
    el.ttsInfo.textContent = L('tts.unsupportedFull');
    el.ttsInfo.dataset.warn = '1';
    return;
  }
  if (st.voice) {
    el.ttsInfo.textContent = L('tts.info.voice', { voice: st.voice, lang: st.lang, fr: st.frenchCount, total: st.total });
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
    node.textContent = L('audio.unsupportedShort');
    node.className = 'audio-status warn';
    return;
  }
  const st = tts.status();
  if (!st.voice) {
    node.textContent = L('audio.noFrenchShort');
    node.className = 'audio-status warn';
    return;
  }
  node.textContent = L('audio.readyVoice', { voice: st.voice, lang: st.lang });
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
    setAudioStatus(L('audio.defaultNoFrench'), 'warn');
    showVoiceToast(L('toast.noFrenchBefore'));
  } else {
    state.ttsIssueMsg = null;
    setVoiceWarning('');
    setAudioStatus(rate < 1
      ? L('audio.playingSlowVoice', { voice: st.voice, lang: st.lang })
      : L('audio.playingVoice', { voice: st.voice, lang: st.lang }), 'playing');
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
        const used = res.voice ? `${res.voice}${res.lang ? ` (${res.lang})` : ''}` : L('audio.defaultVoice');
        const msg = L('audio.noFrenchUsed', { used });
        state.ttsIssueMsg = msg;
        setAudioStatus(msg, 'warn');
        setVoiceWarning(msg);
        showVoiceToast(msg);
      } else {
        state.ttsIssueMsg = null;
        setAudioStatus(L('audio.readyVoice', { voice: res.voice || L('audio.frenchWord'), lang: res.lang || 'fr' }), '');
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
  state.listening = false;
  state.busy = false;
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
  state.busy = false;
  state.listening = false;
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
  return L('note.accentIgnored');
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
        { key: 'translation', labelKey: 'stage.translationEn', expected: item.l1, user: null, pass: false, skipped: true, exact: true },
      ], { skipped: true, quiet: true, source: item.l2 });
      return;
    }
    const dict = state.q1?.dictationText ?? null;
    const stages = [];
    if (dict != null) {
      stages.push({ key: 'dictation', labelKey: 'stage.dictation', expected: item.l2, user: dict, pass: gradeWritten(dict, item.l2).pass, exact: true });
    } else {
      stages.push({ key: 'dictation', labelKey: 'stage.dictation', expected: item.l2, user: null, pass: false, skipped: true, exact: true });
    }
    stages.push({ key: 'translation', labelKey: 'stage.translationEn', expected: item.l1, user: null, pass: false, skipped: true, exact: true });
    finishQuestion('listen_translate', false, stages, { skipped: true });
    return;
  }

  // read_speak
  if (isQuiet()) {
    finishQuestion('read_speak', false, [
      { key: 'written', labelKey: 'stage.writtenFr', expected: item.l2, user: null, pass: false, skipped: true, exact: true },
    ], { skipped: true, quiet: true });
    return;
  }
  const stages = [];
  const written = state.phase === 'oral' && state.writtenText ? state.writtenText : null;
  if (written != null) {
    stages.push({ key: 'written', labelKey: 'stage.writtenFr', expected: item.l2, user: written, pass: gradeWritten(written, item.l2).pass, exact: true });
  } else {
    stages.push({ key: 'written', labelKey: 'stage.writtenFr', expected: item.l2, user: null, pass: false, skipped: true, exact: true });
  }
  stages.push({ key: 'oral', labelKey: 'stage.oral', expected: item.l2, user: null, pass: false, skipped: true });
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
          { key: 'translation', labelKey: 'stage.translationEn', expected: item.l1, user: userText, pass, exact: true },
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
        { key: 'written', labelKey: 'stage.writtenFr', expected: item.l2, user: userText, pass, exact: true },
      ], { quiet: true });
    } else {
      // Stage 1 complete -> go to oral confirmation (no grading yet).
      state.writtenText = userText;
      state.oralInterim = '';
      state.oralError = null;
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
      { key: 'dictation', labelKey: 'stage.dictation', expected: item.l2, user: dictationText, pass: dPass, exact: true },
      { key: 'translation', labelKey: 'stage.translationEn', expected: item.l1, user: userText, pass: tPass, exact: true },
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
  toast(L('toast.markedCorrect'));
}

function continueAfterResult() {
  nextCard();
}

// ---------------------------------------------------------------------------
// Oral confirmation (two-tier STT)
// ---------------------------------------------------------------------------
function engineLabel(engine) {
  if (engine === 'browser') return L('stt.engine.browser');
  return '';
}

function oralErrorMessage(err) {
  const code = err?.code || 'error';
  switch (code) {
    case 'not-allowed': return L('stt.err.notAllowed');
    case 'service-not-allowed': return L('stt.err.serviceNotAllowed');
    case 'audio-capture': return L('stt.err.audioCapture');
    case 'no-speech': return L('stt.err.noSpeech');
    case 'network': return L('stt.err.network');
    case 'language-not-supported': return L('stt.err.languageNotSupported');
    case 'unsupported': return L('stt.unsupportedAdvice');
    case 'start-failed': return L('stt.err.startFailed');
    default: return L('stt.err.default', { code });
  }
}

async function startOral() {
  if (isQuiet()) return;
  if (!state.current || state.current.task !== 'read_speak' || state.phase !== 'oral' || state.busy) return;
  if (!browserSTTSupported()) {
    state.oralError = sttUnavailableAdvice();
    render();
    return;
  }
  try { tts.stop(); } catch { /* do not record the TTS playback into the mic */ }
  const runId = ++state.oralRunId;
  state.busy = true;
  state.oralError = null;
  state.oralInterim = '';
  state.listening = true;
  renderOralPanelState();

  try {
    const lang = frenchLocale();
    const listenOnce = (code) => listenBrowser({
      lang: code,
      timeoutMs: 10000,
      onInterim: (text) => { if (runId === state.oralRunId) { state.oralInterim = text; setInterim(text); } },
    });
    let rec;
    try {
      rec = await listenOnce(lang);
    } catch (err) {
      // Selected accent not supported by this browser's recognizer -> try France French.
      if (err?.code === 'language-not-supported' && lang !== 'fr-FR' && runId === state.oralRunId) rec = await listenOnce('fr-FR');
      else throw err;
    }
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    finishBrowserOral(rec);
  } catch (err) {
    if (runId !== state.oralRunId) return;
    state.busy = false;
    state.listening = false;
    state.oralError = oralErrorMessage(err);
    render();
  }
}

/** Browser SpeechRecognition result: best of up to 5 alternatives, transcript similarity >= threshold. */
function finishBrowserOral(rec) {
  const { item } = state.current;
  const alts = (rec.alternatives && rec.alternatives.length ? rec.alternatives : [{ transcript: rec.text, confidence: null }])
    .filter((a) => a.transcript && a.transcript.trim());
  if (!alts.length) {
    state.oralError = L('stt.err.noSpeech');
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
    { key: 'written', labelKey: 'stage.writtenFr', expected: item.l2, user: state.writtenText, pass: wPass, exact: true },
    { key: 'oral', labelKey: 'stage.oral', expected: item.l2, user: best.transcript, sim: best.sim, pass: best.pass, engine: 'browser' },
  ]);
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
  const supported = browserSTTSupported();
  let statusText, statusCls = '';
  if (!supported) statusText = sttUnavailableAdvice();
  else if (state.busy) statusText = L('oral.status.listening');
  else if (state.oralError) { statusText = state.oralError; statusCls = 'error'; }
  else statusText = L('oral.status.ready', { threshold: thresholdPctLabel() });

  return `
    <div class="oral-panel" id="oralPanelSlotInner">
      <h3>${esc(L('oral.h3'))}</h3>
      <p class="sub">${esc(L('oral.sub', { threshold: thresholdPctLabel() }))}</p>
      <div class="mic-row">
        ${supported
          ? `<button class="btn btn-record ${state.busy ? 'recording' : ''}" id="btnMic" type="button" ${state.busy ? 'disabled' : ''}>
               <span class="rec-dot" aria-hidden="true"></span>${esc(state.busy ? L('oral.micBusy') : L('oral.mic'))}
             </button>`
          : ''}
        <span class="stt-status ${statusCls}" id="sttStatus">${esc(statusText)}</span>
      </div>
      <div class="stt-interim" id="sttInterim" aria-live="polite">${esc(state.busy ? state.oralInterim : '')}</div>
      <div class="fallback-actions">
        <button class="btn btn-small btn-ghost" id="btnSkipOral" type="button" ${state.busy ? 'disabled' : ''}>${esc(L('btn.skipOral'))}</button>
      </div>
    </div>`;
}

function bindOralPanel() {
  const mic = $('#btnMic');
  if (mic) mic.addEventListener('click', onMicClick);
  const skip = $('#btnSkipOral');
  if (skip) skip.addEventListener('click', skipQuestion);
}

function onMicClick() {
  if (!state.busy) startOral();
}

// ---------------------------------------------------------------------------
// Rendering the practice card
// ---------------------------------------------------------------------------
function render() {
  const root = el.card;
  if (!root) return;

  if (state.phase === 'loading') {
    root.innerHTML = `<div class="loading-card"><div>${esc(L('loading.card'))}</div></div>`;
    return;
  }
  if (state.phase === 'error') {
    root.innerHTML = `<div class="loading-card">
      <div><strong>${L('error.title')}</strong></div>
      <div class="info">${esc(state.loadError || '')}</div>
      <div class="info">${L('error.server')}</div>
      <button class="btn" id="btnReload" type="button">${esc(L('btn.retry'))}</button>
    </div>`;
    $('#btnReload')?.addEventListener('click', () => location.reload());
    return;
  }
  if (!state.current) { root.innerHTML = ''; return; }

  const { item, task } = state.current;
  const isListen = task === 'listen_translate';
  let chip;
  if (isListen) chip = isQuiet() ? L('chip.listen.quiet') : L('chip.listen.normal');
  else chip = isQuiet() ? L('chip.read.quiet') : L('chip.read.normal');
  const top = `
    <div class="card-top">
      <span class="task-chip ${isListen ? '' : 'read'}">${esc(chip)}</span>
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
      <p class="prompt">${esc(L('prompt.listen.quiet'))}
        <small>${esc(L('small.quiet'))}</small>
      </p>
      <div class="source-sentence" lang="fr">${esc(item.l2)}</div>
      <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
        <label class="answer-label" for="answerInput">${esc(L('label.enTranslation'))}</label>
        <input class="answer-input" id="answerInput" name="answer" type="text"
          inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
          lang="en" placeholder="${esc(L('placeholder.enTranslation'))}">
        <div class="answer-actions">
          <button class="btn" type="submit" id="btnCheck">${esc(L('btn.check'))}</button>
          <button class="btn btn-ghost" type="button" id="btnSkip">${esc(L('btn.skip'))}</button>
        </div>
      </form>`;
  }
  return `
    <p class="prompt">${esc(L('prompt.listen.stage1'))}
      <small>${esc(L('small.listen.stage1'))}</small>
    </p>
    <div class="audio-row">
      <button class="btn btn-big" id="btnPlay" type="button">${esc(L('btn.listen'))}</button>
      <button class="slow-toggle" id="btnSlow" type="button" aria-pressed="${state.settings.slow}">
        <input type="checkbox" ${state.settings.slow ? 'checked' : ''} tabindex="-1" aria-hidden="true"> 🐢 0,75×
      </button>
      <span class="audio-status" id="audioStatus">${esc(L('audio.ready'))}</span>
    </div>
    <div id="ttsWarning" class="voice-warning" role="alert" hidden></div>
    <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
      <label class="answer-label" for="answerInput">${esc(L('label.dictation'))}</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="fr" placeholder="${esc(L('placeholder.dictation'))}">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">${esc(L('btn.continueToTranslation'))}</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">${esc(L('btn.skip'))}</button>
      </div>
    </form>`;
}

function answerQ1TranslateHTML() {
  const dictation = state.q1?.dictationText ?? '';
  return `
    <p class="prompt">${esc(L('prompt.q1.stage2'))}
      <small>${esc(L('small.q1.stage2'))}</small>
    </p>
    <div class="mini-written"><span class="lbl">${esc(L('mini.dictation'))}</span> <span lang="fr" id="q1Dictation">${esc(dictation)}</span></div>
    <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
      <label class="answer-label" for="answerInput">${esc(L('label.q1.stage2'))}</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="en" placeholder="${esc(L('placeholder.enTranslation'))}">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">${esc(L('btn.checkBoth'))}</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">${esc(L('btn.skip'))}</button>
        <button class="btn btn-small btn-ghost" type="button" id="btnReplayStage">${esc(L('btn.replay'))}</button>
      </div>
    </form>`;
}

function readHintHTML(item) {
  if (!state.hintShown) return '';
  return `<span class="hint-text">${L('hint.startsWith', { word: `<strong>${esc(firstWord(item.l2))}</strong>` })}</span>`;
}

function answerReadHTML(item) {
  if (isQuiet()) {
    return `
      <p class="prompt">${esc(L('prompt.read.quiet'))}
        <small>${esc(L('small.quiet'))}</small>
      </p>
      <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
      <div class="hint-row">
        <button class="btn btn-small btn-ghost" id="btnHint" type="button">${esc(L('btn.hint'))}</button>
        ${readHintHTML(item)}
      </div>
      <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
        <label class="answer-label" for="answerInput">${esc(L('label.frTranslation'))}</label>
        <input class="answer-input" id="answerInput" name="answer" type="text"
          inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
          lang="fr" placeholder="${esc(L('placeholder.frTranslation'))}">
        <div class="answer-actions">
          <button class="btn" type="submit" id="btnCheck">${esc(L('btn.check'))}</button>
          <button class="btn btn-ghost" type="button" id="btnSkip">${esc(L('btn.skip'))}</button>
        </div>
      </form>`;
  }
  return `
    <p class="prompt">${esc(L('prompt.read.stage1'))}
      <small>${esc(L('small.read.stage1'))}</small>
    </p>
    <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
    <div class="hint-row">
      <button class="btn btn-small btn-ghost" id="btnHint" type="button">${esc(L('btn.hint'))}</button>
      ${readHintHTML(item)}
    </div>
    <form class="answer-form" id="answerForm" autocomplete="off" novalidate>
      <label class="answer-label" for="answerInput">${esc(L('label.q2.stage1'))}</label>
      <input class="answer-input" id="answerInput" name="answer" type="text"
        inputmode="text" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"
        lang="fr" placeholder="${esc(L('placeholder.frTranslation'))}">
      <div class="answer-actions">
        <button class="btn" type="submit" id="btnCheck">${esc(L('btn.continueToOral'))}</button>
        <button class="btn btn-ghost" type="button" id="btnSkip">${esc(L('btn.skip'))}</button>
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
  if (!tts.supported) { node.textContent = L('audio.unsupportedShort'); node.className = 'audio-status warn'; return; }
  const st = tts.status();
  if (!st.voice) { node.textContent = L('audio.noFrenchShort'); node.className = 'audio-status warn'; }
  else { node.textContent = L('oralAudio.voice', { voice: st.voice, lang: st.lang }); node.className = 'audio-status'; }
}

function playOralAudio() {
  if (isQuiet()) return;
  if (!state.current || state.phase !== 'oral') return;
  if (!tts.supported) { setOralAudioStatus(L('audio.unsupportedShort'), 'warn'); return; }
  tts.refresh();
  const rate = state.settings.slow ? 0.75 : 1;
  const st = tts.status();
  if (!st.voice) setOralAudioStatus(L('audio.defaultNoFrench'), 'warn');
  else setOralAudioStatus(rate < 1
    ? L('audio.playingSlowVoice', { voice: st.voice, lang: st.lang })
    : L('audio.playingVoice', { voice: st.voice, lang: st.lang }), 'playing');
  tts.speak(state.current.item.l2, {
    rate,
    onEnd: (res) => {
      if (state.phase !== 'oral') return;
      if (!res.ok) setOralAudioStatus(ttsErrorText(res.error), 'warn');
      else if (!res.french) setOralAudioStatus(L('audio.noFrenchUsed', { used: L('audio.defaultVoice') }), 'warn');
      else setOralAudioStatus(L('oralAudio.voice', { voice: res.voice || L('audio.frenchWord'), lang: res.lang || 'fr' }), '');
    },
  });
}

function playResultAudio() {
  if (!state.current || state.phase !== 'result') return;
  if (!tts.supported) { toast(ttsErrorText('unsupported'), 5500); return; }
  tts.refresh();
  const st = tts.status();
  if (!st.voice) showVoiceToast(L('toast.noFrenchBefore'));
  tts.speak(state.current.item.l2, {
    rate: state.settings.slow ? 0.75 : 1,
    onEnd: (res) => {
      if (!res.ok) toast(ttsErrorText(res.error), 5500);
      else if (!res.french) {
        const used = res.voice ? `${res.voice}${res.lang ? ` (${res.lang})` : ''}` : L('audio.defaultVoice');
        showVoiceToast(L('audio.noFrenchUsed', { used }));
      }
    },
  });
}

function oralPhaseHTML(item) {
  return `
    <p class="prompt">${esc(L('prompt.oral'))}
      <small>${esc(L('small.oral', { threshold: thresholdPctLabel() }))}</small>
    </p>
    <div class="source-sentence source-en" lang="en">${esc(item.l1)}</div>
    <div class="mini-written"><span class="lbl">${esc(L('mini.written'))}</span> <span lang="fr">${esc(state.writtenText)}</span></div>
    <div class="audio-row">
      <button class="btn" id="btnPlayOral" type="button">${esc(L('btn.playOralFrench'))}</button>
      <button class="slow-toggle" id="btnSlowOral" type="button" aria-pressed="${state.settings.slow}">
        <input type="checkbox" ${state.settings.slow ? 'checked' : ''} tabindex="-1" aria-hidden="true"> 🐢 0,75×
      </button>
      <span class="audio-status" id="oralAudioStatus">${esc(L('oralAudio.initial'))}</span>
    </div>
    <div id="oralPanelSlot">${oralPanelHTML()}</div>`;
}

function stageBlockHTML(st, idx) {
  const icon = st.skipped ? '⏭️' : (st.pass ? '✓' : '✗');
  const cls = st.skipped ? 'skip' : (st.pass ? 'pass' : 'fail');
  const isExact = st.exact === true;
  let pill;
  if (st.skipped) pill = `<span class="pct-pill">${esc(L('pill.passed'))}</span>`;
  else if (isExact) pill = `<span class="pct-pill">${esc(st.pass ? L('pill.exact') : L('pill.false'))}</span>`;
  else pill = `<span class="pct-pill">${pct(st.sim ?? 0)}</span>`;

  const lang = st.key === 'translation' ? 'en' : 'fr';
  const skippedText = `<em>${esc(L('skipped.placeholder'))}</em>`;
  let body = '';
  if (isExact) {
    const showUser = !st.skipped && st.user != null;
    let expectedHTML = esc(st.expected);
    let userHTML = st.skipped ? skippedText : esc(clip(st.user ?? '', 260));
    let note = '';
    if (showUser && !st.pass) {
      const d = writtenDiff(st.user, st.expected);
      expectedHTML = d.expectedHtml;
      userHTML = d.userHtml;
      note = L('note.wordsDiffer');
    } else if (showUser) {
      note = accentNoteFor(st.user, st.expected);
    }
    body = `
      <div class="compare-row"><span class="lbl">${esc(L('compare.expected'))}</span><span class="val expected" lang="${lang}">${expectedHTML}${note ? `<span class="accent-note">${esc(note)}</span>` : ''}</span></div>
      <div class="compare-row"><span class="lbl">${esc(L('compare.yourAnswer'))}</span><span class="val">${userHTML}</span></div>`;
  } else {
    let note = st.user != null ? accentNoteFor(st.user, st.expected) : '';
    let expectedHTML = esc(st.expected);
    let userVal = st.skipped ? skippedText : esc(clip(st.user ?? '', 220));
    if (!st.skipped && st.user != null && st.key === 'oral' && !st.pass) {
      const d = writtenDiff(st.user, st.expected);
      expectedHTML = d.expectedHtml;
      userVal = d.userHtml;
      note = L('note.oralDiff', { sim: pct(st.sim ?? 0), threshold: pct(passThreshold()) });
    }
    const engine = st.engine ? ` <span class="engine-tag">${esc(engineLabel(st.engine))}</span>` : '';
    body = `
      <div class="compare-row"><span class="lbl">${esc(L('compare.expected'))}</span><span class="val expected" lang="${lang}">${expectedHTML}${note ? `<span class="accent-note">${esc(note)}</span>` : ''}</span></div>
      <div class="compare-row"><span class="lbl">${esc(L('compare.heard'))}</span><span class="val">${userVal}${engine}</span></div>`;
  }

  return `
    <div class="stage-block ${cls}">
      <h4><span class="stage-icon" aria-hidden="true">${icon}</span> ${idx + 1}. ${esc(L(st.labelKey) || st.label || '')} ${pill}</h4>
      <div class="answer-compare">${body}</div>
    </div>`;
}

function resultHTML(item) {
  const r = state.lastResult;
  if (!r) return '';
  const sc = state.lastScoreChange;
  const scoreLine = sc
    ? L('score.line', { task: taskLabel(sc.task), before: sc.before, after: sc.after, delta: `${sc.delta >= 0 ? '+' : ''}${sc.delta}` })
    : '';

  const twoStages = r.stages.length > 1;
  let title;
  if (r.overridden) title = L('result.overridden');
  else if (r.pass) title = twoStages ? L('result.justTwo') : L('result.justOne');
  else title = r.skipped ? L('result.wrongSkipped') : L('result.wrong');
  const subtitle = r.overridden
    ? `<p class="result-rule">${esc(L('result.overriddenRule'))}</p>`
    : (twoStages
      ? (r.pass ? '' : `<p class="result-rule">${esc(L('result.twoStagesRule'))}</p>`)
      : '');
  const quietNote = r.quiet ? `<p class="result-rule">${esc(L('result.quietRule'))}</p>` : '';
  const pair = `
    <div class="result-pair">
      <div class="pair-row">
        <span class="lbl">${esc(L('result.actualFrench'))}</span>
        <span class="val" lang="fr">${esc(item.l2)}</span>
        ${!r.quiet ? `<button class="btn btn-small btn-ghost pair-play" id="btnResultPlay" type="button">${esc(L('btn.playFrench'))}</button>` : ''}
      </div>
      <div class="pair-row">
        <span class="lbl">${esc(L('result.actualEnglish'))}</span>
        <span class="val" lang="en">${esc(item.l1)}</span>
      </div>
    </div>`;
  const stages = r.stages.map((st, i) => stageBlockHTML(st, i)).join('');

  return `
    <div class="feedback ${r.pass ? 'pass' : 'fail'}">
      <h3>${esc(title)}</h3>
      ${subtitle}
      ${quietNote}
      ${pair}
      <div class="stage-list">${stages}</div>
      <div class="feedback-actions">
        <button class="btn btn-big" id="btnContinue" type="button">${esc(L('btn.continue'))}</button>
        ${!r.pass && !r.overridden ? `<button class="btn btn-good" id="btnMarkCorrect" type="button">${esc(L('btn.markCorrect'))}</button>` : ''}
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
  $('#btnResultPlay')?.addEventListener('click', () => { state.audioUnlocked = true; playResultAudio(); });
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
    <div class="summary-card"><div class="k">${esc(L('summary.mastery'))}</div><div class="v">${Math.round(sum.mastery * 100)} %</div><div class="s">${esc(L('summary.points', { a: sum.totalScore, b: sum.maxScore }))}</div></div>
    <div class="summary-card"><div class="k">${esc(L('summary.mastered'))}</div><div class="v">${sum.mastered} / ${combos}</div><div class="s">${esc(L('summary.attempts'))}</div></div>
    <div class="summary-card"><div class="k">${esc(L('summary.learning'))}</div><div class="v">${sum.learning}</div><div class="s">${esc(L('summary.learningSub'))}</div></div>
    <div class="summary-card"><div class="k">${esc(L('summary.untouched'))}</div><div class="v">${sum.untouched}</div><div class="s">${esc(L('summary.untouchedSub'))}</div></div>
    <div class="summary-card"><div class="k">${esc(listenTaskLabel())}</div><div class="v">${sum.perTask.listen_translate} / ${taskMax}</div><div class="s">${esc(L('summary.task1Sub'))}</div></div>
    <div class="summary-card"><div class="k">${esc(readTaskLabel())}</div><div class="v">${sum.perTask.read_speak} / ${taskMax}</div><div class="s">${esc(L('summary.task2Sub'))}</div></div>`;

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
  el.progressList.innerHTML = rows || `<li class="empty-list">${esc(L('progress.empty'))}</li>`;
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
  el.setLocale.value = frenchLocale();
  el.setAutoPlay.checked = !!s.autoPlay;
  el.setSlow.checked = !!s.slow;
  el.setThreshold.value = String(Math.round(passThreshold() * 100));
  el.thresholdValue.textContent = thresholdPctLabel();
  el.setAutoPlay.disabled = !!s.quiet;
  el.setSlow.disabled = !!s.quiet;
  el.btnTestVoice.disabled = !!s.quiet;
  el.btnLang.textContent = L('lang.switch');
  el.btnLang.setAttribute('aria-label', L('lang.switchAria'));
  updateTTSInfo();
  const browserOK = browserSTTSupported();
  el.sttInfo.textContent = s.quiet
    ? L('stt.info.quiet')
    : (browserOK ? L('stt.info.ok') : L('stt.info.missing'));
  el.sttInfo.dataset.warn = browserOK ? '' : '1';
}

/** Re-apply the selected UI language everywhere (static HTML + current view). */
function updateLanguageUI() {
  state.settings.lang = state.settings.lang === 'en' ? 'en' : 'fr';
  applyStaticI18n(state.settings.lang);
  syncSettingsUI();
  updateMastery();
  if (state.tab === 'progress') renderProgress();
  if (state.current) {
    const input = $('#answerInput');
    const saved = input ? input.value : null;
    const selStart = input && typeof input.selectionStart === 'number' ? input.selectionStart : null;
    const selEnd = input && typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
    render();
    const nextInput = $('#answerInput');
    if (nextInput && saved != null) {
      nextInput.value = saved;
      if (selStart != null) { try { nextInput.setSelectionRange(selStart, selEnd ?? selStart); } catch { /* ignore */ } }
      nextInput.focus({ preventScroll: true });
    }
  }
}

function bindStaticEvents() {
  el.tabPractice.addEventListener('click', () => showTab('practice'));
  el.tabProgress.addEventListener('click', () => showTab('progress'));
  el.btnSettings.addEventListener('click', () => toggleSettings());
  el.btnLang.addEventListener('click', () => {
    state.settings.lang = state.settings.lang === 'fr' ? 'en' : 'fr';
    persistSettings();
    updateLanguageUI();
  });

  document.addEventListener('pointerdown', () => { state.audioUnlocked = true; }, { once: true, capture: true });

  el.setQuiet.addEventListener('change', () => {
    state.settings.quiet = el.setQuiet.checked;
    persistSettings();
    syncSettingsUI();
    if (state.current) resetCurrentCard();
    if (state.tab === 'progress') renderProgress();
    toast(state.settings.quiet ? L('toast.quietOn') : L('toast.quietOff'));
  });

  el.setThreshold.addEventListener('input', () => {
    let p = Number(el.setThreshold.value);
    if (!Number.isFinite(p)) p = 90;
    p = Math.max(50, Math.min(100, Math.round(p)));
    state.settings.threshold = p / 100;
    el.thresholdValue.textContent = `${p} %`;
    persistSettings();
  });

  el.setLocale.addEventListener('change', () => {
    state.settings.frenchLocale = el.setLocale.value === 'fr-FR' ? 'fr-FR' : 'fr-CA';
    persistSettings();
    tts.setPreferredLangs(ttsLangs());
    updateTTSInfo();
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

  el.btnTestVoice.addEventListener('click', async () => {
    tts.refresh();
    updateTTSInfo();
    const res = await tts.speak('Bonjour ! Ceci est un test de la voix française.', { rate: state.settings.slow ? 0.75 : 1 });
    if (!res.ok) {
      toast(ttsErrorText(res.error), 5500);
    } else if (!res.french) {
      const used = res.voice ? `${res.voice}${res.lang ? ` (${res.lang})` : ''}` : L('audio.defaultVoice');
      toast(L('toast.testNoFrench', { used }), 6500);
    } else {
      toast(L('toast.testFrenchUsed', { voice: res.voice, lang: res.lang }));
    }
  });
  el.btnRefreshVoices.addEventListener('click', () => {
    tts.refresh();
    updateTTSInfo();
    toast(L('toast.voicesRefreshed'));
  });
  el.btnResetProgress.addEventListener('click', () => {
    if (!confirm(L('confirm.reset'))) return;
    scoring.resetProgress();
    state.progress = {};
    updateMastery();
    if (state.tab === 'progress') renderProgress();
    state.lastAutoPlayKey = '';
    nextCard();
    toast(L('toast.resetDone'));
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
  el.btnLang = $('#btnLang');
  el.practiceView = $('#practiceView');
  el.progressView = $('#progressView');
  el.progressSummary = $('#progressSummary');
  el.progressList = $('#progressList');
  el.progressSearch = $('#progressSearch');
  el.progressFilter = $('#progressFilter');
  el.setQuiet = $('#setQuiet');
  el.setLocale = $('#setLocale');
  el.setAutoPlay = $('#setAutoPlay');
  el.setSlow = $('#setSlow');
  el.setThreshold = $('#setThreshold');
  el.thresholdValue = $('#thresholdValue');
  el.ttsInfo = $('#ttsInfo');
  el.sttInfo = $('#sttInfo');
  el.btnTestVoice = $('#btnTestVoice');
  el.btnRefreshVoices = $('#btnRefreshVoices');
  el.btnResetProgress = $('#btnResetProgress');
  el.toast = $('#toast');

  state.progress = scoring.loadProgress();
  state.settings = scoring.loadSettings();
  if (state.settings.lang !== 'fr' && state.settings.lang !== 'en') {
    state.settings.lang = /^en\b/i.test(navigator.language || '') ? 'en' : 'fr';
  }

  tts.setPreferredLangs(ttsLangs());
  tts.onChange(handleTTSChange);

  bindStaticEvents();
  updateLanguageUI();
  render(); // loading state

  try {
    const res = await fetch(new URL('../data/sentences.json', import.meta.url), { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || !data.length) throw new Error(L('error.invalidData'));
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
