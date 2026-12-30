import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  statSync,
  existsSync,
  readFileSync,
  rmSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import builder from "electron-builder"
import afterPack from "./after-pack.js"
import canvasManifest from "./design-canvas-manifest.cjs"
import { makeMachO, writeBundlePlist, writeBundleRuntime } from "./test-helpers/macos.mjs"

const { Arch } = builder
process.env.CMB_ALLOW_MISSING_FILE_RUNTIME = "1"
delete process.env.CMB_REQUIRE_FILE_RUNTIME

function fixture(t, platform = "darwin") {
  const root = mkdtempSync(join(tmpdir(), "after-pack-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bundle = join(root, "CMBDevClaw.app")
  const resources = join(bundle, "Contents/Resources")
  const pty = join(resources, "app.asar.unpacked/node_modules/node-pty")
  const put = (file, contents = "fixture", mode = 0o644) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents, { mode })
    return file
  }
  const native = (directory, helper = true) => {
    const header = makeMachO({
      arch: directory.endsWith("darwin-x64") ? "x64" : "arm64",
      version: "11.0"
    })
    put(join(pty, directory, "pty.node"), header)
    return helper ? put(join(pty, directory, "spawn-helper"), header) : null
  }
  if (platform === "darwin") {
    writeBundlePlist(t, bundle)
    writeBundleRuntime(bundle)
    put(join(bundle, "Contents/MacOS/CMBDevClaw"), makeMachO(), 0o755)
  }
  const rg = put(join(resources, "bin/darwin/rg"), platform === "darwin" ? makeMachO() : "fixture")
  const platformResources = platform === "darwin" ? resources : join(root, "resources")
  const worker = join(platformResources, "app.asar.unpacked/out/main/design-canvas-plugin-worker.js")
  const canvas = join(platformResources, "design-canvas")
  const wasm = "assets/canvaskit-test.wasm"
  const quickJsWasm = "assets/emscripten-module-test.wasm"
  const files = Object.entries({
    "index.html": "<!doctype html>", "decoder.html": "<!doctype html>", "compile-dom.html": "<!doctype html>", "export-codegen.html": "<!doctype html>", "interactive-preview.html": "<!doctype html>", [wasm]: "test wasm", [quickJsWasm]: "quickjs wasm",
    "assets/taffy-test.wasm": "test taffy", "assets/harfbuzz-test.wasm": "test harfbuzz"
  }).map(
    ([path, value]) => {
      put(join(canvas, path), value)
      return {
        path,
        size: Buffer.byteLength(value),
        sha256: createHash("sha256").update(value).digest("hex")
      }
    }
  )
  put(join(canvas, "manifest.json"), JSON.stringify({ version: 1, files, required: { quickjsWasm: quickJsWasm } }))
  put(worker, "worker")
  const context = {
    appOutDir: root,
    arch: Arch.arm64,
    electronPlatformName: platform,
    packager: { projectDir: root, appInfo: { productFilename: "CMBDevClaw" } }
  }
  // NTFS does not expose Unix execute bits. On Windows, observe the actual
  // chmod calls as well as file existence. POSIX still checks the final mode.
  const chmod = process.platform === "win32" ? t.mock.method(fs, "chmodSync") : undefined
  const checkMode = (file, mode) => {
    const stat = statSync(file)
    if (!chmod) return assert.equal(stat.mode & 0o777, mode)
    assert.ok(stat.isFile())
    const calls = chmod.mock.calls.filter(call => call.arguments[0] === file)
    if (mode === 0o644) assert.equal(calls.length, 0)
    else assert.equal(calls.at(-1)?.arguments[1], mode)
  }
  return { root, pty, put, native, rg, context, canvas, wasm, checkMode }
}

test("makes ARM64 prebuilt helper and ripgrep executable", async (t) => {
  const f = fixture(t)
  const helper = f.native("prebuilds/darwin-arm64")
  await afterPack(f.context)
  for (const binary of [helper, f.rg]) f.checkMode(binary, 0o755)
})

