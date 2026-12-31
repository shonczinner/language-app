# Écoute & Écris — French listening, dictation & writing drills

A tiny static app (GitHub Pages friendly, **~210 KB uncompressed / ~52 KB gzipped over the wire**) for drilling
French with **1,000 lemmas**, a **rolling 10-attempt score** per sentence × task, zero-storage
browser TTS, and a two-tier STT router with a cached Whisper fallback.

## What is implemented

| Plan item | Where |
|---|---|
| Offline dataset pipeline (Lexique top-1000 lemmas → validated sentences → minimum set cover) | `scripts/top_lemmas.py`, `scripts/make_lexicon.py`, `scripts/fr_lexicon.py`, `scripts/build_dataset.py`, `scripts/validate_dataset.py`, `scripts/raw/*.txt` |
| Dataset | `data/sentences.json` — **528 sentences, 1000/1000 lemmas covered, 96 KB** |
| Rolling 10-attempt scorer `0–10` per sentence × task + overall mastery + weighted sampling | `js/scoring.js`, tests in `tests/core.test.mjs` |
| Core UI: two-stage Question 1 (French dictation → English translation) and Question 2 (French written translation → oral confirmation), quiet mode, progress panel, settings | `index.html`, `css/styles.css`, `js/app.js` |
| Zero-storage TTS via `window.speechSynthesis`, 0.75× slow mode, French-voice selection (`fr`, `fr-FR`, `fr_CA`…) and prominent warnings when no French voice exists | `js/tts.js`, `js/app.js`, `css/styles.css` |
| STT tier 1: browser `SpeechRecognition` / `webkitSpeechRecognition` | `js/stt.js` (`listenBrowser`) |
| STT tier 2: Transformers.js Whisper in a module Web Worker (WebGPU → WASM fallback), Hugging Face CDN weights, browser cache, progress bar + cache indicator | `js/whisper-worker.js`, `js/stt.js` (`WhisperClient`, `startRecording`, `blobTo16kMono`) |
| Accent-insensitive grading, display always with accents, word-level fuzzy Levenshtein, binary pass/fail with configurable threshold (default 80 %, no manual override) | `js/normalize.js` |
| GitHub Pages workflow | `.github/workflows/pages.yml` |

## Using the app

Open the site (see *Run locally* or *Deploy*), then:

- **Entraînement** — one drill at a time, drawn by weighted sampling
  `weight = (1 − p)² + 0.02`; a `0/10` combo is ~50× more likely than a `10/10` one
  (0.02 floor so mastered items still resurface occasionally). The same sentence is never
  shown twice in a row when alternatives exist.
- **Réglages** — quiet mode, pass threshold (default 80 %), slow mode, auto-play, voice
  status/test, Whisper model + preload, reset progress.
- **Progression** — overall mastery, mastered / in-progress / untouched combo counts,
  per-task score totals, and the filterable list of all 528 sentences with both badges.

### Question types

Each sentence has **two questions**, each with **two stages**. A question counts as right
(`1`) only when **both stages are right at the same time**; otherwise it counts `0`.
Each stage is graded against its expected text with the configurable similarity threshold
(`Réglages → Seuil de réussite`, default **80 %**, range 50–100 %). There is **no borderline
state and no manual override**: below the threshold is simply wrong. Feedback with both
stages, similarities and correctly accented answers is always shown after the attempt — or
immediately after **Passer**, which records `0` and reveals the expected answers.

1. **Question 1 — `listen_translate` (Dictée → traduction)**
   - **Stage 1 — Dictée française**: hear the French sentence (browser TTS, **▶ Écouter**,
     optional **🐢 0,75×**, replay available in stage 2 too) → type the French you heard.
     Submitting moves to stage 2 without revealing anything.
   - **Stage 2 — Traduction anglaise**: type the English translation of the sentence you
     heard → both stages are graded together (French vs `l2`, English vs `l1`).
   - Pass requires dictation **and** translation to reach the threshold. A wrong dictation
     still lets you complete the translation stage.
