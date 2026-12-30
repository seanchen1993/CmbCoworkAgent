/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const childProcess = require("node:child_process")
const { createHash, createPublicKey, createPrivateKey, sign, verify } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")

const sandbox = require("./file-sandbox.cjs")
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const readJSON = (name) => JSON.parse(fs.readFileSync(name, "utf8"))
const modules = (packages) => Object.fromEntries(Object.values(packages))

function targetLock(dir, target) {
  const lock = readJSON(path.join(dir, "lock.json"))
  if (target === "darwin-arm64") Object.assign(lock.b, lock[target])
  return lock
}

function inventory(root, blocked) {
  const files = new Map()
  let size = 0
  function walk(rel) {
    const file = path.join(root, rel)
    const stat = fs.lstatSync(file)
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) {
        assert(
          !/[\\:*?"<>|\p{Cc}]|[. ]$/u.test(child) &&
            !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(child),
          "Unsafe runtime filename: " + child
        )
        walk(rel ? rel + "/" + child : child)
      }
    } else {
      assert(stat.isFile(), "Runtime requires regular files (no symlinks): " + file)
      if (blocked) {
        size += stat.size
        assert(size <= 1024 ** 3 && files.size < 50000, "C exceeds size or file count limit")
        assert(
          !/\.pth$|(^|\/)(sitecustomize|usercustomize)\.py$/i.test(rel) &&
            !blocked.has(rel.split(/[/.]/)[0].toLowerCase()),
          "Unsafe C entry: " + rel
        )
      }
      files.set(rel, sha(fs.readFileSync(file)))
    }
  }
  walk("")
  return Object.fromEntries(files)
}

// Only execute the approved input during explicit preparation, never in afterPack.
const probe = String.raw`
import importlib, importlib.metadata, json, pathlib, platform, site, sys
base, arch, extra, packages = sys.argv[1:]
base = pathlib.Path(base).resolve()
lock = json.loads(packages)
if getattr(sys, "abiflags", ""):
    raise RuntimeError("Expected standard CPython ABI")
if platform.python_implementation() != "CPython" or platform.python_version() != lock["python"]:
    raise RuntimeError("Expected CPython " + lock["python"])
if platform.machine().lower() not in {"x64": ("amd64", "x86_64"), "arm64": ("arm64", "aarch64")}[arch] or sys.maxsize < 2**32:
    raise RuntimeError("Wrong Python architecture")

def check(group, folder):
    for package, (name, version) in lock[group].items():
        dist = importlib.metadata.distribution(package)
        module = importlib.import_module(name)
        if dist.version != version or not all(pathlib.Path(p).resolve().is_relative_to(folder)
                for p in (module.__file__, dist.locate_file(""))):
            raise RuntimeError(f"Expected {package}=={version} in {folder}")

sys.path.extend([str(base / "vendor"), *site.getsitepackages()])
check("b", base)
if extra:
    folder = pathlib.Path(extra).resolve()
    sys.path.append(str(folder))
    check("c", folder)
`

function signMachO(root, files, identity) {
  for (const name of Object.keys(files)) {
    const file = path.join(root, name)
    const magic = fs.readFileSync(file).subarray(0, 4).toString("hex")
    if (!["cffaedfe", "cefaedfe", "cafebabe", "cafebabf", "feedface", "feedfacf"].includes(magic))
      continue
    const args = identity === "-" ? [] : ["--timestamp", "--options", "runtime"]
    childProcess.execFileSync("/usr/bin/codesign", ["--force", "--sign", identity, ...args, file])
    childProcess.execFileSync("/usr/bin/codesign", ["--verify", "--strict", file])
    files[name] = sha(fs.readFileSync(file))
  }
}

function pythonAliases(python) {
  if (python === "python.exe") return ["python3.exe"]
  if (python === "bin/python3.12") return ["bin/python", "bin/python3"]
  return []
}

