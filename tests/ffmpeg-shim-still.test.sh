#!/bin/sh
# bin/ffmpeg-shim.sh, rule still-seek: arguments, and the picture itself against the stock command. Needs ffmpeg in PATH.
set -u; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; mkdir "$T/d"; H=$(dirname "$0"); f=0
printf '#!/bin/sh\nfor a; do printf "[%%s]" "$a"; done; echo\n' > "$T/ff"; chmod +x "$T/ff"
sed -e "s#/usr/bin/ffmpeg#$T/ff#g" -e "s#^D=.*#D=$T/d#" "$H/../bin/ffmpeg-shim.sh" > "$T/shim"; sed -e "s#/usr/bin/ffmpeg#ffmpeg#g" -e "s#^D=.*#D=$T/d#" "$H/../bin/ffmpeg-shim.sh" > "$T/real"
eq() { if [ "$2" = "$3" ]; then echo "ok $1"; else echo "FAIL $1: $2 != $3"; f=1; fi; }
run() { sh "$T/shim" -y -threads 1 -i 'a b.mp4' -vf "setpts=PTS-STARTPTS,trim=end=$1" -update 1 -an -q:v 2 'o 1.jpg'; }
old() { echo "[-y][-threads][1][-i][a b.mp4][-vf][setpts=PTS-STARTPTS,trim=end=$1][-update][1][-an][-q:v][2][o 1.jpg]"; }
eq "off = unchanged" "$(run 16.4375)" "$(old 16.4375)"
touch "$T/d/still-seek"
eq "on" "$(run 16.4375)" '[-y][-threads][1][-ss][14][-noaccurate_seek][-i][a b.mp4][-vf][trim=end=2.4375][-update][1][-an][-q:v][2][o 1.jpg]'
for t in 4.9792 0.0208 16 1e3 .5 5.1.2 -7.5; do eq "unchanged for $t" "$(run $t)" "$(old $t)"; done
eq "other commands unchanged" "$(sh "$T/shim" -i a.mp4 -vf trim=end=16.4 -update 1 o.jpg)" '[-i][a.mp4][-vf][trim=end=16.4][-update][1][o.jpg]'
if [ "${1:-}" ]; then V=$1; else V="$T/v.mp4"; ffmpeg -v error -y -f lavfi -i testsrc2=size=640x360:rate=24 -t 40 -pix_fmt yuv420p -c:v libx264 -preset veryfast "$V"; fi
for t in 5.0208 9.9792 16.4375 23.0208 37.7708; do
  rm "$T/d/still-seek"; sh "$T/real" -v error -y -i "$V" -vf "setpts=PTS-STARTPTS,trim=end=$t" -update 1 -an -q:v 2 "$T/a.png"; touch "$T/d/still-seek"
  sh "$T/real" -v error -y -i "$V" -vf "setpts=PTS-STARTPTS,trim=end=$t" -update 1 -an -q:v 2 "$T/b.png"; eq "same picture at $t" "$(md5sum < "$T/a.png")" "$(md5sum < "$T/b.png")"
done
exit $f
