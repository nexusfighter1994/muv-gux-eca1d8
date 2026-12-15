#!/bin/sh
# vf-ffmpeg-shim-v1 (2026-12-10, owner: "Schau was du noch optimieren kannst ... schau direkt pro versuch ob es was bringt").
# Installed as /usr/local/bin/ffmpeg (PATH finds it before /usr/bin/ffmpeg); calls by absolute path are untouched.
# Each rule is switched on by a flag file in /data/runtime/vf-ffmpeg-shim.d/<rule> (present = on), so a rule can be
# A/B-tested live without a restart. No flag directory = plain exec of /usr/bin/ffmpeg (no other work).
#   cam-veryfast: camera-move / rendered-frame encodes (raw bgr24 frames from a pipe, libx264 -preset fast) use
#                 -preset veryfast. Offline test 10.12.: -48 % CPU, file -8 %, SSIM 0.9947 vs fast (CRF unchanged).
# The VVC detector can outscore a real MP3 in a staged composition input.
# Insert the demuxer before that input only. Never change output options.
case "$*" in
  */inputs/voiceover_*.mp3*)
    n=$#; input=0; explicit=0
    for a; do
      if [ "$input" = 1 ]; then
        case "$a" in
          /data/engines/fflow/tmp/jobs/job_*/*/inputs/voiceover_*.mp3)
            if [ "$explicit" = 0 ] && /usr/local/bin/python3 -I -S -B /opt/vf-custom/bin/vf-voiceover-mp3.py "$a"; then
              set -- "$@" -f mp3
            fi ;;
        esac
        set -- "$@" -i "$a"
        input=0; explicit=0
      elif [ "$a" = -i ]; then
        input=1
      else
        if [ "$a" = -f ]; then explicit=1; fi
        set -- "$@" "$a"
      fi
    done
    if [ "$input" = 1 ]; then set -- "$@" -i; fi
    shift "$n" ;;
esac
D=/data/runtime/vf-ffmpeg-shim.d
[ -d "$D" ] || exec /usr/bin/ffmpeg "$@"
if [ -e "$D/cam-veryfast" ]; then
  raw=0
  for a; do [ "$a" = "rawvideo" ] && raw=1; done
  if [ "$raw" = 1 ]; then
    n=$#; prev=""
    for a; do
      if [ "$prev" = "-preset" ] && [ "$a" = "fast" ]; then a="veryfast"; fi
      set -- "$@" "$a"; prev=$a
    done
    shift "$n"
  fi
fi
exec /usr/bin/ffmpeg "$@"
