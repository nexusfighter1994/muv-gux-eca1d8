#!/bin/sh
# bin/ffmpeg-shim.sh, rule sfx-threads: arguments, and the frames of a real video ($1, optional) against the stock command.
set -u; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; mkdir "$T/d"; H=$(dirname "$0"); f=0
printf '#!/bin/sh\nfor a; do printf "[%%s]" "$a"; done; echo\n' > "$T/ff"; chmod +x "$T/ff"
sed -e "s#/usr/bin/ffmpeg#$T/ff#g" -e "s#^D=.*#D=$T/d#" "$H/../bin/ffmpeg-shim.sh" > "$T/shim"; sed -e "s#/usr/bin/ffmpeg#ffmpeg#g" -e "s#^D=.*#D=$T/d#" "$H/../bin/ffmpeg-shim.sh" > "$T/real"
eq() { if [ "$2" = "$3" ]; then echo "ok $1"; else echo "FAIL $1: $2 != $3"; f=1; fi; }
G="$T/vf-sfx-cuts-1.gray"
run() { sh "$T/shim" -y -filter_threads 1 -threads 1 -i 'P 1/a b.mp4' -an -vf "fps=24,scale=64:36:flags=area,format=gray" -f rawvideo -threads 1 "$1"; }
out() { echo "[-y][-filter_threads][1][-threads][$2][-i][P 1/a b.mp4][-an][-vf][fps=24,scale=64:36:flags=area,format=gray][-f][rawvideo][-threads][1][$1]"; }
eq "off = unchanged" "$(run "$G")" "$(out "$G" 1)"
touch "$T/d/sfx-threads"
eq "on: only the decoder" "$(run "$G")" "$(out "$G" 4)"
eq "short reads unchanged" "$(run "$T/vf-sfx-snap-1.gray")" "$(out "$T/vf-sfx-snap-1.gray" 1)"
eq "other commands unchanged" "$(sh "$T/shim" -threads 1 -i a.mp4 o.mp4)" '[-threads][1][-i][a.mp4][o.mp4]'
if [ "${1:-}" ]; then V=$1; else V="$T/v.mp4"; ffmpeg -v error -y -f lavfi -i testsrc2=size=640x360:rate=24 -t 20 -pix_fmt yuv420p -c:v libx264 -preset veryfast "$V"; fi
r() { s=$(date +%s); sh "$T/real" -v error -y -threads 1 -i "$V" -an -vf "fps=24,scale=64:36:flags=area,format=gray" -f rawvideo -threads 1 "$T/vf-sfx-cuts-$1.gray"; echo "$1: $(( $(date +%s)-s )) s, $(stat -c %s "$T/vf-sfx-cuts-$1.gray") bytes"; }
rm "$T/d/sfx-threads"; r one; touch "$T/d/sfx-threads"; r four
eq "same frames" "$(md5sum < "$T/vf-sfx-cuts-one.gray")" "$(md5sum < "$T/vf-sfx-cuts-four.gray")"
exit $f
