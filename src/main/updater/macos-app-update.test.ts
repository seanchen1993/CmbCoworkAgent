import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import AdmZip from "adm-zip"

const state = vi.hoisted(() => ({ version: "1.0.1", root: "", quit: vi.fn() }))
vi.mock("electron", () => ({ app: { getVersion: () => state.version, quit: state.quit } }))
vi.mock("./logger", () => ({ updaterLog: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("./downloader", () => ({ getUpdatesDir: () => join(state.root, "updates") }))

import {
  checkMacAppUpdateStartup,
  generateMacAppSwapScript,
  getMacAppBundlePath,
  macUpdateSignatureRequirement,
  markMacAppUpdateReady,
  validateMacUpdateArchive
} from "./macos-app-update"

let root = ""

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "cmb-macos-updater-")))
  state.root = root
  await mkdir(join(root, "updates"))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

async function archive(files: Array<{ path: string; target?: string }>): Promise<string> {
  const zip = new AdmZip()
  for (const file of files) {
    zip.addFile(file.path, Buffer.from(file.target ?? "fixture"))
    if (file.target !== undefined) {
      zip.getEntry(file.path)!.attr = (0o120777 << 16) >>> 0
    }
  }
  const path = join(root, "update.zip")
  await writeFile(path, zip.toBuffer())
  return path
}

describe("macOS full application update archives", () => {
  it.skipIf(process.platform !== "darwin" || !process.env.CMB_MACOS_UPDATE_ZIP)(
    "accepts the generated portable application ZIP through the production validator",
    async () => {
      await expect(validateMacUpdateArchive(process.env.CMB_MACOS_UPDATE_ZIP!)).resolves.toBe(
        "CMBDevClaw.app"
      )
    },
    60_000
  )

  it("locates the app root outside signed resources", () => {
    expect(getMacAppBundlePath("/Applications/Claw.app/Contents/Resources")).toBe(
      resolve("/Applications/Claw.app")
    )
    expect(() => getMacAppBundlePath("/tmp/resources")).toThrow("已安装")
  })

  it("accepts framework symlinks that stay within the application", async () => {
    const path = await archive([
      { path: "Claw.app/Contents/Info.plist" },
      { path: "Claw.app/Contents/Frameworks/Electron.framework/Versions/A/Electron" },
      { path: "Claw.app/Contents/Frameworks/Electron.framework/Versions/Current", target: "A" },
      {
        path: "Claw.app/Contents/Frameworks/Electron.framework/Electron",
        target: "Versions/Current/Electron"
      }
    ])
    await expect(validateMacUpdateArchive(path)).resolves.toBe("Claw.app")
  })

  it.each(
    [
      [{ path: "Claw.app/Contents/Info.plist" }, { path: "Other.app/Contents/Info.plist" }],
      [{ path: "outside.txt" }],
      [{ path: "Claw.app/Contents/link", target: "/tmp/outside" }],
      [{ path: "Claw.app/Contents/link", target: "../../../outside" }],
      [
        { path: "Claw.app/Contents/link", target: "Resources" },
        { path: "Claw.app/Contents/link/file" }
      ],
      [{ path: "Claw.app/Contents/loop", target: "loop" }],
      [
        { path: "Claw.app/Contents/a", target: "../lib" },
        { path: "Claw.app/Contents/link", target: "a/../../outside" }
      ],
      [
        { path: "Claw.app/Contents/link", target: "Resources" },
        { path: "__MACOSX/Claw.app/Contents/._link" }
      ]
    ].map((files) => ({ files }))
  )("rejects unsafe application layout %# before extraction", async ({ files }) => {
    await expect(validateMacUpdateArchive(await archive(files))).rejects.toThrow()
  })

  it("rejects case-colliding entries", async () => {
    const path = await archive([
      { path: "Claw.app/Contents/Info.plist" },
      { path: "Claw.app/Contents/info.plist" }
    ])
    await expect(validateMacUpdateArchive(path)).rejects.toThrow("重复路径")
  })
})

