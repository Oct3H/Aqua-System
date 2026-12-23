import json
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from http.client import HTTPConnection
from io import StringIO
from pathlib import Path
from unittest.mock import patch

import replay
from server import create_server


HEADER = "survey,id,time,x,y,moisture,simulated"
ROW = "SIM-01,P01,2026-12-13T08:00:00+08:00,2.5,7.5,20,true"
POINT = dict(id="P01", time="2026-12-13T08:00:00+08:00", x=2.5, y=7.5,
             moisture=20, modules={"simulated": True})


def batch(*points):
    return json.dumps({"survey": "SIM-01", "points": points}).encode()


class ReplayFormatTests(unittest.TestCase):
    def test_csv_bom_quoted_device_and_metadata(self):
        csv = ("\ufeff" + HEADER + ",field_id,depth_mm,calibration_id,device_id,temperature\r\n"
               + ROW + ',west,150,cal-1,"车,1",-2.5\r\n')
        data = replay.parse_log(csv.encode(), ".CSV")
        modules = dict(simulated=True, field_id="west", depth_mm=150,
                       calibration_id="cal-1", device_id="车,1", temperature=-2.5)
        self.assertEqual(data, dict(survey="SIM-01", points=[dict(POINT, modules=modules)]))

    def test_time_zone_order_equal_times_and_retransmission(self):
        other = dict(POINT, id="P02", time="2026-12-12T23:59:59Z")
        retest = dict(POINT, id="P03", moisture=21, time="2026-12-13T00:00:00Z")
        data = replay.parse_log(batch(POINT, other, POINT, retest), ".json")
        self.assertEqual(data["points"], [other, POINT, retest])
        with self.assertRaises(ValueError):
            replay.parse_log(batch(POINT, dict(POINT, moisture=30)), ".json")

    def test_unmarked_json_keeps_original_records(self):
        original = {k: v for k, v in POINT.items() if k != "modules"}
        result = replay.parse_log(batch(original), ".json")
        self.assertEqual(result["points"], [original])
        self.assertEqual(replay.batch_key(original), (False, None, None, None))

    def test_invalid_csv_never_treats_blank_as_zero(self):
        for invalid in [HEADER, HEADER + ",x\n" + ROW + ",1",
                        HEADER + ",extra\n" + ROW + ",1", HEADER + "\n" + ROW + ",1",
                        HEADER + "\n" + ROW[:-5], HEADER + "\n" + ROW.replace(",20,", ",,"),
                        HEADER + "\n" + ROW.replace("true", "0"),
                        HEADER + "\n" + ROW + "\n" + ROW.replace("SIM-01", "SIM-02")]:
            with self.subTest(csv=invalid), self.assertRaises(ValueError):
                replay.parse_log(invalid.encode(), ".csv")

    def test_invalid_json_and_readings(self):
        for content in [b"[]", b"{", b"\xff", b" " * 1048577, batch(), batch(*([POINT] * 501)),
                        batch(dict(POINT, time="2026-12-13T09:00:00")),
                        batch(dict(POINT, moisture=None)), batch(dict(POINT, x=1e10)),
                        batch(dict(POINT, modules={"temperature": float("nan")}))]:
            with self.subTest(length=len(content)), self.assertRaises(ValueError):
                replay.parse_log(content, ".json")

    def test_incompatible_or_invalid_metadata(self):
        for extra in [dict(simulated=False), dict(field_id="B"), dict(depth_mm=100),
                      dict(calibration_id="other"), dict(simulated="true"),
                      dict(field_id=""), dict(depth_mm=0), dict(calibration_id=None)]:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                changed = dict(POINT, id="P02", modules={**POINT["modules"], **extra})
                replay.parse_log(batch(POINT, changed), ".json")

    def test_cli_preview_never_connects(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / "survey.csv"
            log.write_text(HEADER + "\n" + ROW, encoding="utf-8")
            output = StringIO()
            with patch("replay.send") as send, redirect_stdout(output):
                replay.main([str(log)])
            send.assert_not_called()
            self.assertIn("SIM-01", output.getvalue())
            self.assertIn("模拟", output.getvalue())


class ReplayHTTPTests(unittest.TestCase):
    def test_lost_ack_retry_and_atomic_conflict(self):
        with tempfile.TemporaryDirectory() as folder, create_server(
                Path(folder) / "test.sqlite3", port=0) as server:
            worker = threading.Thread(target=server.serve_forever, args=(0.01,))
            worker.start()
            try:
                port = server.server_port
                data = replay.parse_log(batch(POINT), ".json")
                self.assertEqual(replay.send(data, port), {"inserted": 1, "duplicates": 0})
                self.assertEqual(replay.send(data, port), {"inserted": 0, "duplicates": 1})
                update = batch(dict(POINT, id="P02"), dict(POINT, moisture=25))
                with self.assertRaisesRegex(ValueError, "409"):
                    replay.send(replay.parse_log(update, ".json"), port)
                conn = HTTPConnection(*server.server_address, timeout=5)
                try:
                    conn.request("GET", "/api/points?survey=SIM-01")
                    self.assertEqual(json.load(conn.getresponse()), {"points": [POINT]})
                finally:
                    conn.close()
            finally:
                server.shutdown()
                worker.join()
