#!/bin/sh
# Probe every Home SSH forward end to end (expects HTTP 401 without token = Home reached).
# --fix: a forward that does not answer in 8 s is held by a stale sshd session (e.g. after an internet
# outage); kill that session so the Home scripts can bind it again (they retry on their own).
# 2026-11-12: after a short outage the control tunnel script hung 26 min and the motion-validation/ocr
# sockets stayed bound to dead sessions.
FIX=$1; D=/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime; bad=0
probe() { # name, curl-args..., owner-pid
  n=$1; shift; p=$1; shift
  r=$(timeout 8 curl -s -o /dev/null -w "%{http_code} %{time_total}" "$@" 2>/dev/null)
  case "$r" in 401*|200*) printf "%-26s ok   %s\n" "$n" "$r" ;;
  *) bad=$((bad+1)); printf "%-26s FAIL %s sshd=%s since %s\n" "$n" "${r:-timeout}" "${p:-none}" "$(ps -o lstart= -p ${p:-1} 2>/dev/null)"
     if [ "$FIX" = "--fix" ] && [ -n "$p" ] && case "$(cat /proc/$p/comm 2>/dev/null)" in sshd|sshd-session) true;; *) false;; esac; then kill "$p" && echo "   killed stale sshd $p"; fi ;;
  esac; }
for port in 18191 18194 18291 18391 18491 18591; do
  p=$(ss -ltnpH "src 10.0.3.1:$port" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  if [ -z "$p" ]; then bad=$((bad+1)); printf "%-26s MISSING (no listener)\n" "tcp $port"; continue; fi
  probe "tcp $port" "$p" "http://10.0.3.1:$port/health"
done
for s in health-ffmpeg health-siglip motion-validation ocr; do
  p=$(ss -lxpH | grep "home-$s.sock" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  if [ -z "$p" ]; then bad=$((bad+1)); printf "%-26s MISSING (no listener)\n" "sock $s"; continue; fi
  probe "sock $s" "$p" --unix-socket "$D/home-$s.sock" http://x/health
done
echo "tunnels bad: $bad"
