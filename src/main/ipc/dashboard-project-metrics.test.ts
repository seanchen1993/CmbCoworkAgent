import { beforeEach, describe, expect, it, vi } from "vitest"
import * as XLSX from "xlsx"
import {
  PROJECT_METRIC_TEAM,
  type ProjectMetricFilters,
  type ProjectMetricListOptions,
  type ProjectMetricPeriodCode
} from "../../shared/project-metrics"
import {
  PROJECT_METRIC_SAMPLE_KEYS,
  projectMetricSampleReasons
} from "../../shared/project-metric-samples"
import { projectMetricIndicatorSheets } from "./project-metric-indicator-export"
import { PROJECT_METRIC_INDICATORS } from "../../shared/project-metric-indicators"
import { buildDashboardExcelBuffer, type DashboardExcelCell } from "./dashboard-excel-workbook"
import {
  fetchPersonalEfficiencyProjectContext,
  fetchProjectMetricGroupOptions,
  fetchProjectMetricIndicatorExport,
  fetchProjectMetricOverview,
  fetchProjectMetricProjects,
  fetchProjectMetricSummary,
  fetchProjectMetricTrend,
  makeMockProjectMetricOverview,
  makeMockProjectMetricIndicatorExport,
  makeMockProjectMetricSummary,
  makeMockProjectMetricProjects,
  makeMockProjectMetricTrend,
  type ProjectMetricDependencies
} from "./dashboard-project-metrics"
import { projectMetricExportSheet } from "../../renderer/src/components/dashboard/panels/project-metric-export"

type Doc = Record<string, unknown>
function field(doc: Doc, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => (value as Doc)?.[key], doc)
}
function match(doc: Doc, clause: unknown): boolean {
  const c = clause as Doc
  if (!c) return true
  if (c.match_none) return false
  if (c.bool) {
    const b = c.bool as Doc
    const list = (v: unknown): unknown[] => (v == null ? [] : Array.isArray(v) ? v : [v])
    return (
      list(b.filter).every((x) => match(doc, x)) &&
      !list(b.must_not).some((x) => match(doc, x)) &&
      (!b.should ||
        list(b.should).filter((x) => match(doc, x)).length >= Number(b.minimum_should_match ?? 1))
    )
  }
  for (const [kind, values] of Object.entries(c))
    for (const [key, value] of Object.entries(values as Doc)) {
      const actual = field(doc, key)
      if (kind === "term" && actual !== value) return false
      if (
        kind === "terms" &&
        !(Array.isArray(actual) ? actual : [actual]).some((v) => (value as unknown[]).includes(v))
      )
        return false
      if (
        kind === "exists" &&
        (field(doc, String(value)) == null || field(doc, String(value)) === "")
      )
        return false
      if (kind === "range") {
        if (actual == null) return false
        const a = String(actual).padEnd(19, " 00:00:00")
        const v = value as Doc
        if ((v.gte && a < String(v.gte)) || (v.lt && a >= String(v.lt))) return false
      }
    }
  return true
}
const cellValue = (cell: DashboardExcelCell | undefined): number | string | undefined =>
  typeof cell === "object" ? cell.value : cell
const october: ProjectMetricFilters = { range: { from: "2026-10-01", to: "2026-10-31" } }
function project(code: string, extra: Doc = {}): Doc {
  return {
    prjCode: code,
    prjName: code,
    teamName: PROJECT_METRIC_TEAM,
    roomName: "A室",
    createDate: "2026-10-12 00:00:00",
    firstStStartDate: "2026-10-19 09:15:47",
    firstOnlineDate: "2026-10-14 00:00:00",
    approvedDate: "2026-09-29 11:00:00",
    receiveFeatureTime: "2026-10-09 17:29:27",
    devWorkHours: 217,
    notAdjustFuns: 214.72,
    bugNum: 2,
    kenanIssueCount: 0,
    featureCodes: ["F1"],
    ...extra
  }
}
function harness(code: string, id = `h-${code}`, flags: Doc = {}): Doc {
  return {
    eventName: "harness.project.snapshot",
    properties: {
      projectCode: code,
      projectId: id,
      projectFromLean: true,
      adapterName: "plugin",
      ...flags
    }
  }
}
function fixture({
  projects = [project("P1")],
  snapshots = [harness("P1")],
  monthly = [] as Doc[],
  codeError = false,
  tokenError = false,
  nameError = false,
  featureFacts = [
    {
      featureCode: "F1",
      featureName: "产品需求一",
      prjCode: "P1",
      receiveFeatureTime: "2026-10-09 17:29:27"
    }
  ] as Doc[],
  cumulativeTotals = {} as Record<string, { lines: number; input: number; output: number }>,
  periodCodes = null as ProjectMetricPeriodCode[] | null,
  chatEvents = [] as Doc[],
  chatTotals = [] as Doc[]
} = {}) {
  const queries: Array<{ index: string; body: Doc }> = []
  const query = vi.fn(async (index: string, body: Doc): Promise<unknown> => {
    queries.push({ index, body })
    const aggs = body.aggs as Doc | undefined
    if (aggs?.sessions) {
      const isBinding = JSON.stringify(body.query).includes("chat.project.binding")
      const docs = (isBinding ? chatEvents : chatTotals).filter((doc) => match(doc, body.query))
      const latest = new Map<string, Doc>()
      for (const doc of docs) {
        const root = index === "events" ? field(doc, "properties.rootThreadId") : doc.rootThreadId
        const key = JSON.stringify([doc.sapId, root])
        if (!latest.has(key) || String(latest.get(key)?.eventTime) < String(doc.eventTime))
          latest.set(key, doc)
      }
      return {
        aggregations: {
          sessions: {
            buckets: [...latest].map(([id, doc]) => {
              const [sapId, rootThreadId] = JSON.parse(id)
              return {
                key: { sapId, rootThreadId },
                latest: { hits: { hits: [{ _source: doc }] } },
                lines: { value: field(doc, "properties.adoptedLineCount") },
                input: { value: doc.totalInputTokens },
                output: { value: doc.totalOutputTokens }
              }
            })
          }
        }
      }
    }
    if (index === "events" && aggs?.projects && (aggs.projects as Doc).composite) {
      const agg = aggs.projects as { composite: { after?: { projectId: string }; size: number } }
      const filtered = snapshots
        .filter((s) => match(s, body.query))
        .sort((a, b) =>
          String(field(a, "properties.projectId")).localeCompare(
            String(field(b, "properties.projectId"))
          )
        )
      const after = agg.composite.after?.projectId
      const all = filtered.filter((s) => !after || String(field(s, "properties.projectId")) > after)
      const page = all.slice(0, agg.composite.size)
      const isTestLookup = !(aggs.projects as Doc).aggs
      return {
        aggregations: {
          projects: {
            buckets: page.map((s) => ({
              key: { projectId: field(s, "properties.projectId") },
              ...(isTestLookup ? {} : { snapshot: { hits: { hits: [{ _source: s }] } } })
            })),
            ...(all.length > page.length
              ? { after_key: { projectId: field(page[page.length - 1], "properties.projectId") } }
              : {})
          }
        }
      }
    }
    if (index === "traces" && aggs?.rooms) return { aggregations: { rooms: { buckets: [] } } }
    if (index === "events" || index === "traces") {
      if ((index === "events" && codeError) || (index === "traces" && tokenError))
        throw new Error("遥测服务失败")
      const filters = (
        body.query as { bool: { filter: Array<{ terms?: Record<string, string[]> }> } }
      ).bool.filter
      const ids = Object.values(filters[0].terms ?? {})[0] ?? []
      const buckets = Object.entries(cumulativeTotals)
        .filter(([id]) => ids.includes(id))
        .map(([id, values]) => ({
          key: id,
          lines: { value: values.lines },
          input: { value: values.input },
          output: { value: values.output }
        }))
      return { aggregations: { projects: { buckets, sum_other_doc_count: 0 } } }
    }
    if (index === "features" && nameError) throw new Error("名称查询失败")
    const documents = index === "projects" ? projects : index === "monthly" ? monthly : featureFacts
    const filtered = documents
      .filter((p) => match(p, body.query))
      .sort((a, b) =>
        String(a.prjCode ?? a.featureCode).localeCompare(String(b.prjCode ?? b.featureCode))
      )
    const cursor = (body.search_after as string[] | undefined)?.[0]
    const all = filtered.filter((p) => !cursor || String(p.prjCode ?? p.featureCode) > cursor)
    const page = all.slice(0, Number(body.size))
    return {
      hits: {
        total: { value: filtered.length, relation: "eq" },
        hits: page.map((p) => ({ _source: p, sort: [p.prjCode ?? p.featureCode] }))
      }
    }
  })
  const codeStats = vi.fn(async () => ({
    pushedAdoptedLines: 100,
    pushedEffectiveGeneratedLines: 200,
    pushedAdoptionRate: 0.5
  }))
  const codeEvidence = vi.fn(
    async (_range: ProjectMetricFilters["range"], ids: string[]) =>
      periodCodes ??
      (ids.length
        ? [
            {
              harnessProjectId: ids[0],
              roomName: "A室",
              pushedAdoptedLines: 100,
              pushedEffectiveGeneratedLines: 200
            }
          ]
        : [])
  )
  const deps: ProjectMetricDependencies = {
    query,
    codeStats,
    codeEvidence,
    eventIndex: "events",
    traceIndex: "traces",
    factIndex: "projects",
    featureIndex: "features",
    monthlyIndex: "monthly",
    allowedRoomNames: null
  }
  return { deps, queries, query, codeStats, codeEvidence }
}
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {})
})

describe("普通对话的精益项目归属", () => {
  it("合并同项目的代码和 Token，识别零代码项目，改绑和解绑后按最新绑定计算", async () => {
    const binding = (rootThreadId: string, projectCode: string | null, day: number) => ({
      sapId: "8001",
      eventName: "chat.project.binding",
      eventTime: `2026-10-${day} 00:00:00`,
      properties: {
        rootThreadId,
        generationMode: "chat",
        projectCode,
        projectFromLean: projectCode !== null
      }
    })
    const chatEvents = [
      binding("chat1", "P1", 10),
      binding("zero-code", "P3", 10),
      binding("unbound", "P4", 10),
      binding("unbound", null, 11)
    ]
    const chatTotals = [
      {
        sapId: "8001",
        eventName: "code_adopt",
        properties: {
          rootThreadId: "chat1",
          projectCode: "P1",
          pushed: true,
          adoptedLineCount: 40,
          generatedLineCount: 50,
          effectiveGeneratedLineCount: 50
        }
      },
      { sapId: "8001", rootThreadId: "chat1", totalInputTokens: 400, totalOutputTokens: 40 },
      { sapId: "8002", rootThreadId: "chat1", totalInputTokens: 999, totalOutputTokens: 999 }
    ]
    const makeFixture = () =>
      fixture({
        projects: ["P1", "P2", "P3", "P4"].map((code) => project(code)),
        cumulativeTotals: { "h-P1": { lines: 60, input: 600, output: 60 } },
        chatEvents,
        chatTotals,
        periodCodes: [
          {
            harnessProjectId: "h-P1",
            roomName: "A室",
            pushedAdoptedLines: 60,
            pushedEffectiveGeneratedLines: 100
          },
          {
            harnessProjectId: "",
            prjCode: "P1",
            roomName: "A室",
            pushedAdoptedLines: 40,
            pushedEffectiveGeneratedLines: 50
          }
        ]
      })
    const f = makeFixture()
    const [list] = await Promise.all([
      fetchProjectMetricProjects(october, {}, f.deps),
      fetchProjectMetricOverview(october, f.deps)
    ])
    const byCode = new Map(list.items.map((item) => [item.prjCode, item]))
    expect(byCode.get("P1")).toMatchObject({
      developmentMode: "devclaw",
      pushedAdoptedLines: 100,
      totalInputTokens: 1000
    })
    expect(byCode.get("P3")).toMatchObject({
      developmentMode: "devclaw",
      pushedAdoptedLines: 0
    })
    expect(byCode.get("P4")).toMatchObject({
      developmentMode: "non_devclaw",
      pushedAdoptedLines: null
    })
    expect(byCode.get("P1")?.devclawSources).toEqual(["devclaw_project", "devclaw_chat"])
    expect(byCode.get("P3")?.devclawSources).toEqual(["devclaw_chat"])
    expect(byCode.get("P4")?.devclawSources).toEqual([])
    expect(
      f.queries.filter(({ body }) => JSON.stringify(body.query).includes("chat.project.binding"))
    ).toHaveLength(2) // Both requests share one candidate page and one latest-state page.
    expect((f.codeStats.mock.calls[0] as unknown[])[4]).toEqual([
      { sapId: "8001", rootThreadId: "chat1", prjCode: "P1" },
      { sapId: "8001", rootThreadId: "zero-code", prjCode: "P3" }
    ])

    const [projectMode, chatMode, regular, intelligent] = await Promise.all(
      (["devclaw_project", "devclaw_chat", "non_devclaw", "devclaw"] as const).map(
        (developmentMode) =>
          fetchProjectMetricProjects(october, { exportAll: true, developmentMode }, f.deps)
      )
    )
    expect(projectMode.items.map(({ prjCode }) => prjCode)).toEqual(["P1"])
    expect(chatMode.items.map(({ prjCode }) => prjCode)).toEqual(["P1", "P3"])
    expect(regular.items.map(({ prjCode }) => prjCode)).toEqual(["P2", "P4"])
    expect(intelligent.items.map(({ prjCode }) => prjCode)).toEqual(["P1", "P3"])
    expect(chatMode.items[0].pushedAdoptedLines).toBe(100)
    const exported = projectMetricExportSheet(chatMode.items)
    expect(exported.header[2]).toBe("开发方式")
    expect(exported.rows.map((row) => row[2])).toEqual([
      "项目模式\n对话模式",
      "对话模式"
    ])
    expect(projectMetricExportSheet(regular.items).rows[0][2]).toBe("非智能化项目")

    const workbook = await fetchProjectMetricIndicatorExport(october, f.deps)
    expect(workbook.evidence.code).toEqual([
      expect.objectContaining({
        prjCode: "P1",
        pushedAdoptedLines: 100,
        pushedEffectiveGeneratedLines: 150
      })
    ])

    chatEvents.push(binding("chat1", "P2", 12))
    const updated = await fetchProjectMetricProjects(october, {}, makeFixture().deps)
    const moved = new Map(updated.items.map((item) => [item.prjCode, item]))
    expect(moved.get("P1")).toMatchObject({ pushedAdoptedLines: 60, totalInputTokens: 600 })
    expect(moved.get("P2")).toMatchObject({
      developmentMode: "devclaw",
      pushedAdoptedLines: 40,
      totalInputTokens: 400
    })
  })
})

