import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlencode
from unittest.mock import patch

from server import create_server


POINT = dict(id="p1", x=1, y=2, moisture=20, time="2026-12-13T20:00:00+08:00",
             modules={"temperature": 20.5})
CONFIG = dict(width=60, height=40, depth=200, rain=1, target=25, efficiency=0.8)
LOCAL = dict(base="http://127.0.0.1:11434/v1", model="example", revision="")


class ServerStartup(unittest.TestCase):
    def test_loopback_startup_needs_no_reverse_dns(self):
        with tempfile.TemporaryDirectory() as tmp, patch("socket.gethostbyaddr") as lookup:
            lookup.side_effect = AssertionError("Loopback startup waited for reverse DNS")
            with create_server(Path(tmp) / "test.sqlite3", port=0) as server:
                self.assertEqual(server.server_address, ("127.0.0.1", server.server_port))
                self.assertGreater(server.server_port, 0)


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

    def test_field_image(self):
        conn = HTTPConnection(*self.server.server_address, timeout=5)
        self.addCleanup(conn.close)
        conn.request("GET", "/field.webp")
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Content-Type"), "image/webp")
        self.assertEqual(response.read()[8:12], b"WEBP")

    def test_rover_disabled(self):
        self.assertIsNone(self.request("/api/rover")["port"])
        body = dict(action="pause", missionId="test")
        self.request("/api/rover", body, 503)
        self.request("/api/rover", body, 403, Origin="http://example.org")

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

    def test_survey_list_is_chronological_and_omits_readings(self):
        self.assertEqual(self.request("/api/surveys"), {"surveys": []})
        fields = dict(field_id="east", depth_mm=120, calibration_id="C1")
        later = dict(POINT, id="p2", time="2026-12-13T13:00:00Z",
                     modules=dict(fields, device_id="internal"))
        self.request("/api/points", dict(survey="A", points=[later]))
        self.request("/api/points", dict(survey="A", points=[POINT]))
        simulated = dict(POINT, time="2026-12-13T12:30:00Z", modules={"simulated": True})
        self.request("/api/points", dict(survey="B", points=[simulated]))
        items = self.request("/api/surveys")["surveys"]
        self.assertEqual(items, [
            dict(fields, survey="A", count=2, simulated=False, start=POINT["time"], end=later["time"]),
            dict(survey="B", count=1, simulated=True, field_id=None, depth_mm=None,
                 calibration_id=None, start=simulated["time"], end=simulated["time"])])
        self.assertEqual(self.request("/api/points?survey=A")["points"], [later, POINT])

    def test_survey_conflicts_reject_entire_upload(self):
        fields = dict(field_id="east", depth_mm=120, calibration_id="C1")
        first = dict(POINT, modules=fields)
        self.request("/api/points", dict(survey="A", points=[first]))
        for key, value in [("field_id", "west"), ("depth_mm", 100),
                           ("calibration_id", "C2"), ("simulated", True)]:
            with self.subTest(key=key):
                conflict = dict(POINT, id="p3", modules={key: value})
                self.request("/api/points", dict(survey="A", points=[
                    dict(POINT, id="p2"), conflict]), 409)
        self.assertEqual(self.request("/api/points?survey=A")["points"], [first])
        simulated = dict(POINT, id="p2", modules={"simulated": True})
        self.request("/api/points", dict(survey="B", points=[simulated, POINT]), 409)
        self.assertEqual(self.request("/api/points?survey=B")["points"], [])
        self.request("/api/points", dict(survey="B", points=[
            dict(POINT, modules={"simulated": "false"})]), 400)

    def test_legacy_mixed_survey_is_flagged(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            for p in [POINT, dict(POINT, id="p2", modules={"simulated": True})]:
                db.execute("INSERT INTO samples(survey,point_id,data) VALUES(?,?,?)",
                           ("legacy", p["id"], json.dumps(p)))
        item, = self.request("/api/surveys")["surveys"]
        self.assertTrue(item["mixed"])
        self.assertIsNone(item["simulated"])

    def test_replay_preview_never_writes(self):
        batch = dict(survey="A", points=[dict(POINT, modules={"simulated": True})])
        csv = ("survey,id,time,x,y,moisture,simulated\n"
               "A,p1,2026-12-13T20:00:00+08:00,1,2,20,true\n")
        for fmt, text in [("json", json.dumps(batch)), ("csv", csv)]:
            body = dict(format=fmt, text=text)
            self.assertEqual(self.request("/api/replay/preview", body), batch)
        for body in [dict(format="csv", text="bad headers"), dict(format="txt", text=csv),
                     dict(format="json", text=42), dict(format="json", text="{}")]:
            self.request("/api/replay/preview", body, 400)
        self.assertEqual(self.request("/api/surveys"), {"surveys": []})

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

    def test_model_settings(self):
        self.assertEqual(self.request("/api/model"), {"revision": ""})
        for base in ("https://example.com", "http://192.168.0.1:8000/v1",
                     "http://localhost:8000@elsewhere/v1", "http://localhost:0/v1",
                     "https://api.openai.com/v1?x", "http://127.0.0.1:1234/v1#x"):
            self.request("/api/model", dict(LOCAL, base=base, key="fake"), 400)
        self.request("/api/model", LOCAL, 403, Origin="https://example.com")
        self.request("/api/model", dict(LOCAL, base="https://api.openai.com/v1"), 400)
        cloud = dict(LOCAL, base="https://api.openai.com/v1", key="fake-test-key")
        public = self.request("/api/model", cloud)
        self.assertTrue(public["hasKey"])
        self.assertNotIn(cloud["key"], json.dumps(public))
        self.assertEqual(public, self.request("/api/model"))
        self.request("/api/model", LOCAL, 409)
        local = self.request("/api/model", dict(LOCAL, revision=public["revision"]))
        self.assertFalse(local["hasKey"])
        self.request("/api/model", dict(clear=True, revision=local["revision"]))
        self.assertEqual(self.request("/api/model"), {"revision": ""})

    def test_model_explanation(self):
        body = dict(points=[dict(POINT, x=2.5, y=2.5)], config=CONFIG, revision="")
        self.request("/api/explain", body, 409)
        with patch("model_hub.chat", return_value="OK") as chat:
            self.request("/api/model/test", LOCAL)
            self.assertEqual(self.request("/api/model"), {"revision": ""})
            self.assertNotIn("moisture", str(chat.call_args))
            body["revision"] = self.request("/api/model", LOCAL)["revision"]
            self.request("/api/explain", dict(body, revision="stale"), 409)
            self.request("/api/explain", dict(body, mask=[True]), 400)
            self.request("/api/explain", dict(body, mask=[False]+[True]*95), 400)
            self.assertEqual(chat.call_count, 1)
            result = self.request("/api/explain", dict(body, mask=[True]+[False]*95))
            self.assertEqual(result["text"], "OK")
            request = str(chat.call_args)
            self.assertIn("A1", request)
            self.assertNotIn("temperature", request)
            self.assertNotIn(POINT["time"], request)
            self.assertNotIn("p1", request)

    def test_model_transport(self):
        with patch("model_hub.HTTPSConnection") as transport:
            settings = dict(LOCAL, base="https://api.openai.com/v1", key="fake-secret")
            conn = transport.return_value
            response = conn.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"choices":[{"message":{"content":"OK"}}]}'
            self.request("/api/model/test", settings)
            args = conn.request.call_args.args
            self.assertEqual(args[:2], ("POST", "/v1/chat/completions"))
            self.assertEqual(args[3]["Authorization"], "Bearer fake-secret")
            self.assertFalse(json.loads(args[2])["stream"])
            for status in (302, 401, 429, 500, 200):
                response.status = status
                response.read.return_value = b'{"error":"fake-secret"}'
                data = self.request("/api/model/test", settings, 502)
                self.assertNotIn("fake-secret", str(data))
            conn.request.side_effect = TimeoutError
            self.request("/api/model/test", settings, 504)

    def test_field_boundary_and_source(self):
        revision = self.request("/api/model", LOCAL)["revision"]
        sample = dict(POINT, x=2.5, y=2.5, modules={"simulated": True})
        body = dict(revision=revision, config=CONFIG, mask=[True]+[False]*95)
        with patch("model_hub.chat", return_value="OK") as chat:
            outside = dict(sample, x=5.1)
            self.request("/api/explain", dict(body, points=[sample, outside]), 400)
            self.request("/api/explain", dict(body, points=[sample, POINT]), 400)
            self.request("/api/explain", dict(body, points=[sample], simulated=False), 400)
            chat.assert_not_called()
            self.request("/api/explain", dict(body, points=[sample, dict(sample, x=5)]))
            summary = json.loads(chat.call_args.args[1].splitlines()[-1])
            self.assertEqual(summary["数据"], "模拟")
            self.assertEqual(summary["独立采样位置数"], 2)
            self.assertEqual(summary["田内格数"], 1)
            self.assertEqual(summary["可估算区建议水量m³"], 0.3)
            self.assertNotIn("可估算区建议水量L", summary)
            body["config"] = dict(CONFIG, target=21)
            self.request("/api/explain", dict(body, points=[sample]))
            summary = json.loads(chat.call_args.args[1].splitlines()[-1])
            self.assertEqual(summary["可估算区建议水量m³"], "＜0.1")

    def test_secret_reuse_by_origin(self):
        settings = self.request("/api/model", dict(LOCAL, key="unit-test-key"))
        data = dict(LOCAL, revision=settings["revision"])
        with patch("model_hub.chat", return_value="OK") as chat:
            self.request("/api/model/test", data)
            self.assertEqual(chat.call_args.args[0]["key"], "unit-test-key")
            self.request("/api/model/test", dict(data, base="http://localhost:1234/v1"))
            self.assertEqual(chat.call_args.args[0]["key"], "")
        self.stop()
        self.start()
        self.assertEqual(self.request("/api/model"), {"revision": ""})
