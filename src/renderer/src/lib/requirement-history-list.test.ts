import { describe, expect, it } from "vitest"
import { normalizeRequirementHtmlFilePath, type RequirementRecord } from "../components/requirement/requirement-data"

import { filterRequirements } from "../components/requirement/requirement-history-filter"

describe("requirement history progress", () => {
  it("filters local PRDs by the selected system while leaving space filtering unchanged", () => {
    const records = [
      { id: "a", origin: "local", systemId: "system-a", title: "需求 A" },
      { id: "b", origin: "local", systemId: "system-b", title: "需求 B" },
      { id: "remote", origin: "space", systemId: "system-b" }
    ] as RequirementRecord[]
    const options = { currentUser: null, mineOnly: false, query: "", sourceFilter: "local" as const, systemId: "system-a" }
    expect(filterRequirements(records, options)).toEqual([records[0]])
    expect(filterRequirements(records, { ...options, systemId: null })).toEqual(records.slice(0, 2))
    expect(filterRequirements(records, { ...options, sourceFilter: "space" })).toEqual([records[2]])
  })

  it("accepts only absolute generated HTML paths", () => {
    expect(
      normalizeRequirementHtmlFilePath(
        "/workspace/requirement/.cmb-design/ds_123_design-main/index.html"
      )
    ).toBe("/workspace/requirement/.cmb-design/ds_123_design-main/index.html")
    expect(normalizeRequirementHtmlFilePath("原型设计/fr-1.html")).toBe("")
    expect(normalizeRequirementHtmlFilePath("prd/原型设计/fr-1.html")).toBe("")
    expect(normalizeRequirementHtmlFilePath("C:\\workspace\\.cmb-design\\index.html")).toBe(
      "C:/workspace/.cmb-design/index.html"
    )
  })
})