describe("研发效能统一项目口径", () => {
  it("全部项目按合并样本重算汇总和分位数，点击同一指标可看到相同的项目", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", { featureCodes: ["F1"], notAdjustFuns: 150, devWorkHours: 152.25 }),
        project("P2", { featureCodes: ["F1", "F2"], notAdjustFuns: 20, devWorkHours: 304.5 }),
        project("P3", { featureCodes: ["F2"], notAdjustFuns: 70, devWorkHours: 152.25 })
      ],
      cumulativeTotals: { "h-P1": { lines: 100, input: 500, output: 100 } }
    })
    const { allProjects, groups } = await fetchProjectMetricSummary(october, deps)
    expect(
      groups.map(({ projectCount, functionPointsPerPersonMonth }) => [
        projectCount,
        functionPointsPerPersonMonth
      ])
    ).toEqual([
      [1, 150],
      [2, 30]
    ])
    expect(allProjects).toMatchObject({
      developmentMode: "all",
      projectCount: 3,
      functionPointsPerPersonMonth: 60,
      throughputFeatureCount: 2,
      featuresPerPersonMonth: 0.5,
      avgInputTokens: 500,
      samples: { productivity: 3, throughput: 3, token: 1 }
    })
    expect(allProjects.percentiles?.functionPointsPerPersonMonth).toEqual({
      sampleCount: 3,
      values: { 50: 70, 80: 118, 90: 134 }
    })

    const percentileDetails = await fetchProjectMetricProjects(
      october,
      {
        developmentMode: "all",
        metricSample: "productivity",
        percentileMetric: "functionPointsPerPersonMonth"
      },
      deps
    )
    expect(percentileDetails.total).toBe(
      allProjects.percentiles?.functionPointsPerPersonMonth?.sampleCount
    )
    expect(percentileDetails.items.map(({ prjCode }) => prjCode).sort()).toEqual(["P1", "P2", "P3"])
    const tokenDetails = await fetchProjectMetricProjects(
      october,
      { developmentMode: "all", metricSample: "token" },
      deps
    )
    expect(tokenDetails.total).toBe(allProjects.samples.token)
    expect(tokenDetails.items.map(({ prjCode }) => prjCode)).toEqual(["P1"])
  })

  it("按任一关联特性类型筛选两类项目，汇总、趋势、明细和导出按项目去重", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", { featureCodes: ["F1", "F2"], phaseStatus: "上线完成" }),
        project("P2", { featureCodes: ["F2"], phaseStatus: "开发中" }),
        project("P3", { featureCodes: ["F3"], phaseStatus: "上线完成" }),
        project("P4", { featureCodes: ["F4"], phaseStatus: "上线完成" }),
        project("P5", { featureCodes: ["F5"], phaseStatus: "上线完成" })
      ],
      featureFacts: [
        { featureCode: "F1", type: "报表类", receiveFeatureTime: "2026-07-01 00:00:00" },
        { featureCode: "F2", type: "技术类" },
        { featureCode: "F3", type: "业务类" },
        { featureCode: "F5", type: "" }
      ]
    })
    const filters = { ...october, featureTypes: ["报表类", "技术类"] }
    const summary = await fetchProjectMetricSummary(filters, deps)
    expect(new Set(summary.featureTypeOptions)).toEqual(
      new Set(["报表类", "技术类", "业务类", "未分类"])
    )
    expect(summary.groups.map(({ projectCount }) => projectCount)).toEqual([1, 1])
    expect(summary.allProjects.projectCount).toBe(2)
    expect(summary.groups[0].throughputFeatureCount).toBe(2)

    const projects = await fetchProjectMetricProjects(filters, { exportAll: true }, deps)
    expect(projects.items.map(({ prjCode }) => prjCode).sort()).toEqual(["P1", "P2"])
    const byPhase = await fetchProjectMetricProjects(
      { ...filters, phaseStatuses: ["开发中"] },
      {},
      deps
    )
    expect(byPhase.items.map(({ prjCode }) => prjCode)).toEqual(["P2"])
    const unclassified = await fetchProjectMetricProjects(
      { ...october, featureTypes: ["未分类"] },
      {},
      deps
    )
    expect(unclassified.items.map(({ prjCode }) => prjCode)).toEqual(["P5"])

    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-16T00:00:00Z"))
    try {
      const trend = await fetchProjectMetricTrend({ featureTypes: filters.featureTypes }, deps)
      const month = trend.months.find(({ month }) => month === "2026-10")
      expect(month?.groups.map(({ projectCount }) => projectCount)).toEqual([1, 1])
    } finally {
      now.mockRestore()
    }

    const overview = await fetchProjectMetricOverview(october, deps)
    const exported = await fetchProjectMetricIndicatorExport(filters, deps)
    expect(exported.team?.overview.features).toEqual(overview.features)
    expect(exported.team?.summary.groups).toEqual(summary.groups)
    const sheets = projectMetricIndicatorSheets(exported, filters)
    const workbook = XLSX.read(await buildDashboardExcelBuffer(sheets), { type: "buffer" })
    expect(
      workbookTable(workbook, "项目依据", "项目编号").rows.map((row) => row["项目编号"])
    ).toEqual(["P1", "P2"])
    expect(sheets.find((sheet) => sheet.name === "项目依据")?.summaryRows).toContainEqual([
      "特性类型",
      "报表类、技术类"
    ])
  })

  it("特性查询失败时仍可查看未按类型筛选的指标，已选类型时报告错误", async () => {
    const { deps } = fixture({ nameError: true })
    const summary = await fetchProjectMetricSummary(october, deps)
    expect(summary.groups[0].projectCount).toBe(1)
    expect(summary.featureTypeOptions).toEqual([])
    expect(summary.warnings).toContain("特性类型暂不可用：名称查询失败")
    const filters = { ...october, featureTypes: ["报表类"] }
    await expect(fetchProjectMetricSummary(filters, deps)).rejects.toThrow("名称查询失败")
    await expect(fetchProjectMetricProjects(filters, {}, deps)).rejects.toThrow("名称查询失败")
  })

  it("多特性项目工时只加一次；汇总分子分母，保留原有缺陷、类别和累计遥测指标", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", {
          featureCodes: ["F1", "F1", "F2"],
          kenanIssueCount: 3,
          kenanIssueCategoryCount: [{ category: "安全", count: 2 }]
        }),
        project("P2", { devWorkHours: 152.25, notAdjustFuns: 100 })
      ],
      snapshots: [harness("P1"), harness("P2")]
    })
    const { groups } = await fetchProjectMetricSummary(october, deps)
    expect(groups[0]).toMatchObject({
      projectCount: 2,
      productivityWorkHours: 369.25,
      productivityFunctionPoints: 314.72,
      throughputFeatureCount: 2,
      throughputWorkHours: 369.25,
      avgBugCount: 2,
      avgKenanIssueCount: 1.5,
      kenanIssueCategories: [{ category: "安全", count: 2 }],
      avgInputTokens: 0,
      avgPushedAdoptedLines: 0
    })
    expect(groups[0].functionPointsPerPersonMonth).toBeCloseTo((314.72 * 152.25) / 369.25)
    expect(groups[0].featuresPerPersonMonth).toBeCloseTo((2 * 152.25) / 369.25)
  })
  it("ST优先不比较早晚；开发完成和耗时终点一致；上线吞吐独立选样本", async () => {
    const { deps, queries } = fixture({
      projects: [project("P1", { firstUatStartDate: "2026-10-14 11:33:19" })]
    })
    const filters = { range: { from: "2026-10-14", to: "2026-10-18" } }
    const summary = await fetchProjectMetricSummary(filters, deps)
    expect(summary.groups[0].projectCount).toBe(0)
    expect(summary.groups[0].throughputFeatureCount).toBe(1)
    const detail = await fetchProjectMetricProjects(october, {}, deps)
    expect(detail.items[0]).toMatchObject({
      approvalDevelopmentDays: expect.any(Number),
      features: [{ featureCode: "F1", featureName: "产品需求一" }]
    })
    const { projectWorkingDays } = await import("../../shared/project-metric-calendar")
    expect(detail.items[0].approvalDevelopmentDays).toBe(
      projectWorkingDays("2026-10-09 17:29:27", "2026-10-19 09:15:47")
    )
    expect(JSON.stringify(queries.find((q) => q.index === "projects")?.body.query)).toContain(
      '"must_not":[{"exists":{"field":"firstStStartDate"}}]'
    )
  })
  it("趋势复用相同样本规则，吞吐按上线月份，其他指标按开发完成月份", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-16T00:00:00Z"))
    try {
      const { deps } = fixture({
        projects: [
          project("P1", {
            firstStStartDate: "2026-10-19 09:15:47",
            firstOnlineDate: "2026-09-14 00:00:00",
            featureCodes: ["F1", "F2"]
          }),
          project("P2", {
            firstStStartDate: "2026-09-19 09:15:47",
            firstOnlineDate: "2026-10-14 00:00:00",
            featureCodes: ["F3"]
          })
        ],
        snapshots: [harness("P1"), harness("P2")]
      })
      const trend = await fetchProjectMetricTrend({}, deps)
      expect(trend.months).toHaveLength(6)
      const october = trend.months.find((m) => m.month === "2026-10")?.groups[0]
      expect(october).toMatchObject({
        projectCount: 1,
        throughputFeatureCount: 1,
        productivityFunctionPoints: 214.72,
        throughputWorkHours: 217
      })
      const september = trend.months.find((m) => m.month === "2026-09")?.groups[0]
      expect(september).toMatchObject({ projectCount: 1, throughputFeatureCount: 2 })
    } finally {
      now.mockRestore()
    }
  })
  it("ST缺失回退UAT，既不要求上线也不把缺工时补零", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", {
          firstStStartDate: null,
          firstUatStartDate: "2026-10-14 11:33:19",
          firstOnlineDate: null
        }),
        project("P2", { devWorkHours: null }),
        project("P3", { devWorkHours: 0, notAdjustFuns: 0 })
      ],
      snapshots: [harness("P1"), harness("P2"), harness("P3")]
    })
    const result = await fetchProjectMetricSummary(october, deps)
    expect(result.groups[0]).toMatchObject({
      projectCount: 3,
      productivityWorkHours: 217,
      samples: { productivity: 2, throughput: 1 }
    })
    const detail = await fetchProjectMetricProjects(october, {}, deps)
    expect(detail.items.find((p) => p.prjCode === "P2")?.devWorkHours).toBeNull()
    expect(detail.items.find((p) => p.prjCode === "P3")?.devWorkHours).toBe(0)
  })
  it("两个测试标记均排除；同企业项目正常关联仍有效，报工不跨组重复", async () => {
    const { deps, codeStats } = fixture({
      projects: [project("P1"), project("P2"), project("P3")],
      snapshots: [
        harness("P1", "bad-1", { isTestProject: true }),
        harness("P2", "bad-2", { manuallyMarkedTestProject: true }),
        harness("P2", "good-2"),
        harness("P3", "not-lean", { projectFromLean: false })
      ]
    })
    const result = await fetchProjectMetricSummary(october, deps)
    expect(result.groups.map((g) => g.projectCount)).toEqual([1, 2])
    expect(result.groups.map((g) => g.throughputFeatureCount)).toEqual([1, 1])
    expect(result.groups.map((g) => g.throughputWorkHours)).toEqual([217, 434])
    await fetchProjectMetricOverview(october, deps)
    expect(codeStats).toHaveBeenCalledWith(october.range, null, ["good-2"], undefined)
  })
  it("常规侧不受插件和Token区间影响，单指标缺失不删除其他有效样本", async () => {
    const { deps } = fixture({
      projects: [project("P1"), project("P2", { notAdjustFuns: null, bugNum: 0 })]
    })
    const result = await fetchProjectMetricSummary(
      { ...october, adapterName: "other", tokenConsumptionMin: 1 },
      deps
    )
    expect(result.groups[0].projectCount).toBe(0)
    expect(result.groups[1]).toMatchObject({
      projectCount: 1,
      avgBugCount: 0,
      avgFuncPointCount: null
    })
    await expect(
      fetchProjectMetricProjects(
        { ...october, adapterName: "plugin" },
        { developmentMode: "non_devclaw" },
        deps
      )
    ).rejects.toThrow("常规项目")
  })
  it("名称失败仍返回编号；遥测失败不伪装零，Token筛选遇失败明确报错", async () => {
    const { deps } = fixture({ codeError: true, tokenError: true, nameError: true })
    const result = await fetchProjectMetricProjects(october, {}, deps)
    expect(result.items[0]).toMatchObject({
      pushedAdoptedLines: null,
      totalInputTokens: null,
      features: [{ featureCode: "F1", featureName: null }],
      bugNum: 2
    })
    expect(result.warnings.join(" ")).toContain("名称暂不可用")
    await expect(
      fetchProjectMetricSummary({ ...october, tokenConsumptionMin: 1 }, deps)
    ).rejects.toThrow("遥测服务失败")
  })
  it("复用快照关联时仍重新排除最新测试标记", async () => {
    const snapshots = [harness("P1")]
    const { deps } = fixture({ snapshots })
    expect((await fetchProjectMetricSummary(october, deps)).groups[0].projectCount).toBe(1)
    ;(snapshots[0].properties as Doc).manuallyMarkedTestProject = true
    expect(
      (await fetchProjectMetricSummary(october, deps)).groups.map((g) => g.projectCount)
    ).toEqual([0, 1])
  })
  it("mapping 不完整时不把缺少可查询关联误判成非智能化", async () => {
    const { deps } = fixture()
    deps.validateFactFields = async () => {
      throw new Error("featureCodes 未建立索引")
    }
    await expect(fetchProjectMetricSummary(october, deps)).rejects.toThrow("未建立索引")
    const result = await fetchProjectMetricOverview(october, deps)
    expect(result.features).toBeNull()
    expect(result.featureError).toContain("未建立索引")
    expect(result.code?.pushedAdoptionRate).toBe(0.5)
  })
  it("按室强制收敛权限，固定团队，不自动补取保留期前项目", async () => {
    const { deps } = fixture({
      projects: [
        project("P1"),
        project("P2", { roomName: "B室" }),
        project("OLD", { createDate: "2026-05-01 00:00:00" }),
        project("OTHER", { teamName: "其他团队" })
      ]
    })
    deps.allowedRoomNames = ["A室"]
    expect(
      (await fetchProjectMetricProjects({ ...october, upperOrgLv1: ["B室"] }, {}, deps)).total
    ).toBe(0)
    expect((await fetchProjectMetricProjects(october, {}, deps)).total).toBe(1)
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    expect(data.team).toBeNull()
    expect(data.rooms.map((room) => room.roomName)).toEqual(["A室"])
    expect(data.evidence.projects.map(({ project }) => project.prjCode)).toEqual(["P1"])
    await expect(
      fetchProjectMetricIndicatorExport({ ...october, upperOrgLv1: ["B室"] }, deps)
    ).rejects.toThrow("没有可导出的室或组")
  })
})

