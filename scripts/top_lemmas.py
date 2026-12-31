"""Select the top 1000 clean French lemmas from Lexique 3.83 (by film+book lemma frequency)."""
import csv, json, re

LEX = '/tmp/opencode/Lexique383.tsv'
# Vulgar / slurs / interjections / clitic artefacts we do not want in a learner deck.
BLOCK = {
    # vulgar / insulting
    'foutre','putain','merde','cul','con','gueule','pute','bordel','connerie','salaud','salope','chier','baiser','flic','fric','diable',
    # interjections / onomatopoeia (not usable in 4-10 word concrete sentences)
    'oh','ah','eh','euh','hein','ouais','allô','tiens','pardon','merde','voilà','voici','merci','ok','cool','super','sympa','d accord',
    # clitic / letter artefacts
    'j','t','l','m','i','a','est','mme','mr','dr','d\'','l\'','s\'','t\'',
    # religion / archaic
    'seigneur','dieu',
}

def clean_lemma(l):
    return bool(re.fullmatch(r"[a-zàâäçéèêëîïôöùûüÿœæ'-]+", l)) and l not in BLOCK

rows = list(csv.DictReader(open(LEX, encoding='utf-8'), delimiter='\t'))
best = {}
for r in rows:
    lem = r['lemme'].strip()
    if not lem: continue
    try: f = float(r['freqlemfilms2'] or 0) + float(r['freqlemlivres'] or 0)
    except ValueError: f = 0
    cg = r['cgram']
    if lem not in best or f > best[lem][0]:
        best[lem] = (f, cg)

BASE = {'NOM':'n','VER':'v','ADJ':'adj','ADV':'adv','PRE':'prep','CON':'conj','AUX':'aux'}
PREFIX = {'art':'art','pro':'pron','adj':'adj','adv':'adv'}
def pos_of(cg):
    if cg in BASE: return BASE[cg]
    if ':' in cg and cg.split(':')[0].lower() in PREFIX: return PREFIX[cg.split(':')[0].lower()]
    return None
items = [(lem, f, pos_of(cg)) for lem,(f,cg) in best.items() if f > 0 and clean_lemma(lem)]
items = [it for it in items if it[2]]
items.sort(key=lambda x: -x[1])
top = items[:1000]
json.dump([{'lemma': l, 'pos': p, 'freq': round(f,1)} for l,f,p in top], open('data/top1000.json','w'), ensure_ascii=False, indent=0)
if __name__ == '__main__':
    print(len(items), len(top))
    for i in range(0, 1000, 10):
        print(f"{i+1:4d}: " + ", ".join(f"{x[0]}({x[2]})" for x in top[i:i+10]))
