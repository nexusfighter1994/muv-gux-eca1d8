"""Local-only, authenticated native OCR sidecar with owned request subprocesses."""
import argparse
import hashlib
import hmac
import http.client
import json
import os
import select
import socket
from pathlib import Path
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONTRACT = 'vf-home-ocr-native-v1-20261029'
ROOT = Path(__file__).resolve().parent
MAX_BODY = 64 * 1024 * 1024
MODELS = {
    'ch_PP-OCRv4_rec_infer.onnx': '48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b',
    'ch_PP-OCRv4_det_infer.onnx': 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9',
}
WARM_IMAGE_WORKERS = 4
OCR_SLOTS = 6  # parallel OCR requests; 6 since 2026-12-14 (detection on the GPU, ~2 CPU threads for all; 250 waiting, pod gone); vf-custom 2026-11-15, owner: "Mehr ocr am pc? Mach" (was 2: ~440/h got 429 busy)
# vf-custom:ocr-slot-wait-v1 (2026-12-22): a request above the slot count was refused before its body was read. With 5-7 pictures in the
# body the sender then saw a broken pipe instead of "429 busy", did not retry, and the pictures were judged without their text (37 in 40 min).
# Now the body is read first and the request waits for a slot; at most OCR_WAITERS bodies at once. Back: OCR_SLOT_WAIT_S = 0.
OCR_SLOT_WAIT_S = 20
OCR_WAITERS = 10
# vf-custom:ocr-rec-batch-v1 (2026-11-29, owner: "Bei ocr gibts kein improvment? Lass dir was einfallen").
# RapidOCR stacks up to 6 text lines per recognition call. On this CPU a stack of 3-6 lines runs 5-7x slower per line
# than single lines (5 lines at width ~620: ~2.3 s stacked, ~65 ms each alone; measured with the same ONNX session).
# One line per call: same models, same exact-read rate on known text (133/162 in both modes), 2.7x less CPU per job
# with text. Back: REC_BATCH = 6 (the warm pool restarts itself when this file changes).
REC_BATCH = 1
# vf-custom:ocr-gpu-v1 (2026-12-03, owner "1 ja schau": Home CPU 100 %, OCR ~13 cores, Home GPU ~10 % busy).
# The warm child started with --gpu runs the same RapidOCR models on the GPU through onnxruntime-directml 1.24.4,
# installed apart in GPU_DML (the venv keeps CPU onnxruntime 1.31.0 for all other children).
# Measured on 78 real inputs (30 picture candidates at 1600, 48 shot thumbnails at 480): boxes, text, heavy and agency
# flags identical 78/78; one GPU instance 4.2x faster and 4.5x less CPU per image than one CPU instance.
# DirectML limits found: two threads in one process fail (DmlCommandRecorder error), so this child runs one image at a
# time; each GPU process holds ~1.1 GB VRAM and the 6 GB card already carries ~3.5 GB, so warm_pool starts one such child.
# Any engine error on the GPU -> this child moves to the CPU for good and repeats the request there.
# Off: create home-ocr-worker\ocr-gpu-off (the warm pool restarts itself on CPU only).
# vf-custom:ocr-gpu-v2 (2026-12-03 ~11:00Z, owner: "Gpu ocr geht sicher nur mit 1? Findest keinen weg fur 2?").
# VRAM per model measured: detection on DirectML ~960 MiB per process, recognition only ~80 MiB. Several DirectML
# sessions in one process work when their Run calls are serialized by one lock (78/78 identical, no driver events), and
# one shared session per model serves all workers of a process at the same VRAM. So now every warm child uses the GPU:
#   --gpu      detection + recognition on the GPU, 4 workers sharing one session per model (1045 MiB, 34.5 s vs 39.8 s
#              for one worker on the 78 test images)
#   --gpu-rec  detection on the CPU, recognition on the GPU, 4 workers sharing one recognition session (80 MiB;
#              CPU 131 s vs 184 s, wall 43.8 s vs 57.5 s against the plain CPU child on the 78 test images)
# vf-custom:ocr-gpu-v3 (2026-12-14): detection of ALL children runs in one GPU process, see det_host.py. A '--gpu-rec' child
# uses it when warm_pool passes its address through the environment; each picture falls back to the child's own CPU
# detection session if the host does not answer.
GPU_DML = Path(os.environ.get('VF_OCR_DML') or ROOT.parent.parent / 'home-ocr' / 'ort-dml')


