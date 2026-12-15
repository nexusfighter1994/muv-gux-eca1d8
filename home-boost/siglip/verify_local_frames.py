import base64
import json
import time
from service import ROOT, Ranker
from verify_http import request

paths = sorted((ROOT.parent.parent / 'vf-script-prefix-repair-20261001').glob('*-first.jpg'))[:3]
assert len(paths) == 3
candidates = [dict(id=str(i), image_base64=base64.b64encode(p.read_bytes()).decode(), metadata={}) for i,p in enumerate(paths)]
queries = ['a car racing on a road', 'a historic building', 'mountains and landscape', 'a person speaking']
ranker = Ranker(device='cpu')
deltas=[]
rows=[]
for query in queries:
    cpu = ranker.rank(query,candidates)
    status,gpu = request('/rank',dict(query=query,candidates=candidates))
    assert status == 200
    cpu_order=[x['id'] for x in cpu['results']]
    gpu_order=[x['id'] for x in gpu['results']]
    assert cpu_order==gpu_order
    scores={x['id']:x['score'] for x in cpu['results']}
    deltas.extend(abs(x['score']-scores[x['id']]) for x in gpu['results'])
    rows.append(dict(query=query,cpu=cpu,gpu=gpu))
report=dict(fixture_kind='three existing local video first-frame JPGs',fixture_files=[str(p) for p in paths],
            comparisons=len(deltas),rank_orders_identical=True,max_score_delta=max(deltas),results=rows)
(ROOT/'local-frame-parity-result.json').write_text(json.dumps(report,indent=2))
print(json.dumps({k:v for k,v in report.items() if k not in ('results','fixture_files')}))
assert max(deltas)<=0.00001
