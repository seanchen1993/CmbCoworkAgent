import type {
  AwardActivity,
  AwardAsset,
  AwardBot,
  AwardCode,
  AwardContribution,
  AwardEfficiency,
  AwardKnowledge,
  AwardLean,
  AwardOrganization,
  AwardPerson,
  AwardProject,
  AwardRange,
  AwardReport,
  AwardTeam,
  AwardUser
} from "../../shared/dashboard-awards"
import type { KnowledgeUserDetail } from "../../shared/dashboard-knowledge-overview"
import { normalizeRoomName } from "../../shared/dashboard-knowledge-overview"
import { readOrgText } from "./dashboard-org-fields"
import { awardUsageKeys } from "./dashboard-awards-skill"

export interface AwardDetailData {
  range: AwardRange
  skills: AwardContribution[]
  users: AwardUser[]
  teams: AwardTeam[]
  projects: AwardProject[]
  lean: AwardLean[]
  pluginCode: Map<string, AwardCode>
  activity: Array<{
    project: string
    plugin: string
    feature: string
    user: string
    room: string
    group: string
    turns: number
  }>
  skillProjects: Array<{ skill: string; project: string; feature: string }>
  skillUsers: Array<{ user: string; room: string; group: string }>
  chats: Array<{ user: string; room: string; group: string; turns: number; code: string }>
  bots: Array<AwardBot & { sapId: string; userName: string; room: string; group: string }>
  knowledge: KnowledgeUserDetail[]
  botRoom?: string
  warnings: string[]
}

function activity() {
  return {
    projects: new Set<string>(),
    features: new Set<string>(),
    plugins: new Set<string>(),
    skillUsers: new Set<string>(),
    pluginUsers: new Set<string>(),
    chatProjects: new Set<string>(),
    created: 0,
    pluginCalls: 0,
    chatTurns: 0
  }
}
type Activity = ReturnType<typeof activity>
function counts(row: Activity): AwardActivity {
  return {
    projects: row.projects.size,
    features: row.features.size,
    created: row.created,
    plugins: row.plugins.size,
    pluginCalls: row.pluginCalls,
    pluginUsers: row.pluginUsers.size,
    skillUsers: row.skillUsers.size,
    chatProjects: row.chatProjects.size,
    chatTurns: row.chatTurns
  }
}
function addFeature(row: Activity, project: string, feature: string) {
  row.projects.add(project)
  if (feature) row.features.add(JSON.stringify([project, feature]))
}
function get<T>(map: Map<string, T>, key: string, init: () => T): T {
  const found = map.get(key)
  if (found !== undefined) return found
  const entry = init()
  map.set(key, entry)
  return entry
}

function sumValid(values: (number | null)[]) {
  const valid = values.filter((x): x is number => x != null)
  return valid.length ? valid.reduce((a, b) => a + b, 0) : null
}
export function awardEfficiency(rows: AwardLean[]): AwardEfficiency {
  const samples = [...new Map(rows.map((p) => [p.prjCode, p])).values()]
  const valid = samples.filter(
    (p) => p.bugNum != null && p.notAdjustFuns != null && p.notAdjustFuns > 0
  )
  const st = samples.flatMap((p) => (p.testLeadDays == null ? [] : [p.testLeadDays]))
  return {
    samples: samples.length,
    points: sumValid(samples.map((p) => p.notAdjustFuns)),
    bugs: sumValid(samples.map((p) => p.bugNum)),
    density: valid.length
      ? (valid.reduce((a, p) => a + p.bugNum!, 0) * 100) /
        valid.reduce((a, p) => a + p.notAdjustFuns!, 0)
      : null,
    stDays: st.length ? st.reduce((a, b) => a + b, 0) / st.length : null,
    stSamples: st.length
  }
}
const teamKey = (room: string, group?: string) =>
  JSON.stringify([normalizeRoomName(room), group?.trim() || ""])
const noBot = (): AwardBot => ({ chatRuns: 0, zhaohuGroupBindings: 0, assignedWorks: 0 })
const noKnowledge = (): AwardKnowledge => ({
  totalNum: 0,
  recentNum: 0,
  updateActiveNum: 0,
  readActiveNum: 0
})
const personKey = (id: string) => (/^\d{6}$/.test(id) ? "80" + id : id)
function emptyUser(id: string, name: string, room: string, group: string): AwardUser {
  return {
    sapId: id,
    userName: name,
    upperOrgLv1: room,
    upperOrgLv0: group,
    callCount: 0,
    skillCount: 0,
    skillUsageCount: 0,
    toolCallCount: 0,
    threadCount: 0,
    codeStats: null
  }
}
function emptyTeam(shi: string, group?: string): AwardTeam {
  return {
    shi,
    group,
    userCount: 0,
    usageCount: 0,
    perCapitaUsage: 0,
    aboveAvgUserCount: 0,
    skillUsageCount: 0,
    distinctSkillsUsed: 0,
    codeStats: null
  }
}

