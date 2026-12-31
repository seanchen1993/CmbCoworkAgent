import { describe, expect, it } from "vitest"
import {
  fetchRunAnalysis,
  RUN_ANALYSIS_BATCH_SIZE,
  runAnalysisSessionMetricFilters,
  type RunAnalysisScope
} from "./project-run-analysis"
import {
  DEFAULT_RUN_ANALYSIS_FILTERS,
  filterRunAnalysis,
  groupRunAnalysis,
  runAnalysisExportRows
} from "../../renderer/src/components/dashboard/project-run-analysis-view"

import { aggregate, matches, type Doc } from "./es-aggregation-test-fixture"
import { buildRunAnalysisWorkbook } from "./project-run-analysis-workbook"
import * as XLSX from "xlsx"

const range = { from: "2026-10-19T00:00:00Z", to: "2026-10-25T23:59:59Z" }
const scope = (membership: RunAnalysisScope["membership"] = "active"): RunAnalysisScope => ({
  eventIndex: "event",
  traceIndex: "trace",
  membership,
  range,
  snapshotFilters: [
    { term: { eventName: "harness.project.snapshot" } },
    { term: { room: "allowed" } },
    { bool: { must_not: [{ term: { "properties.isTestProject": true } }] } }
  ],
  traceFilters: [{ term: { room: "allowed" } }],
  codeFilters: [
    { terms: { eventName: ["code_gen", "code_adopt", "code_test_gen"] } },
    { term: { room: "allowed" } }
  ],
  codeAggs: {
    code_gen: {
      filter: { term: { eventName: "code_gen" } },
      aggs: {
        generated_lines: { sum: { field: "properties.lineCount" } }
      }
    },
    code_adopt_measured: {
      filter: { term: { eventName: "code_adopt" } },
      aggs: {
        measured_generated_lines: { sum: { field: "properties.generatedLineCount" } },
        effective_generated_lines: { sum: { field: "properties.effectiveGeneratedLineCount" } },
        adopted_lines: { sum: { field: "properties.adoptedLineCount" } }
      }
    }
  }
})
function snapshot(id: string, slugs: string[], extra: Doc = {}): Doc {
  return {
    eventName: "harness.project.snapshot",
    eventTime: "2026-10-25T00:00:00Z",
    room: "allowed",
    properties: {
      projectId: id,
      name: `项目${id}`,
      featureCount: slugs.length,
      features: slugs.map((slug) => ({
        slug,
        title: slug,
        currentNodeId: "dev",
        currentNodeStatusLabel: "进行中"
      })),
      ...extra
    }
  }
}
function trace(id: string, extra: Doc = {}): Doc {
  return {
    traceId: id,
    threadId: id,
    room: "allowed",
    harnessProjectId: "p",
    harnessFeatureSlug: "same",
    startedAt: "2026-10-22T10:00:00Z",
    endedAt: "2026-10-22T10:01:00Z",
    durationMs: 60_000,
    traceKind: "root",
    triggerSource: "chat",
    totalToolCalls: 2,
    modelCallCount: 1,
    usedSkills: [],
    ...extra
  }
}
const stripNulls = (v: unknown): Doc =>
  JSON.parse(JSON.stringify(v, (_key, value) => (value === null ? undefined : value)))
function harness(events: Doc[], traces: Doc[], stripNullKeys = false) {
  const requests: Array<{ index: string; body: Doc; matches: Doc[] }> = []
  let active = 0,
    peak = 0
  return {
    requests,
    peak: () => peak,
    query: async (index: string, body: Doc) => {
      if (stripNullKeys) body = stripNulls(body)
      expect(body.size).toBe(0)
      expect(JSON.stringify(body)).not.toContain('"_raw"')
      const selected = (index === "event" ? events : traces).filter((doc) =>
        matches(doc, body.query)
      )
      requests.push({ index, body, matches: selected })
      active++
      peak = Math.max(active, peak)
      try {
        await new Promise((resolve) => setTimeout(resolve, 1))
        const result = {
          timed_out: false,
          _shards: { failed: 0 },
          aggregations: aggregate(selected, body.aggs)
        }
        return stripNullKeys ? stripNulls(result) : result
      } finally {
        active--
      }
    }
  }
}

