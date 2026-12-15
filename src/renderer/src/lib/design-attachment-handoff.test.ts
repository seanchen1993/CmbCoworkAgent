import { afterEach, describe, expect, it, vi } from "vitest"
import {
  formatDesignSnapshotPrompt,
  referencedDesignSnapshots,
  removeDesignSnapshotDirectives,
  validateDesignDraft
} from "./design-attachment-handoff"

const snapshotId = "da802b90-28e1-4450-9f97-79451405f563"
const ref = {
  snapshotId,
  expiresAt: "2099-01-01T00:00:00.000Z",
  source: {
    sessionId: "canvas",
    revision: 1,
    pageId: "page",
    nodeIds: ["frame"],
    snapshotSha256: "0".repeat(64)
  }
}

afterEach(() => vi.unstubAllGlobals())

describe("design snapshot directives", () => {
  it("finds generated handoffs and preserves prose mentioning the same UUID", () => {
    const prose = `旧快照 ${snapshotId} 报错了，请调查。`
    const text = `${prose}\n\n${formatDesignSnapshotPrompt(ref, "保留表单")}`
    expect(referencedDesignSnapshots(prose)).toEqual([])
    expect(referencedDesignSnapshots(snapshotId)).toEqual([])
    expect(referencedDesignSnapshots(text)).toEqual([snapshotId])
    expect(removeDesignSnapshotDirectives(text, [snapshotId])).toBe(`${prose}\n\n\n保留表单`)
    expect(
      removeDesignSnapshotDirectives(`请基于设计快照 ${snapshotId} 保留表单`, [snapshotId])
    ).toBe("保留表单")
  })

  it("checks active, expired and mismatched-thread references before send", async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce([{ snapshotId, state: "active", ref }])
      .mockResolvedValueOnce([{ snapshotId, state: "expired", renewable: true }])
      .mockResolvedValueOnce([{ snapshotId, state: "unknown", renewable: false }])
    vi.stubGlobal("window", { api: { threads: { inspectDesignAttachments: inspect } } })
    await expect(validateDesignDraft("owner", [])).resolves.toBeUndefined()
    await expect(validateDesignDraft("owner", [snapshotId])).resolves.toBeUndefined()
    await expect(validateDesignDraft("owner", [snapshotId])).resolves.toContain("续期")
    await expect(validateDesignDraft("other", [snapshotId])).resolves.toContain(
      "当前编码会话不可用"
    )
    expect(inspect.mock.calls).toEqual([
      ["owner", [snapshotId]],
      ["owner", [snapshotId]],
      ["other", [snapshotId]]
    ])
  })
})
