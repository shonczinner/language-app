// Zero-storage browser TTS via window.speechSynthesis.
// Voices load asynchronously; we prefer a real French voice when one exists and
// report explicitly when no French voice is available (Firefox may otherwise
// read French sentences with the default English voice without any error).

/** True for BCP 47 French tags such as fr, fr-FR, fr-CA, fr_FR. */
export function isFrenchLang(lang) {
  return /^fr(?:[-_]|$)/i.test(String(lang || '').trim());
}

function normalizeLang(lang) {
  return String(lang || '').trim().replace('_', '-');
}

function isFrenchVoice(v) {
  if (!v) return false;
  if (v.lang) return isFrenchLang(v.lang);
  // Rare voices without a lang tag: fall back to an explicit French name.
  return /french|fran[cç]ais/i.test(v.name || '');
}

export const DEFAULT_PREFERRED_LANGS = ['fr-CA', 'fr-FR', 'fr-BE', 'fr-CH'];

export class TTS {
  constructor() {
    this.synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    this.voices = [];
    this.frVoice = null;
    this.preferred = DEFAULT_PREFERRED_LANGS.slice();
    this.supported = !!(this.synth && typeof SpeechSynthesisUtterance !== 'undefined');
    this._listeners = new Set();
    this._waiters = new Set();
    this.lastResult = null;
    if (this.supported) {
      this._loadVoices();
      if (typeof this.synth.addEventListener === 'function') {
        this.synth.addEventListener('voiceschanged', () => this._loadVoices());
      } else {
        this.synth.onvoiceschanged = () => this._loadVoices();
      }
    }
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) { try { fn(this.status()); } catch { /* ignore */ } } }

  _loadVoices() {
    if (!this.supported) return;
    const list = Array.from(this.synth.getVoices() || []);
    this.voices = list;
    const french = list.filter(isFrenchVoice);
    // Follow this.preferred order (Quebec fr-CA first by default), then any other French voice.
    const preferred = this.preferred;
    french.sort((a, b) => {
      const ia = preferred.indexOf(normalizeLang(a.lang));
      const ib = preferred.indexOf(normalizeLang(b.lang));
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const prev = this.frVoice;
    this.frVoice = french[0] || null;
    if (this.voices.length > 0 || this.frVoice) {
      for (const fn of Array.from(this._waiters)) fn();
    }
    // Only notify when something meaningful changed (avoids render loops).
    const prevKey = prev ? `${prev.name}|${prev.lang}` : '';
    const nextKey = this.frVoice ? `${this.frVoice.name}|${this.frVoice.lang}` : '';
    if (prevKey !== nextKey || this.voices.length) this._emit();
  }

  /** Preferred French accents, most wanted first (e.g. Quebec fr-CA, then France fr-FR). */
  setPreferredLangs(langs) {
    this.preferred = Array.isArray(langs) && langs.length ? langs.map(normalizeLang) : DEFAULT_PREFERRED_LANGS.slice();
    this._loadVoices();
  }

  /** Force a refresh (some browsers populate voices only after a user gesture). */
  refresh() { this._loadVoices(); }

  /**
   * Some browsers (notably Firefox on first use) populate getVoices() a moment
   * after load. Wait briefly for any voices to appear so we do not wrongly warn
   * or speak with the wrong voice.
   */
  waitForVoices(timeoutMs = 700) {
    if (!this.supported || this.frVoice || this.voices.length > 0) return Promise.resolve(this.status());
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._waiters.delete(finish);
        resolve(this.status());
      };
      const timer = setTimeout(finish, timeoutMs);
      this._waiters.add(finish);
      this._loadVoices();
    });
  }

  status() {
    if (!this.supported) {
      return { supported: false, voice: null, lang: null, total: 0, frenchCount: 0 };
    }
    const frenchCount = this.voices.filter(isFrenchVoice).length;
    return {
      supported: true,
      voice: this.frVoice ? this.frVoice.name : null,
      lang: this.frVoice ? normalizeLang(this.frVoice.lang) : null,
      total: this.voices.length,
      frenchCount,
    };
  }

  stop() {
    try { this.synth?.cancel(); } catch { /* ignore */ }
  }

  /**
   * Speak French text. Must be called from a user gesture the first time
   * (mobile Safari / Chrome autoplay policies).
   *
   * Resolves to { ok, error, voice, lang, french, requestedLang }:
   *  - ok: false when the browser reported a real error
   *  - french: whether the voice actually used is a French voice
   */
  speak(text, { rate = 1, onStart, onEnd } = {}) {
    if (!this.supported) {
      const res = { ok: false, error: 'unsupported', voice: null, lang: null, french: false, requestedLang: 'fr-FR' };
      this.lastResult = res;
      try { onEnd?.(res); } catch { /* ignore */ }
      return Promise.resolve(res);
    }
    this.stop();
    const chosen = this.frVoice;
    const requestedLang = chosen ? normalizeLang(chosen.lang || this.preferred[0] || 'fr-CA') : (this.preferred[0] || 'fr-CA');
    const result = {
      ok: true,
      error: null,
      voice: chosen ? chosen.name : null,
      lang: requestedLang,
      french: !!chosen,
      requestedLang,
    };

    return new Promise((resolve) => {
      let done = false;
      const finish = (ok, error = null) => {
        if (done) return;
        done = true;
        result.ok = ok;
        result.error = error;
        this.lastResult = result;
        try { onEnd?.(result); } catch { /* ignore */ }
        resolve(result);
      };
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.lang = requestedLang;
        if (chosen) u.voice = chosen;
        u.rate = Math.max(0.5, Math.min(1.5, rate));
        u.pitch = 1;
        u.volume = 1;
        u.onstart = () => {
          // If the browser exposes the voice it actually picked, trust that.
          const actual = u.voice;
          if (actual) {
            const actualName = actual.name || result.voice;
            const actuallyFrench = isFrenchVoice(actual);
            // Keep "french" true only if the attached voice really is French
            // (or if the browser gives us no usable metadata at all).
            if (actual.lang || actual.name) {
              result.voice = actualName;
              result.lang = normalizeLang(actual.lang || result.lang);
              result.french = actuallyFrench;
            }
          }
          try { onStart?.(result); } catch { /* ignore */ }
        };
        u.onend = () => finish(true);
        u.onerror = (e) => {
          // 'interrupted'/'canceled' happen when we call stop() to replay: not a real error.
          const err = e?.error || 'error';
          if (err === 'interrupted' || err === 'canceled') finish(true);
          else finish(false, err);
        };
        this.synth.speak(u);
        // Safety net for browsers that occasionally never fire onend.
        setTimeout(() => { if (!done && !this.synth.speaking) finish(true); }, Math.max(4000, text.length * 180));
      } catch (e) {
        finish(false, String(e?.message || e));
      }
    });
  }
}
