import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { removeRequirementDesignAssociations, storeRequirementDesignEntries } from "./requirement-design-entry"
import { storeRequirementDevelopmentAssociation, removeRequirementDevelopmentAssociation } from "./requirement-development"

import {
  REQUIREMENT_RELATIONS_STORAGE_KEY,
  REQUIREMENT_SETTINGS_STORAGE_KEY,
  initializeRequirementProductState,
  commitRequirementRelations,
  linkRemoteFeatureToRequirement,
  removeRequirementRelations,
  storeRequirementTopics,
  getRequirementRelations,
  resetRequirementProductStoreForTests,
  updateRequirementSettings,
  useRequirementProductStore
} from "./requirement-product-store"

function createStorage(seed: Record<string, string> = {}): Storage & { reads: Map<string, number> } {
  const values = new Map(Object.entries(seed))
  const reads = new Map<string, number>()
  return {
    reads,
    get length() { return values.size },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => {
      reads.set(key, (reads.get(key) ?? 0) + 1)
      return values.get(key) ?? null
    },
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  }
}

describe("requirement product lazy hydration", () => {
  beforeEach(() => resetRequirementProductStoreForTests())
  afterEach(() => vi.unstubAllGlobals())

  it("migrates legacy data once and reuses memory on later product-mode entries", () => {
    const storage = createStorage({
      "requirement-design-associations": JSON.stringify({
        design1: {
          requirementId: "req-1",
          workspacePath: "/workspace",
          requirementFilePath: "/workspace/prd.md",
          prompt: "design",
          htmlId: "design1"
        }
      }),
      "requirement:quick-start-persona": "design"
    })

    initializeRequirementProductState(storage)
    const readsAfterFirstEntry = new Map(storage.reads)
    initializeRequirementProductState(storage)

    expect(storage.reads).toEqual(readsAfterFirstEntry)
    expect(storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)).toContain("design1")
    expect(storage.getItem(REQUIREMENT_SETTINGS_STORAGE_KEY)).toContain('"persona":"design"')
    expect(storage.getItem("requirement-design-associations")).toBeNull()
    expect(useRequirementProductStore.getState().relations.requirements["req-1"])
      .toBeDefined()
  })

  it("updates relations from the latest persisted value with one write", () => {
    const storage = createStorage()
    const setItem = vi.spyOn(storage, "setItem")
    vi.stubGlobal("localStorage", storage)
    initializeRequirementProductState()
    const readsBeforeUpdate = new Map(storage.reads)
    const writesBeforeUpdate = setItem.mock.calls.length

    commitRequirementRelations((current) => ({
      ...current,
      requirements: {
        ...current.requirements,
        "req-1": { designSessions: {}, developmentThreads: {} }
      }
    }))

    expect(storage.reads.get(REQUIREMENT_RELATIONS_STORAGE_KEY)).toBe((readsBeforeUpdate.get(REQUIREMENT_RELATIONS_STORAGE_KEY) ?? 0) + 1)
    expect(setItem.mock.calls.length - writesBeforeUpdate).toBe(1)
  })

  it("merges independent relationship edits made by another window before taking the write lock", async () => {
    const storage = createStorage({
      [REQUIREMENT_RELATIONS_STORAGE_KEY]: JSON.stringify({ version: 1, requirements: {} })
    })
    vi.stubGlobal("localStorage", storage)
    const callbacks: Array<() => void> = []
    vi.stubGlobal("navigator", { locks: { request: (_: string, callback: () => void) =>
      new Promise<void>((done) => callbacks.push(() => { callback(); done() }))
    } })
    initializeRequirementProductState()
    const write = linkRemoteFeatureToRequirement("remote-local", "feature-id")
    storage.setItem(REQUIREMENT_RELATIONS_STORAGE_KEY, JSON.stringify({
      version: 1, requirements: { other: { designSessions: {}, developmentThreads: { thread: { threadId: "thread" } } } }
    }))
    expect(callbacks).toHaveLength(1)
    callbacks[0]()
    await write
    expect(useRequirementProductStore.getState().relations.requirements).toMatchObject({
      "remote-local": { remoteFeatureId: "feature-id" },
      other: { developmentThreads: { thread: { threadId: "thread" } } }
    })
  })

  it("keeps only the latest selected requirement skills in user settings", () => {
    const storage = createStorage()
    vi.stubGlobal("localStorage", storage)
    initializeRequirementProductState()

    updateRequirementSettings((current) => ({ ...current, lastSelectedSkillNames: ["first"] }))
    updateRequirementSettings((current) => ({ ...current, lastSelectedSkillNames: ["second"] }))

    expect(JSON.parse(storage.getItem(REQUIREMENT_SETTINGS_STORAGE_KEY) || "{}").lastSelectedSkillNames)
      .toEqual(["second"])
    resetRequirementProductStoreForTests()
    initializeRequirementProductState()
    expect(useRequirementProductStore.getState().settings.lastSelectedSkillNames).toEqual(["second"])
  })

  it("restores deploy unit aliases from user settings", () => {
    const storage = createStorage()
    vi.stubGlobal("localStorage", storage)
    initializeRequirementProductState()
    updateRequirementSettings((current) => ({
      ...current,
      deployUnitAliases: { "unit-1": "市场系统" }
    }))

    resetRequirementProductStoreForTests()
    initializeRequirementProductState()

    expect(useRequirementProductStore.getState().settings.deployUnitAliases).toEqual({
      "unit-1": "市场系统"
    })
  })

  it("restores the last topic selection for the next local requirement", () => {
    const storage = createStorage()
    vi.stubGlobal("localStorage", storage)
    initializeRequirementProductState()
    const selection = {
      domain: { id: "group-1", type: "IT_GROUP" as const, name: "技改组" },
      epicRequirementCode: "topic-1",
      epicRequirementTitle: "专题名称"
    }
    updateRequirementSettings((current) => ({
      ...current,
      selectedSystemId: "troop-1",
      lastSelectedDomainSelection: selection
    }))

    resetRequirementProductStoreForTests()
    initializeRequirementProductState()

    expect(useRequirementProductStore.getState().settings.lastSelectedDomainSelection).toEqual(selection)
  })

  it("keeps each requirement topic in localStorage, including migration and explicit clearing", async () => {
    const storage = createStorage()
    vi.stubGlobal("localStorage", storage)
    initializeRequirementProductState()
    const writes = vi.spyOn(storage, "setItem")
    await storeRequirementTopics([{ reqId: "req-1", epicRequirementCode: "topic-A", epicRequirementTitle: "专题A" }, { reqId: "req-2", epicRequirementCode: "topic-B", epicRequirementTitle: "专题B" }])
    expect(writes).toHaveBeenCalledTimes(1)
    await linkRemoteFeatureToRequirement("req-1", "remote-feature")
    await storeRequirementTopics([{ reqId: "req-1", epicRequirementCode: "topic-C", epicRequirementTitle: "专题C" }])
    await storeRequirementTopics([{ reqId: "req-1", epicRequirementCode: "stale" }, { reqId: "req-3", epicRequirementCode: "legacy" }], true)
    await storeRequirementTopics([{ reqId: "req-2" }])
    await storeRequirementTopics([{ reqId: "req-2", epicRequirementCode: "stale" }], true)
    resetRequirementProductStoreForTests()
    initializeRequirementProductState()
    const relations = getRequirementRelations().requirements
    expect(relations["req-1"]).toMatchObject({ topic: { epicRequirementCode: "topic-C", epicRequirementTitle: "专题C" }, remoteFeatureId: "remote-feature" })
    expect(relations["req-2"].topic).toBeNull()
    expect(relations["req-3"].topic?.epicRequirementCode).toBe("legacy")
    await storeRequirementDesignEntries([{ requirementId: "req-3", htmlId: "design-1", requirementFilePath: "fixture", prompt: "fixture" }])
    await removeRequirementDesignAssociations(["design-1"])
    expect(getRequirementRelations().requirements["req-3"].topic?.epicRequirementCode).toBe("legacy")
    storeRequirementDevelopmentAssociation("dev-1", { requirementId: "req-3", requirementTitle: "fixture", requirementFilePath: "fixture", prototypeFilePaths: [], functionCount: 0, hasPrototype: false })
    await removeRequirementDevelopmentAssociation("req-3")
    expect(getRequirementRelations().requirements["req-3"].topic?.epicRequirementCode).toBe("legacy")
    await removeRequirementRelations("req-1")
    expect(getRequirementRelations().requirements["req-1"]).toBeUndefined()
  })

  it("persists a remote origin on a local requirement until that requirement is deleted", async () => {
    const storage = createStorage()
    vi.stubGlobal("localStorage", storage)
    initializeRequirementProductState()

    await linkRemoteFeatureToRequirement("req-1", "feature-1")

    expect(useRequirementProductStore.getState().relations.requirements["req-1"]?.remoteFeatureId)
      .toBe("feature-1")
    expect(storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)).toContain('"remoteFeatureId":"feature-1"')

    await removeRequirementRelations("req-1")

    expect(useRequirementProductStore.getState().relations.requirements["req-1"]).toBeUndefined()
  })
})
