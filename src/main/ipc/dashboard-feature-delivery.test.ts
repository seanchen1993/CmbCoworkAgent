import { describe, expect, it, vi } from "vitest"
import type { FeatureDeliveryFilters } from "../../shared/feature-delivery"
import { PROJECT_METRIC_TEAM } from "../../shared/project-metrics"
import { buildDashboardExcelBuffer } from "./dashboard-excel-workbook"
import {
  exportFeatureDelivery,
  featureDeliveryOrgOptions,
  fetchFeatureDelivery,
  summarizeFeatureDelivery
} from "./dashboard-feature-delivery"

const filters: FeatureDeliveryFilters = {
  range: { from: "2026-11-01", to: "2026-11-30" }
}
type RecordValue = Record<string, unknown>
type Clause = {
  term?: RecordValue
  terms?: Record<string, unknown[]>
  range?: Record<string, { gte: string; lt: string }>
  bool?: { filter?: Clause[]; should?: Clause[] }
  match_none?: object
}

function matches(row: RecordValue, clause: Clause): boolean {
  if (clause.match_none) return false
  if (clause.term) return Object.entries(clause.term).every(([key, value]) => row[key] === value)
  if (clause.terms)
    return Object.entries(clause.terms).every(([key, values]) => values.includes(row[key]))
  if (clause.range)
    return Object.entries(clause.range).every(
      ([key, range]) => typeof row[key] === "string" && row[key] >= range.gte && row[key] < range.lt
    )
  if (clause.bool?.should) return clause.bool.should.some((item) => matches(row, item))
  return clause.bool?.filter?.every((item) => matches(row, item)) ?? true
}

function feature(featureCode: string, room: string, groupCode: string, prjCode: string | null) {
  return {
    featureCode,
    featureName: featureCode,
    featureExecuteTeam: PROJECT_METRIC_TEAM,
    approvedDate: "2026-11-30 18:00:00",
    featureExecuteRoom: room,
    featureDevGroupName: "应用开发组",
    featureDevGroupCode: groupCode,
    type: "业务类",
    prjCode
  }
}

function mockDependencies(allowedRoomNames: string[] | null = null) {
  const implementations = [
    feature("F1", "甲室", "A1", "P1"),
    { ...feature("F1", "乙室", "B1", "P2"), type: "技术类特性" },
    feature("F2", "甲室", "A1", "P3"),
    feature("F3", "甲室", "A1", "missing"),
    { ...feature("F4", "甲室", "A2", null), featureDevGroupName: "基础组" },
    { ...feature("out-of-range", "甲室", "A2", null), approvedDate: "2026-12-01 00:00:00" }
  ]
  const projects = [
    {
      prjCode: "P1",
      roomName: "甲室",
      pm: "王某/1",
      createDate: "2026-11-30",
      firstStStartDate: "2026-12-03 14:00:00",
      firstUatStartDate: "2026-12-01 10:00:00",
      firstOnlineDate: "2026-12-01"
    },
    {
      prjCode: "P2",
      roomName: "乙室",
      createDate: "2026-12-01",
      firstStStartDate: "2026-12-02 10:00:00"
    },
    { prjCode: "P3", roomName: "甲室", createDate: "2026-12-01" }
  ]
  const query = vi.fn(async (index: string, body: RecordValue) => {
    const { bool } = body.query as { bool: { filter: Clause[] } }
    const sort = (body.sort as RecordValue[]).map((entry) => Object.keys(entry)[0])
    const source = index === "features" ? implementations : projects
    const hits = source
      .filter((row) => bool.filter.every((clause) => matches(row, clause)))
      .map((row) => ({ _source: row, sort: sort.map((key) => (row as RecordValue)[key]) }))
    return { hits: { total: { relation: "eq", value: hits.length }, hits } }
  })
  return { query, allowedRoomNames, featureIndex: "features", factIndex: "projects" }
}