test("repairs rebuilt, debug and prebuilt helpers before signing", async (t) => {
  const f = fixture(t)
  const helpers = ["build/Release", "build/Debug", "prebuilds/darwin-arm64"].map((dir) =>
    f.native(dir)
  )
  await afterPack(f.context)
  for (const helper of helpers) f.checkMode(helper, 0o755)
})

test("rejects a missing helper beside the module node-pty actually selects", async (t) => {
  const f = fixture(t)
  f.native("build/Release", false)
  f.native("prebuilds/darwin-arm64")
  await assert.rejects(afterPack(f.context), /spawn-helper missing beside active pty.node/)
})

test("rejects a package with only the wrong architecture", async (t) => {
  const f = fixture(t)
  f.native("prebuilds/darwin-x64")
  await assert.rejects(afterPack(f.context), /spawn-helper missing.*arm64/)
})

test("keeps the Linux binary and adds the compatibility flag to the launcher", async (t) => {
  const f = fixture(t, "linux")
  // Use distinct names so this regression also runs on case-insensitive macOS.
  f.context.packager.appInfo.productFilename = "LinuxFixture"
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0])
  f.put(join(f.root, "LinuxFixture"), elf)
  f.put(join(f.root, "chrome-sandbox"))
  await afterPack(f.context)
  assert.deepEqual(readFileSync(join(f.root, "cmbdevclaw")), elf)
  const launcher = readFileSync(join(f.root, "LinuxFixture"), "utf8")
  assert.match(launcher, /exec "\.\/\$bin" --no-sandbox "\$@"/)
  assert.equal(existsSync(join(f.root, "chrome-sandbox")), false)
})

test("routes a Windows target to the task-commit Git installer", async (t) => {
  const f = fixture(t, "win32")
  const source = join(f.root, "project")
  f.context.packager.projectDir = source
  const original = f.put(join(source, "resources/bin/win32/codex.exe"), "local")
  f.put(original + ".gz", gzipSync("packaged"))
  f.put(join(f.root, "resources/bin/win32/rg.exe"))
  f.context.arch = -1
  await assert.rejects(afterPack(f.context), /No MinGit package/)
  const packaged = join(f.root, "resources/bin/win32/codex.exe")
  assert.equal(readFileSync(packaged, "utf8"), "packaged")
  assert.equal(existsSync(packaged + ".gz"), false)
  assert.equal(readFileSync(original, "utf8"), "local")
  assert.ok(existsSync(original + ".gz"))
  assert.equal(existsSync(join(f.root, "CMBDevClaw")), false)
  f.checkMode(f.rg, 0o644)
})

test("aborts a Windows build on a corrupt sandbox archive", async (t) => {
  const f = fixture(t, "win32")
  f.put(join(f.root, "resources/bin/win32/codex.exe.gz"), "bad gzip")
  await assert.rejects(afterPack(f.context), { code: "Z_DATA_ERROR" })
  assert.equal(existsSync(join(f.root, "resources/bin/win32/codex.exe")), false)
})

test("does not overwrite a pre-existing sandbox binary in the output", async (t) => {
  const f = fixture(t, "win32")
  const existing = f.put(join(f.root, "resources/bin/win32/codex.exe"), "existing")
  f.put(existing + ".gz", gzipSync("new"))
  await assert.rejects(afterPack(f.context), { code: "EEXIST" })
  assert.equal(readFileSync(existing, "utf8"), "existing")
})