def serialize_dml_runs():
    """One DirectML Run at a time in this process (two at once crash); CPU sessions stay parallel."""
    from rapidocr_onnxruntime.utils import infer_engine
    session_class = infer_engine.OrtInferSession
    if getattr(session_class.__call__, '_vf_dml_lock', False):
        return
    lock, call = threading.Lock(), session_class.__call__

    def locked_call(self, input_content):
        if self.session.get_providers()[0] != 'DmlExecutionProvider':
            return call(self, input_content)
        with lock:
            return call(self, input_content)

    locked_call._vf_dml_lock = True
    session_class.__call__ = locked_call


def gpu_engine(engine_class, det_limit_type, det_on_gpu=True, workers=WARM_IMAGE_WORKERS, link=None):
    """Engine whose RapidOCR instances share one DirectML session for recognition (and detection if det_on_gpu).
    link: det_host.Link, then detection goes to the shared GPU process."""
    serialize_dml_runs()
    if link is not None:
        from det_host import RemoteDetector, fast_preprocess
        fast_preprocess()

    class GpuEngine(engine_class):
        _shared = None
        _shared_lock = threading.Lock()

        def _new_instance(self):
            with self._shared_lock:
                if self._shared is None:
                    instance = self._factory(intra_op_num_threads=1, inter_op_num_threads=1, det_limit_type=det_limit_type,
                                             det_use_dml=det_on_gpu, rec_use_dml=True, cls_use_dml=False)
                    sessions = [instance.text_rec.session.session] + ([instance.text_det.infer.session] if det_on_gpu else [])
                    if any(s.get_providers()[0] != 'DmlExecutionProvider' for s in sessions):
                        raise RuntimeError('DirectML not active')
                    self._shared = (instance.text_det.infer if det_on_gpu else None, instance.text_rec.session)
                else:
                    instance = self._factory(intra_op_num_threads=1, inter_op_num_threads=1, det_limit_type=det_limit_type,
                                             det_use_dml=False, rec_use_dml=False, cls_use_dml=False)
                    if self._shared[0] is not None:
                        instance.text_det.infer = self._shared[0]
                    instance.text_rec.session = self._shared[1]
            instance.text_rec.rec_batch_num = REC_BATCH
            if link is not None:
                instance.text_det.infer = RemoteDetector(instance.text_det.infer, link)
            return instance

    return GpuEngine(max_instances=workers)


def engine_failed(result):
    return any(str(row.get('error') or '').startswith(('OCR_FAILED', 'OCR_UNAVAILABLE')) for row in result.get('results', []))


def tuned(engine_class):
    """Same engine; its RapidOCR instances recognise REC_BATCH text lines per call."""
    base_new = getattr(engine_class, '_new_instance', None)
    if base_new is None:
        return engine_class

    class Engine(engine_class):
        def _new_instance(self):
            instance = base_new(self)
            recognizer = getattr(instance, 'text_rec', None)
            if recognizer is not None and hasattr(recognizer, 'rec_batch_num'):
                recognizer.rec_batch_num = REC_BATCH
            return instance

    return Engine


def authorized(header, token):
    return len(token) >= 16 and hmac.compare_digest(header or '', 'Bearer ' + token)

def deadline_seconds(value):
    return max(.001, min(360, float(value) / 1000))

