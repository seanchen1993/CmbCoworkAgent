/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const cp = require("node:child_process")
const { createHash } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const { python } = require("../resources/file-runtime/lock.json")

// GitHub assets[].digest and size, reviewed together with the archive links at
// https://api.github.com/repos/astral-sh/python-build-standalone/releases/tags/20261215
// Never fetch a replacement checksum or resolve "latest" during a build.
const release = "20261215"
const builds = {
  "win32-x64": {
    triple: "x86_64-pc-windows-msvc",
    bytes: 22404750,
    sha256: "51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da"
  },
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    bytes: 22754654,
    sha256: "608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255"
  },
  "linux-x64": {
    triple: "x86_64-unknown-linux-gnu",
    bytes: 31010528,
    sha256: "482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad"
  }
}

// PBS POSIX builds include command aliases, linker and documentation symlinks.
// Use the versioned interpreter and runtime library directly.
const aliases = [
  "bin/2to3",
  "bin/idle3",
  "bin/pydoc3",
  "bin/python",
  "bin/python3",
  "bin/python3-config",
  "lib/pkgconfig",
  "lib/libpython3.12.so",
  "share/man",
  "share/terminfo"
]

function verifyTree(dir) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name)
    const stat = fs.lstatSync(file)
    if (stat.isDirectory()) verifyTree(file)
    else assert(stat.isFile() && stat.nlink === 1, "Unexpected CPython link or special file")
  }
}

function preparePython(root, platform = process.platform, arch = process.arch) {
  const build = builds[platform + "-" + arch]
  assert(build && python === "3.12.16", "No reviewed standalone CPython for this target")
  const name =
    "cpython-" + python + "%2B" + release + "-" + build.triple + "-install_only_stripped.tar.gz"
  const url =
    "https://github.com/astral-sh/python-build-standalone/releases/download/" + release + "/" + name
  const executable = platform === "win32" ? "python.exe" : "bin/python3.12"

  fs.mkdirSync(root, { mode: 0o700 })
  try {
    const archive = path.resolve(root, ".standalone.tar.gz")
    cp.execFileSync(
      process.platform === "win32" ? "curl.exe" : "curl",
      [
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--max-time",
        "300",
        "--retry",
        "2",
        "--max-filesize",
        String(build.bytes),
        "--output",
        archive,
        url
      ],
      { windowsHide: true }
    )
    assert.equal(fs.statSync(archive).size, build.bytes, "Incomplete CPython archive")
    assert.equal(
      createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
      build.sha256,
      "Standalone CPython checksum mismatch"
    )

    const excludes = platform === "win32" ? [] : aliases.map((entry) => "--exclude=python/" + entry)
    cp.execFileSync(
      process.platform === "win32" ? "tar.exe" : "tar",
      [...excludes, "--strip-components=1", "-xzf", archive, "-C", path.resolve(root)],
      { windowsHide: true }
    )
    fs.unlinkSync(archive)
    verifyTree(root)
    assert(fs.lstatSync(path.join(root, executable)).isFile())
    return executable
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
}

module.exports = { preparePython }
