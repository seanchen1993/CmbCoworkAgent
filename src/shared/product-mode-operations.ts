/** Product-mode business facts. Counts are derived from these events, not emitted separately. */
export const PRODUCT_EVENTS = {
  created: "product.requirement.created",
  nameUpdated: "product.requirement.name_updated",
  deleted: "product.requirement.deleted",
  prd: "product.prd.generated",
  published: "product.requirement.published",
  prototypeBound: "product.prototype.bound",
  prototypeUnbound: "product.prototype.unbound",
  designLinked: "product.design.linked",
  designUnlinked: "product.design.unlinked",
  developmentLinked: "product.development.linked",
  developmentUnlinked: "product.development.unlinked"
} as const

export type ProductCreationEntry = "draft" | "local"

export function normalizeProductRequirementName(value: unknown): string | null {
  const name = typeof value === "string" ? value.trim() : ""
  return name && name !== "新需求草稿" && !/^Thread \d+$/i.test(name) ? name : null
}

export interface ProductEventFact {
  eventName: string
  eventTime: string
  userName?: string
  sapId?: string
  orgName?: string
  pathName?: string
  upperOrgLv1?: string
  upperOrgLv2?: string
  properties: {
    requirementId?: string
    requirementName?: string
    requirementOrigin?: string
    creationEntry?: string
    prototypeId?: string
    entrySurface?: string
    systemId?: string
  }
}

export type ProductRankingMetric = "created" | "prd" | "published"

export interface ProductOperationCounts {
  created: number
  draftCreated: number
  prdCreated: number
  prd: number
  published: number
  prototypes: number
  localDesign: number
  spaceDesign: number
  localDevelopment: number
  spaceDevelopment: number
}

const compareUserIds = new Intl.Collator("zh-CN", { numeric: true }).compare

const emptyOperationCounts = (): ProductOperationCounts => ({
  created: 0,
  draftCreated: 0,
  prdCreated: 0,
  prd: 0,
  published: 0,
  prototypes: 0,
  localDesign: 0,
  spaceDesign: 0,
  localDevelopment: 0,
  spaceDevelopment: 0
})

export interface ProductRequirementDetail {
  id: string
  name: string | null
  time: string | null
  user: string | null
  org: string | null
  designed: boolean
  developed: boolean
  prototypes: number
}

export interface LocalProductRequirementDetail extends ProductRequirementDetail {
  creationEntry: ProductCreationEntry | null
  prd: boolean
  published: boolean
}

function readCreationEntry(event?: ProductEventFact): ProductCreationEntry | null {
  const entry = event?.properties?.creationEntry
  return entry === "draft" || entry === "local" ? entry : null
}

function isSpaceProductRequirement(event: ProductEventFact): boolean {
  return (
    event.properties?.requirementOrigin === "space" ||
    event.properties?.entrySurface === "requirement_space" ||
    event.properties?.requirementId?.trim().startsWith("space:") === true
  )
}

function productEventOrg(event: ProductEventFact): string | null {
  return (
    event.upperOrgLv1?.trim() ||
    event.pathName
      ?.split("/")
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1) ||
    event.orgName?.trim() ||
    null
  )
}

type TimedFact = { event: ProductEventFact; at: number }

type RequirementActivity = {
  creationEntry?: ProductCreationEntry
  prd: boolean
  published: boolean
  designed: boolean
  developed: boolean
  prototypes?: Set<string>
  snapshot?: TimedFact
  name?: { value: string; at: number }
}

function creationEntryOf(row?: RequirementActivity): ProductCreationEntry {
  return readCreationEntry(row?.snapshot?.event) ?? row?.creationEntry ?? "local"
}

function eventIdentity(fact?: TimedFact): Pick<ProductRequirementDetail, "time" | "user" | "org"> {
  const event = fact?.event
  return {
    time: event?.eventTime ?? null,
    user: event?.userName?.trim() || event?.sapId?.trim() || null,
    org: event ? productEventOrg(event) : null
  }
}

function compareRequirementTime(a: number | undefined, b: number | undefined): number {
  return (b ?? -Infinity) - (a ?? -Infinity) || 0
}

function requirementRows<T>(
  activity: Map<string, RequirementActivity>,
  project: (row: ProductRequirementDetail, activity: RequirementActivity) => T
): T[] {
  return [...activity]
    .sort(
      ([aId, a], [bId, b]) =>
        compareRequirementTime(a.snapshot?.at, b.snapshot?.at) || compareUserIds(aId, bId)
    )
    .map(([id, row]) =>
      project(
        {
          id,
          ...eventIdentity(row.snapshot),
          name: row.name?.value ?? null,
          designed: row.designed,
          developed: row.developed,
          prototypes: row.prototypes?.size ?? 0
        },
        row
      )
    )
}

