"""Closed native argv syntax only; the owning CLI checks paths and probes.

Recipe names match node/home-media-recipes.mjs. No transport, FFlow imports,
policy selection, argument rewrites or filesystem access belong here.
"""
import re


SIMPLE_GRAPH = '[0:v][1:v]overlay=0:0:eof_action=pass[v]'
TIMED_GRAPH = re.compile(
    r'\[0:v\]fps=24,setsar=1\[base\];\[1:v\]fps=24'
    r'(?:,setpts=PTS\+((?:0|[1-9][0-9]{0,5})\.[0-9]{4})/TB)?\[fx\];'
    r'\[base\]\[fx\]overlay=0:0:eof_action=pass,format=yuv420p\[v\]')
STILL_GRAPH = 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=24'
PRESETS = frozenset(('veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'))
OVERLAY = ['-i', None, '-i', None, '-filter_complex', None, '-map', '[v]',
           '-map', '0:a?', '-c:v', 'libx264', '-crf', None, '-preset', None,
           '-pix_fmt', 'yuv420p', '-c:a', 'copy', None]
IMAGE = ['-loop', '1', '-i', None, '-t', None, '-vf', STILL_GRAPH, '-r', '24',
         '-pix_fmt', 'yuv420p', '-c:v', 'libx264', None]
MIRROR = ['-i', None, '-filter:v', 'hflip', '-c:v', 'libx264',
          '-preset', 'fast', '-crf', '18', '-an', None]
HIGH24_ENCODE_TAIL = [
    '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-crf', '18', '-preset', None,
    '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24/1', '-g', '48',
    '-keyint_min', '48', '-sc_threshold', '0', '-flags', '+cgop',
    '-video_track_timescale', '12288', '-movflags', '+negative_cts_offsets',
    '-c:a', 'copy', None,
]
SHORT24_ENCODE_TAIL = [
    '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-crf', '18', '-preset', None,
    '-pix_fmt', 'yuv420p', '-c:a', 'copy', None,
]
BLUR_OVERLAY = OVERLAY[:18] + ['-fps_mode','cfr','-r','24/1','-g','48',
    '-keyint_min','48','-sc_threshold','0','-flags','+cgop','-video_track_timescale','12288',
    '-movflags','+negative_cts_offsets','-c:a','copy',None]
BLUR_GRAPH = re.compile(r'\[0:v\]setpts=PTS-STARTPTS,fps=24\[bfs\];\[bfs\]split=2\[gk0\]\[gc0\];\[gc0\]trim=start=(\d{1,3}\.\d{4}):end=(\d{1,3}\.\d{4}),setpts=PTS-STARTPTS,scale=2016:1134:flags=bicubic,crop=1920:1080,gblur=sigma=18:steps=2,format=yuva420p,fade=t=in:st=0:d=(\d{1,3}\.\d{4}):alpha=1,fade=t=out:st=(\d{1,3}\.\d{4}):d=(\d{1,3}\.\d{4}):alpha=1,setpts=PTS\+(\d{1,3}\.\d{4})/TB\[gw0\];\[gk0\]\[gw0\]overlay=0:0:eof_action=pass\[gb0\];\[1:v\]fps=24,setpts=PTS\+(\d{1,3}\.\d{4})/TB\[l0\];\[gb0\]\[l0\]overlay=0:0:eof_action=pass\[v\]', re.ASCII)

# vf-custom:home-gpu-cuts-v1 (2026-11-27): exact closed matchers for chunk-fx (vPs) and chunk-layers (xQt + R3n/XMs)
_FX_SRC0 = re.compile(r'^\[0:v\]scale=1920:1080,setsar=1,format=yuv420p,split=([1-9]\d?)((?:\[b\d+src\])+)$', re.ASCII)
_FX_SRC1 = re.compile(r'^\[1:v\]scale=1920:1080,setsar=1,format=yuv420p,split=([1-9]\d?)((?:\[w\d+src\])+)$', re.ASCII)
_FX_PIECE = re.compile(r'^\[([bw])(\d+)src\]trim=start_frame=(\d{1,6}):end_frame=(\d{1,6}),setpts=PTS-STARTPTS\[p(\d+)\]$', re.ASCII)
_FX_CONCAT = re.compile(r'^((?:\[p\d+\])+)concat=n=([1-9]\d{0,2}):v=1:a=0\[v\]$', re.ASCII)

