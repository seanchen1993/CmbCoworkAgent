import { describe, expect, it, vi } from "vitest"
import {
  FEATURE_DELIVERY_SAME_DAY_TEST_NOTE,
  featureDeliveryPhaseDates,
  type FeatureDeliveryFilters
} from "../../shared/feature-delivery"
import { PROJECT_METRIC_TEAM } from "../../shared/project-metrics"
import { buildDashboardExcelBuffer } from "./dashboard-excel-workbook"
import { makeMockFeatureDeliveryFacts } from "./feature-delivery-mock-data"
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
    approvedDate: "2026-10-30 15:00:00",
    receiveFeatureTime: "2026-11-30 18:00:00",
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
    {
      ...feature("F1", "乙室", "B1", "P2"),
      type: "技术类特性",
      receiveFeatureTime: "2026-11-30 16:00:00"
    },
    feature("F2", "甲室", "A1", "P3"),
    feature("F3", "甲室", "A1", "missing"),
    { ...feature("F4", "甲室", "A2", null), featureDevGroupName: "基础组" },
    { ...feature("F5", "甲室", "A2", "P4"), featureDevGroupName: "基础组" },
    {
      ...feature("out-of-range", "甲室", "A2", null),
      approvedDate: "2026-11-30 18:00:00",
      receiveFeatureTime: "2026-12-01 00:00:00"
    },
    {
      ...feature("missing-receive-time", "甲室", "A2", null),
      approvedDate: "2026-11-30 18:00:00",
      receiveFeatureTime: undefined
    }
  ]
  const projects = [
    {
      prjCode: "P1",
      roomName: "甲室",
      pm: "王某/1",
      createDate: "2026-11-30",
      firstStStartDate: "2026-12-02 10:00:00",
      firstStEndDate: "2026-12-02 14:00:00",
      firstUatStartDate: "2026-12-01 10:00:00",
      firstUatEndDate: "2026-12-01 11:00:00",
      firstOnlineDate: "2026-12-03"
    },
    {
      prjCode: "P2",
      roomName: "乙室",
      createDate: "2026-12-01",
      firstStStartDate: "2026-12-02 10:00:00",
      firstStEndDate: "无效日期",
      firstUatStartDate: "2026-12-01 11:00:00",
      firstUatEndDate: "2026-12-04 18:00:00"
    },
    { prjCode: "P3", roomName: "甲室", createDate: "2026-12-01" },
    {
      prjCode: "P4",
      roomName: "甲室",
      createDate: "2026-12-01",
      firstStEndDate: "2026-12-03 17:00:00",
      firstUatStartDate: "2026-12-02 10:00:00",
      firstUatEndDate: "2026-12-04 17:00:00"
    }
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
  it("renders and exports the development fixtures without querying ES", async () => {
    const query = vi.fn(async () => {
      throw new Error("开发态样例不应查询 ES")
    })
    const deps = {
      query,
      allowedRoomNames: null,
      featureIndex: "features",
      factIndex: "projects",
      mockFacts: makeMockFeatureDeliveryFacts(Date.parse("2026-12-11T12:00:00+08:00"))
    }
    const today: FeatureDeliveryFilters = {
      range: { from: "2026-12-11", to: "2026-12-11" }
    }
    const report = await fetchFeatureDelivery(today, deps, 1, 20)
    expect(new Set(report.featureTypes)).toEqual(
      new Set([
        "业务类",
        "报表类",
        "数据应用类",
        "指标类",
        "入湖类",
        "模型算法类",
        "技术类",
        "技术类特性",
        "非开发类",
        "专项类",
        "未分类"
      ])
    )
    expect(report.summary.counts).toEqual({
      待立项: 6,
      开发中: 6,
      测试中: 6,
      待上线: 6,
      已交付: 6
    })
    expect(report.rows).toHaveLength(20)
    expect((await fetchFeatureDelivery(today, deps, 2, 20)).rows).toHaveLength(10)
    expect(report.rows[0].featureCode).toBe(report.rows[1].featureCode)
    expect(report.rows[0].type).toBe(report.rows[1].type)
    expect(report.rows[0].groupCode).not.toBe(report.rows[1].groupCode)

    const options = await featureDeliveryOrgOptions(today, deps)
    expect(options.rooms).toHaveLength(3)
    expect(options.groups).toHaveLength(6)
    const group = { roomName: "测试 1 部", groupName: "示例开发组1" }
    const selected = { ...today, upperOrgLv1: [group.roomName], selectedGroups: [group] }
    expect((await fetchFeatureDelivery(selected, deps, 1, 20)).summary.total).toBe(5)
    expect((await exportFeatureDelivery(selected, deps)).map((sheet) => sheet.name)).toEqual([
      "测试 1 部概况",
      "测试 1 部明细",
      "测试 1 部-示例开发组1概况",
      "测试 1 部-示例开发组1明细",
      "口径说明"
    ])
    expect(
      (await fetchFeatureDelivery({ range: { from: "2026-12-09", to: "2026-12-09" } }, deps, 1, 20))
        .summary.total
    ).toBe(0)
    expect(query).not.toHaveBeenCalled()
  })

  it("retains cross-group rows and uses receive times with project dates outside the period", async () => {
    const deps = mockDependencies()
    const report = await fetchFeatureDelivery(filters, deps, 1, 20)
    expect(report.summary.counts).toEqual({
      待立项: 2,
      开发中: 1,
      测试中: 1,
      待上线: 1,
      已交付: 1
    })
    expect(report.rows.filter((row) => row.featureCode === "F1")).toHaveLength(2)
    expect(report.rows[0]).toMatchObject({
      state: "已交付",
      receiveFeatureTime: "2026-11-30 18:00:00",
      createDate: "2026-11-30",
      onlineDate: "2026-12-03",
      testDate: "2026-12-02 10:00:00",
      testEndDate: "2026-12-02 14:00:00",
      pendingDays: 0,
      developmentDays: 2,
      releaseDays: 1
    })
    expect(report.rows[0].testingDays).toBeCloseTo(4 / 24)
    expect(report.rows[0].issues).toContain(`测试耗时：${FEATURE_DELIVERY_SAME_DAY_TEST_NOTE}`)
    expect(report.rows.find((row) => row.prjCode === "P2")).toMatchObject({
      state: "测试中",
      receiveFeatureTime: "2026-11-30 16:00:00",
      testDate: "2026-12-02 10:00:00",
      testEndDate: "",
      releaseDays: null
    })
    const featureRequest = deps.query.mock.calls.find(([index]) => index === "features")?.[1]
    expect(featureRequest?._source).toEqual({
      includes: expect.arrayContaining(["receiveFeatureTime"])
    })
    expect(featureRequest?.sort).toEqual([
      { featureCode: "asc" },
      { featureDevGroupCode: "asc" },
      { prjCode: "asc" }
    ])
    const projectRequest = deps.query.mock.calls.find(([index]) => index === "projects")?.[1]
    expect(projectRequest?.query).toEqual({
      bool: { filter: [{ terms: { prjCode: ["P1", "P2", "P3", "P4", "missing"] } }] }
    })
    expect(projectRequest?._source).toEqual({
      includes: expect.arrayContaining(["firstStEndDate", "firstUatEndDate"])
    })
  })

  it("exports all and room scopes, or the selected room and matching group scopes", async () => {
    const deps = mockDependencies()
    const all = await exportFeatureDelivery(filters, deps)
    expect(all[0].rows.at(-1)?.slice(0, 7)).toEqual(["合计", 2, 1, 1, 1, 1, 6])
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
    expect(selected[1].header.slice(3, 6)).toEqual(["实施室", "实施组", "实施组编号"])
    expect(selected[1].header.slice(12, 19)).toEqual([
      "项目编号",
      "项目名称",
      "收到特性时间",
      "立项日期",
      "首次发起 ST/UAT 时间",
      "首次 ST/UAT 结束时间",
      "首次上线日期"
    ])
    const XLSX = await import("xlsx")
    const workbook = XLSX.read(await buildDashboardExcelBuffer(selected), { type: "buffer" })
    expect(workbook.SheetNames).toEqual(selected.map((sheet) => sheet.name))
    expect(XLSX.utils.sheet_to_json<string[]>(workbook.Sheets["甲室概况"], { header: 1 })).toContainEqual(
      ["耗时统计范围", "含进行中"]
    )
    for (const name of ["甲室概况", "甲室明细", "甲室-应用开发组概况", "甲室-应用开发组明细"]) {
      expect(XLSX.utils.sheet_to_json<string[]>(workbook.Sheets[name], { header: 1 })).toContainEqual(
        ["实施组筛选", "甲室／应用开发组"]
      )
    }
    expect(all[0].summaryRows?.some((row) => row[0] === "实施组筛选")).toBeFalsy()
    expect(selected.at(-1)?.rows.find((row) => row[0] === "日期和计数")?.[1]).toContain(
      "组内每个项目编号各计一次，无项目编号的记录另计一次"
    )
  })

  it("uses room and group together even when the room picker is set to all", async () => {
    const scoped = { ...filters, selectedGroups: [{ roomName: "乙室", groupName: "应用开发组" }] }
    const deps = mockDependencies()
    const result = await fetchFeatureDelivery(scoped, deps, 1, 20)
    expect(result.rows.map((row) => [row.roomName, row.groupName])).toEqual([
      ["乙室", "应用开发组"]
    ])
    const sheets = await exportFeatureDelivery(scoped, deps)
    for (const name of ["全部概况", "乙室概况"]) {
      expect(sheets.find((sheet) => sheet.name === name)?.summaryRows).toContainEqual([
        "实施组筛选",
        "乙室／应用开发组"
      ])
    }
  })

  it("applies type to the whole report and progress only to the detail rows and pagination", async () => {
    const deps = mockDependencies()
    const byType = { ...filters, featureTypes: ["业务类"] }
    const selected = { ...byType, detailState: "待立项" as const }
    const full = await fetchFeatureDelivery(byType, deps, 1, 20)
    const result = await fetchFeatureDelivery(selected, deps, 2, 20)

    expect(result.featureTypes).toEqual(expect.arrayContaining(["业务类", "技术类特性"]))
    expect(result.summary).toEqual(full.summary)
    expect(result.summary.counts).toEqual({
      待立项: 2,
      开发中: 1,
      测试中: 0,
      待上线: 1,
      已交付: 1
    })
    expect(result.detailTotal).toBe(2)
    expect(result.page).toBe(1)
    expect(result.rows.map((row) => row.state)).toEqual(["待立项", "待立项"])

    const sheets = await exportFeatureDelivery(selected, deps)
    expect(sheets[0].rows.at(-1)?.slice(0, 7)).toEqual(["合计", 2, 1, 0, 1, 1, 5])
    expect(sheets[0].summaryRows).not.toContainEqual(["特性进展", "待立项"])
    expect(sheets[1].summaryRows).toContainEqual(["特性进展", "待立项"])
    expect(sheets[1].rows.map((row) => row[7])).toEqual(["待立项", "待立项"])
  })

  it("searches all four identity fields before pagination and applies the same search to exported details", async () => {
    const deps = {
      ...mockDependencies(),
      mockFacts: {
        features: [
          ...Array.from({ length: 20 }, (_, index) => feature(`F${index}`, "甲室", "A1", null)),
          { ...feature("FEAT-XYZ", "甲室", "A1", "PRJ-ABC"), featureName: "客户标签检索" }
        ],
        projects: [{ prjCode: "PRJ-ABC", prjName: "客户画像项目", createDate: "2026-11-30" }]
      }
    }
    const full = await fetchFeatureDelivery(filters, deps, 1, 20)
    expect(full.rows.map((row) => row.featureCode)).not.toContain("FEAT-XYZ")

    for (const detailKeyword of ["xyz", "标签", "  abc  ", "画像"]) {
      const matched = await fetchFeatureDelivery({ ...filters, detailKeyword }, deps, 1, 20)
      expect(matched.rows.map((row) => row.featureCode)).toEqual(["FEAT-XYZ"])
      expect(matched.detailTotal).toBe(1)
      expect(matched.summary).toEqual(full.summary)
    }

    const selected = { ...filters, detailKeyword: "画像" }
    const [summary, detail] = await exportFeatureDelivery(selected, deps)
    expect(summary.rows.at(-1)?.[6]).toBe(21)
    expect(summary.summaryRows).not.toContainEqual(["搜索关键词", "画像"])
    expect(detail.summaryRows).toContainEqual(["搜索关键词", "画像"])
    expect(detail.rows.map((row) => row[0])).toEqual(["FEAT-XYZ"])

    const pending = await fetchFeatureDelivery({ ...selected, detailState: "待立项" }, deps, 1, 20)
    expect(pending.detailTotal).toBe(0)
    const cleared = await fetchFeatureDelivery({ ...selected, detailKeyword: " " }, deps, 1, 20)
    expect(cleared.detailTotal).toBe(full.detailTotal)
  })

  it("uses the union of selected types in the summary, detail and export", async () => {
    const deps = {
      ...mockDependencies(),
      mockFacts: {
        features: [
          { ...feature("F1", "甲室", "A1", null), type: "入湖类" },
          { ...feature("F2", "甲室", "A1", null), type: "非开发类" },
          { ...feature("F3", "甲室", "A1", null), type: "" }
        ],
        projects: []
      }
    }
    const selected = { ...filters, featureTypes: ["入湖类", "非开发类"] }
    const result = await fetchFeatureDelivery(selected, deps, 1, 20)

    expect(result.featureTypes).toEqual(expect.arrayContaining(["入湖类", "非开发类", "未分类"]))
    expect(result.summary.total).toBe(2)
    expect(result.detailTotal).toBe(2)
    expect(result.rows.map((row) => row.type).sort()).toEqual(["入湖类", "非开发类"])

    const [summary, detail] = await exportFeatureDelivery(selected, deps)
    expect(summary.summaryRows).toContainEqual(["特性类型", "入湖类、非开发类"])
    expect(summary.rows.at(-1)?.[6]).toBe(2)
    expect(detail.rows.map((row) => row[2]).sort()).toEqual(["入湖类", "非开发类"])

    const cleared = await fetchFeatureDelivery({ ...filters, featureTypes: [] }, deps, 1, 20)
    expect(cleared.summary.total).toBe(3)
  })

  it("filters and exports projects awaiting release using the UAT end when ST has not started", async () => {
    const deps = mockDependencies()
    const selected = { ...filters, detailState: "待上线" as const }
    const result = await fetchFeatureDelivery(selected, deps, 1, 20)
    expect(result.summary.counts.待上线).toBe(1)
    expect(result.summary.counts.测试中).toBe(1)
    expect(result.detailTotal).toBe(1)
    expect(result.rows).toMatchObject([
      {
        prjCode: "P4",
        state: "待上线",
        testDate: "2026-12-02 10:00:00",
        testEndDate: "2026-12-04 17:00:00"
      }
    ])

    const sheets = await exportFeatureDelivery(selected, deps)
    const XLSX = await import("xlsx")
    const workbook = XLSX.read(await buildDashboardExcelBuffer(sheets), { type: "buffer" })
    const summaryRows = XLSX.utils.sheet_to_json<string[]>(workbook.Sheets["全部概况"], { header: 1 })
    const summaryHeader = summaryRows.find((row) => row[0] === "特性类型")
    expect(summaryHeader?.slice(1, 6)).toEqual([
      "待立项",
      "开发中",
      "测试中",
      "待上线",
      "已交付"
    ])
    expect(summaryHeader?.slice(-8)).toEqual([
      "平均等待立项耗时",
      "等待立项耗时 P90",
      "平均开发耗时",
      "开发耗时 P90",
      "平均测试耗时",
      "测试耗时 P90",
      "平均测试完成到上线耗时",
      "测试完成到上线耗时 P90"
    ])
    const detailRows = XLSX.utils.sheet_to_json<string[]>(workbook.Sheets["全部明细"], { header: 1 })
    const headerIndex = detailRows.findIndex((row) => row[0] === "特性编号")
    expect(detailRows[headerIndex].slice(8, 12)).toEqual([
      "等待立项耗时",
      "开发耗时",
      "测试耗时",
      "测试完成到上线耗时"
    ])
    expect(detailRows.slice(headerIndex + 1).map((row) => [row[7], row[12], row[17]])).toEqual([
      ["待上线", "P4", "2026-12-04 17:00:00"]
    ])
    expect(sheets.at(-1)?.rows.find((row) => row[0] === "均值和 P90")?.[1]).toContain("进行中")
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

  it("calculates nearest-rank P90 for completed and ongoing samples from the same records", async () => {
    const { rows } = await fetchFeatureDelivery(filters, mockDependencies(), 1, 20)
    const summary = summarizeFeatureDelivery([
      { ...rows[0], pendingDays: 0 },
      { ...rows[0], pendingDays: 10 },
      { ...rows[0], pendingDays: null },
      { ...rows[0], state: "开发中", pendingDays: 100 },
      { ...rows[0], state: "待立项", pendingDays: 1 }
    ])
    expect(summary.durations.pendingDays).toEqual({ mean: 111 / 4, p90: 100, sampleCount: 4 })
    expect(summary.completedDurations.pendingDays).toEqual({
      mean: 110 / 3,
      p90: 100,
      sampleCount: 3
    })
  })

  it("leaves split durations empty if the delivered project has no end for the selected test", async () => {
    const result = await fetchFeatureDelivery(
      filters,
      {
        ...mockDependencies(),
        mockFacts: {
          features: [feature("F1", "甲室", "A1", "P1")],
          projects: [
            {
              prjCode: "P1",
              roomName: "甲室",
              createDate: "2026-12-01",
              firstStStartDate: "2026-12-02 10:00:00",
              firstUatStartDate: "2026-12-02 14:00:00",
              firstUatEndDate: "2026-12-02 16:00:00",
              firstOnlineDate: "2026-12-03"
            }
          ]
        }
      },
      1,
      20
    )
    expect(result.rows[0]).toMatchObject({ state: "已交付", testingDays: null, releaseDays: null })
    const empty = { mean: null, p90: null, sampleCount: 0 }
    expect(result.summary.durations.testingDays).toEqual(empty)
    expect(result.summary.durations.releaseDays).toEqual(empty)
    expect(result.summary.completedDurations.testingDays).toEqual(empty)
    expect(result.summary.completedDurations.releaseDays).toEqual(empty)
  })

  it("calculates ongoing phases through the same cutoff shown in the date tooltip", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-08T12:00:00+08:00"))
    try {
      const deps = mockDependencies()
      const { rows, asOf, summary } = await fetchFeatureDelivery(filters, deps, 1, 20)
      expect(asOf).toBe("2026-12-08 12:00:00")
      const pending = rows.find((row) => row.prjCode === "missing")!
      const developing = rows.find((row) => row.state === "开发中")!
      const testing = rows.find((row) => row.state === "测试中")!
      const awaitingRelease = rows.find((row) => row.state === "待上线")!
      expect(pending.pendingDays).toBe(5.75)
      expect(developing.developmentDays).toBe(5)
      expect(testing.testingDays).toBeCloseTo(4 + 2 / 24)
      expect(awaitingRelease.testingDays).toBeCloseTo(2 + 7 / 24)
      expect(awaitingRelease.releaseDays).toBeCloseTo(1 + 19 / 24)
      expect(featureDeliveryPhaseDates(awaitingRelease, "testingDays", asOf)?.end).toEqual({
        label: "首次 ST/UAT 结束时间",
        value: "2026-12-04 17:00:00"
      })
      expect(featureDeliveryPhaseDates(awaitingRelease, "releaseDays", asOf)).toEqual({
        start: { label: "首次 ST/UAT 结束时间", value: "2026-12-04 17:00:00" },
        end: { label: "统计截止时间", value: asOf }
      })
      expect(featureDeliveryPhaseDates(testing, "testingDays", asOf)?.end).toEqual({
        label: "统计截止时间",
        value: asOf
      })
      expect(featureDeliveryPhaseDates(testing, "releaseDays", asOf)).toBeNull()
      expect(featureDeliveryPhaseDates(developing, "testingDays", asOf)).toBeNull()
      expect(featureDeliveryPhaseDates(developing, "developmentDays", asOf)).toEqual({
        start: { label: "立项日期", value: "2026-12-01" },
        end: { label: "统计截止时间", value: asOf }
      })
      expect(featureDeliveryPhaseDates(rows[0], "releaseDays", asOf)?.end).toEqual({
        label: "首次上线日期",
        value: "2026-12-03"
      })
      expect(summary.durations.testingDays.p90).toBe(testing.testingDays)
      expect(summary.durations.releaseDays.p90).toBe(awaitingRelease.releaseDays)
      expect(Object.values(summary.durations).map((stats) => stats.sampleCount)).toEqual([
        6, 4, 2, 2
      ])
      expect(Object.values(summary.completedDurations).map((stats) => stats.sampleCount)).toEqual([
        4, 3, 1, 1
      ])
      expect(summary.completedDurations.testingDays.mean).toBe(awaitingRelease.testingDays)
      expect(summary.completedDurations.testingDays.p90).toBe(awaitingRelease.testingDays)
      expect(summary.completedDurations.releaseDays.p90).toBe(rows[0].releaseDays)

      clock.mockReturnValue(Date.parse("2026-12-08T16:00:00+08:00"))
      const sheets = await exportFeatureDelivery(filters, deps)
      expect(sheets[0].summaryRows).toContainEqual([
        "统计时间（北京时间）",
        "2026-12-08 16:00:00"
      ])
      const total = sheets[0].rows.find((row) => row[0] === "合计")
      expect(total?.[sheets[0].header.indexOf("平均测试耗时")]).toMatchObject({
        value: expect.closeTo((4 + 6 / 24 + 2 + 7 / 24) / 2)
      })
      expect(total?.[sheets[0].header.indexOf("测试耗时 P90")]).toMatchObject({
        value: 4 + 6 / 24
      })
      const detail = sheets[1]
      const excluded = detail.rows.find((row) => row[detail.header.indexOf("项目编号")] === "P1")
      expect(excluded?.[detail.header.indexOf("测试耗时")]).toMatchObject({ value: 4 / 24 })
      expect(excluded?.[detail.header.indexOf("数据说明")]).toContain(
        FEATURE_DELIVERY_SAME_DAY_TEST_NOTE
      )
      expect(sheets.at(-1)?.rows.find((row) => row[0] === "测试耗时")?.[1]).toContain(
        FEATURE_DELIVERY_SAME_DAY_TEST_NOTE
      )
      expect(sheets.at(-1)?.rows).toContainEqual([
        "统计时间",
        "进行中的耗时以本工作簿标注的统计时间为准，可能与页面统计时间不同。"
      ])
    } finally {
      clock.mockRestore()
    }
  })

  it("uses Beijing dates for completed UAT and keeps ongoing and cross-day samples", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-07T16:00:00+08:00"))
    try {
      const projects = [
        {
          prjCode: "P1",
          firstUatStartDate: "2026-12-06T23:00:00Z",
          firstUatEndDate: "2026-12-07T02:00:00Z"
        },
        { prjCode: "P2", firstStStartDate: "2026-12-07 10:00:00" },
        {
          prjCode: "P3",
          firstStStartDate: "2026-12-05 10:00:00",
          firstStEndDate: "2026-12-06 14:00:00"
        }
      ].map((project) => ({ roomName: "甲室", createDate: "2026-12-01", ...project }))
      const deps = {
        ...mockDependencies(),
        mockFacts: {
          features: projects.map(({ prjCode }) => feature(prjCode, "甲室", "A1", prjCode)),
          projects
        }
      }
      const { rows, summary } = await fetchFeatureDelivery(filters, deps, 1, 20)
      expect(rows.find((row) => row.prjCode === "P1")).toMatchObject({
        testDate: "2026-12-07 07:00:00",
        testEndDate: "2026-12-07 10:00:00",
        testingDays: 3 / 24,
        issues: [`测试耗时：${FEATURE_DELIVERY_SAME_DAY_TEST_NOTE}`]
      })
      expect(summary.counts).toMatchObject({ 测试中: 1, 待上线: 2 })
      expect(summary.durations.testingDays).toEqual({ mean: 0.125, p90: 0.25, sampleCount: 2 })
      expect(summary.completedDurations.testingDays).toEqual({ mean: 0, p90: 0, sampleCount: 1 })
    } finally {
      clock.mockRestore()
    }
  })

  it("sorts durations before pagination and in Excel with missing durations last", async () => {
    const query = vi.fn()
    const deps = {
      query,
      allowedRoomNames: null,
      featureIndex: "features",
      factIndex: "projects",
      mockFacts: {
        features: Array.from({ length: 21 }, (_, index) => ({
          ...feature(`F${index}`, "甲室", "A1", null),
          receiveFeatureTime: `2026-11-30 ${String(20 - index).padStart(2, "0")}:00:00`
        })),
        projects: []
      }
    }
    const sorted = { ...filters, detailSort: { phase: "pendingDays", order: "desc" } } as const
    expect((await fetchFeatureDelivery(sorted, deps, 1, 20)).rows[0].featureCode).toBe("F20")
    expect((await fetchFeatureDelivery(sorted, deps, 2, 20)).rows[0].featureCode).toBe("F0")
    expect((await exportFeatureDelivery(sorted, deps))[1].rows[0][0]).toBe("F20")

    const real = mockDependencies()
    for (const order of ["asc", "desc"] as const) {
      const page = await fetchFeatureDelivery(
        { ...filters, detailSort: { phase: "developmentDays", order } },
        real,
        1,
        20
      )
      expect(page.rows.slice(-2).map((row) => row.developmentDays)).toEqual([null, null])
    }
  })

  it("reuses all project batches when paging or filtering details in a large report", async () => {
    const implementations = Array.from({ length: 5000 }, (_, index) => {
      const code = String(index).padStart(4, "0")
      return feature(`F${code}`, "甲室", "A1", `P${code}`)
    })
    const query = vi.fn(async (index: string, body: RecordValue) => {
      if (index === "projects") {
        const { bool } = body.query as { bool: { filter: Array<{ terms: { prjCode: string[] } }> } }
        const codes = bool.filter[0].terms.prjCode
        const hits = codes.map((prjCode) => ({
          _source: { prjCode, createDate: "2026-12-01" },
          sort: [prjCode]
        }))
        return { hits: { total: { relation: "eq", value: hits.length }, hits } }
      }
      const after = body.search_after as string[] | undefined
      const hits = implementations
        .filter((row) => !after || row.featureCode > after[0])
        .slice(0, Number(body.size))
        .map((row) => ({ _source: row, sort: [row.featureCode, row.featureDevGroupCode, row.prjCode] }))
      return { hits: { total: { relation: "eq", value: implementations.length }, hits } }
    })
    const deps = { query, featureIndex: "features", factIndex: "projects", allowedRoomNames: null }
    const first = await fetchFeatureDelivery(filters, deps, 1, 20)
    expect(first.summary.counts.开发中).toBe(5000)
    expect(query).toHaveBeenCalledTimes(20)

    const second = await fetchFeatureDelivery({ ...filters, detailState: "开发中" }, deps, 2, 20)
    expect(second.rows[0].prjCode).toBe("P0020")
    expect(query).toHaveBeenCalledTimes(20)

    await fetchFeatureDelivery({ ...filters, factRefreshKey: 1 }, deps, 1, 20)
    expect(query).toHaveBeenCalledTimes(40)
  })

  it.each([
    { beforeGroup: 499, cursorProject: "P1" },
    { beforeGroup: 497, cursorProject: null }
  ])("paginates same-group projects and pending rows with cursor $cursorProject", async ({
    beforeGroup,
    cursorProject
  }) => {
    // Elasticsearch sorts missing keyword values last within the same feature and group.
    const implementations = [
      ...Array.from({ length: beforeGroup }, (_, index) =>
        feature("F1", "甲室", `G${String(index).padStart(3, "0")}`, null)
      ),
      feature("F1", "甲室", "G499", "P1"),
      feature("F1", "甲室", "G499", "P2"),
      feature("F1", "甲室", "G499", null),
      feature("F1", "甲室", "G500", null)
    ]
    const projects = [
      { prjCode: "P1", roomName: "甲室", createDate: "2026-12-01" },
      {
        prjCode: "P2",
        roomName: "甲室",
        createDate: "2026-12-01",
        firstOnlineDate: "2026-12-08"
      }
    ]
    const query = vi.fn(async (index: string, body: RecordValue) => {
      if (index === "projects") {
        const hits = projects.map((row) => ({ _source: row, sort: [row.prjCode] }))
        return { hits: { total: { relation: "eq", value: hits.length }, hits } }
      }
      const fields = (body.sort as RecordValue[]).map((entry) => Object.keys(entry)[0])
      const sortedHits = implementations.map((row) => ({
        _source: row,
        sort: fields.map((field) => row[field as keyof typeof row])
      }))
      const after = body.search_after as (string | null)[] | undefined
      const offset = after
        ? sortedHits.findLastIndex((hit) => hit.sort.every((value, i) => value === after[i])) + 1
        : 0
      return {
        hits: {
          total: { relation: "eq", value: sortedHits.length },
          hits: sortedHits.slice(offset, offset + Number(body.size))
        }
      }
    })
    const deps = { query, featureIndex: "features", factIndex: "projects", allowedRoomNames: null }
    const first = await fetchFeatureDelivery(filters, deps, 1, 100)
    const remaining = await Promise.all(
      [2, 3, 4, 5, 6].map((page) => fetchFeatureDelivery(filters, deps, page, 100))
    )
    const rows = [first, ...remaining].flatMap((page) => page.rows)
    expect(query.mock.calls[1][1].search_after).toEqual(["F1", "G499", cursorProject])
    expect(rows.map((row) => [row.groupCode, row.prjCode])).toEqual(
      implementations.map((row) => [row.featureDevGroupCode, row.prjCode ?? ""])
    )
    expect(rows.filter((row) => row.groupCode === "G499").map((row) => [row.prjCode, row.state])).toEqual([
      ["P1", "开发中"],
      ["P2", "已交付"],
      ["", "待立项"]
    ])
    expect(first.detailTotal).toBe(rows.length)
    expect(first.summary.total).toBe(rows.length)
    expect(first.summary.counts).toEqual({
      待立项: beforeGroup + 2,
      开发中: 1,
      测试中: 0,
      待上线: 0,
      已交付: 1
    })
  })
})
