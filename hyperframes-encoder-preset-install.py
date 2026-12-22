"""Opaque animations on the Home PC are encoded with x264 veryfast CRF 17 and 2 threads instead of medium CRF 18 (2026-12-22, night round).
The encoder of finished animation frames was the biggest single item on the Home PC (4 of 24 threads). Measured on 547 original frames of
three real animations: CPU -67 %, SSIM to the frames 0.98066 instead of 0.98010 (worst frame 0.82888 / 0.82846), file +10 %.
Home only: on the server bin/hf-ffmpeg-vps.sh already turns the same call into veryfast with 2 threads. Transparent ones (ProRes) are untouched.
Used by home-ffmpeg-worker/live-20261221/graphics-encoder-preset.py on|off|status (keeps the release pins right)."""
MARK = 'vf-custom:home-encoder-preset-v1'
START = 'function buildStreamingArgs('
PAIRS = [('standard: { preset: "medium", quality: 18, codec: "h264" },', 'standard: { preset: "veryfast", quality: 17, codec: "h264" }, /* ' + MARK + ' */'),
         ('args.push("-c:v", encoderName, "-preset", preset2);\n', 'args.push("-c:v", encoderName, ...(encoderName === "libx264" && preset2 === "veryfast" ? ["-threads", "2"] : []), "-preset", preset2);\n')]


def patch(text, undo=False):
    if (MARK in text) != undo:
        return text
    a, b = PAIRS[0][::-1] if undo else PAIRS[0]
    if text.count(a) != 1:
        raise RuntimeError('Hyperframes preset table changed')
    text = text.replace(a, b)
    a, b = PAIRS[1][::-1] if undo else PAIRS[1]
    at = text.index(START); i = text.find(a, at)
    if i < 0 or i - at > 9000:
        raise RuntimeError('Hyperframes streaming encoder changed')
    return text[:i] + b + text[i + len(a):]
