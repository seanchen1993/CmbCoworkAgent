import type { AwardProject, AwardRange } from "../../shared/dashboard-awards"
import type { AwardDetailData } from "./dashboard-awards-details"
import { awardBotAggregation } from "./dashboard-bot-metrics"
import { awardAccountId } from "./dashboard-awards-users"
import { fetchAllAwardCompositeBuckets, mapAwardBatches } from "./dashboard-awards-skill"
import { normalizeCodeStatsFromContainer } from "./dashboard-code-stats"
import { projectModeMainAgentConversationFilter } from "./dashboard-stage-buckets"
import { CHAT_PROJECT_EVENT } from "../../shared/chat-project"
import {
  chunkProjectMetricChatRoots,
  projectMetricChatRootFilter,
  projectMetricChatRootKey
} from "./project-metric-chat-bindings"
import { readOrgText } from "./dashboard-org-fields"

type Row = Record<string, unknown>
type Query = (index: "trace" | "event", body: Row) => Promise<unknown>
type CodeQuery = { codeGenFilters: Row[]; codeAdoptFilters: Row[]; perBucketAggs: Row }
function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("评奖明细数据结构不完整")
  return value as Row
}
function text(value: unknown) {
  return readOrgText(value) ?? ""
}
function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("评奖明细计数无效")
  return value
}
function source(row: Row): Row {
  const hits = record(record(row.latest).hits).hits
  if (!Array.isArray(hits) || hits.length !== 1) throw new Error("评奖明细缺少最新记录")
  return record(record(hits[0])._source)
}
function latest(time: string, fields: string[]) {
  return { latest: { top_hits: { size: 1, sort: [{ [time]: "desc" }], _source: fields } } }
}
const userFields = ["sapId", "ystId", "userName", "upperOrgLv1", "upperOrgLv0"]
const org = { room: "upperOrgLv1", group: "upperOrgLv0" }
const identity = { sap: "sapId", ...org }
const project = { project: "harnessProjectId", feature: "harnessFeatureSlug" }
const bool = (filter: Row[]) => ({ bool: { filter } })
const exists = (field: string) => ({ exists: { field } })