def validate_body(body):
    if not isinstance(body, dict): raise ValueError('Expected object')
    images = body.get('images')
    if not isinstance(images, list) or not 1 <= len(images) <= 24: raise ValueError('Image count')
    ids = set()
    for image in images:
        if not isinstance(image, dict) or image.get('image_url'): raise ValueError('Inline images only')
        key, data = image.get('id'), image.get('data_base64')
        if not isinstance(key, str) or not 1 <= len(key) <= 200 or key in ids: raise ValueError('Image ID')
        if not isinstance(data, str) or not 1 <= len(data) <= 28*1024*1024: raise ValueError('Image bytes')
        ids.add(key)
    if type(body.get('recognize', True)) is not bool: raise ValueError('Recognition flag')
    if type(body.get('max_side', 960)) is not int or not 160 <= body.get('max_side', 960) <= 1920: raise ValueError('Resolution')
    return body

def verify_models():
    import rapidocr_onnxruntime
    root = Path(rapidocr_onnxruntime.__file__).parent
    hashes = {p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in root.rglob('*.onnx') if p.name in MODELS}
    if hashes != MODELS: raise RuntimeError('Native OCR models mismatch')
    return hashes

def child(use_pool=True):
    raw = sys.stdin.buffer.read(MAX_BODY + 1)
    body = validate_body(json.loads(raw))
    if use_pool:
        from warm_pool import try_proxy
        result = try_proxy(json.dumps(body).encode(), ROOT.parent.parent / 'vf-speed-20261002/private/pc-boost-token.txt')
        if result is not None:
            print(json.dumps(result, allow_nan=False))
            return
    import asyncio
    from types import SimpleNamespace
    sys.path.insert(0, str(ROOT / 'native'))
    from app.ocr import OcrService, RapidOcrEngine
    from app.schemas import OcrRequest
    verify_models()
    RapidOcrEngine = tuned(RapidOcrEngine)
    service = OcrService(SimpleNamespace(internal_token='', fflow_base_url=''), RapidOcrEngine(max_instances=2), workers=2)
    result = asyncio.run(service.run(OcrRequest.model_validate(body)))
    print(json.dumps(result, allow_nan=False))


def warm_child(owner_pid, gpu=False, gpu_rec=False):
    from warm_pool import CONTRACT as WARM_CONTRACT, watch_parent
    from det_host import normal_priority
    normal_priority()  # Task Scheduler starts everything BelowNormal; the b-roll chain waits for these small jobs
    watch_parent(owner_pid, lambda: os._exit(0))
    import asyncio
    from types import SimpleNamespace
    # gpu: 'full' (detection + recognition on the GPU), 'rec' (recognition only) or False (CPU)
    gpu = ('full' if gpu else 'rec' if gpu_rec else False) if (GPU_DML / 'onnxruntime').is_dir() else False
    if gpu:
        sys.path.insert(0, str(GPU_DML))  # onnxruntime-directml for this child only
    sys.path.insert(0, str(ROOT / 'native'))
    from app.ocr import OcrService, RapidOcrEngine
    from app.schemas import OcrRequest
    models = verify_models()
    RapidOcrEngine = tuned(RapidOcrEngine)
    engine, workers, link = None, WARM_IMAGE_WORKERS, None
    if gpu == 'rec':
        from det_host import CONTRACT as DET_CONTRACT, Link
        link = Link.from_env()
    if gpu:
        try:
            from app.ocr import DET_LIMIT_TYPE
            engine = gpu_engine(RapidOcrEngine, DET_LIMIT_TYPE, det_on_gpu=gpu == 'full', link=link)
            engine.prepare()
            if link is not None:
                try:
                    if link.ping().get('contract') == DET_CONTRACT:
                        gpu = 'full'
                except Exception:
                    pass  # host not up yet: CPU detection until it answers
        except Exception:
            engine, gpu, link = None, False, None
    if engine is None:
        engine = RapidOcrEngine(max_instances=WARM_IMAGE_WORKERS)
        engine.prepare()
    print(json.dumps({'ready':True, 'contract':WARM_CONTRACT, 'models':models, 'gpu':gpu}), flush=True)
    while True:
        raw = sys.stdin.buffer.readline(MAX_BODY + 1)
        if not raw:
            return
        if len(raw)>MAX_BODY or not raw.endswith(b'\n'):
            raise ValueError('Body limit')
        body = validate_body(json.loads(raw))
        service = OcrService(SimpleNamespace(internal_token='', fflow_base_url=''), engine, workers=workers)
        on_cpu = link.local if link else 0
        result = asyncio.run(service.run(OcrRequest.model_validate(body)))
        if gpu and engine_failed(result):
            engine, gpu, link = RapidOcrEngine(max_instances=WARM_IMAGE_WORKERS), False, None
            engine.prepare()
            service = OcrService(SimpleNamespace(internal_token='', fflow_base_url=''), engine, workers=workers)
            result = asyncio.run(service.run(OcrRequest.model_validate(body)))
        if link is not None:
            gpu = 'full' if link.local == on_cpu else 'rec'  # detection of this request: all on the GPU host or not
        result['_backend'] = {'full': 'gpu', 'rec': 'gpu-rec'}.get(gpu, 'cpu')  # warm_pool counts and removes it
        print(json.dumps(result, allow_nan=False), flush=True)

