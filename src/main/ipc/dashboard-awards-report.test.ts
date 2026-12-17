import { describe, it, expect, vi } from "vitest"
import * as XLSX from "xlsx"
import {
  assembleAwardReport,
  awardEfficiency,
  type AwardDetailData
} from "./dashboard-awards-details"
import { fetchAwardDetails } from "./dashboard-awards-query"
import { buildDashboardExcelBuffer } from "./dashboard-excel-workbook"
import {
  awardSheets,
  buildAwardTables,
  type AwardDisplay
} from "../../renderer/src/components/dashboard/award-tables"
import { makeDashboardCodeStats } from "./dashboard-code-stats"
import {
  withProjectModeTestExclusion,
  excludeTestProjectsFromQuery
} from "./project-mode-test-projects"
const range = { from: "2026-09-30T16:00:00.000Z", to: "2026-12-31T15:59:59.999Z" }
const code = makeDashboardCodeStats({
  generatedLines: 110,
  deletedLines: 0,
  measuredGeneratedLines: 100,
  effectiveGeneratedLines: 90,
  adoptedLines: 60,
  pushedMeasuredGeneratedLines: 55,
  pushedEffectiveGeneratedLines: 50,
  pushedAdoptedLines: 40
})
const id = "80123456",
  room = "甲室",
  group = "一组"
