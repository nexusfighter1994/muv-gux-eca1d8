"""Subject cut-outs (POST /segment, SAM) nobody waits for any more are dropped instead of computed (2026-12-22, night round).
The app gives up on a cut-out after 180 s and closes the connection, but the engine still computed every one of them, one after the other
(20-40 s each on the full server). Seen 01:37-01:49Z: 9 dead requests ahead of every live one, so the live ones ran into the limit too
(34 effects skipped in 40 min). They also sat in the worker threads the engine shares with picture ratings and OCR (139 ratings waiting).
Now cut-outs queue outside those threads, one at a time, and a request whose caller is gone is answered 499 without computing.
The engine reads this at its start (vf-segment-guard.py ends a hung one; the process manager starts it again).
Off: environment VF_SEGMENT_ABANDON=0 for the engine, or --undo.
usage: python segment-abandon-install.py [engines/siglip/app] [--undo]"""
import sys
from pathlib import Path

APP = '/app/engines/siglip/app'
MARK = 'vf-custom:segment-abandon-v1'
API = [('from app.segment import SegmentRequest\n', 'from app.segment import SegmentAbandoned, SegmentRequest\n'),
       ('        return await request.app.state.segment.run(request_body)\n',
        '        return await request.app.state.segment.run(request_body, request.is_disconnected)  # ' + MARK + '\n'
        '    except SegmentAbandoned as exc:\n'
        '        raise ApiError(499, "CLIENT_CLOSED_REQUEST", "the caller is gone") from exc\n')]
SEGMENT = [('import base64\n', 'import asyncio\nimport base64\n'),
           ('class SegmentService:\n    def __init__(self, segmenter: Optional[Any] = None) -> None:\n        self.segmenter = segmenter or SamSegmenter()\n',
            'class SegmentAbandoned(Exception):\n    """The caller closed the connection before its cut-out started (' + MARK + ')."""\n\n\n'
            'class SegmentService:\n    def __init__(self, segmenter: Optional[Any] = None) -> None:\n        self.segmenter = segmenter or SamSegmenter()\n'
            '        self._turn = asyncio.Lock()\n        self.dropped = 0\n'),
           ('    async def run(self, request: SegmentRequest) -> dict[str, Any]:\n        image = _decode_data_url(request.image)\n'
            '        return await run_blocking(self.segmenter.segment, image, request.box, request.max_side)\n',
            '    async def run(self, request: SegmentRequest, gone: Optional[Any] = None) -> dict[str, Any]:\n'
            '        # One at a time in any case (SAM lock); waiting here keeps the shared worker threads free for ratings and OCR.\n'
            '        if gone is None or os.getenv("VF_SEGMENT_ABANDON", "1") == "0":\n'
            '            image = _decode_data_url(request.image)\n'
            '            return await run_blocking(self.segmenter.segment, image, request.box, request.max_side)\n'
            '        async with self._turn:\n'
            '            if await gone():\n'
            '                self.dropped += 1\n'
            '                logger.info("cut-out dropped, its caller is gone (%d so far)", self.dropped)\n'
            '                raise SegmentAbandoned()\n'
            '            image = _decode_data_url(request.image)\n'
            '            return await run_blocking(self.segmenter.segment, image, request.box, request.max_side)\n')]


def patch(text, pairs, undo=False):
    if (MARK in text) != undo:
        return text
    for old, new in pairs:
        a, b = (new, old) if undo else (old, new)
        if text.count(a) != 1:
            raise RuntimeError('SigLIP engine cut-out code changed: ' + a.strip().splitlines()[0][:80])
        text = text.replace(a, b)
    return text


def patch_tree(app, undo=False):
    """Both files or none; returns True when something was written."""
    files = [(Path(app) / 'api.py', API), (Path(app) / 'segment.py', SEGMENT)]
    old = [p.read_text(encoding='utf-8') for p, _ in files]
    new = [patch(t, pairs, undo) for t, (_, pairs) in zip(old, files)]
    for (path, _), before, after in zip(files, old, new):
        compile(after, str(path), 'exec')
        if after != before:
            temp = path.with_name(path.name + '.next')
            temp.write_text(after, encoding='utf-8', newline=''); temp.chmod(path.stat().st_mode); temp.replace(path)
    return new != old


if __name__ == '__main__':
    args = [x for x in sys.argv[1:] if x != '--undo']
    print('segment-abandon', 'changed' if patch_tree(args[0] if args else APP, '--undo' in sys.argv) else 'unchanged')
