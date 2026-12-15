import { describe, expect, it } from "vitest"
import { DESIGN_TITLE_LIMIT, defaultImportTitle, validateDesignTitle } from "./design-title"

describe("design draft titles", () => {
  it("strips one supported extension and normalizes the archive basename", () => {
    expect(defaultImportTitle("  需求 e\u0301.fig.ZIP ")).toBe("需求 é.fig")
    expect(defaultImportTitle("设计.csv")).toBe("设计.csv")
    expect(defaultImportTitle(".fig", "Figma 设计")).toBe("Figma 设计")
    expect(validateDesignTitle(" e\u0001\u0301 ")).toBe("é")
  })

  it("truncates defaults at Unicode code point boundaries and validates custom titles", () => {
    const max = "🧪".repeat(DESIGN_TITLE_LIMIT)
    expect(defaultImportTitle(max + "多.zip")).toBe(max)
    expect(validateDesignTitle(max)).toBe(max)
    expect(() => validateDesignTitle(max + "多")).toThrow("设计稿名称")
    expect(() => validateDesignTitle("\u0001 ")).toThrow("设计稿名称")
  })
})
