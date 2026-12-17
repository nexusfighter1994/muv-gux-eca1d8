#!/bin/bash
# vf-custom:proxy-probe-v1 - runs the probe-limiter tests AND the proxy-health tests against a shadow copy of the
# search app inside the container (HOST side). The live files under /app/engines/search are not touched: the
# proxy-health files and this patch's proxy_pool.py are laid over the copy. Usage: run-tests.sh [-v]
set -u
C=${VF_CONTAINER:-aufsetzen-vidforge}
D=$(cd "$(dirname "$0")" && pwd)
H=$D/../search-proxy-health
SH=/tmp/sp-probe-shadow
docker exec "$C" sh -c "rm -rf $SH && mkdir -p $SH && cp -a /app/engines/search/app $SH/app && find $SH -name __pycache__ -prune -exec rm -rf {} +"
docker cp -q "$H/task_runner.py" "$C:$SH/app/services/task_runner.py"
docker cp -q "$H/database.py" "$C:$SH/app/database.py"
docker cp -q "$D/proxy_pool.py" "$C:$SH/app/services/proxy_pool.py"
docker cp -q "$D/../tests/test_search_proxy_health.py" "$C:$SH/test_proxy_health.py"
docker cp -q "$D/../tests/test_search_proxy_probe.py" "$C:$SH/test_proxy_probe.py"
docker exec -w $SH "$C" sh -c "PYTHONPATH=/app/engines/search PYTHONDONTWRITEBYTECODE=1 python3.12 -m unittest ${1:-} test_proxy_probe test_proxy_health 2>&1 | tail -40"
docker exec "$C" rm -rf "$SH"
