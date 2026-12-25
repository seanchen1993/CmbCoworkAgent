/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const childProcess = require("node:child_process")
const { createHash } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const readJSON = (name) => JSON.parse(fs.readFileSync(name, "utf8"))
const modules = (packages) => Object.fromEntries(Object.values(packages))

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
import importlib, importlib.metadata, json, pathlib, platform, site, sys, zipfile
base, arch, extra, output = sys.argv[1:]
base = pathlib.Path(base).resolve()
lock = json.load(open(base.parent / "lock.json", encoding="utf-8"))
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
    with zipfile.ZipFile(output, "x", zipfile.ZIP_DEFLATED) as archive:
        for p in sorted(folder.rglob("*")):
            if p.is_file():
                archive.write(p, p.relative_to(folder).as_posix())
`

function prepare(dir, source, python, extra, url) {
  assert(
    source && python && !!extra === !!url,
    "Usage: npm run prepare:file-runtime -- B_DIR RELATIVE_PYTHON [C_DIR HTTPS_URL]"
  )
  const lock = readJSON(path.join(dir, "lock.json"))
  let cFiles
  if (url) {
    const parsed = new URL(url)
    assert(parsed.protocol === "https:" && !parsed.username && !parsed.password, "Expected HTTPS")
    cFiles = inventory(
      extra,
      new Set([
        "filekit",
        "sitecustomize",
        "usercustomize",
        ...Object.keys(modules(lock.b)).map((name) => name.toLowerCase())
      ])
    )
  }
  const stage = path.join(dir, "stage")
  const zip = path.join(dir, "c.zip")
  python = python.replaceAll("\\", "/")
  const files = inventory(source)
  assert(Object.hasOwn(files, python) && !Object.hasOwn(files, "manifest.json"), "Invalid B layout")
  assert(
    !fs.existsSync(stage) && !fs.existsSync(zip),
    "Move previous stage and c.zip before preparing"
  )
  fs.mkdirSync(stage)
  try {
    fs.cpSync(source, stage, { recursive: true })
    childProcess.execFileSync(
      path.join(stage, python),
      ["-I", "-B", "-S", "-c", probe, stage, process.arch, extra || "", zip],
      { stdio: "inherit" }
    )
    assert.deepEqual(inventory(stage), files, "Python changed staged files")
    const manifest = {
      schema: 1,
      target: process.platform + "-" + process.arch,
      python,
      files,
      modules: modules(lock.b)
    }
    if (extra) {
      assert(fs.statSync(zip).size <= 256 * 1024 ** 2, "C zip exceeds 256 MiB")
      assert.deepEqual(inventory(extra), cFiles, "Python changed C files")
      manifest.c = {
        url,
        sha256: sha(fs.readFileSync(zip)),
        modules: modules(lock.c),
        files: cFiles
      }
    }
    manifest.id = sha(JSON.stringify([lock.python, manifest]))
    const raw = JSON.stringify(manifest, null, 2)
    fs.writeFileSync(path.join(stage, "manifest.json"), raw)
    return { target: manifest.target, fileRuntimeSha256: sha(raw) }
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true })
    if (extra) fs.rmSync(zip, { force: true })
    throw error
  }
}

function verifyRuntime(dir, destination, target, required) {
  const source = path.join(dir, "stage", "manifest.json")
  if (!required && !fs.existsSync(path.dirname(source)) && !fs.existsSync(destination)) return
  const lock = readJSON(path.join(dir, "lock.json"))
  const { id, ...manifest } = readJSON(source)
  assert.equal(manifest.schema, 1)
  assert.equal(manifest.target, target, "Wrong file runtime target")
  assert.equal(id, sha(JSON.stringify([lock.python, manifest])), "Invalid file runtime ID")
  assert.deepEqual(manifest.modules, modules(lock.b))
  if (manifest.c) assert.deepEqual(manifest.c.modules, modules(lock.c))
  assert(Object.hasOwn(manifest.files, manifest.python))
  // Copy approved, pre-signed binaries after extraResources transformations.
  // Re-signing the interpreter here would invalidate the digest embedded in ASAR.
  if (!fs.existsSync(destination)) fs.cpSync(path.dirname(source), destination, { recursive: true })
  const fileRuntimeSha256 = sha(fs.readFileSync(source))
  assert.deepEqual(
    inventory(destination),
    {
      ...manifest.files,
      "manifest.json": fileRuntimeSha256
    },
    "Packaged runtime differs from staged inventory"
  )
  return { target, fileRuntimeSha256 }
}

if (require.main === module) {
  // The external channel publisher must use each artifact's own digest for asar
  // and platforms[platform].full, including intermediate full packages.
  const release = prepare(path.resolve("resources/file-runtime"), ...process.argv.slice(2))
  console.log(JSON.stringify(release))
}
module.exports = { inventory, prepare, verifyRuntime }
