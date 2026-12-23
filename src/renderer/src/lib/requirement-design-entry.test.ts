import { beforeEach, describe, expect, it } from "vitest"

import {
  buildRequirementDesignPrompt,
  buildFullPrdDesignPrompt,
  buildSpaceRequirementDesignPrompt,
  findRequirementDesignEntry,
  listRequirementDesignEntries,
  loadActiveRequirementDesignEntry,
  preserveRequirementDesignWorkspace,
  isRequirementPrototypeComplete,
  isWorkspaceOnlyRequirementDesign,
  getRequirementDesignFilePaths,
  removeRequirementDesignAssociations,
  removeRequirementDesignSessions,
  storeActiveRequirementDesignEntry,
  storeRequirementDesignEntries,
  type RequirementDesignEntry
} from "./requirement-design-entry"
import { REQUIREMENT_RELATIONS_STORAGE_KEY } from "./requirement-product-store"

const entry: RequirementDesignEntry = {
  requirementId: "req-1",
  requirementName: "todo需求",
  functionName: "FR1 待办管理",
  workspacePath: "/workspace",
  requirementFilePath: "/workspace/requirements/FR1.md",
  prompt: "设计待办管理",
  htmlId: "design-session-1"
}

let values: Map<string, string>
let writes: number
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => {
    writes += 1
    values.set(key, value)
  },
  removeItem: (key: string) => values.delete(key)
}

