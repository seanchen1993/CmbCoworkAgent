import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { createHash, generateKeyPairSync } from "node:crypto"
import fs from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import runtime from "./file-runtime.cjs"
import dev from "./dev-file-runtime.cjs"
import afterSign from "./after-sign.js"
import linux from "./file-sandbox-linux.cjs"
import windows from "./file-sandbox.cjs"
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

for (const [interpreter, aliases] of [
  ["python.exe", ["python3.exe"]],
  ["bin/python3.12", ["bin/python", "bin/python3"]]
]) {
  test(`plugin Python aliases for ${interpreter} are regular files in the signed inventory`, (t) => {
    const { root, b, c, stage } = fixture(t)
    fs.mkdirSync(join(b, "bin"))
    fs.renameSync(join(b, "python"), join(b, interpreter))
    t.mock.method(childProcess, "execFileSync", () => {})
    runtime.prepare(root, b, interpreter, c)
    const { files } = JSON.parse(fs.readFileSync(join(stage, "manifest.json")))
    for (const name of aliases) {
      assert.equal(files[name], files[interpreter])
      assert.ok(fs.lstatSync(join(stage, name)).isFile())
      assert.equal(fs.readFileSync(join(stage, name), "utf8"), "fixture")
    }
    // Recreate a correctly signed previous-generation stage without aliases.
    const file = join(stage, "manifest.json")
    const manifest = JSON.parse(fs.readFileSync(file))
    for (const name of aliases) {
      fs.unlinkSync(join(stage, name))
      delete manifest.files[name]
    }
    const lock = JSON.parse(fs.readFileSync(join(root, "lock.json")))
    delete manifest.id
    manifest.id = createHash("sha256").update(JSON.stringify([lock.python, manifest])).digest("hex")
    fs.writeFileSync(file, JSON.stringify(manifest))
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const pem = join(root, "runtime-public.pem")
    fs.writeFileSync(pem, publicKey.export({ type: "spki", format: "pem" }))
    const prev = process.env.CMB_FILE_RUNTIME_PUBLIC_KEY
    t.after(() => {
      if (prev === undefined) delete process.env.CMB_FILE_RUNTIME_PUBLIC_KEY
      else process.env.CMB_FILE_RUNTIME_PUBLIC_KEY = prev
    })
    process.env.CMB_FILE_RUNTIME_PUBLIC_KEY = pem
    runtime.signRuntime(root, privateKey.export({ type: "pkcs8", format: "pem" }))
    assert.throws(() => runtime.verifyRuntime(root, stage, target, true), /Rebuild and sign/)

  })
}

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
  const launcher = "file-sandbox/sandbox.exe"
  const pin = manifest.files[launcher]
  if (target === "win32-x64") {
    assert.match(pin, /^[0-9a-f]{64}$/)
    fs.writeFileSync(join(app, "out/main/launcher.js"), JSON.stringify(pin))
    fs.appendFileSync(join(dest, launcher), "changed")
    assert.throws(() => runtime.verifyRuntime(root, dest, target, true, false), /inventory/)
    fs.copyFileSync(join(stage, launcher), join(dest, launcher))
  }
  await createPackage(app, archive)
  afterSign.verifyApplication(archive, release.fileRuntimeSha256, pin)
  assert.throws(() => afterSign.verifyApplication(archive, release.fileRuntimeSha256, "f".repeat(64)), /Rebuild/)
  assert.throws(() => afterSign.verifyApplication(archive, "0".repeat(64)), /Rebuild/)
  fs.writeFileSync(join(app, ".env"), "fixture")
  const contaminated = join(root, "contaminated.asar")
  await createPackage(app, contaminated)
  for (const platform of ["win32", "linux"]) {
    assert.throws(
      () => afterSign.verifyApplication(contaminated, release.fileRuntimeSha256, pin, platform),
      /Unexpected app\.asar entry/
    )
  }
  assert.equal(fs.readFileSync(join(dest, "python"), "utf8"), "fixture")
  assert.throws(() => runtime.verifyRuntime(root, dest, "other", true), /target/)
  fs.writeFileSync(join(dest, "unlisted"), "")
  assert.throws(() => runtime.verifyRuntime(root, dest, target), /inventory/)
  fs.unlinkSync(join(dest, "unlisted"))
  fs.writeFileSync(join(dest, "python"), "changed")
  assert.throws(() => runtime.verifyRuntime(root, dest, target), /inventory/)
})