describe("运行分析独立场景验收", () => {
  it("运行天数按北京时间累计，跨特性、阶段、主子轮次和两类写入信号去重", async () => {
    const change = (eventName: string, eventTime: string, props: Doc = {}) => ({
      eventName,
      eventTime,
      room: "allowed",
      properties: { harnessProjectId: "p", harnessFeatureSlug: "b", lineCount: 10, ...props }
    })
    const events = [
      snapshot("p", ["a", "b", "empty"], { adapterName: "plugin" }),
      snapshot("q", ["a"], { adapterName: "plugin" }),
      change("code_gen", "2026-10-22T09:00:00Z", { tool: "execute" }),
      change("code_gen", "2026-10-22T09:02:00Z"),
      change("code_test_gen", "2026-10-23T09:03:00Z"),
      change("code_adopt", "2026-10-24T09:04:00Z"),
      change("code_gen", "2026-10-25T09:00:00Z", { source: "external" }),
      { ...change("code_gen", "2026-10-26T09:00:00Z"), room: "denied" }
    ]
    const traces = [
      trace("read", {
        harnessFeatureSlug: "a",
        startedAt: "2026-10-20T15:59:59Z",
        toolNames: ["read_file", "execute"]
      }),
      trace("write", {
        harnessFeatureSlug: "a",
        startedAt: "2026-10-20T16:00:00Z",
        toolNames: ["write_file"],
        harnessNodeName: "design"
      }),
      trace("child", {
        harnessFeatureSlug: "a",
        startedAt: "2026-10-21T11:00:00Z",
        traceKind: "subagent",
        toolUsage: [{ name: "edit_file", count: 2 }]
      }),
      trace("edit", {
        harnessFeatureSlug: "b",
        startedAt: "2026-10-21T11:00:00Z",
        toolUsage: [{ name: "edit_file", count: 1 }]
      }),
      trace("shell", { harnessFeatureSlug: "b", toolNames: ["execute"] }),
      trace("old", { harnessFeatureSlug: "b", startedAt: "2026-09-01T09:00:00Z" }),
      trace("other", { harnessFeatureSlug: "a", harnessProjectId: "q" })
    ]
    for (const includeStages of [false, true]) {
      const h = harness(events, traces, true)
      const data = await fetchRunAnalysis({ ...scope("executed"), includeStages }, h.query)
      const all = filterRunAnalysis(data, DEFAULT_RUN_ANALYSIS_FILTERS, "effectiveDays", true)
      expect(
        all.map(({ row }) => [row.projectId, row.featureSlug, row.activeDays, row.effectiveDays])
      ).toEqual([
        ["p", "b", 4, 3],
        ["p", "a", 2, 1],
        ["q", "a", 1, 0]
      ])
      expect(all[0].row.codeStats?.generatedLines).toBe(30)
      const groups = groupRunAnalysis(data, all, "activeDays", false)
      expect(groups.map(({ row }) => [row.projectId, row.activeDays, row.effectiveDays])).toEqual([
        ["q", 1, 0],
        ["p", 5, 3]
      ])
      expect(h.peak()).toBeLessThanOrEqual(2)
      const filters = {
        ...DEFAULT_RUN_ANALYSIS_FILTERS,
        numeric: {
          activeDays: { operator: "gte", value: 5 },
          effectiveDays: { operator: "between", value: 2, upper: 3 }
        }
      } as const
      expect(filterRunAnalysis(data, filters, "activeDays", true)).toHaveLength(0)
      expect(filterRunAnalysis(data, filters, "activeDays", true, "project")).toHaveLength(2)
      if (!includeStages) continue
      const { buffer } = buildRunAnalysisWorkbook(data, {
        mode: "project",
        filters,
        sort: "activeDays",
        desc: true
      })
      const book = XLSX.read(buffer, { type: "buffer" })
      const rows = (name: string) => XLSX.utils.sheet_to_json<Doc>(book.Sheets[name])
      expect(rows("项目汇总")).toMatchObject([{ 活跃运行天数: 5, 有效运行天数: 3 }])
      for (const name of ["匹配特性", "插件-plugin"]) {
        expect(rows(name).map((r) => [r.特性名称, r.活跃运行天数, r.有效运行天数])).toEqual([
          ["b", 4, 3],
          ["a", 2, 1]
        ])
      }
    }
  })

  it("未关联特性、测试代码和写入重叠只计一天，不改变采纳统计", async () => {
    const h = harness(
      [
        snapshot("p", ["same", "empty"]),
        {
          room: "allowed",
          eventName: "code_test_gen",
          eventTime: "2026-10-22T02:00:00Z",
          properties: { harnessProjectId: "p", lineCount: 40 }
        }
      ],
      [
        trace("root", { toolNames: ["edit_file"] }),
        trace("no-feature", { harnessFeatureSlug: undefined })
      ],
      true
    )
    const data = await fetchRunAnalysis(scope(), h.query)
    expect(data.rows.find((r) => r.featureSlug === null)).toMatchObject({
      activeDays: 1,
      effectiveDays: 1,
      codeStats: null
    })
    expect(data.rows.find((r) => r.featureSlug === "empty")).toMatchObject({
      activeDays: 0,
      effectiveDays: 0
    })
    const matching = filterRunAnalysis(
      data,
      { ...DEFAULT_RUN_ANALYSIS_FILTERS, keyword: "empty" },
      "activeDays",
      true
    )
    expect(groupRunAnalysis(data, matching, "activeDays", true)[0].row).toMatchObject({
      activeDays: 1,
      effectiveDays: 1
    })
  })

  it("按项目、特性和开始阶段分别计数，保留未知阶段和历史字段覆盖数", async () => {
    const h = harness(
      [
        snapshot("p", ["same", "excluded"], {
          adapterName: "插件",
          adapterVersion: "1",
          workflowStageNames: ["design", "test", "deploy"]
        }),
        snapshot("q", ["same"], { adapterName: "插件", adapterVersion: "2" }),
        snapshot("r", ["same"])
      ],
      [
        trace("a", {
          harnessNodeName: "design",
          harnessNodeStatus: "已完成",
          hasCodeAttributedSkill: false
        }),
        trace("b", {
          harnessNodeName: "design",
          harnessNodeStatus: "进行中",
          hasCodeAttributedSkill: true,
          harnessProjectId: "q"
        }),
        trace("legacy", { harnessFeatureSlug: undefined }),
        trace("other-feature", { harnessFeatureSlug: "excluded", harnessNodeName: "dev" }),
        trace("child", { traceKind: "subagent", harnessNodeName: "design" }),
        trace("timer", { triggerSource: "scheduler", harnessNodeName: "test" }),
        trace("new-after-list", { startedAt: "2026-10-26T00:00:00Z", harnessNodeName: "deploy" }),
        trace("outside", { room: "other", harnessNodeName: "design" }),
        trace("unselected-project", { harnessProjectId: "r", harnessNodeName: "design" })
      ],
      true
    )
    const list = await fetchRunAnalysis(scope(), h.query)
    const { rows, workflowStageNamesByProject } = await fetchRunAnalysis(
      { ...scope(), includeStages: true },
      h.query
    )
    expect(workflowStageNamesByProject?.p).toEqual(["design", "test", "deploy"])
    for (const { stageTurns, ...row } of rows) {
      expect(row).toEqual(
        list.rows.find((r) => r.projectId === row.projectId && r.featureSlug === row.featureSlug)
      )
      expect(stageTurns?.reduce((sum, stage) => sum + stage.conversationCount, 0)).toBe(
        row.conversationCount
      )
    }
    const stages = rows.find(
      (row) => row.projectId === "p" && row.featureSlug === "same"
    )!.stageTurns
    expect(stages).toHaveLength(3)
    expect(stages).toEqual(
      expect.arrayContaining([
        {
          nodeName: "design",
          conversationCount: 1,
          completedNodeConversationCount: 1,
          unattributedSkillConversationCount: 1
        },
        {
          nodeName: "test",
          conversationCount: 0,
          completedNodeConversationCount: 0,
          unattributedSkillConversationCount: 0
        },
        {
          nodeName: "deploy",
          conversationCount: 1,
          completedNodeConversationCount: null,
          unattributedSkillConversationCount: null
        }
      ])
    )
    expect(rows.find((row) => row.featureSlug === null)?.stageTurns).toMatchObject([
      { nodeName: null, conversationCount: 1 }
    ])
    expect(rows.find((row) => row.projectId === "q")?.stageTurns).toMatchObject([
      {
        nodeName: "design",
        conversationCount: 1,
        completedNodeConversationCount: 0,
        unattributedSkillConversationCount: 0
      }
    ])
  })
  it("逐页读取所有阶段和项目，保留未上报阶段并按同一批记录计算特性汇总", async () => {
    const projects = Array.from({ length: RUN_ANALYSIS_BATCH_SIZE + 1 }, (_, i) =>
      snapshot("p" + i, ["same"])
    )
    const h = harness(
      projects,
      [
        ...Array.from({ length: 501 }, (_, i) =>
          trace("t" + i, { harnessProjectId: "p0", harnessNodeName: "阶段" + i })
        ),
        trace("legacy", {
          harnessProjectId: "p0",
          harnessNodeStatus: "已完成",
          hasCodeAttributedSkill: false
        }),
        trace("last", { harnessProjectId: "p" + RUN_ANALYSIS_BATCH_SIZE, harnessNodeName: "阶段0" })
      ],
      true
    )
    const data = await fetchRunAnalysis({ ...scope("executed"), includeStages: true }, h.query)
    expect(data.rows).toHaveLength(2)
    const first = data.rows.find((r) => r.projectId === "p0")!
    expect(first.stageTurns).toHaveLength(502)
    expect(first).toMatchObject({
      conversationCount: 502,
      completedNodeConversationCount: 1,
      unattributedSkillConversationCount: 1,
      totalDurationMs: 502 * 60000,
      toolCalls: 1004,
      modelCalls: 502
    })
    expect(data.rows.find((r) => r.projectId !== "p0")?.stageTurns).toMatchObject([
      { nodeName: "阶段0", conversationCount: 1 }
    ])
    expect(h.peak()).toBeLessThanOrEqual(2)
  })
  it("导出按最新权限和全量执行名单重新计算，排除测试项目并保留范围内特性的累计数据", async () => {
    const events = [
      snapshot("p", ["same"], { adapterName: "新插件" }),
      snapshot("other", ["same"], { isTestProject: true })
    ]
    const h = harness(events, [
      trace("a", {
        harnessNodeName: "开发",
        harnessNodeStatus: "已完成",
        hasCodeAttributedSkill: true
      }),
      trace("b", {
        startedAt: "2026-08-01T00:00:00Z",
        harnessNodeName: "设计",
        hasCodeAttributedSkill: false
      }),
      trace("c", { room: "other", harnessNodeName: "其他室" }),
      trace("d", { harnessProjectId: "other", harnessNodeName: "测试项目" })
    ])
    const result = await fetchRunAnalysis({ ...scope("executed"), includeStages: true }, h.query)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({
      adapterName: "新插件",
      conversationCount: 2,
      completedNodeConversationCount: 1,
      unattributedSkillConversationCount: 1
    })
    expect(result.rows[0].stageTurns?.map((t) => t.nodeName).sort()).toEqual(["开发", "设计"])
  })
  it("读取项目编号与精益关联标记，历史缺失保留为空，未归因特性也继承项目属性", async () => {
    const h = harness(
      [
        snapshot("p", ["same"], { projectCode: "001234", projectFromLean: true }),
        snapshot("q", ["same"], { projectCode: "LOCAL-1", projectFromLean: false }),
        snapshot("legacy", ["same"])
      ],
      [trace("unbound", { harnessFeatureSlug: undefined })]
    )
    const result = await fetchRunAnalysis(scope(), h.query)
    expect(result.rows.filter((row) => row.projectId === "p")).toHaveLength(2)
    for (const row of result.rows.filter((row) => row.projectId === "p"))
      expect(row).toMatchObject({ projectCode: "001234", projectFromLean: true })
    expect(result.rows.find((row) => row.projectId === "q")).toMatchObject({
      projectCode: "LOCAL-1",
      projectFromLean: false
    })
    expect(result.rows.find((row) => row.projectId === "legacy")).toMatchObject({
      projectCode: null,
      projectFromLean: null
    })
    expect(h.requests[0].body.aggs.rows.aggs.snapshot.top_hits._source.includes).toEqual(
      expect.arrayContaining(["properties.projectCode", "properties.projectFromLean"])
    )
  })
  it("独立统计节点完成后与无 Skill 归因的主轮次；继承、重叠、缺失和子代理各按其口径", async () => {
    const h = harness(
      [snapshot("p", ["same"])],
      [
        trace("empty", { harnessNodeStatus: "已完成", hasCodeAttributedSkill: false }),
        trace("missing", { usedSkills: undefined }),
        trace("used", {
          harnessNodeStatus: "已完成",
          usedSkills: ["skill-v1"],
          hasCodeAttributedSkill: true
        }),
        trace("inherited", {
          harnessNodeStatus: "已完成",
          usedSkills: [],
          hasCodeAttributedSkill: true
        }),
        trace("no-attribution", { harnessNodeStatus: "进行中", hasCodeAttributedSkill: false }),
        trace("heartbeat", {
          triggerSource: "heartbeat",
          harnessNodeStatus: "已完成",
          hasCodeAttributedSkill: false
        }),
        ...[1, 2, 3].map((i) =>
          trace(`child${i}`, {
            traceKind: "subagent",
            harnessNodeStatus: "已完成",
            hasCodeAttributedSkill: false,
            parentTraceId: "empty",
            subagentThreadId: "worker",
            subagentRunId: `worker:turn:${i}`,
            subagentKind: "coordinator_worker"
          })
        ),
        trace("workflow-summary", { traceKind: "workflow_run", parentTraceId: "used" })
      ]
    )
    const { rows } = await fetchRunAnalysis(scope(), h.query)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      conversationCount: 5,
      noSkillConversationCount: 4,
      completedNodeConversationCount: 3,
      unattributedSkillConversationCount: 2,
      subagentCount: 1,
      subagentTurns: 3,
      totalDurationMs: 300_000
    })
    const roundDocs = h.requests.find(
      (req) => req.index === "trace" && req.body.aggs?.rows?.aggs?.main_agent_conversations
    )!.matches
    for (const [metric, expected] of [
      ["completedNode", ["empty", "used", "inherited"]],
      ["unattributedSkill", ["empty", "no-attribution"]]
    ] as const) {
      expect(
        roundDocs
          .filter((doc) =>
            runAnalysisSessionMetricFilters(metric).every((filter) => matches(doc, filter))
          )
          .map((doc) => doc.traceId)
      ).toEqual(expected)
    }
    expect(h.peak()).toBeLessThanOrEqual(2)
  })

  it("归因字段缺失时保留未知，项目内的空特性不把未知汇总为零", async () => {
    const h = harness(
      [snapshot("p", ["same", "empty"])],
      [trace("legacy", { harnessNodeStatus: "已完成" })]
    )
    const data = await fetchRunAnalysis(scope(), h.query)
    const matches = filterRunAnalysis(data, DEFAULT_RUN_ANALYSIS_FILTERS, "idle", true)
    const project = groupRunAnalysis(data, matches, "idle", true)[0]
    expect(project.row).toMatchObject({
      completedNodeConversationCount: 1,
      unattributedSkillConversationCount: null
    })
    expect(
      runAnalysisExportRows(data, matches).find((row) => row.特性名称 === "same")
    ).toMatchObject({ "节点完成后主对话（次）": 1, "无 Skill 归因主对话（次）": null })
  })
  it("先选本期执行特性再读累计数据，保留以前的执行边界而不扫描无关特性", async () => {
    const old = "2026-09-01T00:00:00Z"
    const h = harness(
      [snapshot("p", ["same", "dormant"]), snapshot("q", ["same"])],
      [
        trace("old", { startedAt: old, endedAt: "2026-09-01T00:02:00Z" }),
        trace("current"),
        trace("unrelated-feature", { harnessFeatureSlug: "dormant", startedAt: old, endedAt: old }),
        trace("unrelated-project", { harnessProjectId: "q", startedAt: old, endedAt: old })
      ]
    )
    const result = await fetchRunAnalysis(scope("executed"), h.query)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({
      projectId: "p",
      featureSlug: "same",
      conversationCount: 2,
      firstExecutedAt: new Date(old).toISOString()
    })
    const lifetime = h.requests.filter(
      (r) => r.index === "trace" && r.body.aggs.rows.aggs.first_execution
    )
    expect(lifetime.length).toBeGreaterThan(0)
    expect(lifetime.flatMap((r) => r.matches.map((d) => d.traceId))).not.toContain(
      "unrelated-feature"
    )
    expect(lifetime.flatMap((r) => r.matches.map((d) => d.traceId))).not.toContain(
      "unrelated-project"
    )
  })

  it("相同slug跨项目不混合，未关联特性保留，权限和测试项目范围在查询前生效", async () => {
    const h = harness(
      [
        snapshot("p", ["same"]),
        snapshot("q", ["same"]),
        snapshot("test", ["same"], { isTestProject: true }),
        { ...snapshot("hidden", ["same"]), room: "denied" }
      ],
      [
        trace("p"),
        trace("q", { harnessProjectId: "q", usedSkills: ["s"] }),
        trace("none", { harnessFeatureSlug: undefined }),
        trace("t", { harnessProjectId: "test" }),
        trace("hidden", { harnessProjectId: "hidden", room: "denied" })
      ]
    )
    const result = await fetchRunAnalysis(scope(), h.query)
    expect(result.rows.map((r) => [r.projectId, r.featureSlug])).toEqual(
      expect.arrayContaining([
        ["p", "same"],
        ["q", "same"],
        ["p", null]
      ])
    )
    expect(result.rows).toHaveLength(3)
    expect(result.rows.find((r) => r.projectId === "q")?.noSkillConversationCount).toBe(0)
    expect(
      h.requests.filter((r) => r.index === "trace").flatMap((r) => r.matches.map((d) => d.traceId))
    ).not.toEqual(expect.arrayContaining(["t", "hidden"]))
  })

  it("特性超出500桶后完整补齐，所有统计请求并发不超过2，不获取Trace正文", async () => {
    const slugs = Array.from({ length: 1001 }, (_, i) => `f${String(i).padStart(4, "0")}`)
    const h = harness(
      [snapshot("p", slugs)],
      slugs.map((slug, i) =>
        trace(`t${i}`, {
          harnessFeatureSlug: slug,
          toolNames: i === 1000 ? ["write_file"] : ["read_file"]
        })
      ),
      true
    )
    const result = await fetchRunAnalysis(scope(), h.query)
    expect(result.rows).toHaveLength(1001)
    expect(result.rows.reduce((n, r) => n + r.noSkillConversationCount, 0)).toBe(1001)
    expect(result.rows.at(-1)?.featureSlug).toBe("f1000")
    expect(result.rows.at(-1)?.effectiveDays).toBe(1)
    expect(result.rows[0].projectRunDays).toEqual({ activeDays: 1, effectiveDays: 1 })
    expect(h.peak()).toBeLessThanOrEqual(2)
    expect(h.requests.length).toBeLessThan(15)
  })

  it("日期桶过多时缩小失败页，沿用游标且不重算已完成页", async () => {
    const slugs = Array.from({ length: 503 }, (_, i) => String(i).padStart(3, "0"))
    const h = harness(
      [snapshot("p", slugs)],
      slugs.map((slug) =>
        trace(slug, {
          harnessFeatureSlug: slug,
          toolNames: ["edit_file"],
          startedAt: slug === "502" ? "2026-10-23T01:00:00Z" : "2026-10-22T01:00:00Z"
        })
      ),
      true
    )
    const pages: Doc[] = []
    const data = await fetchRunAnalysis(scope(), async (index, body: Doc) => {
      const { composite, aggs } = body.aggs.rows
      if (aggs.execution_days && composite.sources.length === 2) {
        pages.push(composite)
        if (composite.after && composite.size > 250) {
          throw new Error("ES 400", { cause: { message: "too_many_buckets_exception" } })
        }
      }
      return h.query(index, body)
    })
    expect(pages.map((p) => [p.size, p.after?.feature])).toEqual([
      [500, undefined],
      [500, "499"],
      [250, "499"],
      [250, "502"]
    ])
    expect(data.rows.reduce((n, r) => n + r.traceCount, 0)).toBe(503)
    expect(data.rows[0].projectRunDays).toEqual({ activeDays: 2, effectiveDays: 2 })
  })

  it("老索引不支持嵌套工具统计时仍按 toolNames 识别写入，其他错误不能降级为零", async () => {
    const h = harness(
      [snapshot("p", ["same"])],
      [trace("write", { toolNames: ["edit_file"] })],
      true
    )
    let rejected = 0
    const data = await fetchRunAnalysis(scope(), async (index, body: Doc) => {
      if (JSON.stringify(body).includes('"nested"')) {
        rejected++
        throw new Error("ES 400", {
          cause: { message: "[nested] nested object under path [toolUsage] is not of nested type" }
        })
      }
      return h.query(index, body)
    })
    expect(rejected).toBe(1)
    expect(data.rows[0]).toMatchObject({ activeDays: 1, effectiveDays: 1 })
    await expect(
      fetchRunAnalysis(scope(), async (index, body: Doc) => {
        const result: Doc = await h.query(index, body)
        for (const b of result.aggregations.rows.buckets) if (b.writes) delete b.writes.days
        return result
      })
    ).rejects.toThrow("运行天数聚合缺失")
  })

  it("采纳率保留未测量分母，Vibe占比排除未归因；项目比率按行数加权且导出不限当前页", async () => {
    const event = (name: string, feature: string, props: Doc) => ({
      eventName: name,
      room: "allowed",
      properties: { harnessProjectId: "p", harnessFeatureSlug: feature, ...props }
    })
    const h = harness(
      [
        snapshot("p", ["same", "small", "empty"]),
        event("code_gen", "same", { lineCount: 600 }),
        event("code_adopt", "same", {
          generatedLineCount: 200,
          effectiveGeneratedLineCount: 150,
          adoptedLineCount: 100,
          harnessNodeStatus: "进行中",
          usedSkills: ["skill"]
        }),
        event("code_adopt", "same", {
          generatedLineCount: 200,
          effectiveGeneratedLineCount: 150,
          adoptedLineCount: 50,
          harnessNodeStatus: "进行中"
        }),
        event("code_adopt", "same", {
          generatedLineCount: 100,
          effectiveGeneratedLineCount: 50,
          adoptedLineCount: 25
        }),
        event("code_gen", "small", { lineCount: 10 }),
        event("code_adopt", "small", {
          generatedLineCount: 10,
          effectiveGeneratedLineCount: 10,
          adoptedLineCount: 10,
          harnessNodeStatus: "进行中",
          usedSkills: ["skill"]
        })
      ],
      [trace("root")]
    )
    const data = await fetchRunAnalysis(scope(), h.query)
    const main = data.rows.find((r) => r.featureSlug === "same")!
    expect(main.codeStats).toMatchObject({
      unmeasuredGeneratedLines: 100,
      inclusiveEffectiveGeneratedLines: 450,
      adoptedLines: 175
    })
    expect(main.codeStats!.inclusiveAdoptionRate).toBeCloseTo(175 / 450)
    expect(main.vibeAdoptedShare).toBeCloseTo(1 / 3)
    expect(data.rows.find((r) => r.featureSlug === "empty")!.codeStats).toBeNull()
    const matches = filterRunAnalysis(data, { ...DEFAULT_RUN_ANALYSIS_FILTERS }, "adoption", false)
    const projects = groupRunAnalysis(data, matches, "adoption", false)
    expect(projects).toHaveLength(1)
    expect(projects[0].row.codeStats!.inclusiveAdoptionRate).toBeCloseTo(185 / 460)
    expect(matches.at(-1)?.row.featureSlug).toBe("empty")
    expect(runAnalysisExportRows(data, matches)).toHaveLength(3)
    const low = filterRunAnalysis(
      data,
      {
        ...DEFAULT_RUN_ANALYSIS_FILTERS,
        numeric: {
          adoptionRate: { operator: "lte", value: 0.5 },
          codeLines: { operator: "gte", value: 100 }
        }
      },
      "adoption",
      false
    )
    expect(low.map((m) => m.row.featureSlug)).toEqual(["same"])
  })

  it("同一子代理出现在多个特性时，项目汇总仍只算一个", async () => {
    const h = harness(
      [snapshot("p", ["a", "b"])],
      ["a", "b"].map((slug) =>
        trace(slug, {
          harnessFeatureSlug: slug,
          traceKind: "subagent",
          subagentThreadId: "shared-worker",
          subagentKind: "task"
        })
      )
    )
    const data = await fetchRunAnalysis(scope(), h.query)
    expect(data.rows.map((r) => r.subagentCount)).toEqual([1, 1])
    const matches = filterRunAnalysis(data, { ...DEFAULT_RUN_ANALYSIS_FILTERS }, "span", false)
    expect(groupRunAnalysis(data, matches, "span", false)[0].row.subagentCount).toBe(1)
  })
})

