#!/bin/sh
# vf-ffmpeg-shim-v1 (2026-12-10, owner: "Schau was du noch optimieren kannst ... schau direkt pro versuch ob es was bringt").
# Installed as /usr/local/bin/ffmpeg (PATH finds it before /usr/bin/ffmpeg); calls by absolute path are untouched.
# Each rule is switched on by a flag file in /data/runtime/vf-ffmpeg-shim.d/<rule> (present = on), so a rule can be
# A/B-tested live without a restart. No flag directory = plain exec of /usr/bin/ffmpeg (no other work).
#   cam-veryfast: camera-move / rendered-frame encodes (raw bgr24 frames from a pipe, libx264 -preset fast) use
#                 -preset veryfast. Offline test 10.12.: -48 % CPU, file -8 %, SSIM 0.9947 vs fast (CRF unchanged).
#   still-seek, sfx-threads, sync-final: see the rules below.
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
# still-seek: one still of a chunk (app: -i X -vf setpts=PTS-STARTPTS,trim=end=T -update 1 out.jpg) decoded the chunk from
#             the start and wrote EVERY frame up to T as JPEG over the last one (3 cpu-s, 25 s per still on the full
#             server). Now it starts at the key frame 2 s before T: same last frame. 21.12.2026.
if [ -e "$D/still-seek" ]; then
  case " $* " in
    *" -vf setpts=PTS-STARTPTS,trim=end="*" -update 1 "*)
      n=$#; prev=""; t=""
      for a; do
        case "$prev:$a" in "-vf:setpts=PTS-STARTPTS,trim=end="*) t=${a##*=} ;; esac
        prev=$a
      done
      whole=${t%%.*}; frac=${t#*.}
      case "$t" in *[!0-9.]*|*.*.*|.*|"") whole=0 ;; *.?*) ;; *) whole=0 ;; esac
      if [ "$whole" -ge 5 ]; then
        prev=""
        for a; do
          case "$prev:$a" in
            *:-i) set -- "$@" -ss "$((whole-2))" -noaccurate_seek -i ;;
            "-vf:setpts=PTS-STARTPTS,trim=end="*) set -- "$@" "trim=end=2.$frac" ;;
            *) set -- "$@" "$a" ;;
          esac
          prev=$a
        done
        shift "$n"
      fi ;;
  esac
fi
# sfx-threads: the sound-effect step decodes the whole finished video to 64x36 grey frames, with one thread. Four decoder threads
#              give the same frames in a quarter of the time (the video is done after this step). 21.12.2026.
if [ -e "$D/sfx-threads" ]; then
  case " $* " in
    *" -threads 1 -i "*"/vf-sfx-cuts-"*".gray ")
      n=$#; done=0; prev=""
      for a; do
        if [ "$done" = 0 ] && [ "$prev" = "-threads" ] && [ "$a" = 1 ]; then a=4; done=1; fi
        set -- "$@" "$a"; prev=$a
      done
      shift "$n" ;;
  esac
fi
# sync-final: a step that replaces the finished video (music, sound effects, room tone) writes a new file of 0.5-2 GB and the app
#             then renames it over the old one on its main thread. On such a rename ext4 first pushes the whole file to the disk:
#             the API stood still for 4-10 s per finished video. Now the file is on the disk before ffmpeg reports success, and
#             the rename takes 0.03-0.1 s. The child dies with this shell (SIGKILL included). 22.12.2026.
if [ -e "$D/sync-final" ]; then
  out=""
  for a; do out=$a; done
  case "$out" in
    *.mp4.music-*.mp4|*.mp4.sfx-*.mp4|*.mp4.roomtone-*.mp4)
      exec 3<&0 # dash gives a background program /dev/null as input
      setpriv --pdeathsig KILL /usr/bin/ffmpeg "$@" <&3 3<&- &
      p=$!
      trap 'kill -TERM "$p" 2>/dev/null' TERM INT HUP
      wait "$p"; rc=$?
      while kill -0 "$p" 2>/dev/null; do wait "$p"; rc=$?; done
      if [ "$rc" = 0 ]; then sync -d "$out" 2>/dev/null; fi
      exit "$rc" ;;
  esac
fi
exec /usr/bin/ffmpeg "$@"
