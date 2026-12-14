import unittest

from decision import analyze


CONFIG = dict(width=24, height=16, target=25, depth=200, efficiency=0.8, rain=2)


def point(x, y, value):
    return dict(x=x, y=y, moisture=value)


class DecisionTests(unittest.TestCase):
    def test_empty(self):
        result = analyze([], CONFIG)
        self.assertEqual(len(result["cells"]), 96)
        self.assertEqual(result["coverage"], 0)
        self.assertIsNone(result["mae"])
        for cell in result["cells"]:
            self.assertEqual(cell["risk"], "unknown")
            for key in ("moisture", "nearest", "mm", "liters"):
                self.assertIsNone(cell[key])

    def test_repeat_at_exact_center_has_no_spatial_support_elsewhere(self):
        result = analyze([point(1, 1, 19), point(1, 1, 21)], CONFIG)
        self.assertEqual(result["sites"], 1)
        self.assertIsNone(result["mae"])
        self.assertEqual(result["coverage"], 1 / 96)
        cell = result["cells"][0]
        self.assertEqual(cell["moisture"], 20)
        self.assertEqual(cell["risk"], "high")
        self.assertEqual(cell["mm"], 10)
        self.assertEqual(result["liters"], 40)

    def test_distance_weights_and_cutoff(self):
        result = analyze([point(0, 1, 20), point(3, 1, 30), point(24, 16, 0)], CONFIG)
        self.assertAlmostEqual(result["cells"][0]["moisture"], 22)
        self.assertEqual(result["cells"][0]["risk"], "medium")
        self.assertEqual(result["cells"][-1]["risk"], "unknown")
        self.assertIsNone(result["mae"])

    def test_leave_one_site_out(self):
        pts = [point(0, 1, 9), point(0, 1, 11), point(1, 1, 20), point(2, 1, 30)]
        result = analyze(pts, CONFIG)
        self.assertEqual(result["mae_count"], 3)
        self.assertAlmostEqual(result["mae"], (12 + 0 + 12) / 3)

    def test_uniform_survey_and_rain_credit(self):
        pts = [point(x, y, 20) for x in range(0, 25, 4) for y in range(0, 17, 4)]
        result = analyze(pts, CONFIG)
        self.assertEqual(result["coverage"], 1)
        self.assertEqual(result["liters"], 24 * 16 * 10)
        self.assertEqual(result["mae"], 0)
        self.assertEqual(result["cells"][12]["y"], 3)
        wet = analyze(pts, dict(CONFIG, rain=15))
        self.assertEqual(wet["liters"], 0)
        self.assertEqual(wet["cells"][0]["risk"], "high")
        self.assertEqual(analyze(pts, dict(CONFIG, target=20))["cells"][0]["risk"], "low")

    def test_invalid_input(self):
        for bad in (point(25, 1, 20), point(1, 2, -1), point(1, 1, float("nan"))):
            with self.assertRaises(ValueError):
                analyze([bad], CONFIG)
        for change in (dict(efficiency=0), dict(width=-1), dict(rain=-1), dict(depth=True)):
            with self.assertRaises(ValueError):
                analyze([], dict(CONFIG, **change))


if __name__ == "__main__":
    unittest.main()
