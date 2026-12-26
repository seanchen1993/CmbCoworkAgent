#!/usr/bin/env node
import assert from "node:assert/strict"
import { existsSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import asar from "@electron/asar"
import canvasManifest from "./design-canvas-manifest.cjs"
import canvasPackage from "./design-canvas-package.cjs"

const appDir = resolve(process.argv[2] ?? "dist/linux-unpacked")
const resources = join(appDir, "resources")
const archive = join(resources, "app.asar")

assert.ok(existsSync(resources), `Missing Linux resources directory: ${resources}`)
assert.ok(existsSync(archive), `Missing Linux app.asar: ${archive}`)
const canvas = canvasManifest.verifyDesignCanvasResources(resources)
assert.ok(canvas.has("interactive-preview.html"))
canvasPackage.assertCanvasPluginWorkerUnpacked(resources)
canvasPackage.assertCanvasAsarEntries(archive, asar)
const launcher = ["cmbdevclaw", "CMBDevClaw"].map((name) => join(appDir, name)).find((file) => existsSync(file))
assert.ok(launcher && (statSync(launcher).mode & 0o111), "Linux launcher is not executable")
console.log(`PASS Linux package canvas resources and plugin worker: ${appDir}`)
