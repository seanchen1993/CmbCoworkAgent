import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { createSourceFile, isFunctionDeclaration, ScriptTarget, transpileModule } from "typescript"
import { describe, expect, it, vi } from "vitest"
import { buildToolUsageAggs, parseToolUsageAggs } from "../../shared/dashboard-tool-usage"
import * as stages from "./dashboard-stage-buckets"
import {
  assertProjectModeResultComplete,
  projectModeMetricTimeFilters
} from "./project-mode-query-scope"
import * as snapshots from "./project-mode-snapshot-filters"
import * as code from "./dashboard-code-stats"
import { collectDashboardCompositeBuckets } from "./dashboard-composite"
import { mergeDashboardCodeStats } from "./dashboard-efficiency"
import { aggregate, matches, type Doc } from "./es-aggregation-test-fixture"
import type { DashboardPluginScope } from "../../shared/project-metrics"
import { resolveTokenTotal } from "./dashboard-token-totals"

interface AdapterRow {
  name: string
  version?: string
  userCount: number
  allVersionsUserCount: number
  conversationCount: number
}

// Exercise the actual private query/parser and renderer aggregation without
// booting Electron or importing the complete dashboard component tree.
function compileFunctions(path: string, names: string[]) {
  const source = createSourceFile(
    path,
    readFileSync(new URL(path, import.meta.url), "utf8"),
    ScriptTarget.Latest
  )
  const functions = source.statements.filter(
    (node) => isFunctionDeclaration(node) && names.includes(node.name?.text ?? "")
  )
  expect(functions).toHaveLength(names.length)
  return transpileModule(
    `${functions.map((node) => node.getText(source)).join("\n")}\nglobalThis.functions = { ${names.join(",")} }`,
    { compilerOptions: { target: ScriptTarget.ES2022 } }
  ).outputText
}

const backend = compileFunctions("./dashboard.ts", [
  "asRecord",
  "asString",
  "asOptionalString",
  "asNumber",
  "adapterKey",
  "buildNonEmptySapIdFilter",
  "projectModeTraceFilters",
  "buildStageBuckets",
  "fetchProjectModeUsage",
  "resolveProjectModeProjectScope",
  "fetchProjectModeFilteredProjectIds",
  "projectModeCodeEventFilters",
  "buildProjectModeCodeAggs",
  "codeAdoptPushedAggs",
  "buildCodeSourceFilterClause",
  "parseAvailableCodeSources",
  "parseAdapterCodeStatsBuckets",
  "parseStageBucketCodeStats",
  "fetchProjectModeCodeAggs",
  "fetchProjectModeAggregateCodeStats",
  "emptyStageBucketStat",
  "emptyStageBuckets",
  "withStageBucketsCode",
  "mergeProjectModeAdapters",
  "traceNodeStatusAgg",
  "codeNodeStatusAgg",
  "parseTraceNodeBuckets",
  "parseCodeNodeBuckets",
  "buildNodeStatusBreakdown",
  "buildFeatureNodeBreakdown",
  "pluginVersionFilters",
  "completePluginVersions",
  "fetchPluginAggregate",
  "makeMockPluginAggregate",
  "splitMockCodeStatsAcrossFeatures",
  "makeMockStageBuckets"
])
const renderer = compileFunctions(
  "../../renderer/src/components/dashboard/panels/ProjectModePanel.tsx",
  [
    "adoptionRate",
    "mergeCodeStats",
    "mergeStageBuckets",
    "aggregateAdaptersByName",
    "pluginStagesMatchSummary"
  ]
)
const range = { from: "2026-11-01", to: "2026-11-06" }
const orgFilter = { term: { upperOrgLv1: "研发部" } }

function conversations(count: number, users: number) {
  return { doc_count: count, identified_users: { user_count: { value: users } } }
}

async function usage(buckets: unknown[], projectIds?: string[]) {
  const queryToolUsage = vi.fn<(body: Record<string, unknown>) => Promise<unknown>>(async () => ({
    aggregations: { by_adapter: { buckets } }
  }))
  const context = {
    ...stages,
    projectModeMetricTimeFilters,
    assertProjectModeResultComplete,
    resolveTokenTotal,
    buildToolUsageAggs,
    parseToolUsageAggs,
    FILTERED_TOOL_EXCLUDES: [],
    buildProjectModeOrgFilter: () => orgFilter,
    combineSkillCountBuckets: () => [],
    parseProjectModeTopUserBuckets: () => [],
    queryToolUsage,
    functions: {} as {
      fetchProjectModeUsage: (...args: unknown[]) => Promise<{ adapters: Map<string, AdapterRow> }>
    }
  }
  runInNewContext(backend, context)
  const result = await context.functions.fetchProjectModeUsage(range, {}, {}, projectIds)
  return { adapters: [...result.adapters.values()], queryToolUsage }
}

