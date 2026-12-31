"""Lightweight French lemmatiser driven by the compact Lexique-derived forms map."""
import json, os, re, unicodedata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FORMS = json.load(open(os.path.join(ROOT, 'data/lexicon_forms.json')))
TOP = json.load(open(os.path.join(ROOT, 'data/top1000.json')))
TOP_LEMMAS = [t['lemma'] for t in TOP]
TOP_SET = set(TOP_LEMMAS)

# Elided clitics -> full lemma in the top-1000 list.
ELISION = {
    "j'": 'je', "m'": 'me', "t'": 'te', "s'": 'se', "l'": 'le', "n'": 'ne',
    "d'": 'de', "c'": 'ce', "qu'": 'que', "jusqu'": 'jusque', "lorsqu'": 'lorsque',
    "puisqu'": 'puisque', "quoiqu'": 'quoique', "quelqu'": 'quelque',
}
# Compounds that must stay a single token (apostrophe or hyphen).
SPECIAL_COMPOUNDS = {l for l in TOP_LEMMAS if ("'" in l or '-' in l)}
SPECIAL_COMPOUNDS |= {"aujourd'hui", "quelqu'un", "quelqu'une", "quelqu'unes", "quelqu'uns"}

_WORD = re.compile(r"[a-zàâäçéèêëîïôöùûüÿœæ]+(?:['’][a-zàâäçéèêëîïôöùûüÿœæ]+)*(?:-[a-zàâäçéèêëîïôöùûüÿœæ]+)*")


def normalize(text):
    return (text.replace('’', "'").replace('–', '-').replace('—', '-')).lower()


def tokenize(text):
    """Split French text into lemmatisable surface tokens (elisions kept as 'l'' etc.)."""
    t = normalize(text)
    raw = _WORD.findall(t)
    tokens = []
    for w in raw:
        w = w.replace('’', "'")
        if w in SPECIAL_COMPOUNDS:
            tokens.append(w)
            continue
        # Elided forms: "l'eau" -> "l'" + "eau"; "aujourd'hui" already handled above.
        m = re.match(r"^([a-zàâäçéèêëîïôöùûüÿœæ]+')(.+)$", w)
        if m:
            tokens.append(m.group(1))
            rest = m.group(2)
            if rest in SPECIAL_COMPOUNDS:
                tokens.append(rest)
            elif '-' in rest:
                tokens.extend(x for x in rest.split('-') if x)
            else:
                tokens.append(rest)
            continue
        # hyphenated word: keep if known compound, else split
        if '-' in w:
            if w in SPECIAL_COMPOUNDS:
                tokens.append(w)
            else:
                tokens.extend(x for x in w.split('-') if x)
            continue
        tokens.append(w)
    return tokens


# Surface forms whose Lexique frequency ranking picks the wrong lemma for learner usage.
OVERRIDES = {
    'suis': ['être'],
}


def lemma_candidates(token):
    """All top-1000 lemmas this surface form can realise (ordered by frequency)."""
    if token in ELISION:
        return [ELISION[token]]
    if token in OVERRIDES:
        return list(OVERRIDES[token])
    if token in FORMS:
        return list(FORMS[token])
    # regular plural not listed explicitly
    if token.endswith('s') and len(token) > 3 and token[:-1] in FORMS:
        return list(FORMS[token[:-1]])
    return []


def lemmatize(token):
    """Primary lemma for display, or None if unknown."""
    c = lemma_candidates(token)
    return c[0] if c else None


def lemmatize_all(token):
    return lemma_candidates(token)


def lemmatize_text(text):
    """Return list of (token, [candidate lemmas])."""
    return [(tok, lemma_candidates(tok)) for tok in tokenize(text)]
