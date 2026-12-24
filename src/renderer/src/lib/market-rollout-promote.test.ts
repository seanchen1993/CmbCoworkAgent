import { afterEach, describe, expect, it, vi } from "vitest"
import { marketApi, type MarketItem } from "../api/market"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("market rollout promotion", () => {
  it("clears targeting metadata while preserving unrelated metadata", async () => {
    const update = vi.spyOn(marketApi, "updateItem").mockResolvedValue({ success: true })
    const item: MarketItem = {
      name: "plugin-a",
      description: "description",
      category: "研发",
      version: "1.2.0",
      guidance: "guide",
      chinese_name: "插件 A",
      user_id: "u1",
      ip: "127.0.0.1",
      filename: "plugin-a.zip",
      created_at: "2026-01-01T00:00:00.000Z",
      extra_json: JSON.stringify({
        grayUserIds: ["u2"],
        grayOrgs: ["研发中心"],
        grayStartedAt: "2026-01-01T00:00:00.000Z",
        grayAutoPromoteAfterMinutes: 60,
        custom: "keep"
      })
    }

    await expect(marketApi.promoteRollout(item, "plugin")).resolves.toEqual({ success: true })
    expect(update).toHaveBeenCalledWith(
      null,
      "plugin",
      "plugin-a",
      "description",
      "研发",
      "1.2.0",
      "guide",
      "插件 A",
      "u1",
      expect.stringContaining('"custom":"keep"'),
      "127.0.0.1"
    )

    const extraJson = update.mock.calls[0]?.[9]
    const extra = JSON.parse(String(extraJson)) as Record<string, unknown>
    expect(extra.grayUserIds).toBeUndefined()
    expect(extra.grayOrgs).toBeUndefined()
    expect(extra.grayStartedAt).toBeUndefined()
    expect(extra.grayAutoPromoteAfterMinutes).toBeUndefined()
    expect(extra.custom).toBe("keep")
    expect(typeof extra.updated_at).toBe("string")
  })
})