test("requires a signed launcher when signing a Windows stage", (t) => {
  const { root, stage } = fixture(t)
  const { privateKey } = generateKeyPairSync("ed25519")
  fs.mkdirSync(stage)
  fs.writeFileSync(join(stage, "manifest.json"), JSON.stringify({ target: "win32-x64", files: {}, c: { files: {} } }))
  assert.throws(() => runtime.signRuntime(root, privateKey.export({ type: "pkcs8", format: "pem" })), /Rebuild Windows runtime/)
})

test("rejects prebuilt Windows launchers with a stale or missing supervisor fingerprint", (t) => {
  const { root, stage } = fixture(t)
  const { privateKey } = generateKeyPairSync("ed25519")
  const files = { [windows.launcher]: "a".repeat(64) }
  fs.mkdirSync(stage)
  assert.equal(windows.verify({ files, sandboxSource: windows.sourceHash() }), files[windows.launcher])
  for (const sandboxSource of [undefined, "0".repeat(64)]) {
    const data = JSON.stringify({ target: "win32-x64", files, sandboxSource, c: { files: {} } })
    fs.writeFileSync(join(stage, "manifest.json"), data)
    assert.throws(() => runtime.signRuntime(root, privateKey.export({ type: "pkcs8", format: "pem" })), /Rebuild Windows runtime/)
    assert.equal(fs.readFileSync(join(stage, "manifest.json"), "utf8"), data)
  }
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

test("isolates signing, permits temporary keys only for manual codex builds in CI, and protects releases", (t) => {
  const keys = [
    "CI",
    "GITHUB_ACTIONS",
    "GITHUB_EVENT_NAME",
    "GITHUB_REF",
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
  process.env.GITHUB_ACTIONS = "true"
  process.env.GITHUB_EVENT_NAME = "workflow_dispatch"
  process.env.GITHUB_REF = "refs/heads/codex/feature"
  process.env.CMB_FILE_RUNTIME_SIGNING_KEY = "not a release key"
  const manual = fixture(t)
  const result = build(manual)
  assert.equal(JSON.parse(fs.readFileSync(join(manual.stage, "manifest.json"))).development, true)
  assert.deepEqual(runtime.verifyRuntime(manual.root, manual.dest, target, true), result)
  fs.writeFileSync(join(manual.dest, "python"), "changed")
  assert.throws(() => runtime.verifyRuntime(manual.root, manual.dest, target, true), /inventory/)
  process.env.CMB_REQUIRE_FILE_RUNTIME = "1"
  assert.throws(() => build(manual), /required/)
  delete process.env.CMB_REQUIRE_FILE_RUNTIME
  for (const [event, ref] of [
    ["push", "refs/heads/codex/feature"],
    ["workflow_dispatch", "refs/heads/main"],
    ["workflow_dispatch", "refs/tags/v1"],
    ["push", "refs/tags/v1"]
  ]) {
    process.env.GITHUB_EVENT_NAME = event
    process.env.GITHUB_REF = ref
    assert.throws(() => build(manual), /required/)
    assert.throws(
      () => runtime.verifyRuntime(manual.root, manual.stage, target, true, false),
      /Development/
    )
  }
  const production = fixture(t)
  const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })
  process.env.CMB_FILE_RUNTIME_SIGNING_KEY = key
  const signed = build(production)
  process.env.CMB_FILE_RUNTIME_SIGNING_KEY = key
  assert.deepEqual(build(production), signed)
  assert.equal(process.env.CMB_FILE_RUNTIME_SIGNING_KEY, undefined)
  assert(!fs.readFileSync(join(production.root, "runtime-public.pem"), "utf8").includes("PRIVATE"))
})

test("the Linux payload includes the launcher, its libraries and corresponding notices", t => {
  const { stage } = fixture(t)
  fs.mkdirSync(stage)
  const files = linux.install(stage)
  assert.deepEqual(files, runtime.inventory(stage))
  linux.verify(files)
  const programs = ["bin/bwrap", "lib/libcap.so.2", "lib/libseccomp.so.2"]
  for (const file of programs) {
    const name = "file-sandbox/" + file
    const bytes = fs.readFileSync(join(stage, name))
    assert.equal(bytes.readUInt32BE(0), 0x7f454c46)
    assert.equal(bytes.readUInt16LE(18), 62) // EM_X86_64
    assert.throws(() => linux.verify({ ...files, [name]: "0".repeat(64) }), /pinned/)
    if (process.platform === "linux")
      assert.equal(fs.statSync(join(stage, name)).mode & 0o6111, file === "bin/bwrap" ? 0o111 : 0)
  }
  assert.ok(files["file-sandbox/notices/bubblewrap/COPYING"])
  assert.ok(files["file-sandbox/notices/libseccomp/LICENSE"])
  assert.ok(files["file-sandbox/notices/libcap/License"])
  assert.throws(() => linux.verify({}), /Rebuild Linux/)
})

test("DEB retains Electron dependencies without requiring a host sandbox", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)))
  assert.ok(!pkg.build.deb.depends.some(d => /^(bubblewrap|libseccomp2|libcap2)\b/.test(d)))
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
    "libc6 >= 2.28"
  ])
    assert(pkg.build.deb.depends.includes(dep))
})

