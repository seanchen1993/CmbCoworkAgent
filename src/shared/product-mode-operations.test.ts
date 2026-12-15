import { describe, expect, it } from "vitest"
import { aggregateProductOperations, type ProductEventFact } from "./product-mode-operations"

const at = (
  eventName: string,
  requirementId: string,
  day: string,
  extra: Record<string, string> = {}
): ProductEventFact => ({
  eventName,
  eventTime: `${day}T12:00:00+08:00`,
  userName: "甲",
  sapId: "u1",
  upperOrgLv1: "第一室",
  properties: { requirementId, ...extra }
})

const range = { from: "2026-12-01T00:00:00+08:00", to: "2026-12-31T23:59:59+08:00" }

describe("aggregateProductOperations", () => {
  it("deduplicates facts and calculates conversion on the same creation cohort", () => {
    const result = aggregateProductOperations(
      [
        at("product.requirement.created", "r1", "2026-12-02"),
        at("product.requirement.created", "r1", "2026-12-02"),
        at("product.prd.generated", "r1", "2026-12-03"),
        at("product.requirement.published", "r1", "2026-12-04"),
        at("product.design.linked", "r1", "2026-12-05", { entrySurface: "local_requirement" }),
        at("product.requirement.created", "r2", "2026-12-06"),
        at("product.prd.generated", "old", "2026-12-07"),
        at("product.design.linked", "space:1", "2026-12-08", { entrySurface: "requirement_space" }),
        at("product.prototype.bound", "r1", "2026-12-09", { prototypeId: "p1" }),
        at("product.prototype.bound", "r1", "2026-12-09", { prototypeId: "p1" })
      ],
      range
    )
    expect(result.totals).toMatchObject({
      created: 2,
      prd: 2,
      published: 1,
      prototypes: 1,
      localDesign: 1,
      spaceDesign: 1,
      prdOfCreated: 0.5,
      publishedOfPrd: 0.5,
      localDesignOfPrd: 0.5
    })
    expect(result.users[0].count).toBe(2)
    expect(result.orgDetails[0].created).toBe(2)
    expect(result.orgDetails[0].prototypes).toBe(1)
  })

  it("ranks users and organizations separately for each requirement milestone", () => {
    const event = (name: string, id: string, user: string, org: string): ProductEventFact => ({
      ...at(name, id, "2026-12-02"), sapId: user, userName: user, upperOrgLv1: org
    })
    const result = aggregateProductOperations([
      event("product.requirement.created", "r1", "u1", "第一室"),
      event("product.prd.generated", "r1", "u2", "第二室"),
      event("product.prd.generated", "r1", "u2", "第二室"),
      event("product.requirement.published", "r1", "u3", "第三室")
    ], range)
    expect(result.usersByMetric.created).toMatchObject([{ id: "u1", count: 1 }])
    expect(result.usersByMetric.prd).toMatchObject([{ id: "u2", count: 1 }])
    expect(result.usersByMetric.published).toMatchObject([{ id: "u3", count: 1 }])
    expect(result.orgsByMetric.prd).toEqual([{ name: "第二室", count: 1 }])
    expect(result.orgsByMetric.published).toEqual([{ name: "第三室", count: 1 }])
  })

  it("keeps all ranked users for pagination", () => {
    const events = Array.from({ length: 25 }, (_, index): ProductEventFact => ({
      ...at("product.requirement.created", `r${index}`, "2026-12-02"),
      sapId: `u${index}`, userName: `用户${index}`
    }))
    const result = aggregateProductOperations(events, range)
    expect(result.usersByMetric.created).toHaveLength(25)
  })

  it("compares timestamps as instants across timezone offsets", () => {
    const result = aggregateProductOperations(
      [at("product.requirement.created", "r1", "2026-12-01")],
      { from: "2026-12-01T03:00:00Z", to: "2026-12-01T05:00:00Z" }
    )
    expect(result.totals.created).toBe(1)
  })

  it("uses the organization path for product events without a room field", () => {
    const result = aggregateProductOperations(
      [
        {
          ...at("product.requirement.created", "r1", "2026-12-02"),
          upperOrgLv1: "",
          pathName: "总行/零售客群部/系统平台产品团队"
        }
      ],
      range
    )
    expect(result.orgs).toEqual([{ name: "系统平台产品团队", count: 1 }])
    expect(result.users[0]).toMatchObject({ id: "u1", name: "甲" })
  })
})
