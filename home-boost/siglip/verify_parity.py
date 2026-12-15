import base64
import gc
import io
import json
import time
from PIL import Image, ImageDraw
from service import Ranker, ROOT


def fixtures():
    items = []
    for index, color in enumerate(['red', 'green', 'blue', 'yellow', 'black', 'white']):
        image = Image.new('RGB', (640, 360), color)
        draw = ImageDraw.Draw(image)
        draw.rectangle((30, 30, 220, 210), fill='white' if color != 'white' else 'black')
        draw.ellipse((280, 90, 520, 330), fill='black' if color != 'black' else 'white')
        draw.text((50, 240), color.upper(), fill='gray', font_size=38)
        stream = io.BytesIO()
        image.save(stream, format='PNG')
        items.append(dict(id=str(index), image_base64=base64.b64encode(stream.getvalue()).decode(), metadata={'color':color}))
    return items


def run():
    candidates = fixtures()
    queries = ['a red background with a white square', 'a blue background with a black circle',
               'yellow geometric shapes', 'white and black geometric shapes']
    results = {}
    for device in ['cpu', 'cuda']:
        ranker = Ranker(device=device)
        t = time.monotonic()
        results[device] = [ranker.rank(query, candidates) for query in queries]
        print(json.dumps({'device':device, 'seconds':round(time.monotonic()-t,3)}), flush=True)
        if device == 'cuda':
            results['peak_allocated_mb'] = ranker.torch.cuda.max_memory_allocated()/1048576
            results['peak_reserved_mb'] = ranker.torch.cuda.max_memory_reserved()/1048576
        del ranker
        gc.collect()
    deltas = []
    identical = True
    for cpu, gpu in zip(results['cpu'], results['cuda']):
        identical &= [x['id'] for x in cpu['results']] == [x['id'] for x in gpu['results']]
        scores = {x['id']:x['score'] for x in cpu['results']}
        deltas.extend(abs(x['score']-scores[x['id']]) for x in gpu['results'])
    report = dict(model='google/siglip2-base-patch16-384', revision='f775b65a79762255128c981547af89addcfe0f88',
                  fixture_kind='six deterministic synthetic PNGs', comparisons=len(deltas),
                  rank_orders_identical=bool(identical), max_score_delta=max(deltas),
                  peak_allocated_mb=results['peak_allocated_mb'],peak_reserved_mb=results['peak_reserved_mb'], results=results)
    (ROOT/'parity-result.json').write_text(json.dumps(report,indent=2))
    print(json.dumps({k:v for k,v in report.items() if k!='results'}),flush=True)
    assert identical and max(deltas) <= 0.00001, 'Ranking parity failed'


if __name__ == '__main__':
    run()