describe("active requirement design entry", () => {
  beforeEach(() => {
    values = new Map()
    writes = 0
  })

  it("restores the requirement context for the same design session", () => {
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)

    expect(loadActiveRequirementDesignEntry("design-session-1", storage)).toEqual(entry)
  })

  it("restores a directory-only design without inventing a PRD file", () => {
    const workspaceEntry: RequirementDesignEntry = {
      ...entry, scope: "full-prd", noSyncToRequirement: true, requirementFilePath: "",
      prompt: "请基于 /workspace 中的需求进行原型设计"
    }
    storeActiveRequirementDesignEntry(workspaceEntry, workspaceEntry.htmlId, storage)
    expect(isWorkspaceOnlyRequirementDesign(workspaceEntry)).toBe(true)
    expect(getRequirementDesignFilePaths(workspaceEntry)).toEqual([])
    expect(loadActiveRequirementDesignEntry(workspaceEntry.htmlId, storage)).toEqual(workspaceEntry)
    expect(listRequirementDesignEntries(workspaceEntry.requirementId, storage)).toEqual([workspaceEntry])
    expect(isWorkspaceOnlyRequirementDesign(entry)).toBe(false)
  })

  it("restores a remote feature design session without a local workspace", () => {
    const remoteEntry: RequirementDesignEntry = {
      source: "remote",
      requirementId: "remote:feature-1",
      requirementName: "远端特性",
      requirementFilePath: "https://doc.example.com/feature-1",
      prompt: "设计原型",
      htmlId: "remote-design-1"
    }
    storeActiveRequirementDesignEntry(remoteEntry, remoteEntry.htmlId, storage)

    expect(findRequirementDesignEntry(remoteEntry.requirementId, storage)).toEqual(remoteEntry)
    expect(loadActiveRequirementDesignEntry(remoteEntry.htmlId, storage)).toEqual(remoteEntry)
  })

  it("resets a remote design without removing design created from the local requirement", () => {
    const remoteEntry: RequirementDesignEntry = {
      ...entry,
      source: "remote",
      requirementId: "remote:feature-1",
      requirementFilePath: "https://doc.example.com/feature-1",
      htmlId: "remote-design-1",
      workspacePath: undefined
    }
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)
    storeActiveRequirementDesignEntry(remoteEntry, remoteEntry.htmlId, storage)

    removeRequirementDesignAssociations([remoteEntry.htmlId], storage)

    expect(findRequirementDesignEntry(remoteEntry.requirementId, storage)).toBeNull()
    expect(loadActiveRequirementDesignEntry(entry.htmlId, storage)).toEqual(entry)
  })

  it("does not attach a stale requirement context to another design session", () => {
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)

    expect(loadActiveRequirementDesignEntry("another-session", storage)).toBeNull()
  })

  it("clears the persisted context when the requirement binding ends", () => {
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)
    storeActiveRequirementDesignEntry(null, entry.htmlId, storage)

    expect(storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)).toBe(
      JSON.stringify({ version: 1, requirements: {} })
    )
  })

  it("keeps associations for different design sessions independent", () => {
    const another = { ...entry, requirementId: "req-2", htmlId: "design-session-2" }
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)
    storeActiveRequirementDesignEntry(another, another.htmlId, storage)

    expect(loadActiveRequirementDesignEntry(entry.htmlId, storage)).toEqual(entry)
    expect(loadActiveRequirementDesignEntry(another.htmlId, storage)).toEqual(another)
  })

  it("removes only the association for the deleted design session", () => {
    const another = { ...entry, requirementId: "req-2", htmlId: "design-session-2" }
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)
    storeActiveRequirementDesignEntry(another, another.htmlId, storage)

    storeActiveRequirementDesignEntry(null, entry.htmlId, storage)

    expect(loadActiveRequirementDesignEntry(entry.htmlId, storage)).toBeNull()
    expect(loadActiveRequirementDesignEntry(another.htmlId, storage)).toEqual(another)
  })

  it("stores a batch without discarding existing session associations", () => {
    const second = {
      ...entry,
      functionName: "FR2 待办总结",
      requirementFilePath: "/workspace/requirements/FR2.md",
      htmlId: "design-session-2"
    }
    storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)
    storeRequirementDesignEntries([second], storage)

    expect(loadActiveRequirementDesignEntry(entry.htmlId, storage)).toEqual(entry)
    expect(loadActiveRequirementDesignEntry(second.htmlId, storage)).toEqual(second)
  })

  it("maps every function in a merged design group to the same session", () => {
    const groupedEntry: RequirementDesignEntry = {
      ...entry,
      requirementFiles: [
        { name: "FR1 待办管理", filePath: "/workspace/requirements/FR1.md" },
        { name: "FR3 待办统计", filePath: "/workspace/requirements/FR3.md" }
      ]
    }
    storeActiveRequirementDesignEntry(groupedEntry, groupedEntry.htmlId, storage)

    const entries = listRequirementDesignEntries(groupedEntry.requirementId, storage)
    expect(entries.filter((item) => item.htmlId === groupedEntry.htmlId)).toHaveLength(1)
    expect(entries.every((item) => item.htmlId === groupedEntry.htmlId)).toBe(true)
  })

  it("stores a requirement-space association without persisting document content", () => {
    const spaceEntry: RequirementDesignEntry = {
      source: "space",
      requirementId: "space:org:REQ-1",
      requirementName: "远端需求",
      requirementFilePath: "space://REQ-1",
      requirementContent: "完整需求正文",
      prompt: "生成原型",
      htmlId: "design-space-1"
    }

    storeActiveRequirementDesignEntry(spaceEntry, spaceEntry.htmlId, storage)

    const restored = findRequirementDesignEntry(spaceEntry.requirementId, storage)
    expect(restored).toMatchObject({
      requirementId: spaceEntry.requirementId,
      htmlId: spaceEntry.htmlId
    })
    expect(restored?.requirementContent).toBeUndefined()
    expect(storage.getItem(REQUIREMENT_RELATIONS_STORAGE_KEY)).not.toContain("完整需求正文")
  })

  it("removes successful session mappings while preserving failed ones for retry", async () => {
    const failed = { ...entry, htmlId: "design-session-failed" }
    storeRequirementDesignEntries([entry, failed], storage)

    const failedIds = await removeRequirementDesignSessions(
      [entry.htmlId, failed.htmlId],
      async (sessionId) => {
        if (sessionId === failed.htmlId) throw new Error("delete failed")
      },
      storage
    )

    expect(failedIds).toEqual([failed.htmlId])
    expect(loadActiveRequirementDesignEntry(entry.htmlId, storage)).toBeNull()
    expect(loadActiveRequirementDesignEntry(failed.htmlId, storage)).toEqual(failed)
  })

  it("can unlink design sessions without deleting the sessions", () => {
    const another = { ...entry, htmlId: "design-session-2" }
    storeRequirementDesignEntries([entry, another], storage)

    removeRequirementDesignAssociations([entry.htmlId], storage)

    expect(loadActiveRequirementDesignEntry(entry.htmlId, storage)).toBeNull()
    expect(loadActiveRequirementDesignEntry(another.htmlId, storage)).toEqual(another)
  })

  it("unlinks a batch with one persistence write", () => {
    const another = { ...entry, htmlId: "design-session-2" }
    storeRequirementDesignEntries([entry, another], storage)
    const writesBeforeRemoval = writes

    removeRequirementDesignAssociations([entry.htmlId, another.htmlId], storage)

    expect(writes - writesBeforeRemoval).toBe(1)
  })

  it("deduplicates function tabs while preferring the active historical session", () => {
    const newer = { ...entry, htmlId: "design-session-new" }
    storeRequirementDesignEntries([entry, newer], storage)

    expect(listRequirementDesignEntries(entry.requirementId, storage)).toEqual([newer])
    expect(listRequirementDesignEntries(entry.requirementId, storage, entry.htmlId)).toEqual([
      entry
    ])
  })
})

