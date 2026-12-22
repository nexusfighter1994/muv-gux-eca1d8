"""Old and new scoring on the same model and pictures. usage: python test_image_cache.py <old service.py> <folder with jpg/png>"""
import base64, copy, importlib.machinery, importlib.util, sys, threading, time
from collections import OrderedDict
from pathlib import Path
import service as new
spec = importlib.util.spec_from_file_location('old_service', sys.argv[1], loader=importlib.machinery.SourceFileLoader('old_service', sys.argv[1])); old = importlib.util.module_from_spec(spec); spec.loader.exec_module(old)
files = [f for f in sorted(Path(sys.argv[2]).rglob('*')) if f.suffix.lower() in ('.jpg', '.png')]; files = files[::max(1, len(files) // 10)][:10]
raws = [base64.b64encode(f.read_bytes()).decode() for f in files]
def payload(order, q, neg): return dict(query=q, candidates=[dict(id=str(n), image_base64=raws[i], metadata=dict(i=i)) for n, i in enumerate(order)], queries=['a car on a road'], negative_queries=neg)
a = new.Ranker(); b = copy.copy(a); b.__class__ = old.Ranker; b.text_cache, b.text_cache_lock = OrderedDict(), threading.Lock()
worst = 0
for order, q, neg in (([0, 1, 2, 3, 4], 'dark screen with a box', ['logo']), ([3, 1, 7, 3, 8, 0], 'Text on a slide', []), (list(range(len(raws))), 'red sports car', ['text', 'logo'])):
    out = []
    for module, ranker in ((old, b), (new, a)):
        query, cands, options, mode = module.validate_payload(payload(order, q, neg)); t = time.time(); r = ranker.rank(query, cands, options=options, mode=mode); out.append({x['id']: x for x in r['results']}); print(module.__name__, len(order), 'pictures %.1f s' % (time.time() - t), 'order', [x['id'] for x in r['results']], flush=True)
    for k, x in out[0].items():
        y = out[1][k]; assert x['metadata'] == y['metadata'] and x.keys() == y.keys()
        for f in ('score', 'positive_score'): worst = max(worst, abs(x[f] - y[f]))
        worst = max([worst] + [abs(p - q) for p, q in zip(x['query_scores'], y['query_scores'])])
print('largest difference', worst, 'hits', a.image_hits, 'misses', a.image_misses); assert worst <= 2e-6 and a.image_hits > 0
