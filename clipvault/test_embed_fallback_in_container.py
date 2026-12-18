# Run INSIDE the ClipVault container: python3 test_embed_fallback_in_container.py <patched downloader.py>
import importlib.util, sys
spec = importlib.util.spec_from_file_location("app.services.downloader_vftest", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.config.YTDLP_YOUTUBE_FALLBACK_PLAYER_CLIENTS = ["tv", "android_vr"]
m._cleanup_output_stem = lambda stem: None
m._normalize_download_result = lambda result, stem: result
EMBED = "ERROR: Video unavailable. This video contains content from Formula One Management, who has blocked it from display on this website or application"
EMBED2 = "ERROR: Video unavailable. Playback on other websites has been disabled by the video owner"
WALL = "ERROR: [youtube] x: Sign in to confirm you’re not a bot. This helps protect our community."
GONE = "ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader"
def run(seq):
    calls = []
    def fake(**kw):
        calls.append(kw.get("youtube_player_clients"))
        r = seq[len(calls) - 1]
        if isinstance(r, str): raise Exception(r)
        return r
    m._run_yt_dlp_download = fake
    try:
        return "ok", m._run_yt_dlp_download_with_client_fallback(task_id="t", platform="youtube"), calls
    except Exception as e:
        return "err", str(e), calls
ok = True
def check(name, cond):
    global ok; ok = ok and cond; print(("PASS " if cond else "FAIL ") + name)
s, r, c = run([EMBED, {"file_path": "x"}]);  check("embed block -> fallback clients succeed", s == "ok" and c == [None, ["tv", "android_vr"]])
s, r, c = run([EMBED2, {"file_path": "x"}]); check("playback disabled -> fallback too", s == "ok" and len(c) == 2)
s, r, c = run([EMBED, WALL]);                check("fallback walled -> ORIGINAL embed error (proxy not blamed)", s == "err" and "Formula One" in r and len(c) == 2)
s, r, c = run([WALL, {"file_path": "x"}]);   check("bot wall still falls back as before", s == "ok" and len(c) == 2)
s, r, c = run([WALL, WALL]);                 check("bot wall twice -> wall error as before", s == "err" and "not a bot" in r)
s, r, c = run([GONE]);                       check("removed video -> no fallback", s == "err" and len(c) == 1)
s, r, c = run([{"file_path": "x"}]);         check("success -> one call", s == "ok" and len(c) == 1)
sys.exit(0 if ok else 1)