function byName(adapters: AdapterRow[]) {
  const context = {
    functions: {} as {
      aggregateAdaptersByName: (rows: AdapterRow[]) => AdapterRow[]
    }
  }
  runInNewContext(renderer, context)
  return context.functions.aggregateAdaptersByName(adapters)
}

describe("project plugin user counts", () => {
  it("uses cross-version distinct users instead of adding version counts or conversations", async () => {
    // v1: A/B; v2: B/C. The plugin total is three people, not four or 30 turns.
    const { adapters, queryToolUsage } = await usage([
      {
        key: "plugin",
        main_agent_conversations: conversations(30, 3),
        by_version: {
          buckets: [
            { key: "v1", main_agent_conversations: conversations(10, 2) },
            { key: "v2", main_agent_conversations: conversations(20, 2) }
          ]
        }
      },
      { key: "other", main_agent_conversations: conversations(5, 1) }
    ])
    expect(
      adapters.map(({ name, version, userCount, allVersionsUserCount }) => [
        name,
        version,
        userCount,
        allVersionsUserCount
      ])
    ).toEqual([
      ["plugin", "v1", 2, 3],
      ["plugin", "v2", 2, 3],
      ["other", undefined, 1, 1]
    ])
    // Snapshot-only versions may precede the usage rows and have no activity.
    const snapshotOnly = {
      ...adapters[0],
      version: "v3",
      conversationCount: 0,
      userCount: 0,
      allVersionsUserCount: 0
    }
    expect(
      byName([snapshotOnly, ...adapters]).map(({ name, userCount, conversationCount }) => [
        name,
        userCount,
        conversationCount
      ])
    ).toEqual([
      ["plugin", 3, 30],
      ["other", 1, 5]
    ])
    expect(queryToolUsage).toHaveBeenCalledTimes(1)
  })

  it("keeps users with missing plugin versions and returns zero for anonymous-only activity", async () => {
    const { adapters } = await usage([
      {
        key: "mixed",
        main_agent_conversations: conversations(4, 3),
        by_version: {
          buckets: [
            { key: "", main_agent_conversations: conversations(1, 1) },
            { key: "v1", main_agent_conversations: conversations(3, 2) }
          ]
        }
      },
      { key: "anonymous", main_agent_conversations: conversations(9, 0) }
    ])
    expect(adapters.map(({ version, userCount }) => [version, userCount])).toEqual([
      [undefined, 1],
      ["v1", 2],
      [undefined, 0]
    ])
    expect(byName(adapters).map(({ userCount }) => userCount)).toEqual([3, 0])
  })

  it.each([
    { scope: "filtered", projectIds: ["project-a", "project-b"] },
    { scope: "empty", projectIds: [] },
    { scope: "unrestricted", projectIds: undefined }
  ])(
    "shares overview scope and a single bounded aggregation for $scope projects",
    async ({ projectIds }) => {
      const { queryToolUsage } = await usage([], projectIds)
      const query = queryToolUsage.mock.calls[0]?.[0] as unknown as {
        size: number
        query: { bool: { filter: unknown[] } }
        aggs: {
          by_adapter: {
            aggs: {
              main_agent_conversations: { filter: unknown; aggs: Record<string, unknown> }
              by_version: { terms: Record<string, unknown>; aggs: Record<string, unknown> }
            }
          }
        }
      }
      expect(query.size).toBe(0)
      expect(query.query.bool.filter).toEqual([
        { range: { startedAt: { gte: range.from, lte: range.to } } },
        { exists: { field: "harnessProjectId" } },
        orgFilter,
        ...(projectIds ? [{ terms: { harnessProjectId: projectIds } }] : [])
      ])
      const { main_agent_conversations: main, by_version: versions } = query.aggs.by_adapter.aggs
      expect(main.filter).toEqual(stages.projectModeMainAgentConversationFilter())
      expect(main.aggs.identified_users).toEqual({
        filter: {
          bool: { must: [{ exists: { field: "sapId" } }], must_not: [{ term: { sapId: "" } }] }
        },
        aggs: { user_count: { cardinality: { field: "sapId" } } }
      })
      expect(versions.aggs.main_agent_conversations).toEqual(main)
      expect(versions.terms).toEqual({ field: "harnessAdapterVersion", size: 50, missing: "" })
      expect(queryToolUsage).toHaveBeenCalledTimes(1)
    }
  )
})

