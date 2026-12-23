"""Check the actual process contract used by the two desktop shells."""
import http.client
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ENTRY = Path(__file__).resolve().parents[1] / "desktop/service.py"


class DesktopTests(unittest.TestCase):
    def setUp(self):
        self.data = Path(self.enterContext(tempfile.TemporaryDirectory())) / "Aqua 测试"
        self.start = [sys.executable, "-I", "-B", "-u", str(ENTRY), str(self.data)]

    def test_backend_lifetime_and_access(self):
        with subprocess.Popen(self.start + ["--port", "0"], stdout=subprocess.PIPE,
                              stdin=subprocess.PIPE) as child:
            try:
                info = json.loads(child.stdout.readline())
                conn = http.client.HTTPConnection("127.0.0.1", info["port"], timeout=3)
                self.addCleanup(conn.close)
                def request(path, headers, code=200):
                    conn.request("GET", path, headers=headers)
                    response = conn.getresponse()
                    self.assertEqual(response.status, code)
                    return response.read()
                private = {"X-Aqua-Desktop": info["token"]}
                request("/api/rdk", {}, 403)
                request("/", {**private, "Origin": "https://example.org"}, 403)
                self.assertIn(b"Aqua System", request("/", private))
                self.assertTrue(json.loads(request("/api/rdk", private))["enabled"])
                self.assertEqual(json.loads(request("/api/rover", private))["port"], info["ws"])
                self.assertTrue((self.data / "aqua.sqlite3").exists())
            finally:
                child.stdin.close()
                self.assertEqual(child.wait(timeout=7), 0)

    def test_import_only_checked_pairing_metadata(self):
        source = self.data.parent / "配对.json"
        good = dict(user="field", host="192.168.1.90", fingerprint="SHA256:"+"B"*43)
        for profile, expected in [(good, 0), ({**good, "password":"test-only"}, 1)]:
            source.write_text(json.dumps(profile))
            result = subprocess.run(self.start + ["--pair", str(source)], capture_output=True, timeout=5)
            self.assertEqual(result.returncode, expected)
            self.assertEqual(json.loads((self.data/".aqua-rdk.json").read_bytes()), good)
            self.assertEqual(result.stdout, b"")
