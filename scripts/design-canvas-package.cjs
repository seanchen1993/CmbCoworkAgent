const { lstatSync } = require("node:fs")
const { join, normalize } = require("node:path")

const WORKER_ENTRY = "out/main/design-canvas-plugin-worker.js"
const REQUIRED_ASAR_ENTRIES = [
  "out/preload/design-canvas-preview.js",
  "out/preload/design-canvas-plugin-ui.js",
  "out/preload/design-canvas-codegen.js",
  WORKER_ENTRY
]

function assertCanvasPluginWorkerUnpacked(resourcesDir) {
  const worker = join(resourcesDir, "app.asar.unpacked", "out", "main", "design-canvas-plugin-worker.js")
  let stat
  try {
    stat = lstatSync(worker)
  } catch {
    throw new Error(`Missing unpacked canvas plugin worker: ${worker}`)
  }
  if (!stat.isFile() || stat.size <= 0) throw new Error(`Invalid unpacked canvas plugin worker: ${worker}`)
  return worker
}

function assertCanvasAsarEntries(archive, asarModule = require("@electron/asar")) {
  for (const entry of REQUIRED_ASAR_ENTRIES) {
    const stat = asarModule.statFile(archive, normalize(entry))
    if (!stat) throw new Error(`Missing packaged canvas entry: ${entry}`)
  }
  const worker = asarModule.statFile(archive, normalize(WORKER_ENTRY))
  if (!worker?.unpacked) throw new Error(`Canvas plugin worker is not marked unpacked: ${WORKER_ENTRY}`)
  return true
}

module.exports = {
  REQUIRED_ASAR_ENTRIES,
  WORKER_ENTRY,
  assertCanvasAsarEntries,
  assertCanvasPluginWorkerUnpacked
}