// Project-mode queries use terms buckets around the same filter/sum primitives as other dashboards.
function pluginAggs(rows: Doc[], definitions: Doc): Doc {
  const result: Doc = {}
  for (const [name, agg] of Object.entries(definitions)) {
    if (agg.terms) {
      const groups = new Map<string, Doc[]>()
      for (const row of rows) {
        const key =
          agg.terms.field.split(".").reduce((v: Doc, k: string) => v?.[k], row) ?? agg.terms.missing
        if (key == null) continue
        const group = groups.get(key) ?? []
        group.push(row)
        groups.set(key, group)
      }
      result[name] = {
        sum_other_doc_count: Math.max(0, groups.size - agg.terms.size),
        buckets: [...groups].slice(0, agg.terms.size).map(([key, docs]) => ({
          key,
          doc_count: docs.length,
          ...pluginAggs(docs, agg.aggs ?? {})
        }))
      }
    } else if (agg.filter) {
      const docs = rows.filter((row) => matches(row, agg.filter))
      result[name] = { doc_count: docs.length, ...pluginAggs(docs, agg.aggs ?? {}) }
    } else {
      Object.assign(result, aggregate(rows, { [name]: agg }))
    }
  }
  return result
}

function pluginFixture() {
  const org = { upperOrgLv1: "研发部", upperOrgLv0: "一组" }
  const date = "2026-11-03"
  const outside = "2026-10-15"
  const traces: Doc[] = []
  const events: Doc[] = []
  for (const id of ["new", "old", "nonlean"]) {
    events.push({
      ...org,
      eventName: "harness.project.snapshot",
      properties: {
        projectId: id,
        projectFromLean: id !== "nonlean",
        lifecycleCreatedAt: id === "old" ? outside : date
      }
    })
  }
  function add(
    id: string,
    version: string | undefined,
    node: string | undefined,
    lines: number,
    adopted: number,
    pushed: boolean,
    options: Doc = {}
  ) {
    const fields = {
      harnessProjectId: id,
      harnessAdapterName: "plugin",
      harnessAdapterVersion: version,
      harnessNodeName: node,
      harnessNodeStatus: "进行中"
    }
    const owner = { ...org, ...options }
    if (version !== "codeOnly") {
      traces.push({
        ...owner,
        ...fields,
        traceKind: "root",
        triggerSource: "chat",
        startedAt: date
      })
    }
    events.push(
      {
        ...owner,
        eventName: "code_gen",
        eventTime: date,
        properties: { ...fields, lineCount: lines }
      },
      {
        ...owner,
        eventName: "code_adopt",
        eventTime: outside,
        properties: {
          ...fields,
          generatedAt: date,
          generatedLineCount: lines - 2,
          effectiveGeneratedLineCount: lines - 4,
          adoptedLineCount: adopted,
          pushed
        }
      }
    )
  }
  add("new", "v1", "设计", 20, 8, true)
  add("new", "v2", "实现", 40, 12, false)
  add("new", undefined, undefined, 10, 2, true)
  add("new", "", "设计", 10, 3, false)
  add("new", "codeOnly", "测试", 20, 3, false)
  add("old", "v1", "设计", 100, 60, true)
  add("nonlean", "v2", "实现", 200, 100, true)
  add("new", "v1", "设计", 500, 100, true, { upperOrgLv0: "二组" })
  traces.push(
    { ...traces[0], traceKind: "child", parentTraceId: "root" },
    { ...traces[0], triggerSource: "scheduler" },
    { ...traces[0], startedAt: outside },
    { ...traces[0], harnessAdapterName: "other" }
  )
  events.push(
    { ...events[3], eventTime: outside },
    { ...events[4], eventTime: date, properties: { ...events[4].properties, generatedAt: outside } }
  )
  const gateway = (value: Doc): Doc =>
    JSON.parse(JSON.stringify(value, (_, field) => (field == null ? undefined : field)))
  const search = vi.fn(async (index: string, body: Doc) => {
    const request = gateway(body)
    const docs = (index === "trace" ? traces : events).filter((row) => matches(row, request.query))
    return gateway({ aggregations: pluginAggs(docs, request.aggs) })
  })
  const ctx = {
    ...snapshots,
    collectDashboardCompositeBuckets,
    ...stages,
    ...code,
    projectModeMetricTimeFilters,
    assertProjectModeResultComplete,
    mergeDashboardCodeStats,
    resolveTokenTotal,
    FILTERED_TOOL_EXCLUDES: [],
    PROJECT_MODE_PROJECT_ID_LIMIT: 10000,
    NODE_STATUS_TERMS_SIZE: 16,
    PROJECT_MODE_FEATURE_SLUG_LIMIT: 200,
    UNATTRIBUTED_NODE_NAME: "未归因",
    STAGE_IN_PROGRESS_LABEL: "进行中",
    STAGE_DONE_LABEL: "已完成",
    requireDashboardProjectModeAccess: () => ({}),
    buildProjectModeOrgFilter: (scope: DashboardPluginScope) => ({
      bool: { filter: [orgFilter, { term: { upperOrgLv0: scope.selectedGroups?.[0]?.groupName } }] }
    }),
    getEsIndex: (index: string) => index,
    esQuery: search,
    queryToolUsage: (body: Doc) =>
      search("trace", { query: body.query, aggs: { by_adapter: body.aggs.by_adapter } }),
    buildToolUsageAggs: () => ({}),
    parseToolUsageAggs: () => ({}),
    parseProjectModeTopUserBuckets: () => [],
    combineSkillCountBuckets: () => [],
    combineSkillCodeAdoptionStats: () => [],
    functions: {} as Doc
  }
  runInNewContext(backend, ctx)
  const main = ctx.functions
  runInNewContext(renderer, ctx)
  const ui = ctx.functions
  const scope = {
    upperOrgLv1: ["研发部"],
    selectedGroups: [{ roomName: "研发部", groupName: "一组" }]
  }
  async function query(options: DashboardPluginScope) {
    const opts = { ...scope, ...options }
    const { ids } = await main.resolveProjectModeProjectScope(range, opts, {})
    const usage = await main.fetchProjectModeUsage(range, opts, {}, ids)
    const stats = await main.fetchProjectModeAggregateCodeStats(range, opts, {}, ids)
    const rows = main.mergeProjectModeAdapters(usage.adapters, new Map(), stats.byAdapter)
    const summary =
      options.adapterVersion === undefined
        ? ui.aggregateAdaptersByName(rows).find((row: Doc) => row.name === "plugin")
        : rows.find(
            (row: Doc) => row.name === "plugin" && (row.version ?? "") === options.adapterVersion
          )
    const detail = await main.fetchPluginAggregate("plugin", range, opts)
    return { summary, detail, rows }
  }
  return { query, scope, search, main, ui, ctx, add }
}

