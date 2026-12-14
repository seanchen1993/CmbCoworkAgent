import { describe, expect, it } from "vitest"
import {
  DEFAULT_DESIGN_MARKET_CATEGORY,
  DESIGN_MARKET_CATEGORIES,
  normalizeDesignMarketCategory,
  toDisplayDesignMarketCategory
} from "./design-market"

describe("design-market category taxonomy & normalization", () => {
  it("exposes Scheme 1 categories in expected order with 中后台系统 as default", () => {
    expect(DESIGN_MARKET_CATEGORIES).toEqual([
      "中后台系统",
      "移动端应用",
      "数据可视化",
      "AI 与智能体",
      "官网与内容",
      "通用基础"
    ])
    expect(DEFAULT_DESIGN_MARKET_CATEGORY).toBe("中后台系统")
  })

  it("normalizes canonical and legacy categories while rejecting unknown, non-string, and prototype keys", () => {
    for (const category of DESIGN_MARKET_CATEGORIES) {
      expect(normalizeDesignMarketCategory(category)).toBe(category)
      expect(normalizeDesignMarketCategory(`  ${category}  `)).toBe(category)
    }

    expect(normalizeDesignMarketCategory("企业应用")).toBe("中后台系统")
    expect(normalizeDesignMarketCategory(" 移动端 ")).toBe("移动端应用")
    expect(normalizeDesignMarketCategory("数据展示")).toBe("数据可视化")
    expect(normalizeDesignMarketCategory("通用")).toBe("通用基础")

    expect(normalizeDesignMarketCategory("未知分类")).toBeNull()
    expect(normalizeDesignMarketCategory("")).toBeNull()
    expect(normalizeDesignMarketCategory("   ")).toBeNull()
    expect(normalizeDesignMarketCategory(null)).toBeNull()
    expect(normalizeDesignMarketCategory(undefined)).toBeNull()
    expect(normalizeDesignMarketCategory({ bad: true })).toBeNull()
    expect(normalizeDesignMarketCategory("toString")).toBeNull()
    expect(normalizeDesignMarketCategory("constructor")).toBeNull()
    expect(normalizeDesignMarketCategory("__proto__")).toBeNull()
  })

  it("formats canonical, legacy, unknown, and malformed category values safely for display", () => {
    expect(toDisplayDesignMarketCategory("AI 与智能体")).toBe("AI 与智能体")
    expect(toDisplayDesignMarketCategory("企业应用")).toBe("中后台系统")
    expect(toDisplayDesignMarketCategory("  自定义旧分类  ")).toBe("自定义旧分类")
    expect(toDisplayDesignMarketCategory("")).toBe("未分类")
    expect(toDisplayDesignMarketCategory("   ")).toBe("未分类")
    expect(toDisplayDesignMarketCategory(null)).toBe("未分类")
    expect(toDisplayDesignMarketCategory(undefined)).toBe("未分类")
    expect(toDisplayDesignMarketCategory({ bad: true })).toBe("未分类")
  })
})