describe("研发效能组筛选", () => {
  it("仅聚合室和组，周日期前后各扩展15天，按月不扩展，沿用项目日期口径和室权限", async () => {
    const query = vi.fn<ProjectMetricDependencies["query"]>()
      .mockResolvedValueOnce({
        aggregations: { groups: { buckets: [{ key: { room: "A室", group: " 一组 " } }],
          after_key: { room: "A室", group: " 一组 " } } }
      })
      .mockResolvedValueOnce({ aggregations: { groups: { buckets: [{ key: { room: "A室", group: "二组" } }] } } })
      .mockResolvedValueOnce({ aggregations: { groups: { buckets: [] } } })
    const deps = { ...fixture().deps, query, allowedRoomNames: ["A室"],
      factGroupField: async () => "groupName.keyword" }
    const options = {
      range: { from: "2026-11-09", to: "2026-11-15" },
      upperOrgLv1: ["A室", "B室"],
      dateBasis: "created" as const,
      granularity: "week" as const
    }
    expect(await fetchProjectMetricGroupOptions(options, deps)).toEqual([
      { roomName: "A室", groupName: "二组" }, { roomName: "A室", groupName: " 一组 " }
    ])
    const firstQuery = JSON.stringify(query.mock.calls[0][1])
    expect(firstQuery).toContain('"gte":"2026-10-25 00:00:00","lt":"2026-12-01 00:00:00"')
    expect(firstQuery).toContain('"terms":{"roomName":["A室"]}')
    expect(firstQuery).toContain('"field":"groupName.keyword"')
    expect(query.mock.calls[0][1]).toMatchObject({ size: 0, track_total_hits: false })
    expect(JSON.stringify(query.mock.calls[1][1])).toContain('"after":{"room":"A室","group":" 一组 "}')
    await fetchProjectMetricGroupOptions({ ...options, range: october.range, granularity: "month",
      dateBasis: "developmentCompleted" }, deps)
    const monthQuery = JSON.stringify(query.mock.calls[2][1])
    expect(monthQuery).toContain('"firstStStartDate":{"gte":"2026-10-01 00:00:00","lt":"2026-11-01 00:00:00"}')
    expect(monthQuery).toContain('"firstUatStartDate"')
  })

  it("选组按室组配对；跨组关联只用于智能化分类，整室导出保留只有代码数据的组", async () => {
    const { deps, codeEvidence, codeStats } = fixture({
      projects: [
        project("P1", { groupName: "一组" }),
        project("P2", { groupName: "二组", roomName: "B室" }),
        project("P3", { groupName: "一组", roomName: "B室", featureCodes: [] })
      ],
      snapshots: [harness("P2")],
      periodCodes: [
        { harnessProjectId: "h-P2", roomName: "A室", groupName: "三组", pushedAdoptedLines: 40, pushedEffectiveGeneratedLines: 50 },
        { harnessProjectId: "h-P2", roomName: "A室", groupName: "四组", hasPushedCode: false, pushedAdoptedLines: 0, pushedEffectiveGeneratedLines: 0 },
        { harnessProjectId: "h-P2", roomName: "B室", groupName: "一组", pushedAdoptedLines: 80, pushedEffectiveGeneratedLines: 100 }
      ]
    })
    const selectedGroups = [
      { roomName: "A室", groupName: "一组" }, { roomName: "B室", groupName: "二组" }
    ]
    const filters = { ...october, upperOrgLv1: ["A室", "B室"], selectedGroups }
    expect((await fetchProjectMetricProjects(filters, {}, deps)).items.map((p) => p.prjCode).sort())
      .toEqual(["P1", "P2"])
    expect(
      (await fetchProjectMetricProjects({ ...october }, { departmentKeyword: "二组" }, deps)).items.map(
        (p) => p.prjCode
      )
    ).toEqual(["P2"])
    await expect(
      fetchProjectMetricIndicatorExport(
        { ...october, selectedGroups: [{ roomName: "__unclassified__", groupName: "一组" }] },
        deps
      )
    ).rejects.toThrow("组筛选无效")
    const groupFilters = { ...filters, upperOrgLv1: ["A室"], selectedGroups: [selectedGroups[0]] }
    const overview = await fetchProjectMetricOverview(groupFilters, deps)
    expect(codeStats).toHaveBeenCalledWith(october.range, ["A室"], ["h-P2"], [selectedGroups[0]])
    expect(overview.monthly).toBeNull()
    expect(overview.features).toEqual({ total: 1, intelligent: 1, rate: 1 })

    const selected = await fetchProjectMetricIndicatorExport(groupFilters, deps)
    expect(selected.team).toBeNull()
    expect(selected.rooms).toEqual([])
    expect(selected.groups?.[0].overview.features).toEqual(overview.features)
    expect(selected.evidence.projects.map((p) => p.project.prjCode)).toEqual(["P1"])
    expect(selected.evidence.features[0]).toMatchObject({
      intelligent: true,
      projects: [{ prjCode: "P1", receiveFeatureTime: "2026-10-09 17:29:27" }]
    })
    expect(projectMetricIndicatorSheets(selected, groupFilters).map((sheet) => sheet.name))
      .toEqual(["组级指标", "项目依据", "特性依据", "代码入库依据"])

    const roomFilters = { ...october, upperOrgLv1: ["A室"] }
    const room = await fetchProjectMetricIndicatorExport(roomFilters, deps)
    expect(codeEvidence).toHaveBeenCalledWith(october.range, ["h-P2"], ["A室"], [])
    expect(room.groups?.map((group) => group.groupName)).toEqual(expect.arrayContaining(["一组", "三组", "四组"]))
    expect(room.groups?.find((group) => group.groupName === "四组")?.overview.code?.pushedAdoptionRate).toBeNull()
    expect(room.evidence.code).toHaveLength(1)
    expect(room.groups?.find((group) => group.groupName === "三组")?.overview.code?.pushedAdoptionRate).toBe(0.8)
    expect(room.evidence.code[0]).toMatchObject({ prjName: null, projectRoomName: null })
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(room, roomFilters)), { type: "buffer" }
    )
    const groups = workbookTable(workbook, "组级指标", "室").rows
    expect(groups.find((row) => row["组"] === "三组" && row["指标"] === "AI代码入库率"))
      .toMatchObject({ 室: "A室", 结果: 80, 分子: 40, 分母: 50 })
    expect(groups.some((row) => String(row["指标"]).includes("硅碳比"))).toBe(false)
    expect(groups.some((row) => row["指标"] === "DevClaw 入库行数")).toBe(false)
  })

  it("选中未归类的室时保留未填写室的 DevClaw 代码来源", async () => {
    const { deps } = fixture({
      periodCodes: [{ harnessProjectId: "h-P1", roomName: "", pushedAdoptedLines: 10, pushedEffectiveGeneratedLines: 20 }]
    })
    const filters = { ...october, upperOrgLv1: ["__unclassified__"] }
    const data = await fetchProjectMetricIndicatorExport(filters, deps)
    expect(data.rooms[0].overview.code?.pushedAdoptionRate).toBe(0.5)
    expect(data.groups).toEqual([])
    const workbook = XLSX.read(await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, filters)), { type: "buffer" })
    const rooms = workbookTable(workbook, "各室指标", "统计组织").rows
    expect(rooms.find((row) => row["指标"] === "AI代码入库率"))
      .toMatchObject({ 统计组织: "未归类", 结果: 50, 分子: 10, 分母: 20 })
  })
})