describe("requirement design prompt", () => {
  it("identifies the attached requirement file and target function", () => {
    const prompt = buildRequirementDesignPrompt("FR2 待办总结", "prd/fr-2-doc.md")

    expect(prompt).toBe(
      "请根据已附加的需求文件「prd/fr-2-doc.md」，为「FR2 待办总结」设计高保真交互原型。"
    )
  })

  it("builds a concise full-PRD design prompt", () => {
    const prompt = buildFullPrdDesignPrompt("prd/product.md")

    expect(prompt).toBe("请根据已附加的需求PRD 文档「prd/product.md」，设计高保真 UI 交互原型。")
  })

  it("builds a concise requirement-space prototype prompt", () => {
    const prompt = buildSpaceRequirementDesignPrompt("资金结算")

    expect(prompt).toBe("请根据已附加的需求文档，为「资金结算」生成高保真交互原型。")
  })
})

describe("requirement prototype completion", () => {
  it("reports completion when the full PRD prototype has been saved", () => {
    expect(
      isRequirementPrototypeComplete({
        skipped: false,
        allFunctionsComplete: false,
        fullPrdHtmlFile: "/workspace/full-prd.html",
        published: false
      })
    ).toBe(true)
  })

  it("reports incomplete while a full PRD session has no saved prototype", () => {
    expect(
      isRequirementPrototypeComplete({
        skipped: false,
        allFunctionsComplete: false,
        fullPrdHtmlFile: "",
        published: false
      })
    ).toBe(false)
  })
})

it("retains the requirement workspace and restores either logical design page kind", () => {
  const page = {
    pageKey: "page-key", title: "原型", sessionId: "ds_design",
    origin: "prompt" as const, generationScope: "full" as const,
    htmlFile: "/design-original/.cmb-design/ds_design/index.html"
  }
  expect(preserveRequirementDesignWorkspace(entry, {
    ...page, selector: { kind: "html", sessionId: page.sessionId, variationId: "b" }
  })).toMatchObject({
    preserveDesignWorkspace: true, workspacePath: entry.workspacePath,
    htmlId: page.sessionId, variationId: "b", designPageKey: "page-key"
  })
  expect(preserveRequirementDesignWorkspace(entry, {
    ...page, selector: { kind: "canvas", sessionId: page.sessionId, pageId: "canvas-page" }
  })).toMatchObject({ preserveDesignWorkspace: true, canvasPageId: "canvas-page" })
})

it("removes only the scoped requirement association for a shared design", () => {
  values = new Map()
  storeActiveRequirementDesignEntry(entry, entry.htmlId, storage)
  const another = { ...entry, requirementId: "req-2" }
  storeActiveRequirementDesignEntry(another, another.htmlId, storage)
  removeRequirementDesignAssociations([entry.htmlId], storage, "req-2")
  expect(findRequirementDesignEntry(entry.requirementId, storage)).toEqual(entry)
  expect(findRequirementDesignEntry(another.requirementId, storage)).toBeNull()
})
