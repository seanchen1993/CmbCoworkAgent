import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import type { AwardUser } from "../../shared/dashboard-awards"
import { awardAccountId, invalidAwardSapIds } from "./dashboard-awards-users"
import { aggregate, matches, type Doc } from "./es-aggregation-test-fixture"
import * as helpers from "./dashboard-awards-skill"
import { buildSkillUsageMatchFilter } from "./dashboard-skill-usage"
import { normalizeSkillQueryName } from "../utils/skill-identifiers"
import { isMissingOrgValue } from "./dashboard-org-fields"
import { makeDashboardCodeStats, normalizeCodeStatsFromContainer } from "./dashboard-code-stats"
import { buildSkillUsageWildcardFilter } from "./dashboard-trace-thread-list"

type Row = Record<string, unknown>
function record(value: unknown): Row {
  return value && typeof value === "object" ? (value as Row) : {}
}
interface AwardRow {
  skillKey?: string
  children?: AwardRow[]
}
interface AwardFetchers {
  fetchSkillUsageSummary: (range: unknown, granularity: string, names: string[]) => Promise<unknown>
  fetchSkillUserStats: (range: unknown, granularity: string, name: string) => Promise<unknown>
  fetchAwardSkillContributions: (range: unknown, names: string[]) => Promise<AwardRow[]>
  fetchAwardUserApplications: (range: unknown, scope?: Row[]) => Promise<AwardUser[]>
  fetchAwardTeamBenchmark: (range: unknown) => Promise<AwardRow[]>
  fetchAwardTeamSkillCoverage: (
    range: unknown,
    groups: Array<{ shi: string; skillNames: string[] }>
  ) => Promise<Record<string, number>>
}
const range = { from: "2026-09-01", to: "2026-09-30" }
const source = readFileSync(new URL("./dashboard.ts", import.meta.url), "utf8")
const start = source.indexOf("async function fetchAwardComposite(")
const end = source.indexOf("/** `_source` fields needed to render a Commit", start)
function sourceBetween(start: string, end: string): string {
  const offset = source.indexOf(start)
  const stop = source.indexOf(end, offset)
  if (offset < 0 || stop < 0) throw new Error(`Missing fetcher source: ${start}`)
  return source.slice(offset, stop)
}
// Execute the actual fetchers with fixture ES responses, without loading Electron or starting the app.
const usageSource = [
  sourceBetween("function buildNonEmptySapIdFilter(", "function buildUserListSearchFilter("),
  sourceBetween("function timeRangeFilter(", "function escapeWildcard("),
  sourceBetween("async function fetchSkillUsageSummary(", "async function fetchSkillEvalSummary("),
  sourceBetween("async function fetchSkillUserStats(", "async function fetchUserProfilesBySapIds(")
].join("\n")
const compiled = ts.transpileModule(usageSource + source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText
function fetchers(esQuery: (index: string, body: Row) => Promise<unknown>): AwardFetchers {
  const deps = {
    ...helpers,
    awardAccountId,
    invalidAwardSapIds,
    buildSkillUsageMatchFilter,
    buildSkillUsageWildcardFilter,
    esQuery,
    getEsIndex: (index: string) => index,
    requireDashboardAwardsAccess: () => {},
    requireDashboardAccess: () => {},
    buildNonEmptyYstIdFilter: () => ({ exists: { field: "ystId" } }),
    buildEmptyYstIdFilter: () => ({ term: { ystId: "" } }),
    buildNonEmptyOrgLevelFilter: (field: string) => ({ exists: { field } }),
    buildProjectModeCodeAggs: (_: unknown, dates: typeof range, scope: Row[] = []) => ({
      codeGenFilters: [
        { term: { eventName: "code_gen" } },
        { range: { eventTime: { gte: dates.from, lte: dates.to } } },
        ...scope
      ],
      codeAdoptFilters: [{ term: { eventName: "code_adoption" } }, ...scope],
      perBucketAggs: {
        code_gen: {
          filter: { term: { eventName: "code_gen" } },
          aggs: { generated_lines: { sum: { field: "properties.lineCount" } } }
        }
      }
    }),
    asRecord: (value: unknown) => (value && typeof value === "object" ? value : {}),
    asString: (value: unknown) => (typeof value === "string" ? value : ""),
    asNumber: (value: unknown, fallback = 0) => (typeof value === "number" ? value : fallback),
    readOrgText: (value: unknown) => String(value || ""),
    normalizeCodeStatsFromContainer: (value: Row) =>
      value.codeStats ?? normalizeCodeStatsFromContainer(value),
    normalizeSkillQueryName,
    isMissingOrgValue
  }
  return new Function(
    ...Object.keys(deps),
    `${compiled}\nreturn { fetchSkillUsageSummary, fetchSkillUserStats, fetchAwardSkillContributions, fetchAwardUserApplications, fetchAwardTeamBenchmark, fetchAwardTeamSkillCoverage }`
  )(...Object.values(deps)) as AwardFetchers
}

function pagedQuery(
  fixtures: Record<string, Row[]>,
  totals?: Row
): (index: string, body: Row) => Promise<Row> {
  return async (index, body) => {
    expect(body.size).toBe(0)
    expect(JSON.stringify(body.query)).toContain(index === "trace" ? "startedAt" : "eventName")
    const [name, agg] = Object.entries(record(body.aggs))[0] as [string, Row]
    if (!agg.composite) return { aggregations: totals }
    const composite = record(agg.composite)
    const fields = (composite.sources as Row[]).map((item: Row) => Object.keys(item)[0]).join(",")
    const rows = fixtures[`${index}:${fields}`] ?? []
    const cursor = composite.after
      ? rows.findIndex((row) => JSON.stringify(row.key) === JSON.stringify(composite.after)) + 1
      : 0
    const page = rows.slice(cursor, cursor + Number(composite.size))
    return {
      aggregations: {
        [name]: {
          buckets: page,
          ...(cursor + page.length < rows.length ? { after_key: page.at(-1)?.key } : {})
        }
      }
    }
  }
}

describe("award fetcher integration", () => {
  it("agrees with marketplace counts for nonstandard versions and overlapping aliases", async () => {
    const traces = Array.from({ length: 117 }, (_, i) => ({
      ystId: `user${i % 20}`,
      sapId: `employee${i % 10}`,
      usedSkills:
        i === 0
          ? ["requirement"]
          : i === 1
            ? ["requirement-v1", "Requirement-v2"]
            : i < 104
              ? ["requirement-v1.0.0"]
              : ["requirement-v1.0.0_202609"]
    }))
    const bodies: Row[] = []
    const query = async (index: string, body: Row): Promise<Row> => {
      bodies.push(body)
      const filters = record(record(record(record(body.aggs).by_skill).filters).filters)
      expect(Object.keys(filters)).toEqual(["requirement"])
      const buckets = Object.fromEntries(
        Object.entries(filters).map(([key, filter]) => {
          const clauses = record(record(filter).bool).should as Row[]
          const matches = traces.filter(
            (trace) =>
              index === "trace" &&
              clauses.some((clause) => {
                if (clause.term)
                  return trace.usedSkills.includes(String(Object.values(record(clause.term))[0]))
                const prefix = String(Object.values(record(clause.prefix))[0])
                return trace.usedSkills.some((name) => name.startsWith(prefix))
              })
          )
          const users = new Set(matches.map((trace) => trace.ystId)).size
          const employees = new Set(matches.map((trace) => trace.sapId)).size
          return [
            key,
            {
              doc_count: matches.length,
              unique_users: { count: { value: users } },
              real_users: { users: { value: employees } }
            }
          ]
        })
      )
      return { aggregations: { by_skill: { buckets } } }
    }
    const api = fetchers(query)
    const names = ["Requirement-v1.0.0", "requirement-v2.0.0"]
    const market = record(await api.fetchSkillUsageSummary(range, "month", names))
    const marketBuckets = record(record(record(market.aggregations).by_skill).buckets)
    expect(marketBuckets.requirement).toMatchObject({
      doc_count: 117,
      unique_users: { count: { value: 20 } }
    })
    const awards = await api.fetchAwardSkillContributions(range, names)
    expect(awards).toHaveLength(1)
    expect(awards[0]).toMatchObject({ skillKey: "requirement", callCount: 117, userCount: 10 })
    const marketBody = bodies[0]
    const awardTraceBody = bodies[1]
    expect(awardTraceBody.aggs).toMatchObject({
      by_skill: {
        aggs: {
          real_users: { aggs: { users: { cardinality: { field: "sapId" } } } }
        }
      }
    })
    expect(awardTraceBody.query).toEqual(marketBody.query)
    expect(record(record(awardTraceBody.aggs).by_skill).filters).toEqual(
      record(record(marketBody.aggs).by_skill).filters
    )
  })

  it("uses the marketplace rule for user details, including bare names", async () => {
    let request: Row = {}
    const query = async (_index: string, body: Row): Promise<Row> => {
      request = body
      return {}
    }
    await fetchers(query).fetchSkillUserStats(range, "month", "Requirement-v1.0.0")
    const clauses = record(record(request.query).bool).must as Row[]
    const [candidate] = helpers.groupAwardSkillCandidates(["Requirement-v1.0.0"])
    const expected = helpers.buildAwardSkillMatchFilter(candidate, [
      "usedSkills",
      "usedSkills.keyword"
    ])
    expect(clauses.at(-1)).toEqual(expected)
    expect(JSON.stringify(request.aggs)).toContain(JSON.stringify(expected))
  })

  it("normalizes skill identifiers once when a base name also ends in a number", async () => {
    let request: Row = {}
    const query = async (_index: string, body: Row): Promise<Row> => {
      request = body
      return {}
    }
    await fetchers(query).fetchSkillUsageSummary(range, "month", ["schema-3.0-v1.0+build.7"])
    const filters = record(record(record(record(request.aggs).by_skill).filters).filters)
    expect(Object.keys(filters)).toEqual(["schema-3.0"])
    expect(filters["schema-3.0"]).toEqual(
      helpers.buildAwardSkillMatchFilter(
        helpers.groupAwardSkillCandidates(["schema-3.0-v1.0+build.7"])[0],
        ["usedSkills", "usedSkills.keyword"]
      )
    )
  })

  it("returns skills after position 300 and aggregates all versions in one filter bucket", async () => {
    const names = [
      ...Array.from({ length: 350 }, (_, i) => `skill-item${i}`),
      "code-review-v1",
      "code-review-v2.0"
    ]
    let requests = 0
    const query = vi.fn(async (index: string, body: Row) => {
      requests += 1
      const filters = record(record(record(record(body.aggs).by_skill).filters).filters)
      expect(Object.keys(filters).length).toBeLessThanOrEqual(100)
      return {
        aggregations: {
          by_skill: {
            buckets: Object.fromEntries(
              Object.keys(filters).map((key) => [
                key,
                index === "trace"
                  ? {
                      doc_count: key === "code-review" ? 12 : 1,
                      real_org: { cross_org: { value: 3 } },
                      real_users: { users: { value: 5 } }
                    }
                  : { doc_count: 1, codeStats: { generatedLines: 800 } }
              ])
            )
          }
        }
      }
    })
    const rows = await fetchers(query).fetchAwardSkillContributions(range, names)
    expect(rows).toHaveLength(351)
    expect(rows.find((row: AwardRow) => row.skillKey === "skill-item349")).toMatchObject({
      callCount: 1
    })
    expect(rows.filter((row: AwardRow) => row.skillKey === "code-review")).toEqual([
      {
        skillKey: "code-review",
        callCount: 12,
        crossOrgCount: 3,
        userCount: 5,
        codeStats: { generatedLines: 800 }
      }
    ])
    expect(requests).toBe(8)
  })

  it("includes users past 100 and code events past 2000, while combining skill versions", async () => {
    const user = (i: number): string => `user${String(i).padStart(5, "0")}`
    const fixtures = {
      "trace:user": Array.from({ length: 2101 }, (_, i) => ({
        key: { user: user(i) },
        doc_count: i === 2100 ? 1 : 4,
        latest_user_info: { hits: { hits: [{ _source: { userName: user(i) } }] } }
      })),
      "event:user": Array.from({ length: 2101 }, (_, i) => ({
        key: { user: user(i) },
        codeStats: { generatedLines: i + 1 }
      })),
      "trace:user,skill": [
        { key: { user: user(2100), skill: "review-v1" } },
        { key: { user: user(2100), skill: "review-v2" } },
        { key: { user: user(2100), skill: "writer-v1.2" } }
      ]
    }
    const rows = await fetchers(pagedQuery(fixtures)).fetchAwardUserApplications(range)
    expect(rows).toHaveLength(2101)
    expect(rows.at(-1)).toMatchObject({
      sapId: user(2100),
      callCount: 1,
      skillCount: 2,
      codeStats: { generatedLines: 2101 }
    })
  })

  it("按 sapId 对齐日周查询，不依赖 ystId，不补查会话，保留纯代码用户", async () => {
    const common = { userName: "同名", upperOrgLv1: "甲室", upperOrgLv0: "一组", sapId: "80123456" }
    const monday = "2026-12-14T11:00:00+08:00"
    const thursday = "2026-12-17T11:00:00+08:00"
    const trace = [
      {
        ...common,
        ystId: "old",
        startedAt: monday,
        threadId: "shared",
        usedSkills: "review-v1.0.0"
      },
      {
        ...common,
        ystId: "new",
        startedAt: thursday,
        threadId: "shared",
        usedSkills: "review-v2.0.0"
      },
      { ...common, startedAt: thursday, threadId: "second", usedSkills: "writer" },
      { ...common, ystId: "new", sapId: "80222222", startedAt: thursday },
      { ...common, ystId: "old", sapId: "", startedAt: thursday },
      { ...common, ystId: "other", sapId: "[trace budget exhausted]", startedAt: thursday },
      { ...common, upperOrgLv1: "乙室", startedAt: monday }
    ]
    const generated = { ...common, eventName: "code_gen", properties: { lineCount: 100 } }
    const event = [
      { ...generated, eventTime: monday, ystId: "code-old" },
      { ...generated, eventTime: thursday },
      { ...generated, eventTime: thursday, sapId: "80333333" },
      { ...generated, eventTime: thursday, sapId: "", ystId: "old" }
    ]
    const requests: Doc[] = []
    const api = fetchers(async (index, body: Doc) => {
      requests.push(body)
      const docs = (index === "trace" ? trace : event).filter((doc) => matches(doc, body.query))
      return { aggregations: aggregate(docs, body.aggs) }
    })
    const scope = [{ term: { upperOrgLv1: "甲室" } }]
    const to = "2026-12-17T14:00:00+08:00"
    const daily = await api.fetchAwardUserApplications(
      { from: "2026-12-17T00:00:00+08:00", to },
      scope
    )
    const weekly = await api.fetchAwardUserApplications(
      { from: "2026-12-14T00:00:00+08:00", to },
      scope
    )
    expect(daily[0]).toMatchObject({
      sapId: common.sapId,
      callCount: 2,
      codeStats: { generatedLines: 100 }
    })
    expect(weekly).toMatchObject([
      {
        sapId: common.sapId,
        callCount: 3,
        skillCount: 2,
        skillUsageCount: 3,
        threadCount: 2,
        codeStats: { generatedLines: 200 }
      },
      { sapId: "80222222", callCount: 1, codeStats: null },
      { sapId: "80333333", callCount: 0, codeStats: { generatedLines: 100 } }
    ])
    expect(
      requests.every((body) => body.aggs.users.composite.sources[0].user.terms.field === "sapId")
    ).toBe(true)
    expect(
      requests.some((body) => JSON.stringify(body.aggs).includes('"terms":{"field":"threadId"'))
    ).toBe(false)
  })

  it("室、组、总人数按工号去重，缺失工号仍保留组织使用次数", async () => {
    const common = { startedAt: "2026-09-14", upperOrgLv1: "甲室", upperOrgLv0: "一组" }
    const trace = [
      { ...common, traceId: "t1", sapId: "80111111", ystId: "a" },
      { ...common, traceId: "t2", sapId: "80111111", ystId: "b" },
      { ...common, traceId: "t3", sapId: "80222222" },
      { ...common, traceId: "t4", ystId: "c" }
    ]
    const api = fetchers(async (index, body: Doc) => {
      if (body.aggs.real_users)
        expect(body.aggs.real_users.aggs.total_users.cardinality.field).toBe("sapId")
      const docs = index === "trace" ? trace.filter((d) => matches(d, body.query)) : []
      return { aggregations: aggregate(docs, body.aggs) }
    })
    expect(await api.fetchAwardTeamBenchmark(range)).toMatchObject([
      {
        userCount: 2,
        usageCount: 4,
        children: [{ userCount: 2, usageCount: 4 }]
      }
    ])
  })

  it("keeps rooms, groups and users beyond old limits and joins both levels correctly", async () => {
    const room = (i: number): string => `room${String(i).padStart(4, "0")}`
    const group = (i: number): string => `group${String(i).padStart(4, "0")}`
    const fixtures = {
      "trace:shi": Array.from({ length: 201 }, (_, i) => ({
        key: { shi: room(i) },
        usage_count: { value: i === 200 ? 5005 : 1 }
      })),
      "trace:shi,group": Array.from({ length: 501 }, (_, i) => ({
        key: { shi: room(200), group: group(i) },
        usage_count: { value: 6 }
      })),
      "trace:shi,user": Array.from({ length: 5001 }, (_, i) => ({
        key: { shi: room(200), user: `user${String(i).padStart(5, "0")}` },
        doc_count: i === 5000 ? 5 : 1
      })),
      "trace:shi,group,user": [
        { key: { shi: room(200), group: group(500), user: "u1" }, doc_count: 5 },
        { key: { shi: room(200), group: group(500), user: "u2" }, doc_count: 1 }
      ],
      "trace:shi,skill": [
        { key: { shi: room(200), skill: "review-v1" } },
        { key: { shi: room(200), skill: "review-v2" } }
      ],
      "trace:shi,group,skill": [
        { key: { shi: room(200), group: group(500), skill: "review-v1" } },
        { key: { shi: room(200), group: group(500), skill: "review-v2" } }
      ],
      "event:shi": [{ key: { shi: room(200) }, codeStats: { generatedLines: 800 } }],
      "event:shi,group": [
        { key: { shi: room(200), group: group(500) }, codeStats: { generatedLines: 80 } }
      ]
    }
    const rows = await fetchers(
      pagedQuery(fixtures, {
        total_usage: { value: 5205 },
        real_users: { total_users: { value: 5001 } }
      })
    ).fetchAwardTeamBenchmark(range)
    expect(rows).toHaveLength(201)
    const last = rows.at(-1)!
    expect(last).toMatchObject({
      shi: room(200),
      userCount: 5001,
      aboveAvgUserCount: 1,
      distinctSkillsUsed: 1,
      codeStats: { generatedLines: 800 }
    })
    expect(last.children!).toHaveLength(501)
    expect(last.children!.at(-1)).toMatchObject({
      group: group(500),
      userCount: 2,
      aboveAvgUserCount: 1,
      distinctSkillsUsed: 1,
      codeStats: { generatedLines: 80 }
    })
  })

  it("keeps room totals when an empty group would otherwise overwrite code stats and duplicate users", async () => {
    const codeStats = (
      adoptedLines: number,
      effectiveGeneratedLines: number,
      inclusiveEffectiveGeneratedLines: number,
      pushedAdoptedLines: number,
      pushedEffectiveGeneratedLines: number
    ) =>
      makeDashboardCodeStats({
        generatedLines: inclusiveEffectiveGeneratedLines,
        measuredGeneratedLines: effectiveGeneratedLines,
        effectiveGeneratedLines,
        adoptedLines,
        deletedLines: 0,
        pushedAdoptedLines,
        pushedEffectiveGeneratedLines
      })
    const groups = [
      { group: "g1", codeStats: codeStats(24002, 28015, 76918, 20598, 23950) },
      { group: "g2", codeStats: codeStats(72074, 78220, 111532, 66436, 71783) },
      { group: "g3", codeStats: codeStats(57476, 60607, 90940, 52923, 56002) },
      { group: "", codeStats: codeStats(1308, 1783, 1966, 1141, 1557) }
    ]
    const roomCode = codeStats(154860, 168625, 281356, 141098, 153292)
    const fixtures = {
      "trace:shi": [{ key: { shi: "room" }, usage_count: { value: 80 } }],
      "trace:shi,group": groups.map(({ group }) => ({
        key: { shi: "room", group },
        usage_count: { value: group === "" ? 30 : group === "g3" ? 10 : 20 }
      })),
      "trace:shi,user": [
        { key: { shi: "room", user: "u1" }, doc_count: 50 },
        { key: { shi: "room", user: "u2" }, doc_count: 20 },
        { key: { shi: "room", user: "u3" }, doc_count: 10 }
      ],
      "trace:shi,group,user": [
        { key: { shi: "room", group: "g1", user: "u1" }, doc_count: 20 },
        { key: { shi: "room", group: "g2", user: "u2" }, doc_count: 20 },
        { key: { shi: "room", group: "g3", user: "u3" }, doc_count: 10 },
        { key: { shi: "room", group: "", user: "u1" }, doc_count: 30 }
      ],
      "trace:shi,skill": [{ key: { shi: "room", skill: "review-v1" } }],
      "trace:shi,group,skill": [{ key: { shi: "room", group: "", skill: "review-v1" } }],
      "event:shi": [{ key: { shi: "room" }, codeStats: roomCode }],
      "event:shi,group": groups.map(({ group, codeStats }) => ({
        key: { shi: "room", group },
        codeStats
      }))
    }
    const [row] = await fetchers(
      pagedQuery(fixtures, {
        total_usage: { value: 80 },
        real_users: { total_users: { value: 3 } }
      })
    ).fetchAwardTeamBenchmark(range)
    expect(row).toMatchObject({
      usageCount: 80,
      userCount: 3,
      perCapitaUsage: 80 / 3,
      aboveAvgUserCount: 1,
      distinctSkillsUsed: 1,
      codeStats: roomCode
    })
    expect(row.children).toHaveLength(3)
    expect(row.children).toEqual(
      expect.arrayContaining(
        groups
          .slice(0, 3)
          .map(({ group, codeStats }) => expect.objectContaining({ group, codeStats }))
      )
    )
  })

  it("counts a covered room once across versions and excludes skills with a similar prefix", async () => {
    const query = pagedQuery({
      "trace:shi,skill": [
        { key: { shi: "r1", skill: "review-v1" } },
        { key: { shi: "r1", skill: "review-v2" } },
        { key: { shi: "r2", skill: "review-2.0.0" } },
        { key: { shi: "r3", skill: "review-helper-v1" } }
      ]
    })
    const result = await fetchers(query).fetchAwardTeamSkillCoverage(range, [
      { shi: "author", skillNames: ["review-v2"] },
      { shi: "author/group", skillNames: ["review"] },
      { shi: "unused", skillNames: ["other"] }
    ])
    expect(result).toEqual({ author: 2, "author/group": 2, unused: 0 })
  })

  it("rejects incomplete contribution responses", async () => {
    const query = async () => ({ timed_out: true, aggregations: { by_skill: { buckets: {} } } })
    await expect(fetchers(query).fetchAwardSkillContributions(range, ["review"])).rejects.toThrow(
      "未完整"
    )
  })
})
