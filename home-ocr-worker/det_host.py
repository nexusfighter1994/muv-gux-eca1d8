"""vf-custom:ocr-gpu-v3 (2026-12-14, owner: "Ja wenn du das schaffst dann mach"): text DETECTION on the Home GPU for all OCR workers.

Detection was 91 % of the time of a picture (1.8 s on one CPU thread, 0.19 s on the GTX 980 Ti) and ran on the CPU in
three of the four warm children, because every DirectML detection session costs ~960 MiB VRAM on the 6 GB card. So one
process (this file) owns the only detection session and serves all children, one Run at a time (DirectML crashes with
two at once). Same model file, same options, same input bytes: results are unchanged.

Transport: a Windows named pipe (random name, HMAC key from warm_pool through the environment) carries small JSON
messages; the picture tensor and the answer map travel in one shared memory block per connection.
Any failure (host gone, timeout, odd answer) -> that call runs on the child's own CPU session, the host is asked again
after RETRY_SEC. Off: create home-ocr-worker\\ocr-det-host-off (the warm pool restarts itself in the v2 layout).
"""
import argparse
import json
import os
from multiprocessing import shared_memory
from multiprocessing.connection import Client, Listener
from pathlib import Path
import sys
import threading
import time

CONTRACT = 'vf-home-ocr-det-v1-20261214'
ENV_PIPE, ENV_KEY = 'VF_OCR_DET_PIPE', 'VF_OCR_DET_KEY'
MAX_SIDE = 2048       # RapidOCR never feeds more than 2000 (multiple of 32)
REPLY_SEC = 30.0      # a picture takes ~0.2 s, 16 of them in line ~3 s
RETRY_SEC = 5.0
MODEL = 'ch_PP-OCRv4_det_infer.onnx'


def checked_shape(value):
    if (not isinstance(value, list) or len(value) != 4 or value[:2] != [1, 3]
            or any(type(n) is not int or not 32 <= n <= MAX_SIDE or n % 32 for n in value[2:])):
        raise ValueError('Detection shape')
    return tuple(value)


# --- client side (inside a warm child) ---------------------------------------------------------------------------------
class Link:
    """What all RapidOCR instances of one child share: address, key, back-off and counters."""

    def __init__(self, address, key):
        self.address, self.key = address, bytes.fromhex(key)
        self.lock = threading.Lock()
        self.retry_at = 0.0
        self.remote = self.local = 0

    @classmethod
    def from_env(cls, env=os.environ):
        address, key = env.get(ENV_PIPE), env.get(ENV_KEY)
        return cls(address, key) if address and key else None

    def connect(self):
        return Client(self.address, family='AF_PIPE', authkey=self.key)

    def usable(self):
        return time.monotonic() >= self.retry_at

    def failed(self):
        with self.lock:
            self.retry_at = time.monotonic() + RETRY_SEC

    def count(self, remote):
        with self.lock:
            if remote: self.remote += 1
            else: self.local += 1

    def ping(self, timeout=5.0):
        connection = self.connect()
        try:
            connection.send_bytes(b'{"op":"ping"}')
            if not connection.poll(timeout):
                raise TimeoutError('Detection host ping')
            return json.loads(connection.recv_bytes(65536))
        finally:
            connection.close()


class RemoteDetector:
    """Takes the place of text_det.infer of ONE RapidOCR instance (an instance never runs two pictures at once)."""

    def __init__(self, local, link):
        self._local, self._link = local, link
        self._connection = self._block = None

    def __getattr__(self, name):
        return getattr(self._local, name)

    def _drop(self):
        connection, self._connection = self._connection, None
        block, self._block = self._block, None
        for close in (getattr(connection, 'close', None), getattr(block, 'close', None)):
            try:
                if close: close()
            except (OSError, BufferError):
                pass

    def _remote(self, tensor):
        import numpy as np
        if tensor.dtype != np.float32:
            raise ValueError('Detection dtype')
        shape = checked_shape(list(tensor.shape))
        if self._connection is None:
            self._connection = self._link.connect()
        if self._block is None or self._block.size < tensor.nbytes:
            old, self._block = self._block, shared_memory.SharedMemory(create=True, size=max(tensor.nbytes, 4 << 20))
            if old is not None:
                old.close()
        view = np.ndarray(shape, np.float32, buffer=self._block.buf)
        view[...] = tensor
        del view
        self._connection.send_bytes(json.dumps({'op': 'det', 'block': self._block.name, 'shape': list(shape)}).encode())
        if not self._connection.poll(REPLY_SEC):
            raise TimeoutError('Detection host reply')
        answer = json.loads(self._connection.recv_bytes(65536))
        if answer.get('ok') is not True or answer.get('shape') != [1, 1, *shape[2:]]:
            raise RuntimeError('Detection host answer')
        view = np.ndarray((1, 1, *shape[2:]), np.float32, buffer=self._block.buf)
        result = view.copy()
        del view
        return result

    def __call__(self, tensor):
        if self._link.usable():
            try:
                result = self._remote(tensor)
                self._link.count(True)
                return [result]
            except Exception:
                # a late answer must never be read as the next picture's: new connection, new block
                self._drop()
                self._link.failed()
        self._link.count(False)
        return self._local(tensor)


