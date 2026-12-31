#!/usr/bin/env python3
"""Build data/sentences.json from scripts/raw/*.txt via validation + greedy set cover.

Raw format: one sentence per line,  French sentence ||| English translation
Blank lines and lines starting with '#' are ignored.

Pipeline:
  1. Lemmatise every French token with the Lexique-derived forms map.
  2. Reject sentences with unknown tokens, out-of-list lemmas, bad length or duplicates.
  3. Greedy set cover: repeatedly pick the sentence covering the most uncovered
     lemmas, until every top-1000 lemma is covered (or no sentence can help).
  4. Prune redundant sentences (minimum-ish cover), assign ids.
  5. Write data/sentences.json and print a report.
"""
import glob, json, os, re, sys
from collections import OrderedDict

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from fr_lexicon import (TOP, TOP_LEMMAS, TOP_SET, lemmatize_text, tokenize)  # noqa: E402

RAW_DIR = os.path.join(HERE, 'raw')
OUT = os.path.join(ROOT, 'data', 'sentences.json')
MIN_WORDS, MAX_WORDS = 4, 10


def norm_answer(text):
    t = text.lower().replace('’', "'")
    t = re.sub(r'[.,;:!?«»"“”()…]', ' ', t)
    return re.sub(r'\s+', ' ', t).strip()


def load_raw():
    seen = set()
    entries = []
    for path in sorted(glob.glob(os.path.join(RAW_DIR, '*.txt'))):
        for lineno, line in enumerate(open(path, encoding='utf-8'), 1):
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            if '|||' not in line:
                print(f'  ! malformed {os.path.basename(path)}:{lineno}: {line[:60]}')
                continue
            l2, l1 = [x.strip() for x in line.split('|||', 1)]
            key = norm_answer(l2)
            if key in seen:
                continue
            seen.add(key)
            entries.append({'l2': l2, 'l1': l1, 'src': f'{os.path.basename(path)}:{lineno}'})
    return entries


def analyse(e):
    """Attach lemmas/words or a rejection reason."""
    toks = tokenize(e['l2'])
    e['words'] = len(toks)
    e['lemmas'] = []
    problems = []
    from fr_lexicon import lemma_candidates
    for tok in toks:
        cands = [lm for lm in lemma_candidates(tok) if lm in TOP_SET]
        if not cands:
            problems.append(f'unknown/out-of-list token "{tok}"')
            continue
        for lm in cands:
            if lm not in e['lemmas']:
                e['lemmas'].append(lm)
    if not (MIN_WORDS <= e['words'] <= MAX_WORDS):
        problems.append(f'length {e["words"]} outside {MIN_WORDS}-{MAX_WORDS} words')
    if not e['l1'] or len(e['l1'].split()) < 3:
        problems.append('missing/too-short English translation')
    e['problem'] = '; '.join(problems) if problems else None
    return e


def greedy_cover(pool):
    remaining = set(TOP_LEMMAS)
    chosen = []
    while remaining:
        best, best_key = None, None
        for i, e in enumerate(pool):
            gain = len(set(e['lemmas']) & remaining)
            if gain == 0:
                continue
            # maximise gain, then prefer shorter sentences (denser), then raw order
            key = (gain, -e['words'], -i)
            if best_key is None or key > best_key:
                best, best_key = e, key
        if best is None:
            break
        chosen.append(best)
        remaining -= set(best['lemmas'])
    return chosen, remaining


def solve_cover(pool, force_greedy=False):
    """Minimum-ish set cover. Uses an exact ILP (scipy/HiGHS) when available, else greedy."""
    if not force_greedy:
        try:
            import numpy as np
            from scipy.optimize import milp, LinearConstraint, Bounds
            from scipy.sparse import csc_matrix
            idx = {lm: i for i, lm in enumerate(TOP_LEMMAS)}
            rows, cols = [], []
            for j, e in enumerate(pool):
                for lm in e['lemmas']:
                    rows.append(idx[lm]); cols.append(j)
            A = csc_matrix((np.ones(len(rows)), (rows, cols)), shape=(len(TOP_LEMMAS), len(pool)))
            res = milp(c=np.ones(len(pool)),
                       constraints=LinearConstraint(A, lb=1, ub=np.inf),
                       integrality=np.ones(len(pool)), bounds=Bounds(0, 1),
                       options={'time_limit': 90})
            if res.x is not None:
                chosen = [pool[j] for j in range(len(pool)) if res.x[j] > 0.5]
                covered = set().union(*[set(e['lemmas']) for e in chosen]) if chosen else set()
                missing = [lm for lm in TOP_LEMMAS if lm not in covered]
                print(f'ILP set cover: {len(chosen)} sentences (status {res.status})')
                return chosen, set(missing)
        except ImportError:
            print('scipy not available, falling back to greedy cover')
        except Exception as exc:  # pragma: no cover
            print('ILP failed, falling back to greedy cover:', exc)
    return greedy_cover(pool)


def prune(chosen):
    """Drop sentences whose lemmas are all covered elsewhere."""
    counts = {}
    for e in chosen:
        for lm in set(e['lemmas']):
            counts[lm] = counts.get(lm, 0) + 1
    kept = []
    for e in reversed(chosen):
        if all(counts[lm] > 1 for lm in set(e['lemmas'])):
            for lm in set(e['lemmas']):
                counts[lm] -= 1
        else:
            kept.append(e)
    return list(reversed(kept))


def main():
    force_greedy = '--greedy' in sys.argv
    entries = [analyse(e) for e in load_raw()]
    valid = [e for e in entries if not e['problem']]
    rejected = [e for e in entries if e['problem']]
    print(f'raw: {len(entries)}  valid: {len(valid)}  rejected: {len(rejected)}')
    for e in rejected:
        print(f'  REJECT [{e["src"]}] {e["problem"]}: {e["l2"]}')

    chosen, remaining = solve_cover(valid, force_greedy)
    print(f'cover: {len(chosen)} sentences, uncovered lemmas: {len(remaining)}')
    if remaining:
        ordered = [lm for lm in TOP_LEMMAS if lm in remaining]
        print('UNCOVERED (' + str(len(ordered)) + '): ' + ', '.join(ordered))

    chosen = prune(chosen)
    covered = set()
    for e in chosen:
        covered |= set(e['lemmas'])
    print(f'after prune: {len(chosen)} sentences, covered {len(covered)}/1000 lemmas')
    missing = [lm for lm in TOP_LEMMAS if lm not in covered]
    if missing:
        print('MISSING AFTER PRUNE: ' + ', '.join(missing))

    out = []
    for i, e in enumerate(chosen, 1):
        sid = f's{i:03d}'
        lemmas = sorted(set(e['lemmas']), key=lambda lm: TOP_LEMMAS.index(lm) if lm in TOP_LEMMAS else 999)
        out.append(OrderedDict([
            ('id', sid),
            ('l2', e['l2']),
            ('l1', e['l1']),
            ('lemmas', lemmas),
        ]))

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write('\n')
    size = os.path.getsize(OUT)
    print(f'wrote {OUT}: {len(out)} sentences, {size/1024:.1f} KB')
    if missing:
        sys.exit(1)


if __name__ == '__main__':
    main()