test("dev prepares both packs once, verifies reuse and keeps failed builds out of the cache", (t) => {
  const { root, b, c } = fixture(t)
  const inputs = join(root, "resources/file-runtime")
  fs.mkdirSync(inputs, { recursive: true })
  for (const name of ["lock.json", "b.txt", "c.txt", "darwin-arm64.txt"])
    fs.copyFileSync(
      new URL("../resources/file-runtime/" + name, import.meta.url),
      join(inputs, name)
    )
  const previous = process.env
  process.env = { ...previous }
  t.after(() => {
    process.env = previous
  })
  for (const key of [
    "CI",
    "GITHUB_ACTIONS",
    "GITHUB_EVENT_NAME",
    "GITHUB_REF",
    "CMB_REQUIRE_FILE_RUNTIME",
    "CMB_FILE_RUNTIME_PUBLIC_KEY",
    "CMB_FILE_RUNTIME_SIGNING_KEY",
    "CMB_FILE_RUNTIME_MAC_IDENTITY"
  ])
    delete process.env[key]
  t.mock.method(childProcess, "execFileSync", () => {})
  const make = t.mock.fn((dir, platform) =>
    runtime.bundle(dir, platform, (project, options) =>
      runtime.prepare(project, b, "python", c, options)
    )
  )
  const dir = dev.devDirectory(root)
  assert.throws(
    () =>
      dev.ensureDevRuntime(root, () => {
        throw Error("interrupted")
      }),
    /interrupted/
  )
  assert.deepEqual(fs.readdirSync(join(root, ".dev-runtime")), [])
  const built = dev.ensureDevRuntime(root, make)
  assert.deepEqual(dev.ensureDevRuntime(root, make), built)
  assert.equal(make.mock.callCount(), 1)
  assert.equal(fs.existsSync(join(inputs, "stage")), false)
  const manifest = JSON.parse(fs.readFileSync(join(dir, "stage/manifest.json")))
  assert.equal(manifest.development, true)
  assert.ok(manifest.c.modules.pandas)
  fs.writeFileSync(join(dir, "stage/extra/sample.py"), "changed")
  assert.throws(() => dev.ensureDevRuntime(root, make), /校验失败/)
  assert.equal(make.mock.callCount(), 1)
  fs.appendFileSync(join(inputs, "c.txt"), "\n")
  assert.notEqual(dev.devDirectory(root), dir)
  dev.ensureDevRuntime(root, make)
  assert.equal(make.mock.callCount(), 2)
})

test("dev preparation leaves attachment policy to the app and does not pass signing credentials", (t) => {
  const previous = process.env
  process.env = {
    ...previous,
    CMB_FILE_RUNTIME_SIGNING_KEY: "private",
    CMB_FILE_RUNTIME_PUBLIC_KEY: "release.pem"
  }
  t.after(() => {
    process.env = previous
  })
  delete process.env.CMB_ATTACHMENT_ON_DEMAND
  const spawn = t.mock.method(childProcess, "execFileSync", () => {})
  dev.startDevRuntime()
  assert.equal(process.env.CMB_ATTACHMENT_ON_DEMAND, undefined)
  assert.equal(process.env.CMB_FILE_RUNTIME_SIGNING_KEY, undefined)
  const { env } = spawn.mock.calls[0].arguments[2]
  assert.equal(env.CMB_FILE_RUNTIME_SIGNING_KEY, undefined)
  assert.equal(env.CMB_FILE_RUNTIME_PUBLIC_KEY, undefined)
  process.env.CMB_ATTACHMENT_ON_DEMAND = "0"
  dev.startDevRuntime()
  assert.equal(process.env.CMB_ATTACHMENT_ON_DEMAND, "0")
})