it("survives null-dropping gateways across all child key combinations and >500 buckets", async () => {
  const traces: Doc[] = []
  for (const feature of [undefined, "same"])
    for (const kind of [undefined, "task"])
      for (const hasThread of [false, true])
        for (let i = 0; i < 501; i++)
          traces.push(
            trace(`t${traces.length}`, {
              harnessFeatureSlug: feature,
              traceKind: "subagent",
              subagentKind: kind,
              subagentThreadId: hasThread ? `child${i}` : undefined
            })
          )
  const h = harness([snapshot("p", ["same"])], traces, true)
  const result = await fetchRunAnalysis(scope(), h.query)
  expect(result.rows).toHaveLength(2)
  for (const row of result.rows) {
    expect(row.subagentTurns).toBe(2004)
    expect(row.subagentCount).toBe(501)
    expect(row.projectSubagentCount).toBe(501)
    expect(row.subagentKinds).toEqual({ task: 1002, 未记录类型: 1002 })
  }
  expect(h.peak()).toBeLessThanOrEqual(2)
  // 2 snapshot pages + 4 metric pages + 2 empty code partitions + 20 child pages.
  expect(h.requests).toHaveLength(28)
  for (const { body } of h.requests) {
    const composite = body.aggs.rows?.composite
    expect(JSON.stringify(body)).not.toContain("missing_bucket")
    if (composite?.after) {
      expect(Object.values(composite.after).every((v) => typeof v === "string")).toBe(true)
      expect(Object.keys(composite.after)).toHaveLength(composite.sources.length)
    }
  }
})

it("reproduces the reported four-source 400 when thread and kind cursor keys are dropped", async () => {
  const h = harness([], [trace("legacy", { traceKind: "subagent" })], true)
  await expect(
    h.query("trace", {
      size: 0,
      query: { match_all: {} },
      aggs: {
        rows: {
          composite: {
            size: 500,
            sources: [
              { project: { terms: { field: "harnessProjectId" } } },
              { feature: { terms: { field: "harnessFeatureSlug", missing_bucket: true } } },
              { thread: { terms: { field: "subagentThreadId", missing_bucket: true } } },
              { kind: { terms: { field: "subagentKind", missing_bucket: true } } }
            ],
            after: { project: "p", feature: "same", thread: null, kind: null }
          }
        }
      }
    })
  ).rejects.toThrow("[after] has 2 value(s) but [sources] has 4")
})
