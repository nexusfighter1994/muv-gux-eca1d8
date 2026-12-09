"""2026-12-02: persistent version of cjk-image-query-hot.js (v2) in the server bundle: the image query agent zWn gets
language "English" and adaptive false for Korean/Japanese/Chinese scripts, so it writes English search terms (its stock
prompt says "Write the queries in the language of the video"). Replaces the v1 edit (adaptive off only) when present.
Usage: cjk-image-query-disk.py <index.mjs>"""
import io
import sys

p = sys.argv[1]
s = io.open(p, encoding="utf-8", newline="").read()
head = "async function zWn({context:e,srtSegment:t,videoBrief:r,language:n,jobId:o,adaptive:i,variant:a,avoid:s,topic:c=null}={}){"
cjk = "/^(korean|japanese|chinese|ko|ja|zh|zh-cn|zh-tw|zh-hans|zh-hant)$/i"
v1 = (head + "let l=globalThis.__vfCjkImageQueryEnglish!==!1&&" + cjk + ".test(String(n||\"\").trim())?!1:cXa(i)"
      "/* vf-custom:cjk-image-query-english-v1 owner 02.12.2026 */,")
stock = head + "let l=cXa(i),"
v2 = (head + "globalThis.__vfCjkImageQueryEnglish!==!1&&" + cjk + ".test(String(n||\"\").trim())&&(n=\"English\",i=!1)"
      "/* vf-custom:cjk-image-query-english-v2 owner 02.12.2026: CJK scripts -> English image search terms */;let l=cXa(i),")
if "vf-custom:cjk-image-query-english-v2" in s:
    print(p, "already v2")
    sys.exit(0)
if s.count(v1) == 1:
    s = s.replace(v1, v2)
elif s.count(stock) == 1:
    s = s.replace(stock, v2)
else:
    raise SystemExit(f"{p}: anchor not found (v1 {s.count(v1)}, stock {s.count(stock)})")
io.open(p, "w", encoding="utf-8", newline="").write(s)
print(p, "patched v2")
