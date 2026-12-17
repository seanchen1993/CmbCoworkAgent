import type { AwardCode, AwardUser } from "../../shared/dashboard-awards"
import { computeAdoptionRate, type DashboardCodeStats } from "./dashboard-code-stats"
import { mergeDashboardCodeStats } from "./dashboard-efficiency"
import { readOrgText } from "./dashboard-org-fields"
import { countAwardDistinctSkills, mapAwardBatches } from "./dashboard-awards-skill"

type Row = Record<string, unknown>
/** Keep lookup aliases inside the main process, never in the published report. */
export type AwardAccount = AwardUser & { ystIds?: string[] }

export function awardAccountId(raw?: string): string {
  const id = readOrgText(raw) ?? ""
  return /^(unknown|null|undefined|anonymous|-)$/i.test(id) ? "" : id
}

export function awardPersonKey(raw?: string): string {
  const id = awardAccountId(raw)
  return /^\d{6}$/.test(id) ? "80" + id : id
}

function mergedCode(rows: AwardUser[]): AwardCode | null {
  const stats = rows.flatMap((row) => (row.codeStats ? [row.codeStats] : []))
  if (stats.length < 2) return stats[0] ?? null
  // Live ES buckets retain raw measured counters, including cross-account commits.
  if (stats.every((s): s is DashboardCodeStats => "measuredGeneratedLines" in s))
    return mergeDashboardCodeStats(stats)
  // An already projected AwardCode only carries the three denominators.
  const sum = (key: keyof AwardCode) => stats.reduce((n, s) => n + (s[key] ?? 0), 0)
  const adoptedLines = sum("adoptedLines")
  const pushedAdoptedLines = sum("pushedAdoptedLines")
  const effectiveGeneratedLines = sum("effectiveGeneratedLines")
  const inclusiveEffectiveGeneratedLines = sum("inclusiveEffectiveGeneratedLines")
  const pushedEffectiveGeneratedLines = sum("pushedEffectiveGeneratedLines")
  return {
    generatedLines: sum("generatedLines"),
    adoptedLines,
    pushedAdoptedLines,
    effectiveGeneratedLines,
    inclusiveEffectiveGeneratedLines,
    pushedEffectiveGeneratedLines,
    measuredAdoptionRate: computeAdoptionRate(adoptedLines, effectiveGeneratedLines),
    inclusiveAdoptionRate: computeAdoptionRate(adoptedLines, inclusiveEffectiveGeneratedLines),
    pushedAdoptionRate: computeAdoptionRate(pushedAdoptedLines, pushedEffectiveGeneratedLines),
    inclusivePushedAdoptionRate: computeAdoptionRate(
      pushedAdoptedLines,
      inclusiveEffectiveGeneratedLines
    )
  }
}

/** ES groups by login, while the report, bots and knowledge use employee IDs. */
export function indexAwardUsers(rows: AwardAccount[]) {
  const groups = new Map<string, AwardAccount[]>()
  const aliases = new Map<string, string | null>()
  for (const row of rows) {
    const id = awardPersonKey(row.sapId) || awardPersonKey(row.ystId)
    if (!id) continue
    const group = groups.get(id) ?? []
    group.push(row)
    groups.set(id, group)
    for (const raw of row.ystIds ?? [row.ystId]) {
      const alias = awardAccountId(raw)
      if (alias) aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== id ? null : id)
    }
  }
  const users = new Map<string, AwardUser>()
  for (const [id, group] of groups) {
    // Prefer a trace profile over a code-only account. Never join on a name.
    const primary = group.reduce((best, row) => (row.callCount > best.callCount ? row : best))
    const sapId = group.some((u) => awardAccountId(u.sapId)) ? id : ""
    const user: AwardAccount = {
      ...primary,
      sapId,
      ystId: awardAccountId(primary.ystId) || undefined
    }
    delete user.ystIds
    if (group.length > 1) {
      const sum = (
        key: "callCount" | "skillUsageCount" | "toolCallCount" | "threadCount" | "skillCount"
      ) => group.reduce((total, row) => total + row[key], 0)
      const org = primary.upperOrgLv1 ? primary : group.find((u) => u.upperOrgLv1)
      user.userName =
        readOrgText(primary.userName) || group.find((u) => readOrgText(u.userName))?.userName || ""
      user.upperOrgLv1 = org?.upperOrgLv1
      user.upperOrgLv0 = org?.upperOrgLv0
      user.callCount = sum("callCount")
      user.skillUsageCount = sum("skillUsageCount")
      user.toolCallCount = sum("toolCallCount")
      user.threadCount = sum("threadCount")
      user.skillCount = sum("skillCount")
      user.codeStats = mergedCode(group)
    }
    users.set(id, user)
  }
  const knownUser = (raw: string) => {
    const id = awardPersonKey(raw)
    return groups.has(id) ? id : (aliases.get(awardAccountId(raw)) ?? id)
  }
  return { users, groups, knownUser }
}

export async function combineAwardAccounts(
  rows: AwardUser[],
  skills: Row[],
  loadThreads: (ids: string[]) => Promise<Row[]>
): Promise<AwardAccount[]> {
  const { users, groups } = indexAwardUsers(rows)
  const owner = new Map<string, string>()
  const overlapping: string[] = []
  const loginsById = new Map<string, string[]>()
  for (const [id, group] of groups) {
    const logins = group.flatMap((row) => (row.ystId ? [row.ystId] : []))
    for (const login of logins) owner.set(login, id)
    const active = group.filter((row) => row.threadCount > 0 && row.ystId)
    if (active.length > 1) overlapping.push(...active.map((row) => row.ystId!))
    if (logins.length > 1) loginsById.set(id, logins)
  }
  const counts = countAwardDistinctSkills(skills, (key) => owner.get(String(key.user)) ?? "")
  for (const [id, user] of users) user.skillCount = counts.get(id) ?? 0

  // Per-login cardinalities cannot be added when the same thread spans two logins.
  // Restrict the extra paged query to those logins, with the original time and org scope.
  const threads = new Map<string, Set<string>>()
  await mapAwardBatches(overlapping, 100, async (ids) => {
    const expected = new Set(ids)
    for (const bucket of await loadThreads(ids)) {
      const key = bucket.key as Row
      const id = owner.get(String(key.user))
      if (!id || !ids.includes(String(key.user)) || typeof key.thread !== "string")
        throw new Error("评奖会话归属不完整，请重试")
      expected.delete(String(key.user))
      const seen = threads.get(id) ?? new Set<string>()
      seen.add(key.thread)
      threads.set(id, seen)
    }
    if (expected.size) throw new Error("评奖会话统计未完整返回，请重试")
  })
  return Array.from(users, ([id, user]) => {
    const logins = loginsById.get(id)
    return logins
      ? { ...user, ystIds: logins, threadCount: threads.get(id)?.size ?? user.threadCount }
      : user
  })
}
