#!/usr/bin/env bash
# bin/hf-ffmpeg-vps.sh: resulting arguments (dry run, nothing is encoded). Run: bash tests/hf-ffmpeg-vps.test.sh
W="$(dirname "$0")/../bin/hf-ffmpeg-vps.sh"; f=0; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; export HF_FFMPEG_VPS_DRY_RUN=1 VF_PRORES_Q4_OFF="$T/off"
eq() { r=$(bash "$W" "${@:3}" | tr '\n' '|'); if [ "$r" = "$2" ]; then echo "ok $1"; else echo "FAIL $1: $r"; f=1; fi; }
eq "prores: threads + quantizer" '-i|a b_%06d.png|-threads|3|-c:v|prores_ks|-qscale:v|4|-profile:v|4444|-y|o.mov|' -i 'a b_%06d.png' -c:v prores_ks -profile:v 4444 -y o.mov
eq "own quantizer stays" '-threads|3|-c:v|prores_ks|-bits_per_mb|400|o.mov|' -c:v prores_ks -bits_per_mb 400 o.mov
eq "x264 as before" '-i|x|-threads|2|-c:v|libx264|-preset|veryfast|-crf|18|o.mp4|' -i x -c:v libx264 -preset medium -crf 18 o.mp4
touch "$T/off"; eq "switched off = old" '-threads|3|-c:v|prores_ks|-profile:v|4444|o.mov|' -c:v prores_ks -profile:v 4444 o.mov
exit $f