export async function fetchAwardDetails(
  query: Query,
  range: AwardRange,
  filters: Row[],
  code: CodeQuery,
  botFilters: Row[]
) {
  function scan(
    index: "trace" | "event",
    queryBody: Row,
    fields: Record<string, string>,
    aggs?: Row
  ) {
    // Event keys and trace project/skill keys are required by their query filters.
    // Keep incomplete identities, ungrouped users and legacy traces without feature/plugin/root.
    const sources = Object.entries(fields).map(([key, field]) => {
      const optional = index === "trace" && key !== "project" && key !== "skill"
      return { [key]: { terms: { field, ...(optional ? { missing_bucket: true } : {}) } } }
    })
    // More lightweight keys per round trip. Keep top_hits and metric pages bounded.
    const size = aggs ? 500 : 2000
    return fetchAllAwardCompositeBuckets(
      {
        size: 0,
        track_total_hits: false,
        query: queryBody,
        aggs: { items: { composite: { size, sources }, aggs } }
      },
      "items",
      (body) => query(index, body)
    )
  }
  const trace = [{ range: { startedAt: { gte: range.from, lte: range.to } } }, ...filters]
  const codeQuery = {
    bool: {
      filter: filters,
      should: [bool(code.codeGenFilters), bool(code.codeAdoptFilters)],
      minimum_should_match: 1
    }
  }
  const snapshots = await scan(
    "event",
    bool([
      { term: { eventName: "harness.project.snapshot" } },
      exists("properties.projectId"),
      ...filters
    ]),
    { id: "properties.projectId" },
    latest("eventTime", [
      ...userFields,
      ...[
        "name",
        "projectCode",
        "projectFromLean",
        "adapterName",
        "lifecycleCreatedAt",
        "creatorSapId",
        "creatorYstId",
        "creatorUserName",
        "creatorUpperOrgLv1",
        "creatorUpperOrgLv0"
      ].map((f) => "properties." + f)
    ])
  )
  const byId = new Map<string, AwardProject>()
  function projectRow(id: string) {
    const known = byId.get(id)
    if (known) return known
    const row: AwardProject = {
      id,
      name: "",
      plugin: "",
      creatorId: "",
      creator: "",
      room: "",
      group: "",
      createdAt: "",
      created: false,
      prjCode: "",
      features: 0,
      turns: 0,
      codeStats: null
    }
    byId.set(id, row)
    return row
  }
  for (const raw of snapshots) {
    const id = text(record(raw.key).id)
    if (!id) continue
    if (byId.has(id)) throw new Error("项目快照重复，请刷新后重试")
    const hit = source(raw),
      p = record(hit.properties)
    const row = projectRow(id)
    row.name = text(p.name)
    row.plugin = text(p.adapterName)
    // Do not attribute an older snapshot to a different reporting user.
    const creatorLogin = awardAccountId(text(p.creatorYstId))
    row.creatorId =
      awardAccountId(text(p.creatorSapId)) ||
      (!creatorLogin || creatorLogin === text(hit.ystId) ? awardAccountId(text(hit.sapId)) : "")
    row.creator = text(p.creatorUserName) || text(hit.userName)
    row.room = text(p.creatorUpperOrgLv1) || text(hit.upperOrgLv1)
    row.group = text(p.creatorUpperOrgLv0) || text(hit.upperOrgLv0)
    row.createdAt = text(p.lifecycleCreatedAt)
    const t = Date.parse(row.createdAt)
    row.created = t >= Date.parse(range.from) && t <= Date.parse(range.to)
    row.prjCode = p.projectFromLean === true ? text(p.projectCode) : ""
  }

  const main = projectModeMainAgentConversationFilter()
  const activity: AwardDetailData["activity"] = []
  const [runs, skills] = await Promise.all([
    scan(
      "trace",
      bool([...trace, exists("harnessProjectId")]),
      { ...identity, ...project, plugin: "harnessAdapterName" },
      { main: { filter: main } }
    ),
    scan("trace", bool([...trace, exists("harnessProjectId"), exists("usedSkills")]), {
      ...project,
      skill: "usedSkills"
    })
  ])
  const owner = (k: Row) => ({
    user: awardAccountId(text(k.sap)),
    room: text(k.room),
    group: text(k.group)
  })
  for (const r of runs) {
    const k = record(r.key),
      id = text(k.project)
    if (!id) continue
    projectRow(id)
    activity.push({
      ...owner(k),
      project: id,
      feature: text(k.feature),
      plugin: text(k.plugin),
      turns: count(record(r.main).doc_count)
    })
  }
  const skillProjects = skills.flatMap((r) => {
    const k = record(r.key)
    return text(k.project) && text(k.skill)
      ? [{ project: text(k.project), skill: text(k.skill), feature: text(k.feature) }]
      : []
  })

  const [codeRows, adapterRows] = await Promise.all([
    scan(
      "event",
      bool([codeQuery, exists("properties.harnessProjectId")]),
      { id: "properties.harnessProjectId" },
      code.perBucketAggs
    ),
    scan(
      "event",
      bool([
        codeQuery,
        exists("properties.harnessProjectId"),
        exists("properties.harnessAdapterName")
      ]),
      { name: "properties.harnessAdapterName" },
      code.perBucketAggs
    )
  ])
  const pluginCode: AwardDetailData["pluginCode"] = new Map()
  for (const row of codeRows) {
    const id = text(record(row.key).id)
    if (id) projectRow(id).codeStats = normalizeCodeStatsFromContainer(row)
  }
  for (const row of adapterRows) {
    const name = text(record(row.key).name)
    if (name) pluginCode.set(name, normalizeCodeStatsFromContainer(row))
  }

  const bot = awardBotAggregation(botFilters)
  const [botRows, users] = await Promise.all([
    scan("event", bot.query, { sap: "sapId" }, { ...bot.aggs, ...latest("eventTime", userFields) }),
    scan("trace", bool([...trace, exists("usedSkills")]), identity)
  ])
  const bots = botRows.map((row) => {
    const u = source(row)
    return {
      sapId: text(record(row.key).sap),
      userName: text(u.userName),
      room: text(u.upperOrgLv1),
      group: text(u.upperOrgLv0),
      chatRuns: count(record(row.chat).doc_count),
      zhaohuGroupBindings: count(record(row.bindings).doc_count),
      assignedWorks: count(record(row.works).doc_count)
    }
  })
  const skillUsers = users.map((r) => owner(record(r.key))).filter((x) => x.user)

  // Count all turns per person/organization. Only enumerate thread IDs which could
  // contribute a project binding. Unbound conversations (even without a root) still count.
  const chatScope = { bool: { filter: [...trace, main], must_not: [exists("harnessProjectId")] } }
  const rootField = "properties.rootThreadId"
  const bindingEvent = { term: { eventName: CHAT_PROJECT_EVENT } }
  const roots = { sap: "sapId", root: rootField }
  const [totals, candidates] = await Promise.all([
    scan("trace", chatScope, identity),
    scan(
      "event",
      bool([
        bindingEvent,
        { term: { "properties.generationMode": "chat" } },
        exists("properties.projectCode"),
        exists(rootField),
        exists("sapId")
      ]),
      roots
    )
  ])
  const chats = totals.map((r) => ({
    ...owner(record(r.key)),
    turns: count(r.doc_count),
    code: ""
  }))
  const activeAccounts = new Set(totals.map((r) => text(record(r.key).sap)).filter(Boolean))
  const possible = new Map<string, { sapId: string; rootThreadId: string }>()
  for (const row of candidates) {
    const k = record(row.key)
    const sapId = text(k.sap),
      rootThreadId = text(k.root)
    if (rootThreadId && activeAccounts.has(sapId))
      possible.set(projectMetricChatRootKey(sapId, rootThreadId), { sapId, rootThreadId })
  }
  const rootIds = [...new Set(Array.from(possible.values(), (root) => root.rootThreadId))]
  await mapAwardBatches(rootIds, 2000, async (ids) => {
    const matched = await scan(
      "trace",
      bool([chatScope, { terms: { rootThreadId: ids } }, exists("sapId")]),
      { ...identity, root: "rootThreadId" }
    )
    const relevant = new Map<string, { sapId: string; rootThreadId: string }>()
    const matches = matched.flatMap((r) => {
      const k = record(r.key)
      const key = projectMetricChatRootKey(text(k.sap), text(k.root))
      const root = possible.get(key)
      if (!root) return []
      relevant.set(key, root)
      return [{ key, person: owner(k) }]
    })
    const bound = new Map<string, string>()
    for (const chunk of chunkProjectMetricChatRoots([...relevant.values()], undefined, 500)) {
      // Read the latest event including unbinds, even if outside the award period.
      const bindings = await scan(
        "event",
        bool([bindingEvent, projectMetricChatRootFilter(chunk, rootField)]),
        roots,
        latest("eventTime", [
          "properties.generationMode",
          "properties.projectCode",
          "properties.projectFromLean"
        ])
      )
      if (bindings.length !== chunk.length) throw new Error("对话项目绑定返回不完整")
      for (const r of bindings) {
        const k = record(r.key),
          p = record(source(r).properties),
          code = text(p.projectCode)
        if (p.generationMode === "chat" && code)
          bound.set(
            projectMetricChatRootKey(text(k.sap), text(k.root)),
            JSON.stringify([p.projectFromLean === true, code])
          )
      }
    }
    // A project contributes a distinct code only. Its turns are already in totals.
    for (const { key, person } of matches) {
      const code = bound.get(key)
      if (code) chats.push({ ...person, turns: 0, code })
    }
  })
  return {
    projects: [...byId.values()],
    activity,
    skillProjects,
    skillUsers,
    bots,
    chats,
    pluginCode
  }
}
