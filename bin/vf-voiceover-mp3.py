"""Identify the narrow ID3 + 192 kb/s, 48 kHz MPEG-1 Layer III voiceover profile."""
import os
import re
import stat
import sys

NAME = re.compile(r'voiceover_[0-9a-f]{32}_[0-9a-f]{32}\.mp3', re.I)
HEADER = b'ID3\x04\x00\x00\x00\x00\x00\x22'
FRAME = 576


def matches(path):
    if not NAME.fullmatch(os.path.basename(path)):
        return False
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode):
        return False
    size = info.st_size
    if not 44 + 3 * FRAME <= size <= 32 * 1024 * 1024 or (size - 44) % FRAME:
        return False
    with open(path, 'rb') as src:
        data = src.read(size + 1)
    if len(data) != size or not data.startswith(HEADER):
        return False
    # Match every frame, not just an ID3 tag or a misleading filename.
    return all(data[i:i+3] == b'\xff\xfb\xb4' for i in range(44, size, FRAME))


if __name__ == '__main__':
    try:
        ok = len(sys.argv) == 2 and matches(sys.argv[1])
    except OSError:
        ok = False
    sys.exit(0 if ok else 1)
