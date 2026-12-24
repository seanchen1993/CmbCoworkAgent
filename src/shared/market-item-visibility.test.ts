import { describe, expect, it } from "vitest"
import { canCurrentUserViewMarketItem } from "./market-item-visibility"

describe("shared market visibility", () => {
  it("uses the rollout timer when evaluating a market item", () => {
    const item = {
      user_id: "owner",
      extra_json: JSON.stringify({
        grayUserIds: ["u1"],
        grayStartedAt: "2026-01-01T00:00:00.000Z",
        grayAutoPromoteAfterMinutes: 10
      })
    }

    expect(
      canCurrentUserViewMarketItem(item, "u2", ["u2"], undefined, "2026-01-01T00:09:59.000Z")
    ).toBe(false)
    expect(
      canCurrentUserViewMarketItem(item, "u2", ["u2"], undefined, "2026-01-01T00:10:00.000Z")
    ).toBe(true)
  })
})
