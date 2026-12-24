import argparse
import json
from pathlib import Path
import tempfile
import unittest

from desktop import build


class ReleaseTests(unittest.TestCase):
    def test_stable_version_fits_windows_resource(self):
        self.assertEqual(build.version_number("1.20.3"), "1.20.3")
        for invalid in ("v1.0.0", "1.02.0", "1.0", "1.0.0-beta", "1.0.0\n", "1.0.65536"):
            with self.subTest(version=invalid), self.assertRaises(argparse.ArgumentTypeError):
                build.version_number(invalid)

    def test_release_version_only_changes_packaged_copy(self):
        source = build.HERE / "package.json"
        original = source.read_bytes()
        with tempfile.TemporaryDirectory() as temp:
            resources = Path(temp)
            (resources / "default_app.asar").touch()
            build.application(resources, "win", "2.3.4")
            packaged = json.loads((resources / "app/package.json").read_bytes())
            self.assertEqual(packaged, {**json.loads(original), "version": "2.3.4"})
            self.assertEqual(source.read_bytes(), original)