export function assembleAwardReport(data: AwardDetailData): AwardReport {
  const warnings = [...data.warnings]
  const projects = data.projects.map((p) => ({ ...p, turns: 0, executed: false }))
  const lean = data.lean.map((p) => ({ ...p }))
  const allTeams = new Map<string, AwardTeam>()
  const teamStats = new Map<string, Activity>()
  function orgs(room: string, group?: string) {
    if (!readOrgText(room)) return []
    const list = [get(allTeams, teamKey(room), () => emptyTeam(room))]
    if (readOrgText(group))
      list.push(get(allTeams, teamKey(room, group), () => emptyTeam(room, group)))
    return list.map((row) => teamKey(row.shi, row.group))
  }
  for (const room of data.teams)
    for (const row of [room, ...(room.children ?? [])]) {
      allTeams.set(teamKey(row.shi, row.group), row)
    }
  const users = new Map<string, AwardUser>()
  const personStats = new Map<string, Activity>()
  const bots = new Map<string, AwardBot>()
  const byYst = new Map<string, string>()
  for (const row of data.users) {
    const key = personKey(row.sapId || row.ystId || "")
    if (!key) continue
    if (users.has(key)) throw new Error("评奖用户账号重复，请核对员工号")
    users.set(key, row)
    if (row.ystId) byYst.set(row.ystId, key)
  }
  const knownUser = (id: string) => byYst.get(id) || personKey(id)
  for (const b of data.bots) {
    const id = personKey(b.sapId)
    get(users, id, () => emptyUser(b.sapId, b.userName, b.room, b.group))
    const bot = get(bots, id, noBot)
    bot.chatRuns += b.chatRuns
    bot.zhaohuGroupBindings += b.zhaohuGroupBindings
    bot.assignedWorks += b.assignedWorks
  }

  const pluginStats = new Map<string, Activity>()
  const pluginRooms = new Map<string, Set<string>>()
  const pluginUsers = new Map<string, Set<string>>()
  const skillStats = new Map<string, Activity>()
  const projectRows = new Map(projects.map((p) => [p.id, p]))
  const creatorByCode = new Map<string, Set<string>>()
  const projectFeatures = new Map<string, Set<string>>()
  const isInScope = new Set<string>()
  const eligible = new Set(lean.map((p) => p.prjCode))
  for (const p of projects) {
    if (p.created || p.codeStats || eligible.has(p.prjCode)) isInScope.add(p.id)
    if (!p.created && !eligible.has(p.prjCode)) continue
    if (p.created) {
      if (p.plugin) get(pluginStats, p.plugin, activity).created++
      for (const key of orgs(p.room, p.group)) get(teamStats, key, activity).created++
    }
    const id = knownUser(p.creatorId)
    if (id) {
      get(users, id, () => emptyUser(p.creatorId, p.creator, p.room, p.group))
      if (p.created) get(personStats, id, activity).created++
      if (p.prjCode) get(creatorByCode, p.prjCode, () => new Set()).add(id)
    }
  }

  const participants = (user: string, room: string, group: string) => {
    const list = orgs(room, group).map((key) => get(teamStats, key, activity))
    if (user) {
      const id = knownUser(user)
      get(users, id, () => emptyUser(user, "", room, group))
      list.push(get(personStats, id, activity))
    }
    return list
  }
  for (const a of data.activity) {
    const project = projectRows.get(a.project)
    const plugin = a.plugin || project?.plugin || ""
    isInScope.add(a.project)
    if (project) {
      project.turns += a.turns
      project.executed = true
    }
    if (a.feature) get(projectFeatures, a.project, () => new Set()).add(a.feature)
    for (const row of participants(a.user, a.room, a.group)) {
      addFeature(row, a.project, a.feature)
      if (plugin && a.turns > 0) {
        row.plugins.add(plugin)
        row.pluginCalls += a.turns
        if (a.user) row.pluginUsers.add(knownUser(a.user))
      }
    }
    if (!plugin) continue
    const row = get(pluginStats, plugin, activity)
    addFeature(row, a.project, a.feature)
    row.pluginCalls += a.turns
    if (a.turns > 0) {
      if (a.user) get(pluginUsers, plugin, () => new Set()).add(knownUser(a.user))
      if (readOrgText(a.room)) get(pluginRooms, plugin, () => new Set()).add(a.room)
    }
  }
  for (const p of projects) p.features = projectFeatures.get(p.id)?.size ?? 0
  const candidates = new Set(data.skills.map((s) => s.skillKey))
  for (const s of data.skillProjects) {
    for (const key of awardUsageKeys(s.skill, candidates))
      addFeature(get(skillStats, key, activity), s.project, s.feature)
  }
  for (const s of data.skillUsers) {
    for (const key of orgs(s.room, s.group))
      get(teamStats, key, activity).skillUsers.add(knownUser(s.user))
  }
  for (const c of data.chats) {
    for (const row of participants(c.user, c.room, c.group)) {
      row.chatTurns += c.turns
      if (c.code) row.chatProjects.add(c.code)
    }
  }
  // 共享精益项目在每个人、室、组内分别去重。团队归属按精益项目的实施组织。
  const teamLean = new Map<string, AwardLean[]>()
  const personLean = new Map<string, AwardLean[]>()
  for (const p of lean) {
    p.creatorIds = [...(creatorByCode.get(p.prjCode) ?? [])].sort()
    for (const id of p.creatorIds) get(personLean, id, () => []).push(p)
    for (const key of orgs(p.roomName, p.groupName)) get(teamLean, key, () => []).push(p)
  }

  const personKnowledge = new Map<string, AwardKnowledge>()
  const teamKnowledge = new Map<string, AwardKnowledge>()
  const addKnowledge = (map: Map<string, AwardKnowledge>, key: string, k: KnowledgeUserDetail) => {
    const v = get(map, key, noKnowledge)
    v.totalNum += k.totalNum
    v.recentNum += k.recentNum
    v.updateActiveNum += k.updateActiveNum
    v.readActiveNum += k.readActiveNum
  }
  const personNames = new Map<string, Set<string>>()
  for (const [id, u] of users)
    if (u.userName && u.upperOrgLv1)
      get(
        personNames,
        JSON.stringify([normalizeRoomName(u.upperOrgLv1), u.userName.trim()]),
        () => new Set()
      ).add(id)
  let unmatched = 0
  for (const k of data.knowledge) {
    const keys = orgs(k.roomName, k.groupName ?? "")
    for (const key of keys) addKnowledge(teamKnowledge, key, k)
    // 外部接口返回“姓名+员工号”、纯工号或姓名。只有同室唯一姓名才能回退匹配。
    const match = k.userName.trim().match(/(?:^|\D)(\d{8}|\d{6})$/)
    const names = personNames.get(
      JSON.stringify([normalizeRoomName(k.roomName), k.userName.trim()])
    )
    const id = match ? knownUser(match[1]) : names?.size === 1 ? [...names][0] : ""
    if (!id) {
      unmatched++
      continue
    }
    get(users, id, () =>
      emptyUser(
        match?.[1] ?? id,
        k.userName.slice(0, -(match?.[1].length ?? 0)).trim(),
        k.roomName,
        k.groupName ?? ""
      )
    )
    addKnowledge(personKnowledge, id, k)
  }
  if (unmatched) warnings.push("有 " + unmatched + " 条知识沉淀无法唯一匹配员工，仅计入组织汇总。")

  const missingProjects = projects.filter(
    (p) => isInScope.has(p.id) && !Number.isFinite(Date.parse(p.createdAt))
  ).length
  if (missingProjects)
    warnings.push(missingProjects + " 个项目缺少有效创建时间，未计入新建项目数。")
  const people: AwardPerson[] = []
  for (const [id, u] of users) {
    people.push({
      ...u,
      activity: counts(personStats.get(id) ?? activity()),
      knowledge: personKnowledge.get(id) ?? null,
      bot:
        data.botRoom !== undefined && data.botRoom !== u.upperOrgLv1 && !bots.has(id)
          ? null
          : (bots.get(id) ?? noBot()),
      efficiency: awardEfficiency(personLean.get(id) ?? [])
    })
  }
  const teams: AwardOrganization[] = []
  for (const [key, t] of allTeams) {
    const samples = teamLean.get(key) ?? []
    const row = { ...t }
    delete row.children
    teams.push({
      ...row,
      activity: counts(teamStats.get(key) ?? activity()),
      knowledge: teamKnowledge.get(key) ?? null,
      smart: awardEfficiency(samples.filter((p) => p.developmentMode === "devclaw")),
      regular: awardEfficiency(samples.filter((p) => p.developmentMode === "non_devclaw"))
    })
  }
  const skills = data.skills.map((s) => ({
    ...s,
    projects: skillStats.get(s.skillKey)?.projects.size ?? 0,
    features: skillStats.get(s.skillKey)?.features.size ?? 0
  }))
  const plugins: AwardAsset[] = [
    ...new Set([...pluginStats.keys(), ...data.pluginCode.keys()])
  ].map((name) => {
    const a = pluginStats.get(name) ?? activity()
    return {
      skillKey: name,
      projects: a.projects.size,
      features: a.features.size,
      created: a.created,
      callCount: a.pluginCalls,
      userCount: pluginUsers.get(name)?.size ?? 0,
      crossOrgCount: pluginRooms.get(name)?.size ?? 0,
      codeStats: data.pluginCode.get(name) ?? null
    }
  })
  return {
    skills,
    plugins,
    people,
    teams,
    projects: projects.filter((p) => isInScope.has(p.id)),
    lean,
    warnings
  }
}
