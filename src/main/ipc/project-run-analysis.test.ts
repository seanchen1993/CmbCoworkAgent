import { describe, expect, it, vi } from "vitest"
import {
  fetchRunAnalysis,
  fetchRunAnalysisSessions,
  fetchRunAnalysisStages,
  fetchRunAnalysisTrace,
  fetchRunAnalysisThread,
  forEachRunAnalysisBucket,
  noSkillMainConversationFilter,
  readRunAnalysisMetrics,
  RUN_ANALYSIS_BATCH_SIZE,
  RUN_ANALYSIS_PAGE_SIZE,
  type RunAnalysisScope
} from "./project-run-analysis"

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Heterogeneous ES query/aggregation fixtures are interpreted by these tests.
type Json = Record<string, any>
const range = { from: "2026-10-01T00:00:00.000Z", to: "2026-10-31T00:00:00.000Z" }
const page = (buckets: Json[], after?: Json) => ({
  aggregations: { rows: { buckets, ...(after ? { after_key: after } : {}) } }
})
const scope: RunAnalysisScope = {
  eventIndex: "events",
  traceIndex: "traces",
  snapshotFilters: [{ term: { eventName: "harness.project.snapshot" } }],
  traceFilters: [{ term: { upperOrgLv1: "allowed" } }],
  codeFilters: [{ term: { eventName: "code_gen" } }],
  codeAggs: {},
  range,
  membership: "active"
}

