import { afterEach, describe, expect, it, vi } from "vitest"
import * as XLSX from "xlsx"
import { CHAT_PROJECT_EVENT } from "../../shared/chat-project"
import { dashboardRequestContext } from "../services/dashboard-request-coordinator"
import { runDashboardEsQuery } from "../services/dashboard-es-runtime"
import {
  awardSheets,
  buildAwardTables,
  type AwardDisplay
} from "../../renderer/src/components/dashboard/award-tables"
import { fetchAwardDetails } from "./dashboard-awards-query"
import { assembleAwardReport } from "./dashboard-awards-details"
import { buildDashboardExcelBuffer } from "./dashboard-excel-workbook"
import { fetchAllAwardCompositeBuckets } from "./dashboard-awards-skill"
import { isAwardRequest, readForAward } from "./dashboard-awards-request"
import { fetchKnowledgeUserDetailList } from "./dashboard-knowledge-user-details"
import { SharedDashboardCache } from "./project-metric-fact-cache"
import { aggregate, matches, type Doc } from "./es-aggregation-test-fixture"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const range = { from: "2026-01-01T00:00:00+08:00", to: "2026-03-31T23:59:59.999+08:00" }
const day = (i: number) => new Date(Date.parse(range.from) + (i % 90) * 86400000).toISOString()
const employee = {
  sapId: "80123456",
  ystId: "123456",
  upperOrgLv1: "A室",
  upperOrgLv0: "一组",
  traceKind: "root"
}