describe("有效样本明细筛选", () => {
  it("分位数按项目内插并对齐明细和 Excel，零报工仍按原汇总口径处理", async () => {
    const roomName = "A室"
    const groupName = "一组"
    const { deps } = fixture({
      projects: [
        project("P0", { groupName, devWorkHours: 0, notAdjustFuns: 10, bugNum: null }),
        project("P1", { groupName, devWorkHours: 152.25, notAdjustFuns: 10, bugNum: 0 }),
        project("P2", { groupName, devWorkHours: 152.25, notAdjustFuns: 20, bugNum: 2 }),
        project("P3", { groupName, devWorkHours: 1218, notAdjustFuns: 320, bugNum: 4 }),
        project("P4", { groupName: "二组", devWorkHours: 152.25, notAdjustFuns: 999 })
      ],
      snapshots: []
    })
    const filters = { ...october, upperOrgLv1: [roomName], selectedGroups: [{ roomName, groupName }] }
    const result = await fetchProjectMetricSummary(filters, deps)
    const group = result.groups[1]
    expect(group.functionPointsPerPersonMonth).toBe(36)
    expect(group.samples.productivity).toBe(4)
    expect(group.percentiles?.functionPointsPerPersonMonth).toEqual({
      sampleCount: 3,
      values: { 50: 20, 80: 32, 90: 36 }
    })
    expect(group.percentiles?.avgBugCount).toMatchObject({ sampleCount: 3, values: { 50: 2 } })
    expect(group.percentiles?.featuresPerPersonMonth).toBeUndefined()
    expect(result.groups[0].percentiles?.avgBugCount).toEqual({
      sampleCount: 0,
      values: { 50: null, 80: null, 90: null }
    })
    const singleton = await fetchProjectMetricSummary(
      { ...filters, selectedGroups: [{ roomName, groupName: "二组" }] },
      deps
    )
    expect(singleton.groups[1].percentiles?.functionPointsPerPersonMonth).toEqual({
      sampleCount: 1,
      values: { 50: 999, 80: 999, 90: 999 }
    })

    const details = await fetchProjectMetricProjects(
      filters,
      { metricSample: "productivity", percentileMetric: "functionPointsPerPersonMonth", exportAll: true },
      deps
    )
    expect(details.items.map((item) => item.prjCode).sort()).toEqual(["P1", "P2", "P3"])
    await expect(fetchProjectMetricProjects(
      filters,
      { metricSample: "throughput", percentileMetric: "featuresPerPersonMonth" },
      deps
    )).rejects.toThrow("项目分位数样本筛选无效")

    const exported = await fetchProjectMetricIndicatorExport(filters, deps)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(exported, filters)),
      { type: "buffer" }
    )
    const groupTable = workbookTable(workbook, "组级指标", "室")
    const findMetric = (label: string, mode = "常规") =>
      groupTable.rows.find(
        (row) => row["指标"] === label && row["项目类型或来源"] === mode
      )
    const cellFormula = (
      sheetName: string,
      table: ReturnType<typeof workbookTable>,
      rowIndex: number,
      column: string
    ) =>
      workbook.Sheets[sheetName][
        XLSX.utils.encode_cell({ r: table.startRow - 1 + rowIndex, c: table.header.indexOf(column) })
      ]?.f
    const productivityRowIndex = groupTable.rows.findIndex(
      (row) => row["指标"] === "每人月产出功能点" && row["项目类型或来源"] === "常规"
    )
    expect(cellFormula("组级指标", groupTable, productivityRowIndex, "分位数样本项目数")).toBeUndefined()
    expect(findMetric("每人月产出功能点")).toMatchObject({
      结果: 36, P50: 20, P80: 32, P90: 36, 分位数样本项目数: 3
    })
    expect(findMetric("每人月上线特性数")?.P50 || "").toBe("")
    expect(findMetric("平均缺陷数", "智能化")).toMatchObject({ P50: "—", 分位数样本项目数: 0 })
    const evidenceTable = workbookTable(workbook, "项目依据", "项目编号")
    const evidence = evidenceTable.rows
    const p1Index = evidence.findIndex((row) => row["项目编号"] === "P1")
    expect(cellFormula("项目依据", evidenceTable, p1Index, "每人月产出功能点")).toBeUndefined()
    expect(evidence.find((row) => row["项目编号"] === "P0")?.["每人月产出功能点"]).toBe("—")
    expect(evidence.map((row) => row["每人月产出功能点"]).filter((value) => typeof value === "number"))
      .toEqual([10, 20, 40])
  })

  it("同日接收晚于日期精度的立项仍以零耗时计入，跨日倒置继续排除", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", { receiveFeatureTime: "2026-10-12 17:00:00", createDate: "2026-10-12" }),
        project("P2", { receiveFeatureTime: "2026-10-13 09:00:00", createDate: "2026-10-12" }),
        project("P3", {
          receiveFeatureTime: "2026-10-12 17:00:00",
          createDate: "2026-10-12 09:00:00"
        }),
        project("P4", { receiveFeatureTime: null })
      ],
      snapshots: [harness("P1"), harness("P2"), harness("P3"), harness("P4")]
    })
    const summary = await fetchProjectMetricSummary(october, deps)
    expect(summary.groups[0].samples).toMatchObject({ approvalCreation: 2, approvalDevelopment: 3 })
    expect(summary.groups[0].avgApprovalCreationDays).toBe(0)
    const selected = await fetchProjectMetricProjects(
      october,
      { metricSample: "approvalCreation", developmentMode: "devclaw" },
      deps
    )
    expect(selected.total).toBe(2)
    expect(selected.items.map((item) => item.prjCode).sort()).toEqual(["P1", "P3"])
    expect(selected.items.every((item) => item.approvalCreationDays === 0)).toBe(true)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(
        projectMetricIndicatorSheets(
          await fetchProjectMetricIndicatorExport(october, deps),
          october
        )
      ),
      { type: "buffer" }
    )
    const rows = workbookTable(workbook, "项目依据", "项目编号").rows
    expect(rows.find((row) => row["项目编号"] === "P1")?.["收到特性到立项完成耗时"]).toBe(0)
    expect(rows.find((row) => row["项目编号"] === "P2")?.["收到特性到立项完成耗时"]).toBe("—")
    expect(rows.find((row) => row["项目编号"] === "P4")).toMatchObject({
      项目最早收到特性时间: "—",
      收到特性到立项完成耗时: "—",
      收到特性到开发完成耗时: "—",
      收到特性到首次上线耗时: "—",
      "立项至首次 ST 发起耗时": expect.any(Number)
    })
  })
  it("各指标各分组的明细总数与汇总样本数一致，筛选在分页前完成，吞吐独立按上线日期", async () => {
    const facts = Array.from({ length: 60 }, (_, index) =>
      project(`P${String(index).padStart(2, "0")}`, {
        notAdjustFuns: index % 7 === 0 ? null : index % 4 === 0 ? 0 : 100,
        devWorkHours: index > 0 && index % 5 === 0 ? null : 152.25,
        bugNum: index % 4 === 0 ? null : 2,
        firstStStartDate: index === 0 ? "2026-09-30 12:00:00" : "2026-10-19 10:00:00",
        firstOnlineDate: index === 2 ? "2026-11-02 00:00:00" : "2026-10-25 00:00:00"
      })
    )
    const intelligent = facts.filter((_, index) => index % 2 === 1)
    const { deps, query } = fixture({
      projects: facts,
      snapshots: intelligent.map((item) => harness(String(item.prjCode))),
      cumulativeTotals: Object.fromEntries(
        intelligent.map((item, index) => [
          `h-${item.prjCode}`,
          { input: 1000, output: 100, lines: index % 3 ? 100 : 0 }
        ])
      )
    })
    const summary = await fetchProjectMetricSummary(october, deps)
    for (const group of summary.groups)
      for (const metricSample of PROJECT_METRIC_SAMPLE_KEYS) {
        const result = await fetchProjectMetricProjects(
          october,
          { metricSample, developmentMode: group.developmentMode },
          deps
        )
        expect(result.total).toBe(group.samples[metricSample])
        expect(result.items).toHaveLength(Math.min(20, result.total))
        expect(
          result.items.every(
            (item) =>
              item.developmentMode === group.developmentMode &&
              projectMetricSampleReasons(item, october)[metricSample] === null
          )
        ).toBe(true)
      }
    const page = await fetchProjectMetricProjects(
      october,
      { metricSample: "bug", developmentMode: "devclaw", page: 2, pageSize: 20 },
      deps
    )
    expect(page).toMatchObject({ total: 30, page: 2 })
    expect(page.items).toHaveLength(10)
    const all = await fetchProjectMetricProjects(
      october,
      { metricSample: "bug", developmentMode: "devclaw", exportAll: true },
      deps
    )
    expect(all.items).toHaveLength(30)
    expect(
      (
        await fetchProjectMetricProjects(
          october,
          { metricSample: "throughput", developmentMode: "non_devclaw", exportAll: true },
          deps
        )
      ).items.some((item) => item.prjCode === "P00")
    ).toBe(true)
    expect(
      (
        await fetchProjectMetricProjects(
          october,
          { metricSample: "throughput", developmentMode: "non_devclaw", exportAll: true },
          deps
        )
      ).items.some((item) => item.prjCode === "P02")
    ).toBe(false)
    const asymmetric = { ...october, adapterName: "plugin", tokenConsumptionMin: 1000000 }
    const regular = await fetchProjectMetricProjects(
      asymmetric,
      { metricSample: "bug", developmentMode: "non_devclaw" },
      deps
    )
    expect(regular.total).toBe(
      (await fetchProjectMetricSummary(asymmetric, deps)).groups[1].samples.bug
    )
    query.mockClear()
    await expect(
      fetchProjectMetricProjects(
        october,
        { metricSample: "unknown" as ProjectMetricListOptions["metricSample"] },
        deps
      )
    ).rejects.toThrow("样本筛选无效")
    expect(query).not.toHaveBeenCalled()
  })
  it("开发环境同样按有效样本查询，零耗时可见，包含跨月上线项目", () => {
    const filters = { ...october, upperOrgLv1: ["平台三部"] }
    const summary = makeMockProjectMetricSummary(filters)
    for (const group of summary.groups)
      for (const metricSample of PROJECT_METRIC_SAMPLE_KEYS) {
        const result = makeMockProjectMetricProjects(filters, {
          metricSample,
          developmentMode: group.developmentMode,
          exportAll: true
        })
        expect(result.total).toBe(group.samples[metricSample])
        expect(result.items).toHaveLength(result.total)
      }
    expect(
      makeMockProjectMetricProjects(october, {
        metricSample: "approvalCreation",
        keyword: "T26MCB25"
      }).items[0].approvalCreationDays
    ).toBe(0)
    expect(
      makeMockProjectMetricProjects(october, { metricSample: "throughput", keyword: "T26MCB23" })
        .total
    ).toBe(1)
  })
})