function prepare(dir, source, python, extra, options = {}) {
  assert(
    source && python && extra,
    "Usage: npm run prepare:file-runtime -- B_DIR RELATIVE_PYTHON C_DIR"
  )
  const lock = targetLock(dir, process.platform + "-" + process.arch)
  const cFiles = inventory(
    extra,
    new Set([
      "filekit",
      "sitecustomize",
      "usercustomize",
      ...Object.keys(modules(lock.b)).map((name) => name.toLowerCase())
    ])
  )
  const stage = path.join(dir, "stage")
  python = python.replaceAll("\\", "/")
  assert(!fs.existsSync(path.join(source, "extra")), "Reserved B directory: extra")
  const files = inventory(source)
  assert(
    Object.hasOwn(files, python) &&
      !Object.keys(files).some((name) => /^manifest\.(json|sig)$/i.test(name)),
    "Invalid B layout"
  )
  assert(!fs.existsSync(stage), "Move previous stage before preparing")
  fs.mkdirSync(stage)
  try {
    fs.cpSync(source, stage, { recursive: true })
    childProcess.execFileSync(
      path.join(stage, python),
      ["-I", "-B", "-S", "-c", probe, stage, process.arch, extra, JSON.stringify(lock)],
      { stdio: "inherit" }
    )
    assert.deepEqual(inventory(stage), files, "Python changed staged files")
    // Standalone Python strips POSIX symlinks. Keep ordinary, signed launchers
    // so subprocesses can use either spelling without a shell wrapper.
    for (const name of pythonAliases(python)) {
      fs.copyFileSync(path.join(stage, python), path.join(stage, name), fs.constants.COPYFILE_EXCL)
      files[name] = files[python]
    }
    if (process.platform === "win32") files[sandbox.launcher] = sandbox.compile(stage)
    if (process.platform === "linux")
      Object.assign(files, require("./file-sandbox-linux.cjs").install(stage))
    const manifest = {
      schema: 2,
      abi: "cp" + lock.python.split(".").slice(0, 2).join(""),
      target: process.platform + "-" + process.arch,
      python,
      files,
      modules: modules(lock.b)
    }
    fs.cpSync(extra, path.join(stage, "extra"), { recursive: true })
    assert.deepEqual(inventory(path.join(stage, "extra")), cFiles)
    if (process.platform === "win32") manifest.sandboxSource = sandbox.sourceHash()
    if (options.signer) manifest.signer = options.signer
    if (options.development) manifest.development = true
    if (options.macIdentity) {
      signMachO(stage, files, options.macIdentity)
      signMachO(path.join(stage, "extra"), cFiles, options.macIdentity)
    }
    manifest.c = { modules: modules(lock.c), files: cFiles }
    manifest.id = sha(JSON.stringify([lock.python, manifest]))
    const raw = JSON.stringify(manifest, null, 2)
    fs.writeFileSync(path.join(stage, "manifest.json"), raw)
    return { target: manifest.target, fileRuntimeSha256: sha(raw) }
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true })

    throw error
  }
}

function mergedFiles(manifest) {
  if (manifest.target === "linux-x64")
    require("./file-sandbox-linux.cjs").verify(manifest.files)
  if (manifest.target === "win32-x64") sandbox.verify(manifest)
  return {
    ...manifest.files,
    ...Object.fromEntries(
      Object.entries(manifest.c.files).map(([name, hash]) => ["extra/" + name, hash])
    )
  }
}

// Run in an isolated signing job. Never expose a private key to the probe or packager.
function signRuntime(dir, pem) {
  const key = createPrivateKey(pem)
  assert.equal(key.asymmetricKeyType, "ed25519")
  const stage = path.join(dir, "stage")
  const raw = fs.readFileSync(path.join(stage, "manifest.json"))
  const manifest = JSON.parse(raw)
  assert.deepEqual(inventory(stage), { ...mergedFiles(manifest), "manifest.json": sha(raw) })
  fs.writeFileSync(path.join(stage, "manifest.sig"), sign(null, raw, key), { flag: "wx" })
}

function publicKey(dir = path.resolve("resources/file-runtime")) {
  const pem = fs.readFileSync(
    process.env.CMB_FILE_RUNTIME_PUBLIC_KEY || path.join(dir, "runtime-public.pem"),
    "utf8"
  )
  assert(pem.startsWith("-----BEGIN PUBLIC KEY-----"), "Expected public key PEM")
  const key = createPublicKey(pem)
  assert.equal(key.asymmetricKeyType, "ed25519")
  return key.export({ format: "pem", type: "spki" })
}

function developmentDispatch() {
  return (
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    process.env.GITHUB_REF?.startsWith("refs/heads/codex/") &&
    process.env.CMB_REQUIRE_FILE_RUNTIME !== "1"
  )
}

function requiresReleaseSignature() {
  return (
    process.env.CMB_REQUIRE_FILE_RUNTIME === "1" ||
    (!!(process.env.CI || process.env.GITHUB_ACTIONS) && !developmentDispatch())
  )
}

function runtimeRequired() {
  return (
    process.env.CMB_REQUIRE_FILE_RUNTIME === "1" ||
    process.env.CMB_ALLOW_MISSING_FILE_RUNTIME !== "1"
  )
}

