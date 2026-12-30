import { describe, expect, it, vi } from "vitest"
import { installedRuntimeIntact, parsePendingUpdateChain } from "./update-chain"

describe("parsePendingUpdateChain", () => {
  const valid = {
    intermediateVersion: "1.4.5",
    targetVersion: "1.4.7",
    channel: "staging",
    minVersion: "1.4.5",
    createdAt: "2026-07-13T00:00:00.000Z"
  }

  it("accepts a complete persisted continuation", () => {
    expect(parsePendingUpdateChain(valid)).toEqual(valid)
  })

  it("rejects a continuation without minVersion", () => {
    expect(parsePendingUpdateChain({ ...valid, minVersion: "" })).toBeNull()
  })

  it("rejects malformed runtime pins", () => {
    expect(parsePendingUpdateChain({ ...valid, fileRuntimeSha256: "oops" })).toBeNull()
  })

  it("rejects an unknown channel", () => {
    expect(parsePendingUpdateChain({ ...valid, channel: "preview" })).toBeNull()
  })
})

it("checks both bundled trees before accepting the ASAR step", async () => {
  const pin = "a".repeat(64)
  const resolveRuntime = vi.fn()
  vi.doMock("../file-runtime/environment", () => ({ resolveRuntime }))
  vi.stubGlobal("__CMB_RUNTIME_SHA256__", pin)
  vi.stubGlobal("process", { ...process, resourcesPath: "resources" })
  try {
    resolveRuntime
      .mockResolvedValueOnce({ generation: pin, available: { numpy: "2" } })
      .mockResolvedValueOnce({ generation: pin, available: {} })
      .mockRejectedValueOnce(Error("missing manifest"))
    expect(await installedRuntimeIntact()).toBe(true)
    expect(await installedRuntimeIntact()).toBe(false)
    expect(await installedRuntimeIntact()).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    vi.doUnmock("../file-runtime/environment")
  }
})
