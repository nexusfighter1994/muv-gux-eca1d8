import importlib.util, pathlib, unittest
spec = importlib.util.spec_from_file_location("cvc", pathlib.Path(__file__).parent.parent / "clipvault" / "cv-proxy-classify.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

class T(unittest.TestCase):
    def test_classify_output(self):
        self.assertEqual(m.classify_output(True, ""), "ok")
        self.assertEqual(m.classify_output(False, "ERROR: [youtube] x: Sign in to confirm you’re not a bot. This helps"), "walled")
        self.assertEqual(m.classify_output(False, "ERROR: [youtube] x: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube"), "walled")
        self.assertEqual(m.classify_output(False, "ERROR: Video unavailable. Playback on other websites has been disabled by the video owner"), "video")
        self.assertEqual(m.classify_output(False, "ERROR: Unable to connect to proxy"), "other")
    def test_decide(self):
        self.assertEqual(m.decide("scrape", "ok"), "download")
        self.assertEqual(m.decide("all", "walled"), "scrape")
        self.assertEqual(m.decide("scrape", "walled"), "scrape")
        self.assertEqual(m.decide("download", "walled", "ok"), "download")
        self.assertEqual(m.decide("download", "walled", "walled"), "scrape")
        self.assertEqual(m.decide("download", "walled", "other"), "download")   # one wall is not enough
        self.assertEqual(m.decide("download", "other"), "download")
        self.assertEqual(m.decide("scrape", "video", "ok"), "download")
        self.assertEqual(m.decide("scrape", "video", "video"), "scrape")
        self.assertEqual(m.decide("all", "other"), "all")

if __name__ == "__main__":
    unittest.main()
