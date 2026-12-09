"""2026-12-02: add a persistent default VIDFORGE_IMAGE_SEARCH_DEADLINE_MS = 60 min to a custom.mjs copy (after the chunk-render
timeout default). Usage: isd-patch.py <custom.mjs>"""
import io
import sys

p = sys.argv[1]
s = io.open(p, encoding="utf-8", newline="").read()
if "VIDFORGE_IMAGE_SEARCH_DEADLINE_MS" in s:
    print(p, "already")
    sys.exit(0)
anchor = "  process.env.VIDFORGE_CHUNK_RENDER_TIMEOUT_MS = String(96 * 3600e3);\n}\n"
assert s.count(anchor) == 1, (p, s.count(anchor))
add = (
    "// 02.12.2026 (owner: \"Broll image spinnt auch wieder fixe es zuerst\"): image searches waited ~17 min in the search queue during\n"
    "// one big video's search wave and then hit the stock 20-min search deadline (VIDFORGE_SEARCH_POLL_TIMEOUT_MS default), so the\n"
    "// segments got AI stills instead of web images. 60 min gives the queue time to drain; search workers stay at the owner's 20.\n"
    "if (process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS == null || String(process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS).trim() === '') {\n"
    "  process.env.VIDFORGE_IMAGE_SEARCH_DEADLINE_MS = String(60 * 60e3);\n"
    "}\n"
)
s = s.replace(anchor, anchor + add)
io.open(p, "w", encoding="utf-8", newline="").write(s)
print(p, "patched")
