"""Tests for fflow-clipvault-cache-install.py (run locally, or inside the container where the real minio.py exists)."""
import os
import re
import runpy
import tempfile
import types
import unittest
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent.parent
mod = runpy.run_path(str(HERE / 'fflow-clipvault-cache-install.py'))
REAL = Path(os.environ.get('VF_FFLOW_MINIO', '/app/engines/fflow/src/storage/minio.py'))

STOCK = '''import re
from pathlib import Path
from urllib.parse import urlparse

AUDIO = ('.mp3',)


def _is_audio_content_type(content_type):
    return bool(content_type and content_type.startswith("audio/"))


def _is_audio_url_path(source_url):
    return urlparse(source_url).path.endswith(AUDIO)


def _is_heygen_url(source_url):
    return "heygen" in (urlparse(source_url).hostname or "")


def _source_cache_allowed_for_source(
    source_url: str,
    content_type=None,
) -> bool:
    """Only cache stable or intentionally reusable source classes."""

    return (
        _is_heygen_url(source_url)
        or _is_audio_content_type(content_type)
        or _is_audio_url_path(source_url)
    )
'''


def load(text):
    ns = types.ModuleType('patched_minio')
    exec(compile(text, 'minio.py', 'exec'), ns.__dict__)
    return ns


class ClipVaultCacheTest(unittest.TestCase):
    def setUp(self):
        self.env = dict(os.environ)
        os.environ.pop('FFLOW_CLIPVAULT_SOURCE_CACHE', None)
        os.environ['VIDFORGE_CLIPVAULT_BASE_URL'] = 'http://127.0.0.1:8092'

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.env)

    def test_patch_is_idempotent_and_compiles(self):
        once = mod['patch_storage'](STOCK)
        self.assertIn(mod['MARKER'], once)
        self.assertEqual(once.count(mod['MARKER']), 2)
        self.assertEqual(mod['patch_storage'](once), once)

    def test_admission(self):
        m = load(mod['patch_storage'](STOCK))
        allowed = m._source_cache_allowed_for_source
        self.assertTrue(allowed('https://clipvault.example.org/api/download/3f2a-9c1e_77'))
        self.assertTrue(allowed('http://127.0.0.1:8092/api/download/abc123'), 'host of VIDFORGE_CLIPVAULT_BASE_URL')
        self.assertFalse(allowed('https://clipvault.example.org/api/tasks/abc'), 'only downloads')
        self.assertFalse(allowed('https://clipvault.example.org/api/download/abc/../../x'), 'no path tricks')
        self.assertFalse(allowed('https://cdn.example.org/api/download/abc'), 'other hosts unchanged')
        self.assertFalse(allowed('https://example.org/video.mp4', 'video/mp4'), 'other video stays uncached')
        self.assertTrue(allowed('https://heygen.example/x.mp4'), 'native rules kept')
        self.assertTrue(allowed('https://example.org/a.mp3'), 'native rules kept')

    def test_switches(self):
        m = load(mod['patch_storage'](STOCK))
        url = 'https://clipvault.example.org/api/download/abc'
        os.environ['FFLOW_CLIPVAULT_SOURCE_CACHE'] = '0'
        self.assertFalse(m._source_cache_allowed_for_source(url))
        os.environ['FFLOW_CLIPVAULT_SOURCE_CACHE'] = '1'
        with tempfile.TemporaryDirectory() as d:
            off = Path(d) / 'off'
            m._VF_CLIPVAULT_CACHE_OFF = off
            self.assertTrue(m._source_cache_allowed_for_source(url))
            off.write_text('')
            self.assertFalse(m._source_cache_allowed_for_source(url))

    def test_refuses_changed_source(self):
        with self.assertRaises(RuntimeError):
            mod['patch_storage'](STOCK.replace('or _is_audio_url_path(source_url)\n', 'or False\n'))

    @unittest.skipUnless(REAL.exists(), 'real FFlow minio.py only inside the container')
    def test_real_minio_patches_cleanly(self):
        text = REAL.read_text(encoding='utf-8')
        patched = mod['patch_storage'](text)
        self.assertEqual(mod['patch_storage'](patched), patched)
        compile(patched, str(REAL), 'exec')


if __name__ == '__main__':
    unittest.main()
