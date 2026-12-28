import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll } from "vitest"

// Only Windows filesystem suites need a launcher. Native CI runs use the staged one.
if (process.platform === "win32" && process.arch === "x64") {
  let temp: string | undefined
  beforeAll(() => {
    const pack = process.env.CMB_WINDOWS_TEST_PACK
    const stage = pack
      ? resolve(pack, "stage")
      : process.env.CMB_TEST_FILE_SANDBOX === "1"
        ? resolve(process.env.CMB_TEST_FILE_RUNTIME_ROOT ?? "resources/file-runtime/stage")
        : undefined
    let pin: string
    if (stage) {
      const manifest = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8"))
      pin = manifest.files["file-sandbox/sandbox.exe"]
    } else {
      temp = mkdtempSync(join(tmpdir(), "cmb-sandbox-test-"))
      pin = createRequire(resolve("package.json"))("./scripts/file-sandbox.cjs").compile(temp)
    }
    Object.assign(globalThis, { __CMB_DEV_RUNTIME_ROOT__: stage ?? temp, __CMB_FILE_SANDBOX_SHA256__: pin })
  }, 35000)
  afterAll(() => {
    Reflect.deleteProperty(globalThis, "__CMB_DEV_RUNTIME_ROOT__")
    Reflect.deleteProperty(globalThis, "__CMB_FILE_SANDBOX_SHA256__")
    if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
}
