"""Exercise the actual voiceover shim without touching any render jobs."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

BIN = Path(__file__).resolve().parents[1] / 'bin'


@unittest.skipUnless(shutil.which('sh') and sys.platform == 'linux', 'Linux FFmpeg shim')
class VoiceoverTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'job_test' / 'a b' / 'inputs' / ('voiceover_' + '0'*32 + '_' + '1'*32 + '.mp3')
        self.path.parent.mkdir(parents=True)
        self.data = b'ID3\x04' + bytes(5) + b'\x22' + bytes(34) + (b'\xff\xfb\xb4' + bytes(573)) * 4
        self.path.write_bytes(self.data)
        self.shim = (BIN / 'ffmpeg-shim.sh').read_text().split('D=/data/runtime/')[0]
        self.shim = self.shim.replace('/data/engines/fflow/tmp/jobs', tmp.name).replace('/opt/vf-custom/bin/', str(BIN) + '/')
        self.shim = self.shim.replace('/usr/local/bin/python3', sys.executable) + r"""printf '%s\0' "$@" """
        self.prefix = ['-f', 'lavfi', '-i', 'anullsrc']
        self.rest = ['-i', str(self.path), '-filter_complex', '[0:a][1:a]amix=inputs=2', '-f', 'mp4', 'a b.mp4']

    def check_args(self, args, expected=None):
        data = subprocess.check_output(['sh', '-c', self.shim, 'shim', *args], timeout=5)
        self.assertEqual(data.split(b'\0')[:-1], [s.encode() for s in (expected or args)])

    def test_selects_second_input_only(self):
        self.check_args(self.prefix + self.rest, self.prefix + ['-f', 'mp3'] + self.rest)

    def test_explicit_format_unchanged(self):
        self.check_args(self.prefix + ['-f', 'wav'] + self.rest)

    def test_bad_frame_or_header_or_length(self):
        for bad in (self.data[:-1], b'BAD' + self.data[3:], self.data[:-576] + bytes(576), self.data[:44]):
            self.path.write_bytes(bad)
            self.check_args(self.prefix + self.rest)

    def test_wrong_name_missing_file_symlink(self):
        other = self.path.with_name('voiceover_other.mp3')
        self.path.rename(other)
        self.check_args(['-i', str(other)])
        self.check_args(self.rest)
        self.path.symlink_to(other)
        self.check_args(self.rest)

    def test_does_not_change_other_jobs(self):
        self.check_args(['-i', 'other.mp4', '-c', 'copy', 'file.mp4'])


if __name__ == '__main__':
    unittest.main()
