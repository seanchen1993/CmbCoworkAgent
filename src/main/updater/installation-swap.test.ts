import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { installFullUpdate } from "./installer"

const fixture = vi.hoisted(() => ({ exe: "", profile: "" }))
vi.mock("electron", () => ({ app: { getPath: () => fixture.exe } }))
vi.mock("../storage", () => ({ getOpenworkDir: () => fixture.profile }))
vi.mock("../storage-management/location", () => ({
  registeredThreadLibraryDataset: () => undefined,
  updateProtectedStorageRoots: () => [fixture.profile]
}))

it.runIf(process.platform === "win32")(
  "refuses a full update before touching data in its staging tree",
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "cmb-full-update-layout-"))
    try {
      fixture.exe = join(temp, "app", "CMBDevClaw.exe")
      fixture.profile = join(temp, "app.new", "profile")
      await mkdir(fixture.profile, { recursive: true })
      const path = join(fixture.profile, "thread.txt")
      await writeFile(path, "preserved")
      await expect(installFullUpdate(join(temp, "update.zip"), "2.0.0")).rejects.toThrow(
        "回滚目录重叠"
      )
      expect(await readFile(path, "utf8")).toBe("preserved")
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
)
