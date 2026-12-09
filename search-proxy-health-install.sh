#!/bin/bash
# vf-custom:proxy-health-v1 (2026-11-30) - installer for the search app patch. Run on the HOST.
#
# What the patch does (files next to this script, in search-proxy-health/):
#   services/proxy_pool.py   a proxy starts with the failure streak the database remembers and sits out
#                            the matching pause (180 s doubling to 30 min, past 5 failures in a row up
#                            to 6 h), so a restart no longer hands out the known dead proxies first
#   services/task_runner.py  a proxy that answers none of the first 8+ downloads of a task (or at most
#                            1 in 10 of 16+) is marked failed and the task goes on with another proxy,
#                            at most 3 swaps; SearXNG only gets proxies with fewer than 3 failures in a
#                            row; the waiting tasks are put back in the background at start, so the
#                            HTTP server answers at once
#   database.py              list_pool_proxies also returns the failure streak
#
# Each file is replaced as a whole, and only when the live file is exactly the original this patch was
# written against. After an image update that changed one of them the script stops and changes
# nothing: the patch then has to be carried over by hand.
# Idempotent. Does NOT restart the search app; the patch is active after its next start:
#   kill -TERM $(pgrep -f "[u]vicorn app.main:app --host 127.0.0.1 --port 8093")   (the supervisor starts it again)
#   then: prlimit --nofile=65536:524288 --pid <new pid>
# Back: copy the *.before-proxy-health-20261130 files over the three files and restart the search app.
set -euo pipefail
C=${VF_CONTAINER:-aufsetzen-vidforge}
D=$(cd "$(dirname "$0")" && pwd)/search-proxy-health
APP=/app/engines/search/app
TAG=before-proxy-health-20261130
FILES=(services/task_runner.py services/proxy_pool.py database.py)
declare -A ORIG=(
  [services/task_runner.py]=54d3bd753e6790e2a706ae8b0c146180
  [services/proxy_pool.py]=92d9df0e564a73eb49687b0d543e7301
  [database.py]=30b54adcfc8dfaafd8894e52bba418aa
)
md5() { md5sum | cut -d' ' -f1; }

todo=()
for rel in "${FILES[@]}"; do
  src=$D/$(basename "$rel")
  [ -f "$src" ] || { echo "STOP: $src is missing"; exit 2; }
  grep -q "vf-custom:proxy-health-v1" "$src" || { echo "STOP: $src does not carry the patch marker"; exit 2; }
  new=$(md5 < "$src")
  live=$(docker exec "$C" cat "$APP/$rel" | md5)
  if [ "$live" = "$new" ]; then
    echo "ok    $rel (already installed)"
  elif [ "$live" = "${ORIG[$rel]}" ]; then
    todo+=("$rel")
  else
    echo "STOP: $rel in the container is neither the known original nor the patch (md5 $live). Nothing was changed."
    exit 2
  fi
done

for rel in "${todo[@]}"; do
  src=$D/$(basename "$rel")
  docker exec "$C" sh -c "[ -e '$APP/$rel.$TAG' ] || cp -p '$APP/$rel' '$APP/$rel.$TAG'"
  docker cp -q "$src" "$C:$APP/$rel.new"
  docker exec "$C" sh -c "chown --reference='$APP/$rel.$TAG' '$APP/$rel.new' && chmod --reference='$APP/$rel.$TAG' '$APP/$rel.new' && mv '$APP/$rel.new' '$APP/$rel'"
  echo "wrote $rel (backup $rel.$TAG)"
done

# Syntax check without writing byte code.
docker exec "$C" python3.12 -c "
import ast, sys
for rel in sys.argv[1:]:
    ast.parse(open('$APP/' + rel).read(), rel)
print('syntax ok')" "${FILES[@]}"
if [ ${#todo[@]} -gt 0 ]; then
  echo "installed ${#todo[@]} file(s); active after the next start of the search app"
else
  echo "nothing to do"
fi
