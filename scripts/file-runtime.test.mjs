import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { createHash, generateKeyPairSync } from "node:crypto"
import fs from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import runtime from "./file-runtime.cjs"
import afterSign from "./after-sign.js"
import { createPackage } from "@electron/asar"

const target = process.platform + "-" + process.arch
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

test("B pins C separately and rejects wrong platform, altered or extra files", async (t) => {
  const { root, b, c, dest, stage } = fixture(t)
  t.mock.method(childProcess, "execFileSync", (exe, args) => {
    assert.equal(exe, join(stage, "python"))
    assert.deepEqual(args.slice(0, 4), ["-I", "-B", "-S", "-c"])
  })
  const release = runtime.prepare(root, b, "python", c)
  assert.deepEqual(release, {
    target,
    fileRuntimeSha256: createHash("sha256")
      .update(fs.readFileSync(join(stage, "manifest.json")))
      .digest("hex")
  })
  const manifest = JSON.parse(fs.readFileSync(join(stage, "manifest.json")))
  assert.equal(Object.keys(manifest.modules).length, 16)
  assert.equal(manifest.modules.docx, "1.2.0")
  assert.equal(manifest.modules.pypdfium2, target === "darwin-arm64" ? "5.11.0" : "5.13.0")
  assert.equal(manifest.c.modules.numpy, "2.3.5")
  assert.equal(fs.readFileSync(join(stage, "extra", "sample.py"), "utf8"), "pass")
  assert.deepEqual(manifest.c.files, runtime.inventory(c))
  assert(!fs.existsSync(join(stage, "c.zip")))
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const pem = join(root, "public.pem")
  fs.writeFileSync(pem, publicKey.export({ type: "spki", format: "pem" }))
  const prev = process.env.CMB_FILE_RUNTIME_PUBLIC_KEY
  t.after(() => {
    if (prev === undefined) delete process.env.CMB_FILE_RUNTIME_PUBLIC_KEY
    else process.env.CMB_FILE_RUNTIME_PUBLIC_KEY = prev
  })
  process.env.CMB_FILE_RUNTIME_PUBLIC_KEY = pem
  assert.throws(() => runtime.verifyRuntime(root, dest, target, true), /manifest.sig/)
  runtime.signRuntime(root, privateKey.export({ type: "pkcs8", format: "pem" }))
  const sig = fs.readFileSync(join(stage, "manifest.sig"))
  fs.writeFileSync(join(stage, "manifest.sig"), Buffer.alloc(64))
  assert.throws(() => runtime.verifyRuntime(root, dest, target, true), /signature/)
  fs.writeFileSync(join(stage, "manifest.sig"), sig)
  assert.throws(() => runtime.verifyRuntime(root, dest, target, true, false), /ENOENT/)
  assert.deepEqual(runtime.verifyRuntime(root, dest, target, true), release)
  const app = join(root, "app")
  const archive = join(root, "app.asar")
  fs.mkdirSync(join(app, "out/main"), { recursive: true })
  fs.writeFileSync(
    join(app, "out/main/application.js"),
    JSON.stringify([runtime.publicKey(), release.fileRuntimeSha256])
  )
  await createPackage(app, archive)
  afterSign.verifyApplication(archive, release.fileRuntimeSha256)
  assert.throws(() => afterSign.verifyApplication(archive, "0".repeat(64)), /Rebuild/)
  assert.equal(fs.readFileSync(join(dest, "python"), "utf8"), "fixture")
  assert.throws(() => runtime.verifyRuntime(root, dest, "other", true), /target/)
  fs.writeFileSync(join(dest, "unlisted"), "")
  assert.throws(() => runtime.verifyRuntime(root, dest, target), /inventory/)
  fs.unlinkSync(join(dest, "unlisted"))
  fs.writeFileSync(join(dest, "python"), "changed")
  assert.throws(() => runtime.verifyRuntime(root, dest, target), /inventory/)
})