for (const target of ["darwin", "win32", "linux"]) {
  test(`accepts a complete canvas resource manifest on ${target}`, (t) => {
    const f = fixture(t, target)
    assert.equal(canvasManifest.verifyDesignCanvasResources(dirname(f.canvas)).size, 9)
  })
  test(`rejects a missing decoder entry on ${target}`, async (t) => {
    const f = fixture(t, target)
    const path = join(f.canvas, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.files = manifest.files.filter((file) => file.path !== "decoder.html")
    writeFileSync(path, JSON.stringify(manifest))
    await assert.rejects(afterPack(f.context), /missing decoder\.html/)
  })
  test(`rejects a missing interactive preview entry on ${target}`, async (t) => {
    const f = fixture(t, target)
    const path = join(f.canvas, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.files = manifest.files.filter((file) => file.path !== "interactive-preview.html")
    writeFileSync(path, JSON.stringify(manifest))
    await assert.rejects(afterPack(f.context), /missing interactive-preview\.html/)
  })
  test(`rejects a missing DOM compiler entry on ${target}`, async (t) => {
    const f = fixture(t, target)
    const path = join(f.canvas, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.files = manifest.files.filter((file) => file.path !== "compile-dom.html")
    writeFileSync(path, JSON.stringify(manifest))
    await assert.rejects(afterPack(f.context), /missing compile-dom\.html/)
  })
  test(`rejects a missing codegen exporter entry on ${target}`, async (t) => {
    const f = fixture(t, target)
    const path = join(f.canvas, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.files = manifest.files.filter((file) => file.path !== "export-codegen.html")
    writeFileSync(path, JSON.stringify(manifest))
    await assert.rejects(afterPack(f.context), /missing export-codegen\.html/)
  })
  test(`rejects missing CanvasKit WASM on ${target}`, async (t) => {
    const f = fixture(t, target)
    rmSync(join(f.canvas, f.wasm))
    await assert.rejects(afterPack(f.context), /canvaskit-test\.wasm/)
  })

  test(`rejects tampered CanvasKit WASM on ${target}`, async (t) => {
    const f = fixture(t, target)
    writeFileSync(join(f.canvas, f.wasm), "edit wasm")
    await assert.rejects(afterPack(f.context), /hash mismatch.*canvaskit-test\.wasm/)
  })
  test(`rejects a missing required QuickJS WASM on ${target}`, async (t) => {
    const f = fixture(t, target)
    const path = join(f.canvas, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    delete manifest.required.quickjsWasm
    writeFileSync(path, JSON.stringify(manifest))
    await assert.rejects(afterPack(f.context), /required\.quickjsWasm/)
  })
  test(`rejects an invalid required QuickJS WASM path on ${target}`, async (t) => {
    const f = fixture(t, target)
    const path = join(f.canvas, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.required.quickjsWasm = "../escape.wasm"
    writeFileSync(path, JSON.stringify(manifest))
    await assert.rejects(afterPack(f.context), /required\.quickjsWasm/)
  })
  test(`rejects a tampered required QuickJS WASM on ${target}`, async (t) => {
    const f = fixture(t, target)
    writeFileSync(join(f.canvas, "assets/emscripten-module-test.wasm"), Buffer.alloc(Buffer.byteLength("quickjs wasm"), 0x7f))
    await assert.rejects(afterPack(f.context), /hash mismatch.*emscripten-module-test\.wasm/)
  })
  test(`rejects a missing unpacked plugin worker on ${target}`, async (t) => {
    const f = fixture(t, target)
    rmSync(join(dirname(f.canvas), "app.asar.unpacked/out/main/design-canvas-plugin-worker.js"))
    await assert.rejects(afterPack(f.context), /Missing unpacked canvas plugin worker/)
  })
}

test("rejects Windows path traversal and device names in a canvas manifest", async (t) => {
  const f = fixture(t)
  const path = join(f.canvas, "manifest.json")
  const original = JSON.parse(readFileSync(path, "utf8"))
  for (const unsafePath of ["../escape", "assets/..\\escape", "C:/outside", "assets/con.js"]) {
    const files = [...original.files, { path: unsafePath, size: 1, sha256: "0".repeat(64) }]
    writeFileSync(path, JSON.stringify({ ...original, files }))
    await assert.rejects(afterPack(f.context), /Invalid design-canvas manifest entry/)
  }
})
