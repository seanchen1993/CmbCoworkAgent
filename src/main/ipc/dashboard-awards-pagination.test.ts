import { describe, expect, it } from "vitest"
import { assembleAwardReport } from "./dashboard-awards-details"
import { fetchAwardDetails } from "./dashboard-awards-query"
import { fetchAllAwardCompositeBuckets } from "./dashboard-awards-skill"
import { aggregate, matches, type Doc } from "./es-aggregation-test-fixture"

const range = { from: "2026-12-17T00:00:00Z", to: "2026-12-17T23:59:59Z" }
const code = { codeGenFilters: [], codeAdoptFilters: [], perBucketAggs: {} }
const activity = {
  startedAt: range.from,
  traceKind: "root",
  ystId: "user",
  sapId: "sap",
  upperOrgLv1: "A室",
  harnessProjectId: "P",
  harnessAdapterName: "plugin"
}

// The intranet proxy removes null-valued properties, including composite.after.group.
function throughProxy(value: Doc): Doc {
  return JSON.parse(JSON.stringify(value), (_key, v) => (v === null ? undefined : v))
}

function gateway(docs: Doc[], stripResponse = false) {
  const requests: Doc[] = []
  const query = async (index: string, body: Doc) => {
    requests.push(body)
    const wire = throughProxy(body)
    const selected = index === "trace" ? docs.filter((doc) => matches(doc, wire.query)) : []
    const aggregations = aggregate(selected, wire.aggs)
    const items = aggregations.items
    if (items.after_key) {
      // A proxy can reorder keys independently of the source order.
      items.after_key = Object.fromEntries(Object.entries(items.after_key).reverse())
    }
    return { aggregations: stripResponse ? throughProxy(aggregations) : aggregations }
  }
  return { requests, query }
}

describe("评奖明细经内网 ES 网关完整分页", () => {
  it.each([false, true])(
    "第 500 个桶缺少组别，分组和直属室数据都保留（响应去空值 %s）",
    async (strip) => {
      const runs = Array.from({ length: 1001 }, (_, i) => ({
        ...activity,
        harnessFeatureSlug: String(i).padStart(4, "0")
      }))
      const { query, requests } = gateway(
        [
          ...runs,
          runs[499],
          { ...runs[499], traceKind: "subagent" },
          { ...runs[499], upperOrgLv0: "G" },
          { ...runs[499], upperOrgLv1: "B室" },
          { ...runs[499], startedAt: "2026-12-16T23:59:59Z" }
        ],
        strip
      )
      const data = await fetchAwardDetails(
        query,
        range,
        [{ term: { upperOrgLv1: "A室" } }],
        code,
        []
      )
      expect(data.activity).toHaveLength(1002)
      expect(data.activity.reduce((n, row) => n + row.turns, 0)).toBe(1003)
      expect(data.activity.filter((row) => row.feature === "0499")).toEqual(
        expect.arrayContaining([
          {
            user: "sap",
            room: "A室",
            group: "",
            project: "P",
            feature: "0499",
            plugin: "plugin",
            turns: 2
          },
          {
            user: "sap",
            room: "A室",
            group: "G",
            project: "P",
            feature: "0499",
            plugin: "plugin",
            turns: 1
          }
        ])
      )
      expect(new Set(data.activity.map((r) => r.feature)).size).toBe(1001)
      const report = assembleAwardReport({
        ...data,
        range,
        skills: [],
        users: [],
        teams: [],
        lean: [],
        knowledge: [],
        warnings: []
      })
      expect(report.projects).toMatchObject([{ id: "P", features: 1001, turns: 1003 }])
      expect(report.people).toMatchObject([
        { activity: { projects: 1, features: 1001, pluginCalls: 1003 } }
      ])
      expect(report.plugins).toMatchObject([
        { skillKey: "plugin", callCount: 1003, features: 1001 }
      ])
      const pages = requests.map((r) => r.aggs.items.composite).filter((c) => c?.after)
      expect(pages.length).toBeGreaterThanOrEqual(2)
      for (const page of pages) {
        expect(Object.keys(page.after).sort()).toEqual(page.sources.flatMap(Object.keys).sort())
        expect(Object.values(page.after).every((value) => value != null)).toBe(true)
      }
    }
  )
})

const compositeBody = {
  size: 0,
  query: { term: { scope: "allowed" } },
  aggs: {
    items: {
      composite: {
        size: 2,
        sources: [
          { user: { terms: { field: "user" } } },
          { group: { terms: { field: "group", missing_bucket: true } } },
          { plugin: { terms: { field: "plugin", missing_bucket: true } } }
        ]
      },
      aggs: { turns: { sum: { field: "turns" } } }
    }
  }
}

