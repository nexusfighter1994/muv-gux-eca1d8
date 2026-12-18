"""vf-custom:clipvault-embed-fallback-v1 (2026-12-18, owner: "wenns ueber einbetten nicht klappt wuerd ichs auf den healthys probieren").
ClipVault downloads with the web_embedded client (see README). A video whose owner blocks embedding fails there with
"Playback on other websites has been disabled" / "... blocked it from display on this website or application".
This patch of ClipVault's app/services/downloader.py (upstream 2026.12.13) lets such a failure run the configured fallback
clients once on the same proxy. When the fallback fails too, the ORIGINAL embed error is raised, so the proxy is not blamed
for YouTube's bot wall on the other clients.
usage: downloader-embed-fallback-patch.py <upstream downloader.py> <out>"""
import sys

MARKER = "# vf-custom:clipvault-embed-fallback-v1"
OLD_SHOULD = '''def _should_try_client_fallback(exc: BaseException, platform: str) -> bool:
    return (
        platform == "youtube"
        and bool(config.YTDLP_YOUTUBE_FALLBACK_PLAYER_CLIENTS)
        and classify_error(exc) in CLIENT_FALLBACK_REASONS
    )
'''
NEW_SHOULD = MARKER + '''
_VF_EMBED_BLOCK_RE = re.compile(
    r"Playback on other websites has been disabled|blocked it from display on this website or application", re.I)


def _vf_is_embed_blocked(exc: BaseException) -> bool:
    return bool(_VF_EMBED_BLOCK_RE.search(str(exc)))


def _should_try_client_fallback(exc: BaseException, platform: str) -> bool:
    return (
        platform == "youtube"
        and bool(config.YTDLP_YOUTUBE_FALLBACK_PLAYER_CLIENTS)
        and (classify_error(exc) in CLIENT_FALLBACK_REASONS or _vf_is_embed_blocked(exc))
    )
'''
OLD_RUN = '''        result = _run_yt_dlp_download(**fallback_kwargs)
        return _normalize_download_result(result, kwargs.get("output_stem") or kwargs["task_id"])
'''
NEW_RUN = '''        try:
            result = _run_yt_dlp_download(**fallback_kwargs)
        except Exception:
            if _vf_is_embed_blocked(exc):
                raise exc  # the video blocks embedding; the other clients' wall is not this proxy's fault
            raise
        return _normalize_download_result(result, kwargs.get("output_stem") or kwargs["task_id"])
'''


def patch(text: str) -> str:
    if MARKER in text:
        return text
    for old in (OLD_SHOULD, OLD_RUN):
        if text.count(old) != 1:
            raise SystemExit("anchor not found exactly once: " + old.splitlines()[0])
    return text.replace(OLD_SHOULD, NEW_SHOULD).replace(OLD_RUN, NEW_RUN)


if __name__ == "__main__":
    src, out = sys.argv[1], sys.argv[2]
    open(out, "w", encoding="utf-8", newline="").write(patch(open(src, encoding="utf-8", newline="").read()))
    print("patched", out)
