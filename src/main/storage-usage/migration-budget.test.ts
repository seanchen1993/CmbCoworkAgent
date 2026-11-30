import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { scanStorageUsage } from "./scan"

it("budgets only the data copied when a trace override lies inside the source root", async () => {
  const root = await mkdtemp(join(tmpdir(), "cmb-move-budget-"))
  try {
    const external = join(root, "custom-traces")
    vi.stubEnv("CMB_COWORK_TRACES_DIR", external)
    for (const dir of [external, join(root, "browser-native-host"), join(root, "threads")]) {
      await mkdir(dir)
      await writeFile(join(dir, "owned"), Buffer.alloc(dir.endsWith("threads") ? 42 : 512))
    }
    const usage = await scanStorageUsage(root, { migrationOnly: true })
    expect(usage.logicalBytes).toBe(42)
    expect(usage.largestFileBytes).toBe(42)
    expect((await scanStorageUsage(root)).logicalBytes).toBe(1066)
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
