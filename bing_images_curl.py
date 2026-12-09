# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bing images, fetched with the system ``curl`` binary and without a proxy.

vf-custom:direct-bing-v2, 2026-11-30 (owner: "Fixe jetzt mal die search engine da kommt ja immer fehler").

Why this engine exists: Bing answers its image endpoint with ``200`` and an EMPTY body for many requests,
which SearXNG reports as "bing images: parsing error". How often depends on the client and on the exact
URL. Measured that night from the same server address: SearXNG's own client (curl_cffi with browser
impersonation) got images for 9 of 24 requests, Python's urllib for 10 to 12 of 16, plain ``curl`` for
nearly all; the pool proxies were worse still. And where one URL form came back empty, another form of
the same query (without the market, the older ``async=1`` form, or the full result page) had images.

So this engine asks with ``curl`` and walks through those forms until one of them has images. It is an
*offline* engine for SearXNG: it does its own fetching in :py:obj:`search`, SearXNG's network layer (and
with it the proxy pool) is not involved.
"""

import json
import subprocess
import time
from urllib.parse import urlencode

from lxml import html

from searx.result_types import EngineResults

about = {
    "website": "https://www.bing.com/images",
    "wikidata_id": "Q182496",
    "official_api_documentation": "https://github.com/MicrosoftDocs/bing-docs",
    "use_official_api": False,
    "require_api_key": False,
    "results": "HTML",
}

engine_type = "offline"
categories = ["images"]
paging = True

base_url = "https://www.bing.com"
curl_binary = "curl"
curl_timeout = 3
"""Seconds for one request (curl ``--max-time``)."""
total_budget = 6.0
"""Seconds for all forms of one search together; SearXNG is asked with a limit of 7 s."""
enough_images = 10
"""An answer with at least this many images ends the search; a thinner one is kept while the next form is tried."""
user_agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
page_size = 35
max_body_bytes = 4 * 1024 * 1024


def market(locale: str | None) -> dict[str, str]:
    """``setlang`` / ``cc`` for a locale such as ``ja-JP``; empty for ``all``, ``auto`` or nothing."""
    lang, _, territory = str(locale or "").replace("_", "-").partition("-")
    if not (lang.isalpha() and 2 <= len(lang) <= 3) or lang.lower() in ("all", "auto"):
        return {}
    found = {"setlang": lang.lower()}
    if territory.isalpha() and len(territory) == 2:
        found["cc"] = territory.upper()
    return found


def candidate_urls(query: str, pageno: int = 1, locale: str | None = None) -> list[str]:
    """The forms of one request, in the order they are tried. The first is what ``bing_images`` builds."""
    first = (max(1, int(pageno or 1)) - 1) * page_size + 1
    region = market(locale)
    forms: list[tuple[str, dict[str, str | int]]] = [
        ("/images/async", {"q": query, "mmasync": "1", "first": first, "count": page_size, **region}),
        ("/images/async", {"q": query, "mmasync": "1", "first": first, "count": page_size}),
        ("/images/async", {"q": query, "async": "1", "first": first, "count": page_size, **region}),
        ("/images/search", {"q": query, "form": "HDRSC3", "first": first}),
    ]
    urls: list[str] = []
    for path, args in forms:
        url = base_url + path + "?" + urlencode(args)
        if url not in urls:
            urls.append(url)
    return urls


def fetch(url: str, timeout: float | None = None) -> str:
    """Body of ``url`` as text; an empty string when curl fails, times out or answers with an HTTP error."""
    seconds = max(1.0, float(curl_timeout if timeout is None else timeout))
    command = [
        curl_binary, "--silent", "--show-error", "--fail", "--compressed", "--location", "--max-redirs", "3",
        "--max-time", "%.1f" % seconds, "--max-filesize", str(max_body_bytes), "--user-agent", user_agent, "--", url,
    ]
    try:
        done = subprocess.run(command, capture_output=True, timeout=seconds + 3, check=False)
    except (OSError, subprocess.SubprocessError):
        return ""
    if done.returncode != 0:
        return ""
    return done.stdout[:max_body_bytes].decode("utf-8", "replace")


def parse(body: str) -> list[dict[str, str]]:
    """Image entries of one Bing answer; an empty list when the body holds none."""
    if not body or not body.strip():
        return []
    try:
        dom = html.fromstring(body)
    except (ValueError, html.etree.ParserError, html.etree.XMLSyntaxError):
        return []
    found: list[dict[str, str]] = []
    for anchor in dom.xpath('//a[@class="iusc"][@m]'):
        try:
            metadata = json.loads(anchor.get("m"))
        except ValueError:
            continue
        if not isinstance(metadata, dict) or not metadata.get("murl") or not metadata.get("purl"):
            continue
        items = anchor.xpath("ancestor::li[1]")
        item = items[0] if items else anchor
        title = " ".join(item.xpath('.//div[@class="infnmpt"]//a/text()')).strip()
        if not title:
            titles = item.xpath('.//div[@class="infnmpt"]//a/@title')
            title = str(titles[0]).strip() if titles else str(metadata.get("t") or "")
        formats = " ".join(item.xpath('.//div[@class="imgpt"]/div/span/text()')).strip().split(" · ")
        source = " ".join(item.xpath('.//div[@class="imgpt"]//div[@class="lnkw"]//a/text()')).strip()
        found.append({
            "title": title,
            "url": str(metadata["purl"]),
            "thumbnail_src": str(metadata.get("turl") or ""),
            "img_src": str(metadata["murl"]),
            "content": str(metadata.get("desc") or ""),
            "source": source,
            "resolution": formats[0] if formats and formats[0] else "",
            "img_format": formats[1] if len(formats) >= 2 else "",
        })
    return found


def best_answer(urls: list[str], get=None, clock=time.monotonic) -> list[dict[str, str]]:
    """Images of the first form that has at least :py:obj:`enough_images`; else the fullest answer seen."""
    get = get or fetch
    deadline = clock() + total_budget
    best: list[dict[str, str]] = []
    for url in urls:
        left = deadline - clock()
        if left < 1.0:
            break
        found = parse(get(url, min(float(curl_timeout), left)))
        if len(found) > len(best):
            best = found
        if len(best) >= enough_images:
            break
    return best


def search(query: str, params: dict) -> EngineResults:
    """One page of Bing images for ``query``."""
    res = EngineResults()
    locale = params.get("searxng_locale") or params.get("language")
    for entry in best_answer(candidate_urls(query, params.get("pageno", 1), locale)):
        res.add(res.types.Image(**entry))
    return res
