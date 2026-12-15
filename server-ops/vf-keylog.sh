#!/bin/sh
# Keeps the few container log lines that explain why a video stopped (licence waits, holds, pauses, failures,
# retries of the custom wrappers). The container log itself only reaches back about 45 minutes, so on 2026-11-30
# the lines of a standstill at 09:13Z were gone when it was looked at. Read-only towards VidForge.
#   log: /var/log/vf-app-key.log (moved to .1 at 200 MB)
#   start: systemd-run --unit vf-keylog -p Restart=always -p RestartSec=5 /opt/aufsetzen/claude-watch/vf-keylog.sh
#   stop:  systemctl stop vf-keylog
LOG=/var/log/vf-app-key.log
KEEP='\[vf-(auth-retry|no-card|chunk-auth-retry|pause-maps|motion-busy)\]|Pipeline failed|Retry queued|Render authorization|held instead|Video paused|Pausing video|Video resume|stalled|circuit breaker|GeoMap admission wait|Retrying interrupted'
DROP='[Bb]earer |api[_-]?[Kk]ey|[Tt]oken=|[Pp]assword|[Ss]ecret'
echo "$(date -u +%FT%TZ) vf-keylog started" >> $LOG
while true; do
  docker logs -f --since 5s aufsetzen-vidforge 2>&1 | grep --line-buffered -E "$KEEP" | grep --line-buffered -v -E "$DROP" | cut -c1-600 >> $LOG
  size=$(stat -c %s $LOG 2>/dev/null || echo 0)
  [ "$size" -gt 209715200 ] && mv -f $LOG $LOG.1
  sleep 5
done
