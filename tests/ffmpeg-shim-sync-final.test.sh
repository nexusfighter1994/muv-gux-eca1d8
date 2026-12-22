#!/bin/sh
# usage: ffmpeg-shim-sync-final.test.sh <shim> <scratch dir>   (needs dash/sh, setpriv, sync; runs the shim against a fake ffmpeg)
set -u
W=$2/syncfinal.$$; mkdir -p "$W/d"; bad=0
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: '$2' != '$3'"; bad=1; fi; }
cat > "$W/ffmpeg" <<'F'
#!/bin/sh
for a; do o=$a; done
echo "$$" > "$W/pid"; echo "$*" > "$W/args"
[ -n "${EAT:-}" ] && cat > "$W/stdin"
[ -n "${SLOW:-}" ] && { trap 'echo term > "$W/term"; exit 255' TERM; i=0; while [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; }
echo data > "$o"; exit ${RC:-0}
F
printf '#!/bin/sh\necho "$*" >> "$W/synced"\n' > "$W/sync"; chmod +x "$W/ffmpeg" "$W/sync"
sed -e "s#/usr/bin/ffmpeg#$W/ffmpeg#g" -e "s#^D=.*#D=$W/d#" "$1" > "$W/shim"; chmod +x "$W/shim"; export W; PATH="$W:$PATH"; export PATH
M="$W/final.mp4.music-11-22.mp4"
sh "$W/shim" -i "a b.mp4" "$M"; ok "flag off: nothing extra" "$(cat "$W/synced" 2>/dev/null)" ""
touch "$W/d/sync-final"
sh "$W/shim" -i "a b.mp4" "$M"; ok "rc 0" "$?" 0; ok "written out" "$(cat "$W/synced")" "-d $M"; ok "arguments kept" "$(cat "$W/args")" "-i a b.mp4 $M"
rm "$W/synced"; RC=7 sh "$W/shim" -i x "$W/final.mp4.sfx-1.mp4"; ok "error code kept" "$?" 7; ok "no write-out after an error" "$(cat "$W/synced" 2>/dev/null)" ""
sh "$W/shim" -i x "$W/chunk.mp4"; ok "other files untouched" "$(cat "$W/synced" 2>/dev/null)" ""
echo hello | EAT=1 sh "$W/shim" -i - "$M"; ok "stdin passed on" "$(cat "$W/stdin")" hello
SLOW=1 sh "$W/shim" -i x "$M" & s=$!; sleep 0.6; kill -TERM $s; wait $s; ok "TERM reaches ffmpeg, its code comes back" "$? $(cat "$W/term")" "255 term"
SLOW=1 sh "$W/shim" -i x "$M" & s=$!; sleep 0.6; c=$(cat "$W/pid"); kill -KILL $s; wait $s 2>/dev/null; sleep 0.4; if kill -0 "$c" 2>/dev/null; then r=alive; else r=gone; fi; ok "KILL takes ffmpeg along" "$r" gone
rm -rf "$W"; [ $bad = 0 ] && echo "ALL OK"; exit $bad
