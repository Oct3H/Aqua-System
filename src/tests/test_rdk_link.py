"""Run the board process without site packages and interrupt only its TCP tunnel."""

import json
import re
import select
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing, contextmanager
from pathlib import Path

try:
    from websockets.exceptions import InvalidStatus
    from websockets.sync.client import connect
except ModuleNotFoundError:
    raise unittest.SkipTest("RDK 联调测试需要平台端 websockets")

import test_sim_rover
from rover_link import RoverLink
from server import create_server


@contextmanager
def forwarding(listener, board_port):
    """Stand in for ssh -L. Closing this context leaves the browser and agent alive."""
    client, _ = listener.accept()
    with client, socket.create_connection(("127.0.0.1", board_port), timeout=2) as board:
        stop = threading.Event()

        def copy():
            while not stop.is_set():
                for source in select.select([client, board], [], [], .02)[0]:
                    data = source.recv(65536)
                    if not data:
                        return
                    (client if source is board else board).sendall(data)

        worker = threading.Thread(target=copy)
        worker.start()
        try:
            yield
        finally:
            stop.set()
            worker.join(2)


class RdkIntegration(unittest.TestCase):
    request = test_sim_rover.SimRoverIntegration.request

    def next_frame(self, offline=False):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            frame = json.loads(self.watch.recv(timeout=max(0, deadline - time.monotonic())))
            if frame["type"] == "status":
                if offline and not frame["online"]:
                    return
                continue
            self.assertEqual(frame["type"], "telemetry")
            self.assertEqual(frame["schema"], "aqua.link.v1")
            self.assertEqual(frame["deviceId"], "RDK-X5")
            self.assertIs(frame["simulated"], True)
            if not offline:
                return frame["mission"]
        self.fail("未收到车端状态")

    def test_tunnel_loss_pauses_until_explicit_resume(self):
        agent = self.enterContext(subprocess.Popen(
            [sys.executable, "-B", "-S", "-u", Path(__file__).resolve().parents[1] / "rdk_agent.py", "--port", "0"],
            stdout=subprocess.PIPE, text=True))
        self.addCleanup(agent.terminate)
        self.assertTrue(select.select([agent.stdout], [], [], 5)[0], "车端启动超时")
        line = agent.stdout.readline()
        self.assertRegex(line, r"127\.0\.0\.1:\d+")
        board_port = int(re.search(r"127\.0\.0\.1:(\d+)", line)[1])
        tunnel = self.enterContext(socket.socket())
        tunnel.bind(("127.0.0.1", 0))
        tunnel.listen()
        tunnel.settimeout(6)
        port = tunnel.getsockname()[1]

        db = Path(self.enterContext(tempfile.TemporaryDirectory())) / "test.sqlite3"
        self.server = self.enterContext(create_server(db, 0))
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        link = self.enterContext(RoverLink(self.server.server_port, 0, rdk_port=port))
        self.server.rover = link
        worker = threading.Thread(target=self.server.serve_forever, args=(.01,))
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)
        self.assertEqual(self.request(), {"port": link.port, "rdkPort": port})
        base = f"ws://127.0.0.1:{link.port}"
        with self.assertRaises(InvalidStatus):
            self.enterContext(connect(base + "/device", proxy=None))
        self.watch = self.enterContext(connect(base + "/watch", origin=self.origin, proxy=None))
        with forwarding(tunnel, board_port):
            self.assertIsNone(self.next_frame())
            plan = dict(missionId="trip", fieldId="plot", width=60, height=40, speed=8,
                        heights=[0] * 96, path=list(range(8)), stops=[0, 7],
                        edges=[[i, i + 1] for i in range(7)] + [[2, 14], [14, 15], [15, 16], [16, 4]])
            self.request("dispatch", plan=plan)
            self.wait_for("running", lambda m: m["telemetry"]["distance"] > 0)
            self.request("pause")
            paused = self.wait_for("paused")
            self.assertEqual(set(paused["sensors"]), {"temperature", "battery", "moisture"})
            self.assertTrue(paused["samples"][0]["modules"]["simulated"])
            self.request("obstacle", value=3)
            detour = self.wait_for("paused", lambda m: m["revision"] == 1)
            self.assertEqual(detour["blocked"], [3])
            self.request("resume")
            self.wait_for("running")

        self.next_frame(offline=True)
        with forwarding(tunnel, board_port):
            held = self.next_frame()
            self.assertEqual((held["missionId"], held["state"]), ("trip", "paused"))
            self.assertEqual(held["path"], detour["path"])
            self.assertEqual(self.next_frame()["telemetry"], held["telemetry"])
            self.request("resume")
            self.wait_for("running", lambda m: m["telemetry"]["distance"] > held["telemetry"]["distance"])
            self.request("stop")
            self.wait_for("stopped")
        with closing(sqlite3.connect(db)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM samples").fetchone()[0], 0)

    def wait_for(self, state, condition=lambda m: True):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            m = self.next_frame()
            if m and m["state"] == state and condition(m):
                return m
        self.fail(f"未收到 {state} 状态")

    def test_reject_wrong_source_and_unmarked_samples(self):
        base = dict(type="telemetry", schema="aqua.link.v1", deviceId="RDK-X5",
                    simulated=True, seq=1, mission=None)
        for change in (dict(deviceId="SIM-01"), dict(simulated=False),
                       dict(mission={"samples": [{"modules": {}}]})):
            with self.subTest(change=change), self.assertRaises(ValueError):
                RoverLink.validate_frame(dict(base, **change), "RDK-X5")
