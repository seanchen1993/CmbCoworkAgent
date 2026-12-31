/** node tests/browser-cold-start-electron.spec.mjs [--race] [--no-debugger-wait] */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const cache = join(root, "node_modules", ".cache")
await mkdir(cache, { recursive: true })
const directory = await realpath(await mkdtemp(join(cache, "browser-cold-start-")))
const entry = join(directory, "probe.cjs")
const reportPath = join(directory, "report.json")
await build({
  entryPoints: [join(root, "tests/support/browser-cold-start-probe.ts")],
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  define: { "import.meta.env": "{}" },
  logLevel: "error"
})
const reports = []
for (const driver of ["native", "scope", "mcp"]) {
  for (const destination of ["data", "http"]) {
    const profile = join(directory, `${driver}-${destination}`)
    await mkdir(join(profile, "profile"), { recursive: true })
    const env = {
      ...process.env,
      BROWSER_COLD_TEST_ROOT: profile,
      CMB_COWORK_AGENT_HOME: join(profile, "agent")
    }
    delete env.ELECTRON_RUN_AS_NODE
    const args = [entry, driver, destination, process.argv.includes("--race") ? "race" : "plain"]
    if (process.argv.includes("--no-debugger-wait")) args.push("--no-debugger-wait")
    const child = spawn(require("electron"), args, {
      env,
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    })
    let output = ""
    child.stdout.on("data", (bytes) => {
      output += bytes.toString()
    })
    child.stderr.on("data", (bytes) => {
      output += bytes.toString()
    })
    const deadline = setTimeout(() => child.kill(), 35_000)
    let code
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject)
        child.once("close", resolve)
      })
    } finally {
      clearTimeout(deadline)
    }
    const passed = code === 0 && output.includes('"event":"result","passed":true')
    reports.push({ driver, destination, passed, code, output })
    await writeFile(reportPath, JSON.stringify(reports, null, 2))
    console.log(`${passed ? "PASS" : "FAIL"}: ${driver} -> ${destination}`)
    if (!passed) console.log(output.slice(-20_000))
    await rm(join(profile, "profile"), { recursive: true, force: true })
  }
}
console.log(`Cold-start report: ${reportPath}`)
assert.ok(
  reports.every((report) => report.passed),
  "At least one fresh-process first navigation failed; see report.json"
)
