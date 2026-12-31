import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const require = createRequire(import.meta.url)
const [command, ...args] = process.argv.slice(2)

const cli = {
  "electron-builder": () => require.resolve("electron-builder/cli.js"),
  "electron-rebuild": () => join(dirname(require.resolve("@electron/rebuild")), "cli.js")
}
if (!Object.hasOwn(cli, command)) throw new Error(`Unsupported packaging command: ${command}`)

const result = spawnSync(process.execPath, [cli[command](), ...args], {
  stdio: "inherit",
  env:
    process.platform === "darwin"
      ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: "12.0" }
      : process.env
})
if (result.error) throw result.error
if (result.signal) process.kill(process.pid, result.signal)
process.exitCode = result.status ?? 1