describe("feature delivery", () => {
  it("retains cross-group rows and uses approval dates with project dates outside the period", async () => {
    const deps = mockDependencies()
    const report = await fetchFeatureDelivery(filters, deps, 1, 20)
    expect(report.summary.counts).toEqual({ 待立项: 2, 开发中: 1, 测试中: 1, 已交付: 1 })
    expect(report.rows.filter((row) => row.featureCode === "F1")).toHaveLength(2)
    expect(report.rows[0]).toMatchObject({
      state: "已交付",
      createDate: "2026-11-30",
      onlineDate: "2026-12-01",
      testDate: "2026-12-01 10:00:00",
      pendingDays: 0,
      developmentDays: 1,
      testingDays: 0
    })
    expect(report.summary.durations.testingDays).toEqual({ mean: 0, p90: 0 })
    expect(deps.query.mock.calls.find(([index]) => index === "features")?.[1].sort).toEqual([
      { featureCode: "asc" },
      { featureDevGroupCode: "asc" }
    ])
    expect(deps.query.mock.calls.find(([index]) => index === "projects")?.[1].query).toEqual({
      bool: { filter: [{ terms: { prjCode: ["P1", "P2", "P3", "missing"] } }] }
    })
  })

  it("exports all and room scopes, or the selected room and matching group scopes", async () => {
    const deps = mockDependencies()
    const all = await exportFeatureDelivery(filters, deps)
    expect(all[0].rows.at(-1)?.slice(0, 6)).toEqual(["合计", 2, 1, 1, 1, 5])
    expect(all.map((sheet) => sheet.name)).toEqual([
      "全部概况",
      "全部明细",
      "甲室概况",
      "甲室明细",
      "乙室概况",
      "乙室明细",
      "口径说明"
    ])
    const selected = await exportFeatureDelivery(
      {
        ...filters,
        upperOrgLv1: ["甲室"],
        selectedGroups: [{ roomName: "甲室", groupName: "应用开发组" }]
      },
      deps
    )
    expect(selected.map((sheet) => sheet.name)).toEqual([
      "甲室概况",
      "甲室明细",
      "甲室-应用开发组概况",
      "甲室-应用开发组明细",
      "口径说明"
    ])
    expect(selected[1].rows).toHaveLength(3)
    expect(selected[1].rows).toEqual(selected[3].rows)
    const XLSX = await import("xlsx")
    const workbook = XLSX.read(await buildDashboardExcelBuffer(selected), { type: "buffer" })
    expect(workbook.SheetNames).toEqual(selected.map((sheet) => sheet.name))
  })

  it("filters unauthorized room choices and includes groups with only pending features", async () => {
    const deps = mockDependencies(["甲室"])
    expect(await featureDeliveryOrgOptions(filters, deps)).toMatchObject({
      rooms: ["甲室"],
      groups: expect.arrayContaining([{ roomName: "甲室", groupName: "基础组" }])
    })
    const exports = await exportFeatureDelivery({ ...filters, upperOrgLv1: ["乙室", "甲室"] }, deps)
    expect(exports.map((sheet) => sheet.name)).not.toContain("乙室概况")
    expect(exports.map((sheet) => sheet.name)).toContain("甲室-基础组明细")
  })

  it("uses nearest-rank P90 and skips empty or in-progress samples", async () => {
    const { rows } = await fetchFeatureDelivery(filters, mockDependencies(), 1, 20)
    const summary = summarizeFeatureDelivery([
      { ...rows[0], pendingDays: 0 },
      { ...rows[0], pendingDays: 10 },
      { ...rows[0], pendingDays: null },
      { ...rows[0], state: "开发中", pendingDays: 100 }
    ])
    expect(summary.durations.pendingDays).toEqual({ mean: 5, p90: 10 })
  })

  it("continues past the ES page boundary when the feature code repeats", async () => {
    const facts = Array.from({ length: 501 }, (_, index) =>
      feature("F1", "甲室", `G${String(index).padStart(3, "0")}`, null)
    )
    const query = vi.fn(async (_index: string, body: RecordValue) => {
      const after = body.search_after as string[] | undefined
      const hits = facts
        .filter((row) => !after || row.featureDevGroupCode > after[1])
        .slice(0, Number(body.size))
        .map((row) => ({ _source: row, sort: [row.featureCode, row.featureDevGroupCode] }))
      return { hits: { total: { relation: "eq", value: facts.length }, hits } }
    })
    const result = await fetchFeatureDelivery(
      filters,
      { query, featureIndex: "features", factIndex: "projects", allowedRoomNames: null },
      26,
      20
    )
    expect(result.summary.counts.待立项).toBe(501)
    expect(result.rows.map((row) => row.groupCode)).toEqual(["G500"])
    expect(query.mock.calls[1][1].search_after).toEqual(["F1", "G499"])
  })
})
