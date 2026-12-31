import { spawnSync } from "node:child_process"

const json = process.argv.find((arg) => arg.startsWith("--json="))?.slice("--json=".length)
const vitest = process.platform === "win32" ? "npx.cmd" : "npx"
const result = spawnSync(vitest, ["vitest", "run", "--config", "scripts/vitest-perf.config.ts", "--maxWorkers=1"], {
  stdio: "inherit",
  env: { ...process.env, ...(json ? { DESIGN_PERF_JSON: json } : {}) }
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
