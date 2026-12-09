# Run with SearXNG's Python:  /opt/searxng/bin/python -m unittest test_bing_images_curl.py
# VF_BING_ENGINE = path of bing_images_curl.py (default: next to this file). No network is used.
import importlib.util
import os
import unittest
from urllib.parse import parse_qs, urlsplit

PATH = os.environ.get("VF_BING_ENGINE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "bing_images_curl.py")
spec = importlib.util.spec_from_file_location("bing_images_curl", PATH)
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)


def card(n, with_title=True):
    meta = '{"murl":"https://img.example/%d.jpg","purl":"https://page.example/%d","turl":"https://thumb.example/%d","desc":"d%d","t":"meta title %d"}' % (n, n, n, n, n)
    title = '<div class="infnmpt"><a title="t%d">title %d</a></div>' % (n, n) if with_title else ""
    return ('<li><div class="imgpt"><a class="iusc" m=\'%s\'></a><div><span>800 x 600 · jpeg</span></div>'
            '<div class="lnkw"><a>site%d.example</a></div></div>%s</li>' % (meta, n, title))


def page(count, start=0, **kw):
    return '<ul class="dgControl_list">' + "".join(card(i, **kw) for i in range(start, start + count)) + "</ul>"


class Market(unittest.TestCase):
    def test_locale_gives_language_and_country(self):
        self.assertEqual(engine.market("ja-JP"), {"setlang": "ja", "cc": "JP"})
        self.assertEqual(engine.market("de_DE"), {"setlang": "de", "cc": "DE"})
        self.assertEqual(engine.market("fr"), {"setlang": "fr"})

    def test_no_market_for_all_auto_or_nothing(self):
        for value in ("all", "auto", "", None, "12-34", "x"):
            self.assertEqual(engine.market(value), {}, value)


class Urls(unittest.TestCase):
    def test_first_form_is_the_stock_request(self):
        first = urlsplit(engine.candidate_urls("a b", 1, "ja-JP")[0])
        self.assertEqual(first.path, "/images/async")
        self.assertEqual(parse_qs(first.query), {"q": ["a b"], "mmasync": ["1"], "first": ["1"], "count": ["35"], "setlang": ["ja"], "cc": ["JP"]})

    def test_forms_in_order_and_without_repeats(self):
        urls = engine.candidate_urls("x", 1, "en-US")
        self.assertEqual(len(urls), 4)
        self.assertEqual(len(set(urls)), 4)
        self.assertNotIn("cc=", urls[1])
        self.assertIn("async=1", urls[2])
        self.assertTrue(urlsplit(urls[3]).path == "/images/search" and "form=HDRSC3" in urls[3])

    def test_without_a_market_the_double_form_is_dropped(self):
        urls = engine.candidate_urls("x", 1, "all")
        self.assertEqual(len(urls), 3)
        self.assertEqual(len(set(urls)), 3)

    def test_page_two_starts_at_image_36_in_every_form(self):
        for url in engine.candidate_urls("x", 2, "de-DE"):
            self.assertEqual(parse_qs(urlsplit(url).query)["first"], ["36"], url)

    def test_bad_page_numbers_mean_page_one(self):
        for pageno in (0, -3, None):
            self.assertIn("first=1&", engine.candidate_urls("x", pageno, None)[0] + "&")

    def test_query_is_encoded(self):
        url = engine.candidate_urls("宇宙 & 銀河?", 1, None)[0]
        self.assertEqual(parse_qs(urlsplit(url).query)["q"], ["宇宙 & 銀河?"])
        self.assertNotIn(" ", url)


