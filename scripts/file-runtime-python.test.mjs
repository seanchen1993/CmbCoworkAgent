import assert from "node:assert/strict"
import cp from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { preparePython } from "./file-runtime-python.cjs"

function fixture(t) {
  const parent = fs.mkdtempSync(join(tmpdir(), "cmb-pbs-test-"))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  return join(parent, "B")
}

test("unsupported targets and existing destinations are untouched", (t) => {
  const root = fixture(t)
  const command = t.mock.method(cp, "execFileSync", () => assert.fail("unexpected command"))
  assert.throws(() => preparePython(root, "darwin", "x64"), /No reviewed/)
  assert.equal(fs.existsSync(root), false)
  fs.mkdirSync(root)
  fs.writeFileSync(join(root, "keep"), "user")
  assert.throws(() => preparePython(root, "win32", "x64"), { code: "EEXIST" })
  assert.equal(fs.readFileSync(join(root, "keep"), "utf8"), "user")
  assert.equal(command.mock.callCount(), 0)
})

for (const [platform, arch, triple, size] of [
  ["win32", "x64", "x86_64-pc-windows-msvc", 22404750],
  ["darwin", "arm64", "aarch64-apple-darwin", 22754654],
  ["linux", "x64", "x86_64-unknown-linux-gnu", 31010528]
]) {
  test(platform + " rejects a same-size corrupt archive before extraction and cleans up", (t) => {
    const root = fixture(t)
    const command = t.mock.method(cp, "execFileSync", (file, args) => {
      assert.match(file, /^curl(\.exe)?$/)
      assert.equal(
        args.at(-1),
        "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/" +
          "cpython-3.12.16%2B20261215-" +
          triple +
          "-install_only_stripped.tar.gz"
      )
      const archive = args[args.indexOf("--output") + 1]
      fs.writeFileSync(archive, "")
      fs.truncateSync(archive, size)
    })
    assert.throws(() => preparePython(root, platform, arch), /checksum mismatch/)
    assert.equal(command.mock.callCount(), 1)
    assert.equal(fs.existsSync(root), false)
  })
}
