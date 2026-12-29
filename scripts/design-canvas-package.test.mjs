import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { test } from "node:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import asar from "@electron/asar"
import {
  assertCanvasAsarEntries,
  assertCanvasPluginWorkerUnpacked
} from "./design-canvas-package.cjs"

async function makePackage({ unpackWorker = true, includePreview = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "design-canvas-package-"))
  const source = join(root, "app")
  const resources = join(root, "resources")
  const archive = join(resources, "app.asar")
  await mkdir(join(source, "out/main"), { recursive: true })
  await mkdir(join(source, "out/preload"), { recursive: true })
  await mkdir(resources, { recursive: true })
  await writeFile(join(source, "out/main/design-canvas-plugin-worker.js"), "worker")
  for (const entry of ["design-canvas-plugin-ui.js", "design-canvas-codegen.js"])
    await writeFile(join(source, "out/preload", entry), "preload")
  if (includePreview) await writeFile(join(source, "out/preload/design-canvas-preview.js"), "preload")
  await asar.createPackageWithOptions(source, archive, unpackWorker ? { unpackDir: "out/main" } : {})
  return { root, resources, archive }
}

test("accepts a package with unpacked worker and required preloads", async (t) => {
  const fixture = await makePackage()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  assertCanvasPluginWorkerUnpacked(fixture.resources)
  assertCanvasAsarEntries(fixture.archive, asar)
})

test("rejects a worker packed into app.asar", async (t) => {
  const fixture = await makePackage({ unpackWorker: false })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  assert.throws(() => assertCanvasAsarEntries(fixture.archive, asar), /not marked unpacked/)
})

test("rejects a missing unpacked worker", async (t) => {
  const fixture = await makePackage()
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  await rm(join(fixture.resources, "app.asar.unpacked/out/main/design-canvas-plugin-worker.js"))
  assert.throws(() => assertCanvasPluginWorkerUnpacked(fixture.resources), /Missing unpacked canvas plugin worker/)
})

test("rejects a missing canvas preview preload", async (t) => {
  const fixture = await makePackage({ includePreview: false })
  t.after(() => rm(fixture.root, { recursive: true, force: true }))
  assert.throws(() => assertCanvasAsarEntries(fixture.archive, asar), /design-canvas-preview\.js/)
})
