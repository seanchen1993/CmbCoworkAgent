import type { AwardCode, AwardUser } from "../../shared/dashboard-awards"
import { computeAdoptionRate, type DashboardCodeStats } from "./dashboard-code-stats"
import { mergeDashboardCodeStats } from "./dashboard-efficiency"
import { readOrgText, TRACE_BUDGET_PLACEHOLDER } from "./dashboard-org-fields"

export const invalidAwardSapIds = [
  TRACE_BUDGET_PLACEHOLDER,
  "unknown",
  "null",
  "undefined",
  "anonymous",
  "-"
]

export function awardAccountId(raw?: string): string {
  const id = readOrgText(raw) ?? ""
  return invalidAwardSapIds.includes(id.toLowerCase()) ? "" : id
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

/** ES already groups by SAP. Only fold whitespace variants of that same key. */
export function indexAwardUsers(rows: AwardUser[]) {
  const groups = new Map<string, AwardUser[]>()
  for (const row of rows) {
    const id = awardAccountId(row.sapId)
    if (!id) continue
    const group = groups.get(id) ?? []
    group.push(row)
    groups.set(id, group)
  }
  const users = new Map<string, AwardUser>()
  for (const [id, group] of groups) {
    // Prefer a trace profile over a code-only account. Never join on a name.
    const primary = group.reduce((best, row) => (row.callCount > best.callCount ? row : best))
    const user = { ...primary, sapId: id }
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
  return users
}