def run_owned(args, raw, timeout, disconnected=lambda:False):
    flags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0
    proc=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,creationflags=flags)
    deadline=time.monotonic()+timeout
    data=raw
    try:
        while True:
            if disconnected(): raise ConnectionAbortedError('Caller disconnected')
            remaining=deadline-time.monotonic()
            if remaining<=0: raise TimeoutError('OCR deadline')
            try:
                out,err=proc.communicate(data,timeout=min(.25,remaining))
                if proc.returncode: raise RuntimeError('OCR subprocess failed')
                return out
            except subprocess.TimeoutExpired:
                data=None
    finally:
        if proc.poll() is None: proc.kill()
        proc.communicate()

# vf-custom:direct-warm-proxy-v1 (2026-11-26): forward validated bytes straight to warm_pool (18208)
# in-process instead of spawning two Windows python.exe processes + re-serializing 10-30 MB JSON per call.
_WARM_HEALTH_LOCK = threading.Lock()
_WARM_HEALTH_CACHE = {'at': 0.0, 'ok': False}


def _warm_pool_ready(token, port=18208):
    if (ROOT / 'warm-disabled').exists() or len(token) < 16:
        return False
    now = time.monotonic()
    with _WARM_HEALTH_LOCK:
        if _WARM_HEALTH_CACHE['ok'] and now - _WARM_HEALTH_CACHE['at'] < 2.0:
            return True
    from warm_pool import CONTRACT as WARM_CONTRACT, source_contract
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=0.5)
    try:
        conn.request('GET', '/health', headers={'Authorization': 'Bearer ' + token})
        resp = conn.getresponse()
        val = json.loads(resp.read(16384))
        ok = (resp.status == 200 and val.get('ready') is True
              and val.get('contract') == WARM_CONTRACT
              and val.get('sourceContract') == source_contract())
    except (OSError, ValueError, http.client.HTTPException):
        ok = False
    finally:
        conn.close()
    with _WARM_HEALTH_LOCK:
        _WARM_HEALTH_CACHE['at'] = time.monotonic()
        _WARM_HEALTH_CACHE['ok'] = ok
    return ok


