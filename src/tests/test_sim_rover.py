"""Exercise the actual simulator process through the platform's two transports."""

import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path

try:
    from websockets.sync.client import connect
except ModuleNotFoundError:
    raise unittest.SkipTest("小车进程联调需要安装 websockets")

from rover_link import RoverLink
from server import create_server


class SimRoverIntegration(unittest.TestCase):
    def request(self, action=None, **fields):
        with closing(HTTPConnection(*self.server.server_address, timeout=4)) as conn:
            if action:
                payload = dict(action=action, missionId="trip", **fields)
                conn.request("POST", "/api/rover", json.dumps(payload),
                             {"Content-Type": "application/json", "Origin": self.origin})
            else:
                conn.request("GET", "/api/rover")
            response = conn.getresponse()
            body = json.loads(response.read())
            self.assertEqual(response.status, 200, body)
            if action:
                self.assertTrue(body["ok"])
                self.assertTrue(body["requestId"])
            return body

    def mission(self, state, condition=lambda m: True):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            packet = json.loads(self.watch.recv(timeout=max(0, deadline - time.monotonic())))
            if packet["type"] != "telemetry":
                continue
            self.assertEqual(packet["schema"], "aqua.link.v1")
            self.assertEqual(packet["deviceId"], "SIM-01")
            self.assertIs(packet["simulated"], True)
            self.assertGreater(packet["seq"], self.seq)
            self.seq = packet["seq"]
            mission = packet["mission"]
            if mission is None:
                if state is None:
                    return
                continue
            self.assertEqual((mission["missionId"], mission["fieldId"]), ("trip", "plot"))
            if mission["state"] == state and condition(mission):
                return mission
        self.fail(f"未收到 {state} 状态")

    def test_dispatch_pause_detour_resume_and_finish(self):
        db = Path(self.enterContext(tempfile.TemporaryDirectory())) / "test.sqlite3"
        self.server = self.enterContext(create_server(db, 0))
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        link = self.enterContext(RoverLink(self.server.server_port, 0))
        self.server.rover = link
        worker = threading.Thread(target=self.server.serve_forever, args=(.01,))
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)
        port = self.request()["port"]
        self.assertEqual(port, link.port)
        watch = f"ws://127.0.0.1:{port}/watch"
        self.watch = self.enterContext(connect(watch, origin=self.origin, proxy=None))
        self.seq = -1
        rover = subprocess.Popen([sys.executable, "-B", Path(__file__).resolve().parents[1] / "sim_rover.py",
                                  "--port", str(port)])
        try:
            self.mission(None)
            # The only detour around cell 3 passes through cells 14, 15, and 16.
            plan = dict(missionId="trip", fieldId="plot", width=60, height=40,
                        speed=8, heights=[0] * 96, path=list(range(6)), stops=[0, 5],
                        edges=[[i, i + 1] for i in range(5)] + [[2, 14], [14, 15], [15, 16], [16, 4]])
            self.request("dispatch", plan=plan)
            moving = self.mission("running", lambda m: m["telemetry"]["x"] > 2.5)
            self.assertEqual(moving["telemetry"]["count"], 1)
            self.assertEqual(set(moving["sensors"]), {"battery", "temperature", "moisture"})
            self.request("pause")
            paused = self.mission("paused")
            self.assertEqual(self.mission("paused")["telemetry"], paused["telemetry"])
            self.request("obstacle", value=3)
            detour = self.mission("paused", lambda m: m["revision"] == 1)
            self.assertEqual(detour["blocked"], [3])
            self.assertEqual(detour["path"], [0, 1, 2, 14, 15, 16, 4, 5])
            self.assertEqual(detour["samples"], paused["samples"])
            self.request("resume")
            before = paused["telemetry"]["distance"]
            self.mission("running", lambda m: m["telemetry"]["distance"] > before)
            self.watch.close()
            # Leave the rover without an observer for one telemetry interval.
            time.sleep(.1)
            self.watch = self.enterContext(connect(watch, origin=self.origin, proxy=None))
            held = self.mission("paused")
            self.assertEqual(held["path"], detour["path"])
            self.request("speed", value=64)
            self.request("resume")
            done = self.mission("complete")
            self.assertAlmostEqual(done["telemetry"]["distance"], 35)
            self.assertEqual([p["x"] for p in done["samples"]], [2.5, 27.5])
            self.assertTrue(all(p["modules"]["simulated"] for p in done["samples"]))
            with closing(sqlite3.connect(db)) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM samples").fetchone()[0], 0)
        finally:
            rover.terminate()
            try:
                rover.wait(timeout=3)
            except subprocess.TimeoutExpired:
                rover.kill()
                rover.wait()