2. **Question 2 — `read_speak` (Traduction écrite → oral)**
   - **Stage 1 — Traduction française**: the English sentence `l1` is shown (optional
     one-word hint) → type the French translation `l2`. Submitting moves to stage 2
     without revealing anything.
   - **Stage 2 — Confirmation orale**: read the French sentence aloud. Browser
     SpeechRecognition is tried first (0 MB); if unsupported or it fails with a recoverable
     error, the recording goes to the Whisper worker (CDN + browser cache). The transcript
     is graded against `l2` with the same threshold.
   - Pass requires written French **and** oral check to reach the threshold. Written
     French is still completed even if it is wrong; **Passer l’oral** records `0` and shows
     both stage results.

**Mode silencieux** *(Réglages)* turns off TTS and STT completely:
- Question 1 becomes read French `l2` → type the English translation (single stage).
- Question 2 becomes read English `l1` → type the French translation (single stage, no oral).

The two independent `0–10` rolling scores per sentence still live in the
`listen_translate` and `read_speak` slots.

### Accents

Typing without accents is never penalised: `ete` matches `été`, `ca` matches `ça`,
`oeur` matches `cœur`; case, punctuation, apostrophes and hyphens are also normalised
(`l eau` = `l'eau` = `leau`, `peut etre` = `peut-être`). **The expected answer is always
displayed with its proper accents**, and when only accents/punctuation differed the
feedback says so explicitly.

### Word bank

There is intentionally **no visible word bank**: all writing answers are free typing.
The dataset schema only carries `id`, `l2`, `l1`, `lemmas`.

## Scoring engine

`localStorage` key `langapp.v1.progress`:

```json
{
  "s001": {
    "listen_translate": [0,0,0,0,0,0,0,0,0,0],
    "read_speak": [0,0,0,0,0,0,0,0,0,0]
  }
}
```

- On each graded attempt: `history.push(result); history.shift();` where result ∈ {0, 1}.
- `score = sum(history)` ∈ `0…10`, `p = score / 10`.
- Starts at 0; first right → 1; ten straight rights → 10; one miss at 10 → 9.
- A question is recorded only once, after both stages have been attempted (or skipped):
  `1` only if every stage passed, otherwise `0`. A skipped question records `0` and shows
  the expected answers.
- Overall mastery = `Σ scores / (N × 2 × 10)`.
- Badges: `Dictée → EN 3/10` and `Écris + oral 4/10` (or `Lis → EN` / `Écris en FR` in quiet
  mode) are shown on every card, and for every sentence in the Progression view.

## Dataset pipeline

Source of truth for the vocabulary: **Lexique 3.83** (French film + book frequencies),
filtered to a clean top-1000 lemma list (`data/top1000.json`, POS: nouns, verbs, adjectives,
adverbs, pronouns, prepositions, conjunctions, articles). Vulgar/insulting words, pure
interjections and clitic artefacts (`j'`, `l'`, `s'`…) are excluded and replaced by the next
clean lemmas. `data/lexicon_forms.json` is a compact inflected-form → lemma map (10.5k forms,
240 KB) derived from Lexique so validation works offline.

`scripts/raw/*.txt` contains **752 hand-written candidate sentences** (4–10 words, each with
an English translation), written against the allowed lemma list. `scripts/build_dataset.py`:

1. Lemmatises every token (elisions `l'`, `j'`, `qu'`… resolve to `le`, `je`, `que`;
   ambiguous forms such as `est`, `suis`, `été`, `partie` contribute all their possible
   top-1000 lemmas).
2. Rejects sentences with unknown/out-of-list tokens, length outside 4–10 words, missing
   translation, or duplicates.
3. Solves **minimum set cover** over the 1,000 lemmas (ILP via `scipy.optimize.milp`/HiGHS
   when SciPy is available, greedy fallback otherwise), then prunes any redundant sentence.
4. Orders sentences by first appearance in the thematic raw files and assigns ids
   `s001…`.

Result: **528 sentences**, every one 4–10 words and natural, covering **1000/1000 lemmas**.
This is higher than the original 180–250 target: with a hard 4–10-word limit and only ~3.5
content lemmas per natural sentence, any exact cover of 1,000 lemmas needs several hundred
sentences (the ILP proves 528 is the minimum for this candidate pool). The file is still
only 96 KB, so the published site stays far under the 2 MB target.

```bash
# regenerate top-1000 list (needs Lexique383.tsv in /tmp/opencode or set LEXIQUE_TSV)
python3 scripts/top_lemmas.py
python3 scripts/make_lexicon.py
# rebuild sentences.json (exact ILP if scipy is importable, else greedy)
python3 scripts/build_dataset.py
# validate: coverage, length, vocabulary, duplicates
python3 scripts/validate_dataset.py
```

