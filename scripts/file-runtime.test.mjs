import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import runtime from "./file-runtime.cjs"

const target = process.platform + "-" + process.arch
const url = "https://example.org/test.zip"
function fixture(t) {
  const root = fs.mkdtempSync(join(process.cwd(), ".file-runtime-test-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const b = join(root, "b")
  const c = join(root, "c")
  const dest = join(root, "dest")
  const stage = join(root, "stage")
  fs.mkdirSync(b)
  fs.mkdirSync(c)
  fs.copyFileSync(
    new URL("../resources/file-runtime/lock.json", import.meta.url),
    join(root, "lock.json")
  )
  fs.writeFileSync(join(b, "python"), "fixture")
  fs.writeFileSync(join(c, "sample.py"), "pass")
  return { root, b, c, dest, stage }
}

test("only development packaging may omit the entire stage", (t) => {
  const { root, dest } = fixture(t)
  assert.equal(runtime.verifyRuntime(root, dest, target, false), undefined)
  assert.throws(() => runtime.verifyRuntime(root, dest, target, true), /ENOENT/)
  fs.mkdirSync(dest)
  assert.throws(() => runtime.verifyRuntime(root, dest, target, false), /ENOENT/)
})

test("B pins C separately and rejects wrong platform, altered or extra files", (t) => {
  const { root, b, c, dest, stage } = fixture(t)
  t.mock.method(childProcess, "execFileSync", (exe, args) => {
    assert.equal(exe, join(stage, "python"))
    assert.deepEqual(args.slice(0, 4), ["-I", "-B", "-S", "-c"])
    fs.writeFileSync(args.at(-1), "zip")
  })
  const release = runtime.prepare(root, b, "python", c, url)
  assert.deepEqual(release, {
    target,
    fileRuntimeSha256: createHash("sha256")
      .update(fs.readFileSync(join(stage, "manifest.json")))
      .digest("hex")
  })
  const manifest = JSON.parse(fs.readFileSync(join(stage, "manifest.json")))
  assert.equal(Object.keys(manifest.modules).length, 16)
  assert.equal(manifest.modules.docx, "1.2.0")
  assert.equal(manifest.c.modules.numpy, "2.3.5")
  assert.equal(manifest.c.sha256, createHash("sha256").update("zip").digest("hex"))
  assert.deepEqual(manifest.c.files, runtime.inventory(c))
  assert(!fs.existsSync(join(stage, "c.zip")))
  assert.deepEqual(runtime.verifyRuntime(root, dest, target, true), release)
  assert.equal(fs.readFileSync(join(dest, "python"), "utf8"), "fixture")
  assert.throws(() => runtime.verifyRuntime(root, dest, "other", true), /target/)
  fs.writeFileSync(join(dest, "extra"), "")
  assert.throws(() => runtime.verifyRuntime(root, dest, target), /inventory/)
  fs.unlinkSync(join(dest, "extra"))
  fs.writeFileSync(join(dest, "python"), "changed")
  assert.throws(() => runtime.verifyRuntime(root, dest, target), /inventory/)
})

test("rejects unsafe inputs and cleans failed preparation", (t) => {
  const { root, b, c, stage } = fixture(t)
  t.mock.method(childProcess, "execFileSync", () => {
    throw new Error("probe failure")
  })
  assert.throws(() => runtime.prepare(root, b, "../python"), /layout/)
  assert.throws(() => runtime.prepare(root, b, "python", c, "http://example.org"), /HTTPS/)
  for (const file of ["docx.py", "sitecustomize.py", "malicious.pth"]) {
    fs.writeFileSync(join(c, file), "")
    assert.throws(() => runtime.prepare(root, b, "python", c, url), /Unsafe C/)
    fs.unlinkSync(join(c, file))
  }
  assert.throws(() => runtime.prepare(root, b, "python"), /probe failure/)
  assert(!fs.existsSync(stage))
})
