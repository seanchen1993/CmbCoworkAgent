/** Product-mode business facts. Counts are derived from these events, not emitted separately. */
export const PRODUCT_EVENTS = {
  created: "product.requirement.created",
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
    prototypeId?: string
    entrySurface?: string
    systemId?: string
  }
}

export type ProductRankingMetric = "created" | "prd" | "published"

export interface ProductOperationsData {
  totals: {
    created: number
    prd: number
    published: number
    prototypes: number
    prototypeRequirements: number
    localDesign: number
    spaceDesign: number
    localDevelopment: number
    spaceDevelopment: number
    prdOfCreated: number | null
    publishedOfPrd: number | null
    localDesignOfPrd: number | null
    localDevelopmentOfPrd: number | null
  }
  users: Array<{ id: string; name: string; count: number }>
  usersByMetric: Record<ProductRankingMetric, Array<{ id: string; name: string; count: number }>>
  orgs: Array<{ name: string; count: number }>
  orgsByMetric: Record<ProductRankingMetric, Array<{ name: string; count: number }>>
  orgDetails: Array<{
    name: string
    created: number
    prd: number
    published: number
    prototypes: number
    localDesign: number
    spaceDesign: number
    localDevelopment: number
    spaceDevelopment: number
  }>
}

export function aggregateProductOperations(
  events: ProductEventFact[],
  range: { from: string; to: string }
): ProductOperationsData {
  const fromMs = Date.parse(range.from)
  const toMs = Date.parse(range.to)
  const inRange = (event: ProductEventFact): boolean => {
    const eventMs = Date.parse(event.eventTime)
    return Number.isFinite(eventMs) && eventMs >= fromMs && eventMs <= toMs
  }
  const created = new Set<string>()
  const prd = new Set<string>()
  const published = new Set<string>()
  const localDesign = new Set<string>()
  const spaceDesign = new Set<string>()
  const localDevelopment = new Set<string>()
  const spaceDevelopment = new Set<string>()
  const prototypes = new Set<string>()
  const prototypeRequirements = new Set<string>()
  const metrics: ProductRankingMetric[] = ["created", "prd", "published"]
  const usersByMetric = Object.fromEntries(metrics.map((metric) => [metric, new Map<string, { id: string; name: string; ids: Set<string> }>()])) as Record<ProductRankingMetric, Map<string, { id: string; name: string; ids: Set<string> }>>
  const orgsByMetric = Object.fromEntries(metrics.map((metric) => [metric, new Map<string, Set<string>>()])) as Record<ProductRankingMetric, Map<string, Set<string>>>
  const orgDetails = new Map<string, ProductOperationsData["orgDetails"][number]>()
  const orgMetricIds = new Map<string, Set<string>>()
  const firstPrd = new Map<string, ProductEventFact>()
  const firstCreated = new Map<string, ProductEventFact>()
  const firstPublished = new Map<string, ProductEventFact>()
  const firstLocalDesign = new Map<string, ProductEventFact>()
  const firstLocalDevelopment = new Map<string, ProductEventFact>()
  for (const event of events) {
    const id = event.properties?.requirementId?.trim()
    if (!id) continue
    if (event.eventName === PRODUCT_EVENTS.created && !firstCreated.has(id))
      firstCreated.set(id, event)
    if (event.eventName === PRODUCT_EVENTS.prd && !firstPrd.has(id)) firstPrd.set(id, event)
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
    if (!inRange(event)) continue
    if (event.eventName === PRODUCT_EVENTS.created) created.add(id)
    if (event.eventName === PRODUCT_EVENTS.prd) prd.add(id)
    if (event.eventName === PRODUCT_EVENTS.published) published.add(id)
    const org =
      event.upperOrgLv1?.trim() ||
      event.pathName
        ?.split("/")
        .map((part) => part.trim())
        .filter(Boolean)
        .at(-1) ||
      event.orgName?.trim() ||
      "未归类"
    const detail = orgDetails.get(org) ?? {
      name: org,
      created: 0,
      prd: 0,
      published: 0,
      prototypes: 0,
      localDesign: 0,
      spaceDesign: 0,
      localDevelopment: 0,
      spaceDevelopment: 0
    }
    orgDetails.set(org, detail)
    const rankingMetric = metrics.find((metric) => event.eventName === PRODUCT_EVENTS[metric])
    if (rankingMetric) {
      const users = usersByMetric[rankingMetric]
      const orgs = orgsByMetric[rankingMetric]
      const key = event.sapId?.trim() || event.userName?.trim() || "unknown"
      const user = users.get(key) ?? {
        id: key,
        name: event.userName?.trim() || key,
        ids: new Set<string>()
      }
      user.ids.add(id)
      users.set(key, user)
      orgs.set(org, (orgs.get(org) ?? new Set<string>()).add(id))
    }
    if (event.eventName === PRODUCT_EVENTS.prototypeBound && event.properties.prototypeId) {
      prototypes.add(event.properties.prototypeId)
      prototypeRequirements.add(id)
    }
    if (event.eventName === PRODUCT_EVENTS.designLinked) {
      ;(event.properties.entrySurface === "requirement_space" ? spaceDesign : localDesign).add(id)
    }
    if (event.eventName === PRODUCT_EVENTS.developmentLinked) {
      ;(event.properties.entrySurface === "requirement_space"
        ? spaceDevelopment
        : localDevelopment
      ).add(id)
    }
    const key =
      event.eventName === PRODUCT_EVENTS.created
        ? "created"
        : event.eventName === PRODUCT_EVENTS.prd
          ? "prd"
          : event.eventName === PRODUCT_EVENTS.published
            ? "published"
            : event.eventName === PRODUCT_EVENTS.prototypeBound
              ? "prototypes"
              : event.eventName === PRODUCT_EVENTS.designLinked
                ? event.properties.entrySurface === "requirement_space"
                  ? "spaceDesign"
                  : "localDesign"
                : event.eventName === PRODUCT_EVENTS.developmentLinked
                  ? event.properties.entrySurface === "requirement_space"
                    ? "spaceDevelopment"
                    : "localDevelopment"
                  : null
    if (key) {
      const metricId = key === "prototypes" ? event.properties.prototypeId : id
      if (metricId) {
        const dedupeKey = `${org}\u0000${key}`
        const seen = orgMetricIds.get(dedupeKey) ?? new Set<string>()
        if (!seen.has(metricId)) {
          seen.add(metricId)
          orgMetricIds.set(dedupeKey, seen)
          detail[key] += 1
        }
      }
    }
  }
  const cohort = [...firstCreated.keys()].filter((id) => {
    const created = firstCreated.get(id)!
    return inRange(created)
  })
  const prdCohort = [...firstPrd.keys()].filter((id) => inRange(firstPrd.get(id)!))
  const ratio = (numerator: number, denominator: number): number | null =>
    denominator ? numerator / denominator : null
  const rankedUsers = Object.fromEntries(metrics.map((metric) => [metric, [...usersByMetric[metric].values()].map((user) => ({ id: user.id, name: user.name, count: user.ids.size })).sort((a, b) => b.count - a.count)])) as ProductOperationsData["usersByMetric"]
  const rankedOrgs = Object.fromEntries(metrics.map((metric) => [metric, [...orgsByMetric[metric]].map(([name, ids]) => ({ name, count: ids.size })).sort((a, b) => b.count - a.count)])) as ProductOperationsData["orgsByMetric"]
  return {
    totals: {
      created: created.size,
      prd: prd.size,
      published: published.size,
      prototypes: prototypes.size,
      prototypeRequirements: prototypeRequirements.size,
      localDesign: localDesign.size,
      spaceDesign: spaceDesign.size,
      localDevelopment: localDevelopment.size,
      spaceDevelopment: spaceDevelopment.size,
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
    users: rankedUsers.created,
    usersByMetric: rankedUsers,
    orgs: rankedOrgs.created,
    orgsByMetric: rankedOrgs,
    orgDetails: [...orgDetails.values()].sort((a, b) => b.created - a.created)
  }
}
