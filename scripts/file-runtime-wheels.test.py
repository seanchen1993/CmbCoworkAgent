"""Exercise both pip phases without downloading wheels or needing a macOS runner."""

import json
import pathlib
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

wheels = runpy.run_path(str(pathlib.Path(__file__).with_name("file-runtime-wheels.py")))
lock = json.loads(wheels["LOCK"].read_text(encoding="utf8"))


class PlatformTests(unittest.TestCase):
    def test_target_and_pins(self):
        for host in ("darwin", "win32", "linux"):
            for group in ("b", "c"):
                with self.subTest(host=host, group=group), tempfile.TemporaryDirectory() as root:
                    phases = []

                    def pip(args, check):
                        self.assertTrue(check)
                        phases.append("download" if "download" in args else "install")
                        self.assertIn("--require-hashes", args)
                        pins = pathlib.Path(args[args.index("-r") + 1]).read_text()
                        if host == "darwin":
                            self.assertEqual(args[args.index("--platform") + 1], "macosx_12_0_arm64")
                        elif host == "linux":
                            platforms = [args[i+1] for i, arg in enumerate(args) if arg == "--platform"]
                            self.assertEqual(platforms, [
                                *(f"manylinux_2_{n}_x86_64" for n in range(28, 16, -1)),
                                "manylinux2014_x86_64",
                            ])
                        else:
                            self.assertNotIn("--platform", args)
                        if group == "b":
                            version = "5.11.0" if host == "darwin" else "5.13.0"
                            self.assertEqual(pins.count("pypdfium2=="), 1)
                            self.assertIn("pypdfium2==" + version + " --hash=sha256:", pins)
                        else:
                            self.assertNotIn("pypdfium2==", pins)

                    with mock.patch.object(sys, "platform", host), mock.patch.object(subprocess, "run", pip):
                        wheels["install"](lock, group, wheels["LOCK"].with_name(group + ".txt"),
                                          pathlib.Path(root) / "vendor")
                    self.assertEqual(phases, ["download", "install"])


if __name__ == "__main__":
    unittest.main()
