import type {
  AwardRange,
  AwardContribution,
  AwardTeam,
  AwardUser,
  AwardLean,
  AwardProject
} from "../../shared/dashboard-awards"
import { assembleAwardReport } from "./dashboard-awards-details"
import { makeDashboardCodeStats } from "./dashboard-code-stats"

export function makeAwardPreview(
  range: AwardRange,
  rooms: string[],
  skills: AwardContribution[],
  users: AwardUser[],
  teams: AwardTeam[]
) {
  const chosen = rooms.length ? rooms : teams.map((t) => t.shi)
  const samples = users.map((u, i) => ({
    ...u,
    sapId: String(80001000 + i),
    upperOrgLv1: chosen[i % chosen.length],
    upperOrgLv0: ["A组", "B组", "C组"][i % 3]
  }))
  const codeStats = makeDashboardCodeStats({
    generatedLines: 300,
    deletedLines: 0,
    measuredGeneratedLines: 250,
    effectiveGeneratedLines: 200,
    adoptedLines: 120,
    pushedMeasuredGeneratedLines: 180,
    pushedEffectiveGeneratedLines: 160,
    pushedAdoptedLines: 100
  })
  const projects: AwardProject[] = samples.map((u, i) => ({
    id: "P" + i,
    name: "演示项目 " + (i + 1),
    creator: u.userName,
    creatorId: u.sapId,
    room: u.upperOrgLv1,
    group: u.upperOrgLv0,
    plugin: ["业务研发", "数据开发"][i % 2],
    createdAt: range.from,
    created: true,
    prjCode: "DEMO" + i,
    features: 0,
    turns: 0,
    codeStats
  }))
  const lean: AwardLean[] = projects.map((p, i) => ({
    prjCode: p.prjCode,
    prjName: p.name,
    roomName: p.room,
    groupName: p.group,
    developmentMode: "devclaw",
    notAdjustFuns: 100 + i,
    bugNum: i,
    createDate: "2026-12-01",
    firstStStartDate: "2026-12-08",
    testLeadDays: 5,
    creatorIds: []
  }))
  return assembleAwardReport({
    range,
    skills,
    users: samples,
    teams: teams.filter((t) => chosen.includes(t.shi)),
    projects,
    lean,
    activity: projects.map((p, i) => ({
      user: p.creatorId,
      project: p.id,
      feature: "feature-" + i,
      room: p.room,
      group: p.group,
      plugin: p.plugin,
      turns: 10 + i
    })),
    skillProjects: projects.map((p, i) => ({
      project: p.id,
      feature: "feature-" + i,
      skill: skills[i % skills.length]?.skillKey ?? ""
    })),
    skillUsers: projects.map((p) => ({ user: p.creatorId, room: p.room, group: p.group })),
    chats: projects.map((p) => ({
      user: p.creatorId,
      room: p.room,
      group: p.group,
      turns: 3,
      code: p.prjCode
    })),
    bots: projects.map((p) => ({
      sapId: p.creatorId,
      userName: p.creator,
      room: p.room,
      group: p.group,
      chatRuns: 5,
      zhaohuGroupBindings: 2,
      assignedWorks: 3
    })),
    pluginCode: new Map(projects.map((p) => [p.plugin, codeStats])),
    knowledge: projects.map((p) => ({
      userName: p.creatorId,
      roomName: p.room,
      groupName: p.group,
      totalNum: 13,
      recentNum: 3,
      readActiveNum: 5,
      abandonedNum: 0,
      updateActiveNum: 3
    })),
    warnings: ["开发示例数据"]
  })
}
