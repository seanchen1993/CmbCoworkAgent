import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildMarketInstalledFlags,
  marketInstalledVersionStorage
} from "../components/customize/MarketPanel/MarketUpdateBadge"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("market rollout update action", () => {
  it("marks an installed older version as updateable for a visible gray release", () => {
    const values = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key)
    })

    marketInstalledVersionStorage.setVersion("skill-a", "skill", "1.0.0")
    expect(
      buildMarketInstalledFlags({ name: "skill-a", version: "1.1.0" }, "skill", true)
    ).toMatchObject({
      installed: true,
      installedVersion: "1.0.0",
      updateAvailable: true
    })
  })
})
