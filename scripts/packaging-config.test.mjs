import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  getFileMatchers,
  getMainFileMatchers,
  getNodeModuleFileMatcher
} from "app-builder-lib/out/fileMatcher.js"
import { doMergeConfigs } from "app-builder-lib/out/util/config/config.js"
import { AppFileWalker } from "app-builder-lib/out/util/AppFileWalker.js"
import { expandMacro } from "app-builder-lib/out/util/macroExpander.js"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const electronVite = readFileSync(resolve(root, "electron.vite.config.ts"), "utf8")

// Exercise electron-builder's real filters, including cross-host target selection.
for (const [target, platform, arch] of [
  ["win", "win32", "x64"],
  ["mac", "darwin", "arm64"],
  ["linux", "linux", "x64"]
]) {
  test(`checks the resource layout for ${platform}-${arch} tools and keeps native runtime files`, () => {
    const config = doMergeConfigs([structuredClone(packageJson.build)])
    const options = config[target]
    const expand = (value) => expandMacro(value, arch, {})
    const destination = resolve(root, "dist/resources")
    const file = { isDirectory: () => false }
    const info = {
      config,
      projectDir: root,
      buildResourcesDir: "build",
      debugLogger: { isEnabled: false }
    }
    // Each platform files list must have a positive entry or the walker adds **/*.
    const roots = getMainFileMatchers(
      root,
      destination,
      expand,
      options,
      { info },
      resolve(root, "dist"),
      false
    ).map((matcher) => new AppFileWalker(matcher, info).filter)
    const packaged = (name) => roots.some((filter) => filter(resolve(root, name), file))
    for (const name of ["package.json", "out/main/index.js", "out/renderer/index.html"])
      assert.ok(packaged(name), name)
    for (const name of [
      ".env",
      ".env.development",
      "src/main/index.ts",
      "tests/test.js",
      "resources/bin/win32/codex.exe.gz",
      "resources/file-runtime/stage/python.exe",
      "out/design-canvas/index.html"
    ])
      assert.equal(packaged(name), false, name)
    const matchers = getFileMatchers(config, "extraResources", destination, {
      defaultSrc: root,
      globalOutDir: resolve(root, "dist"),
      customBuildOptions: options,
      macroExpander: expand
    }).filter((entry) => entry.from.startsWith(resolve(root, "resources/bin")))
    assert.equal(matchers.length, 1)
    const [bin] = matchers
    const folder = target === "mac" ? "" : platform
    assert.equal(bin.from, resolve(root, "resources/bin", folder))
    assert.equal(bin.to, resolve(destination, "bin", folder))
    if (bin.isEmpty()) bin.prependPattern("**/*") // Default applied by copyFiles.
    const copies = (name) => bin.createFilter()(resolve(bin.from, name), file)
    if (target === "win") {
      for (const name of ["codex.exe", "codex.exe.gz", "codex.exe.random.tmp"])
        assert.equal(copies(name), false, name)
      for (const name of [
        "rg.exe",
        "codex-command-runner.exe",
        "codex-windows-sandbox-setup.exe",
        "background-job-controller.exe",
        "background-job-controller-powershell-bootstrap.ps1"
      ])
        assert.ok(copies(name), name)
    } else if (target === "mac") {
      // macOS keeps its original resource tree, without local development artifacts.
      for (const name of ["darwin/rg", "linux/rg", "win32/rg.exe", "win32/codex.exe.gz"])
        assert.ok(copies(name), name)
      assert.equal(copies("win32/codex.exe"), false)
      assert.equal(copies("win32/codex.exe.local.tmp"), false)
    } else assert.ok(copies("rg"))

    const filter = getNodeModuleFileMatcher(root, destination, expand, options, info).createFilter()
    const includes = (name) => filter(resolve(root, "node_modules", name), file)
    for (const name of [
      "dep/index.js.map",
      "dep/index.d.ts",
      "cytoscape-fcose/demo/demo.gif",
      "node-pty/build/Release/pty.iobj",
      "node-pty/third_party/conpty/v1/win10-x64/conpty.dll"
    ])
      assert.equal(includes(name), target === "mac", name)
    for (const name of [
      "dep/index.js",
      "dep/LICENSE",
      "dep/data.map",
      "dep/lib.wasm",
      "node-pty/build/Release/pty.node",
      "node-pty/build/Release/spawn-helper",
      "node-pty/build/Release/conpty/conpty.dll",
      "node-pty/lib/index.js"
    ])
      assert.ok(includes(name), name)
    for (const abi of ["win32-x64", "win32-arm64", "darwin-arm64", "darwin-x64", "linux-x64"]) {
      for (const name of ["pty.node", "spawn-helper", "conpty/OpenConsole.exe"])
        assert.equal(
          includes(`node-pty/prebuilds/${abi}/${name}`),
          target === "mac" || abi === `${platform}-${arch}`,
          abi
        )
    }
  })
}

test("packaging keeps design-canvas outside ASAR and copies it as an extra resource", () => {
  assert.ok(packageJson.build.files.includes("!out/design-canvas/**"))
  assert.deepEqual(
    packageJson.build.extraResources.find((entry) => entry.from === "out/design-canvas"),
    { from: "out/design-canvas", to: "design-canvas" }
  )
})

test("packaging unpacks the canvas plugin worker", () => {
  assert.ok(packageJson.build.asarUnpack.includes("out/main/design-canvas-plugin-worker.js"))
})

test("electron-vite emits today's canvas worker and preloads", () => {
  for (const entry of [
    '"design-canvas-plugin-worker": "src/main/services/design/canvas/plugin-worker-entry.ts"',
    '"design-canvas-preview": "src/preload/design-canvas-preview.ts"',
    '"design-canvas-plugin-ui": "src/preload/design-canvas-plugin-ui.ts"'
  ])
    assert.match(electronVite, new RegExp(entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
})