def try_warm_pool_direct(payload_bytes, token, timeout, disconnected=lambda: False, port=18208):
    if not _warm_pool_ready(token, port):
        return None
    from warm_pool import MAX_REPLY
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=max(0.5, float(timeout)))
    done = threading.Event()
    aborted = threading.Event()

    def watch_disconnect():
        while not done.wait(0.25):
            if disconnected():
                aborted.set()
                try:
                    sock = conn.sock
                    if sock is not None:
                        sock.shutdown(socket.SHUT_RDWR)
                        sock.close()
                except OSError:
                    pass
                return

    watcher = threading.Thread(target=watch_disconnect, daemon=True)
    watcher.start()
    try:
        conn.request('POST', '/ocr', body=payload_bytes,
                     headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        resp = conn.getresponse()
        result_raw = resp.read(MAX_REPLY + 1)
        if resp.status == 503:
            with _WARM_HEALTH_LOCK:
                _WARM_HEALTH_CACHE['ok'] = False
            return None
        if resp.status != 200 or len(result_raw) > MAX_REPLY:
            raise RuntimeError('Warm OCR request failed')
        value = json.loads(result_raw)
        if value.get('model') != 'rapidocr' or not isinstance(value.get('results'), list):
            raise RuntimeError('Warm OCR result invalid')
        return value
    except (ConnectionRefusedError, FileNotFoundError):
        with _WARM_HEALTH_LOCK:
            _WARM_HEALTH_CACHE['ok'] = False
        return None
    except socket.timeout as exc:
        raise TimeoutError('OCR deadline') from exc
    except (OSError, http.client.HTTPException) as exc:
        if aborted.is_set() or disconnected():
            raise ConnectionAbortedError('Caller disconnected') from exc
        with _WARM_HEALTH_LOCK:
            _WARM_HEALTH_CACHE['ok'] = False
        raise RuntimeError('Warm OCR transport error') from exc
    finally:
        done.set()
        conn.close()


_POOL_GPU = {'at': -10.0, 'value': None}


def pool_gpu(token):
    """GPU share of the warm pool for /health (vf-custom:ocr-gpu-v1; the VidForge PC Boost page shows it). Cached 5 s."""
    now = time.monotonic()
    if now - _POOL_GPU['at'] < 5:
        return _POOL_GPU['value']
    _POOL_GPU['at'] = now
    value = None
    conn = http.client.HTTPConnection('127.0.0.1', 18208, timeout=.3)
    try:
        conn.request('GET', '/health', headers={'Authorization': 'Bearer ' + token})
        response = conn.getresponse()
        pool = json.loads(response.read(16384))
        if response.status == 200 and isinstance(pool, dict):
            value = {key: int(pool.get(field) or 0) for key, field in
                     (('children', 'gpuChildren'), ('active', 'gpuActive'), ('images', 'gpuImages'), ('cpuImages', 'cpuImages'),
                      ('recChildren', 'gpuRecChildren'), ('recActive', 'gpuRecActive'), ('recImages', 'gpuRecImages'))}
    except (OSError, ValueError, TypeError, http.client.HTTPException):
        value = None
    finally:
        conn.close()
    _POOL_GPU['value'] = value
    return value


class State:
    def __init__(self, token):
        self.token = token
        self.models = verify_models()
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(OCR_SLOTS)
        self.bodies = threading.BoundedSemaphore(OCR_SLOTS + OCR_WAITERS)
        self.active = self.completed = self.failed = self.images = self.timed_out = 0
        self.waited = self.refused = 0
        self.started = time.time()

    def snapshot(self):
        gpu = pool_gpu(self.token)
        with self.lock:
            return dict(ready=True, contract=CONTRACT, backend='native-rapidocr-cpu', capacity=OCR_SLOTS,
                        active=self.active, completed=self.completed, failed=self.failed, images=self.images,
                        timedOut=self.timed_out, waited=self.waited, refused=self.refused, models=self.models, uptimeSeconds=int(time.time()-self.started), gpu=gpu)

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def log_message(self, *args): pass

    def reply(self, status, body):
        data=json.dumps(body, allow_nan=False).encode()
        try:
            self.send_response(status)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(data)))
            self.end_headers();self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, OSError): pass

    def auth(self):
        if authorized(self.headers.get('Authorization'), self.server.state.token): return True
        self.reply(401, {'error':'Unauthorized'});return False

    def disconnected(self):
        try:
            readable,_,_=select.select([self.connection],[],[],0)
            return bool(readable) and not self.connection.recv(1,socket.MSG_PEEK)
        except OSError: return True

    def do_GET(self):
        if not self.auth(): return
        if self.path != '/health': self.reply(404, {'error':'Not found'});return
        self.reply(200, self.server.state.snapshot())

    def discard(self, length):
        while length>0:
            part=self.rfile.read(min(length,1024*1024))
            if not part: return
            length-=len(part)

    def refuse(self):
        with self.server.state.lock:self.server.state.refused+=1
        self.reply(429, {'error':'OCR busy'})

    def wait_for_slot(self, seconds):
        """True: slot taken; False: none came free in time; None: the caller has gone."""
        state=self.server.state
        if state.slots.acquire(blocking=False): return True
        with state.lock:state.waited+=1
        until=time.monotonic()+seconds
        while time.monotonic()<until:
            if state.slots.acquire(timeout=.25): return True
            if self.disconnected(): return None
        return False

    def do_POST(self):
        if not self.auth(): return
        if self.path != '/ocr': self.reply(404, {'error':'Not found'});return
        state=self.server.state
        held=False;buffered=state.bodies.acquire(blocking=False)
        try:
            length=int(self.headers.get('Content-Length','0'))
            if not 0<length<=MAX_BODY: raise ValueError('Body limit')
            timeout=deadline_seconds(self.headers.get('X-VF-Deadline-Ms','180000'))
            started=time.monotonic()
            if not buffered:
                self.discard(length);self.refuse();return
            raw=self.rfile.read(length)
            if len(raw)!=length: raise ValueError('Incomplete body')
            held=self.wait_for_slot(min(OCR_SLOT_WAIT_S,timeout-(time.monotonic()-started)-1))
            if held is None: return
            if not held: self.refuse();return
            with state.lock:state.active+=1
            body=validate_body(json.loads(raw))
            payload_bytes=json.dumps(body,separators=(',',':')).encode() if (b'\n' in raw or b'\r' in raw) else raw
            remaining=max(.001,timeout-(time.monotonic()-started))
            result=try_warm_pool_direct(payload_bytes,state.token,remaining,self.disconnected)
            if result is None:
                out=run_owned([sys.executable,str(ROOT/'service.py'),'--child','--cold'],payload_bytes,remaining,self.disconnected)
                result=json.loads(out)
            if any(row.get('error') for row in result.get('results',[])): raise RuntimeError('OCR image failed')
            with state.lock:state.completed+=1;state.images+=len(result['results'])
            self.reply(200,result)
        except TimeoutError:
            with state.lock:state.failed+=1;state.timed_out+=1
            self.reply(504,{'error':'OCR deadline'})
        except (ValueError, json.JSONDecodeError):
            with state.lock:state.failed+=1
            self.reply(400,{'error':'Invalid OCR request'})
        except Exception:
            with state.lock:state.failed+=1
            self.reply(503,{'error':'OCR unavailable; use native fallback'})
        finally:
            if held:
                with state.lock:state.active-=1
                state.slots.release()
            if buffered: state.bodies.release()

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--child',action='store_true')
    parser.add_argument('--cold',action='store_true')
    parser.add_argument('--warm-child',action='store_true')
    parser.add_argument('--owner-pid',type=int)
    parser.add_argument('--gpu',action='store_true')
    parser.add_argument('--gpu-rec',action='store_true')
    parser.add_argument('--token-file')
    parser.add_argument('--port',type=int,default=18196)
    args=parser.parse_args()
    if args.warm_child:
        if not args.owner_pid or args.owner_pid<1:raise ValueError('Owner required')
        warm_child(args.owner_pid,gpu=args.gpu,gpu_rec=args.gpu_rec);return
    if args.child:child(use_pool=not args.cold);return
    token=Path(args.token_file).read_text().strip()
    if len(token)<16:raise RuntimeError('Token unavailable')
    from det_host import normal_priority
    normal_priority()
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    server.daemon_threads=True;server.state=State(token)
    server.serve_forever(poll_interval=.5)

if __name__=='__main__':main()
