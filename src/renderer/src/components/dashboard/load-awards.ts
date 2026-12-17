import type { AwardRange } from "../../../../shared/dashboard-awards"
import {
  buildUploaderIdCandidates,
  getUploaderIdCandidates,
  parseUploaderIdentity,
  type UploaderProfileInfo
} from "../../../../shared/market-item-visibility"
import { marketApi, type MarketItem } from "../../api/market"
import { normalizeMarketSkillKey } from "./skill-market"
import type { AwardDisplay } from "./award-tables"

type SkillUploaderProfile = UploaderProfileInfo & { upperOrgLv0?: string; upperOrgLv1?: string }

function getMarketSkillQueryNames(item: MarketItem): string[] {
  return [item.name, item.filename].map((value) => value?.trim() || "").filter(Boolean)
}

function isMarketSkillUploadedInRange(item: MarketItem, range: AwardRange): boolean {
  const uploadedAt = Date.parse(item.created_at)
  const from = Date.parse(range.from)
  const to = Date.parse(range.to)
  if (!Number.isFinite(uploadedAt) || !Number.isFinite(from) || !Number.isFinite(to)) {
    return false
  }
  return uploadedAt >= from && uploadedAt <= to
}

function normalizeTeamOrgText(value?: string): string {
  return String(value || "")
    .replace(/／/g, "/")
    .replace(/\s+/g, "")
    .trim()
}

function findTeamShiInText(value: string | undefined, knownShiList: string[]): string | null {
  const text = normalizeTeamOrgText(value)
  if (!text) return null
  const exact = knownShiList.find((shi) => normalizeTeamOrgText(shi) === text)
  if (exact) return exact
  const sortedKnownShiList = [...knownShiList].sort(
    (a, b) => normalizeTeamOrgText(b).length - normalizeTeamOrgText(a).length
  )
  return (
    sortedKnownShiList.find((shi) => {
      const normalizedShi = normalizeTeamOrgText(shi)
      return Boolean(normalizedShi && text.includes(normalizedShi))
    }) ?? null
  )
}

function findTeamGroupInText(value: string | undefined, knownGroupList: string[]): string | null {
  const text = normalizeTeamOrgText(value)
  if (!text) return null
  const exact = knownGroupList.find((group) => normalizeTeamOrgText(group) === text)
  if (exact) return exact
  const sortedKnownGroupList = [...knownGroupList].sort(
    (a, b) => normalizeTeamOrgText(b).length - normalizeTeamOrgText(a).length
  )
  return (
    sortedKnownGroupList.find((group) => {
      const normalizedGroup = normalizeTeamOrgText(group)
      return Boolean(normalizedGroup && text.includes(normalizedGroup))
    }) ?? null
  )
}

function teamOrgContributionKey(shi: string, group?: string): string {
  return group ? `${shi}/${group}` : shi
}

function resolveTeamSkillOwnerOrg(
  item: MarketItem,
  uploaderProfiles: Record<string, SkillUploaderProfile>,
  knownShiList: string[],
  knownGroupsByShi: Map<string, string[]>
): { shi: string; group?: string } | null {
  const parsed = parseUploaderIdentity(item.user_id)
  const profile = getUploaderIdCandidates(item.user_id)
    .map((candidate) => uploaderProfiles[candidate])
    .find(Boolean)

  const candidates = [
    profile?.upperOrgLv1,
    profile?.orgName,
    parsed?.orgName,
    item.managerDepartment,
    item.user_id
  ]
  let shi: string | null = null
  for (const candidate of candidates) {
    shi = findTeamShiInText(candidate, knownShiList)
    if (shi) break
  }
  if (!shi) return null

  const knownGroupList = knownGroupsByShi.get(shi) ?? []
  let group: string | null = null
  for (const candidate of [profile?.upperOrgLv0, ...candidates]) {
    group = findTeamGroupInText(candidate, knownGroupList)
    if (group) break
  }
  return group ? { shi, group } : { shi }
}

type TeamSkillContributionBucket = {
  contributedSkillKeys: Set<string>
  coverageSkillNames: Set<string>
}

function addTeamSkillContribution(
  map: Map<string, TeamSkillContributionBucket>,
  key: string,
  contributionKey: string,
  item: MarketItem
): void {
  const entry = map.get(key) ?? {
    contributedSkillKeys: new Set<string>(),
    coverageSkillNames: new Set<string>()
  }
  entry.contributedSkillKeys.add(contributionKey)
  for (const name of getMarketSkillQueryNames(item)) entry.coverageSkillNames.add(name)
  map.set(key, entry)
}

function buildTeamSkillContributions(
  items: Iterable<MarketItem>,
  uploaderProfiles: Record<string, SkillUploaderProfile>,
  knownShiList: string[],
  knownGroupsByShi: Map<string, string[]>
): {
  byShi: Map<string, TeamSkillContributionBucket>
  byOrg: Map<string, TeamSkillContributionBucket>
} {
  const byShi = new Map<string, TeamSkillContributionBucket>()
  const byOrg = new Map<string, TeamSkillContributionBucket>()
  for (const item of items) {
    const owner = resolveTeamSkillOwnerOrg(item, uploaderProfiles, knownShiList, knownGroupsByShi)
    if (!owner) continue
    const contributionKey =
      normalizeMarketSkillKey(item.name) ||
      normalizeMarketSkillKey(item.filename) ||
      item.name?.trim()
    if (!contributionKey) continue
    addTeamSkillContribution(byShi, owner.shi, contributionKey, item)
    if (owner.group) {
      addTeamSkillContribution(
        byOrg,
        teamOrgContributionKey(owner.shi, owner.group),
        contributionKey,
        item
      )
    }
  }
  return { byShi, byOrg }
}

