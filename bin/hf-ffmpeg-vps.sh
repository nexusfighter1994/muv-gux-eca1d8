#!/usr/bin/env bash
# vf-custom:hf-ffmpeg-vps-v1 (2026-11-28)
# HyperFrames VPS ffmpeg wrapper:
# - libx264: rewrite -preset medium -> -preset veryfast (preserving -crf, bt709, yuv420p, -bf 0, -x264-params)
#            and inject -threads 2 if -threads is not already present.
# - prores_ks: preserve all alpha/4444 flags and inject -threads 3 if -threads is not already present.
# - all other invocations: pass all arguments verbatim to /usr/bin/ffmpeg.
set -u

FFMPEG_BIN="/usr/bin/ffmpeg"

has_x264=0
has_prores=0
has_threads=0

args=("$@")
n=${#args[@]}

for ((i=0; i<n; i++)); do
  a="${args[$i]}"
  case "$a" in
    -threads|-threads:v|-threads:0)
      has_threads=1
      ;;
    -c:v|-c:v:0|-vcodec)
      if (( i + 1 < n )); then
        nxt="${args[$((i+1))]}"
        if [[ "$nxt" == "libx264" ]]; then
          has_x264=1
        elif [[ "$nxt" == "prores_ks" ]]; then
          has_prores=1
        fi
      fi
      ;;
  esac
done

if (( has_x264 == 0 && has_prores == 0 )); then
  exec "$FFMPEG_BIN" "$@"
fi

out=()
threads_injected=0

for ((i=0; i<n; i++)); do
  a="${args[$i]}"
  if (( has_x264 == 1 )) && [[ "$a" == "-preset" ]] && (( i + 1 < n )) && [[ "${args[$((i+1))]}" == "medium" ]]; then
    out+=("-preset" "veryfast")
    i=$((i + 1))
    continue
  fi
  if (( has_threads == 0 && threads_injected == 0 )) && [[ "$a" == "-c:v" || "$a" == "-c:v:0" || "$a" == "-vcodec" ]] && (( i + 1 < n )); then
    nxt="${args[$((i+1))]}"
    if (( has_x264 == 1 )) && [[ "$nxt" == "libx264" ]]; then
      out+=("-threads" "2")
      threads_injected=1
    elif (( has_prores == 1 )) && [[ "$nxt" == "prores_ks" ]]; then
      out+=("-threads" "3")
      threads_injected=1
    fi
  fi
  out+=("$a")
done

if [[ "${HF_FFMPEG_VPS_DRY_RUN:-0}" == "1" ]]; then
  printf '%s\n' "${out[@]}"
  exit 0
fi

exec "$FFMPEG_BIN" "${out[@]}"
