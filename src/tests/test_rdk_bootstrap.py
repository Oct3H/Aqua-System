"""Isolated board installation tests. No SSH, user profile or hardware access."""

import json
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from rdk_channel import Channel
from test_sim_motion import plan


ROOT = Path(__file__).resolve().parents[1]
FILES = {s: (ROOT / s).read_text(encoding="utf-8")
         for s in ("rdk_agent.py", "rdk_channel.py", "sim_motion.py", "sim_rover.py")}


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.target = Path(self.enterContext(tempfile.TemporaryDirectory())) / "rdk-sim"

    def launch(self, port, payload=FILES, success=True):
        # Explicit temporary directory, random port and short idle lifetime.
        source = ("import runpy, sys; from pathlib import Path; "
                  "runpy.run_path(sys.argv[1])['main'](Path(sys.argv[2]), int(sys.argv[3]), 1)")
        run = subprocess.run(
            [sys.executable, "-I", "-B", "-S", "-u", "-c", source,
             ROOT / "rdk_bootstrap.py", self.target, str(port)],
            input=json.dumps(payload).encode() + b"\n", capture_output=True, timeout=5)
        self.assertEqual(run.stderr, b"")
        lines = run.stdout.decode().splitlines()
        if success:
            self.assertEqual(lines, ["DEPLOYING", "STARTING", "READY"])
            self.assertEqual(run.returncode, 0)
        else:
            self.assertNotEqual(run.returncode, 0)
            return lines[-1]

    def test_deploy_reuse_and_idle_expiry(self):
        with socket.create_server(("127.0.0.1", 0)) as available:
            port = available.getsockname()[1]
        self.launch(port)
        with socket.create_connection(("127.0.0.1", port), timeout=2) as sock:
            pipe = Channel(sock)
            self.assertEqual(json.loads(pipe.recv(2))["deviceId"], "RDK-X5")
            pipe.send(json.dumps(dict(type="command", action="dispatch", missionId="m1",
                                      requestId="job", plan=plan())))
            self.assertEqual(json.loads(pipe.recv(2))["mission"]["state"], "running")
            self.assertTrue(json.loads(pipe.recv(2))["ok"])
        self.launch(port)
        with socket.create_connection(("127.0.0.1", port), timeout=2) as sock:
            held = json.loads(Channel(sock).recv(2))["mission"]
            self.assertEqual((held["missionId"], held["state"]), ("m1", "paused"))
            changed = {**FILES, "sim_motion.py": FILES["sim_motion.py"] + "\n"}
            self.assertEqual(self.launch(port, changed, False), "ERROR VERSION")
        time.sleep(1.3)
        with socket.create_server(("127.0.0.1", port)):
            self.assertEqual(self.launch(port, success=False), "ERROR PORT")

    def test_invalid_bundles_do_not_write(self):
        for payload in [{}, {**FILES, "../other.py": ""}, {**FILES, "sim_motion.py": "X"*131072}]:
            with self.subTest(size=len(payload)):
                self.assertEqual(self.launch(0, payload, False), "ERROR DEPLOY")
                self.assertFalse(self.target.exists())

    def test_unrelated_file_is_never_replaced(self):
        self.target.mkdir()
        previous = self.target / "aqua-rdk-sim.pyz"
        previous.write_bytes(b"my own file")
        self.assertEqual(self.launch(0, success=False), "ERROR DEPLOY")
        self.assertEqual(previous.read_bytes(), b"my own file")
