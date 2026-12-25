"""Resolve public wheel hashes separately from installation on matching CI runners."""

import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import urllib.request

LOCK = pathlib.Path(__file__).resolve().parent.parent / "resources/file-runtime/lock.json"


def requirements(packages, get=urllib.request.urlopen):
    lines = []
    for package, (_, version) in sorted(packages.items()):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", package) or not re.fullmatch(r"[0-9.]+", version):
            raise ValueError("Invalid package requirement")
        with get(f"https://pypi.org/pypi/{package}/{version}/json", timeout=45) as response:
            urls = json.load(response)["urls"]
        hashes = sorted({
            item["digests"]["sha256"] for item in urls
            if item["packagetype"] == "bdist_wheel" and not item["yanked"]
            and item["url"].startswith("https://files.pythonhosted.org/")
        })
        if not hashes or not all(re.fullmatch("[a-f0-9]{64}", h) for h in hashes):
            raise ValueError(f"No hashed wheels for {package}=={version}")
        lines.append(f"{package}=={version}" + "".join(f" --hash=sha256:{h}" for h in hashes))
    return "\n".join(lines) + "\n"


def reviewed_pins(packages, spec):
    expected = {name + "==" + value[1] for name, value in packages.items()}
    pins = spec.read_text(encoding="ascii").splitlines()
    if (len(pins) != len(expected) or {line.split(" ")[0] for line in pins} != expected or
            not all(re.fullmatch(r"[A-Za-z0-9_.-]+==[0-9.]+( --hash=sha256:[a-f0-9]{64})+", line)
                    for line in pins)):
        raise ValueError("Reviewed requirements do not match lock.json")
    return {line.split("==")[0]: line for line in pins}


def install(lock, group, spec, target):
    pins = reviewed_pins(lock[group], spec)
    platform_args = []
    if sys.platform == "darwin":
        # Keep both resolution and offline installation independent of the runner OS.
        platform_args = ["--platform", "macosx_12_0_arm64"]
        if group == "b":
            overrides = lock["darwin-arm64"]
            if not overrides.keys() <= pins.keys():
                raise ValueError("Unknown macOS override")
            pins.update(reviewed_pins(overrides, spec.with_name("darwin-arm64.txt")))
    elif sys.platform == "linux":
        # pip does not expand PEP 600 platform tags to older glibc baselines.
        for minor in range(28, 16, -1):
            platform_args.extend(["--platform", f"manylinux_2_{minor}_x86_64"])
        platform_args.extend(["--platform", "manylinux2014_x86_64"])
    if target.exists():
        raise ValueError(f"Use a clean target: {target}")
    pip = [sys.executable, "-I", "-m", "pip", "--isolated", "--disable-pip-version-check",
           "--no-cache-dir"]
    with tempfile.TemporaryDirectory(prefix="cmb-wheels-") as cache:
        resolved = pathlib.Path(cache) / "requirements.txt"
        resolved.write_text("\n".join(pins.values()) + "\n", encoding="ascii")
        common = ["--only-binary=:all:", "--require-hashes", "--no-deps", *platform_args, "-r", str(resolved)]
        subprocess.run([*pip, "download", "--index-url", "https://pypi.org/simple/",
                        "--dest", cache, *common], check=True)
        for wheel in pathlib.Path(cache).iterdir():
            if wheel == resolved:
                continue
            with wheel.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            if wheel.suffix != ".whl" or "--hash=sha256:" + digest not in resolved.read_text():
                raise ValueError("Unexpected downloaded file")
        subprocess.run([*pip, "install", "--no-index", "--find-links", cache, "--no-compile",
                        "--target", str(target), *common], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("group", choices=["b", "c"])
    parser.add_argument("spec", type=pathlib.Path, help="reviewed hashes outside the runtime tree")
    parser.add_argument("--install", type=pathlib.Path, help="new B/vendor or C directory")
    args = parser.parse_args()
    lock = json.loads(LOCK.read_text(encoding="utf8"))
    packages = lock[args.group]
    if args.install:
        if tuple(map(int, lock["python"].split(".")[:2])) != sys.version_info[:2]:
            raise ValueError("Run on matching CPython major/minor and target architecture")
        install(lock, args.group, args.spec, args.install)
    else:
        content = requirements(packages)
        with args.spec.open("x", encoding="ascii") as stream:
            stream.write(content)
