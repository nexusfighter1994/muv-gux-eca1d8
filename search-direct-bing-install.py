#!/usr/bin/env python3
"""vf-custom: image search, second Bing engine that leaves from the server address with plain curl.

2026-11-30, owner: "Fixe jetzt mal die search engine da kommt ja immer fehler".
Measured that night: google images = access denied, duckduckgo images = timeouts, and "bing images"
answered "parsing error" for most Japanese, English, French, Spanish and Italian queries, so those videos
found no web images. Cause: Bing answers 200 with an EMPTY body depending on the client. From the same
server address SearXNG's client (curl_cffi, browser impersonation) got images for 9 of 24 requests,
Python urllib for 10-12 of 16, the system curl for 20 of 20. The 1,253 pool proxies were worse still.

What this does (idempotent, run INSIDE the vidforge container as root):
  1. copies bing_images_curl.py (same directory as this script, or /tmp) into SearXNG's engine directory;
  2. /etc/searxng/settings.yml and runtime-settings.yml get one more engine, "direct bing images", that
     uses it. The proxied "bing images" stays as a second source;
  3. app/services/searxng.py asks that engine too (DEFAULT_IMAGE_ENGINES and the alias table).
The name deliberately does not start with "bing images": the search app matches failures to engines by
prefix, and a failure of one must not count for the other.

After it: `kill -HUP 1` restarts SearXNG (the supervisor's own reload), and the search engine process
(uvicorn app.main:app --port 8093) has to be restarted to load the changed Python file.
Way back: restore the *.before-direct-bing-20261130 files next to the three changed files and delete
bing_images_curl.py, then the same two restarts.
"""
import os
import shutil
import sys

SETTINGS = ["/etc/searxng/settings.yml", "/etc/searxng/runtime-settings.yml"]
SEARXNG_PY = "/app/engines/search/app/services/searxng.py"
ENGINE_DIR = "/opt/searxng/lib/python3.12/site-packages/searx/engines"
ENGINE_FILE = "bing_images_curl.py"
SUFFIX = ".before-direct-bing-20261130"
# Backups are for patching a running container by hand; the image build (build()) switches them off.
BACKUPS = True

# First attempt of the same night: the stock engine with `network: {proxies: {}}`. Replaced, because
# SearXNG's client gets the empty answers even without a proxy.
ENGINE_BLOCK_V1 = """  # vf-custom:direct-bing-v1 - the Bing image engine once more, without the proxy pool (see
  # search-direct-bing-install.py). Bing answers the server address for every market; most pool proxies
  # get an empty page for Japanese and English queries.
  - name: direct bing images
    engine: bing_images
    shortcut: dbi
    disabled: false
    network:
      proxies: {}
      retries: 1
"""

ENGINE_BLOCK = """  # vf-custom:direct-bing-v2 - Bing images fetched with the system curl, without the proxy pool (see
  # search-direct-bing-install.py and searx/engines/bing_images_curl.py). SearXNG's own client and the
  # pool proxies get an empty page from Bing for many queries; curl from the server address does not.
  - name: direct bing images
    engine: bing_images_curl
    shortcut: dbi
    disabled: false
    timeout: 8.0
"""

OLD_ENGINES = '''DEFAULT_IMAGE_ENGINES = [
    "google images",
    "duckduckgo images",
    "bing images",
]'''
NEW_ENGINES = '''DEFAULT_IMAGE_ENGINES = [
    "google images",
    "duckduckgo images",
    "bing images",
    # vf-custom:direct-bing-v2 - Bing through the system curl, without the proxy pool (see settings.yml)
    "direct bing images",
]'''
OLD_ALIAS = '''    "bing": "bing images",
    "brave": "brave.images",'''
NEW_ALIAS = '''    "bing": "bing images",
    "bing direct": "direct bing images",
    "brave": "brave.images",'''


def keep_backup(path):
    if not BACKUPS:
        return
    backup = path + SUFFIX
    if not os.path.exists(backup):
        shutil.copy2(path, backup)
        stat = os.stat(path)
        os.chown(backup, stat.st_uid, stat.st_gid)


