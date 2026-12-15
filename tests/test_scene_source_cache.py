"""Tests for fflow/pc_source_cache.py (scene-source-cache-v1). Linux only (fcntl); run inside the container."""
import hashlib
import http.server
import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
try:
    import fcntl  # noqa: F401
    HAVE_FCNTL = True
except ImportError:
    HAVE_FCNTL = False


def load():
    spec = importlib.util.spec_from_file_location('pc_source_cache_t', HERE / 'fflow' / 'pc_source_cache.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Clip(http.server.BaseHTTPRequestHandler):
    body = b'x' * 300000
    etag = '"v1"'
    counts = {'GET': 0, 'HEAD': 0}

    def _headers(self):
        self.send_response(200)
        self.send_header('Content-Type', 'video/mp4')
        self.send_header('Content-Length', str(len(self.body)))
        self.send_header('ETag', self.etag)
        self.send_header('Last-Modified', 'Tue, 15 Dec 2026 15:00:00 GMT')
        self.send_header('Content-Disposition', 'attachment; filename="My clip (1).mp4"')
        self.end_headers()

    def do_HEAD(self):
        Clip.counts['HEAD'] += 1
        self._headers()

    def do_GET(self):
        Clip.counts['GET'] += 1
        self._headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


@unittest.skipUnless(HAVE_FCNTL, 'needs fcntl (Linux)')
class SceneSourceCacheTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Clip)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f'http://127.0.0.1:{cls.server.server_port}/api/download/3f2a-9c1e_77'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.m = load()
        self.m.CACHE_DIR = Path(self.tmp.name) / 'cache'
        self.m.OFF_FILE = Path(self.tmp.name) / 'off'
        self.m.HOST_HINT = '127.0.0.1'
        Clip.counts.update(GET=0, HEAD=0)
        Clip.body, Clip.etag = b'x' * 300000, '"v1"'

    def tearDown(self):
        self.tmp.cleanup()

    def fetch(self, name='out.mp4', cap=10 ** 9, deadline=None, url=None):
        dest = Path(self.tmp.name) / name
        stats = {}
        sha, size = self.m.fetch(url or self.url, dest, cap=cap, deadline=deadline or time.monotonic() + 120, stats=stats)
        self.assertEqual(sha, hashlib.sha256(dest.read_bytes()).hexdigest())
        self.assertEqual(size, dest.stat().st_size)
        return stats.get('sourceCache'), stats

    def test_miss_then_hit_in_fflow_layout(self):
        self.assertEqual(self.fetch('a.mp4')[0], 'miss')
        self.assertEqual(self.fetch('b.mp4')[0], 'hit')
        self.assertEqual(Clip.counts, {'GET': 1, 'HEAD': 2})
        key = hashlib.sha256(self.url.encode()).hexdigest()
        meta = json.loads((self.m.CACHE_DIR / f'{key}.meta.json').read_text())
        self.assertEqual(set(meta), {'source_url', 'cache_filename', 'original_filename', 'size', 'content_type', 'etag',
                                     'last_modified', 'cached_at', 'last_accessed_at'})
        self.assertEqual(meta['cache_filename'], key + '.mp4')
        self.assertEqual(meta['size'], 300000)
        self.assertEqual(meta['etag'], '"v1"')
        self.assertTrue((self.m.CACHE_DIR / meta['cache_filename']).is_file())
        self.assertEqual([p.name for p in self.m.CACHE_DIR.iterdir() if p.name.endswith('.tmp')], [])

    def test_changed_file_is_fetched_again(self):
        self.fetch('a.mp4')
        Clip.body, Clip.etag = b'y' * 300000, '"v2"'
        self.assertEqual(self.fetch('b.mp4')[0], 'miss')
        self.assertEqual((Path(self.tmp.name) / 'b.mp4').read_bytes()[:1], b'y')

    def test_expired_entry_is_fetched_again(self):
        self.fetch('a.mp4')
        meta_path = next(self.m.CACHE_DIR.glob('*.meta.json'))
        meta = json.loads(meta_path.read_text())
        meta['last_accessed_at'] = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        meta_path.write_text(json.dumps(meta))
        self.assertEqual(self.fetch('b.mp4')[0], 'miss')

    def test_off_switch_and_other_urls_download_plainly(self):
        self.m.OFF_FILE.write_text('')
        self.assertEqual(self.fetch('a.mp4')[0], 'off')
        self.assertFalse(self.m.CACHE_DIR.exists())
        self.m.OFF_FILE.unlink()
        other = self.url.replace('/api/download/', '/api/files/')
        self.assertEqual(self.fetch('b.mp4', url=other)[0], 'off')
        self.assertEqual(Clip.counts['GET'], 2)

    def test_cap_and_budget_raise_like_before_and_leave_no_temp(self):
        with self.assertRaises(ValueError) as caught:
            self.fetch('a.mp4', cap=1000)
        self.assertEqual(str(caught.exception), 'Source cap')
        self.assertEqual([p.name for p in self.m.CACHE_DIR.iterdir() if p.name.endswith('.tmp')], [])
        with self.assertRaises(TimeoutError):
            self.fetch('b.mp4', deadline=time.monotonic() + 10)

    def test_cache_trouble_falls_back_to_plain_download(self):
        self.m.CACHE_DIR = Path(self.tmp.name) / 'file-not-dir'
        self.m.CACHE_DIR.write_text('blocked')
        state, stats = self.fetch('a.mp4')
        self.assertEqual(state, 'off')
        self.assertIn('sourceCacheError', stats)

    def test_parallel_requests_share_one_download(self):
        results = []
        threads = [threading.Thread(target=lambda n=n: results.append(self.fetch(f'p{n}.mp4')[0])) for n in range(5)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(results), ['hit'] * 4 + ['miss'])
        self.assertEqual(Clip.counts['GET'], 1)

    @unittest.skipUnless(Path('/app/engines/fflow/src/cache/source_cache.py').exists(), 'FFlow only in the container')
    def test_fflow_reads_our_metadata(self):
        self.fetch('a.mp4')
        sys.path.append('/app/engines/fflow')
        saved = os.environ.get('DATA_DIR')
        os.environ['DATA_DIR'] = '/data/engines/fflow'
        try:
            from src.cache.source_cache import SourceCacheMetadata
        finally:
            if saved is None:
                os.environ.pop('DATA_DIR', None)
            else:
                os.environ['DATA_DIR'] = saved
        meta = SourceCacheMetadata.from_dict(json.loads(next(self.m.CACHE_DIR.glob('*.meta.json')).read_text()))
        self.assertFalse(meta.is_expired())
        self.assertTrue(meta.matches(current_etag='"v1"', current_last_modified=None, expected_size=300000, require_validator=True))


if __name__ == '__main__':
    unittest.main()
