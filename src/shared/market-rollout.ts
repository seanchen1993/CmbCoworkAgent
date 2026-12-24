/**
 * Shared market rollout metadata.
 *
 * Existing market records use grayUserIds and grayOrgs in extra_json.  The
 * timer fields below are deliberately additive so older records keep their
 * original visibility behavior.
 */

export const MARKET_ROLLOUT_MIN_MINUTES = 1
// Keep additions inside JavaScript's valid Date range. This is an overflow
// guard, not a product limit on how long a rollout may run.
export const MARKET_ROLLOUT_MAX_MINUTES = Math.floor(8_640_000_000_000_000 / 60_000)

export type MarketRolloutStatus = "active" | "promoted"

export interface MarketRolloutMetadata {
  grayUserIds?: string[]
  grayOrgs?: string[]
  grayStartedAt?: string
  grayAutoPromoteAfterMinutes?: number
  grayStatus?: MarketRolloutStatus
  [key: string]: unknown
}

export interface MarketRolloutTiming {
  status: "public" | "gray"
  startedAt?: string
  autoPromoteAfterMinutes?: number
  scheduledPromoteAt?: string
  remainingMs?: number
}

function readObject(extraJson?: string): MarketRolloutMetadata {
  if (!extraJson?.trim()) return {}
  try {
    const parsed = JSON.parse(extraJson) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as MarketRolloutMetadata)
      : {}
  } catch {
    return {}
  }
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    )
  )
}

export function normalizeMarketRolloutMinutes(value: unknown): number | undefined {
  const numeric = typeof value === "string" && value.trim() ? Number(value) : value
  if (typeof numeric !== "number" || !Number.isFinite(numeric)) return undefined
  const minutes = Math.floor(numeric)
  if (minutes < MARKET_ROLLOUT_MIN_MINUTES) return undefined
  return Math.min(MARKET_ROLLOUT_MAX_MINUTES, minutes)
}

export function parseMarketRolloutMetadata(extraJson?: string): MarketRolloutMetadata {
  const parsed = readObject(extraJson)
  const userIds = normalizeStringList(parsed.grayUserIds)
  const orgs = normalizeStringList(parsed.grayOrgs)
  const minutes = normalizeMarketRolloutMinutes(parsed.grayAutoPromoteAfterMinutes)
  const status = parsed.grayStatus === "promoted" ? "promoted" : "active"

  return {
    ...parsed,
    grayUserIds: userIds,
    grayOrgs: orgs,
    ...(parsed.grayStartedAt && typeof parsed.grayStartedAt === "string"
      ? { grayStartedAt: parsed.grayStartedAt.trim() }
      : {}),
    ...(minutes === undefined ? {} : { grayAutoPromoteAfterMinutes: minutes }),
    grayStatus: status
  }
}

export function hasMarketGrayTargets(extraJson?: string): boolean {
  const metadata = parseMarketRolloutMetadata(extraJson)
  return Boolean(metadata.grayUserIds?.length || metadata.grayOrgs?.length)
}

export function getMarketRolloutTiming(
  extraJson?: string,
  now: Date | number | string = Date.now()
): MarketRolloutTiming {
  const metadata = parseMarketRolloutMetadata(extraJson)
  if (!metadata.grayUserIds?.length && !metadata.grayOrgs?.length) {
    return { status: "public" }
  }
  if (metadata.grayStatus === "promoted") {
    return {
      status: "public",
      startedAt: metadata.grayStartedAt,
      autoPromoteAfterMinutes: metadata.grayAutoPromoteAfterMinutes
    }
  }

  const startedAt = metadata.grayStartedAt?.trim()
  const duration = metadata.grayAutoPromoteAfterMinutes
  const startMs = startedAt ? Date.parse(startedAt) : Number.NaN
  if (!startedAt || !Number.isFinite(startMs) || !duration) {
    // Legacy gray records have no timer. Keep them restricted indefinitely.
    return {
      status: "gray",
      startedAt,
      autoPromoteAfterMinutes: duration
    }
  }

  const scheduledMs = startMs + duration * 60_000
  const scheduledDate = new Date(scheduledMs)
  if (Number.isNaN(scheduledDate.getTime())) {
    return {
      status: "gray",
      startedAt,
      autoPromoteAfterMinutes: duration
    }
  }
  const nowMs =
    typeof now === "number" ? now : typeof now === "string" ? Date.parse(now) : now.getTime()
  if (!Number.isFinite(nowMs) || nowMs < scheduledMs) {
    return {
      status: "gray",
      startedAt,
      autoPromoteAfterMinutes: duration,
      scheduledPromoteAt: scheduledDate.toISOString(),
      remainingMs: Math.max(0, scheduledMs - (Number.isFinite(nowMs) ? nowMs : Date.now()))
    }
  }

  return {
    status: "public",
    startedAt,
    autoPromoteAfterMinutes: duration,
    scheduledPromoteAt: scheduledDate.toISOString(),
    remainingMs: 0
  }
}

export function isMarketRolloutPublic(extraJson?: string, now?: Date | number | string): boolean {
  return getMarketRolloutTiming(extraJson, now).status === "public"
}

export function buildMarketRolloutExtraJson(options: {
  existingExtraJson?: string
  grayUserIds: string[]
  grayOrgs: string[]
  autoPromoteAfterMinutes?: unknown
  startedAt?: string
}): string {
  const payload = { ...readObject(options.existingExtraJson) }
  const userIds = normalizeStringList(options.grayUserIds)
  const orgs = normalizeStringList(options.grayOrgs)
  const minutes = normalizeMarketRolloutMinutes(options.autoPromoteAfterMinutes)

  if (userIds.length > 0) payload.grayUserIds = userIds
  else delete payload.grayUserIds
  if (orgs.length > 0) payload.grayOrgs = orgs
  else delete payload.grayOrgs

  if (userIds.length > 0 || orgs.length > 0) {
    const startedAt = options.startedAt?.trim()
    if (startedAt) payload.grayStartedAt = startedAt
    if (minutes !== undefined) payload.grayAutoPromoteAfterMinutes = minutes
    else delete payload.grayAutoPromoteAfterMinutes
    payload.grayStatus = "active"
  } else {
    delete payload.grayStartedAt
    delete payload.grayAutoPromoteAfterMinutes
    delete payload.grayStatus
  }

  return JSON.stringify(payload)
}
