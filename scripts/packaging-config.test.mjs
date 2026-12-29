import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const electronVite = readFileSync(resolve(root, "electron.vite.config.ts"), "utf8")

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
  ]) assert.match(electronVite, new RegExp(entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
})