describe("runtime analysis complete bounded scalar aggregation", () => {
  it("enumerates >500 named stages and missing stages without nullable cursors", async () => {
    const first = Array.from({ length: RUN_ANALYSIS_PAGE_SIZE }, (_, i) => ({
      key: { stage: `s${i}` }
    }))
    const query = vi
      .fn()
      .mockResolvedValueOnce(page(first, { stage: "s499" }))
      .mockResolvedValueOnce(page([{ key: { stage: "tail" } }]))
      .mockResolvedValueOnce({ aggregations: { missing: { doc_count: 2 } } })
    const rows = await fetchRunAnalysisStages(query, "trace", [], range)
    expect(rows).toHaveLength(502)
    expect(query.mock.calls[1][1].aggs.rows.composite.after).toEqual({ stage: "s499" })
    expect(rows.at(-1)?.nodeName).toBeNull()
    expect(JSON.stringify(query.mock.calls)).not.toContain("missing_bucket")
  })
  it.each([
    [{ timed_out: true }, "未完整"],
    [{ _shards: { failed: 1 } }, "未完整"],
    [{ aggregations: { rows: {} } }, "缺失"],
    [{ aggregations: { rows: { buckets: [], sum_other_doc_count: 1 } } }, "截断"]
  ])("fails closed on partial ES results %j", async (result, message) => {
    await expect(
      forEachRunAnalysisBucket(
        async () => result,
        "trace",
        [],
        [{ project: { terms: { field: "project" } } }],
        {},
        () => {}
      )
    ).rejects.toThrow(message)
  })
  it("rejects repeated keys and repeated composite cursors", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce(page([{ key: { feature: "a" } }], { feature: "same" }))
      .mockResolvedValueOnce(page([{ key: { feature: "b" } }], { feature: "same" }))
    await expect(
      forEachRunAnalysisBucket(
        query,
        "trace",
        [],
        [{ feature: { terms: { field: "feature", missing_bucket: true } } }],
        {},
        () => {}
      )
    ).rejects.toThrow("未前进")
    const duplicate = vi
      .fn()
      .mockResolvedValueOnce(page([{ key: { feature: "a" } }], { feature: "a" }))
      .mockResolvedValueOnce(page([{ key: { feature: "a" } }]))
    await expect(
      forEachRunAnalysisBucket(
        duplicate,
        "trace",
        [],
        [{ feature: { terms: { field: "feature" } } }],
        {},
        () => {}
      )
    ).rejects.toThrow("重复数据")
  })
  it("rejects a full page without a cursor instead of silently truncating", async () => {
    const query = async () =>
      page(Array.from({ length: 500 }, (_, i) => ({ key: { stage: String(i) } })))
    await expect(fetchRunAnalysisStages(query, "trace", [], range)).rejects.toThrow("游标缺失")
  })
  it("uses indexed Skill existence under the shared main-Agent filter, with no scripts/raw data", () => {
    const filter = noSkillMainConversationFilter() as Json
    expect(filter.bool.must_not).toEqual([{ exists: { field: "usedSkills" } }])
    expect(JSON.stringify(filter)).toContain("triggerSource")
    expect(JSON.stringify(filter)).toContain("traceKind")
    expect(JSON.stringify(filter)).not.toContain("script")
  })
  it("preserves unknown boundaries/duration/cost while known zero remains zero", () => {
    expect(readRunAnalysisMetrics({ doc_count: 1, execution_duration: {} })).toMatchObject({
      firstExecutedAt: null,
      lastExecutedAt: null,
      lastEndedAt: null,
      executionSpanMs: null,
      totalDurationMs: null,
      toolCalls: null,
      modelCalls: null
    })
    expect(
      readRunAnalysisMetrics({
        main_agent_conversations: { doc_count: 1, duration: { count: 1, sum: 0 } },
        tool_calls: { count: 1, sum: 0 }
      })
    ).toMatchObject({ totalDurationMs: 0, toolCalls: 0, modelCalls: null })
  })
  it("batches 201 projects into 200+1 and never has more than two in-flight aggregations", async () => {
    let inFlight = 0,
      max = 0
    const requests: Json[] = []
    const query = vi.fn(async (index: string, body: Json) => {
      const agg = body.aggs.rows
      if (agg.snapshot) throw new Error("unexpected")
      if (agg.aggs.snapshot)
        return page(
          Array.from({ length: 201 }, (_, i) => ({
            key: { project: `p${i}` },
            snapshot: {
              hits: {
                hits: [
                  {
                    _source: {
                      eventTime: range.to,
                      properties: {
                        projectId: `p${i}`,
                        name: `P${i}`,
                        featureCount: 1,
                        features: [{ slug: "same" }]
                      }
                    }
                  }
                ]
              }
            }
          }))
        )
      requests.push({ index, body })
      inFlight++
      max = Math.max(max, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight--
      return page([])
    })
    const data = await fetchRunAnalysis(scope, query)
    expect(data.rows).toHaveLength(201)
    expect(data.featureCount).toBe(201)
    expect(data.projectCount).toBe(201)
    expect(max).toBe(2)
    expect(requests).toHaveLength(8)
    const batchSizes = requests
      .map(({ body }) =>
        body.query.bool.filter.find(
          (f: Json) => f.terms?.harnessProjectId || f.terms?.["properties.harnessProjectId"]
        )
      )
      .map((f: Json) => Object.values(f.terms)[0] as string[])
      .map((v) => v.length)
    expect(batchSizes).toEqual([...Array(4).fill(RUN_ANALYSIS_BATCH_SIZE), ...Array(4).fill(1)])
    for (const { body } of requests) {
      expect(body.size).toBe(0)
      expect(JSON.stringify(body)).not.toContain("_raw")
      expect(body.aggs.rows.composite.size).toBe(500)
    }
  })
})