def write_like(path, text):
    stat = os.stat(path)
    temporary = path + ".tmp-direct-bing"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(temporary, stat.st_mode & 0o777)
    os.chown(temporary, stat.st_uid, stat.st_gid)
    os.replace(temporary, path)


def install_engine():
    here = os.path.dirname(os.path.abspath(__file__))
    source = next((p for p in (os.path.join(here, ENGINE_FILE), os.path.join("/tmp", ENGINE_FILE)) if os.path.exists(p)), None)
    if not source:
        raise SystemExit("%s not found next to this script or in /tmp" % ENGINE_FILE)
    target = os.path.join(ENGINE_DIR, ENGINE_FILE)
    wanted = open(source, encoding="utf-8").read()
    if os.path.exists(target) and open(target, encoding="utf-8").read() == wanted:
        return "unchanged"
    like = os.stat(os.path.join(ENGINE_DIR, "bing_images.py"))
    with open(target + ".tmp-direct-bing", "w", encoding="utf-8") as handle:
        handle.write(wanted)
    os.chmod(target + ".tmp-direct-bing", like.st_mode & 0o777)
    os.chown(target + ".tmp-direct-bing", like.st_uid, like.st_gid)
    os.replace(target + ".tmp-direct-bing", target)
    return "installed"


def patch_settings(path):
    text = open(path, encoding="utf-8").read()
    if "vf-custom:direct-bing-v2" in text:
        return "unchanged"
    if "\nengines:\n" not in text or "  - name: bing images\n" not in text:
        raise SystemExit("%s: engines list or bing images entry not found" % path)
    keep_backup(path)
    replaced = ENGINE_BLOCK_V1 in text
    text = text.replace(ENGINE_BLOCK_V1, "")
    if "vf-custom:direct-bing-v1" in text or "direct bing images" in text:
        raise SystemExit("%s: an older direct-bing entry is there in an unknown form" % path)
    # The engines list is the last top-level block of both files, so the new entry goes to the end.
    tail = text[text.rindex("\nengines:\n"):]
    for line in tail.splitlines()[2:]:
        if line and not line.startswith((" ", "#")):
            raise SystemExit("%s: engines is not the last block (%r)" % (path, line[:40]))
    write_like(path, text.rstrip("\n") + "\n" + ENGINE_BLOCK)
    return "patched (v1 entry replaced)" if replaced else "patched"


def patch_python(path):
    text = open(path, encoding="utf-8").read()
    if "vf-custom:direct-bing-v" in text:
        return "unchanged"
    if text.count(OLD_ENGINES) != 1 or text.count(OLD_ALIAS) != 1:
        raise SystemExit("%s: anchors not found exactly once" % path)
    keep_backup(path)
    write_like(path, text.replace(OLD_ENGINES, NEW_ENGINES).replace(OLD_ALIAS, NEW_ALIAS))
    return "patched"


def build():
    """Entry for the image build (apply.py): the engine file, settings.yml and the search app's engine list.
    runtime-settings.yml is written by the search app at its start from settings.yml, so it does not exist
    in the image yet and is skipped. No backup files are left in the image. Raises SystemExit when an
    anchor is missing, which stops the build."""
    global BACKUPS
    BACKUPS = False
    results = {ENGINE_FILE: install_engine()}
    for path in SETTINGS:
        if os.path.exists(path):
            results[os.path.basename(path)] = patch_settings(path)
        elif path == SETTINGS[0]:
            raise SystemExit("%s is missing" % path)
    results[os.path.basename(SEARXNG_PY)] = patch_python(SEARXNG_PY)
    return results


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else "all"
    if only in ("all", "settings", "engine"):
        print(os.path.join(ENGINE_DIR, ENGINE_FILE), install_engine())
    if only in ("all", "settings"):
        for path in SETTINGS:
            print(path, patch_settings(path))
    if only in ("all", "python"):
        print(SEARXNG_PY, patch_python(SEARXNG_PY))


if __name__ == "__main__":
    main()