class Parse(unittest.TestCase):
    def test_reads_every_field(self):
        found = engine.parse(page(2))
        self.assertEqual(len(found), 2)
        self.assertEqual(found[0], {"title": "title 0", "url": "https://page.example/0", "thumbnail_src": "https://thumb.example/0",
                                    "img_src": "https://img.example/0.jpg", "content": "d0", "source": "site0.example",
                                    "resolution": "800 x 600", "img_format": "jpeg"})

    def test_title_falls_back_to_the_metadata(self):
        self.assertEqual(engine.parse(page(1, with_title=False))[0]["title"], "meta title 0")

    def test_empty_blank_and_broken_bodies_give_nothing(self):
        for body in ("", "   \n", None, "<<<", "<html><body>no results</body></html>"):
            self.assertEqual(engine.parse(body), [], repr(body))

    def test_entries_without_image_or_page_address_are_skipped(self):
        bad = '<ul class="dgControl_list"><li><a class="iusc" m=\'{"murl":"","purl":"p"}\'></a></li><li><a class="iusc" m="not json"></a></li></ul>'
        self.assertEqual(engine.parse(bad + page(1)), engine.parse(page(1)))

    def test_images_outside_the_usual_list_are_found_too(self):
        body = "<div>" + card(7).replace("<li>", "<div>").replace("</li>", "</div>") + "</div>"
        self.assertEqual(engine.parse(body)[0]["img_src"], "https://img.example/7.jpg")


class BestAnswer(unittest.TestCase):
    def run_with(self, bodies, now=None):
        calls = []

        def get(url, timeout):
            calls.append((url, timeout))
            return bodies[url]

        ticks = iter(now) if now else None
        clock = (lambda: next(ticks)) if ticks else (lambda: 0.0)
        return engine.best_answer(list(bodies), get, clock), calls

    def test_first_form_with_enough_images_ends_the_search(self):
        found, calls = self.run_with({"u1": page(35), "u2": page(35, 100)})
        self.assertEqual(len(found), 35)
        self.assertEqual([c[0] for c in calls], ["u1"])

    def test_empty_first_form_falls_through_to_the_next(self):
        found, calls = self.run_with({"u1": "", "u2": "", "u3": page(20)})
        self.assertEqual(len(found), 20)
        self.assertEqual([c[0] for c in calls], ["u1", "u2", "u3"])

    def test_a_thin_answer_is_kept_but_a_fuller_one_wins(self):
        found, calls = self.run_with({"u1": page(1), "u2": page(30, 50)})
        self.assertEqual(len(found), 30)
        self.assertEqual(found[0]["img_src"], "https://img.example/50.jpg")
        self.assertEqual(len(calls), 2)

    def test_a_thin_answer_is_returned_when_nothing_better_comes(self):
        found, calls = self.run_with({"u1": page(3), "u2": "", "u3": page(2, 10)})
        self.assertEqual(len(found), 3)
        self.assertEqual(found[0]["img_src"], "https://img.example/0.jpg")
        self.assertEqual(len(calls), 3)

    def test_nothing_anywhere_gives_an_empty_list(self):
        found, calls = self.run_with({"u1": "", "u2": "<<<"})
        self.assertEqual(found, [])
        self.assertEqual(len(calls), 2)

    def test_stops_when_the_time_budget_is_used_up(self):
        # clock: start, before u1, before u2 (5.5 s gone, less than 1 s left)
        found, calls = self.run_with({"u1": "", "u2": page(35)}, now=[0.0, 0.0, 5.5])
        self.assertEqual(found, [])
        self.assertEqual([c[0] for c in calls], ["u1"])

    def test_each_request_gets_no_more_time_than_is_left(self):
        _found, calls = self.run_with({"u1": "", "u2": ""}, now=[0.0, 0.0, 4.0])
        self.assertEqual(calls[0][1], float(engine.curl_timeout))
        self.assertEqual(calls[1][1], 2.0)


class Fetch(unittest.TestCase):
    def test_missing_binary_gives_an_empty_body(self):
        old = engine.curl_binary
        engine.curl_binary = "/nonexistent/curl-binary"
        try:
            self.assertEqual(engine.fetch("https://example.invalid/"), "")
        finally:
            engine.curl_binary = old

    def test_failing_request_gives_an_empty_body(self):
        self.assertEqual(engine.fetch("http://127.0.0.1:9/nothing", 1), "")


if __name__ == "__main__":
    unittest.main()
