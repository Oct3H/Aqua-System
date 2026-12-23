import json
import unittest

from build_preview import ROOT, build_preview, update_snapshot


def data(html, name):
    raw = html.split(f'id="{name}">', 1)[1].split("</script>", 1)[0]
    return json.loads(raw)


class PreviewTests(unittest.TestCase):
    def test_preview_is_self_contained(self):
        html = build_preview()
        self.assertNotIn('href="style.css"', html)
        self.assertNotIn('src="app.js"', html)
        self.assertNotIn('src="survey.js"', html)
        self.assertIn("function surveyDelta(", html)
        self.assertNotEqual(data(html, "previewData")["liters"], data(html, "followPreview")["liters"])
        self.assertNotIn('url("field.webp")', html)
        self.assertIn('url("data:image/webp;base64,UklGR', html)
        self.assertIn("const offline = true;", html)
        self.assertLess(html.index('id="demoData"'), html.index("const offline = true;"))

    def test_recompute_from_current_demo_even_when_old_snapshot_is_invalid(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        demo = data(html, "demoData")
        demo["defaults"]["target"] = 0
        source = ('<script type="application/json" id="demoData">' + json.dumps({k: demo[k] for k in ('demo', 'defaults')}) +
                  '</script><script type="application/json" id="previewData">stale</script>')
        result = data(update_snapshot(source), "previewData")
        self.assertEqual(result["liters"], 0)
        self.assertEqual(result["sites"], len({(p["x"], p["y"]) for p in demo["demo"]}))
        x, y, moisture, risk, mm, liters, nearest, neighbors = result["cells"][0]
        self.assertEqual((risk, mm, liters), ("low", 0, 0))
        self.assertGreater(neighbors, 0)

    def test_incomplete_template_fails(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        with self.assertRaises(ValueError):
            update_snapshot(html.replace('id="previewData"', 'id="missing"'))