## Run locally

```bash
python3 -m http.server 8080      # or: npm run serve
# open http://localhost:8080
```

An HTTP server is required (ES modules + `fetch` of `data/sentences.json` do not work from
`file://`).

Tests (pure scoring + normalisation logic, Node 20+):

```bash
node --test tests/*.test.mjs     # or: npm test
```

## Deploy to GitHub Pages

The repo is a static site; `.github/workflows/pages.yml` runs the unit tests and dataset
validation, stages only `index.html`, `css/`, `js/`, `data/sentences.json` and `.nojekyll`
into `_site/`, and deploys that artifact with `actions/deploy-pages`.

One-time setup on GitHub: **Settings → Pages → Build and deployment → Source: GitHub
Actions**, then push to `main` (or run the workflow manually).

Published footprint: `index.html` + `css/styles.css` + `js/*.js` + `data/sentences.json`
≈ **210 KB uncompressed** (~52 KB gzipped on the wire; measured cold load 1.6 s, warm
reload 1.0 s on GitHub Pages), well below the 1 GB site / 2 MB repo guidelines. Whisper weights are
**never** committed: they stream from `https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0`
(Transformers.js v4) and the model `onnx-community/whisper-tiny` (or `-base` / `-small`)
from the Hugging Face CDN, then live in the browser Cache Storage bucket
`transformers-cache` (about 60–75 MB for tiny q8). The UI shows download progress and a
cache indicator; **Précharger Whisper** fetches the model ahead of time.

### STT routing details

1. Browser tries `SpeechRecognition` / `webkitSpeechRecognition` (`fr-FR`, 10 s timeout).
2. If unsupported, or it errors with `network`, `audio-capture`, `service-not-allowed`,
   `language-not-supported` or `start-failed`, the app records up to 10 s with
   `MediaRecorder` (button toggles ⏹ stop), decodes to 16 kHz mono Float32, and sends it to
   the Whisper worker.
3. Worker tries WebGPU + fp16 when `navigator.gpu` yields an adapter; otherwise (or on
   failure) WASM + q8. Progress events drive the progress bar.
4. `not-allowed` (microphone permission) and `no-speech` are reported directly instead of
   downloading a model; the user can retry or continue without a mic.

## Browser notes / limits

- TTS quality depends on installed French voices (Android/iOS/macOS/Windows usually have
  one; some Linux setups and Firefox installs have none). The app selects a French voice
  by BCP 47 tag (`fr`, `fr-FR`, `fr-CA`, `fr_FR`…), preferring `fr-FR`, and:
  - on every listening card the audio row shows the selected voice (`Prêt · voix : … (fr-FR)`)
    or, when none exists, a persistent orange warning box **before** playback:
    “Aucune voix française détectée… la phrase risque d’être lue avec une voix anglaise
    (fréquent avec Firefox)” plus the same warning in the status line and a toast;
  - after playback it reports the voice actually used when the browser exposes it, or
    states explicitly that the sentence was read **without** a French voice, and maps
    `language-unavailable` / `voice-unavailable` / `network` errors to clear messages;
  - Firefox sometimes populates `getVoices()` a moment after load, so playback waits up
    to 700 ms for voices before warning; **Réglages → Tester la voix** reports the voice
    actually used.
  - To get French speech in Firefox, install a French voice in the OS (Windows: add
    Français (France) with speech; macOS: System Settings → Accessibility → Spoken
    Content → Manage Voices → French; Linux: install `speech-dispatcher` with
    `espeak-ng`/`festival`/Piper), then press **Rafraîchir** in Réglages — or use
    Chrome/Edge.
- Chrome's `SpeechRecognition` sends audio to Google's servers; it is free and zero-storage
  but may be unavailable offline — that is what the Whisper fallback is for. Firefox
  typically lacks `SpeechRecognition` and goes straight to Whisper.
- Whisper Tiny on WASM is CPU-bound (a few seconds to tens of seconds per clip depending
  on the device); Base/Small are more accurate but heavier. Recording stops automatically
  after 10 s; tap ⏹ to stop earlier.
- Progress lives only in this browser's `localStorage`; there is no account or backend.
