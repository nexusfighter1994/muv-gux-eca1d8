#!/bin/bash
# Runs the proxy-health tests against a shadow copy of the search app inside the container (HOST side).
# The live files under /app/engines/search are not touched; the patch files next to this script are
# laid over the copy. Use it before installing, and after an image update to see whether the patch
# still fits the new app.   Usage: run-tests.sh [-v]
set -u
C=${VF_CONTAINER:-aufsetzen-vidforge}
D=$(cd "$(dirname "$0")" && pwd)
T=$D/../tests/test_search_proxy_health.py
SH=/tmp/sp-shadow
docker exec "$C" sh -c "rm -rf $SH && mkdir -p $SH && cp -a /app/engines/search/app $SH/app && find $SH -name __pycache__ -prune -exec rm -rf {} +"
docker cp -q "$D/task_runner.py" "$C:$SH/app/services/task_runner.py"
docker cp -q "$D/proxy_pool.py" "$C:$SH/app/services/proxy_pool.py"
docker cp -q "$D/database.py" "$C:$SH/app/database.py"
docker cp -q "$T" "$C:$SH/test_proxy_health.py"
docker exec -w $SH "$C" sh -c "PYTHONPATH=/app/engines/search PYTHONDONTWRITEBYTECODE=1 python3.12 -m unittest ${1:-} test_proxy_health 2>&1 | tail -40"