describe("partial historical child observability", () => {
  it("counts all observable child-type turns while only stable threads contribute to deduplicated agents", async () => {
    const query = async (index: string, body: Json) => {
      const agg = body.aggs.rows
      if (agg.aggs.snapshot)
        return page([
          {
            key: { project: "p" },
            snapshot: {
              hits: {
                hits: [{ _source: { properties: { projectId: "p", features: [{ slug: "f" }] } } }]
              }
            }
          }
        ])
      if (index === "events") return page([])
      const names = agg.composite.sources.flatMap((s: Json) => Object.keys(s))
      const missingFields = body.query.bool.filter.flatMap((f: Json) =>
        (f.bool?.must_not ?? []).map((q: Json) => q.exists?.field).filter(Boolean)
      )
      if (missingFields.includes("harnessFeatureSlug") || missingFields.includes("subagentKind"))
        return page([])
      if (!agg.aggs.first_execution) {
        const key: Json = { project: "p", feature: "f", kind: "task" }
        if (names.includes("thread")) key.thread = "child"
        return page([{ key, doc_count: names.includes("thread") ? 3 : 1 }])
      }
      return page([
        {
          key: { project: "p", feature: "f" },
          doc_count: 5,
          execution_days: { buckets: [] },
          writes: { days: { buckets: [] } },
          children: { doc_count: 4, identified: { doc_count: 3 } }
        }
      ])
    }
    const data = await fetchRunAnalysis(scope, query)
    expect(data.rows[0]).toMatchObject({
      subagentCount: 1,
      projectSubagentCount: 1,
      subagentTurns: 4,
      subagentIdentifiedTraceCount: 3,
      subagentKinds: { task: 4 }
    })
  })
})

describe("runtime analysis cursor session drilldown", () => {
  const request = { projectId: "p", featureSlug: "f", metric: "noSkill" as const }
  it.each([1, { value: 1, relation: "eq" }])(
    "reads scalar session headers with total %j and the identical main-Agent/no-Skill filter",
    async (total) => {
      const query = vi.fn(async () => ({
        hits: {
          total,
          hits: [
            {
              _source: {
                traceId: "trace",
                threadId: "thread",
                startedAt: range.from,
                usedSkills: []
              }
            }
          ]
        }
      }))
      const data = await fetchRunAnalysisSessions(
        query,
        "traces",
        [{ term: { harnessProjectId: "p" } }],
        request
      )
      expect(data.rows).toHaveLength(1)
      expect(data.total).toBe(1)
      const body = (query.mock.calls as unknown as [string, Json][])[0][1]
      expect(body.query.bool.filter).toContainEqual(noSkillMainConversationFilter())
      expect(body._source.includes).not.toContain("_raw")
      expect(body.size).toBe(50)
    }
  )
  it("preserves a null sort value and rejects repeated/missing cursors or lower-bound totals", async () => {
    const hits = Array.from({ length: 50 }, (_, i) => ({
      _source: { traceId: `t${i}` },
      sort: [null, `t${i}`]
    }))
    const query = async () => ({ hits: { total: { value: 51, relation: "eq" }, hits } })
    const data = await fetchRunAnalysisSessions(query, "traces", [], request)
    expect(data.after).toEqual([null, "t49"])
    await expect(
      fetchRunAnalysisSessions(query, "traces", [], { ...request, after: data.after })
    ).rejects.toThrow("未前进")
    await expect(
      fetchRunAnalysisSessions(
        async () => ({ hits: { total: { value: 10000, relation: "gte" }, hits: [] } }),
        "traces",
        [],
        request
      )
    ).rejects.toThrow("未完整")
  })
})

