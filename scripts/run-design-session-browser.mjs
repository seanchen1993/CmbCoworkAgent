import { existsSync } from "node:fs"
import { spawnSync } from "node:child_process"

const requested = process.argv[2] === "--direct-tsx" ? process.argv.slice(3) : process.argv.slice(2)
const entries = requested.length
  ? requested
  : [
      "tests/design-draft-workspace-browser.spec.mts",
      "tests/design-attachment-menu-browser.spec.mts",
      "tests/design-dark-theme-browser.spec.mts",
      "tests/design-reasoning-browser.spec.ts",
      "tests/design-background-session-browser.spec.ts",
      "tests/design-patch-layout-browser.spec.ts",
      "tests/design-validation-feedback-browser.spec.ts"
    ]

const env = { ...process.env }
const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
if (!env.CHROMIUM_EXECUTABLE_PATH && existsSync(systemChrome)) env.CHROMIUM_EXECUTABLE_PATH = systemChrome

for (const entry of entries) {
  // Plain `.ts` fixtures need tsx's CLI because the CJS transform rejects
  // top-level await. Keep `.mts` on native ESM so Electron/CJS imports and
  // import.meta-relative paths behave exactly as they do when run directly.
  const plainTs = entry.endsWith(".ts") && !entry.endsWith(".mts")
  const command = plainTs ? (process.platform === "win32" ? "npx.cmd" : "npx") : process.execPath
  const args = plainTs ? ["tsx", entry] : ["--import", "tsx", entry]
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env
  })
  if (result.error) throw result.error
  if ((result.status ?? 1) !== 0) {
    process.exitCode = result.status ?? 1
    break
  }
}