async function loadOwners(items: MarketItem[]) {
  const ids = Array.from(new Set(items.flatMap((item) => buildUploaderIdCandidates(item.user_id))))
  const profiles: Record<string, SkillUploaderProfile> = Object.create(null)
  if (!ids.length) return profiles
  const result = await window.api.dashboard.userProfiles(ids, { family: "awards-market" })
  if (!result.success || !result.data) throw new Error(result.error || "获取构建者信息失败")
  for (const u of result.data) {
    if (u.sapId)
      profiles[u.sapId] = {
        sapId: u.sapId,
        userName: u.userName,
        orgName: u.orgName ?? "",
        upperOrgLv0: u.upperOrgLv0,
        upperOrgLv1: u.upperOrgLv1
      }
  }
  return profiles
}
function indexItems(items: MarketItem[], plugin: boolean) {
  const index = new Map<string, MarketItem[]>()
  for (const item of items) {
    const name = item.name?.trim() || item.filename?.trim()
    const key = plugin ? name : normalizeMarketSkillKey(name)
    if (!key) continue
    const group = index.get(key) ?? []
    group.push(item)
    index.set(key, group)
  }
  return index
}

export async function loadAwards(
  range: AwardRange,
  rooms: string[],
  signal: AbortSignal,
  onProgress?: (stage: string) => void
): Promise<AwardDisplay> {
  const [skills, plugins] = await Promise.all([
    marketApi.getSkills({ signal }),
    marketApi.getPlugins({ allowMockOnError: import.meta.env.DEV, silent: true, signal })
  ])
  signal.throwIfAborted()
  if (!skills.success || !skills.data || skills.hasNextPage)
    throw new Error(skills.error || "技能市场列表未完整返回")
  if (!plugins.success || !plugins.data || plugins.hasNextPage)
    throw new Error(plugins.error || "插件市场列表未完整返回")
  const names = skills.data
    .map((item) => item.name?.trim() || item.filename?.trim())
    .filter(Boolean)
  onProgress?.("正在汇总评奖数据")
  const [profiles, result] = await Promise.all([
    loadOwners([...skills.data, ...plugins.data]),
    window.api.dashboard.awardsReport(range, names, rooms)
  ])
  signal.throwIfAborted()
  if (!result.success || !result.data) throw new Error(result.error || "评奖数据未完整返回")
  const report = result.data
  const knownRooms = report.teams.filter((t) => !t.group).map((t) => t.shi)
  const knownGroups = new Map<string, string[]>()
  for (const team of report.teams)
    if (team.group) {
      const groups = knownGroups.get(team.shi) ?? []
      groups.push(team.group)
      knownGroups.set(team.shi, groups)
    }
  const contributions = buildTeamSkillContributions(
    skills.data.filter((item) => isMarketSkillUploadedInRange(item, range)),
    profiles,
    knownRooms,
    knownGroups
  )
  const groups = [...contributions.byShi, ...contributions.byOrg].map(([shi, stats]) => ({
    shi,
    skillNames: [...stats.coverageSkillNames]
  }))
  let coverage: Record<string, number> = {}
  if (groups.length) {
    onProgress?.("正在核对技能覆盖室数")
    const res = await window.api.dashboard.awardsTeamSkillCoverage(range, groups)
    signal.throwIfAborted()
    if (!res.success || !res.data) throw new Error(res.error || "获取技能覆盖室数失败")
    coverage = res.data as Record<string, number>
    if (groups.some((g) => !Number.isSafeInteger(coverage[g.shi])))
      throw new Error("技能覆盖室数不完整")
  }
  function assets(items: MarketItem[], plugin: boolean) {
    const index = indexItems(items, plugin)
    return (plugin ? report.plugins : report.skills).map((row) => {
      const matches = index.get(row.skillKey) ?? []
      const authors = new Set<string>(),
        orgs = new Set<string>()
      for (const item of matches) {
        const parsed = parseUploaderIdentity(item.user_id)
        const profile = getUploaderIdCandidates(item.user_id)
          .map((id) => profiles[id])
          .find(Boolean)
        const org = profile?.upperOrgLv1
          ? [profile.upperOrgLv1, profile.upperOrgLv0].filter(Boolean).join(" / ")
          : profile?.orgName || parsed?.orgName || item.managerDepartment
        const author = profile?.userName || parsed?.userName || item.managerName || parsed?.sapId
        if (author) authors.add(author)
        if (org) orgs.add(org)
      }
      return {
        ...row,
        title: matches[0]?.chinese_name?.trim() || matches[0]?.name?.trim() || row.skillKey,
        author: [...authors].join("、"),
        organization: [...orgs].join("、")
      }
    })
  }
  return {
    ...report,
    skills: assets(skills.data, false),
    plugins: assets(plugins.data, true),
    teams: report.teams.map((team) => {
      const key = teamOrgContributionKey(team.shi, team.group)
      const stats = (team.group ? contributions.byOrg : contributions.byShi).get(key)
      return {
        ...team,
        contributed: stats?.contributedSkillKeys.size ?? 0,
        coverage: coverage[key] ?? 0
      }
    })
  }
}