def fast_preprocess():
    """DetPreProcess with a table per channel: the same float32 bytes as (uint8 -> float32 * scale - mean) / std, ~8x faster."""
    import cv2
    import numpy as np
    from rapidocr_onnxruntime.ch_ppocr_det import utils
    cls = utils.DetPreProcess
    if getattr(cls.__call__, '_vf_fast', False):
        return
    original, tables = cls.__call__, {}

    def call(self, img):
        resized = self.resize(img)
        if resized is None:
            return None
        if resized.dtype != np.uint8 or resized.ndim != 3 or resized.shape[2] != 3:
            return original(self, img)
        key = (self.scale, tuple(self.mean), tuple(self.std))
        table = tables.get(key)
        if table is None:
            ramp = np.repeat(np.arange(256, dtype=np.uint8)[:, None], 3, axis=1)
            table = tables[key] = ((ramp.astype('float32') * self.scale - self.mean) / self.std).astype(np.float32)
        out = np.empty((1, 3, *resized.shape[:2]), np.float32)
        for channel in range(3):
            cv2.LUT(resized[:, :, channel].copy(), table[:, channel].copy(), out[0, channel])
        return out

    call._vf_fast = True
    cls.__call__ = call


# --- host side ---------------------------------------------------------------------------------------------------------
class Host:
    def __init__(self, run):
        self.run = run                      # tensor -> map, called by one thread at a time
        self.gpu = threading.Lock()
        self.busy_since = None
        self.done = self.failed = 0

    def status(self):
        since = self.busy_since
        return {'ok': True, 'contract': CONTRACT, 'done': self.done, 'failed': self.failed,
                'busySec': round(time.monotonic() - since, 1) if since else 0}

    def detect(self, message, blocks):
        import numpy as np
        shape = checked_shape(message.get('shape'))
        name = message.get('block')
        if not isinstance(name, str) or not 1 <= len(name) <= 80:
            raise ValueError('Detection block')
        block = blocks.get(name)
        if block is None:
            for old in blocks.values():
                old.close()
            blocks.clear()
            block = blocks[name] = shared_memory.SharedMemory(name=name)
        if block.size < 4 * shape[2] * shape[3] * 3:
            raise ValueError('Detection block size')
        tensor = np.ndarray(shape, np.float32, buffer=block.buf)
        try:
            with self.gpu:
                self.busy_since = time.monotonic()
                try:
                    result = self.run(tensor)
                finally:
                    self.busy_since = None
            if result.shape != (1, 1, *shape[2:]) or result.dtype != np.float32:
                raise RuntimeError('Detection result')
        finally:
            del tensor
        view = np.ndarray(result.shape, np.float32, buffer=block.buf)
        view[...] = result
        del view
        self.done += 1
        return {'ok': True, 'shape': list(result.shape)}

    def serve(self, connection):
        blocks = {}
        try:
            while True:
                message = json.loads(connection.recv_bytes(65536))
                if message.get('op') == 'ping':
                    answer = self.status()
                else:
                    try:
                        answer = self.detect(message, blocks)
                    except Exception as error:
                        self.failed += 1
                        answer = {'ok': False, 'error': type(error).__name__}
                connection.send_bytes(json.dumps(answer).encode())
        except (EOFError, OSError, ValueError):
            pass
        finally:
            for block in blocks.values():
                try: block.close()
                except BufferError: pass
            connection.close()


def gpu_session():
    """The same DirectML detection session a '--gpu' child builds, warmed up once."""
    root = Path(__file__).resolve().parent
    sys.path.insert(0, str(Path(os.environ.get('VF_OCR_DML') or root.parent.parent / 'home-ocr' / 'ort-dml')))
    import numpy as np
    import rapidocr_onnxruntime
    from rapidocr_onnxruntime.utils import OrtInferSession
    from service import verify_models
    verify_models()
    path = next(Path(rapidocr_onnxruntime.__file__).parent.rglob(MODEL))
    session = OrtInferSession({'model_path': str(path), 'use_cuda': False, 'use_dml': True,
                               'intra_op_num_threads': 1, 'inter_op_num_threads': 1})
    if session.session.get_providers()[0] != 'DmlExecutionProvider':
        raise RuntimeError('DirectML not active')
    session(np.zeros((1, 3, 256, 480), np.float32))
    return lambda tensor: session(tensor)[0]


def normal_priority():
    """The GPU must not wait for a CPU that is full with BelowNormal work; this process needs less than one core."""
    if os.name == 'nt':
        import ctypes
        api = ctypes.WinDLL('kernel32')
        api.GetCurrentProcess.restype = ctypes.c_void_p
        api.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        api.SetPriorityClass(api.GetCurrentProcess(), 0x20)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--owner-pid', type=int, required=True)
    args = parser.parse_args()
    from warm_pool import watch_parent
    watch_parent(args.owner_pid, lambda: os._exit(0))
    address, key = os.environ[ENV_PIPE], bytes.fromhex(os.environ[ENV_KEY])
    normal_priority()
    host = Host(gpu_session())
    listener = Listener(address, family='AF_PIPE', backlog=32, authkey=key)
    print(json.dumps({'ready': True, 'contract': CONTRACT}), flush=True)
    while True:
        try:
            connection = listener.accept()
        except Exception:  # wrong key or a client that left during the handshake
            time.sleep(.01)
            continue
        threading.Thread(target=host.serve, args=(connection,), daemon=True).start()


if __name__ == '__main__':
    main()
