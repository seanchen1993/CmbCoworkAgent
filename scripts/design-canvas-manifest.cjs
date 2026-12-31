/* eslint-disable @typescript-eslint/no-require-imports -- shared with the CommonJS afterPack hook */
const { createHash } = require("node:crypto")
const { lstatSync, readFileSync, realpathSync, readdirSync } = require("node:fs")
const { join, resolve } = require("node:path")

function readCanvasManifest(root) {
  const rootPath = resolve(root)
  if (!lstatSync(rootPath).isDirectory()) throw new Error("Invalid design-canvas resource root")
  const manifestPath = join(rootPath, "manifest.json")
  const stat = lstatSync(manifestPath)
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid design-canvas manifest")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  if (manifest?.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error("Invalid design-canvas manifest schema")
  }

  const entries = new Map()
  const seen = new Set()
  for (const entry of manifest.files) {
    const relative = entry?.path
    if (
      typeof relative !== "string" ||
      relative === "manifest.json" ||
      relative.length > 512 ||
      !relative
        .split("/")
        .every(
          (part) =>
            /^[a-z0-9_-][a-z0-9_.-]*$/i.test(part) &&
            !part.endsWith(".") &&
            !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
        ) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      seen.has(relative.toLowerCase())
    ) {
      throw new Error("Invalid design-canvas manifest entry")
    }
    seen.add(relative.toLowerCase())
    entries.set(relative, { path: relative, size: entry.size, sha256: entry.sha256 })
  }
  for (const page of ["index.html", "decoder.html", "compile-dom.html", "export-codegen.html", "interactive-preview.html"]) {
    if (!entries.has(page)) throw new Error(`Design-canvas manifest is missing ${page}`)
  }
  const quickJsWasm = manifest.required?.quickjsWasm
  if (
    typeof quickJsWasm !== "string" ||
    quickJsWasm.startsWith("/") ||
    quickJsWasm.includes("\\") ||
    !quickJsWasm.endsWith(".wasm") ||
    !entries.has(quickJsWasm)
  ) {
    throw new Error("Design-canvas manifest is missing a valid required.quickjsWasm entry")
  }
  for (const asset of ["canvaskit", "taffy", "harfbuzz"]) {
    const filename = new RegExp(`(?:^|/)${asset}(?:-[^/]+)?\\.wasm$`)
    if (![...entries.keys()].some((name) => filename.test(name))) {
      throw new Error(`Design-canvas manifest is missing ${asset} WASM`)
    }
  }
  return entries
}

function readVerifiedCanvasAsset(root, entry) {
  const canonicalRoot = realpathSync(root)
  let file = canonicalRoot
  const parts = entry.path.split("/")
  for (const [index, part] of parts.entries()) {
    file = join(file, part)
    const stat = lstatSync(file)
    const isFile = index === parts.length - 1
    if (!(isFile ? stat.isFile() && stat.size === entry.size : stat.isDirectory())) {
      throw new Error(`Invalid design-canvas asset: ${entry.path}`)
    }
  }
  const bytes = readFileSync(file)
  if (
    bytes.length !== entry.size ||
    createHash("sha256").update(bytes).digest("hex") !== entry.sha256
  ) {
    throw new Error(`Design-canvas asset hash mismatch: ${entry.path}`)
  }
  return bytes
}

function verifyDesignCanvasResources(resourcesDir) {
  const root = join(resourcesDir, "design-canvas")
  const entries = readCanvasManifest(root)
  for (const entry of entries.values()) readVerifiedCanvasAsset(root, entry)

  function walk(directory, prefix = "") {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix + entry.name
      if (entry.isDirectory()) walk(join(directory, entry.name), relative + "/")
      else if (!entry.isFile() || (relative !== "manifest.json" && !entries.has(relative))) {
        throw new Error(`Unlisted design-canvas asset: ${relative}`)
      }
    }
  }
  walk(root)
  return entries
}

module.exports = { readVerifiedCanvasAsset, verifyDesignCanvasResources }