_NUM = r'(?:0|[1-9]\d{0,3})(?:\.\d{1,4})?'
_GRADE_SCALE = r'scale=[1-9]\d{1,3}:[1-9]\d{1,3}:flags=bicubic,crop=1920:1080'
_GRADE_BLUR = rf'gblur=sigma={_NUM}:steps=2'
_GRADE_LUT = (
    r"lutyuv=y='16\+\(val-16\)\*" + _NUM +
    r"':u='128\+\(val-128\)\*" + _NUM + r"(?:[+-]" + _NUM + r")?" +
    r"':v='128\+\(val-128\)\*" + _NUM + r"(?:[+-]" + _NUM + r")?'"
)
_GRADE_BODY = rf'(?:null|(?:{_GRADE_SCALE}|{_GRADE_BLUR}|{_GRADE_LUT})(?:,(?:{_GRADE_SCALE}|{_GRADE_BLUR}|{_GRADE_LUT})){{0,2}})'
_GRADE_CHAIN = re.compile(
    rf'^\[gc(\d+)\]trim=start=(\d{{1,3}}\.\d{{4}}):end=(\d{{1,3}}\.\d{{4}}),setpts=PTS-STARTPTS,'
    rf'{_GRADE_BODY},format=yuva420p'
    rf'(?:,fade=t=in:st=0:d=\d{{1,3}}\.\d{{4}}:alpha=1)?'
    rf'(?:,fade=t=out:st=\d{{1,3}}\.\d{{4}}:d=\d{{1,3}}\.\d{{4}}:alpha=1)?'
    rf',setpts=PTS\+(\d{{1,3}}\.\d{{4}})/TB\[gw(\d+)\]$',
    re.ASCII,
)
_FREEZE_A = re.compile(r'^\[fza(\d+)\]trim=end=\d{1,3}\.\d{4},tpad=stop_mode=clone:stop_duration=\d{1,3}\.\d{4},setpts=PTS-STARTPTS\[fzp(\d+)\]$', re.ASCII)
_FREEZE_B = re.compile(r'^\[fzb(\d+)\]trim=start=\d{1,3}\.\d{4}:end=\d{1,3}\.\d{4},setpts=PTS-STARTPTS\[fzq(\d+)\]$', re.ASCII)
_FREEZE_C = re.compile(r'^\[fzc(\d+)\]trim=start=\d{1,3}\.\d{4},setpts=PTS-STARTPTS\[fzr(\d+)\]$', re.ASCII)
_LAYER_PTS = re.compile(r'^\[([1-9]\d?):v\]fps=24,setpts=PTS\+(\d{1,4}\.\d{4})/TB\[l(\d+)\]$', re.ASCII)


def _valid_blur_graph(graph):
    match = BLUR_GRAPH.fullmatch(graph)
    if not match:
        return False
    values = list(map(float, match.groups()))
    start,end,fade_in,fade_start,fade_out,offset,layer_offset = values
    return (all(0 <= v <= 600 for v in values) and start < end and offset == start
            and layer_offset <= end and fade_in > 0 and fade_out > 0
            and fade_in <= end-start+0.0002 and fade_start+fade_out <= end-start+0.0002)


