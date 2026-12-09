#!/usr/bin/env python3
"""vf-custom:brave-images-v1 (2026-11-30) - adds the SearXNG engine "brave.images" to the image search.

Why: Bing gives data-centre addresses nothing for queries in non-Latin scripts. Measured on 2026-11-30
from the server and through 30 healthy pool proxies: Japanese and Korean queries 0 to 2 of 30 with
images, English 29 to 30 of 30; the same Japanese queries from a home connection: 35 images each. Google
and DuckDuckGo refuse the server anyway. So every image search of the Japanese videos failed
("SearXNG image search failed: bing images: parsing error") and each picture became a paid AI still.
brave.images answered 10 of 11 and 21 of 30 of those failed queries (about 200 results each).

The stock settings.yml switched brave.images off on 2026-07-18 because its parser was broken then; the
SearXNG in the image has been updated since and the engine works. An engine named in the request runs
even while `disabled: true`, so settings.yml stays as it is: only the default engine list of the search
app (app/services/searxng.py) gets the name.

Run inside the vidforge container as root:   python3.12 search-brave-images-install.py [file]
Idempotent; the search app has to be restarted afterwards (search-app-restart.sh).
Back: copy searxng.py.before-brave-images-20261130 over searxng.py and restart the search app.
"""
import ast
import os
import shutil
import sys

PATH = sys.argv[1] if len(sys.argv) > 1 else "/app/engines/search/app/services/searxng.py"
MARK = "vf-custom:brave-images-v1"
ANCHOR = '    "direct bing images",\n]\n'
ADDED = (
    '    "direct bing images",\n'
    "    # " + MARK + " - Bing gives data-centre addresses nothing for non-Latin queries (Japanese,\n"
    "    # Korean, Russian); brave.images answers them. The engine works again since the SearXNG update,\n"
    "    # and naming it here runs it although settings.yml still says `disabled: true`.\n"
    '    "brave.images",\n'
    "]\n"
)


def patch(source: str) -> str | None:
    """The patched source, or None when the patch is already in."""
    if MARK in source:
        return None
    if source.count(ANCHOR) != 1:
        raise SystemExit("STOP: the end of DEFAULT_IMAGE_ENGINES was not found exactly once (is direct-bing-v2 installed?). Nothing changed.")
    patched = source.replace(ANCHOR, ADDED)
    tree = ast.parse(patched)
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == "DEFAULT_IMAGE_ENGINES" for t in node.targets):
            names = [element.value for element in node.value.elts]
            if names[-2:] != ["direct bing images", "brave.images"]:
                raise SystemExit(f"STOP: unexpected engine list after the patch: {names}")
            return patched
    raise SystemExit("STOP: DEFAULT_IMAGE_ENGINES not found after the patch")


def build(path: str = PATH) -> str:
    """Entry for the image build (apply.py): the same edit without a backup file. Needs the direct Bing
    entry (search-direct-bing-install.py) to be in the list first; stops the build when it is not."""
    with open(path, encoding="utf-8") as handle:
        source = handle.read()
    patched = patch(source)
    if patched is None:
        return "unchanged"
    with open(path, "w", encoding="utf-8") as handle:  # in place: owner and mode stay
        handle.write(patched)
    return "patched"


def main() -> None:
    with open(PATH, encoding="utf-8") as handle:
        source = handle.read()
    patched = patch(source)
    if patched is None:
        print("ok    searxng.py (already installed)")
        return
    backup = PATH + ".before-brave-images-20261130"
    if not os.path.exists(backup):
        shutil.copy2(PATH, backup)
    with open(PATH, "w", encoding="utf-8") as handle:  # in place: owner and mode stay
        handle.write(patched)
    print(f"wrote {PATH} (backup {os.path.basename(backup)}); active after the next start of the search app")


if __name__ == "__main__":
    main()