describe("plugin stage drilldown and overview use the same records", () => {
  it.each([
    [{}, 6, 400, 188],
    [{ createdInRangeOnly: true }, 5, 300, 128],
    [{ fromLeanOnly: true }, 5, 200, 88],
    [{ createdInRangeOnly: true, fromLeanOnly: true }, 4, 100, 28],
    [{ adapterVersion: "v1" }, 2, 120, 68],
    [{ adapterVersion: "v2", createdInRangeOnly: true, fromLeanOnly: true }, 1, 40, 12],
    [{ adapterVersion: "" }, 2, 20, 5],
    [{ adapterVersion: "codeOnly" }, 0, 20, 3]
  ] as const)("reconciles %j", async (options, turns, generated, adopted) => {
    const { query, ui } = pluginFixture()
    const { summary, detail } = await query(options)
    expect(summary).toMatchObject({
      conversationCount: turns,
      codeStats: { generatedLines: generated, adoptedLines: adopted }
    })
    expect(detail.conversationCount).toBe(turns)
    expect(detail.codeStats).toEqual(summary.codeStats)
    expect(ui.pluginStagesMatchSummary(summary, detail.byNode)).toBe(true)
    expect(
      ui.pluginStagesMatchSummary({ ...summary, conversationCount: turns + 1 }, detail.byNode)
    ).toBe(false)
    expect(ui.mergeCodeStats(detail.byNode.map((node: Doc) => node.codeStats))).toEqual(
      summary.codeStats
    )
  })

  it("groups empty and absent stage names once, including their code events", async () => {
    const { query, add, ui } = pluginFixture()
    add("new", "v2", "", 40, 5, true)
    const { summary, detail } = await query({ createdInRangeOnly: true, fromLeanOnly: true })
    expect(detail.byNode.filter((node: Doc) => node.nodeName === "未归因")).toMatchObject([
      { conversationCount: 2, codeStats: { generatedLines: 50, adoptedLines: 7 } }
    ])
    expect(ui.pluginStagesMatchSummary(summary, detail.byNode)).toBe(true)
  })

  it("recovers over 100 versions on both indices without losing blank or missing versions", async () => {
    const { query, add, search, ui } = pluginFixture()
    for (let i = 0; i < 103; i++) add("new", `extra-${i}`, "实现", 10, 3, true)
    const { summary, detail, rows } = await query({ createdInRangeOnly: true, fromLeanOnly: true })
    expect(summary).toMatchObject({
      conversationCount: 107,
      codeStats: { generatedLines: 1130, adoptedLines: 337 }
    })
    expect(rows.find((r: Doc) => r.name === "plugin" && !r.version)).toMatchObject({
      conversationCount: 2,
      codeStats: { generatedLines: 20, adoptedLines: 5 }
    })
    expect(detail.codeStats).toEqual(summary.codeStats)
    expect(ui.pluginStagesMatchSummary(summary, detail.byNode)).toBe(true)
    for (const index of ["event", "trace"]) {
      const pages = search.mock.calls.filter(
        ([name, body]) => name === index && body.aggs.versions?.composite
      )
      expect(pages.length).toBeGreaterThan(1)
      for (const [, body] of pages.slice(1)) {
        expect(body.aggs.versions.composite.after).toEqual({ version: expect.any(String) })
      }
    }
  })

  it("keeps unattributed stages and computes weighted Commit/Push rates using the original line counts", async () => {
    const { query } = pluginFixture()
    const { detail } = await query({ createdInRangeOnly: true, fromLeanOnly: true })
    expect(detail.byNode.at(-1)).toMatchObject({
      nodeName: "未归因",
      conversationCount: 1,
      codeStats: { generatedLines: 10 }
    })
    expect(detail.codeStats).toMatchObject({
      measuredAdoptionRate: 28 / 80,
      pushedAdoptionRate: 10 / 22,
      inclusiveAdoptionRate: 28 / 90,
      inclusivePushedAdoptionRate: 10 / 90
    })
  })

  it("recomputes inclusive rates after merging raw lines and detects changed code", () => {
    const { ui } = pluginFixture()
    const batch = (lines: number, measured: number) =>
      code.makeDashboardCodeStats({
        generatedLines: lines,
        deletedLines: 0,
        measuredGeneratedLines: measured,
        effectiveGeneratedLines: 8,
        adoptedLines: 4
      })
    const stats = [batch(8, 12), batch(16, 10)]
    const codeStats = mergeDashboardCodeStats(stats)
    expect(ui.mergeCodeStats(stats)).toEqual(codeStats)
    expect(codeStats.inclusiveAdoptionRate).toBe(8 / 18)
    const nodes = stats.map((item) => ({ conversationCount: 1, codeStats: item }))
    expect(ui.pluginStagesMatchSummary({ conversationCount: 2, codeStats }, nodes)).toBe(true)
    nodes[0].codeStats = batch(9, 12)
    expect(ui.pluginStagesMatchSummary({ conversationCount: 2, codeStats }, nodes)).toBe(false)
  })

  it("does not fall back to all projects when no snapshot matches", async () => {
    const { main, search } = pluginFixture()
    const detail = await main.fetchPluginAggregate("plugin", range, {
      selectedGroups: [{ roomName: "研发部", groupName: "空组" }],
      createdInRangeOnly: true
    })
    expect(detail).toMatchObject({ conversationCount: 0, codeStats: null, byNode: [] })
    expect(search).toHaveBeenCalledTimes(1)
  })

  it("rejects incomplete queries instead of displaying partial stages", async () => {
    const { main, scope, search } = pluginFixture()
    search.mockResolvedValueOnce({ aggregations: {}, timed_out: true })
    await expect(main.fetchPluginAggregate("plugin", range, scope)).rejects.toThrow("未完整")
  })

  it("reconciles the development mock for a version and all versions", async () => {
    const { ctx, query, main, ui } = pluginFixture()
    const { rows } = await query({ createdInRangeOnly: true, fromLeanOnly: true })
    Object.assign(ctx, { makeMockProjectMode: () => ({ adapters: rows }) })
    for (const adapterVersion of [undefined, "v1", ""]) {
      const { summary } = await query({
        createdInRangeOnly: true,
        fromLeanOnly: true,
        adapterVersion
      })
      const detail = main.makeMockPluginAggregate("plugin", range, { adapterVersion })
      expect(ui.pluginStagesMatchSummary(summary, detail.byNode)).toBe(true)
    }
  })
})