def _valid_chunk_fx_graph(graph):
    parts = graph.split(';')
    if not 4 <= len(parts) <= 132:
        return False
    m0, m1 = _FX_SRC0.fullmatch(parts[0]), _FX_SRC1.fullmatch(parts[1])
    if not m0 or not m1:
        return False
    n_pieces = len(parts) - 3
    if not 1 <= n_pieces <= 128:
        return False
    for idx in range(n_pieces):
        mp = _FX_PIECE.fullmatch(parts[2 + idx])
        if not mp or int(mp.group(5)) != idx:
            return False
        if int(mp.group(3)) >= int(mp.group(4)):
            return False
    mc = _FX_CONCAT.fullmatch(parts[-1])
    if not mc or int(mc.group(2)) != n_pieces:
        return False
    expected_pads = ''.join(f'[p{i}]' for i in range(n_pieces))
    return mc.group(1) == expected_pads


def _valid_chunk_layers_graph(graph, num_layers):
    if not 1 <= num_layers <= 16:
        return False
    parts = graph.split(';')
    pos = 0
    cur = '[0:v]'
    if pos < len(parts) and parts[pos] == '[0:v]setpts=PTS-STARTPTS,fps=24[bfs]':
        cur = '[bfs]'
        pos += 1
        idx = 0
        # 0..8 freeze blocks (R3n)
        while pos < len(parts) and idx < 16 and parts[pos].startswith(f'{cur}split='):
            if parts[pos] == f'{cur}split=3[fza{idx}][fzb{idx}][fzc{idx}]':
                if pos + 4 >= len(parts):
                    return False
                ma, mb, mc = _FREEZE_A.fullmatch(parts[pos + 1]), _FREEZE_B.fullmatch(parts[pos + 2]), _FREEZE_C.fullmatch(parts[pos + 3])
                if not (ma and mb and mc and int(ma.group(1)) == int(ma.group(2)) == int(mb.group(1)) == int(mb.group(2)) == int(mc.group(1)) == int(mc.group(2)) == idx):
                    return False
                if parts[pos + 4] != f'[fzp{idx}][fzq{idx}][fzr{idx}]concat=n=3:v=1:a=0,fps=24[fzs{idx}]':
                    return False
                cur = f'[fzs{idx}]'
                pos += 5
                idx += 1
            elif parts[pos] == f'{cur}split=2[fza{idx}][fzb{idx}]':
                if pos + 3 >= len(parts):
                    return False
                ma, mb = _FREEZE_A.fullmatch(parts[pos + 1]), _FREEZE_B.fullmatch(parts[pos + 2])
                if not (ma and mb and int(ma.group(1)) == int(ma.group(2)) == int(mb.group(1)) == int(mb.group(2)) == idx):
                    return False
                if parts[pos + 3] != f'[fzp{idx}][fzq{idx}]concat=n=2:v=1:a=0,fps=24[fzs{idx}]':
                    return False
                cur = f'[fzs{idx}]'
                pos += 4
                idx += 1
            elif parts[pos] == f'{cur}split=2[gk{idx}][gc{idx}]':
                if pos + 2 >= len(parts):
                    return False
                mg = _GRADE_CHAIN.fullmatch(parts[pos + 1])
                if not mg or int(mg.group(1)) != idx or int(mg.group(5)) != idx:
                    return False
                start, end, offset = float(mg.group(2)), float(mg.group(3)), float(mg.group(4))
                if not (0 <= start < end <= 600 and abs(offset - start) < 0.001):
                    return False
                if parts[pos + 2] != f'[gk{idx}][gw{idx}]overlay=0:0:eof_action=pass[gb{idx}]':
                    return False
                cur = f'[gb{idx}]'
                pos += 3
                idx += 1
            else:
                return False
    # Exactly num_layers overlay pairs
    if pos + num_layers * 2 != len(parts):
        return False
    for k in range(num_layers):
        ml = _LAYER_PTS.fullmatch(parts[pos])
        if not ml or int(ml.group(1)) != k + 1 or int(ml.group(3)) != k:
            return False
        if not (0 <= float(ml.group(2)) <= 600):
            return False
        nxt = '[v]' if k == num_layers - 1 else f'[b{k}]'
        if parts[pos + 1] != f'{cur}[l{k}]overlay=0:0:eof_action=pass{nxt}':
            return False
        cur = nxt
        pos += 2
    return pos == len(parts)


