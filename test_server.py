import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode

from server import create_server


POINT = dict(id="p1", x=1, y=2, moisture=20, time="2026-12-13T20:00:00+08:00",
             modules={"temperature": 20.5})
CONFIG = dict(width=60, height=40, depth=200, rain=1, target=25, efficiency=0.8)


class SurveyAPI(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "test.sqlite3"
        self.start()
        self.addCleanup(self.stop)

    def start(self):
        self.server = create_server(self.path, port=0)
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        self.worker.start()

    def stop(self):
        self.server.shutdown()
        self.worker.join()
        self.server.server_close()

    def request(self, path, body=None, status=200, **headers):
        conn = HTTPConnection(*self.server.server_address, timeout=5)
        try:
            if body is None:
                conn.request("GET", path, headers=headers)
            else:
                headers["Content-Type"] = "application/json"
                conn.request("POST", path, json.dumps(body), headers)
            response = conn.getresponse()
            data = json.loads(response.read())
            self.assertEqual(response.status, status, data)
            if status != 200:
                self.assertIn("error", data)
            return data
        finally:
            conn.close()

    def test_retries_conflict_and_restart(self):
        survey = "地块 A' OR 1=1 --"
        second = dict(POINT, id="a", time="2026-12-13T12:01:00Z")
        batch = dict(survey=survey, points=[POINT, second, POINT])
        self.assertEqual(self.request("/api/points", batch), dict(inserted=2, duplicates=1))
        self.assertEqual(self.request("/api/points", batch)["duplicates"], 3)
        self.request("/api/points", dict(survey=survey, points=[
            dict(POINT, id="new"), dict(POINT, x=3)]), 409)
        self.request("/api/points", dict(survey="B", points=[dict(POINT, x=8)]))
        self.stop()
        self.start()
        result = self.request("/api/points?" + urlencode(dict(survey=survey)))
        self.assertEqual(result["points"], [POINT, second])

    def test_validation(self):
        for patch in [dict(x=-1), dict(y=10001), dict(moisture=True),
                      dict(moisture=101), dict(moisture=float("nan")), dict(id=""),
                      dict(time="2026-12-13T20:00:00"), dict(modules=[]),
                      dict(modules={"v": float("inf")})]:
            with self.subTest(patch=patch):
                self.request("/api/points", dict(survey="A", points=[dict(POINT, **patch)]), 400)
        self.assertEqual(self.request("/api/points?survey=A")["points"], [])

    def test_analysis(self):
        points = [dict(x=x, y=4, moisture=20) for x in (2, 5, 8, 11)]
        data = self.request("/api/analyze", dict(points=points, config=CONFIG))
        self.assertEqual(len(data["cells"]), 96)
        self.assertGreater(data["liters"], 0)
        for patch in [dict(width=10), dict(efficiency=0), dict(depth=float("inf"))]:
            self.request("/api/analyze", dict(points=points, config=dict(CONFIG, **patch)), 400)

    def test_local_only(self):
        self.request("/api/points?survey=A", status=403, Host="example.com")
        self.request("/api/points", {}, 403, Origin="https://example.com")
        for path in ["/aqua.sqlite3", "/server.py", "/../server.py"]:
            self.request(path, status=404)
