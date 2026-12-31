// Zero-storage browser TTS via window.speechSynthesis.
// Voices load asynchronously; we prefer a real French voice when one exists.

export class TTS {
  constructor() {
    this.synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    this.voices = [];
    this.frVoice = null;
    this.supported = !!(this.synth && typeof SpeechSynthesisUtterance !== 'undefined');
    this._listeners = new Set();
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
    const list = this.synth.getVoices() || [];
    this.voices = list;
    const french = list.filter((v) => /^fr\b/i.test(v.lang || ''));
    // Prefer fr-FR, then any French voice, then a named high-quality voice when available.
    const preferred = ['fr-FR', 'fr-CA', 'fr-BE', 'fr-CH'];
    french.sort((a, b) => {
      const ia = preferred.indexOf((a.lang || '').replace('_', '-'));
      const ib = preferred.indexOf((b.lang || '').replace('_', '-'));
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    this.frVoice = french[0] || null;
    this._emit();
  }

  /** Force a refresh (some browsers populate voices only after a user gesture). */
  refresh() { this._loadVoices(); }

  status() {
    if (!this.supported) return { supported: false, voice: null, lang: null, total: 0, frenchCount: 0 };
    const frenchCount = this.voices.filter((v) => /^fr\b/i.test(v.lang || '')).length;
    return {
      supported: true,
      voice: this.frVoice ? this.frVoice.name : null,
      lang: this.frVoice ? this.frVoice.lang : null,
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
   * Returns a Promise that resolves when speech ends (or immediately on error).
   */
  speak(text, { rate = 1, onStart, onEnd } = {}) {
    if (!this.supported) return Promise.resolve(false);
    this.stop();
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { onEnd?.(ok); } catch { /* ignore */ }
        resolve(ok);
      };
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.lang = this.frVoice?.lang || 'fr-FR';
        if (this.frVoice) u.voice = this.frVoice;
        u.rate = Math.max(0.5, Math.min(1.5, rate));
        u.pitch = 1;
        u.volume = 1;
        u.onstart = () => { try { onStart?.(); } catch { /* ignore */ } };
        u.onend = () => finish(true);
        u.onerror = (e) => {
          // 'interrupted'/'canceled' happen when we call stop() to replay: not a real error.
          const err = e?.error || 'error';
          finish(err !== 'interrupted' && err !== 'canceled' ? false : true);
        };
        this.synth.speak(u);
        // Safety net for browsers that occasionally never fire onend.
        setTimeout(() => { if (!done && !this.synth.speaking) finish(true); }, Math.max(4000, text.length * 180));
      } catch {
        finish(false);
      }
    });
  }
}
