#!/usr/bin/env node
// npm run dist:win:local — macOS -> Windows x64 test build. No installer or publishing.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  constants,
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import canvasPackage from "./design-canvas-package.cjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const { productName, electronVersion } = manifest.build
const target = "win32-x64"

function run(cwd, command, args, env = {}) {
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1", ...env }
  })
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
}

// Include local changes and new source files, but never reuse out/, node_modules or
// developer-specific .env overrides. Decrypt the private copy only, as CI does.
function stageSources(host) {
  const paths = git(
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "src",
    "scripts",
    "apps/design-canvas",
    "contracts",
    "tests",
    "skills",
    "resources",
    "build",
    "pets",
    "design-systems",
    "design-templates",
    "package.json",
    "package-lock.json",
    "electron.vite.config.ts",
    "tsconfig*.json",
    "vitest.config.ts"
  )
  for (const name of paths.split("\0")) {
    if (!name || !existsSync(join(root, name))) continue
    const dest = join(host, name)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(root, name), dest, constants.COPYFILE_FICLONE)
  }
  copyFileSync(join(root, ".env"), join(host, ".env"))
  const pub="resources/file-runtime/runtime-public.pem"
  if(existsSync(join(root,pub)))copyFileSync(join(root,pub),join(host,pub))
  const stage = "resources/file-runtime/stage"
  if (existsSync(join(root, stage))) cpSync(join(root, stage), join(host, stage), { recursive: true })
  run(host, process.execPath, ["scripts/env-crypt.mjs", "decrypt-file", ".env"])
}

function install(cwd, ...options) {
  run(cwd, "npm", [
    "ci",
    "--ignore-scripts",
    "--include=optional",
    "--prefer-offline",
    "--no-audit",
    "--no-fund",
    ...options
  ])
}

function verifyX64(file) {
  const data = readFileSync(file)
  const offset = data.readUInt32LE(0x3c)
  assert(
    data.toString("ascii", 0, 2) === "MZ" &&
      data.readUInt32LE(offset) === 0x4550 &&
      data.readUInt16LE(offset + 4) === 0x8664,
    `Expected a Windows x64 binary: ${file}`
  )
  return data
}