describe("特性覆盖、月度占比和导出", () => {
  it("候选由周期室项目决定，分类可受其他室周期外项目影响，团队重新去重", async () => {
    const { deps } = fixture({
      projects: [
        project("P1"),
        project("P2", {
          roomName: "B室",
          firstStStartDate: "2026-09-01 00:00:00",
          featureCodes: ["F1", "F2"]
        }),
        project("P3", { roomName: "B室", featureCodes: ["F3"] })
      ],
      snapshots: [harness("P2")]
    })
    const room = await fetchProjectMetricOverview({ ...october, upperOrgLv1: ["A室"] }, deps)
    expect(room.features).toEqual({ total: 1, intelligent: 1, rate: 1 })
    const team = await fetchProjectMetricOverview(october, deps)
    expect(team.features).toEqual({ total: 2, intelligent: 1, rate: 0.5 })
  })
  it("全部室使用团队记录，多室分子分母相加，缺报不补零", async () => {
    const { deps } = fixture({
      monthly: [
        {
          teamName: PROJECT_METRIC_TEAM,
          timeRange: "2026-10",
          orgLevel: "team",
          totalPushedLines: 1000,
          devagentIdePushedLines: 200,
          devagentCloudPushedLines: 0
        },
        {
          teamName: PROJECT_METRIC_TEAM,
          timeRange: "2026-10",
          orgLevel: "room",
          roomName: "A室",
          totalPushedLines: 100,
          devagentIdePushedLines: 20,
          devagentCliPushedLines: 0
        },
        {
          teamName: PROJECT_METRIC_TEAM,
          timeRange: "2026-10",
          orgLevel: "room",
          roomName: "B室",
          totalPushedLines: 300,
          devagentIdePushedLines: 30
        }
      ]
    })
    const team = await fetchProjectMetricOverview(october, deps)
    expect(team.monthly).toMatchObject({
      totalPushedLines: 1000,
      cumulative: { pushedLines: null, rate: null, missing: true },
      sources: [{ rate: 0.2 }, { rate: 0 }, { rate: null, missing: true }, { rate: 0.1 }]
    })
    const rooms = await fetchProjectMetricOverview(
      { ...october, upperOrgLv1: ["A室", "B室"] },
      deps
    )
    expect(rooms.monthly).toMatchObject({
      totalPushedLines: 400,
      sources: [
        { pushedLines: 50, rate: 0.125 },
        { rate: null, missing: true },
        { rate: null, missing: true },
        { pushedLines: 100, rate: 0.25 }
      ]
    })
  })
  it("累计为四渠道行数之和除以同一分母，明确零计入，任一渠道缺失则不可用", async () => {
    const row = {
      teamName: PROJECT_METRIC_TEAM,
      timeRange: "2026-10",
      orgLevel: "team",
      totalPushedLines: 1000,
      devagentIdePushedLines: 200,
      devagentCloudPushedLines: 50,
      devagentCliPushedLines: 0
    }
    const { deps } = fixture({ monthly: [row] })
    const complete = await fetchProjectMetricOverview(october, deps)
    expect(complete.monthly?.cumulative).toEqual({ pushedLines: 350, rate: 0.35, missing: false })
    const exported = await fetchProjectMetricIndicatorExport(october, deps)
    const sheet = projectMetricIndicatorSheets(exported, october)[0]
    const cumulativeRow = sheet.rows.find(
      (r) => r[1] === "代码入库情况－累计 AI 入库代码占比（硅碳比）"
    )
    expect(cellValue(cumulativeRow?.[sheet.header.indexOf("结果")])).toBe(35)
    expect(cumulativeRow?.[sheet.header.indexOf("结果")]).toMatchObject({
      numberFormat: '0.00"%"'
    })
    const missing = fixture({ monthly: [{ ...row, devagentCloudPushedLines: null }] })
    expect((await fetchProjectMetricOverview(october, missing.deps)).monthly?.cumulative).toEqual({
      pushedLines: null,
      rate: null,
      missing: true
    })
    const codeFailure = fixture({ monthly: [row] })
    codeFailure.codeStats.mockRejectedValue(new Error("代码查询失败"))
    expect(
      (await fetchProjectMetricOverview(october, codeFailure.deps)).monthly?.cumulative
    ).toEqual({ pushedLines: null, rate: null, missing: true })
  })
  it("本月截止当前时间仍不显示渠道，完整自然月 mock 提供四渠道和累计", () => {
    expect(
      makeMockProjectMetricOverview({ range: { from: "2026-11-01", to: "2026-11-16" } }).monthly
    ).toBeNull()
    const monthly = makeMockProjectMetricOverview(october).monthly
    expect(monthly?.sources).toHaveLength(4)
    expect(monthly?.cumulative).toEqual({
      pushedLines: 229956,
      rate: 229956 / 1055649,
      missing: false
    })
  })
  it("非自然月不查询月度数据；零分母、重复填报均不产生错误比例", async () => {
    const { deps, queries } = fixture({
      monthly: [
        {
          teamName: PROJECT_METRIC_TEAM,
          timeRange: "2026-10",
          orgLevel: "team",
          totalPushedLines: 0,
          devagentIdePushedLines: 0
        }
      ]
    })
    expect(
      (await fetchProjectMetricOverview({ range: { from: "2026-10-02", to: "2026-10-31" } }, deps))
        .monthly
    ).toBeNull()
    expect(queries.some((q) => q.index === "monthly")).toBe(false)
    expect((await fetchProjectMetricOverview(october, deps)).monthly?.sources[0].rate).toBeNull()
  })
  it("重复填报记录明确报错，不合并成错误分母", async () => {
    const row = {
      teamName: PROJECT_METRIC_TEAM,
      timeRange: "2026-10",
      orgLevel: "team",
      totalPushedLines: 100
    }
    const { deps } = fixture({ monthly: [row, { ...row }] })
    const result = await fetchProjectMetricOverview(october, deps)
    expect(result.monthly).toBeNull()
    expect(result.monthlyError).toContain("重复填报")
    await expect(fetchProjectMetricIndicatorExport(october, deps)).rejects.toThrow("重复填报")
  })
  it("未选室时导出五个Sheet，保留全团队及各室的共用依据、公式和数值", async () => {
    const { deps } = fixture({ projects: [project("P1"), project("P2", { roomName: "B室" })] })
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    expect(data.rooms.map((r) => r.roomName)).toEqual(["A室", "B室"])
    expect(data.team?.summary.groups.map((g) => g.projectCount)).toEqual([1, 1])
    expect(data.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    const sheets = projectMetricIndicatorSheets(data, october)
    expect(sheets.map((s) => s.name)).toEqual([
      "团队指标",
      "各室指标",
      "项目依据",
      "特性依据",
      "代码入库依据"
    ])
    expect(sheets[0].header).toContain("分子")
    expect(sheets[0].header).toContain("分母")
    expect(sheets[0].header).not.toContain("差异")
    const restored = XLSX.read(await buildDashboardExcelBuffer(sheets), {
      type: "buffer",
      cellFormula: true
    })
    expect(restored.SheetNames).toEqual([
      "团队指标",
      "各室指标",
      "项目依据",
      "特性依据",
      "代码入库依据"
    ])
    const dataRows = XLSX.utils.sheet_to_json<(number | string)[]>(restored.Sheets["团队指标"], {
      header: 1
    })
    expect(
      dataRows.find((row) => row[1] === "AI代码入库率")?.[sheets[0].header.indexOf("结果")]
    ).toBe(50)
    expect(dataRows.find((row) => row[0] === "导出时间（GMT+8）")?.[1]).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
    )
    const rate = sheets[0].rows.find((r) => r[1] === "AI代码入库率")
    expect(cellValue(rate?.[sheets[0].header.indexOf("结果")])).toBe(50)
    expect(sheets[0].rows.filter((r) => String(r[1]).startsWith("代码入库情况－"))).toHaveLength(5)
    const nonMonthly = await fetchProjectMetricIndicatorExport(
      { range: { from: "2026-10-02", to: "2026-10-31" } },
      deps
    )
    expect(
      projectMetricIndicatorSheets(nonMonthly, october)[0].rows.some((r) =>
        String(r[1]).startsWith("代码入库情况－")
      )
    ).toBe(false)
  })
  it("1200 条项目事实只读三页供汇总和明细共用，翻页不重查，手动刷新重新读一次", async () => {
    const projects = Array.from({ length: 1200 }, (_, i) =>
      project(`P${String(i).padStart(4, "0")}`, { roomName: i < 700 ? "A室" : "B室" })
    )
    const { deps, queries } = fixture({ projects })
    const factRequests = () => queries.filter(({ index }) => index === "projects").length
    const first = await Promise.all([
      fetchProjectMetricSummary(october, deps),
      fetchProjectMetricProjects(october, {}, { ...deps })
    ])
    expect(first[1].total).toBe(1200)
    expect(factRequests()).toBe(3)

    const page = await fetchProjectMetricProjects(october, { page: 2, sortBy: "bugNum" }, deps)
    expect(page.items).toHaveLength(20)
    expect(factRequests()).toBe(3)

    const refreshed = { ...october, factRefreshKey: 1 }
    await Promise.all([
      fetchProjectMetricSummary(refreshed, deps),
      fetchProjectMetricProjects(refreshed, {}, deps)
    ])
    expect(factRequests()).toBe(6)

    const restricted = await fetchProjectMetricProjects(refreshed, {}, {
      ...deps,
      allowedRoomNames: ["A室"]
    })
    expect(restricted.total).toBe(700)
    expect(factRequests()).toBe(8)
  })

  it("并发汇总、明细及翻页共用快照和累计遥测，手动刷新同步刷新绑定与遥测，且概览/个人复用当期事实超集", async () => {
    const chatEvents = [
      {
        sapId: "8001",
        eventName: "chat.project.binding",
        eventTime: "2026-10-10 00:00:00",
        properties: {
          rootThreadId: "c1",
          generationMode: "chat",
          projectCode: "P1",
          projectFromLean: true
        }
      }
    ]
    const { deps, queries } = fixture({
      projects: [project("P1", { pm: "甲/8001" }), project("P2", { pm: "乙/8002" })],
      snapshots: [harness("P1")],
      cumulativeTotals: { "h-P1": { lines: 60, input: 600, output: 60 } },
      chatEvents
    })
    const snapshotQueries = () =>
      queries.filter(
        ({ index, body }) =>
          index === "events" && JSON.stringify(body.query).includes("harness.project.snapshot")
      ).length
    const cumulativeQueries = () =>
      queries.filter(
        ({ index, body }) =>
          index === "traces" ||
          (index === "events" && JSON.stringify(body.query).includes("code_adopt"))
      ).length
    const factQueries = () => queries.filter(({ index }) => index === "projects").length

    await Promise.all([
      fetchProjectMetricSummary(october, deps),
      fetchProjectMetricProjects(october, {}, deps)
    ])
    // Concurrent calls share one snapshot scan + one test-project scan + one cumulative code/token set.
    expect(snapshotQueries()).toBe(2)
    const firstCumulative = cumulativeQueries()
    expect(firstCumulative).toBe(4) // harness code/token + chat code/token

    await fetchProjectMetricProjects(october, { page: 1, sortBy: "bugNum" }, deps)
    expect(cumulativeQueries()).toBe(firstCumulative)

    // Personal efficiency & overview reuse the cached includeOnline=true superset for candidate facts.
    const beforeReuseFacts = factQueries()
    await fetchPersonalEfficiencyProjectContext(october, deps)
    expect(factQueries()).toBe(beforeReuseFacts)
    await fetchProjectMetricOverview(october, deps)
    // Only the cross-room featureCodes reverse-lookup hits projects; candidate scan is reused.
    expect(factQueries()).toBe(beforeReuseFacts + 1)

    // Manual refresh via factRefreshKey invalidates chat binding cache immediately.
    chatEvents.push({
      sapId: "8001",
      eventName: "chat.project.binding",
      eventTime: "2026-10-12 00:00:00",
      properties: {
        rootThreadId: "c1",
        generationMode: "chat",
        projectCode: "P2",
        projectFromLean: true
      }
    })
    const refreshed = await fetchProjectMetricProjects({ ...october, factRefreshKey: 99 }, {}, deps)
    const byCode = new Map(refreshed.items.map((item) => [item.prjCode, item]))
    expect(byCode.get("P2")?.devclawSources).toEqual(["devclaw_chat"])
  })

  it("同范围的个人列表和个人详情复用项目事实，在主进程按 PM 筛选", async () => {
    const { deps, queries } = fixture({
      projects: [project("P1", { pm: "甲/8001" }), project("P2", { pm: "乙/8002" })]
    })
    const all = await fetchPersonalEfficiencyProjectContext(october, deps)
    const detail = await fetchPersonalEfficiencyProjectContext(october, deps, "8002")
    expect(all.projects).toHaveLength(2)
    const { projectWorkingDays } = await import("../../shared/project-metric-calendar")
    expect(detail.projects).toMatchObject([
      {
        prjCode: "P2",
        receiveFeatureTime: "2026-10-09 17:29:27",
        approvalDevelopmentDays: projectWorkingDays("2026-10-09 17:29:27", "2026-10-19 09:15:47")
      }
    ])
    expect(queries.filter(({ index }) => index === "projects")).toHaveLength(1)
  })

  it("超过10000条的快照及事实完整分页，工作日排序先全量计算再分页", async () => {
    const projects = Array.from({ length: 10003 }, (_, i) =>
      project(`P${String(i).padStart(5, "0")}`, {
        receiveFeatureTime: "2026-10-12 00:00:00",
        firstOnlineDate: i % 2 ? "2026-10-14 00:00:00" : null
      })
    )
    const { deps, queries } = fixture({
      projects,
      snapshots: projects.map((p) => harness(String(p.prjCode)))
    })
    const result = await fetchProjectMetricSummary(october, deps)
    expect(result.groups[0].projectCount).toBe(10003)
    expect(result.truncated).toBe(false)
    expect(queries.filter((q) => q.index === "projects").length).toBeGreaterThan(20)
    const list = await fetchProjectMetricProjects(
      october,
      { page: 501, pageSize: 20, sortBy: "deliveryDays", sortOrder: "desc" },
      deps
    )
    expect(list.total).toBe(10003)
    expect(list.items.length).toBe(3)
    expect(list.items.every((p) => p.deliveryDays === null)).toBe(true)
  }, 20000)
  it("查询超时、分片失败和缺失分页不会被当成完整成功", async () => {
    const { deps } = fixture()
    deps.query = async () => ({ timed_out: true })
    await expect(fetchProjectMetricSummary(october, deps)).rejects.toThrow("未完整返回")
  })
})

// 按工作簿实际引用的依据单元格独立求和，不读取汇总缓存值来反推分子分母。
function evaluateEvidenceFormula(workbook: XLSX.WorkBook, formula: string): number {
  const calls = [...formula.matchAll(/(SUMIFS|COUNTIFS)\(([^()]*)\)/g)]
  if (formula === "0") return 0
  expect(calls.length).toBeGreaterThan(0)
  expect(formula.replace(/(?:SUMIFS|COUNTIFS)\(([^()]*)\)/g, "x").replace(/[x()+\s]/g, "")).toBe("")
  return calls.reduce((total, call) => {
    const counting = call[1] === "COUNTIFS"
    const args = call[2].split(",")
    const readRange = (ref: string): unknown[] => {
      const matched = /^'([^']+)'!(.+)$/.exec(ref)
      if (!matched) throw new Error(`不正确的依据引用 ${ref}`)
      expect(["项目依据", "特性依据", "代码入库依据"]).toContain(matched[1])
      const range = XLSX.utils.decode_range(matched[2])
      expect(range.s.c).toBe(range.e.c)
      return Array.from(
        { length: range.e.r - range.s.r + 1 },
        (_, i) =>
          workbook.Sheets[matched[1]][XLSX.utils.encode_cell({ c: range.s.c, r: range.s.r + i })]?.v
      )
    }
    const values = readRange(args[0])
    const offset = counting ? 0 : 1
    const conditions = Array.from({ length: (args.length - offset) / 2 }, (_, i) => ({
      values: readRange(args[offset + i * 2]),
      expected: args[offset + 1 + i * 2].startsWith('"')
        ? args[offset + 1 + i * 2]
            .slice(1, -1)
            .replace(/""/g, '"')
            .replace(/~([~*?])/g, "$1")
        : Number(args[offset + 1 + i * 2])
    }))
    for (const condition of conditions) expect(condition.values).toHaveLength(values.length)
    return (
      total +
      values.reduce<number>(
        (sum, value, i) =>
          sum +
          (conditions.every((c) =>
            c.expected === ">=0"
              ? typeof c.values[i] === "number" && Number(c.values[i]) >= 0
              : c.expected === ">0"
                ? typeof c.values[i] === "number" && Number(c.values[i]) > 0
                : c.values[i] === c.expected
          )
            ? counting
              ? 1
              : typeof value === "number"
                ? value
                : 0
            : 0),
        0
      )
    )
  }, 0)
}
function workbookTable(workbook: XLSX.WorkBook, name: string, firstHeader: string) {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[name], {
    header: 1,
    defval: "—"
  })
  const index = rows.findIndex((r) => r[0] === firstHeader)
  if (index < 0) throw new Error(`缺少表头 ${name}`)
  const header = rows[index].map(String)
  return {
    header,
    startRow: index + 2,
    rows: rows
      .slice(index + 1)
      .map((row) => Object.fromEntries(header.map((label, i) => [label, row[i]])))
  }
}

