import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { loadActiveRequirementDesignEntry, storeActiveRequirementDesignEntry } from "./requirement-design-entry"
import { getStoredRequirementDevelopmentMetadata } from "./requirement-development"
import { buildRequirementDevelopmentPrompt } from "./requirement-development-prompt"

import {
  REQUIREMENT_RELATIONS_STORAGE_KEY,
  REQUIREMENT_SETTINGS_STORAGE_KEY,
  initializeRequirementProductState,
  commitRequirementRelations,
  setRequirementNavigation,
  resetRequirementProductStoreForTests,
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

  it("rebinds a pending development handoff and only regenerates its exact generated prompt", () => {
    const file = "C:\\old\\requirements\\req-1\\prd.md", target = "D:\\new"
    const fields = { title: "keep " + file, requirementFilePath: file, prototypeFilePaths: [] }
    const intent = { action: "create-development" as const, requirementId: "req-1",
      requirementTitle: fields.title, prompt: buildRequirementDevelopmentPrompt(fields),
      requirementFilePath: file, prototypeFilePaths: [], hasPrototype: false, functionCount: 0 }
    const storage = createStorage({"requirement-development:onboarding": JSON.stringify(intent)})
    vi.stubGlobal("localStorage", storage)
    vi.stubGlobal("window", { api: { storageManagement: { requirementMoves: () =>
      [{ source: "C:\\old", target, legacyRequirementsPromoted: false }] } } })
    initializeRequirementProductState(storage)
    const requirementFilePath = target + "\\requirements\\req-1\\prd.md"
    expect(useRequirementProductStore.getState().navigation).toMatchObject({
      intent: { requirementFilePath, prompt: buildRequirementDevelopmentPrompt({ ...fields, requirementFilePath }) }
    })
    const prose = "Review the old command " + file
    setRequirementNavigation({target: "development", intent: {...intent, prompt: prose}})
    expect(useRequirementProductStore.getState().navigation).toMatchObject({
      intent: { requirementFilePath, prompt: prose }
    })
  })

  it("reopens and edits design and development relations across moves without changing external paths or prose", () => {
    const source = "C:\\Old", target = "D:\\New", final = "E:\\Final"
    const workspace = source + "\\designworkbench\\requirements\\req-1"
    const prd = workspace + "\\prd\\overview.md"
    const external = source + "\\my-checkout\\prototype.html"
    const html = target + "\\design-workspace\\.cmb-design\\preview.html"
    const moves = [
      {source, target: final, legacyRequirementsPromoted: true},
      {source: target, target: final, legacyRequirementsPromoted: false}
    ]
    const store = createStorage({
      "requirement-design-associations": JSON.stringify({s1: {
        requirementId: "req-1", workspacePath: workspace.toLowerCase(), requirementFilePath: prd,
        requirementOverviewFilePath: prd, prompt: "Keep " + prd, htmlId: "s1", htmlFile: html,
        requirementFiles: [{name: prd, filePath: prd}, {name: "outside", filePath: external}]
      }}),
      "requirement-development-associations": JSON.stringify({t1: {
        requirementId: "req-1", threadId: "t1", requirementTitle: prd,
        requirementFilePath: prd, prototypeFilePaths: [html, external]
      }})
    })
    vi.stubGlobal("localStorage", store)
    vi.stubGlobal("window", {api: {storageManagement: {requirementMoves: () => moves}}})
    const entry = loadActiveRequirementDesignEntry("s1")!
    const newWorkspace = final + "\\requirements\\req-1", newPrd = newWorkspace + "\\prd\\overview.md"
    const newHtml = final + "\\design-workspace\\.cmb-design\\preview.html"
    expect(entry).toMatchObject({workspacePath: newWorkspace, requirementFilePath: newPrd,
      requirementOverviewFilePath: newPrd, htmlFile: newHtml, prompt: "Keep " + prd,
      requirementFiles: [{name: prd, filePath: newPrd}, {name: "outside", filePath: external}]})
    expect(getStoredRequirementDevelopmentMetadata("t1")).toMatchObject({
      requirementFilePath: newPrd, prototypeFilePaths: [newHtml, external], requirementTitle: prd
    })
    storeActiveRequirementDesignEntry({...entry, htmlFile: target + "\\project-workspaces\\p\\.design-artifacts\\edit.html"}, "s1")
    resetRequirementProductStoreForTests()
    expect(loadActiveRequirementDesignEntry("s1")?.htmlFile)
      .toBe(final + "\\project-workspaces\\p\\.design-artifacts\\edit.html")
    expect(JSON.parse(store.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)!).requirements["req-1"]
      .designSessions.s1.workspacePath).toBe(newWorkspace)
  })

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

  it("updates relations from memory with one persistence write and no storage reread", () => {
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

    expect(storage.reads).toEqual(readsBeforeUpdate)
    expect(setItem.mock.calls.length - writesBeforeUpdate).toBe(1)
  })
})