describe("ES composite 分页完整性", () => {
  it("第二页同时缺少组和插件，重查不重复累计前页，保留空串和真实名称", async () => {
    const input = [
      { user: "a", group: "A", plugin: "P", turns: 1 },
      { user: "b", group: "B", plugin: "P", turns: 2 },
      { user: "c", group: "", plugin: "__missing__", turns: 3 },
      { user: "d", turns: 4 },
      { user: "d", turns: 5 },
      { user: "e", plugin: "P", turns: 6 },
      { user: "f", group: "A", turns: 7 }
    ]
    const { query, requests } = gateway(
      [
        ...input.map((doc) => ({ ...doc, scope: "allowed" })),
        { user: "g", scope: "other", turns: 1000 }
      ],
      true
    )
    const before = structuredClone(compositeBody)
    const rows = await fetchAllAwardCompositeBuckets(compositeBody, "items", (body) =>
      query("trace", body)
    )
    expect(compositeBody).toEqual(before)
    expect(requests[1].aggs.items.composite.after).toEqual({ user: "b", group: "B", plugin: "P" })
    expect(rows).toHaveLength(6)
    expect(rows.map(({ key, turns }) => [key, (turns as Doc).value])).toEqual(
      expect.arrayContaining([
        [{ user: "a", group: "A", plugin: "P" }, 1],
        [{ user: "b", group: "B", plugin: "P" }, 2],
        [{ user: "c", group: "", plugin: "__missing__" }, 3],
        [{ user: "d", group: null, plugin: null }, 9],
        [{ user: "e", group: null, plugin: "P" }, 6],
        [{ user: "f", group: "A", plugin: null }, 7]
      ])
    )
  })

  it("全部维度都缺失时仍保留主对话和子聚合", async () => {
    const { query } = gateway([{ startedAt: range.from }, { startedAt: range.from }], true)
    const details = await fetchAwardDetails(query, range, [], code, [])
    expect(details.chats).toEqual([{ user: "", room: "", group: "", turns: 2, code: "" }])
  })

  it("旧数据缺身份、插件、特性或根会话 ID 时仍保留贡献", async () => {
    const { query } = gateway(
      [
        {
          startedAt: range.from,
          ystId: "only-yst",
          usedSkills: "review",
          harnessProjectId: "project"
        },
        { startedAt: range.from, sapId: "only-sap", usedSkills: "review" }
      ],
      true
    )
    const details = await fetchAwardDetails(query, range, [], code, [])
    expect(details.activity).toEqual([
      {
        project: "project",
        feature: "",
        plugin: "",
        user: "only-yst",
        room: "",
        group: "",
        turns: 1
      }
    ])
    expect(details.skillProjects).toEqual([{ project: "project", feature: "", skill: "review" }])
    expect(details.skillUsers.map((u) => u.user).sort()).toEqual(["only-sap", "only-yst"])
    expect(details.chats).toEqual([{ user: "only-sap", room: "", group: "", turns: 1, code: "" }])
  })

  const key = { user: "a", group: "A", plugin: "P" }
  it.each([
    { ...key, user: null },
    { group: "A", plugin: "P" },
    { ...key, unexpected: "value" },
    { ...key, user: ["bad"] }
  ])("拒绝不合法的游标 %j，禁止发出下一页请求", async (after_key) => {
    let calls = 0
    await expect(
      fetchAllAwardCompositeBuckets(compositeBody, "items", async () => {
        calls++
        return { aggregations: { items: { buckets: [{ key }], after_key } } }
      })
    ).rejects.toThrow("分页游标")
    expect(calls).toBe(1)
  })
  it("满页无游标时拒绝输出部分排名", async () => {
    await expect(
      fetchAllAwardCompositeBuckets(compositeBody, "items", async () => ({
        aggregations: { items: { buckets: [{ key }, { key: { ...key, user: "b" } }] } }
      }))
    ).rejects.toThrow("分页游标")
  })
  it("拆分后的缺失分区有分片失败时整次查询失败", async () => {
    const { query } = gateway([
      { scope: "allowed", user: "a" },
      { scope: "allowed", user: "b" },
      { scope: "allowed", user: "c", group: "A", plugin: "P" }
    ])
    await expect(
      fetchAllAwardCompositeBuckets(compositeBody, "items", async (body) => {
        if (JSON.stringify(body.query).includes("must_not")) return { _shards: { failed: 1 } }
        return query("trace", body)
      })
    ).rejects.toThrow("评奖查询未完整返回")
  })
})