describe("macOS update signature identity", () => {
  const hash = "a".repeat(40)
  const publisher = {
    details: "Authority=Developer ID Application: Claw",
    requirement: "publisher"
  }

  it("pins updates of a signed app to the installed designated requirement", () => {
    expect(macUpdateSignatureRequirement(publisher, `Authority=Developer ID\nCDHash=${hash}`)).toBe(
      "publisher"
    )
    expect(() =>
      macUpdateSignatureRequirement(publisher, `Signature=adhoc\nCDHash=${hash}`)
    ).toThrow("签名身份")
  })

  it("permits the exact recorded ad-hoc backup during signed migration recovery", () => {
    expect(
      macUpdateSignatureRequirement(publisher, `Signature=adhoc\nCDHash=${hash}`, hash)
    ).toBeNull()
    expect(() =>
      macUpdateSignatureRequirement(publisher, `Signature=adhoc\nCDHash=${hash}`, "b".repeat(40))
    ).toThrow("签名身份")
  })

  it("permits an ad-hoc incumbent to proceed to candidate notarization verification", () => {
    expect(
      macUpdateSignatureRequirement(
        { details: "Signature=adhoc", requirement: "old hash" },
        "Authority=Developer ID"
      )
    ).toBeNull()
  })
})

describe("macOS update readiness receipt", () => {
  it("retains the authenticated backup receipt after startup readiness", async () => {
    const appPath = join(root, "Claw.app")
    await mkdir(join(appPath, "Contents/Resources"), { recursive: true })
    vi.stubGlobal("process", { ...process, resourcesPath: join(appPath, "Contents/Resources") })
    const markerPath = join(root, "updates/macos-app-update.json")
    const receipt = {
      appPath,
      backupPath: `${appPath}.bak`,
      fromVersion: "1.0.0",
      toVersion: state.version,
      status: "pending",
      backupCdHash: "a".repeat(40)
    }
    await writeFile(markerPath, JSON.stringify(receipt))

    expect(await checkMacAppUpdateStartup()).toMatchObject({ updatedTo: state.version })
    expect(JSON.parse(await readFile(markerPath, "utf8")).status).toBe("booting")
    await markMacAppUpdateReady()
    expect(JSON.parse(await readFile(markerPath, "utf8"))).toEqual({ ...receipt, status: "ready" })
    expect(await checkMacAppUpdateStartup()).toEqual({})
  })
})

