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
    exec /usr/local/bin/node.real --max-old-space-size=14336 --max-semi-space-size=64 --perf-basic-prof-only-functions "$@" ;;
  *) exec /usr/local/bin/node.real --max-old-space-size=14336 "$@" ;;
esac
