import { describe, expect, it } from "vitest"
import {
  buildMarketRolloutExtraJson,
  MARKET_ROLLOUT_MAX_MINUTES,
  getMarketRolloutTiming,
  isMarketRolloutPublic,
  parseMarketRolloutMetadata
} from "./market-rollout"

describe("market rollout metadata", () => {
  const startedAt = "2026-01-01T00:00:00.000Z"

  it("keeps legacy gray records restricted when no timer exists", () => {
    expect(isMarketRolloutPublic(JSON.stringify({ grayUserIds: ["u1"] }), startedAt)).toBe(false)
    expect(getMarketRolloutTiming(JSON.stringify({ grayOrgs: ["org"] }), startedAt)).toMatchObject({
      status: "gray"
    })
  })

  it("promotes a timed rollout after its persisted duration", () => {
    const extra = buildMarketRolloutExtraJson({
      grayUserIds: [" u1", "u1"],
      grayOrgs: [],
      autoPromoteAfterMinutes: "60",
      startedAt
    })

    expect(parseMarketRolloutMetadata(extra)).toMatchObject({
      grayUserIds: ["u1"],
      grayAutoPromoteAfterMinutes: 60,
      grayStatus: "active"
    })
    expect(getMarketRolloutTiming(extra, "2026-01-01T00:59:59.000Z")).toMatchObject({
      status: "gray",
      remainingMs: 1_000
    })
    expect(getMarketRolloutTiming(extra, "2026-01-01T01:00:00.000Z")).toMatchObject({
      status: "public",
      remainingMs: 0
    })
  })

  it("removes gray fields when a resource is published to everyone", () => {
    const extra = buildMarketRolloutExtraJson({
      existingExtraJson: JSON.stringify({ grayUserIds: ["old"], custom: "keep" }),
      grayUserIds: [],
      grayOrgs: []
    })
    const parsed = JSON.parse(extra) as Record<string, unknown>
    expect(parsed).toEqual({ custom: "keep" })
  })

  it("clamps excessive durations and rejects invalid values", () => {
    const extra = buildMarketRolloutExtraJson({
      grayUserIds: ["u1"],
      grayOrgs: [],
      autoPromoteAfterMinutes: MARKET_ROLLOUT_MAX_MINUTES + 100,
      startedAt
    })
    expect(parseMarketRolloutMetadata(extra).grayAutoPromoteAfterMinutes).toBe(
      8_640_000_000_000_000 / 60_000
    )

    const invalid = buildMarketRolloutExtraJson({
      grayUserIds: ["u1"],
      grayOrgs: [],
      autoPromoteAfterMinutes: 0,
      startedAt
    })
    expect(parseMarketRolloutMetadata(invalid).grayAutoPromoteAfterMinutes).toBeUndefined()
  })
})
