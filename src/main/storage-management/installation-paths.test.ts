import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { assertOutsideInstallation } from "./installation-paths"
import { registerFirstStorageRoot, validateIndependentRoot } from "./location"

it.runIf(process.platform === "win32")(
  "excludes the installer, updater siblings and aliases before registering Windows data",
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "cmb-package-layout-"))
    const app = join(temp, "desktop")
    const exe = join(app, "cowork.exe")
    const original = Object.getOwnPropertyDescriptor(process, "execPath")!
    try {
      await mkdir(app)
      await symlink(app, join(temp, "link"), "junction")
      Object.defineProperty(process, "execPath", { ...original, value: exe })
      for (const path of [
        app,
        app + ".bak",
        app + ".new",
        app + ".failed",
        app + ".restore",
        join(temp, "link")
      ]) {
        const target = join(path, "CmbCoworkAgentData")
        expect(() => assertOutsideInstallation(target)).toThrow("回滚目录重叠")
        expect(() => registerFirstStorageRoot(target)).toThrow("回滚目录重叠")
        expect(() => validateIndependentRoot(target)).toThrow("回滚目录重叠")
      }
      if (process.env.TEMP) {
        expect(() =>
          assertOutsideInstallation(join(process.env.TEMP!, "cmbdevclaw_update_tmp", "data"))
        ).toThrow("回滚目录重叠")
      }
      const outside = join(temp, "outside")
      await mkdir(outside)
      await symlink(outside, join(app, "outbound"), "junction")
      expect(() => assertOutsideInstallation(join(app, "outbound", "data"))).toThrow("回滚目录重叠")
      expect(() => assertOutsideInstallation(temp)).toThrow("回滚目录重叠")
      expect(() => assertOutsideInstallation(join(temp, "desktop-data"))).not.toThrow()
    } finally {
      Object.defineProperty(process, "execPath", original)
      await rm(temp, { recursive: true, force: true })
    }
  }
)