describe("五Sheet指标追溯", () => {
  it("23项指标从共用原始数据复算，跨室分类、上线样本、缺字段和多关联均与汇总一致", async () => {
    const base = {
      receiveFeatureTime: "2026-10-12 00:00:00",
      createDate: "2026-10-13 00:00:00",
      firstStStartDate: "2026-10-15 00:00:00",
      firstOnlineDate: "2026-10-16 00:00:00"
    }
    const projects = [
      project("P001", {
        ...base,
        featureCodes: ["F001"],
        notAdjustFuns: 30,
        devWorkHours: 152.25,
        bugNum: 2,
        kenanIssueCount: 3,
        kenanIssueCategoryCount: [
          { category: "安全", count: 2 },
          { category: "性能", count: 1 }
        ]
      }),
      project("P002", {
        ...base,
        roomName: "B室",
        featureCodes: ["F001"],
        createDate: "2026-10-14 00:00:00",
        firstStStartDate: null,
        firstUatStartDate: "2026-10-16 00:00:00",
        firstOnlineDate: "2026-10-19 00:00:00",
        notAdjustFuns: 60,
        devWorkHours: 304.5,
        bugNum: 4
      }),
      project("P003", {
        ...base,
        featureCodes: ["F002"],
        notAdjustFuns: null,
        devWorkHours: 152.25,
        firstOnlineDate: "2026-10-20 00:00:00",
        bugNum: 1,
        kenanIssueCount: 1,
        kenanIssueCategoryCount: [{ category: "安全", count: 1 }]
      }),
      project("P004", {
        ...base,
        featureCodes: ["F003"],
        receiveFeatureTime: "2026-09-28 00:00:00",
        createDate: "2026-09-29 00:00:00",
        firstStStartDate: "2026-09-30 00:00:00",
        firstOnlineDate: "2026-10-21 00:00:00",
        notAdjustFuns: 20,
        devWorkHours: 76.125
      })
    ]
    const monthly = [
      {
        orgLevel: "team",
        totalPushedLines: 30000,
        devagentIdePushedLines: 3000,
        devagentCloudPushedLines: 1500,
        devagentCliPushedLines: 1500
      },
      {
        orgLevel: "room",
        roomName: "A室",
        totalPushedLines: 10000,
        devagentIdePushedLines: 1000,
        devagentCloudPushedLines: 500,
        devagentCliPushedLines: 500
      },
      {
        orgLevel: "room",
        roomName: "B室",
        totalPushedLines: 20000,
        devagentIdePushedLines: 2000,
        devagentCloudPushedLines: 1000,
        devagentCliPushedLines: 1000
      }
    ].map((row) => ({ ...row, teamName: PROJECT_METRIC_TEAM, timeRange: "2026-10" }))
    const { deps, codeStats } = fixture({
      projects,
      monthly,
      snapshots: [
        harness("P002"),
        harness("P003"),
        harness("P003", "h-P003-extra"),
        harness("P004")
      ],
      featureFacts: [
        {
          featureCode: "F001",
          featureName: "客户资料优化",
          receiveFeatureTime: "2026-10-12 00:00:00"
        },
        {
          featureCode: "F002",
          featureName: "客户查询优化",
          receiveFeatureTime: "2026-10-12 00:00:00"
        },
        {
          featureCode: "F003",
          featureName: "存量功能优化",
          receiveFeatureTime: "2026-09-28 00:00:00"
        }
      ],
      cumulativeTotals: {
        "h-P002": { input: 12000, output: 2400, lines: 200 },
        "h-P003": { input: 3000, output: 600, lines: 100 },
        "h-P004": { input: 1000, output: 200, lines: 50 }
      },
      periodCodes: [
        {
          harnessProjectId: "h-P002",
          roomName: "B室",
          pushedAdoptedLines: 500,
          pushedEffectiveGeneratedLines: 1000
        },
        {
          harnessProjectId: "h-P003",
          roomName: "A室",
          pushedAdoptedLines: 100,
          pushedEffectiveGeneratedLines: 200
        },
        {
          harnessProjectId: "h-P003-extra",
          roomName: "A室",
          pushedAdoptedLines: 100,
          pushedEffectiveGeneratedLines: 200
        },
        {
          harnessProjectId: "h-P004",
          roomName: "A室",
          pushedAdoptedLines: 300,
          pushedEffectiveGeneratedLines: 600
        }
      ]
    })
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    expect(codeStats).not.toHaveBeenCalled() // 依据与汇总共用周期项目聚合，不另查组织总计。
    expect(data.evidence.projects).toHaveLength(4)
    expect(data.evidence.code).toHaveLength(3)
    expect(data.evidence.code.find((c) => c.prjCode === "P003")?.pushedAdoptedLines).toBe(200)
    expect(data.team?.summary.groups[0].inputTokensPerAdoptedLine).toBe(50)
    const sheets = projectMetricIndicatorSheets(data, october)
    const expectedMetrics = [
      "应用研发智能化特性占比",
      "AI代码入库率",
      "每人月产出功能点",
      "每人月上线特性数",
      "收到特性到开发完成耗时",
      "收到特性到立项完成耗时",
      "平均缺陷数",
      "平均非功能问题数",
      "平均功能点",
      "平均缺陷密度",
      "平均发起 ST 耗时",
      "平均发起 UAT 耗时",
      "收到特性到首次上线的平均耗时",
      "平均输入 Token",
      "平均输出 Token",
      "平均代码行数",
      "平均单行代码消耗输入 Token",
      "平均单行代码消耗输出 Token",
      "代码入库情况－累计 AI 入库代码占比（硅碳比）",
      "代码入库情况－devagent-ide",
      "代码入库情况－devagent-cloud",
      "代码入库情况－devagent-cli",
      "代码入库情况－CMBDevClaw"
    ]
    expect(new Set(sheets[0].rows.map((r) => r[1]))).toEqual(
      new Set([...expectedMetrics, "平均非功能问题数－安全", "平均非功能问题数－性能"])
    )
    const workbook = XLSX.read(await buildDashboardExcelBuffer(sheets), {
      type: "buffer",
      cellFormula: true,
      cellNF: true
    })
    expect(workbook.SheetNames).toEqual([
      "团队指标",
      "各室指标",
      "项目依据",
      "特性依据",
      "代码入库依据"
    ])
    for (const name of ["团队指标", "各室指标"]) {
      const table = workbookTable(workbook, name, "统计组织")
      expect(table.header).not.toContain("看板结果")
      expect(table.header).not.toContain("差异")
      for (const removed of ["分子单位", "分母单位", "换算系数", "时间依据", "结果单位"])
        expect(table.header).not.toContain(removed)
      expect(table.header.slice(0, 4)).toEqual(["统计组织", "指标", "结果", "项目类型或来源"])
      for (const organization of new Set(table.rows.map((row) => row["统计组织"]))) {
        const rows = table.rows.filter((row) => row["统计组织"] === organization)
        for (const metric of new Set(
          rows
            .filter((row) => ["智能化", "常规"].includes(String(row["项目类型或来源"])))
            .map((row) => row["指标"])
        )) {
          const first = rows.findIndex((row) => row["指标"] === metric)
          expect(rows.filter((row) => row["指标"] === metric)).toHaveLength(2)
          expect(
            rows.slice(first, first + 2).map((row) => [row["指标"], row["项目类型或来源"]])
          ).toEqual([
            [metric, "智能化"],
            [metric, "常规"]
          ])
          for (const label of ["分子名称", "分母名称"]) {
            expect(rows[first][label]).not.toBe("")
            expect(rows[first + 1][label]).toBe("")
          }
          if (
            (metric === "平均缺陷数" && organization !== "B室") ||
            String(metric).startsWith("平均非功能问题数－")
          )
            expect(rows[first + 1]["计算说明"]).toBe("")
          if (
            (metric === "平均缺陷数" && organization === "B室") ||
            (metric === "平均输入 Token" && organization !== "B室")
          )
            expect(rows[first + 1]["计算说明"]).toContain("无有效样本")
        }
      }
      const nIndex = table.header.indexOf("分子"),
        dIndex = table.header.indexOf("分母"),
        rIndex = table.header.indexOf("结果")
      for (let i = 0; i < table.rows.length; i++) {
        const row = table.rows[i]
        const nCell =
          workbook.Sheets[name][XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: nIndex })]
        const dCell =
          workbook.Sheets[name][XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: dIndex })]
        const result =
          workbook.Sheets[name][XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: rIndex })]
        const metric = String(row["指标"])
        const percentage =
          metric === "应用研发智能化特性占比" ||
          metric === "AI代码入库率" ||
          metric.startsWith("代码入库情况－")
        const unit = percentage
          ? "%"
          : (PROJECT_METRIC_INDICATORS.find((item) => item.label === metric)?.unit ?? "个")
        expect(result.z).toBe(`0.00"${unit === "%" ? "" : " "}${unit}"`)
        if (nCell.v === "—" || dCell.v === "—") {
          expect(result.v).toBe("—")
          expect(XLSX.utils.format_cell(result)).toBe("—")
          continue
        }
        expect(nCell.f).toBeTruthy()
        expect(dCell.f).toBeTruthy()
        const numerator = evaluateEvidenceFormula(workbook, nCell.f!)
        const denominator = evaluateEvidenceFormula(workbook, dCell.f!)
        expect(numerator).toBeCloseTo(Number(nCell.v), 8)
        expect(denominator).toBeCloseTo(Number(dCell.v), 8)
        expect(result.f).toContain("ISNUMBER")
        const factor =
          row["指标"] === "每人月产出功能点" || row["指标"] === "每人月上线特性数"
            ? 152.25
            : percentage || row["指标"] === "平均缺陷密度"
              ? 100
              : 1
        const n = XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: nIndex })
        const d = XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: dIndex })
        expect(result.f).toBe(
          `IF(AND(ISNUMBER(${n}),ISNUMBER(${d}),${d}>0),${n}*${factor}/${d},"—")`
        )
        if (denominator > 0) {
          expect(result.t).toBe("n")
          expect(result.v).toBeCloseTo((numerator * factor) / denominator, 8)
          expect(XLSX.utils.format_cell(result)).toBe(
            `${Number(result.v).toFixed(2)}${unit === "%" ? "" : " "}${unit}`
          )
        } else expect(result.v).toBe("—")
        for (const label of ["分子依据", "分母依据"]) {
          const linked =
            workbook.Sheets[name][
              XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: table.header.indexOf(label) })
            ].l?.Target
          expect(linked).toMatch(/^#'(项目依据|特性依据|代码入库依据)'!A\d+$/)
        }
      }
    }
    const projectRows = workbookTable(workbook, "项目依据", "项目编号").rows
    expect(projectRows).toHaveLength(4)
    expect(projectRows.find((r) => r["项目编号"] === "P003")).toMatchObject({
      "开发报工小时（功能点产出）": "—",
      "开发报工小时（特性吞吐）": 152.25,
      收到特性到开发完成耗时: 3
    })
    expect(projectRows.find((r) => r["项目编号"] === "P004")).toMatchObject({
      功能点: "—",
      "开发报工小时（特性吞吐）": 76.125
    })
    const projectHeader = workbookTable(workbook, "项目依据", "项目编号").header
    expect(projectHeader.some((label) => /参与|命中|核对|同步|最早接收特性编号/.test(label))).toBe(
      false
    )
    expect(projectHeader.length).toBeLessThan(40)
    expect(projectHeader.some((label) => /平均|合计/.test(label))).toBe(false)
    expect(projectHeader.filter((label) => label === "功能点")).toHaveLength(1)
    expect(projectHeader.filter((label) => label === "缺陷数")).toHaveLength(1)
    expect(projectHeader.some((label) => /人月产出计算|缺陷密度计算/.test(label))).toBe(false)
    expect(projectHeader.slice(8, 25)).toEqual([
      "功能点",
      "开发报工小时（功能点产出）",
      "开发报工小时（特性吞吐）",
      "收到特性到开发完成耗时",
      "收到特性到立项完成耗时",
      "缺陷数",
      "非功能问题数",
      "立项至首次 ST 发起耗时",
      "立项至首次 UAT 发起耗时",
      "收到特性到首次上线耗时",
      "累计输入 Token",
      "累计输出 Token",
      "累计已 Push 采纳行数",
      "累计输入 Token（单行消耗计算）",
      "已 Push 采纳行数（输入 Token 单行消耗）",
      "累计输出 Token（单行消耗计算）",
      "已 Push 采纳行数（输出 Token 单行消耗）"
    ])
    expect(projectHeader.slice(-6)).toEqual([
      "项目最早收到特性时间",
      "立项日期",
      "首次ST发起日期",
      "首次UAT发起日期",
      "开发完成日期",
      "首次上线日期"
    ])
    expect(projectHeader).toEqual(
      expect.arrayContaining([
        "缺陷数",
        "非功能问题数",
        "功能点",
        "累计输入 Token",
        "累计输出 Token",
        "累计已 Push 采纳行数",
        "立项至首次 ST 发起耗时",
        "立项至首次 UAT 发起耗时",
        "收到特性到首次上线耗时"
      ])
    )
    const codeTable = workbookTable(workbook, "代码入库依据", "统计层级")
    expect(codeTable.header).toContain("精益项目编号")
    expect(codeTable.header).not.toContain("企业项目编号")
    expect(codeTable.rows.filter((row) => row["数据来源"] === "CMBDevClaw")).toHaveLength(3)
    expect(
      codeTable.rows
        .filter((row) => row["数据来源"] === "CMBDevClaw")
        .every((row) => row["统计层级"] === "室")
    ).toBe(true)
    expect(codeTable.header).toContain("入库代码行数")
    expect(codeTable.header).not.toContain("该来源入库行数")
    expect(codeTable.header).not.toContain("组织累计入库行数")
    expect(
      codeTable.rows.find((row) => row["统计层级"] === "团队" && row["数据来源"] === "组织累计入库")
    ).toMatchObject({
      入库代码行数: 30000
    })
    expect(
      codeTable.rows.find((row) => row["统计层级"] === "团队" && row["数据来源"] === "devagent-ide")
    ).toMatchObject({
      入库代码行数: 3000
    })
    const featureHeaders = workbookTable(workbook, "特性依据", "统计层级").header
    expect(featureHeaders).not.toContain("项目类型")
    expect(featureHeaders.slice(8)).toEqual([
      "对应用研发智能化特性占比分子贡献",
      "对应用研发智能化特性占比分母贡献",
      "对每人月上线特性数分子贡献（智能化项目）",
      "对每人月上线特性数分子贡献（常规项目）",
      "应用研发智能化特性占比分类（按全部关联项目判断）",
      "该特性在关联项目中的最早接收时间"
    ])
    expect(featureHeaders).toEqual(
      expect.arrayContaining([
        "应用研发智能化特性占比分类（按全部关联项目判断）",
        "对应用研发智能化特性占比分母贡献",
        "对应用研发智能化特性占比分子贡献",
        "对每人月上线特性数分子贡献（智能化项目）",
        "对每人月上线特性数分子贡献（常规项目）"
      ])
    )
    const aFeature = workbookTable(workbook, "特性依据", "统计层级").rows.filter(
      (r) => r["统计组织"] === "A室"
    )
    expect(
      aFeature.reduce((n, r) => n + (Number(r["对应用研发智能化特性占比分母贡献"]) || 0), 0)
    ).toBe(2)
    expect(
      aFeature.reduce((n, r) => n + (Number(r["对应用研发智能化特性占比分子贡献"]) || 0), 0)
    ).toBe(2)
    expect(
      aFeature.find((r) => r["特性编号"] === "F001" && r["关联项目编号"] === "P002")
    ).toMatchObject({
      项目所属室: "B室",
      "应用研发智能化特性占比分类（按全部关联项目判断）": "智能化",
      对应用研发智能化特性占比分母贡献: "—"
    })
    const roomRows = workbookTable(workbook, "各室指标", "统计组织").rows
    expect(
      roomRows.find(
        (r) =>
          r["统计组织"] === "A室" &&
          r["指标"] === "每人月上线特性数" &&
          r["项目类型或来源"] === "智能化"
      )?.["结果"]
    ).toBeCloseTo(4 / 3)
    expect(
      roomRows.find(
        (r) =>
          r["统计组织"] === "A室" && r["指标"] === "代码入库情况－累计 AI 入库代码占比（硅碳比）"
      )?.["结果"]
    ).toBe(25)
  })
  it("同组多条实施记录跨页时，组织效能导出和项目明细读取完整的特性信息", async () => {
    const { deps } = fixture({ projects: [project("P1"), project("P2")] })
    const earlier = { featureCode: "F1", featureName: "原特性名称", syncedAt: "2026-10-10 09:00:00" }
    const implementations = [
      ...Array.from({ length: 499 }, (_, index) => ({
        ...earlier,
        featureDevGroupCode: `G${String(index).padStart(3, "0")}`,
        prjCode: null
      })),
      {
        ...earlier,
        featureDevGroupCode: "G499",
        prjCode: "P1",
        receiveFeatureTime: "2026-10-10 11:00:00"
      },
      {
        ...earlier,
        featureDevGroupCode: "G499",
        prjCode: "P2",
        featureName: "更新后的特性名称",
        receiveFeatureTime: "2026-10-09 17:29:27",
        syncedAt: "2026-10-11 09:00:00"
      },
      {
        ...earlier,
        featureDevGroupCode: "G499",
        prjCode: null,
        receiveFeatureTime: "2026-10-08 08:00:00"
      },
      {
        ...earlier,
        featureDevGroupCode: "G500",
        prjCode: "P1",
        receiveFeatureTime: "2026-10-10 09:00:00"
      }
    ]
    const queryFeatures = vi.fn(async (body: Doc) => {
      const sortFields = (body.sort as Doc[]).map((entry) => Object.keys(entry)[0])
      const hits = implementations.map((row) => ({
        _source: row,
        sort: sortFields.map((field) => row[field as keyof typeof row])
      }))
      const after = body.search_after as (string | null)[] | undefined
      const start = after
        ? hits.findLastIndex((hit) => hit.sort.every((value, index) => value === after[index])) + 1
        : 0
      return {
        hits: {
          total: { value: hits.length, relation: "eq" },
          hits: hits.slice(start, start + Number(body.size))
        }
      }
    })
    const withPagedFeatures = {
      ...deps,
      query: (index: string, body: Doc) =>
        index === "features" ? queryFeatures(body) : deps.query(index, body)
    }

    const data = await fetchProjectMetricIndicatorExport(october, withPagedFeatures)
    expect(queryFeatures.mock.calls[1][0].search_after).toEqual(["F1", "G499", "P1"])
    expect(data.evidence.features).toMatchObject([
      {
        featureCode: "F1",
        featureName: "更新后的特性名称",
        projects: [
          { prjCode: "P1", receiveFeatureTime: "2026-10-10 09:00:00" },
          { prjCode: "P2", receiveFeatureTime: "2026-10-09 17:29:27" }
        ]
      }
    ])
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, october)),
      { type: "buffer" }
    )
    expect(workbookTable(workbook, "特性依据", "统计层级").rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          特性名称: "更新后的特性名称",
          关联项目编号: "P1",
          该特性在关联项目中的最早接收时间: "2026-10-10 09:00:00"
        }),
        expect.objectContaining({
          关联项目编号: "P2",
          该特性在关联项目中的最早接收时间: "2026-10-09 17:29:27"
        })
      ])
    )
    const details = await fetchProjectMetricProjects(october, {}, withPagedFeatures)
    expect(details.items[0].features).toEqual([
      { featureCode: "F1", featureName: "更新后的特性名称" }
    ])
  })
  it("仅有周期代码的项目保留在代码依据，接收时间使用项目事实，未填报不补零", async () => {
    const { deps } = fixture({
      snapshots: [harness("P1"), harness("OLD")],
      featureFacts: [
        { featureCode: "F1", featureName: "产品需求一", receiveFeatureTime: "2026-10-01 00:00:00" }
      ],
      periodCodes: [
        {
          harnessProjectId: "h-OLD",
          roomName: "A室",
          pushedAdoptedLines: 80,
          pushedEffectiveGeneratedLines: 100
        }
      ],
      monthly: [
        {
          orgLevel: "team",
          teamName: PROJECT_METRIC_TEAM,
          timeRange: "2026-10",
          totalPushedLines: 1000,
          devagentIdePushedLines: 0
        }
      ]
    })
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, october)),
      { type: "buffer" }
    )
    const rows = workbookTable(workbook, "项目依据", "项目编号").rows
    expect(rows.some((r) => r["项目编号"] === "OLD")).toBe(false)
    expect(rows.find((r) => r["项目编号"] === "P1")?.["项目最早收到特性时间"]).toBe(
      "2026-10-09 17:29:27"
    )
    const code = workbookTable(workbook, "代码入库依据", "统计层级").rows
    expect(code.find((r) => r["精益项目编号"] === "OLD")).toMatchObject({
      统计层级: "室",
      入库代码行数: 80,
      对应已Push有效生成行数: 100
    })
    const summary = workbookTable(workbook, "团队指标", "统计组织").rows
    expect(summary.find((r) => r["指标"] === "AI代码入库率")?.["结果"]).toBe(80)
    expect(summary.find((r) => r["指标"] === "代码入库情况－devagent-ide")?.["结果"]).toBe(0)
    expect(summary.find((r) => r["指标"] === "代码入库情况－devagent-cloud")?.["结果"]).toBe("—")
    expect(
      summary.find((r) => r["指标"] === "代码入库情况－累计 AI 入库代码占比（硅碳比）")?.["结果"]
    ).toBe("—")
  })
  it("高级筛选不改变特性覆盖候选，被筛除项目仅保留在特性依据", async () => {
    const { deps } = fixture({ projects: [project("P1", { notAdjustFuns: 10 })] })
    const filters = { ...october, functionPointMin: 50 }
    const data = await fetchProjectMetricIndicatorExport(filters, deps)
    expect(data.team?.summary.groups[0].projectCount).toBe(0)
    expect(data.team?.overview.features).toEqual({ total: 1, intelligent: 1, rate: 1 })
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, filters)),
      { type: "buffer" }
    )
    expect(workbookTable(workbook, "项目依据", "项目编号").rows).toHaveLength(0)
    expect(
      workbookTable(workbook, "特性依据", "统计层级").rows.some(
        (row) => row["关联项目编号"] === "P1" && row["对应用研发智能化特性占比分母贡献"] === 1
      )
    ).toBe(true)
  })
  it("立项日期筛选影响共用样本，缺少日期的指标显示—，开发完成日期仍优先ST", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", {
          firstStStartDate: "2026-11-01 00:00:00",
          firstOnlineDate: "2026-11-15 00:00:00"
        })
      ]
    })
    const ordinary = await fetchProjectMetricIndicatorExport(october, deps)
    expect(ordinary.team?.summary.groups[0].projectCount).toBe(0)
    const filters: ProjectMetricFilters = { ...october, dateBasis: "created" }
    const created = await fetchProjectMetricIndicatorExport(filters, deps)
    expect(created.team?.summary.groups[0].projectCount).toBe(1)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(created, filters)),
      { type: "buffer" }
    )
    const row = workbookTable(workbook, "项目依据", "项目编号").rows[0]
    expect(row["功能点"]).toBe(214.72)
    expect(row["立项至首次 UAT 发起耗时"]).toBe("—")
    expect(row["开发完成日期"]).toBe("2026-11-01 00:00:00")
  })
  it("有效零值参与计数，缺少报工只退出相关指标，按室可直接复算分子分母", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", { notAdjustFuns: 0, devWorkHours: 0, bugNum: 0 }),
        project("P2", { notAdjustFuns: 30, devWorkHours: null }),
        project("P3", { roomName: "B室", notAdjustFuns: 60, devWorkHours: 152.25 })
      ],
      snapshots: [harness("P1"), harness("P2"), harness("P3")]
    })
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, october)),
      { type: "buffer", cellFormula: true }
    )
    const projects = workbookTable(workbook, "项目依据", "项目编号").rows
    const aRoom = projects.filter((row) => row["项目所属室"] === "A室")
    expect(aRoom.find((row) => row["项目编号"] === "P1")).toMatchObject({
      功能点: 0,
      缺陷数: 0,
      "开发报工小时（功能点产出）": 0
    })
    expect(aRoom.find((row) => row["项目编号"] === "P2")).toMatchObject({
      功能点: 30,
      "开发报工小时（功能点产出）": "—"
    })
    const values = aRoom
      .map((row) => row["功能点"])
      .filter((v): v is number => typeof v === "number")
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length
    const room = workbookTable(workbook, "各室指标", "统计组织").rows.find(
      (row) =>
        row["统计组织"] === "A室" &&
        row["指标"] === "平均功能点" &&
        row["项目类型或来源"] === "智能化"
    )!
    expect(room["分母"]).toBe(2)
    expect(room["结果"]).toBe(mean)
    for (const name of ["团队指标", "各室指标"]) {
      const table = workbookTable(workbook, name, "统计组织")
      for (let i = 0; i < table.rows.length; i++)
        for (const operand of ["分子", "分母"]) {
          const ref = XLSX.utils.encode_cell({
            r: table.startRow - 1 + i,
            c: table.header.indexOf(operand)
          })
          const exported = workbook.Sheets[name][ref]
          if (typeof exported.v === "number")
            expect(evaluateEvidenceFormula(workbook, exported.f!)).toBeCloseTo(exported.v, 8)
        }
    }
  })
  it("共用功能点与缺陷数列时，缺工时、缺陷缺失及零功能点仍按各指标条件排除", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", { notAdjustFuns: 0, bugNum: 7, devWorkHours: 0 }),
        project("P2", { notAdjustFuns: 30, bugNum: null, devWorkHours: 152.25 }),
        project("P3", { notAdjustFuns: 60, bugNum: 3, devWorkHours: null }),
        project("P4", { notAdjustFuns: 90, bugNum: 0, devWorkHours: 152.25 })
      ],
      snapshots: [harness("P1"), harness("P2"), harness("P3"), harness("P4")]
    })
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, october)),
      {
        type: "buffer",
        cellFormula: true
      }
    )
    const projects = workbookTable(workbook, "项目依据", "项目编号").rows
    expect(projects.map((row) => row["功能点"])).toEqual([0, 30, 60, 90])
    expect(projects.map((row) => row["缺陷数"])).toEqual([7, "—", 3, 0])
    const team = workbookTable(workbook, "团队指标", "统计组织")
    for (const [metric, numerator, denominator, result, samples] of [
      ["每人月产出功能点", 120, 304.5, 60, 3],
      ["平均缺陷密度", 3, 150, 2, 2],
      ["平均功能点", 180, 4, 45, 4],
      ["平均缺陷数", 10, 3, 10 / 3, 3]
    ] as const) {
      const index = team.rows.findIndex(
        (row) => row["指标"] === metric && row["项目类型或来源"] === "智能化"
      )
      expect(team.rows[index]).toMatchObject({
        分子: numerator,
        分母: denominator,
        结果: result,
        有效样本项目数: samples
      })
      for (const [name, expected] of [
        ["分子", numerator],
        ["分母", denominator]
      ] as const) {
        const ref = XLSX.utils.encode_cell({
          r: team.startRow - 1 + index,
          c: team.header.indexOf(name)
        })
        expect(evaluateEvidenceFormula(workbook, workbook.Sheets["团队指标"][ref].f!)).toBeCloseTo(
          expected,
          8
        )
      }
    }
  })
  it("周期外项目只留在特性关联中，全局分类不变，也不生成错误项目跳转", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", { featureCodes: ["F1"] }),
        project("P2", {
          roomName: "B室",
          featureCodes: ["F1"],
          createDate: "2026-09-01 00:00:00",
          firstStStartDate: "2026-09-10 00:00:00",
          firstOnlineDate: "2026-09-15 00:00:00"
        })
      ],
      snapshots: [harness("P2")],
      periodCodes: []
    })
    const data = await fetchProjectMetricIndicatorExport(october, deps)
    const sheets = projectMetricIndicatorSheets(data, october)
    const workbook = XLSX.read(await buildDashboardExcelBuffer(sheets), { type: "buffer" })
    expect(
      workbookTable(workbook, "项目依据", "项目编号").rows.map((row) => row["项目编号"])
    ).toEqual(["P1"])
    const references = workbookTable(workbook, "特性依据", "统计层级").rows
    expect(
      references.find((row) => row["统计组织"] === "A室" && row["关联项目编号"] === "P2")
    ).toMatchObject({
      项目所属室: "B室",
      "应用研发智能化特性占比分类（按全部关联项目判断）": "智能化",
      对应用研发智能化特性占比分母贡献: "—"
    })
    expect(data.team?.overview.features).toEqual({ total: 1, intelligent: 1, rate: 1 })
    const feature = sheets.find((sheet) => sheet.name === "特性依据")!
    const projectColumn = feature.header.indexOf("关联项目编号")
    expect(feature.rows.some((row) => row[projectColumn] === "P2")).toBe(true)
    expect(feature.header.some((label) => /标记|核对|同步/.test(label))).toBe(false)
  })
  it("开发模式也可导出五个Sheet，通用字符串数字工作簿仍可正常保存", async () => {
    const mock = makeMockProjectMetricIndicatorExport(october)
    const file = await buildDashboardExcelBuffer(projectMetricIndicatorSheets(mock, october))
    expect(XLSX.read(file, { type: "buffer" }).SheetNames).toHaveLength(5)
    const ordinary = await buildDashboardExcelBuffer([
      {
        name: "原有导出",
        header: ["姓名", "数量"],
        summaryRows: [["说明", "普通导出"]],
        rows: [["示例", 0]]
      }
    ])
    expect(
      XLSX.utils.sheet_to_json(XLSX.read(ordinary, { type: "buffer" }).Sheets["原有导出"], {
        header: 1
      })
    ).toEqual([["说明", "普通导出"], [], ["姓名", "数量"], ["示例", 0]])
  })
})

