#!/bin/sh
# Diagnose the recurring VidForge API aborts ("uv__io_poll: Assertion `errno == EEXIST' failed", exit -6)
# and the 04.11. exit 1 "WriteStream EBADF ... close": an fd closed twice. First live catch: 08.11. 00:49:28Z,
# close() -> EBADF on the API main thread (no crash). ftrace (no ptrace, no restart) records for node /
# libuv-worker threads every epoll_ctl failure except EEXIST/ENOENT and every close() returning EBADF.
# v2: on a hit, dump the ring lines of that process from 3 s before the hit (incl. the failing close's fd)
# and the API's fd table snapshotted every second (what the fd pointed to before it was closed).
# v4 (08.11. after the 14:31Z/15:00Z aborts): full window per hit in /var/log/vf-epoll-hits/ (v3 cut it to
# 150 lines), fd-creating syscalls (socket/accept/pipe/dup/eventfd/...) so a fresh socket on a reused fd
# number is visible, and the socket inodes of the fd snapshot mapped to /proc/<pid>/net/{tcp,tcp6,unix}.
# Remove: systemctl stop vf-epoll-trace; rmdir /sys/kernel/tracing/instances/vfepoll{,in}
T=/sys/kernel/tracing; I=$T/instances/vfepoll; J=$T/instances/vfepollin; LOG=/var/log/vf-epoll-failures.log
SNAP=/var/lib/vf-epoll-fdsnap; HITS=/var/log/vf-epoll-hits; mkdir -p $SNAP $HITS
[ -d $I ] || mkdir $I; [ -d $J ] || mkdir $J
echo 1 > $I/options/record-tgid
echo 'ret < 0 && ret != -17 && ret != -2 && (comm == "node" || comm == "node.real")' > $I/events/syscalls/sys_exit_epoll_ctl/filter
echo 1 > $I/events/syscalls/sys_exit_epoll_ctl/enable
echo 'ret == -9 && ((comm == "node" || comm == "node.real") || comm == "libuv-worker")' > $I/events/syscalls/sys_exit_close/filter
echo 1 > $I/events/syscalls/sys_exit_close/enable
echo 4096 > $J/buffer_size_kb   # per CPU (16 CPUs = 64 MB, ~5 min history)
echo 1 > $J/options/record-tgid
echo '(comm == "node" || comm == "node.real") && op == 1' > $J/events/syscalls/sys_enter_epoll_ctl/filter
echo '(comm == "node" || comm == "node.real") || comm == "libuv-worker"' > $J/events/syscalls/sys_enter_close/filter
echo 1 > $J/events/syscalls/sys_enter_epoll_ctl/enable
echo 1 > $J/events/syscalls/sys_enter_close/enable
# v3: also every successful open (exit ret = new fd) of node/libuv-worker threads, so a hit shows the fd's open/close history
echo 'ret >= 0 && ((comm == "node" || comm == "node.real") || comm == "libuv-worker")' > $J/events/syscalls/sys_exit_openat/filter
echo 1 > $J/events/syscalls/sys_exit_openat/enable
# v4: every other syscall that creates an fd (ret = new fd), same threads
for s in socket accept accept4 pipe2 dup dup2 dup3 eventfd2 epoll_create1 inotify_init1 timerfd_create signalfd4 memfd_create; do
  e=$J/events/syscalls/sys_exit_$s
  [ -d $e ] || continue
  echo 'ret >= 0 && ((comm == "node" || comm == "node.real") || comm == "libuv-worker")' > $e/filter
  echo 1 > $e/enable
done
# fd table of the VidForge API every second, last 10 kept; v4 adds the net entries of its socket inodes
( n=0; pid=""; while true; do
    if [ $((n % 30)) -eq 0 ] || [ ! -d "/proc/$pid" ]; then
      pid=$(docker top aufsetzen-vidforge -eo pid,args 2>/dev/null | awk '/node(\.real)? (--[^ ]+ )*dist\/index\.mjs/ && !/awk/ {print $1; exit}')
    fi
    if [ -n "$pid" ]; then
      fds=$(ls -l /proc/$pid/fd 2>/dev/null | awk '{print $(NF-2), $NF}')
      { date -u +%FT%TZ; echo "pid $pid"; echo "$fds"; echo "net (file: line; tcp inode = field 10, unix inode = field 7)"
        echo "$fds" | sed -nE 's/.*socket:\[([0-9]+)\].*/\1/p' | awk 'NR==FNR{want[$1]=1; next} FNR>1 && (($10 in want) || ($7 in want)) {print FILENAME": "$0}' - /proc/$pid/net/tcp /proc/$pid/net/tcp6 /proc/$pid/net/unix 2>/dev/null
      } > $SNAP/snap.$((n % 10)).tmp && mv $SNAP/snap.$((n % 10)).tmp $SNAP/snap.$((n % 10))
    fi
    n=$((n + 1)); sleep 1
  done ) &
echo "$(date -u +%FT%TZ) tracer v4 started (epoll_ctl failures + EBADF closes, fd snapshots + net map, open + fd-create exits, full hit files in $HITS)" >> $LOG
cat $I/trace_pipe | while IFS= read -r line; do
  echo "$(date -u +%FT%TZ) FAIL $line" >> $LOG
  tgid=$(echo "$line" | sed -nE 's/.*\( *([0-9]+)\).*/\1/p')
  ts=$(echo "$line" | sed -nE 's/.* ([0-9]+\.[0-9]+): .*/\1/p')
  f=$HITS/hit-$(date -u +%Y%m%dT%H%M%SZ)-$ts.log
  echo "--- ring lines of tgid $tgid from 3 s before the hit (ts $ts), full copy in $f" >> $LOG
  { echo "FAIL $line"; echo "--- ring lines of tgid $tgid from 3 s before the hit (ts $ts)"
    [ -n "$tgid" ] && [ -n "$ts" ] && grep -E "\( *${tgid}\)" $J/trace | awk -v t="$ts" '{for(i=1;i<=NF;i++) if($i ~ /^[0-9]+\.[0-9]+:$/){x=substr($i,1,length($i)-1)+0; if(x>=t-3 && x<=t+0.001) print; break}}'
    echo "--- fd snapshots (oldest first)"
    ls -tr $SNAP/snap.* 2>/dev/null | while read s; do cat $s; echo "-"; done
    echo "--- end"; } > $f
  sed -n '/^--- ring lines/,/^--- fd snapshots/p' $f | tail -400 >> $LOG
  echo "--- end (fd snapshots only in $f)" >> $LOG
done
