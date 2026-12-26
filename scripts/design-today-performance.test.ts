import { describe, it } from "vitest"
import { runDesignTodayPerformance } from "../tests/design-today-performance.spec"

describe("design today performance", () => {
  it("measures all production hot paths", async () => {
    await runDesignTodayPerformance()
  }, 300_000)
})