function verifyPackage(load, unpacked) {
  const resources = join(unpacked, "resources")
  const modules = join(resources, "app.asar.unpacked", "node_modules")
  const pty = join(modules, "node-pty", "prebuilds", target)
  for (const binary of [
    "pty.node",
    "conpty.node",
    "conpty_console_list.node",
    "conpty/conpty.dll",
    "conpty/OpenConsole.exe",
    "winpty.dll",
    "winpty-agent.exe"
  ]) {
    verifyX64(join(pty, binary))
  }
  const sharp = join(modules, "@img", "sharp-" + target, "lib")
  verifyX64(join(sharp, "sharp-" + target + ".node"))
  verifyX64(join(sharp, "libvips-42.dll"))
  verifyX64(join(resources, "task-commit-git", "cmd", "git.exe"))
  verifyX64(join(resources, "bin", "win32", "rg.exe"))
  verifyX64(join(resources, "bin", "win32", "codex.exe"))
  assert(!existsSync(join(resources, "bin", "win32", "codex.exe.gz")))
  load("./scripts/design-canvas-manifest.cjs").verifyDesignCanvasResources(resources)
  canvasPackage.assertCanvasPluginWorkerUnpacked(resources)

  const asar = load("@electron/asar")
  const file = join(resources, "app.asar")
  canvasPackage.assertCanvasAsarEntries(file, asar)
  const pkg = JSON.parse(asar.extractFile(file, "package.json"))
  assert.equal(pkg.version, manifest.version)
  const files = new Set(asar.listPackage(file))
  for (const dep of Object.keys(manifest.dependencies)) {
    assert(files.has(`/node_modules/${dep}/package.json`), `Missing dependency: ${dep}`)
  }
  for (const entry of [
    pkg.main.replace(/^\.\//, ""),
    "out/main/application.js",
    "out/preload/index.js",
    "out/renderer/index.html"
  ]) {
    assert(files.has("/" + entry), `Missing application entry: ${entry}`)
  }
  assert(!files.has("/.env"), "Unexpected .env inside app.asar")
  const { NtExecutable, NtExecutableResource } = load("resedit")
  const exe = verifyX64(join(unpacked, productName + ".exe"))
  const { entries } = NtExecutableResource.from(NtExecutable.from(exe, { ignoreCert: true }))
  const integrity = entries.find(
    (entry) => entry.type === "INTEGRITY" && entry.id === "ELECTRONASAR"
  )
  const hash = createHash("sha256").update(asar.getRawHeader(file).headerString).digest("hex")
  assert(
    integrity &&
      JSON.parse(Buffer.from(integrity.bin).toString().replace(/\0+$/, "")).some(
        (entry) =>
          entry.file === "resources\\app.asar" && entry.alg === "SHA256" && entry.value === hash
      ),
    "Electron executable and app.asar integrity do not match"
  )
}

async function build(work) {
  const host = join(work, "host")
  const runtime = join(work, "runtime")
  mkdirSync(host)
  mkdirSync(runtime)
  const revision = git("rev-parse", "--short=9", "HEAD").trim()
  const suffix = git("status", "--porcelain").trim() ? "-dirty" : ""
  const name = `${productName}-win-unpacked-${manifest.version}-x64-local-${revision}${suffix}`
  console.log(`[1/5] Preparing ${name} with Node ${process.versions.node}`)
  stageSources(host)
  install(host, "--include=dev")
  install(join(host, "apps", "design-canvas"), "--include=dev")
  console.log("[2/5] Running the project build and its test gate")
  run(host, "npm", ["run", "build"])

  console.log("[3/5] Preparing Windows production dependencies and verified Electron runtime")
  for (const file of ["package.json", "package-lock.json"]) {
    copyFileSync(join(host, file), join(runtime, file))
  }
  install(runtime, "--omit=dev", "--os=win32", "--cpu=x64")
  for (const dir of ["out", "resources", "build", "pets", "design-systems", "design-templates"]) {
    renameSync(join(host, dir), join(runtime, dir))
  }
  // afterPack resolves its build-only dependencies in the host tree.
  symlinkSync(join(host, "scripts"), join(runtime, "scripts"), "dir")
  const load = createRequire(join(host, "package.json"))
  assert.equal(load("electron/package.json").version, electronVersion)
  const electronDist = await load("@electron/get").downloadArtifact({
    version: electronVersion,
    platform: "win32",
    arch: "x64",
    artifactName: "electron",
    checksums: load("electron/checksums.json")
  })

  console.log("[4/5] Packaging and verifying win-unpacked")
  run(
    runtime,
    join(host, "node_modules/.bin/electron-builder"),
    [
      "--win",
      "--x64",
      "--dir",
      "--publish=never",
      "--config.npmRebuild=false",
      "--config.electronDist=" + electronDist
    ],
    { CSC_IDENTITY_AUTO_DISCOVERY: "false", WINEPREFIX: join(work, "wine-prefix") }
  )
  const output = join(runtime, "dist")
  const unpacked = join(output, "win-unpacked")
  verifyPackage(load, unpacked)
  const verifier = load("./scripts/file-runtime.cjs")
  const b = join(unpacked, "resources", "file-runtime")
  if (verifier.verifyRuntime(join(runtime, "resources", "file-runtime"), b, target, verifier.runtimeRequired(), false)) {
    const { files, python } = JSON.parse(readFileSync(join(b, "manifest.json"), "utf8"))
    verifyX64(join(b, python))
    for (const name of Object.keys(files)) {
      if (/\.(dll|pyd)$/i.test(name)) verifyX64(join(b, name))
    }
  }

  console.log("[5/5] Creating and testing ZIP")
  const zip = join(output, name + ".zip")
  run(output, "/usr/bin/ditto", ["-c", "-k", "--norsrc", unpacked, zip])
  run(output, "/usr/bin/unzip", ["-tq", zip])
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(zip)) hash.update(chunk)
  writeFileSync(zip + ".sha256", `${hash.digest("hex")}  ${basename(zip)}\n`)

  // Publish only fully verified results. Keep every previous local test build intact.
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const dest = mkdtempSync(join(dist, "win-local-" + revision + "-"))
  for (const entry of [unpacked, zip, zip + ".sha256"])
    renameSync(entry, join(dest, basename(entry)))
  console.log("Windows x64 test package:", join(dest, basename(zip)))
}

if (process.platform !== "darwin")
  throw new Error("Use dist:win:local on macOS. On Windows use dist:win -- --dir --x64.")
const work = mkdtempSync(join(tmpdir(), "cmb-win-local-"))
try {
  await build(work)
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
}
