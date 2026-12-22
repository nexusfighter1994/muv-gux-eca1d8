#!/bin/bash
# vf-shm-size (2026-12-22): keeps /dev/shm of the VidForge container at 3 GB (Docker default 64 MB). Remotion's browsers put their frame
# buffers there instead of on the disk (remotion-shm-install.py). Runs from cron, so a new container gets it within a minute.
# RAM is only used for what lies in there (~40 MB). Back: vf-shm-size.sh 64m and remove /etc/cron.d/vf-shm-size.
C=${VF_CONTAINER:-aufsetzen-vidforge}; SIZE=${1:-3g}; WANT=$(numfmt --from=iec "${SIZE^^}")
P=$(docker inspect -f '{{.State.Pid}}' "$C" 2>/dev/null); [ "${P:-0}" -gt 0 ] || exit 0
HAVE=$(nsenter -t "$P" -m stat -f -c '%T %b %S' /dev/shm | awk '$1=="tmpfs"{print $2*$3}')
[ -n "$HAVE" ] && [ "$HAVE" != "$WANT" ] || exit 0
nsenter -t "$P" -m mount -o "remount,size=$SIZE" /dev/shm && echo "$(date -u +%FT%TZ) /dev/shm $HAVE -> $WANT" >> /var/log/vf-shm-size.log
