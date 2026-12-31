#!/usr/bin/env python3
"""Validate data/sentences.json against the top-1000 lemma list and sentence rules."""
import json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from fr_lexicon import TOP_LEMMAS, TOP_SET, lemma_candidates, tokenize  # noqa: E402

DATA = os.path.join(ROOT, 'data', 'sentences.json')
MIN_WORDS, MAX_WORDS = 4, 10


def norm_answer(text):
    t = text.lower().replace('’', "'")
    t = re.sub(r'[.,;:!?«»"“”()…]', ' ', t)
    return re.sub(r'\s+', ' ', t).strip()


def main():
    data = json.load(open(DATA, encoding='utf-8'))
    errors, warnings = [], []
    seen_l2 = {}
    seen_ids = set()
    covered = set()

    if not isinstance(data, list) or not data:
        print('FAIL: sentences.json is empty or not a list')
        sys.exit(1)

    for i, e in enumerate(data):
        sid = e.get('id')
        tag = f'[{sid or i}]'
        if not sid or sid in seen_ids:
            errors.append(f'{tag} missing or duplicate id')
        seen_ids.add(sid)
        for key in ('l2', 'l1', 'lemmas'):
            if key not in e or not e[key]:
                errors.append(f'{tag} missing field {key}')

        l2, l1 = e.get('l2', ''), e.get('l1', '')
        toks = tokenize(l2)
        if not (MIN_WORDS <= len(toks) <= MAX_WORDS):
            errors.append(f'{tag} length {len(toks)} outside {MIN_WORDS}-{MAX_WORDS}: {l2}')
        if len(l1.split()) < 3:
            errors.append(f'{tag} English translation too short: {l1}')
        key = norm_answer(l2)
        if key in seen_l2:
            errors.append(f'{tag} duplicate sentence of {seen_l2[key]}: {l2}')
        seen_l2[key] = sid

        got = []
        for tok in toks:
            cands = [lm for lm in lemma_candidates(tok) if lm in TOP_SET]
            if not cands:
                errors.append(f'{tag} token not in top-1000 vocabulary: "{tok}" in {l2}')
                continue
            for lm in cands:
                if lm not in got:
                    got.append(lm)
        declared = set(e.get('lemmas', []))
        if declared != set(got):
            errors.append(f'{tag} lemmas mismatch: declared {sorted(declared - set(got))} / computed {sorted(set(got) - declared)}')
        if not declared <= TOP_SET:
            errors.append(f'{tag} lemmas outside top-1000: {sorted(declared - TOP_SET)}')
        covered |= declared

        if l2.strip() == l1.strip():
            errors.append(f'{tag} l2 == l1')

    missing = [lm for lm in TOP_LEMMAS if lm not in covered]
    if missing:
        errors.append(f'{len(missing)} lemmas not covered: {", ".join(missing)}')

    size = os.path.getsize(DATA)
    print(f'sentences: {len(data)}  ids: {len(seen_ids)}  covered lemmas: {len(covered)}/1000')
    print(f'file size: {size / 1024:.1f} KB ({size} bytes)')
    if warnings:
        for w in warnings[:20]:
            print('WARN', w)
    if errors:
        print(f'FAIL: {len(errors)} error(s)')
        for err in errors[:40]:
            print(' -', err)
        sys.exit(1)
    print('OK: dataset is valid')


if __name__ == '__main__':
    main()
