"""Synthetic credentials + local socket pair. No Win32, live SSH, or physical rover."""
import io
import json
from pathlib import Path
import socket
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

from rdk_connect import ConnectError, FILES, account
from rover_link import RoverLink
from desktop.win_rdk import WindowsConnection


class Rejected(Exception):
    pass


PROFILE = dict(host="192.168.1.90", user="field", fingerprint="SHA256:" + "A" * 43)


class WindowsBridge(unittest.TestCase):
    def setUp(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "profile.json"
        path.write_text(json.dumps(PROFILE))
        # Keep the production reservation + telemetry validation; don't bind a TCP port.
        self.link = RoverLink(0, 0, 18765)
        self.mgr = WindowsConnection(self.link, path)
        self.addCleanup(self.mgr.close)
        self.credentials = self.enterContext(patch("desktop.win_rdk.Credentials")).return_value
        self.credentials.read.return_value = None
        self.credentials.prompt.return_value = ("synthetic", True)
        self.enterContext(patch("desktop.win_rdk.socket.create_connection", return_value=MagicMock()))
        self.ssh = MagicMock()
        module = SimpleNamespace(Transport=Mock(return_value=self.ssh),
                                 AuthenticationException=Rejected, SSHException=RuntimeError)
        self.enterContext(patch.dict(sys.modules, {"paramiko": module}))
        self.key = self.ssh.get_remote_server_key.return_value
        self.key.get_name.return_value = "ssh-ed25519"
        self.key.fingerprint = PROFILE["fingerprint"]
        self.ssh.is_authenticated.return_value = True
        self.bootstrap = self.ssh.open_session.return_value
        self.bootstrap.makefile.side_effect = lambda *args: io.BytesIO(b"DEPLOYING\nSTARTING\nREADY\n")
        self.ssh.open_channel.side_effect = lambda *a, **kw: self.remote
        self.remote, self.device = socket.socketpair()
        self.addCleanup(self.device.close)
        self.addCleanup(self.remote.close)

    def start(self):
        self.mgr.connect()
        self.mgr.worker.join(2)
        self.assertFalse(self.mgr.worker.is_alive())
        self.assertIsNone(self.link.rdk_path)
        self.assertNotIn("synthetic", str(self.mgr.status()))

    def test_pin_and_algorithm_checked_before_read_or_prompt(self):
        for kind, pin in [("ssh-rsa", PROFILE["fingerprint"]), ("ssh-ed25519", "other")]:
            self.key.get_name.return_value = kind
            self.key.fingerprint = pin
            self.start()
            self.assertIn("指纹", self.mgr.status()["message"])
        self.credentials.read.assert_not_called()
        self.credentials.prompt.assert_not_called()
        self.ssh.auth_password.assert_not_called()

    def test_rejection_does_not_save_and_retry_bypasses_stale_password(self):
        self.credentials.read.return_value = "synthetic"
        self.ssh.auth_password.side_effect = Rejected("synthetic")
        self.start()
        self.credentials.prompt.assert_not_called()
        self.start()
        self.credentials.prompt.assert_called_once()
        self.credentials.read.assert_called_once()
        self.credentials.write.assert_not_called()
        self.ssh.open_session.assert_not_called()
        self.assertEqual(self.mgr.retry_account, account(PROFILE))

    def test_opt_in_and_forwarding(self):
        frame = dict(type="telemetry", schema="aqua.link.v1", deviceId="RDK-X5",
                     simulated=True, seq=1, mission=None)
        self.device.sendall(json.dumps(frame).encode() + b"\n")
        self.device.settimeout(2)
        self.mgr.connect()
        self.assertIn(b"heartbeat", self.device.recv(1024))
        self.assertTrue(self.mgr.status()["online"])
        self.credentials.write.assert_called_once_with("synthetic")
        self.assertEqual(set(json.loads(self.bootstrap.sendall.call_args.args[0])), set(FILES))
        self.ssh.open_channel.assert_called_once_with(
            "direct-tcpip", ("127.0.0.1", 18765), ("127.0.0.1", 0), timeout=6)
        self.mgr.forget()
        self.credentials.delete.assert_called_once()
        self.assertFalse(self.mgr.stop.is_set())
        self.mgr.disconnect()
        self.device.close()
        self.mgr.worker.join(2)
        self.assertFalse(self.mgr.worker.is_alive())
        self.assertIsNone(self.link.device)
        self.assertIsNone(self.link.rdk_path)
        self.assertEqual(self.mgr.status()["state"], "idle")

    def test_opt_out_and_deployment_failure(self):
        self.credentials.prompt.return_value = ("synthetic", False)
        self.bootstrap.makefile.side_effect = lambda *args: io.BytesIO(b"ERROR PORT\n")
        self.start()
        self.credentials.write.assert_not_called()
        self.ssh.open_channel.assert_not_called()
        self.assertIn("占用", self.mgr.status()["message"])

    def test_partial_auth_is_not_success(self):
        self.ssh.is_authenticated.return_value = False
        self.start()
        self.credentials.write.assert_not_called()
        self.ssh.open_session.assert_not_called()
        self.assertEqual(self.mgr.status()["state"], "error")

    def test_prompt_cancel(self):
        self.credentials.prompt.return_value = (None, False)
        self.start()
        self.ssh.auth_password.assert_not_called()
        self.ssh.open_session.assert_not_called()
        self.assertEqual(self.mgr.status()["state"], "idle")

    def test_busy_forget_refused(self):
        self.mgr.state = "connecting"
        with self.assertRaises(ConnectError):
            self.mgr.forget()
        self.credentials.delete.assert_not_called()