/** Only missing snapshots are enriched. Historical facts must already be scope-filtered. */
export function fillProductRequirementCreations(
  rows: LocalProductRequirementDetail[],
  events: ProductEventFact[]
): LocalProductRequirementDetail[] {
  if (events.length === 0) return rows
  const byId = new Map<string, TimedFact>()
  for (const event of events) {
    const id = event.properties?.requirementId?.trim()
    if (!id || event.eventName !== PRODUCT_EVENTS.created || isSpaceProductRequirement(event))
      continue
    const at = Date.parse(event.eventTime)
    if (Number.isFinite(at) && at < (byId.get(id)?.at ?? Infinity)) byId.set(id, { event, at })
  }
  const known: LocalProductRequirementDetail[] = []
  const missing: LocalProductRequirementDetail[] = []
  const filled: Array<{ row: LocalProductRequirementDetail; at: number }> = []
  for (const row of rows) {
    if (row.time) {
      known.push(row)
      continue
    }
    const fact = byId.get(row.id)
    if (fact) {
      const name = fact.event.properties.requirementName?.trim() || null
      filled.push({
        row: {
          ...row,
          ...eventIdentity(fact),
          name: row.name ?? name,
          creationEntry: readCreationEntry(fact.event) ?? row.creationEntry
        },
        at: fact.at
      })
    } else {
      missing.push(row)
    }
  }
  // Enrichment only looks before the filter's start; known rows remain ahead of filled rows.
  filled.sort((a, b) => b.at - a.at || compareUserIds(a.row.id, b.row.id))
  return [...known, ...filled.map(({ row }) => row), ...missing]
}

/** Name facts never establish a creation snapshot or increment any metric. */
export function fillProductRequirementNames(
  rows: LocalProductRequirementDetail[],
  events: ProductEventFact[]
): LocalProductRequirementDetail[] {
  const latest = new Map<string, { name: string; at: number }>()
  for (const event of events) {
    if (event.eventName !== PRODUCT_EVENTS.nameUpdated || isSpaceProductRequirement(event)) continue
    const id = event.properties?.requirementId?.trim()
    const name = normalizeProductRequirementName(event.properties?.requirementName)
    const at = Date.parse(event.eventTime)
    if (!id || !name || !Number.isFinite(at)) continue
    if (at >= (latest.get(id)?.at ?? -Infinity)) latest.set(id, { name, at })
  }
  return latest.size ? rows.map(row => {
    const fact = latest.get(row.id)
    return fact && fact.name !== row.name ? { ...row, name: fact.name } : row
  }) : rows
}

export interface ProductOperationsData {
  totals: ProductOperationCounts & {
    prototypeRequirements: number
    prdOfCreated: number | null
    publishedOfPrd: number | null
    localDesignOfPrd: number | null
    localDevelopmentOfPrd: number | null
  }
  users: Array<{ id: string; name: string; count: number }>
  usersByMetric: Record<ProductRankingMetric, Array<{ id: string; name: string; count: number }>>
  orgs: Array<{ name: string; count: number }>
  orgsByMetric: Record<ProductRankingMetric, Array<{ name: string; count: number }>>
  orgDetails: Array<ProductOperationCounts & { name: string }>
  userDetails: Array<ProductOperationCounts & { id: string; name: string }>
  localRequirementDetails: LocalProductRequirementDetail[]
  spaceRequirementDetails: ProductRequirementDetail[]
}

type ProductEventMetric = Exclude<keyof ProductOperationCounts, "draftCreated" | "prdCreated">

function operationMetric(event: ProductEventFact): ProductEventMetric | null {
  switch (event.eventName) {
    case PRODUCT_EVENTS.created:
      return "created"
    case PRODUCT_EVENTS.prd:
      return "prd"
    case PRODUCT_EVENTS.published:
      return "published"
    case PRODUCT_EVENTS.prototypeBound:
      return "prototypes"
    case PRODUCT_EVENTS.designLinked:
      return event.properties.entrySurface === "requirement_space" ? "spaceDesign" : "localDesign"
    case PRODUCT_EVENTS.developmentLinked:
      return event.properties.entrySurface === "requirement_space"
        ? "spaceDevelopment"
        : "localDevelopment"
    default:
      return null
  }
}

