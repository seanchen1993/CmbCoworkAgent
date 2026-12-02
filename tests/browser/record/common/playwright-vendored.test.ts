import { describe, expect, it } from "vitest"
import { resolvePlaywrightLocator } from "../../../../src/main/browser/record/common/playwright-codegen/projectLocatorAdapter"

describe("playwright vendored codegen", () => {
  it("formats locators through the Playwright locator adapter", () => {
    const result = resolvePlaywrightLocator({
      selector: "svg",
      tagName: "svg",
      matchCount: 6,
      nth: 3
    })

    expect(result.best.locator).toBe('page.locator("svg").nth(3)')
  })
})
