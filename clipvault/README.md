# ClipVault: getting past YouTube's bot wall with datacenter proxies

State 2026-12-18. ClipVault (upstream 2026.12.13, yt-dlp 2026.12.12) downloads YouTube clips through a pool of
datacenter proxies without cookies. On 2026-12-18 nearly every download began to fail, first with
"The current session has been rate-limited by YouTube for up to an hour", then with
"Sign in to confirm you're not a bot" (player response `LOGIN_REQUIRED`).

**Installing it on another system:** step by step in `CLAUDE-SETUP.md`, section 6d.

## What we measured

Fresh yt-dlp process per try, no cookies, proxies that had rested for 1.5 h:

| Setting | Result |
| --- | --- |
| default clients (tv_samsung + visionos), web_safari, mweb, tv, tv_simply, android_vr, ios, android, web | 0 of 6 each |
| `--impersonate chrome/safari`, `player_skip`, bgutil PO-token server | no change (the token server is never asked) |
| no proxy, server IP | walled too |
| **`web_embedded`** | **178 of 1400 proxies pass** |

The pass/fail of `web_embedded` is a stable property of the proxy: the 178 passers gave 520 of 534 on a retest,
150 failers gave 2 of 300. On the passers the default client still fails (8 of 178).

## The fix (no ClipVault code change)

1. **Client:** environment of the ClipVault container
   `YTDLP_YOUTUBE_PLAYER_CLIENTS=web_embedded` and `YTDLP_YOUTUBE_FALLBACK_PLAYER_CLIENTS=tv,android_vr`.
   It has to be the environment: download child processes read their config from it, not from the runtime settings table.
2. **Proxies:** ClipVault's own per-proxy field `usage`. Proxies that pass the embedded player get `download`,
   walled ones get `scrape` (YouTube search still works on them). Nothing is deleted or switched off.
3. **Keep it current:** `cv-proxy-classify.py` re-tests every active proxy (one `--simulate` try with `web_embedded`),
   promotes passers, demotes a clean proxy only after two walls in a row, and never demotes below 60 clean proxies.
   Cron example in `cron.d/`. Off switch: `cv-proxy-classify-off` in the ClipVault data volume.

Result on the first 10 minutes: 216 downloads ok, 9 failed (96 %), before that 0-2 ok per minute.

## Embed-blocked videos (mod 2)

`downloader-embed-fallback-patch.py` patches ClipVault's `app/services/downloader.py` (anchored edits on upstream 2026.12.13,
mounted read-only into the container). An embed-blocked video now runs the fallback clients once on the same proxy.
If that fails too, the original embed error is raised, so the proxy is not blamed for the bot wall of the other clients.
Test inside the container: `PYTHONPATH=/app python3 test_embed_fallback_in_container.py <patched file>` (7 checks).
The classifier logs `normal_ok` = how many of 60 clean proxies pass yt-dlp's normal clients, to see when that route recovers.

## Known gap

Videos whose owner blocks embedding fail with this client ("Playback on other websites has been disabled",
"contains content from Formula One Management"). That was 4-9 % of our tasks.

## Tools (run inside the ClipVault container)

| File | Use |
| --- | --- |
| `ytmatrix.py <n> <variants>` | client matrix: n rested proxies per variant |
| `ytscan.py <tag> <count\|all\|@file> <threads> <client> [repeat]` | pass/fail per proxy for one client |
| `cvtest.py` | plain internet test of the proxies (same targets as ClipVault's test button) |
| `cvmeasure.sh <since>` | host side: ok/failed downloads per minute with reasons from the ClipVault log |
| `cv-proxy-classify.py [--dry]` | the classifier, tests in `tests/test_cv_proxy_classify.py` |

None of the tools prints a proxy URL.

## Undo

Remove the two environment lines and recreate the container, `UPDATE proxies SET usage='all'`, remove the cron file.

## downloader-hq-cut-threads-patch.py (19.12.2026, owner OK "Encoder auf 4 ok!")

- Mod `clipvault-hq-cut-threads-v1`: `-threads 4` for the `hq_cut` libx264 encodes (both uses of `HQ_CUT_FFMPEG_OUTPUT_ARGS`).
- Why: one 1080p60 job ran ~84 threads and held ~1.1 GB; 35 parallel downloads took ClipVault to 17.5 GB (two kernel OOMs on 18.12.).
- Measured (1080p60 sample, two rounds): peak 1091 MB -> 672 MB, CPU seconds and output size unchanged, a single job takes about twice as long.
- Knob: file `/app/data/cv-hq-cut-threads` (read by each download child), else env `CLIPVAULT_HQ_CUT_THREADS`, else 4; `0` = no limit.
- Install: `python3 downloader-hq-cut-threads-patch.py /opt/aufsetzen/clipvault-update-20261213/live/downloader.py` (in place, no restart; `--check` shows the state).
- Undo: knob file with `0`, or copy `downloader.py.before-hq-cut-threads-20261219` back IN PLACE (`cat backup > downloader.py`, the file is a single-file bind mount).
- After a ClipVault upstream update: run it again on the new downloader.py together with the embed-fallback patch.

## downloader-ejs-player-cache-patch.py (19.12.2026, owner OK "Versuche mal obs was bringt und clipvault trotzdem so stabil bleibt")

- Mod `clipvault-ejs-player-cache-v1`: turns on yt-dlp's preprocessed-player cache for the deno JS-challenge solver
  (`EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE`, off upstream "as files are large and we do not support rotation")
  and adds the rotation: only the newest 8 cached players stay (~4.8 MB each).
- Why: deno re-parsed the full YouTube player for every video (~2.5 CPU-s, ~110 calls/min, ~2.3 of 16 server cores).
- A/B 19.12. 18:41Z in the container, same proxy pool, client web_embedded, 3 vs 4 videos: deno CPU per extraction
  2.43-2.62 s without, 0.70-0.88 s with the cache (-70 %); wall time 9-16 s -> 5-6 s (the player download is skipped);
  same format counts (4/11/16).
- Live for download children at once (each imports downloader.py fresh). The main `app.server` process (most scrape
  calls) imports it only at its next start.
- Knob: file `/app/data/cv-ejs-player-cache` with `0` = off, else env `CLIPVAULT_EJS_PLAYER_CACHE`, else on.
- Install: `python3 downloader-ejs-player-cache-patch.py /opt/aufsetzen/clipvault-update-20261213/live/downloader.py`
  (in place, keeps the inode of the single-file bind mount; `--check` shows the state). Survives yt-dlp auto-updates.
- Undo: knob file `0`, or `cat downloader.py.before-ejs-player-cache-20261219 > downloader.py`.