describe("2026年10月完整mock", () => {
  it("12个项目与12个特性覆盖三个室，概览、对比、导出共享相同数据", () => {
    const data = makeMockProjectMetricIndicatorExport(october)
    expect(data.evidence.projects).toHaveLength(12)
    expect(data.evidence.features).toHaveLength(12)
    expect(
      data.evidence.projects.filter(({ project }) => project.developmentMode === "devclaw")
    ).toHaveLength(6)
    expect(data.evidence.code).toHaveLength(7)
    expect(data.rooms.map((room) => room.roomName)).toEqual(["测试 1 部", "开发二部", "平台三部"])
    expect(data.team?.summary.groups).toEqual(makeMockProjectMetricSummary(october).groups)
    expect(data.team?.summary.groups.map((group) => group.projectCount)).toEqual([5, 6])
    expect(data.team?.overview).toEqual(makeMockProjectMetricOverview(october))
    expect(data.team?.overview.features).toEqual({ total: 12, intelligent: 8, rate: 8 / 12 })
    expect(data.team?.overview.code).toEqual({
      pushedAdoptedLines: 6800,
      pushedEffectiveGeneratedLines: 8500,
      pushedAdoptionRate: 0.8
    })
    for (const room of data.rooms) {
      const filters = { ...october, upperOrgLv1: [room.roomName] }
      expect(room.summary.groups).toEqual(makeMockProjectMetricSummary(filters).groups)
      expect(room.overview).toEqual(makeMockProjectMetricOverview(filters))
      expect(room.overview.monthly?.totalPushedLines).toBeGreaterThan(0)
    }
    expect(data.rooms.reduce((sum, room) => sum + room.overview.features!.total, 0)).toBe(13)
    const b = makeMockProjectMetricOverview({ ...october, upperOrgLv1: ["开发二部"] })
    expect(b.features).toEqual({ total: 4, intelligent: 3, rate: 0.75 })
    expect(b.code?.pushedAdoptedLines).toBe(2300)
    expect(makeMockProjectMetricOverview({ ...october, functionPointMin: 99999 })).toEqual(
      data.team?.overview
    )
  })
  it("日期、组织、阶段、搜索和排序筛选真实生效，字段缺失与跨月上线各自影响指标", () => {
    const development = makeMockProjectMetricProjects(october)
    expect(development.total).toBe(11)
    expect(
      development.items.every((project) => project.features.every((feature) => feature.featureName))
    ).toBe(true)
    expect(development.items.some((project) => project.prjCode === "T26MCB23")).toBe(false)
    const created = makeMockProjectMetricProjects({ ...october, dateBasis: "created" })
    expect(created.total).toBe(9)
    expect(makeMockProjectMetricProjects(october, { keyword: "T26MCB24" }).items[0]).toMatchObject({
      firstStStartDate: null,
      firstUatStartDate: "2026-10-15 14:30:00",
      developmentMode: "non_devclaw"
    })
    const room = makeMockProjectMetricProjects(
      { ...october, upperOrgLv1: ["测试 1 部"] },
      { sortBy: "bugNum", sortOrder: "asc" }
    )
    expect(room.items.map((project) => project.bugNum)).toEqual([0, 2, 4, 5])
    expect(makeMockProjectMetricProjects(october, { page: 2, pageSize: 20 })).toMatchObject({
      page: 2,
      total: 11,
      items: []
    })
    expect(
      makeMockProjectMetricProjects({ ...october, phaseStatuses: ["开发中"] }).items.map(
        (project) => project.prjCode
      )
    ).toEqual(["T26MCB27", "T26MCB32"])
    const all = makeMockProjectMetricIndicatorExport(october).evidence.projects.map(
      ({ project }) => project
    )
    expect(all.find((project) => project.prjCode === "T26MCB28")?.notAdjustFuns).toBeNull()
    expect(all.find((project) => project.prjCode === "T26MCB29")?.devWorkHours).toBeNull()
    expect(all.find((project) => project.prjCode === "T26MCB25")?.notAdjustFuns).toBe(0)
    const november = makeMockProjectMetricOverview({
      range: { from: "2026-11-01", to: "2026-11-30" }
    })
    expect(november.code?.pushedAdoptedLines).toBe(0)
    const clock = vi.useFakeTimers()
    try {
      clock.setSystemTime(new Date("2026-11-18T09:00:00+08:00"))
      const octoberTrend = makeMockProjectMetricTrend({}).months.find(
        (month) => month.month === "2026-10"
      )
      const comparison = makeMockProjectMetricSummary(october)
      expect(octoberTrend?.groups).toEqual(comparison.groups.map((group) => ({
        ...group,
        percentiles: undefined
      })))
    } finally {
      vi.useRealTimers()
    }
  })
  it("五个Sheet的mock汇总可从实际依据单元格独立复算，包括跨室代码及特性去重", async () => {
    const data = makeMockProjectMetricIndicatorExport(october)
    const workbook = XLSX.read(
      await buildDashboardExcelBuffer(projectMetricIndicatorSheets(data, october)),
      { type: "buffer", cellFormula: true }
    )
    expect(workbookTable(workbook, "项目依据", "项目编号").rows).toHaveLength(12)
    expect(
      workbookTable(workbook, "代码入库依据", "统计层级").rows.find(
        (row) => row["精益项目编号"] === "T26MCB21" && row["代码统计组织"] === "开发二部"
      )
    ).toMatchObject({ 项目所属室: "测试 1 部", 入库代码行数: 500 })
    for (const name of ["团队指标", "各室指标"]) {
      const table = workbookTable(workbook, name, "统计组织")
      for (let i = 0; i < table.rows.length; i++) {
        const read = (column: string) =>
          workbook.Sheets[name][
            XLSX.utils.encode_cell({ r: table.startRow - 1 + i, c: table.header.indexOf(column) })
          ]
        const numerator = read("分子"),
          denominator = read("分母"),
          result = read("结果")
        if (numerator.v === "—" || denominator.v === "—") {
          expect(result.v).toBe("—")
          continue
        }
        const n = evaluateEvidenceFormula(workbook, numerator.f!)
        const d = evaluateEvidenceFormula(workbook, denominator.f!)
        expect(n).toBeCloseTo(Number(numerator.v), 8)
        expect(d).toBeCloseTo(Number(denominator.v), 8)
        const metric = String(table.rows[i]["指标"])
        const factor =
          metric === "每人月产出功能点" || metric === "每人月上线特性数"
            ? 152.25
            : metric === "平均缺陷密度" ||
                metric === "应用研发智能化特性占比" ||
                metric === "AI代码入库率" ||
                metric.startsWith("代码入库情况－")
              ? 100
              : 1
        if (d > 0) expect(result.v).toBeCloseTo((n * factor) / d, 8)
        else expect(result.v).toBe("—")
      }
    }
  })
})

