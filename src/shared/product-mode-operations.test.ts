import { describe, expect, it } from "vitest"
import {
  aggregateProductOperations,
  fillProductRequirementCreations,
  fillProductRequirementNames,
  PRODUCT_EVENTS,
  type ProductEventFact
} from "./product-mode-operations"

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
  it("uses the latest explicit name without altering the first creation time, identity, counts or row scope", () => {
    const facts = [
      at(PRODUCT_EVENTS.created, "draft-name", "2026-12-02", { creationEntry: "draft", requirementName: "新需求草稿" }),
      at(PRODUCT_EVENTS.prd, "draft-name", "2026-12-04", { creationEntry: "draft", requirementName: "规范文档标题" }),
      { ...at(PRODUCT_EVENTS.nameUpdated, "draft-name", "2026-12-03", { creationEntry: "draft", requirementName: "首次标题" }), sapId: "editor", upperOrgLv1: "其他室" },
      { ...at(PRODUCT_EVENTS.nameUpdated, "draft-name", "2026-12-05", { creationEntry: "draft", requirementName: "最新名称" }), sapId: "editor", upperOrgLv1: "其他室" },
      at(PRODUCT_EVENTS.nameUpdated, "only-name", "2026-12-06", { requirementName: "无创建事实" }),
      at(PRODUCT_EVENTS.nameUpdated, "draft-name", "2026-12-06", { requirementName: "新需求草稿" })
    ]
    const result = aggregateProductOperations(facts, range)
    expect(result.totals).toMatchObject({ created: 1, draftCreated: 1, prdCreated: 0, prd: 1 })
    expect(result.localRequirementDetails).toHaveLength(1)
    expect(result.localRequirementDetails[0]).toMatchObject({
      id: "draft-name", name: "最新名称", time: facts[0].eventTime, user: "甲", org: "第一室"
    })
    expect(result.orgDetails.map(row => row.name)).toEqual(["第一室"])
    const updated = fillProductRequirementNames(result.localRequirementDetails, [
      at(PRODUCT_EVENTS.nameUpdated, "draft-name", "2027-01-01", { requirementName: "范围外更新的名称" }),
      at(PRODUCT_EVENTS.nameUpdated, "only-name", "2027-01-02", { requirementName: "不应新增记录" })
    ])
    expect(updated).toEqual([{ ...result.localRequirementDetails[0], name: "范围外更新的名称" }])
  })

  it("leaves creation names unchanged without explicit name updates", () => {
    const result = aggregateProductOperations([
      at(PRODUCT_EVENTS.created, "draft", "2026-12-01", { creationEntry: "draft", requirementName: "新需求草稿" }),
      at(PRODUCT_EVENTS.prd, "draft", "2026-12-03", { creationEntry: "draft", requirementName: "草稿 PRD 标题" }),
      at(PRODUCT_EVENTS.created, "prd", "2026-12-01", { creationEntry: "local", requirementName: "已有真实名称" }),
      at(PRODUCT_EVENTS.prd, "prd", "2026-12-03", { creationEntry: "local", requirementName: "文档标题" }),
    ], range)
    expect(result.localRequirementDetails.find(row => row.id === "draft")?.name).toBe("新需求草稿")
    expect(result.localRequirementDetails.find(row => row.id === "prd")?.name).toBe("已有真实名称")
  })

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

  it("splits creation entries once per requirement without counting later milestones as new requests", () => {
    const event = (name: string, id: string, day: string, creationEntry?: string) =>
      at(name, id, day, {
        ...(creationEntry ? { creationEntry } : {}),
        requirementName: "同名需求"
      })
    const result = aggregateProductOperations(
      [
        event("product.requirement.created", "draft", "2026-12-02", "draft"),
        event("product.requirement.created", "draft", "2026-12-02", "draft"),
        // The original creation entry wins even if a later duplicate has inconsistent metadata.
        event("product.requirement.created", "draft", "2026-12-03", "local"),
        { ...event("product.requirement.created", "local", "2026-12-02", "local"), sapId: "u2" },
        event("product.requirement.created", "legacy", "2026-12-03"),
        event("product.requirement.created", "unknown", "2026-12-03", "unknown"),
        { ...event("product.requirement.created", "no-sap", "2026-12-04", "draft"), sapId: "" },
        event("product.prd.generated", "draft", "2026-12-05", "draft"),
        event("product.requirement.published", "draft", "2026-12-06", "draft"),
        at("product.design.linked", "draft", "2026-12-07", { entrySurface: "local_requirement" }),
        at("product.development.linked", "draft", "2026-12-07", {
          entrySurface: "local_requirement"
        }),
        event("product.prd.generated", "older", "2026-12-08", "draft"),
        at("product.design.linked", "space:1", "2026-12-08", { entrySurface: "requirement_space" })
      ],
      range
    )
    expect(result.totals).toMatchObject({
      created: 5,
      draftCreated: 2,
      prdCreated: 3,
      prd: 2,
      published: 1,
      localDesign: 1,
      localDevelopment: 1,
      spaceDesign: 1
    })
    expect(result.orgDetails[0]).toMatchObject({ created: 5, draftCreated: 2, prdCreated: 3 })
    expect(result.userDetails).toMatchObject([
      { id: "u1", created: 3, draftCreated: 1, prdCreated: 2 },
      { id: "u2", created: 1, draftCreated: 0, prdCreated: 1 }
    ])
    const rows = Object.fromEntries(result.localRequirementDetails.map((row) => [row.id, row]))
    expect(rows.draft).toMatchObject({
      creationEntry: "draft",
      prd: true,
      published: true,
      designed: true,
      developed: true
    })
    expect(rows.local.creationEntry).toBe("local")
    expect(rows.legacy.creationEntry).toBe("local")
    expect(rows.unknown.creationEntry).toBe("local")
    expect(rows.older.creationEntry).toBe("draft")
    expect(result.spaceRequirementDetails[0]).not.toHaveProperty("creationEntry")
  })

  it("enriches older requirement entries from scoped creation events without incrementing the current period count", () => {
    const result = aggregateProductOperations(
      [
        at("product.design.linked", "historical-draft", "2026-12-07", {
          entrySurface: "local_requirement"
        }),
        at("product.prd.generated", "historical-unknown", "2026-12-08")
      ],
      range
    )
    const filled = fillProductRequirementCreations(result.localRequirementDetails, [
      at("product.requirement.created", "historical-draft", "2026-11-01", {
        creationEntry: "draft",
        requirementName: "历史草稿"
      }),
      at("product.requirement.created", "historical-unknown", "2026-11-02", {
        requirementName: "历史未知"
      })
    ])
    expect(result.totals).toMatchObject({ created: 0, draftCreated: 0, prdCreated: 0 })
    expect(filled).toMatchObject([
      { id: "historical-unknown", creationEntry: "local" },
      { id: "historical-draft", creationEntry: "draft", name: "历史草稿", designed: true }
    ])
  })

  it("ranks users and organizations separately for each requirement milestone", () => {
    const event = (name: string, id: string, user: string, org: string): ProductEventFact => ({
      ...at(name, id, "2026-12-02"),
      sapId: user,
      userName: user,
      upperOrgLv1: org
    })
    const result = aggregateProductOperations(
      [
        event("product.requirement.created", "r1", "u1", "第一室"),
        event("product.prd.generated", "r1", "u2", "第二室"),
        event("product.prd.generated", "r1", "u2", "第二室"),
        event("product.requirement.published", "r1", "u3", "第三室")
      ],
      range
    )
    expect(result.usersByMetric.created).toMatchObject([{ id: "u1", count: 1 }])
    expect(result.usersByMetric.prd).toMatchObject([{ id: "u2", count: 1 }])
    expect(result.usersByMetric.published).toMatchObject([{ id: "u3", count: 1 }])
    expect(result.orgsByMetric.prd).toEqual([{ name: "第二室", count: 1 }])
    expect(result.orgsByMetric.published).toEqual([{ name: "第三室", count: 1 }])
  })

  it("keeps all ranked users for pagination", () => {
    const events = Array.from(
      { length: 25 },
      (_, index): ProductEventFact => ({
        ...at("product.requirement.created", `r${index}`, "2026-12-02"),
        sapId: `u${index}`,
        userName: `用户${index}`
      })
    )
    const result = aggregateProductOperations(events, range)
    expect(result.usersByMetric.created).toHaveLength(25)
    expect(result.userDetails).toHaveLength(25)
  })

  it("counts all detail metrics per SAP ID without merging same-name users", () => {
    const fact = (
      eventName: string,
      sapId: string,
      properties: Partial<ProductEventFact["properties"]> = {}
    ): ProductEventFact => ({
      ...at(eventName, "r1", "2026-12-02", properties),
      sapId
    })
    const result = aggregateProductOperations(
      [
        { ...fact("product.requirement.created", " u1 "), userName: "" },
        { ...fact("product.requirement.created", "u1"), upperOrgLv1: "第二室" },
        fact("product.requirement.created", "u2"),
        fact("product.requirement.created", ""),
        fact("product.prd.generated", "u1"),
        fact("product.requirement.published", "u1"),
        fact("product.prototype.bound", "u1", { prototypeId: "p1" }),
        fact("product.prototype.bound", "u1", { requirementId: "r2", prototypeId: "p1" }),
        fact("product.prototype.bound", "u1", { prototypeId: "p2" }),
        fact("product.design.linked", "u1", { entrySurface: "local_requirement" }),
        fact("product.design.linked", "u1", { entrySurface: "requirement_space" }),
        fact("product.development.linked", "u1", { entrySurface: "local_requirement" }),
        fact("product.development.linked", "u1", { entrySurface: "requirement_space" }),
        fact("product.prototype.bound", "u3", { prototypeId: "p3" }),
        fact("product.prototype.unbound", "u4", { prototypeId: "p4" }),
        fact("product.prototype.bound", "u5"),
        { ...fact("product.prd.generated", "u2"), eventTime: "2026-11-30T12:00:00+08:00" }
      ],
      range
    )
    expect(result.userDetails).toEqual([
      {
        id: "u1",
        name: "甲",
        created: 1,
        draftCreated: 0,
        prdCreated: 1,
        prd: 1,
        published: 1,
        prototypes: 2,
        localDesign: 1,
        spaceDesign: 1,
        localDevelopment: 1,
        spaceDevelopment: 1
      },
      {
        id: "u2",
        name: "甲",
        created: 1,
        draftCreated: 0,
        prdCreated: 1,
        prd: 0,
        published: 0,
        prototypes: 0,
        localDesign: 0,
        spaceDesign: 0,
        localDevelopment: 0,
        spaceDevelopment: 0
      },
      {
        id: "u3",
        name: "甲",
        created: 0,
        draftCreated: 0,
        prdCreated: 0,
        prd: 0,
        published: 0,
        prototypes: 1,
        localDesign: 0,
        spaceDesign: 0,
        localDevelopment: 0,
        spaceDevelopment: 0
      }
    ])
    expect(result.orgDetails.map(({ created }) => created)).toEqual([1, 1])
  })

  it("sorts detail rows by new requirement count before applying tie-breakers", () => {
    const actors = [
      ["u10", "第二室"],
      ["u2", "第一室"],
      ["u99", "第三室"],
      ["u99", "第三室"]
    ]
    const events = actors.map(([sapId, upperOrgLv1], i) => ({
      ...at("product.requirement.created", "r" + i, "2026-12-02"),
      sapId,
      upperOrgLv1
    }))
    const { orgDetails, userDetails } = aggregateProductOperations(events, range)
    expect(orgDetails.map(({ name }) => name)).toEqual(["第三室", "第二室", "第一室"])
    expect(userDetails.map(({ id }) => id)).toEqual(["u99", "u2", "u10"])
  })

  it("separates local and space activity by ID and reads local metadata only from creation", () => {
    const local = (eventName: string, id: string, day: string, properties = {}) =>
      at(eventName, id, day, properties)
    const space = (eventName: string, id: string, day: string, properties = {}) =>
      at(eventName, id, day, { requirementOrigin: "space", ...properties })
    const result = aggregateProductOperations(
      [
        local("product.requirement.created", "l1", "2026-12-03", { requirementName: "同名需求" }),
        local("product.requirement.created", "l2", "2026-12-04", { requirementName: "同名需求" }),
        local("product.prd.generated", "l1", "2026-12-06", { requirementName: "改名后的 PRD" }),
        local("product.prd.generated", "old", "2026-12-06", { requirementName: "不是创建名" }),
        local("product.prd.generated", "missing", "2026-12-07", {
          requirementName: "不可当创建名"
        }),
        local("product.requirement.published", "l1", "2026-12-07"),
        local("product.prototype.bound", "l1", "2026-12-07", { prototypeId: "p" }),
        local("product.prototype.bound", "l1", "2026-12-08", { prototypeId: "p" }),
        local("product.design.linked", "l1", "2026-12-08", { entrySurface: "local_requirement" }),
        space("product.design.linked", "space:team:42", "2026-12-08", {
          requirementName: "空间需求",
          entrySurface: "requirement_space"
        }),
        {
          ...space("product.development.linked", "space:team:42", "2026-12-09"),
          userName: "乙",
          upperOrgLv1: "第二室"
        },
        space("product.prototype.bound", "space:team:42", "2026-12-09", { prototypeId: "sp" }),
        space("product.prototype.bound", "space:team:42", "2026-12-09", { prototypeId: "sp" }),
        local("product.design.linked", "space:team:43", "2026-12-10"),
        local("product.design.unlinked", "ignored", "2026-12-11")
      ],
      range
    )
    const localRows = fillProductRequirementCreations(result.localRequirementDetails, [
      {
        ...local("product.requirement.created", "old", "2026-11-03", {
          requirementName: "原始名称"
        }),
        userName: "创建人",
        upperOrgLv1: "创建室"
      }
    ])
    expect(localRows.map(({ id }) => id)).toEqual(["l2", "l1", "old", "missing"])
    expect(localRows).toMatchObject([
      { name: "同名需求", prd: false },
      {
        name: "同名需求",
        prd: true,
        published: true,
        designed: true,
        developed: false,
        prototypes: 1
      },
      {
        name: "原始名称",
        time: "2026-11-03T12:00:00+08:00",
        user: "创建人",
        org: "创建室",
        prd: true
      },
      { name: null, time: null, user: null, org: null, prd: true }
    ])
    expect(result.spaceRequirementDetails).toMatchObject([
      { id: "space:team:43", name: null, designed: true },
      { id: "space:team:42", name: "空间需求", designed: true, developed: true, prototypes: 1 }
    ])
    expect(result.totals.created).toBe(2)
  })

  it("takes the most recent space activity actor and preserves an earlier recorded name", () => {
    const space = (day: string, name?: string) => ({
      ...at("product.development.linked", "space:team:42", day),
      properties: {
        requirementId: "space:team:42",
        requirementOrigin: "space",
        requirementName: name
      }
    })
    const latest = { ...space("2026-12-10"), userName: "乙", upperOrgLv1: "第二室" }
    const { spaceRequirementDetails } = aggregateProductOperations(
      [latest, space("2026-12-09", "空间标题")],
      range
    )
    expect(spaceRequirementDetails).toMatchObject([
      { name: "空间标题", time: latest.eventTime, user: "乙", org: "第二室" }
    ])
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
