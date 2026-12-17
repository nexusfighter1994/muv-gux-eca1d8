import importlib.util, os, unittest
s = importlib.util.spec_from_file_location("r", os.path.join(os.path.dirname(os.path.abspath(__file__)), "llm-router.py")); R = importlib.util.module_from_spec(s); s.loader.exec_module(R)
C, F, L, G, X = R.DEFAULT, R.FLASH, R.LUNA, "glm-5.3-flash", R.M1017
plan = lambda market, rel=None: R.build(C, market, rel or R.Reliability(), 1000.0)
class T(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(R.parse_best("Best estimated discount among the 149 offer(s) eligible for this request is 97.0182%. Lower"), (97.0182, 149)); self.assertIsNone(R.parse_best("nope"))
        self.assertEqual(R.parse_best("No marketplace sellers currently meet the minimum 100% listed discount for gpt-6-luna. Best listed discount among the 216 offer(s) eligible for this request is 99.891%. Lower your minimum"), (99.891, 216))
    def test_cheapest_wins_by_live_price(self):
        f = lambda m: plan(m)["kinds"]["brollSegmentScorerFrames"][0]["model"]
        self.assertEqual(f({F: 85.9, L: 86.4, G: 89.0, X: 81.9}), L)       # 12.12. 13:20Z
        self.assertEqual(f({F: 97.3, L: 90.0, G: 89.0, X: 81.9}), F)       # flash far better discounted
        self.assertEqual(f({F: 85.0, L: 70.4, G: 60.0, X: 81.9}), F)       # Luna has no seller we can use (03.12.)
        for v in plan({F: 85.0, L: 85.0, G: 99.0, X: 81.9})["kinds"].values(): self.assertNotIn(G, [x["model"] for x in v])   # GLM is out, however cheap
    def test_limits_and_keys(self):
        one = plan({F: 85.9, L: 97.0, X: 81.9})["kinds"]["*text"]
        self.assertEqual([(x["model"], x["min"], x["key"]) for x in one], [(L, 80, "fifth")])       # one model: one loose ask
        self.assertTrue(all(80 <= x["min"] <= 99 for v in plan({F: 80.1, L: 99.99, X: 0})["kinds"].values() for x in v))
        self.assertEqual(R.pick_key(C["keys"], 98), "third"); self.assertIsNone(R.pick_key(C["keys"], 79))
    def test_minimum_is_the_break_even(self):
        s = C["steps"]["brollSegmentScorerFrames"]; u = lambda m, d: s[m]["cost"] * s[m]["q"] * (100 - d)
        a = plan({F: 88.2, L: 97.0, X: 81.9})["kinds"]["brollSegmentScorerFrames"]
        self.assertEqual([x["model"] for x in a], [L, F, L])                                         # a vanished peak: Luna at 84 % still comes first
        self.assertLessEqual(a[0]["min"], 85); self.assertLessEqual(u(L, a[0]["min"]), u(F, 88.2)); self.assertGreater(u(L, a[0]["min"] - 1), u(F, 88.2))
        self.assertLessEqual(u(F, a[1]["min"]), u(L, 80)); self.assertEqual(a[2]["min"], 80)
        b = plan({F: 96.0, L: 84.0, X: 81.9})["kinds"]["brollSegmentScorerFrames"]
        self.assertEqual(b[0]["model"], F); self.assertLessEqual(u(F, b[0]["min"]), u(L, 84.0))
    def test_owner_first_and_empty_market(self):
        p = plan({F: 90, L: 90, X: 95.0}); self.assertTrue(p["ownerFirstOpen"]); self.assertEqual(p["kinds"], {})
        self.assertEqual(plan({})["kinds"], {})
    def test_unreliable_model_is_left_out_and_restart_resets(self):
        r = R.Reliability(); k = "brollSegmentScorerFrames|" + L
        r.update({"since": "a", "at": 1, "byAsk": {k: {"ok": 100, "fail": 0, "market": 0}}}, 0); r.update({"since": "a", "at": 2, "byAsk": {k: {"ok": 104, "fail": 16, "market": 0}}}, 60)
        self.assertAlmostEqual(r.rates("brollSegmentScorerFrames")[L][0], .2); m = {F: 86, L: 86, X: 0}
        self.assertEqual(plan(m, r)["kinds"]["brollSegmentScorerFrames"][0]["model"], F); self.assertEqual(plan(m, r)["kinds"]["*text"][0]["model"], L)
        r.update({"since": "b", "at": 3, "byAsk": {}}, 120); self.assertEqual(r.rates("brollSegmentScorerFrames"), {})
if __name__ == "__main__": unittest.main()
