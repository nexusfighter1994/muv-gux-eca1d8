"""Remotion clips are packed with x264 "superfast" instead of the default "medium" (2026-12-22, owner: "maximale segmente pro minute").
Remotion encodes the finished frames on one thread and passes no preset. On frames of real renders, same crf 18: CPU -60 %, SSIM to the
frames 0.9982 instead of 0.9980, files 2.6x bigger (1.7-2.8 MB per clip; they are encoded again further on). Only libx264 without a preset
of its own is touched. Read at every render, no restart: runtime file vf-remotion-preset = a preset name, or "off" for Remotion's default.
usage: python remotion-encoder-preset-install.py [encoder-threads.mjs] [--undo]"""
import sys
from pathlib import Path

TARGET = '/app/render/remotion-engine/remotion/encoder-threads.mjs'
MARK = 'vf-custom:remotion-encoder-preset-v1'
OLD_HOOK = '  return ({ args }) => withEncoderThreads(args, n);\n'
NEW_HOOK = '  return ({ args }) => withEncoderPreset(withEncoderThreads(args, n)); // ' + MARK + '\n'
OLD_TOP = 'export function parseEncoderThreads(raw) {\n'
NEW_TOP = '''import { readFileSync as vfReadPreset } from "node:fs"; // ''' + MARK + '''
const VF_PRESETS = new Set(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"]);

// ''' + MARK + ''': libx264 without a preset gets a faster one, right before the output path.
export function withEncoderPreset(args, file = process.env.VF_REMOTION_PRESET_FILE || "/data/runtime/vf-remotion-preset") {
  if (!Array.isArray(args) || !args.includes("libx264") || args.includes("-preset")) return args;
  let preset = "superfast";
  try { preset = vfReadPreset(file, "utf8").trim() || preset; } catch { /* default */ }
  return VF_PRESETS.has(preset) ? [...args.slice(0, -1), "-preset", preset, args[args.length - 1]] : args;
}

''' + OLD_TOP


def patch(text, undo=False):
    pairs = [(OLD_HOOK, NEW_HOOK), (OLD_TOP, NEW_TOP)]
    if undo:
        if MARK not in text: return text
        for a, b in pairs:
            if text.count(b) != 1: raise RuntimeError('Remotion encoder preset hook partial')
            text = text.replace(b, a)
        return text
    if MARK in text:
        if any(text.count(b) != 1 for _, b in pairs): raise RuntimeError('Remotion encoder preset hook partial')
        return text
    for a, b in pairs:
        if text.count(a) != 1: raise RuntimeError('Remotion encoder-threads.mjs changed')
        text = text.replace(a, b)
    return text


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--undo']
    path = Path(args[0] if args else TARGET)
    old = path.read_text(encoding='utf-8'); new = patch(old, '--undo' in sys.argv)
    if new != old:
        temp = path.with_name(path.name + '.next'); temp.write_text(new, encoding='utf-8'); temp.chmod(path.stat().st_mode); temp.replace(path)
    print('changed' if new != old else 'unchanged')