describe.skipIf(process.platform !== "darwin")("macOS full application swap scripts", () => {
  async function signedApp(path: string, version: string): Promise<void> {
    await mkdir(join(path, "Contents/MacOS"), { recursive: true })
    await copyFile("/usr/bin/true", join(path, "Contents/MacOS/Claw"))
    await writeFile(
      join(path, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.cmbdevclaw.updater-fixture</string>
<key>CFBundleExecutable</key><string>Claw</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${version}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`
    )
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", path])
  }

  function runSwap(script: string): void {
    // Keep all real file moves, signature checks and recovery traps. Simulate Launch Services.
    const executable = script.replaceAll("/usr/bin/open -n", "/usr/bin/true")
    execFileSync("/bin/bash", ["-c", executable], { timeout: 15_000 })
  }

  it("swaps a signed app, retains a signed backup and rolls back the whole bundle", async () => {
    const appPath = join(root, "Claw.app")
    const backupPath = `${appPath}.bak`
    const workPath = join(root, "stage")
    const candidatePath = join(workPath, "Claw.app")
    const markerPath = join(root, "update.json")
    await signedApp(appPath, "1.0.0")
    await signedApp(candidatePath, "1.0.1")
    const previous = await readFile(join(appPath, "Contents/Info.plist"))
    const next = await readFile(join(candidatePath, "Contents/Info.plist"))

    runSwap(
      generateMacAppSwapScript({
        appPath,
        candidatePath,
        backupPath,
        workPath,
        markerPath,
        parentPid: 2147483647,
        state: { appPath, backupPath, fromVersion: "1.0.0", toVersion: "1.0.1", status: "pending" }
      })
    )

    expect(await readFile(join(appPath, "Contents/Info.plist"))).toEqual(next)
    expect(await readFile(join(backupPath, "Contents/Info.plist"))).toEqual(previous)
    expect(JSON.parse(await readFile(markerPath, "utf8"))).toMatchObject({
      toVersion: "1.0.1",
      status: "pending"
    })
    for (const bundle of [appPath, backupPath]) {
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle])
      expect(existsSync(join(bundle, "Contents/Resources/update-marker.json"))).toBe(false)
    }
    const rollbackWork = join(root, "rollback")
    await mkdir(rollbackWork)
    runSwap(
      generateMacAppSwapScript({
        appPath,
        candidatePath: backupPath,
        backupPath: join(rollbackWork, "replaced.app"),
        workPath: rollbackWork,
        markerPath,
        parentPid: 2147483647,
        rollback: true,
        state: { appPath, backupPath, fromVersion: "1.0.1", toVersion: "1.0.0", status: "rollback" }
      })
    )
    expect(await readFile(join(appPath, "Contents/Info.plist"))).toEqual(previous)
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath])
    expect(existsSync(backupPath)).toBe(false)
    expect(JSON.parse(await readFile(markerPath, "utf8"))).toMatchObject({
      toVersion: "1.0.0",
      status: "rollback"
    })
  })

  it("restores the previous app and older backup if restart handoff fails", async () => {
    const appPath = join(root, "Claw.app")
    const backupPath = `${appPath}.bak`
    const workPath = join(root, "stage")
    const candidatePath = join(workPath, "Claw.app")
    const markerPath = join(root, "update.json")
    await signedApp(appPath, "1.0.0")
    await signedApp(backupPath, "0.9.0")
    await signedApp(candidatePath, "1.0.1")
    const priorReceipt = JSON.stringify({ status: "ready", backupCdHash: "a".repeat(40) })
    await writeFile(markerPath, priorReceipt)
    const script = generateMacAppSwapScript({
      appPath,
      candidatePath,
      backupPath,
      workPath,
      markerPath,
      parentPid: 2147483647,
      state: { appPath, backupPath, fromVersion: "1.0.0", toVersion: "1.0.1", status: "pending" }
    }).replaceAll("/usr/bin/open -n", "/usr/bin/false")
    expect(() => runSwap(script)).toThrow()
    for (const [bundle, version] of [
      [appPath, "1.0.0"],
      [backupPath, "0.9.0"]
    ]) {
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle])
      expect(await readFile(join(bundle, "Contents/Info.plist"), "utf8")).toContain(
        `<string>${version}</string>`
      )
    }
    expect(await readFile(markerPath, "utf8")).toBe(priorReceipt)
  })

  it("retains the current app and rollback source when rollback restart handoff fails", async () => {
    const appPath = join(root, "Claw.app")
    const backupPath = `${appPath}.bak`
    const workPath = join(root, "rollback")
    const markerPath = join(root, "update.json")
    await signedApp(appPath, "1.0.1")
    await signedApp(backupPath, "1.0.0")
    await mkdir(workPath)
    const priorReceipt = JSON.stringify({ status: "ready", backupCdHash: "a".repeat(40) })
    await writeFile(markerPath, priorReceipt)
    const script = generateMacAppSwapScript({
      appPath,
      candidatePath: backupPath,
      backupPath: join(workPath, "replaced.app"),
      workPath,
      markerPath,
      parentPid: 2147483647,
      rollback: true,
      state: { appPath, backupPath, fromVersion: "1.0.1", toVersion: "1.0.0", status: "rollback" }
    }).replaceAll("/usr/bin/open -n", "/usr/bin/false")

    expect(() => runSwap(script)).toThrow()

    for (const [bundle, version] of [
      [appPath, "1.0.1"],
      [backupPath, "1.0.0"]
    ]) {
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle])
      expect(await readFile(join(bundle, "Contents/Info.plist"), "utf8")).toContain(
        `<string>${version}</string>`
      )
    }
    expect(await readFile(markerPath, "utf8")).toBe(priorReceipt)
    expect(existsSync(workPath)).toBe(false)
  })
})