function data(): AwardDetailData {
  const users = [
    {
      userName: "张三",
      ystId: "123456",
      sapId: id,
      upperOrgLv1: room,
      upperOrgLv0: group,
      callCount: 15,
      skillCount: 1,
      skillUsageCount: 3,
      threadCount: 3,
      toolCallCount: 9,
      codeStats: code
    }
  ]
  const projects = ["p1", "p2", "p3", "p4"].map((key, i) => ({
    id: key,
    name: key,
    plugin: "工具",
    creatorId: "123456",
    creator: "张三",
    room,
    group,
    created: i !== 0,
    createdAt: i ? "2026-11-10" : "2026-01-01",
    prjCode: i === 3 ? "" : "A",
    features: 0,
    turns: 0,
    codeStats: code
  }))
  const lean: AwardDetailData["lean"] = [
    {
      prjCode: "A",
      prjName: "示例",
      roomName: room,
      groupName: group,
      developmentMode: "devclaw",
      notAdjustFuns: 100,
      bugNum: 2,
      testLeadDays: 4,
      createDate: "2026-10-01",
      firstStStartDate: "2026-10-08",
      creatorIds: []
    }
  ]
  const activity = projects.map((p) => ({
    project: p.id,
    plugin: p.plugin,
    user: id,
    room,
    group,
    feature: "same",
    turns: 1
  }))
  return {
    range,
    projects,
    lean,
    users,
    teams: [],
    warnings: [],
    pluginCode: new Map([["工具", code]]),
    activity: [...activity, { ...activity[0], turns: 0 }],
    skills: [{ skillKey: "demo", callCount: 10, userCount: 2, crossOrgCount: 1, codeStats: code }],
    skillProjects: ["demo-v1", "demo-v2"].flatMap((skill) =>
      activity.map((a) => ({ ...a, skill }))
    ),
    skillUsers: activity,
    chats: [
      { user: id, room, group, turns: 5, code: "C" },
      { user: id, room, group, turns: 2, code: "C" }
    ],
    bots: [
      {
        sapId: id,
        userName: "张三",
        room,
        group,
        chatRuns: 2,
        zhaohuGroupBindings: 3,
        assignedWorks: 1
      }
    ],
    knowledge: [
      {
        userName: "张三" + id,
        roomName: room,
        groupName: group,
        totalNum: 18,
        recentNum: 5,
        readActiveNum: 4,
        updateActiveNum: 3,
        abandonedNum: 1
      }
    ]
  }
}
describe("award reporting", () => {
  it("keeps distinct non-lean, shared and same-slug projects while crediting a lean fact once", () => {
    const d = data()
    d.lean.push({
      ...d.lean[0],
      prjCode: "B",
      developmentMode: "non_devclaw",
      firstStStartDate: null,
      testLeadDays: null
    })
    const report = assembleAwardReport(d)
    expect(report.projects).toHaveLength(4)
    expect(report.people).toHaveLength(1)
    expect(report.people[0]).toMatchObject({
      activity: {
        created: 3,
        projects: 4,
        features: 4,
        chatTurns: 7,
        chatProjects: 1,
        plugins: 1,
        pluginCalls: 4
      },
      bot: { chatRuns: 2, zhaohuGroupBindings: 3 },
      knowledge: { totalNum: 18 },
      efficiency: { samples: 1, points: 100, bugs: 2, density: 2, stDays: 4 }
    })
    expect(report.teams).toHaveLength(2)
    for (const t of report.teams)
      expect(t).toMatchObject({
        smart: { points: 100, stDays: 4 },
        regular: { points: 100, stDays: null, stSamples: 0 },
        activity: { skillUsers: 1, pluginUsers: 1, projects: 4, features: 4 }
      })
    expect(report.lean[0].creatorIds).toEqual([id])
    expect(report.plugins[0]).toMatchObject({
      features: 4,
      projects: 4,
      created: 3,
      userCount: 1,
      callCount: 4
    })
    expect(report.skills[0]).toMatchObject({ features: 4, projects: 4 })
  })
  it("keeps a version with a build suffix in its usage bucket and excludes a different skill", () => {
    const d = data()
    d.skillProjects = [
      { project: "p1", feature: "feature", skill: "demo-v1.1.0_202609" },
      { project: "p2", feature: "feature", skill: "demo-helper-v1" }
    ]
    expect(assembleAwardReport(d).skills[0]).toMatchObject({ projects: 1, features: 1 })
  })
  it("does not reassign a project to the caller and retains code-free lean samples", () => {
    const d = data()
    for (const p of d.projects) {
      p.creatorId = "80222222"
      p.creator = "创建人"
      p.codeStats = null
    }
    const report = assembleAwardReport(d)
    expect(report.people.find((p) => p.sapId === id)).toMatchObject({
      activity: { created: 0, projects: 4 },
      efficiency: { samples: 0 }
    })
    expect(report.people.find((p) => p.sapId === "80222222")).toMatchObject({
      activity: { created: 3, projects: 0 },
      efficiency: { points: 100, samples: 1 }
    })
    expect(report.teams.find((t) => !t.group)?.smart.points).toBe(100)
  })
  it("deduplicates by lean code and computes density from valid pairs, preserving real zeroes", () => {
    const [p] = data().lean
    expect(
      awardEfficiency([
        p,
        p,
        { ...p, prjCode: "B", notAdjustFuns: 300, bugNum: 0, testLeadDays: 0 },
        { ...p, prjCode: "C", notAdjustFuns: null, bugNum: 5, testLeadDays: null }
      ])
    ).toEqual({ samples: 3, points: 400, bugs: 7, density: 0.5, stSamples: 2, stDays: 2 })
    expect(awardEfficiency([]).points).toBeNull()
  })
  it("同一员工的历史账号合并，保留全部别名并按行数重新计算采纳率", async () => {
    const d = data()
    const old = {
      ...d.users[0],
      sapId: " 123456 ",
      ystId: "old-login",
      userName: "",
      callCount: 5,
      codeStats: makeDashboardCodeStats({
        generatedLines: 100,
        deletedLines: 0,
        measuredGeneratedLines: 100,
        effectiveGeneratedLines: 10,
        adoptedLines: 10,
        pushedEffectiveGeneratedLines: 10,
        pushedAdoptedLines: 5
      })
    }
    d.users.unshift(old)
    d.projects[0].creatorId = "old-login"
    d.activity[0].user = "old-login"
    d.chats[0].user = "old-login"
    d.skillUsers[0].user = "old-login"
    d.bots[0].sapId = "123456"
    const report = assembleAwardReport(d)
    expect(report.people).toHaveLength(1)
    expect(report.people[0]).toMatchObject({
      sapId: id,
      userName: "张三",
      callCount: 20,
      skillUsageCount: 6,
      toolCallCount: 18,
      activity: { created: 3, projects: 4, features: 4, chatTurns: 7, chatProjects: 1 },
      bot: { chatRuns: 2 },
      knowledge: { totalNum: 18 },
      efficiency: { points: 100 },
      codeStats: {
        generatedLines: 210,
        adoptedLines: 70,
        pushedAdoptedLines: 45,
        inclusiveEffectiveGeneratedLines: 110,
        measuredAdoptionRate: 70 / 100,
        inclusiveAdoptionRate: 70 / 110,
        pushedAdoptionRate: 45 / 60,
        inclusivePushedAdoptionRate: 45 / 110
      }
    })
    expect(report.plugins[0].userCount).toBe(1)
    expect(report.lean[0].creatorIds).toEqual([id])
    expect(report.teams.every((t) => t.activity.skillUsers === 1)).toBe(true)
    expect(old.sapId).toBe(" 123456 ")
    const display: AwardDisplay = { ...report, skills: [], plugins: [], teams: [] }
    const tables = buildAwardTables(display, {})
    const sheets = awardSheets(display, tables, range, [])
    const wb = XLSX.read(await buildDashboardExcelBuffer(sheets), { type: "buffer" })
    expect(XLSX.utils.sheet_to_json(wb.Sheets["技能应用奖"])).toMatchObject([
      { 用户: "张三", 员工号: id, 调用数: 20, "Push 采纳率（总量）": 45 / 110, "AI 生成行数": 210 }
    ])
  })

  it("工号占位符不能把多个用户合成一人，缺工号时按账号回退", () => {
    const d = data()
    d.users.push(
      { ...d.users[0], sapId: "[trace budget exhausted]", ystId: "other-1" },
      { ...d.users[0], sapId: "[trace budget exhausted]", ystId: "other-2" },
      { ...d.users[0], sapId: "", ystId: id }
    )
    const report = assembleAwardReport(d)
    expect(report.people).toHaveLength(3)
    expect(report.people.find((p) => p.sapId === id)?.callCount).toBe(30)
    expect(report.people.map((p) => p.sapId || p.ystId).sort()).toEqual([id, "other-1", "other-2"])
  })

  it("keeps groups in separate rooms independent, retaining ambiguous names only for their teams", () => {
    const d = data()
    d.users.push({ ...d.users[0], sapId: "80111111", ystId: "111111" })
    d.knowledge[0].userName = "张三"
    d.knowledge.push({ ...d.knowledge[0], roomName: "乙室", totalNum: 30 })
    const result = assembleAwardReport(d)
    expect(result.people.every((p) => !p.knowledge)).toBe(true)
    expect(result.teams.filter((t) => t.group).map((t) => t.knowledge?.totalNum)).toEqual([18, 30])
    expect(result.warnings).toHaveLength(1)
  })
  it("round trips all matching people and sorted numeric cells to XLSX", async () => {
    const report = assembleAwardReport(data())
    const display: AwardDisplay = {
      ...report,
      skills: report.skills.map((s) => ({
        ...s,
        title: "示例",
        author: "张三",
        organization: room
      })),
      plugins: report.plugins.map((s) => ({
        ...s,
        title: "工具",
        author: "张三",
        organization: room
      })),
      teams: report.teams.map((t) => ({ ...t, contributed: 1, coverage: 1 })),
      people: Array.from({ length: 51 }, (_, i) => ({
        ...report.people[0],
        sapId: String(80000000 + i),
        callCount: 51 - i,
        skillUsageCount: i,
        knowledge: i ? report.people[0].knowledge : null
      }))
    }
    const tables = buildAwardTables(display, { person: { column: "Skill 使用次数", desc: true } })
    const sheets = awardSheets(display, tables, range, [])
    const wb = XLSX.read(await buildDashboardExcelBuffer(sheets), { type: "buffer", cellNF: true })
    expect(wb.SheetNames).toEqual([
      "技能贡献奖-Skill",
      "技能贡献奖-Plugin",
      "技能应用奖",
      "标杆团队奖-室",
      "标杆团队奖-组",
      "项目明细",
      "研发效能明细",
      "统计口径"
    ])
    const ws = wb.Sheets["技能应用奖"]
    const rows = XLSX.utils.sheet_to_json<(string | number)[]>(ws, { header: 1, raw: true })
    expect(rows).toHaveLength(52)
    expect(rows.slice(1).map((row) => row[1])).toEqual(tables.person.rows.map((row) => row.员工号))
    expect(rows[1][1]).toBe("80000050")
    const pos = XLSX.utils.encode_cell({ r: 1, c: rows[0].indexOf("Push 采纳率（总量）") })
    expect(ws[pos]).toMatchObject({ t: "n", v: 0.4, z: "0.00%" })
    expect(rows[51][rows[0].indexOf("知识沉淀总数（累计）")]).toBeUndefined()
    expect(XLSX.utils.sheet_to_json(wb.Sheets["项目明细"])).toHaveLength(4)
    expect(XLSX.utils.sheet_to_json(wb.Sheets["研发效能明细"])).toHaveLength(1)
  })
  it("uses only current chat bindings and distinguishes custom codes from lean projects", async () => {
    const bindings = ["a", "b", "c", "d", "inactive"]
    const latest = (properties: unknown) => ({ hits: { hits: [{ _source: { properties } }] } })
    const sample = await fetchAwardDetails(
      async (index, body) => {
        const agg = (body.aggs as { items: { composite: { sources: unknown[] }; aggs?: unknown } })
          .items
        const keys = JSON.stringify(agg.composite.sources)
        let buckets: unknown[] = []
        if (
          index === "trace" &&
          !keys.includes("rootThreadId") &&
          JSON.stringify(body.query).includes("must_not") &&
          !keys.includes("harnessProjectId")
        )
          buckets = [{ key: { sap: id, room, group }, doc_count: 8 }]
        if (index === "trace" && keys.includes("rootThreadId"))
          buckets = bindings
            .slice(0, 4)
            .map((root) => ({ key: { root, sap: id, room, group }, doc_count: 2 }))
        if (index === "event" && keys.includes("properties.rootThreadId")) {
          if (agg.aggs) expect(JSON.stringify(body.query)).not.toContain("inactive")
          buckets = bindings.slice(0, agg.aggs ? 4 : 5).map((root) => ({
            key: { sap: id, root },
            latest: latest({
              generationMode: "chat",
              projectFromLean: root !== "b",
              projectCode: root === "d" ? undefined : "P"
            })
          }))
        }
        return { aggregations: { items: { buckets } } }
      },
      range,
      [],
      { codeGenFilters: [], codeAdoptFilters: [], perBucketAggs: {} },
      []
    )
    expect(
      assembleAwardReport({ ...data(), chats: sample.chats }).people[0].activity
    ).toMatchObject({ chatProjects: 2, chatTurns: 8 })
  })
  it("excludes historical test data from every award source, reads later pages and rejects partial queries", async () => {
    const seen: unknown[] = []
    const lookup = vi.fn(async () => ({
      aggregations: { projects: { buckets: [{ key: { projectId: "marked" } }] } }
    }))
    const page = { aggregations: { items: { buckets: [] } } }
    await withProjectModeTestExclusion(
      { eventIndex: "event", traceIndex: "trace", query: lookup, accessFilters: [] },
      async () => {
        const output = await fetchAwardDetails(
          async (index, body) => {
            const scoped = excludeTestProjectsFromQuery(index, body)
            expect(JSON.stringify(scoped)).toContain("marked")
            seen.push(scoped)
            const composite = (
              body.aggs as { items: { composite: { sources: unknown[]; after?: unknown } } }
            ).items.composite
            if (JSON.stringify(composite.sources).includes("properties.projectId")) {
              const key = { id: composite.after ? "p2" : "p1" }
              return {
                aggregations: {
                  items: {
                    after_key: composite.after ? undefined : key,
                    buckets: [
                      {
                        key,
                        latest: {
                          hits: {
                            hits: [
                              {
                                _source: {
                                  properties: { name: key.id, lifecycleCreatedAt: range.from }
                                }
                              }
                            ]
                          }
                        }
                      }
                    ]
                  }
                }
              }
            }
            return page
          },
          range,
          [],
          { codeGenFilters: [], codeAdoptFilters: [], perBucketAggs: {} },
          []
        )
        expect(output.projects.map((p) => p.name)).toEqual(["p1", "p2"])
        expect(output.projects.every((p) => p.created)).toBe(true)
        expect(seen.length).toBeGreaterThan(7)
      }
    )
    await expect(
      fetchAwardDetails(
        async () => ({ ...page, timed_out: true }),
        range,
        [],
        { codeGenFilters: [], codeAdoptFilters: [], perBucketAggs: {} },
        []
      )
    ).rejects.toThrow("未完整")
  })
})