def _matches(argv, template):
    return len(argv) == len(template) and all(
        expected is None or argv[index] == expected for index, expected in enumerate(template))


def _media(value, extensions):
    return isinstance(value, str) and not value.startswith('-') and bool(
        re.search(r'\.(?:' + extensions + r')\Z', value, re.IGNORECASE))


def _matches_tail(tail):
    if _matches(tail, HIGH24_ENCODE_TAIL) and tail[9] in PRESETS:
        return True
    if _matches(tail, SHORT24_ENCODE_TAIL) and tail[9] in PRESETS:
        return True
    return False


def classify_argv(argv):
    """Return a recipe string or None, without mutating the original argv.

    Accept one remaining native -y only. The bridge has already removed it()'s
    common launch/thread prefix; unknown prefix flags must not be normalized.
    """
    if (not isinstance(argv, list) or not 1 <= len(argv) <= 256
            or any(not isinstance(value, str) or not 1 <= len(value) <= 32768
                   or any(char in value for char in ('\0', '\r', '\n')) for value in argv)):
        return None
    args = argv[1:] if argv[0] == '-y' else argv
    if not args or not _media(args[-1], 'mp4'):
        return None
    if (_matches(args, BLUR_OVERLAY) and _media(args[1], 'mp4') and _media(args[3], 'mp4|mov')
            and args[13] == '18' and args[15] in PRESETS and _valid_blur_graph(args[5])):
        return 'composite-blur-overlay'
    # chunk-fx: 2 mp4 inputs + vPs filter_complex + High24 encode tail
    if (len(args) == 6 + len(HIGH24_ENCODE_TAIL)
            and args[0] == '-i' and _media(args[1], 'mp4')
            and args[2] == '-i' and _media(args[3], 'mp4')
            and args[4] == '-filter_complex'
            and _matches(args[6:], HIGH24_ENCODE_TAIL) and args[15] in PRESETS
            and _valid_chunk_fx_graph(args[5])):
        return 'chunk-fx'
    # chunk-layers: 1 base mp4 + 1..16 overlay (mp4|mov) + xQt/R3n/XMs filter_complex + High24/Short24 tail
    if len(args) >= 6 and args[0] == '-i' and _media(args[1], 'mp4'):
        idx = 2
        layers = 0
        while idx + 1 < len(args) and args[idx] == '-i' and _media(args[idx + 1], 'mp4|mov') and layers < 16:
            idx += 2
            layers += 1
        if (layers >= 1 and idx + 1 < len(args) and args[idx] == '-filter_complex'
                and _matches_tail(args[idx + 2:])
                and _valid_chunk_layers_graph(args[idx + 1], layers)):
            return 'chunk-layers'
    if (_matches(args, OVERLAY) and _media(args[1], 'mp4')
            and _media(args[3], 'mp4|mov') and args[15] in PRESETS):
        if args[5] == SIMPLE_GRAPH and args[13] == '20':
            return 'composite-overlay'
        timed = TIMED_GRAPH.fullmatch(args[5])
        if (timed and args[13] == '18'
                and (timed[1] is None or 0 < float(timed[1]) <= 600)):
            return 'composite-overlay'
        return None
    if (_matches(args, IMAGE) and _media(args[3], 'png|jpg|jpeg|webp|bmp')
            and re.fullmatch(r'(?:0|[1-9][0-9]{0,5})\.[0-9]{3}', args[5])
            and 0.05 <= float(args[5]) <= 600):
        return 'broll-simpleimage'
    if _matches(args, MIRROR) and _media(args[1], 'mp4'):
        return 'video-mirror'
    return None
