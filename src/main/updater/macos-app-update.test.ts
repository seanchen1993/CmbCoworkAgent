import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { execFileSync, type ExecFileOptions } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import AdmZip from "adm-zip"
import macosCompatibility from "../../../scripts/macos-compatibility.cjs"

const state = vi.hoisted(() => ({
  version: "1.0.1",
  root: "",
  quit: vi.fn(),
  assess: vi.fn(),
  swap: vi.fn(),
  mockVerification: false
}))
vi.mock("electron", () => ({ app: { getVersion: () => state.version, quit: state.quit } }))
vi.mock("./logger", () => ({ updaterLog: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("./downloader", () => ({ getUpdatesDir: () => join(state.root, "updates") }))
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  const { promisify } = await import("node:util")
  const execute = promisify(actual.execFile)
  return {
    ...actual,
    execFile: Object.assign(actual.execFile.bind(null), {
      [promisify.custom]: (file: string, args: string[], options: ExecFileOptions) => {
        if (file === "/usr/sbin/spctl") return state.assess(file, args, options)
        if (state.mockVerification && file === "/usr/bin/codesign") {
          return Promise.resolve({
            stdout: "",
            stderr:
              args[0] === "-d"
                ? `CDHash=${"a".repeat(40)}\ndesignated => identifier "com.cmbdevclaw.updater-fixture"`
                : ""
          })
        }
        return execute(file, args, options)
      }
    }),
    spawn: (...args: Parameters<typeof actual.spawn>) =>
      state.mockVerification ? state.swap(...args) : actual.spawn(...args)
  }
})

import {
  checkMacAppUpdateStartup,
  generateMacAppSwapScript,
  getMacAppBundlePath,
  installMacAppUpdate,
  macUpdateSignatureRequirement,
  markMacAppUpdateReady,
  rollbackMacAppUpdate,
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
  vi.restoreAllMocks()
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

describe.skipIf(process.platform !== "darwin")("macOS update compatibility before swap", () => {
  const stopBeforeSwap = new Error("test intercepted the swap")
  let installed: string
  let candidate: string

  async function appBundle(
    bundle: string,
    version: string,
    minimumPlistEntries = ""
  ): Promise<void> {
    await mkdir(join(bundle, "Contents/MacOS"), { recursive: true })
    await writeFile(join(bundle, "Contents/MacOS/Claw"), "fixture", { mode: 0o755 })
    await writeFile(
      join(bundle, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.cmbdevclaw.updater-fixture</string>
<key>CFBundleExecutable</key><string>Claw</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
${minimumPlistEntries}
</dict></plist>`
    )
  }

  async function install(minimumPlistEntries = ""): Promise<void> {
    await appBundle(candidate, "1.0.2", minimumPlistEntries)
    const zip = join(root, "candidate.zip")
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--norsrc", "--keepParent", candidate, zip])
    const hash = createHash("sha256")
      .update(await readFile(zip))
      .digest("hex")
    await installMacAppUpdate(zip, "1.0.2", hash)
  }

  function mockMachOMinimum(minOS: string): void {
    macosCompatibility.readMachOSlices = vi.fn(() => [
      { arch: process.arch, minOS, dylibs: [], rpaths: [] }
    ])
  }

  const realReadMachOSlices = macosCompatibility.readMachOSlices

  beforeEach(async () => {
    installed = join(root, "Claw.app")
    candidate = join(root, "Candidate.app")
    await appBundle(installed, state.version)
    vi.stubGlobal(
      "process",
      Object.assign(Object.create(process), {
        resourcesPath: join(installed, "Contents/Resources"),
        getSystemVersion: () => "12.2.1"
      })
    )
    state.mockVerification = true
    state.assess.mockResolvedValue({
      stdout: "",
      stderr: "candidate: accepted\nsource=Notarized Developer ID\n"
    })
    state.swap.mockImplementation(() => {
      throw stopBeforeSwap
    })
    mockMachOMinimum("12.2.1")
  })

  afterEach(() => {
    state.mockVerification = false
    state.assess.mockReset()
    state.swap.mockReset()
    state.quit.mockClear()
    macosCompatibility.readMachOSlices = realReadMachOSlices
  })

  it("accepts a notarized assessment on stderr and an omitted plist minimum", async () => {
    await expect(install()).rejects.toBe(stopBeforeSwap)
    expect(state.assess).toHaveBeenCalledExactlyOnceWith(
      "/usr/sbin/spctl",
      [
        "--assess",
        "--type",
        "execute",
        "--verbose=4",
        expect.stringContaining("/payload/Candidate.app")
      ],
      expect.objectContaining({ timeout: 60_000 })
    )
    expect(state.swap).toHaveBeenCalledTimes(1)
    expect(state.quit).not.toHaveBeenCalled()
  })

  it("rejects a failed assessment even when stderr reports a notarized source", async () => {
    const failure = Object.assign(new Error("assessment rejected"), {
      code: 3,
      stderr: "source=Notarized Developer ID"
    })
    state.assess.mockRejectedValue(failure)
    await expect(install()).rejects.toBe(failure)
    expect(state.swap).not.toHaveBeenCalled()
  })

  it.each(["source=Developer ID", "source=Notarized Developer ID (override)"])(
    "rejects a successful assessment with %s",
    async (stderr) => {
      state.assess.mockResolvedValue({ stdout: "", stderr })
      await expect(install()).rejects.toThrow("已通过 Apple 公证")
      expect(state.swap).not.toHaveBeenCalled()
    }
  )

  it("rejects a malformed optional plist minimum", async () => {
    await expect(install("<key>LSMinimumSystemVersion</key><integer>12</integer>")).rejects.toThrow(
      /invalid macOS version/
    )
    expect(state.assess).not.toHaveBeenCalled()
    expect(state.swap).not.toHaveBeenCalled()
  })

  it("rejects a greater architecture-specific floor before replacing the installed app", async () => {
    const arch = process.arch === "x64" ? "x86_64" : process.arch
    const minimums = `<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>LSMinimumSystemVersionByArchitecture</key><dict><key>${arch}</key><string>13.0</string></dict>`
    await expect(install(minimums)).rejects.toThrow("macOS 13.0")
    expect(state.assess).not.toHaveBeenCalled()
    expect(state.swap).not.toHaveBeenCalled()
    expect(await readdir(root)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^\.cmbdevclaw-update-/)])
    )
    expect(await readFile(join(installed, "Contents/Info.plist"), "utf8")).toContain(state.version)
  })

  it("rejects rollback when its Mach-O floor exceeds the host version", async () => {
    await appBundle(
      `${installed}.bak`,
      "1.0.0",
      "<key>LSMinimumSystemVersion</key><string>12.0</string>"
    )
    mockMachOMinimum("12.2.2")
    await expect(rollbackMacAppUpdate()).rejects.toThrow("macOS 12.2.2")
    expect(state.assess).not.toHaveBeenCalled()
    expect(state.swap).not.toHaveBeenCalled()
    expect(existsSync(`${installed}.bak`)).toBe(true)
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
