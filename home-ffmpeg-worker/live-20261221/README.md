Live Home ffmpeg worker files of 2026-12-21 (copied from E:\VidForgeHomeBoost\vf-speed-20261002\ffmpeg).
- pc_nvenc_high.py: utility-any-source-clock-v2 (1/90000 sources to NVENC) is OFF via runtime/utility-any-clock.off: Home fell from ~840 to ~160 jobs/10 min with it on. Delete that file to switch it on live (no restart).
  go to NVENC; output clock set to the native x264 one and checked. Backup there: .before-any-source-clock-20261221.
- pc_ffmpeg_worker.py: vf-custom:trim-no-spill-v1 - knob gpu-turbo.json "lowResSpill": false. Backup .before-no-spill-20261221.
A/B on 5 real sources: contract OK, properties identical, SSIM 0.986-1.000, size x1.0-2.0.
