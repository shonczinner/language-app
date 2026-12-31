"""Build data/lexicon_forms.json: orthographic form -> lemmas (top 1000 only), ordered by frequency.

Source: Lexique 3.83 (http://www.lexique.org). Run once; the compact JSON is committed so
`build_dataset.py` works offline without the 25 MB TSV.
"""
import csv, json, os, sys

LEX = os.environ.get('LEXIQUE_TSV', '/tmp/opencode/Lexique383.tsv')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
top = json.load(open(os.path.join(ROOT, 'data/top1000.json')))
allowed = {t['lemma'] for t in top}

forms = {}
rows = list(csv.DictReader(open(LEX, encoding='utf-8'), delimiter='\t'))
for r in rows:
    lem = r['lemme'].strip()
    if lem not in allowed:
        continue
    ortho = r['ortho'].strip().lower()
    if not ortho:
        continue
    try:
        f = float(r['freqfilms2'] or 0) + float(r['freqlivres'] or 0)
    except ValueError:
        f = 0.0
    forms.setdefault(ortho, {})
    # keep best frequency per (ortho, lemma)
    if lem not in forms[ortho] or f > forms[ortho][lem]:
        forms[ortho][lem] = f

out = {}
for ortho, lem_freq in sorted(forms.items()):
    ordered = sorted(lem_freq.items(), key=lambda kv: (-kv[1], kv[0]))
    out[ortho] = [l for l, _ in ordered]

path = os.path.join(ROOT, 'data/lexicon_forms.json')
json.dump(out, open(path, 'w'), ensure_ascii=False, separators=(',', ':'))
print(f'{len(out)} forms for {len(allowed)} lemmas -> {path} ({os.path.getsize(path)//1024} KB)')
