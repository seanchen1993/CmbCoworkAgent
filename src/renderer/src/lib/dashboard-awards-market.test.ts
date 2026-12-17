import { expect, it, vi } from "vitest"
import { buildMarketSkillMap, normalizeMarketSkillKey } from "../components/dashboard/skill-market"
import type { MarketItem } from "../api/market"
import { buildSkillUsageData, getSkillMetricByName } from "./skill-data-service"
vi.mock("../api/market", () => ({ marketApi: {} }))
vi.mock("../components/dashboard/use-dashboard", () => ({ getDefaultRange: vi.fn() }))

it.each([
  "$Code-Review-v1.zip",
  "code-review-v1.2",
  "code-review-2.3.4-beta.tgz",
  "code-review-v3.2.1.0.md",
  "code-review"
])("joins versioned contribution keys with market details: %s", (name) => {
  const item = { name, filename: name, chinese_name: "代码评审" } as MarketItem
  expect(normalizeMarketSkillKey(name)).toBe("code-review")
  expect(buildMarketSkillMap([item]).get("code-review")).toBe(item)
})

it("keeps a numeric base name distinct when the current aggregate already merged versions", () => {
  const name = "schema-3.0-v1.0+build.7"
  const { summary } = buildSkillUsageData([{ name: "schema" }, { name }], {
    aggregations: {
      by_skill: {
        buckets: {
          schema: { doc_count: 1, unique_users: { count: { value: 1 } } },
          "schema-3.0": { doc_count: 2, unique_users: { count: { value: 2 } } }
        }
      }
    }
  })
  expect(getSkillMetricByName(summary, "schema")).toEqual({ calls: 1, users: 1 })
  expect(getSkillMetricByName(summary, name)).toEqual({ calls: 2, users: 2 })
})
it("still combines historical terms responses", () => {
  const { summary } = buildSkillUsageData([{ name: "query" }], {
    aggregations: {
      by_skill: {
        buckets: [
          { key: "query-v1", doc_count: 12, unique_users: { value: 3 } },
          { key: "query-v2", doc_count: 3, unique_users: { value: 1 } }
        ]
      }
    }
  })
  expect(getSkillMetricByName(summary, "query")).toEqual({ calls: 15, users: 3 })
})
