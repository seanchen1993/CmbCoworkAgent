import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("electron", () => ({ app: { getVersion: () => "1.2.3" } }))
vi.mock("../storage", () => ({ getUserInfo: () => null }))

import { selectChannelTarget, type AsarInfo, type LatestJson } from "./checker"

const macFull: AsarInfo = {
  file: "CMBDevClaw-1.2.4-macos-arm64.zip",
  sha256: "a".repeat(64),
  size: 400_000
}

const manifest: LatestJson = {
  version: "1.2.4",
  minVersion: "1.0.0",
  mandatory: false,
  releaseNotes: "Mac release",
  asar: { file: "shared.asar.gz", sha256: "shared", size: 10 },
  full: { file: "windows-full.zip", sha256: "windows", size: 20 },
  rollback: { version: "1.2.2", file: "shared-previous.asar.gz", sha256: "old" },
  platforms: { "darwin-arm64": { full: macFull } }
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
})

describe("macOS update package selection", () => {
  it("uses the complete signed bundle for a same-minor patch and excludes server ASAR rollback", () => {
    const result = selectChannelTarget(manifest, "1.2.3", null, "darwin", null, "arm64")
    expect(result).toMatchObject({
      version: "1.2.4",
      targetVersion: "1.2.4",
      updateType: "full",
      downloadFile: macFull.file,
      downloadSha256: macFull.sha256,
      downloadSize: macFull.size,
      rollback: undefined
    })
  })

  it("routes Intel clients to the Intel package", () => {
    const latest: LatestJson = {
      ...manifest,
      platforms: {
        ...manifest.platforms,
        "darwin-x64": { full: { ...macFull, file: "macos-x64.zip", arch: "x64" } }
      }
    }
    expect(selectChannelTarget(latest, "1.2.3", null, "darwin", null, "x64")).toMatchObject({
      downloadFile: "macos-x64.zip",
      updateType: "full"
    })
  })

  it("requires an explicit compatible architecture for the shared darwin entry", () => {
    const latest: LatestJson = {
      ...manifest,
      platforms: { darwin: { full: { ...macFull, arch: "arm64" } } }
    }
    expect(selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toMatchObject({
      downloadFile: macFull.file
    })
    expect(() => selectChannelTarget(latest, "1.2.3", null, "darwin", null, "x64")).toThrow(/arch/)
    latest.platforms!.darwin.full = macFull
    expect(() => selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toThrow(
      /arch/
    )
  })

  it("accepts a declared universal package in the legacy entry", () => {
    const latest: LatestJson = {
      ...manifest,
      platforms: { darwin: { full: { ...macFull, arch: "universal" } } }
    }
    expect(selectChannelTarget(latest, "1.2.3", null, "darwin", null, "x64")).toMatchObject({
      downloadFile: macFull.file
    })
  })

  it("preserves an invalid architecture-specific entry instead of falling back to legacy darwin", () => {
    const latest: LatestJson = {
      ...manifest,
      platforms: {
        "darwin-arm64": { full: { ...macFull, arch: "x64" } },
        darwin: { full: { ...macFull, arch: "arm64" } }
      }
    }
    expect(() => selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toThrow(
      /arch/
    )
  })

  it.each(["arm64", "x64", "ia32"])("never falls back to global packages for %s", (arch) => {
    expect(() =>
      selectChannelTarget(
        { ...manifest, platforms: undefined },
        "1.2.3",
        null,
        "darwin",
        null,
        arch
      )
    ).toThrow(/完整更新包/)
  })

  it.each(["app.dmg", "../app.zip", "nested/app.zip", "app.zip.cms", "a\\app.zip"])(
    "rejects a server filename that is not a direct ZIP filename, %s",
    (file) => {
      const latest: LatestJson = {
        ...manifest,
        platforms: { "darwin-arm64": { full: { ...macFull, file } } }
      }
      expect(() => selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toThrow(
        /ZIP/
      )
    }
  )

  it.each([
    { sha256: "invalid" },
    { size: 0 },
    { size: 1.5 },
    { version: "1.2.3" },
    { version: "1.2.5" }
  ])("rejects incomplete or intermediate Mac package metadata, %j", (invalid) => {
    const latest: LatestJson = {
      ...manifest,
      platforms: { "darwin-arm64": { full: { ...macFull, ...invalid } } }
    }
    expect(() => selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toThrow()
  })

  it("falls back to the stable Mac package if the gray channel has only global ASAR/full", () => {
    const latest: LatestJson = {
      ...manifest,
      staging: {
        version: "1.2.5",
        rolloutPercent: 100,
        includeAnonymous: true,
        asar: { file: "staging.asar.gz", sha256: "gray", size: 2 },
        full: { file: "windows-staging.zip", sha256: "gray", size: 2 }
      }
    }
    expect(selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toMatchObject({
      channel: "stable",
      version: "1.2.4",
      downloadFile: macFull.file
    })
  })

  it("selects the complete gray Mac package for a hit user", () => {
    const latest: LatestJson = {
      ...manifest,
      staging: {
        version: "1.2.5",
        rolloutPercent: 100,
        includeAnonymous: true,
        platforms: { "darwin-arm64": { full: { ...macFull, file: "gray-macos.zip" } } }
      }
    }
    expect(selectChannelTarget(latest, "1.2.3", null, "darwin", null, "arm64")).toMatchObject({
      channel: "staging",
      version: "1.2.5",
      updateType: "full"
    })
  })

  it("ignores a stale ASAR continuation when selecting a Mac gray cohort", () => {
    const latest: LatestJson = {
      ...manifest,
      staging: {
        version: "1.2.5",
        rolloutPercent: 0,
        platforms: { "darwin-arm64": { full: { ...macFull, file: "gray-macos.zip" } } }
      }
    }
    const result = selectChannelTarget(
      latest,
      "1.2.3",
      null,
      "darwin",
      {
        intermediateVersion: "1.2.3",
        targetVersion: "1.2.5",
        channel: "staging",
        minVersion: "1.0.0",
        createdAt: new Date().toISOString()
      },
      "arm64"
    )
    expect(result).toMatchObject({ channel: "stable", version: "1.2.4" })
  })
})
