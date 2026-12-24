import { describe, expect, it } from "vitest"
import { canCurrentUserViewMarketItem, getMarketViewerIdCandidates } from "./market-visibility"

describe("market visibility with timed rollouts", () => {
  it("opens a gray listing to everyone after the configured time", () => {
    const item = {
      user_id: "owner",
      extra_json: JSON.stringify({
        grayUserIds: ["u1"],
        grayStartedAt: "2026-01-01T00:00:00.000Z",
        grayAutoPromoteAfterMinutes: 60
      })
    }

    expect(
      canCurrentUserViewMarketItem(
        item,
        "u2",
        getMarketViewerIdCandidates({ sapId: "u2" }),
        undefined,
        "2026-01-01T00:59:59.000Z"
      )
    ).toBe(false)
    expect(
      canCurrentUserViewMarketItem(
        item,
        "u2",
        getMarketViewerIdCandidates({ sapId: "u2" }),
        undefined,
        "2026-01-01T01:00:00.000Z"
      )
    ).toBe(true)
  })

  it("keeps the uploader visible while a rollout is active", () => {
    const item = {
      user_id: "u1 / Owner / Org",
      extra_json: JSON.stringify({ grayUserIds: ["u2"] })
    }
    expect(
      canCurrentUserViewMarketItem(item, "u1", getMarketViewerIdCandidates({ sapId: "u1" }))
    ).toBe(true)
  })
})