describe("precise complete conversation lookup", () => {
  it.each([1, { value: 1, relation: "eq" }])(
    "reads a precise complete conversation with total %j and identical metric filters",
    async (total) => {
      const query = vi.fn(async () => ({
        hits: {
          total,
          hits: [{ _source: { traceId: "late-in-long-thread", _raw: "complete" } }]
        }
      }))
      const request = {
        projectId: "p",
        featureSlug: "f",
        traceId: "late-in-long-thread",
        metric: "noSkill" as const
      }
      const result = await fetchRunAnalysisTrace(
        query,
        "trace",
        [{ term: { harnessProjectId: "p" } }, { term: { harnessFeatureSlug: "f" } }],
        request,
        ["_raw", "traceId"],
        (hit) => hit._source
      )
      expect(result).toEqual({ traceId: "late-in-long-thread", _raw: "complete" })
      const body = (query.mock.calls as unknown as [string, Json][])[0][1]
      expect(body.size).toBe(2)
      expect(body.query.bool.filter).toContainEqual({ term: { traceId: request.traceId } })
      expect(body.query.bool.filter).toContainEqual(noSkillMainConversationFilter())
      expect(body).not.toHaveProperty("from")
    }
  )
  it("rejects missing or ambiguous evidence and failed shards", async () => {
    const request = { projectId: "p", featureSlug: "f", traceId: "t" }
    for (const raw of [
      { hits: { total: { value: 0, relation: "eq" }, hits: [] } },
      { hits: { total: { value: 2, relation: "eq" }, hits: [{}, {}] } },
      { hits: { total: 0, hits: [] } },
      { hits: { total: 2, hits: [{}, {}] } },
      { hits: { total: -1, hits: [{}] } },
      { hits: { total: { value: 1, relation: "gte" }, hits: [{}] } },
      { _shards: { failed: 1 } }
    ]) {
      await expect(
        fetchRunAnalysisTrace(
          async () => raw,
          "trace",
          [],
          request,
          ["_raw"],
          (hit) => hit
        )
      ).rejects.toThrow()
    }
  })
})

describe("project analysis thread drilldown", () => {
  const request = {
    projectId: "p",
    featureSlug: "f",
    nodeName: "dev",
    metric: "noSkill" as const,
    traceId: "t201"
  }
  const projectFilters = [{ term: { harnessProjectId: "p" } }, { term: { upperOrgLv1: "本室" } }]
  const options = {
    index: "trace",
    projectFilters,
    request,
    sourceIncludes: ["_raw"],
    normalize: (hit: Json) => hit._source as { traceId: string },
    isResponseTooLarge: () => false
  }
  it("validates the selected round, then includes other stages and Skill rounds through the last page", async () => {
    const rows = Array.from({ length: 205 }, (_, i) => ({
      _source: { traceId: `t${i}`, usedSkills: i === 201 ? [] : ["skill"] },
      sort: [i, `t${i}`]
    }))
    const query = async (_index: string, body: Json) => {
      if (body.track_total_hits) {
        expect(body.query.bool.filter).toEqual([
          ...projectFilters,
          { term: { harnessFeatureSlug: "f" } },
          { term: { harnessNodeName: "dev" } },
          noSkillMainConversationFilter(),
          { term: { traceId: "t201" } }
        ])
        return {
          hits: {
            total: 1,
            hits: [
              { _source: { threadId: "child", parentThreadId: "parent", rootThreadId: "root" } }
            ]
          }
        }
      }
      expect(body.query.bool.filter).toEqual([
        ...projectFilters,
        {
          bool: {
            should: ["rootThreadId", "parentThreadId", "threadId"].map((field) => ({
              term: { [field]: "root" }
            })),
            minimum_should_match: 1
          }
        }
      ])
      const start = body.search_after ? body.search_after[0] + 1 : 0
      return { hits: { hits: rows.slice(start, start + body.size) } }
    }
    expect(await fetchRunAnalysisThread({ ...options, query })).toEqual(
      rows.map((row) => row._source)
    )
  })
  it("does not expand when the selected round is outside the drilldown scope", async () => {
    const query = vi.fn().mockResolvedValue({ hits: { total: 0, hits: [] } })
    await expect(fetchRunAnalysisThread({ ...options, query })).rejects.toThrow()
    expect(query).toHaveBeenCalledTimes(1)
  })
  it("restricts legacy unlinked records to their exact trace", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        hits: { total: 1, hits: [{ _source: { threadId: "unknown-thread" } }] }
      })
      .mockResolvedValueOnce({ hits: { hits: [{ _source: { traceId: request.traceId } }] } })
    expect(await fetchRunAnalysisThread({ ...options, query })).toEqual([
      { traceId: request.traceId }
    ])
    expect(query.mock.calls[1][1].query.bool.filter).toEqual([
      ...projectFilters,
      { term: { traceId: request.traceId } }
    ])
  })
})
