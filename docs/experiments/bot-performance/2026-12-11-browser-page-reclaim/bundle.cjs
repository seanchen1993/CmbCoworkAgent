// Invoke from the checkout being measured. Keep the before and after bundles in separate directories.
const fs = require("node:fs")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const esbuild = require("esbuild")

const output = path.resolve(process.argv[2])
fs.mkdirSync(output, { recursive: true })
const modules = path.join(output, "node_modules")
if (!fs.existsSync(modules)) fs.symlinkSync(path.resolve("node_modules"), modules, "dir")
for (const [source, name] of [
  ["tests/support/bots-browser-e2e-entry.ts", "api.cjs"],
  ["src/main/bots/browser-toolbar-preload.ts", "bot-browser-toolbar-preload.js"]
]) {
  const outfile = path.join(output, name)
  esbuild.buildSync({ entryPoints: [source], outfile, bundle: true, packages: "external",
    format: "cjs", platform: "node", target: "node22",
    define: { "import.meta.url": JSON.stringify(pathToFileURL(outfile).href) } })
}
