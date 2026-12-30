// Build unsigned release inputs only. Never register a service or copy into Program Files.
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { inject } from "postject"

if (
  process.platform !== "win32" ||
  process.arch !== "x64" ||
  !process.versions.node.startsWith("22.") ||
  !process.argv[2] ||
  !process.argv[3]
)
  throw new Error(
    "Use Node 22 x64 on Windows. Supply a new output directory and Windows SDK signtool.exe."
  )
const require = createRequire(import.meta.url)
const source = fileURLToPath(new URL("../src/main/attachment-reader", import.meta.url))
const out = resolve(process.argv[2])
const signtool = resolve(process.argv[3])
mkdirSync(out)
const scratch = mkdtempSync(join(tmpdir(), "cmb-attachment-images-"))
try {
  const parser = join(out, "Parser")
  mkdirSync(parser)
  const native = dirname(require.resolve("@img/sharp-win32-x64/sharp.node"))
  for (const name of ["libvips-42.dll", "libvips-cpp-8.17.3.dll", "sharp-win32-x64.node"])
    copyFileSync(join(native, name), join(parser, name))

  for (const role of ["Worker", "Client", "Parser"]) {
    const exe = join(role === "Parser" ? parser : out, "CmbAttachment" + role + ".exe")
    const main = join(scratch, role + ".cjs")
    const output = join(scratch, role + ".blob")
    const config = join(scratch, role + ".json")
    const entry = "./" + role.toLowerCase() + "-process"
    const result = await build({
      stdin: {
        contents:
          "import { run" +
          role +
          " } from " +
          JSON.stringify(entry) +
          "\n" +
          "Promise.resolve().then(run" +
          role +
          ").catch(()=>process.exit(1))",
        resolveDir: source,
        loader: "ts"
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      outfile: main,
      metafile: true,
      define: { "import.meta.url": "__imageUrl" },
      banner: { js: 'const __imageUrl=require("node:url").pathToFileURL(process.execPath).href;' },
      plugins: [
        {
          name: "fixed-parser-assets",
          setup(b) {
            // SEA has no package resolution. Pin native code to the parser image's
            // protected directory and embed the WASM module in the signed executable.
            b.onLoad({ filter: /[\\/]sharp[\\/]lib[\\/]sharp\.js$/ }, () => ({
              contents:
                'process.dlopen(module,require("node:path").join(require("node:path").dirname(process.execPath),"sharp-win32-x64.node"))'
            }))
            b.onLoad({ filter: /[\\/]pdf-attachment\.ts$/ }, ({ path }) => {
              const code = readFileSync(path, "utf8")
              const wasm = 'readFileSync(local.resolve("@hyzyla/pdfium/pdfium.wasm"))'
              if (!code.includes(wasm))
                throw new Error("Review PDF module loading before packaging")
              return {
                loader: "ts",
                contents: code.replace(
                  wasm,
                  'new Uint8Array(require("node:sea").getAsset("pdfium"))'
                )
              }
            })
          }
        }
      ]
    })
    if (
      Object.keys(result.metafile.inputs).some((k) =>
        /[/\\](?:electron|preload|renderer)[/\\]/.test(k)
      )
    )
      throw new Error("Unexpected desktop dependency in " + basename(exe))
    const assets =
      role === "Parser" ? { pdfium: require.resolve("@hyzyla/pdfium/pdfium.wasm") } : {}
    writeFileSync(
      config,
      JSON.stringify({ main, output, assets, disableExperimentalSEAWarning: true })
    )
    execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" })
    copyFileSync(process.execPath, exe)
    // Remove the vendor signature from the build copy before resource injection.
    execFileSync(signtool, ["remove", "/s", exe], { stdio: "inherit" })
    await inject(exe, "NODE_SEA_BLOB", readFileSync(output), {
      sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"
    })
    console.log("Unsigned release input", basename(exe))
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
