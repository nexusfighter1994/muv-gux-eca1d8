import json
import urllib.error
import urllib.request
from service import ROOT
from verify_parity import fixtures

token = (ROOT.parent / 'private' / 'pc-boost-token.txt').read_text().strip()


def request(path, body=None, method=None, authenticated=True):
    headers = {'Authorization': 'Bearer ' + token} if authenticated else {}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request('http://127.0.0.1:18194' + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def run():
    checks = []
    status, _ = request('/health', authenticated=False)
    assert status == 401
    checks.append('unauthenticated health rejected')
    status, before = request('/health')
    assert status == 200 and before['cuda_available'] and before['device'] == 'cuda'
    status, _ = request('/config', {'siglipConcurrency':0}, 'PUT')
    assert status == 400
    checks.append('invalid concurrency rejected')
    status, _ = request('/rank', {'query':'test', 'candidates':[]})
    assert status == 400
    checks.append('invalid empty ranking rejected')
    payload = {'query':'a red background with a white square', 'candidates':fixtures()}
    status, result = request('/rank', payload)
    assert status == 200 and result['status'] == 'completed' and len(result['results']) == 6
    checks.append('actual CUDA ranking completed through authenticated HTTP')
    status, after = request('/health')
    assert after['completed_gpu_tasks'] == before['completed_gpu_tasks'] + 1
    assert after['active_tasks'] == 0
    checks.append('measured completed CUDA task count increased by one')
    report = {'checks':checks, 'health':after, 'ranking':result}
    (ROOT / 'http-result.json').write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    run()