function verifyRuntime(dir, destination, target, required, allowCopy = true) {
  const source = path.join(dir, "stage", "manifest.json")
  if (!required && !fs.existsSync(path.dirname(source)) && !fs.existsSync(destination)) return
  const lock = targetLock(dir, target)
  const raw = fs.readFileSync(source)
  const signature = fs.readFileSync(path.join(dir, "stage", "manifest.sig"))
  assert(verify(null, raw, publicKey(dir), signature), "Invalid runtime signature")
  const { id, ...manifest } = JSON.parse(raw)
  if (requiresReleaseSignature())
    assert(!manifest.development, "Development runtime is not a release artifact")
  assert.equal(manifest.schema, 2)
  assert.equal(manifest.abi, "cp" + lock.python.split(".").slice(0, 2).join(""))
  assert.equal(manifest.target, target, "Wrong file runtime target")
  assert.equal(id, sha(JSON.stringify([lock.python, manifest])), "Invalid file runtime ID")
  assert.deepEqual(manifest.modules, modules(lock.b))
  assert.deepEqual(manifest.c.modules, modules(lock.c))
  assert(Object.hasOwn(manifest.files, manifest.python))
  for (const name of pythonAliases(manifest.python))
    assert(Object.hasOwn(manifest.files, name), `Missing ${name}. Rebuild and sign the file runtime stage.`)
  const files = mergedFiles(manifest)
  // Copy approved, pre-signed binaries after extraResources transformations.
  // Re-signing the interpreter here would invalidate the digest embedded in ASAR.
  if (allowCopy && !fs.existsSync(destination))
    fs.cpSync(path.dirname(source), destination, { recursive: true })
  const fileRuntimeSha256 = sha(raw)
  assert.deepEqual(
    inventory(destination),
    {
      ...files,
      "manifest.json": fileRuntimeSha256,
      "manifest.sig": sha(signature)
    },
    "Packaged runtime differs from staged inventory"
  )
  return { target, fileRuntimeSha256 }
}

function provision(dir, options) {
  assert(!fs.existsSync(path.join(dir, "stage")), "Move previous stage before preparing")
  const temp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "cmb-provision-"))
  try {
    const base = path.join(temp, "B")
    const extra = path.join(temp, "C")
    const python = require("./file-runtime-python.cjs").preparePython(base)
    for (const [group, target] of [
      ["b", path.join(base, "vendor")],
      ["c", extra]
    ]) {
      childProcess.execFileSync(
        path.join(base, python),
        [
          "-I",
          "-B",
          path.join(__dirname, "file-runtime-wheels.py"),
          group,
          path.join(dir, group + ".txt"),
          "--install",
          target
        ],
        { stdio: "inherit", windowsHide: true }
      )
    }
    return prepare(dir, base, python, extra, options)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

function bundle(dir, target, build = provision) {
  // Never put a signing credential on the command line or pass it to subprocesses.
  const pem = developmentDispatch() ? undefined : process.env.CMB_FILE_RUNTIME_SIGNING_KEY
  delete process.env.CMB_FILE_RUNTIME_SIGNING_KEY
  const production = requiresReleaseSignature()
  assert(!production || pem, "CMB_FILE_RUNTIME_SIGNING_KEY required for CI and release")
  const key = pem ? createPrivateKey(pem) : undefined
  if (key) assert.equal(key.asymmetricKeyType, "ed25519")
  const stage = path.join(dir, "stage")
  const publicPath = path.join(dir, "runtime-public.pem")
  if (fs.existsSync(stage)) {
    if (key)
      assert.equal(
        publicKey(dir),
        createPublicKey(key).export({ format: "pem", type: "spki" }),
        "Wrong runtime signing identity"
      )
    return verifyRuntime(dir, stage, target, true, false)
  }
  assert(
    target === process.platform + "-" + process.arch,
    "Cross-build requires a signed stage from " + target
  )
  const macIdentity =
    process.platform === "darwin"
      ? process.env.CMB_FILE_RUNTIME_MAC_IDENTITY || (!production ? "-" : undefined)
      : undefined
  if (process.platform === "darwin")
    assert(macIdentity, "Set CMB_FILE_RUNTIME_MAC_IDENTITY to the installed signing identity")
  const privateKey = key || require("node:crypto").generateKeyPairSync("ed25519").privateKey
  const pub = createPublicKey(privateKey).export({ type: "spki", format: "pem" })
  if (process.env.CMB_FILE_RUNTIME_PUBLIC_KEY)
    assert.equal(publicKey(dir), pub, "Wrong runtime verification key")
  if (!key) console.warn("Development runtime only. Do not distribute.")
  build(dir, { development: !key, macIdentity, signer: sha(pub) })
  try {
    signRuntime(dir, privateKey.export({ type: "pkcs8", format: "pem" }))
    fs.writeFileSync(publicPath, pub)
    return verifyRuntime(dir, stage, target, true, false)
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
}

if (require.main === module) {
  if (process.argv[2] === "--bundle") {
    console.log(
      JSON.stringify(
        bundle(
          path.resolve("resources/file-runtime"),
          process.argv[3] || process.platform + "-" + process.arch
        )
      )
    )
    return
  }
  delete process.env.CMB_FILE_RUNTIME_SIGNING_KEY
  if (process.argv[2] === "--sign")
    return signRuntime(path.resolve("resources/file-runtime"), fs.readFileSync(0))
  // The external channel publisher must use each artifact's own digest for asar
  // and platforms[platform].full, including intermediate full packages.
  const dir = path.resolve("resources/file-runtime")
  const release =
    process.argv.length === 2 ? provision(dir) : prepare(dir, ...process.argv.slice(2))
  console.log(JSON.stringify(release))
}
module.exports = {
  bundle,
  inventory,
  prepare,
  signRuntime,
  publicKey,
  runtimeRequired,
  verifyRuntime
}