const thirdQuarter: ProjectMetricFilters = { range: { from: "2026-07-01", to: "2026-09-30" } }
const quarterMonths = ["2026-07", "2026-08", "2026-09"]
function quarterMonthlyRows(): Doc[] {
  return quarterMonths.flatMap((timeRange, index) => [
    {
      teamName: PROJECT_METRIC_TEAM,
      timeRange,
      orgLevel: "team",
      totalPushedLines: (index + 1) * 1000,
      devagentIdePushedLines: (index + 1) ** 2 * 100,
      devagentCloudPushedLines: (index + 1) * 10,
      devagentCliPushedLines: 0
    },
    ...["A室", "B室"].map((roomName, roomIndex) => ({
      teamName: PROJECT_METRIC_TEAM,
      timeRange,
      orgLevel: "room",
      roomName,
      totalPushedLines: (index + 1 + roomIndex * 3) * 100,
      devagentIdePushedLines: (index + 1 + roomIndex * 3) * 10,
      devagentCloudPushedLines: 0,
      devagentCliPushedLines: 0
    }))
  ])
}

describe("完整自然月份区间的组织代码累计", () => {
  it("一次查询全部月份，团队和多室先累计分子分母，不平均各月比例", async () => {
    const { deps, queries } = fixture({ monthly: quarterMonthlyRows() })
    const team = await fetchProjectMetricOverview(thirdQuarter, deps)
    expect(team.monthly).toMatchObject({
      month: "2026-07 至 2026-09",
      totalPushedLines: 6000,
      sources: [
        { pushedLines: 1400, rate: 1400 / 6000 },
        { pushedLines: 60, rate: 0.01 },
        { pushedLines: 0, rate: 0 },
        { pushedLines: 100, rate: 100 / 6000 }
      ],
      cumulative: { pushedLines: 1560, rate: 0.26, missing: false }
    })
    expect(queries.filter((query) => query.index === "monthly")).toHaveLength(1)
    expect(
      (
        queries.find((query) => query.index === "monthly")!.body.query as {
          bool: { filter: unknown[] }
        }
      ).bool.filter
    ).toContainEqual({ terms: { timeRange: quarterMonths } })
    expect(deps.codeStats).toHaveBeenCalledWith(thirdQuarter.range, null, ["h-P1"], undefined)
    const rooms = await fetchProjectMetricOverview(
      { ...thirdQuarter, upperOrgLv1: ["A室", "B室"] },
      deps
    )
    expect(rooms.monthly).toMatchObject({
      totalPushedLines: 2100,
      sources: [{ pushedLines: 210, rate: 0.1 }, {}, {}, {}]
    })
  })
  it("任一月份渠道缺失或组织月份缺失均不补零，同组织同月重复仍报错", async () => {
    const partialChannel = quarterMonthlyRows().map((row) =>
      row.orgLevel === "team" && row.timeRange === "2026-08"
        ? { ...row, devagentIdePushedLines: null }
        : row
    )
    const missingChannel = await fetchProjectMetricOverview(
      thirdQuarter,
      fixture({ monthly: partialChannel }).deps
    )
    expect(missingChannel.monthly).toMatchObject({
      totalPushedLines: 6000,
      sources: [{ pushedLines: null, missing: true }, { pushedLines: 60 }, {}, {}],
      cumulative: { pushedLines: null, missing: true }
    })
    const partialMonths = quarterMonthlyRows().filter(
      (row) => row.orgLevel !== "team" || row.timeRange !== "2026-08"
    )
    const missingMonth = await fetchProjectMetricOverview(
      thirdQuarter,
      fixture({ monthly: partialMonths }).deps
    )
    expect(missingMonth.monthly).toMatchObject({
      totalPushedLines: null,
      sources: [{ pushedLines: null }, {}, {}, { pushedLines: 100, rate: null }],
      cumulative: { rate: null, missing: true }
    })
    const rows = quarterMonthlyRows()
    const duplicate = fixture({ monthly: [...rows, rows[0]] })
    expect((await fetchProjectMetricOverview(thirdQuarter, duplicate.deps)).monthlyError).toContain(
      "重复填报"
    )
    await expect(fetchProjectMetricIndicatorExport(thirdQuarter, duplicate.deps)).rejects.toThrow(
      "重复填报"
    )
  })
  it("区间含不完整月份不查询月度数据，完整多月mock按月份保留事实", async () => {
    const { deps, queries } = fixture({ monthly: quarterMonthlyRows() })
    const partial = { range: { from: "2026-07-02", to: "2026-09-30" } }
    expect((await fetchProjectMetricOverview(partial, deps)).monthly).toBeNull()
    expect(queries.some((query) => query.index === "monthly")).toBe(false)
    const mock = makeMockProjectMetricIndicatorExport(thirdQuarter)
    expect(mock.team?.overview.monthly?.month).toBe("2026-07 至 2026-09")
    expect(mock.team?.overview.monthly?.totalPushedLines).toBe(1055649 * 3)
    expect(
      mock.evidence.monthly.filter((row) => row.orgLevel === "team").map((row) => row.month)
    ).toEqual(quarterMonths)
  })
  it("Excel逐月保留月度依据，累计值和公式引用均覆盖全部月份", async () => {
    const { deps } = fixture({
      projects: [
        project("P1", {
          createDate: "2026-09-01 00:00:00",
          firstStStartDate: "2026-09-10 00:00:00"
        })
      ],
      monthly: quarterMonthlyRows()
    })
    const exported = await fetchProjectMetricIndicatorExport(thirdQuarter, deps)
    const sheets = projectMetricIndicatorSheets(exported, thirdQuarter)
    const workbook = XLSX.read(await buildDashboardExcelBuffer(sheets), {
      type: "buffer",
      cellFormula: true
    })
    const evidence = workbookTable(workbook, "代码入库依据", "统计层级")
    expect(
      evidence.rows
        .filter((row) => row["统计层级"] === "团队" && row["数据来源"] === "组织累计入库")
        .map((row) => row["统计周期"])
    ).toEqual(quarterMonths)
    const summary = sheets[0]
    const cumulative = summary.rows.find(
      (row) => row[1] === "代码入库情况－累计 AI 入库代码占比（硅碳比）"
    )!
    const numerator = cumulative[summary.header.indexOf("分子")]
    const denominator = cumulative[summary.header.indexOf("分母")]
    expect(typeof numerator).toBe("object")
    expect(typeof denominator).toBe("object")
    expect(evaluateEvidenceFormula(workbook, (numerator as { formula: string }).formula)).toBe(1560)
    expect(evaluateEvidenceFormula(workbook, (denominator as { formula: string }).formula)).toBe(
      6000
    )
    expect(cellValue(cumulative[summary.header.indexOf("结果")])).toBe(26)
    expect(cumulative[summary.header.indexOf("计算说明")]).toContain(
      "完整自然月 2026-07 至 2026-09"
    )
    const partial = await fetchProjectMetricIndicatorExport(
      { range: { from: "2026-07-01", to: "2026-09-29" } },
      deps
    )
    expect(partial.evidence.monthly).toHaveLength(0)
    expect(
      projectMetricIndicatorSheets(partial, thirdQuarter)[0].rows.some((row) =>
        String(row[1]).startsWith("代码入库情况－")
      )
    ).toBe(false)
  })
})
