import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import test_server
from rdk_connect import Connection, ConnectError, account, load_profile, known_key


PROFILE = dict(host="192.168.1.90", user="field", fingerprint="SHA256:" + "A" * 43)


class PairingTests(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "profile.json"

    def test_only_fixed_lan_profile(self):
        self.path.write_text(json.dumps(PROFILE))
        self.assertEqual(load_profile(self.path), PROFILE)
        for invalid in ({"user": "-V"}, {"host": "example.com"}, {"host": "8.8.8.8"},
                        {"host": "127.0.0.1"}, {"fingerprint": ""}, {"password": "unused"}):
            self.path.write_text(json.dumps({**PROFILE, **invalid}))
            with self.subTest(fields=list(invalid)), self.assertRaises(ConnectError):
                load_profile(self.path)

    def test_pin_requires_exact_identity(self):
        fp = PROFILE["fingerprint"]
        self.assertEqual(known_key(fp, fp, "ssh-ed25519", "abc"), "aqua-rdk-x5 ssh-ed25519 abc")
        for args in [(fp+"x", "ssh-ed25519", "abc"), (fp, "ssh-rsa", "abc"),
                     (fp, "ssh-ed25519", "a\nb")]:
            self.assertFalse(known_key(fp, *args))

    def test_double_click_and_disconnect(self):
        from threading import Event
        class Link:
            device = None
            rdk_path = None
            def reserve_rdk(self):
                return True
            def route_rdk(self, path):
                self.rdk_path = path
        started = Event()
        manager = Connection(Link(), self.path)
        self.addCleanup(manager.close)
        def work():
            started.set()
            manager.stop.wait(2)
        with patch.object(manager, "session", side_effect=work) as session:
            manager.connect()
            self.assertTrue(started.wait(1))
            manager.connect()
            self.assertEqual(session.call_count, 1)
            manager.disconnect()
            manager.close()
            self.assertEqual(manager.status()["state"], "idle")
            self.assertFalse(manager.status()["managed"])

    def test_missing_profile_fails_without_command(self):
        from unittest.mock import Mock
        link = Mock(device=None)
        manager = Connection(link, self.path)
        with patch("subprocess.Popen") as process:
            manager.connect()
            manager.worker.join(1)
            self.assertEqual(manager.status()["state"], "error")
            process.assert_not_called()
        manager.close()


class RememberTests(unittest.TestCase):
    """Only synthetic local pipes. Never launch ssh or touch a real keychain."""

    def setUp(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "profile.json"
        path.write_text(json.dumps(PROFILE))
        self.manager = Connection(Mock(device=None), path)
        self.addCleanup(self.manager.close)
        self.enterContext(patch("rdk_connect.AUTH", Path(sys.executable)))
        self.store = self.enterContext(patch("rdk_connect.keychain", return_value=True))

    def login(self, remember=False, rejected=False, retry=False):
        script = """
import os, sys, stat
assert os.environ['AQUA_RDK_RETRY'] == sys.argv[1]
fifo = os.environ['AQUA_RDK_PIPE']
assert stat.S_ISFIFO(os.stat(fifo).st_mode)
if sys.argv[2] == 'yes':
    with open(fifo, 'wb') as f:
        f.write(b'synthetic sample')
if sys.argv[3] == 'no':
    print('AQUA_BOOT', file=sys.stderr)
    print('Permission denied', file=sys.stderr)
else:
    print('AQUA_BOOT', flush=True)
    assert sys.stdin.buffer.readline()
    print('ERROR DEPLOY', flush=True)
"""
        command = [sys.executable, "-I", "-c", script, str(int(retry)),
                   "yes" if remember else "no", "no" if rejected else "yes"]
        with patch("rdk_connect.ssh_args", return_value=command):
            self.manager.connect()
            self.manager.worker.join(4)
        state = self.manager.status()
        self.assertIn("登录未完成" if rejected else "部署失败", state["message"])
        self.assertNotIn("synthetic", json.dumps(state))
        return state["credentialNote"]

    def test_only_opted_in_authenticated_login_is_saved(self):
        self.assertEqual(self.login(), "")
        self.store.assert_not_called()
        received = []
        def save(action, identity, pipe):
            received.append((action, identity, pipe.read()))
            return True
        self.store.side_effect = save
        self.assertIn("保存到", self.login(remember=True))
        self.assertEqual(received, [("--save", account(PROFILE), b"synthetic sample")])

    def test_rejection_skips_old_password_on_retry_and_never_saves(self):
        self.assertIn("重新输入", self.login(remember=True, rejected=True))
        self.store.assert_not_called()
        self.assertIn("保存到", self.login(remember=True, retry=True))
        self.assertIsNone(self.manager.retry_account)

    def test_failure_to_save_is_visible(self):
        self.store.return_value = False
        self.assertIn("未能保存", self.login(remember=True))

    def test_forget_is_scoped_and_does_not_disconnect(self):
        self.manager.state = "connecting"
        with self.assertRaises(ConnectError):
            self.manager.forget()
        self.store.assert_not_called()
        self.manager.state = "connected"
        self.manager.forget()
        self.store.assert_called_once_with("--forget", account(PROFILE))
        self.assertFalse(self.manager.stop.is_set())
        self.assertIn("本机已无", self.manager.status()["credentialNote"])
        for key in PROFILE:
            self.assertNotEqual(account(PROFILE), account({**PROFILE, key: "changed"}))
        self.store.return_value = False
        with self.assertRaises(ConnectError):
            self.manager.forget()


class ConnectionAPI(unittest.TestCase):
    setUp = test_server.SurveyAPI.setUp
    start = test_server.SurveyAPI.start
    stop = test_server.SurveyAPI.stop
    request = test_server.SurveyAPI.request

    def test_origin_and_payload(self):
        from unittest.mock import Mock
        origin = f"http://127.0.0.1:{self.server.server_port}"
        self.assertFalse(self.request("/api/rdk")["enabled"])
        self.request("/api/rdk", {"action":"connect"}, 409, Origin=origin)
        connector = self.server.rdk = Mock()
        connector.status.return_value = {"enabled": True, "state": "connecting"}
        for body in ({"action": "connect", "host": "other"}, {"action": "execute"}, {},
                     {"action": "connect", "password": "unused"}, {"action": "forget", "user":"other"}):
            self.request("/api/rdk", body, 400, Origin=origin)
        self.request("/api/rdk", {"action":"connect"}, 403, Origin='https://example.org')
        self.request("/api/rdk", {"action":"connect"}, 403)
        connector.connect.assert_not_called()
        self.assertEqual(self.request("/api/rdk", {"action":"connect"}, Origin=origin)["state"], "connecting")
        connector.connect.assert_called_once()
        self.request("/api/rdk", {"action":"disconnect"}, Origin=origin)
        connector.disconnect.assert_called_once()
        self.request("/api/rdk", {"action":"forget"}, 403, Origin='https://example.org')
        connector.forget.assert_not_called()
        self.request("/api/rdk", {"action":"forget"}, Origin=origin)
        connector.forget.assert_called_once()
        connector.forget.side_effect = ConnectError("忙")
        self.request("/api/rdk", {"action":"forget"}, 409, Origin=origin)
