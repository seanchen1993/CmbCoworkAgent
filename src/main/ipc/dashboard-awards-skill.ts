import { normalizeSkillIdentifierText, normalizeSkillQueryName } from "../utils/skill-identifiers"
import { buildSkillUsageMatchFilter } from "./dashboard-skill-usage"
import { collectDashboardCompositeBuckets } from "./dashboard-composite"

export interface AwardSkillCandidate {
  /** One row per base skill, regardless of marketplace versions or name casing. */
  key: string
  bases: string[]
}

export function groupAwardSkillCandidates(names: string[]): AwardSkillCandidate[] {
  const groups = new Map<string, Set<string>>()
  for (const raw of Array.isArray(names) ? names : []) {
    const identifier = normalizeSkillIdentifierText(String(raw || ""))
    const base = normalizeSkillQueryName(identifier)
    if (!base) continue
    const key = base.toLowerCase()
    const group = groups.get(key) ?? new Set<string>()
    group.add(base)
    group.add(key)
    groups.set(key, group)
  }
  return Array.from(groups, ([key, group]) => ({
    key,
    bases: Array.from(group)
  }))
}

/** Awards use the same bare-name / version-prefix rule as marketplace usage. */
export function buildAwardSkillMatchFilter(
  candidate: AwardSkillCandidate,
  fields: readonly string[]
): Record<string, unknown> {
  return buildSkillUsageMatchFilter(candidate.bases, fields)
}

/** Project / feature counts must use the same bare-name or lowercase -v prefix
 * as the call buckets, including build suffixes not understood by semver. */
export function awardUsageKeys(identifier: string, candidates: ReadonlySet<string>): string[] {
  const matches: string[] = []
  const literal = identifier.toLowerCase()
  if (candidates.has(literal)) matches.push(literal)
  for (let i = identifier.indexOf("-v"); i >= 0; i = identifier.indexOf("-v", i + 2)) {
    const base = identifier.slice(0, i).toLowerCase()
    if (candidates.has(base)) matches.push(base)
  }
  return matches
}

/** At most two batches run at once. A failure rejects the entire result. */
export async function mapAwardBatches<T, R>(
  items: T[],
  size: number,
  execute: (batch: T[]) => Promise<R>
): Promise<R[]> {
  if (!Number.isInteger(size) || size < 1) throw new Error("Invalid award batch size")
  const results: R[] = []
  for (let index = 0; index < items.length; index += size * 2) {
    const batches = [
      items.slice(index, index + size),
      items.slice(index + size, index + size * 2)
    ].filter((batch) => batch.length > 0)
    results.push(...(await Promise.all(batches.map(execute))))
  }
  return results
}

type JsonRecord = Record<string, unknown>
function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {}
}

export function readCompleteAwardAggregation(rawValue: unknown, name: string): JsonRecord {
  const raw = record(rawValue)
  if (raw.timed_out || Number(record(raw._shards).failed) > 0) {
    throw new Error("评奖查询未完整返回，请重试")
  }
  const aggs = record(raw.aggregations)
  if (!aggs[name]) throw new Error("评奖查询缺少统计结果")
  return record(aggs[name])
}

/** Composite cursors enumerate all candidates instead of selecting top terms. */
export async function fetchAllAwardCompositeBuckets(
  body: JsonRecord,
  aggregation: string,
  execute: (body: JsonRecord) => Promise<unknown>
): Promise<JsonRecord[]> {
  return collectDashboardCompositeBuckets(body, aggregation, execute, readCompleteAwardAggregation)
}

/** Count base names once even when a user/team used several versions. */
export function countAwardDistinctSkills(
  buckets: JsonRecord[],
  owner: (key: JsonRecord) => string
): Map<string, number> {
  const skills = new Map<string, Set<string>>()
  for (const bucket of buckets) {
    const key = record(bucket.key)
    const skill = normalizeSkillQueryName(String(key.skill || "")).toLowerCase()
    if (!skill) continue
    const id = owner(key)
    const names = skills.get(id) ?? new Set<string>()
    names.add(skill)
    skills.set(id, names)
  }
  return new Map(Array.from(skills, ([key, values]) => [key, values.size]))
}
