#!/bin/sh
# vf-heap-wrapper 2026-11-12: API died twice from V8 heap OOM at the default 4144 MB limit.
# 12.11. 18:20 local: 10240 -> 14336 (RSS reached 9.9 GB after 2.5 h, owner chose restart).
# 13.11. 01:00 local: the API process (dist/index.mjs) also gets --max-semi-space-size=64. perf 23:50Z:
#   Scavenger 14 % of the saturated main thread (young generation default 16 MB). Other node calls unchanged.
# 13.11. 02:55 local: API also gets --perf-basic-prof-only-functions (writes /tmp/perf-<pid>.map) so the perf
#   sampling can name the JS function that takes 16-23 % of the main thread (unnamed JIT frame 01:45Z).
# 13.11. 10:40 local: final assembly bakes its transitions 4 at a time instead of 2 (bundle hRi: env
#   VF_TRANSITION_BAKE_CONCURRENCY, default floor(cores/8)). Measured: transitions took 16-38 of 44-62 min.
# Rollback: mv /usr/local/bin/node.real /usr/local/bin/node
case " $* " in
  *" dist/index.mjs "*) : "${VF_TRANSITION_BAKE_CONCURRENCY:=4}"; export VF_TRANSITION_BAKE_CONCURRENCY
    # Native scene switch wins over old per-video 3D shares. Does not affect GeoMap.
    : "${VIDFORGE_THREE_D:=0}"; export VIDFORGE_THREE_D
    # vf-api-env-defaults-v1 (30.11. Claude): values that were only set hot in the running API and in docker-compose.apps.yml;
    # an API restart inside the container lost them. Defaults for the API process, the container env wins.
    : "${VIDFORGE_ANIMATION_SEGMENT_CONCURRENCY:=24}"; export VIDFORGE_ANIMATION_SEGMENT_CONCURRENCY
    : "${VIDFORGE_ANIMATION_STALL_TIMEOUT_MS:=1800000}"; export VIDFORGE_ANIMATION_STALL_TIMEOUT_MS
    : "${VIDFORGE_CA_FINISH:=0}"; export VIDFORGE_CA_FINISH
    : "${VF_VIDEO_PIPELINE_MAX_DOWNLOADS:=1}"; export VF_VIDEO_PIPELINE_MAX_DOWNLOADS
    : "${VIDFORGE_PROGRESS_SNAPSHOT_MIN_MS:=5000}"; export VIDFORGE_PROGRESS_SNAPSHOT_MIN_MS
    : "${VIDFORGE_RENDER_THREADS:=1}"; export VIDFORGE_RENDER_THREADS
    : "${PRODUCER_BROWSER_GPU_MODE:=software}"; export PRODUCER_BROWSER_GPU_MODE
    : "${PRODUCER_DISABLE_GPU:=true}"; export PRODUCER_DISABLE_GPU
    : "${PRODUCER_HEADLESS_SHELL_PATH:=/app/render/remotion-engine/remotion/node_modules/.remotion/chrome-headless-shell/linux64/chrome-headless-shell-linux64/chrome-headless-shell}"; export PRODUCER_HEADLESS_SHELL_PATH
    : "${HYPERFRAMES_FFMPEG_PATH:=/data/runtime/bin/hf-ffmpeg-vps.sh}"; export HYPERFRAMES_FFMPEG_PATH
    # vf-malloc-arena-v1 (03.12.2026 Claude, owner "Ja mach"): after 72.7 h the API had ~5.1 GB native memory outside V8
    #   (glibc arena fragmentation suspected, 18 threads); 2 arenas keep it smaller. Undo: delete these 3 lines.
    : "${MALLOC_ARENA_MAX:=2}"; export MALLOC_ARENA_MAX
    exec /usr/local/bin/node.real --max-old-space-size=14336 --max-semi-space-size=64 --perf-basic-prof-only-functions "$@" ;;
  *) exec /usr/local/bin/node.real --max-old-space-size=14336 "$@" ;;
esac
