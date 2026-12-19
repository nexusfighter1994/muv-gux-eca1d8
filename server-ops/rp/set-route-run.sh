#!/bin/bash
# Runs the app settings handler in-process: rp/set-route-run.sh general|custom JSON-body
set -euo pipefail
cd /opt/aufsetzen/claude-watch
C=aufsetzen-vidforge
# 2026-12-09: the inspector is closed after every start of the API. The search guard calls this without anyone
# watching (worker count after a restart of the search app), so open it like rp/hot-run.sh does. Never closed here.
if [ "$(docker exec $C curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:9229/json/version 2>/dev/null || true)" != "200" ]; then
  P=$(docker exec $C sh -c "ps -eo pid,args" | awk '/node\.real --max-old-space-size=14336/ && /dist\/index\.mjs/ {print $1}')
  if [ "$(echo "$P" | wc -w)" = "1" ]; then docker exec $C kill -USR1 "$P"; sleep 2; fi
fi
TMP=$(mktemp /tmp/set-route.XXXXXX.js)
python3 - "$1" "$2" > "$TMP" <<"PY"
import json, sys
json.loads(sys.argv[2])
src = open("rp/set-route.js").read()
print(src.replace("__TARGET__", sys.argv[1]).replace("__BODY__", sys.argv[2]))
PY
docker exec -i $C node --input-type=module - "$(base64 -w0 "$TMP")" < rp/evp.mjs
rm -f "$TMP"