describe("评奖季度查询", () => {
  it("跨 90 天完整保留非项目对话、项目和最新绑定，Excel 与看板一致", async () => {
    const projects = Array.from({ length: 1101 }, (_, i) => ({
      ...employee,
      startedAt: day(i),
      harnessProjectId: "p" + i,
      harnessFeatureSlug: "F",
      harnessAdapterName: "plugin"
    }))
    const traces = [
      ...Array.from({ length: 12600 }, (_, i) => ({
        ...employee,
        startedAt: day(i),
        rootThreadId: "t" + i
      })),
      { ...employee, startedAt: range.to },
      { ...employee, startedAt: range.to, traceKind: "subagent" },
      { ...employee, startedAt: range.to, upperOrgLv1: "B室" },
      { ...employee, startedAt: "2026-04-01T00:00:00+08:00" },
      ...projects
    ]
    const binding = (rootThreadId: string, projectCode?: string) => ({
      ...employee,
      eventName: CHAT_PROJECT_EVENT,
      properties: { rootThreadId, projectCode, generationMode: "chat" }
    })
    const events = [
      binding("t1"),
      binding("t1", "unbound"),
      binding("t2", "C"),
      binding("t3", "C"),
      binding("t4", "D"),
      binding("unseen", "inactive"),
      ...projects.map((p) => ({
        ...employee,
        eventName: "harness.project.snapshot",
        properties: { projectId: p.harnessProjectId, lifecycleCreatedAt: p.startedAt }
      }))
    ]
    let chatBuckets = 0
    const data = await fetchAwardDetails(
      async (index, body: Doc) => {
        const candidates = index === "trace" ? traces : events
        const items = aggregate(
          candidates.filter((doc) => matches(doc, body.query)),
          body.aggs
        ).items
        if (
          index === "trace" &&
          JSON.stringify(body.aggs.items.composite.sources).includes("rootThreadId")
        ) {
          expect(JSON.stringify(body.query)).toContain('"terms":{"rootThreadId"')
          chatBuckets += items.buckets.length
        }
        return { aggregations: { items } }
      },
      range,
      [{ term: { upperOrgLv1: "A室" } }],
      { codeGenFilters: [], codeAdoptFilters: [], perBucketAggs: {} },
      []
    )
    expect(chatBuckets).toBe(4)
    const report = assembleAwardReport({
      ...data,
      range,
      skills: [],
      teams: [],
      users: [],
      warnings: [],
      knowledge: [],
      lean: []
    })
    expect(report.people).toHaveLength(1)
    expect(report.people[0].activity).toMatchObject({
      chatTurns: 12601,
      chatProjects: 2,
      created: 1101,
      projects: 1101,
      features: 1101,
      pluginCalls: 1101
    })
    const display: AwardDisplay = {
      ...report,
      skills: [],
      plugins: report.plugins.map((p) => ({
        ...p,
        title: "plugin",
        author: "作者",
        organization: "A室"
      })),
      teams: report.teams.map((t) => ({ ...t, contributed: 0, coverage: 0 }))
    }
    const tables = buildAwardTables(display, {})
    const wb = XLSX.read(
      await buildDashboardExcelBuffer(awardSheets(display, tables, range, ["A室"])),
      { type: "buffer" }
    )
    expect(XLSX.utils.sheet_to_json(wb.Sheets["项目明细"])).toHaveLength(1101)
    expect(XLSX.utils.sheet_to_json(wb.Sheets["技能应用奖"])).toMatchObject([
      {
        非项目主对话轮次: 12601,
        对话模式关联项目数: 2,
        使用项目数: 1101
      }
    ])
  }, 20000)

  it("只重试超时的当页，丢弃部分响应，保留之前的完整页面", async () => {
    const pages: string[] = []
    const rows = await fetchAllAwardCompositeBuckets(
      {
        size: 0,
        aggs: { items: { composite: { size: 2, sources: [{ id: { terms: { field: "uid" } } }] } } }
      },
      "items",
      (body: Doc) =>
        readForAward(async () => {
          const after = body.aggs.items.composite.after?.id
          pages.push(after ?? "start")
          if (!after)
            return {
              aggregations: {
                items: {
                  buckets: [{ key: { id: "a" } }, { key: { id: "b" } }],
                  after_key: { id: "b" }
                }
              }
            }
          if (pages.length === 2)
            return {
              timed_out: true,
              aggregations: { items: { buckets: [{ key: { id: "bad" } }] } }
            }
          if (pages.length === 3)
            throw new Error("查询失败", { cause: { message: "ES 504: upstream timeout" } })
          return { aggregations: { items: { buckets: [{ key: { id: "c" } }] } } }
        })
    )
    expect(pages).toEqual(["start", "b", "b", "b"])
    expect(rows.map((r) => r.key)).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }])
  })

  it("参数错误不重试，取消会终止退避", async () => {
    const bad = vi.fn(async () => {
      throw new Error("ES 400: bad query")
    })
    await expect(readForAward(bad)).rejects.toThrow("400")
    expect(bad).toHaveBeenCalledTimes(1)
    const controller = new AbortController()
    const slow = vi.fn(async () => {
      throw new Error("ES 503")
    })
    const pending = dashboardRequestContext.run(
      { signal: controller.signal, family: "dashboard:awardsReport" },
      () => readForAward(slow)
    )
    await Promise.resolve()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: "DASHBOARD_REQUEST_CANCELLED" })
    expect(slow).toHaveBeenCalledTimes(1)
  })

  it("评奖和构建者资料使用独立请求范围，并传递到效能缓存内部", async () => {
    for (const family of [
      "dashboard:awardsReport",
      "dashboard:awardsTeamSkillCoverage",
      "dashboard:userProfiles:awards-market",
      "dashboard:userProfiles:project-mode-market",
      "dashboard:efficiency"
    ]) {
      const expected = family.includes("awards")
      const cache = new SharedDashboardCache<boolean>()
      await dashboardRequestContext.run(
        { signal: new AbortController().signal, family },
        async () => {
          expect(isAwardRequest()).toBe(expected)
          expect(await cache.read("facts", async () => isAwardRequest())).toBe(expected)
        }
      )
    }
  })

  it("关闭单次时限后 ES 和知识明细可以等待慢响应，仍可取消", async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const cancellationBuffer = new SharedArrayBuffer(4)
    const request = {
      type: "query" as const,
      requestId: 1,
      method: "POST" as const,
      path: "/trace/_search",
      headers: {},
      nodes: ["http://es.test"],
      timeoutMs: 0,
      inputByteLimit: 4096,
      outputByteLimit: 4096,
      cancellationBuffer
    }
    const signals: AbortSignal[] = []
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const signal = init.signal!
          signals.push(signal)
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          setTimeout(() => resolve(Response.json([])), 45000)
        })
    )
    const es = runDashboardEsQuery(request)
    const knowledge = fetchKnowledgeUserDetailList(
      "http://kb.test",
      null,
      controller.signal,
      fetch,
      0
    )
    await vi.advanceTimersByTimeAsync(45000)
    expect(signals[0].aborted).toBe(false)
    expect(signals[1]).toBe(controller.signal)
    await expect(es).resolves.toMatchObject({ value: [] })
    await expect(knowledge).resolves.toEqual([])
    const cancelled = expect(runDashboardEsQuery(request)).rejects.toMatchObject({
      code: "DASHBOARD_ES_REQUEST_CANCELLED"
    })
    Atomics.store(new Int32Array(cancellationBuffer), 0, 1)
    await vi.advanceTimersByTimeAsync(20)
    await cancelled
  })
})
