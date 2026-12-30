import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getRequirementZhaohuGroup, migrateLegacyRequirementGroup, readLegacyRequirementGroup, requirementGroupReceipt, saveRequirementZhaohuGroup } from "./requirement-zhaohu-group"
import { commitRequirementRelations, getRequirementRelations, removeRequirementRelations, REQUIREMENT_RELATIONS_STORAGE_KEY, resetRequirementProductStoreForTests } from "./requirement-product-store"
import { removeRequirementDesignAssociations } from "./requirement-design-entry"
import { removeRequirementDevelopmentAssociation } from "./requirement-development"

describe("requirement Zhaohu group association", () => {
  const data = new Map<string, string>()
  const connected = { status: "connected" as const, botId: "bot-1", bindingId: "group-1", conversationId: "scoped-group-1" }
  const pending = { status: "pending" as const, botId: "bot-1", operationId: "op-1" }

  beforeEach(() => {
    data.clear()
    resetRequirementProductStoreForTests()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value) },
      removeItem: (key: string) => { data.delete(key) }
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it("retains a confirmed or pending receipt in the existing relation table, but not cancellation or failure", () => {
    expect(requirementGroupReceipt(connected)).toEqual(connected)
    expect(requirementGroupReceipt(pending)).toEqual(pending)
    expect(requirementGroupReceipt({ status: "cancelled" })).toBeNull()
    expect(requirementGroupReceipt({ status: "failed" })).toBeNull()
    expect(requirementGroupReceipt({ status: "connected", botId: "bot-1" })).toBeNull()
  })

  it("isolates each requirement, persists pending after reload, and avoids duplicate writes/overwrites", async () => {
    await saveRequirementZhaohuGroup("req-1", pending)
    await saveRequirementZhaohuGroup("req-2", connected)
    const prior = data.get(REQUIREMENT_RELATIONS_STORAGE_KEY)
    await saveRequirementZhaohuGroup("req-1", connected)
    expect(data.get(REQUIREMENT_RELATIONS_STORAGE_KEY)).toBe(prior)
    resetRequirementProductStoreForTests()
    expect(getRequirementZhaohuGroup("req-1")).toEqual(pending)
    expect(getRequirementZhaohuGroup("req-2")).toEqual(connected)
    expect(getRequirementZhaohuGroup("req-3")).toBeNull()
  })

  it("keeps the group when design and development are reset and cleans it only when deleting the requirement", async () => {
    await commitRequirementRelations(current => ({...current, requirements: {
      "req-1": { designSessions: {}, developmentThreads: {} }
    }}))
    await saveRequirementZhaohuGroup("req-1", connected)
    await commitRequirementRelations(current => ({...current, requirements: {...current.requirements,
      "req-1": {...current.requirements["req-1"],
        designSessions: {"design-1": { requirementId: "req-1", htmlId: "design-1", requirementFilePath: "fixture", prompt: "fixture" }},
        developmentThreads: {"dev-1": { requirementId: "req-1", threadId: "dev-1", requirementTitle: "fixture", requirementFilePath: "fixture", prototypeFilePaths: [], functionCount: 0, hasPrototype: false }}
      }
    }}))
    await removeRequirementDesignAssociations(["design-1"])
    removeRequirementDevelopmentAssociation("req-1")
    expect(getRequirementRelations().requirements["req-1"]).toMatchObject({ zhaohuGroup: connected, designSessions: {}, developmentThreads: {} })
    await removeRequirementRelations("req-1")
    expect(getRequirementZhaohuGroup("req-1")).toBeNull()
    expect(data.get(REQUIREMENT_RELATIONS_STORAGE_KEY)).not.toContain("req-1")
  })

  it("moves only the visited previous prototype key into the existing relation table", async () => {
    data.set("requirement:zhaohu-group:req-1", JSON.stringify({ botId: "bot-1", bindingId: "group-1", groupName: "示例" }))
    data.set("requirement:zhaohu-group:req-2", JSON.stringify({ botId: "bot-2", bindingId: "group-2" }))
    const legacy = readLegacyRequirementGroup("req-1")!
    await migrateLegacyRequirementGroup("req-1", legacy)
    expect(getRequirementZhaohuGroup("req-1")).toEqual(legacy)
    expect(data.has("requirement:zhaohu-group:req-1")).toBe(false)
    expect(data.has("requirement:zhaohu-group:req-2")).toBe(true)
    await removeRequirementRelations("req-2")
    expect(data.has("requirement:zhaohu-group:req-2")).toBe(false)
  })
})