export function aggregateProductOperations(
  events: ProductEventFact[],
  range: { from: string; to: string }
): ProductOperationsData {
  const fromMs = Date.parse(range.from)
  const toMs = Date.parse(range.to)
  const inRange = (at: number): boolean => at >= fromMs && at <= toMs
  const totals: Record<ProductEventMetric, Set<string>> = {
    created: new Set(),
    prd: new Set(),
    published: new Set(),
    prototypes: new Set(),
    localDesign: new Set(),
    spaceDesign: new Set(),
    localDevelopment: new Set(),
    spaceDevelopment: new Set()
  }
  const prototypeRequirements = new Set<string>()
  const metrics: ProductRankingMetric[] = ["created", "prd", "published"]
  const usersByMetric = Object.fromEntries(
    metrics.map((metric) => [
      metric,
      new Map<string, { id: string; name: string; ids: Set<string> }>()
    ])
  ) as Record<ProductRankingMetric, Map<string, { id: string; name: string; ids: Set<string> }>>
  const orgsByMetric = Object.fromEntries(
    metrics.map((metric) => [metric, new Map<string, Set<string>>()])
  ) as Record<ProductRankingMetric, Map<string, Set<string>>>
  const orgDetails = new Map<string, ProductOperationsData["orgDetails"][number]>()
  const orgMetricIds = new Map<string, Set<string>>()
  const userDetails = new Map<string, ProductOperationsData["userDetails"][number]>()
  const userMetricIds = new Map<string, Set<string>>()
  const countDetail = (
    detail: ProductOperationCounts,
    seenByGroup: Map<string, Set<string>>,
    group: string,
    metric: keyof ProductOperationCounts,
    id: string
  ): void => {
    const key = group + "\u0000" + metric
    let seen = seenByGroup.get(key)
    if (!seen) seenByGroup.set(key, (seen = new Set<string>()))
    if (seen.has(id)) return
    seen.add(id)
    detail[metric] += 1
  }
  const localRequirements = new Map<string, RequirementActivity>()
  const nameFacts: ProductEventFact[] = []
  const spaceRequirements = new Map<string, RequirementActivity>()
  const firstPrd = new Map<string, number>()
  const firstCreated = new Map<string, number>()
  const firstPublished = new Map<string, ProductEventFact>()
  const firstLocalDesign = new Map<string, ProductEventFact>()
  const firstLocalDevelopment = new Map<string, ProductEventFact>()
  for (const event of events) {
    const id = event.properties?.requirementId?.trim()
    if (!id) continue
    const at = Date.parse(event.eventTime)
    if (event.eventName === PRODUCT_EVENTS.nameUpdated) {
      nameFacts.push(event)
      continue
    }
    if (event.eventName === PRODUCT_EVENTS.created && !firstCreated.has(id))
      firstCreated.set(id, at)
    if (event.eventName === PRODUCT_EVENTS.prd && !firstPrd.has(id)) firstPrd.set(id, at)
    if (event.eventName === PRODUCT_EVENTS.published && !firstPublished.has(id))
      firstPublished.set(id, event)
    if (
      event.eventName === PRODUCT_EVENTS.designLinked &&
      event.properties.entrySurface === "local_requirement" &&
      !firstLocalDesign.has(id)
    )
      firstLocalDesign.set(id, event)
    if (
      event.eventName === PRODUCT_EVENTS.developmentLinked &&
      event.properties.entrySurface === "local_requirement" &&
      !firstLocalDevelopment.has(id)
    )
      firstLocalDevelopment.set(id, event)
    if (!inRange(at)) continue
    const org = productEventOrg(event) ?? "未归类"
    let detail = orgDetails.get(org)
    if (!detail) {
      detail = { name: org, ...emptyOperationCounts() }
      orgDetails.set(org, detail)
    }
    const key = operationMetric(event)
    if (key === "created" || key === "prd" || key === "published") {
      const users = usersByMetric[key]
      const orgs = orgsByMetric[key]
      const userId = event.sapId?.trim() || event.userName?.trim() || "unknown"
      let user = users.get(userId)
      if (!user) {
        user = { id: userId, name: event.userName?.trim() || userId, ids: new Set() }
        users.set(userId, user)
      }
      user.ids.add(id)
      let orgIds = orgs.get(org)
      if (!orgIds) orgs.set(org, (orgIds = new Set()))
      orgIds.add(id)
    }
    if (key) {
      const inSpace = isSpaceProductRequirement(event)
      const prototypeId = key === "prototypes" ? event.properties.prototypeId?.trim() : undefined
      if (
        (key !== "prototypes" || prototypeId) &&
        (!inSpace || (key !== "created" && key !== "prd" && key !== "published"))
      ) {
        const activity = inSpace ? spaceRequirements : localRequirements
        let row = activity.get(id)
        if (!row) {
          row = { prd: false, published: false, designed: false, developed: false }
          activity.set(id, row)
        }
        if (!inSpace) row.creationEntry ??= readCreationEntry(event) ?? undefined
        row.prd ||= key === "prd"
        row.published ||= key === "published"
        row.designed ||= key === "localDesign" || key === "spaceDesign"
        row.developed ||= key === "localDevelopment" || key === "spaceDevelopment"
        if (prototypeId) (row.prototypes ??= new Set()).add(prototypeId)

        const snapshot = row.snapshot
        if (
          inSpace
            ? !snapshot || at >= snapshot.at
            : key === "created" && (!snapshot || at < snapshot.at)
        ) {
          row.snapshot = { event, at }
          if (!inSpace) {
            const name = event.properties.requirementName?.trim()
            row.name = name ? { value: name, at } : undefined
          }
        }
        if (inSpace) {
          const name = event.properties.requirementName?.trim()
          if (name && (!row.name || at >= row.name.at)) row.name = { value: name, at }
        }
      }
      const metricId = key === "prototypes" ? event.properties.prototypeId : id
      if (metricId) {
        totals[key].add(metricId)
        if (key === "prototypes") prototypeRequirements.add(id)
        countDetail(detail, orgMetricIds, org, key, metricId)
        // 同名的人不能合并到同一行；缺少 SAP ID 的事件仍计入组织和整体统计。
        const sapId = event.sapId?.trim()
        if (sapId) {
          const name = event.userName?.trim()
          let user = userDetails.get(sapId)
          if (!user) {
            user = { id: sapId, name: name || sapId, ...emptyOperationCounts() }
            userDetails.set(sapId, user)
          } else if (name && user.name === sapId) {
            user.name = name
          }
          countDetail(user, userMetricIds, sapId, key, metricId)
        }
      }
    }
  }
  // Split existing creation sets using the authoritative creation entry. This adds no new event requests or ID sets.
  const splitCreated = (
    ids?: Set<string>
  ): Pick<ProductOperationCounts, "draftCreated" | "prdCreated"> => {
    let draftCreated = 0
    let prdCreated = 0
    if (ids)
      for (const id of ids) {
        const entry = creationEntryOf(localRequirements.get(id))
        if (entry === "draft") draftCreated++
        else prdCreated++
      }
    return { draftCreated, prdCreated }
  }
  for (const [org, row] of orgDetails)
    Object.assign(row, splitCreated(orgMetricIds.get(org + "\u0000created")))
  for (const [id, row] of userDetails)
    Object.assign(row, splitCreated(userMetricIds.get(id + "\u0000created")))
  const cohort = [...firstCreated.keys()].filter((id) => inRange(firstCreated.get(id)!))
  const prdCohort = [...firstPrd.keys()].filter((id) => inRange(firstPrd.get(id)!))
  const ratio = (numerator: number, denominator: number): number | null =>
    denominator ? numerator / denominator : null
  const rankedUsers = Object.fromEntries(
    metrics.map((metric) => [
      metric,
      [...usersByMetric[metric].values()]
        .map((user) => ({ id: user.id, name: user.name, count: user.ids.size }))
        .sort((a, b) => b.count - a.count)
    ])
  ) as ProductOperationsData["usersByMetric"]
  const rankedOrgs = Object.fromEntries(
    metrics.map((metric) => [
      metric,
      [...orgsByMetric[metric]]
        .map(([name, ids]) => ({ name, count: ids.size }))
        .sort((a, b) => b.count - a.count)
    ])
  ) as ProductOperationsData["orgsByMetric"]
  return {
    totals: {
      created: totals.created.size,
      ...splitCreated(totals.created),
      prd: totals.prd.size,
      published: totals.published.size,
      prototypes: totals.prototypes.size,
      prototypeRequirements: prototypeRequirements.size,
      localDesign: totals.localDesign.size,
      spaceDesign: totals.spaceDesign.size,
      localDevelopment: totals.localDevelopment.size,
      spaceDevelopment: totals.spaceDevelopment.size,
      prdOfCreated: ratio(cohort.filter((id) => firstPrd.has(id)).length, cohort.length),
      publishedOfPrd: ratio(
        prdCohort.filter((id) => firstPublished.has(id)).length,
        prdCohort.length
      ),
      localDesignOfPrd: ratio(
        prdCohort.filter((id) => firstLocalDesign.has(id)).length,
        prdCohort.length
      ),
      localDevelopmentOfPrd: ratio(
        prdCohort.filter((id) => firstLocalDevelopment.has(id)).length,
        prdCohort.length
      )
    },
    localRequirementDetails: fillProductRequirementNames(requirementRows(localRequirements, (row, activity) => ({
      ...row,
      prd: activity.prd,
      published: activity.published,
      creationEntry: creationEntryOf(activity)
    })), nameFacts),
    spaceRequirementDetails: requirementRows(spaceRequirements, (row) => row),
    users: rankedUsers.created,
    usersByMetric: rankedUsers,
    orgs: rankedOrgs.created,
    orgsByMetric: rankedOrgs,
    orgDetails: [...orgDetails.values()].sort((a, b) => b.created - a.created),
    userDetails: [...userDetails.values()].sort(
      (a, b) => b.created - a.created || compareUserIds(a.id, b.id)
    )
  }
}