test("rejects unsafe inputs and cleans failed preparation", (t) => {
  const { root, b, c, stage } = fixture(t)
  t.mock.method(childProcess, "execFileSync", () => {
    throw new Error("probe failure")
  })
  assert.throws(() => runtime.prepare(root, b, "../python", c), /layout/)
  assert.throws(() => runtime.prepare(root, b, "python"), /Usage/)
  for (const file of ["docx.py", "sitecustomize.py", "malicious.pth"]) {
    fs.writeFileSync(join(c, file), "")
    assert.throws(() => runtime.prepare(root, b, "python", c), /Unsafe C/)
    fs.unlinkSync(join(c, file))
  }
  assert.throws(() => runtime.prepare(root, b, "python", c), /probe failure/)
  assert(!fs.existsSync(stage))
})

test("requires B by default and gives the strict flag precedence", () => {
  const env = process.env
  const saved = { ...env }
  try {
    delete env.CMB_ALLOW_MISSING_FILE_RUNTIME
    delete env.CMB_REQUIRE_FILE_RUNTIME
    assert.equal(runtime.runtimeRequired(), true)
    env.CMB_ALLOW_MISSING_FILE_RUNTIME = "1"
    assert.equal(runtime.runtimeRequired(), false)
    env.CMB_REQUIRE_FILE_RUNTIME = "1"
    assert.equal(runtime.runtimeRequired(), true)
  } finally {
    for (const name of ["CMB_ALLOW_MISSING_FILE_RUNTIME", "CMB_REQUIRE_FILE_RUNTIME"]) {
      if (saved[name] === undefined) delete env[name]
      else env[name] = saved[name]
    }
  }
})

test("bundles offline inputs with isolated signing, reuses matching trees and refuses test keys in CI", (t) => {
  const keys = [
    "CI",
    "CMB_FILE_RUNTIME_SIGNING_KEY",
    "CMB_FILE_RUNTIME_PUBLIC_KEY",
    "CMB_REQUIRE_FILE_RUNTIME",
    "CMB_FILE_RUNTIME_MAC_IDENTITY"
  ]
  const saved = { ...process.env }
  t.after(() => {
    for (const name of keys) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })
  for (const name of keys) delete process.env[name]
  process.env.CMB_FILE_RUNTIME_MAC_IDENTITY = "-"
  t.mock.method(childProcess, "execFileSync", () =>
    assert.equal(process.env.CMB_FILE_RUNTIME_SIGNING_KEY, undefined)
  )
  const build = ({ root, b, c }) =>
    runtime.bundle(root, target, (dir, options) => runtime.prepare(dir, b, "python", c, options))
  const local = fixture(t)
  const built = build(local)
  assert.deepEqual(build(local), built)
  process.env.CI = "true"
  assert.throws(() => build(local), /required/)
  assert.throws(
    () => runtime.verifyRuntime(local.root, local.stage, target, true, false),
    /Development/
  )
  const production = fixture(t)
  const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })
  process.env.CMB_FILE_RUNTIME_SIGNING_KEY = key
  const signed = build(production)
  process.env.CMB_FILE_RUNTIME_SIGNING_KEY = key
  assert.deepEqual(build(production), signed)
  assert.equal(process.env.CMB_FILE_RUNTIME_SIGNING_KEY, undefined)
  assert(!fs.readFileSync(join(production.root, "runtime-public.pem"), "utf8").includes("PRIVATE"))
})

test("DEB retains Electron dependencies and requires the Linux isolation tools", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)))
  for (const dep of [
    "libgtk-3-0",
    "libnotify4",
    "libnss3",
    "libxss1",
    "libxtst6",
    "xdg-utils",
    "libatspi2.0-0",
    "libuuid1",
    "libsecret-1-0",
    "libc6 >= 2.28",
    "bubblewrap >= 0.6.2",
    "libseccomp2"
  ])
    assert(pkg.build.deb.depends.includes(dep))
})
