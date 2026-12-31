// Browser speech-to-text via the Web Speech API (SpeechRecognition / webkitSpeechRecognition).
// No model download, no storage: the browser handles recognition (Chrome, Edge, Safari).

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

/**
 * Listen once with the browser's SpeechRecognition (Quebec French fr-CA by default).
 * Resolves to { text, alternatives: [{ transcript, confidence }], engine: 'browser' }.
 * Requests up to 5 alternatives; the app grades the best one against the expected sentence.
 */
export function listenBrowser({ lang = 'fr-CA', timeoutMs = 10000, onInterim, onState } = {}) {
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
      const text = (finalText || interimText).trim();
      if (text) finish(null, text);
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
