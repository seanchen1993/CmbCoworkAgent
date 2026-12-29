import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { openPencil } from "@open-pencil/core/node/vite"
import vue from "@vitejs/plugin-vue"
import { defineConfig } from "vite"

const outDir = fileURLToPath(new URL("../../out/design-canvas", import.meta.url))
const require = createRequire(import.meta.url)

function manifestFiles(
  directory: string,
  prefix = ""
): { path: string; size: number; sha256: string }[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name)
    const relative = prefix + entry.name
    if (entry.isDirectory()) return manifestFiles(file, relative + "/")
    if (relative === "manifest.json") return []
    if (!entry.isFile()) throw new Error(`Unexpected canvas build entry: ${relative}`)
    const bytes = readFileSync(file)
    return [
      {
        path: relative,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex")
      }
    ]
  })
}

export default defineConfig({
  base: "./",
  resolve: {
    alias: {
      unifont: fileURLToPath(new URL("./src/offline-font-providers.ts", import.meta.url))
    }
  },
  plugins: [
    vue(),
    openPencil({ inject: false }),
    {
      name: "design-canvas-manifest",
      closeBundle() {
        const files = manifestFiles(outDir).sort((a, b) => a.path.localeCompare(b.path))
        for (const page of ["index.html", "decoder.html", "compile-dom.html", "export-codegen.html", "interactive-preview.html"]) {
          if (!files.some((entry) => entry.path === page)) throw new Error("Missing canvas " + page)
        }
        for (const asset of ["canvaskit", "taffy", "harfbuzz"]) {
          if (
            !files.some((entry) =>
              new RegExp(`(?:^|/)${asset}(?:-[^/]+)?\\.wasm$`).test(entry.path)
            )
          ) {
            throw new Error(`Missing canvas WebAssembly asset: ${asset}`)
          }
        }
        const quickJsSource = require.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")
        const quickJsBytes = readFileSync(quickJsSource)
        const quickJsSha256 = createHash("sha256").update(quickJsBytes).digest("hex")
        const quickJs = files.find((entry) => entry.size === quickJsBytes.length && entry.sha256 === quickJsSha256)
        if (!quickJs) throw new Error("Missing canvas QuickJS WebAssembly asset")
        writeFileSync(
          join(outDir, "manifest.json"),
          JSON.stringify({ version: 1, files, required: { quickjsWasm: quickJs.path } }, null, 2) + "\n"
        )
      }
    }
  ],
  // The pinned Taffy and HarfBuzz ESM loaders use top-level await. Electron 39 supports it.
  build: {
    outDir, emptyOutDir: true, target: "esnext", assetsInlineLimit: 0,
    rollupOptions: { input: { editor: fileURLToPath(new URL("./index.html", import.meta.url)), decoder: fileURLToPath(new URL("./decoder.html", import.meta.url)), domCompiler: fileURLToPath(new URL("./compile-dom.html", import.meta.url)), codegen: fileURLToPath(new URL("./export-codegen.html", import.meta.url)), interactivePreview: fileURLToPath(new URL("./interactive-preview.html", import.meta.url)) } }
  },
  worker: { format: "es" }
})
