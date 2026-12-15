#!/bin/sh
# v25 (30.11.2026): the rules run in vf-api-priority.py now: one process that reads /proc once per second
# (~0.03 cores) instead of this shell loop with about ten ps/pgrep/awk starts per second (0.30-0.33 cores).
# Same rules, same order, same log file. Compared before the switch: 1,279 command lines classified identically,
# 100 s dry run next to v24 without one lasting difference.
# The shell version v24 with all notes (v1-v24) is vf-api-priority.sh.v24-shell. Way back:
#   cp -p /opt/aufsetzen/claude-watch/vf-api-priority.sh.v24-shell /opt/aufsetzen/claude-watch/vf-api-priority.sh
#   systemctl restart vf-api-priority
exec /usr/bin/python3 /opt/aufsetzen/claude-watch/vf-api-priority.py
